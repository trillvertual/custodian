import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { Readable, addAbortSignal } from "node:stream";
import { z } from "zod";
import {
  b64,
  encryptedSchema,
  rotationChunkRowLimit,
  uuid,
} from "../../../../packages/core/src/schemas.ts";
import { lockVault, transaction, type Database } from "../db.ts";
import {
  HttpError,
  audit,
  lockRecentActor,
  mapRecord,
  member,
  newFlow,
  owner,
  recent,
  type Auth,
  type UserRow,
} from "../http.ts";
import { hash } from "../security.ts";

const ROTATION_BYTE_LIMIT = 128 * 1024 * 1024;
const CURSOR_PAGE_SIZE = 8;

const rotatedRowSchema = z
  .object({
    id: uuid,
    version: z.number().int().positive(),
    box: encryptedSchema,
  })
  .strict();

const rotationChunkSchema = z
  .object({
    operation: uuid,
    kind: z.enum(["records", "history"]),
    rows: z.array(rotatedRowSchema).min(1).max(rotationChunkRowLimit),
  })
  .strict();

const rotationPurpose = (a: Auth, operation: string) =>
  `rotation:${a.sessionHash}:${operation}`;

async function snapshot(c: PoolClient) {
  const vault = (await c.query("SELECT * FROM vaults")).rows[0];
  const users = (await c.query("SELECT * FROM users ORDER BY id"))
    .rows as UserRow[];
  const records = (await c.query("SELECT id,version FROM records ORDER BY id"))
    .rows;
  const history = (
    await c.query(
      "SELECT record_id AS id,version FROM record_history ORDER BY record_id,version",
    )
  ).rows;
  const integrations = (
    await c.query("SELECT kind,epoch,box FROM vault_integrations ORDER BY kind")
  ).rows as { kind: "infra-billing"; epoch: number; box: unknown }[];
  return { vault, users, records, history, integrations };
}

function snapshotHash(s: Awaited<ReturnType<typeof snapshot>>) {
  return hash(
    JSON.stringify({
      epoch: s.vault.epoch,
      users: s.users.map((u) => [u.id, u.status, u.identity.publicKey]),
      records: s.records.map((r) => [r.id, r.version]),
      history: s.history.map((r) => [r.id, r.version]),
      integrations: s.integrations.map((i) => [i.kind, i.epoch]),
    }),
  );
}

async function* rotationSnapshot(db: Database) {
  const client = await db.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const state = await snapshot(client);
    const header = {
      snapshot: snapshotHash(state),
      epoch: state.vault.epoch,
      members: state.users.map(member),
      integrations: state.integrations,
    };
    yield JSON.stringify(header).slice(0, -1);
    for (const kind of ["records", "history"] as const) {
      yield `,"${kind}":[`;
      const query =
        kind === "records"
          ? "SELECT * FROM records ORDER BY id"
          : "SELECT record_id AS id,version,epoch,box,updated_by,updated_at,NULL AS deleted_at FROM record_history ORDER BY record_id,version";
      await client.query("DECLARE rotation_rows NO SCROLL CURSOR FOR " + query);
      let first = true;
      while (true) {
        const page = await client.query(
          `FETCH FORWARD ${CURSOR_PAGE_SIZE} FROM rotation_rows`,
        );
        for (const row of page.rows) {
          yield (first ? "" : ",") + JSON.stringify(mapRecord(row));
          first = false;
        }
        if (page.rows.length < CURSOR_PAGE_SIZE) break;
      }
      await client.query("CLOSE rotation_rows");
      yield "]";
    }
    yield "}";
  } finally {
    // Also close the read-only snapshot on disconnect or serialization error.
    try {
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  }
}

// Revocation rotates the vault key, including trash and all historical versions.
export function registerRotationRoutes(app: FastifyInstance, db: Database) {
  app.get("/api/rotation", async (req, reply) => {
    owner(req);
    recent(req);
    const stream = Readable.from(rotationSnapshot(db), { objectMode: false });
    return reply
      .type("application/json")
      .send(addAbortSignal(AbortSignal.timeout(120_000), stream));
  });

  // A rotation uses its own request budget so normal API traffic does not
  // interrupt staging. The byte and row limits keep a supported rotation
  // below this budget without raising the public limit.
  app.post(
    "/api/rotation/chunks",
    { config: { rateLimit: { max: 300, timeWindow: "1 minute" } } },
    async (req) => {
      const a = owner(req);
      recent(req);
      const chunk = rotationChunkSchema.parse(req.body);
      return transaction(db, async (c) => {
        await lockRecentActor(c, a, true);
        // Reserve capacity before the insert, including concurrent operations
        // and abandoned uploads from other sessions of this owner.
        const staged = await c.query(
          "SELECT COALESCE(sum(octet_length(payload::text)),0) + octet_length($1::jsonb::text) AS bytes FROM flows WHERE purpose LIKE 'rotation:%' AND expires_at>now()",
          [JSON.stringify(chunk)],
        );
        if (Number(staged.rows[0].bytes) > ROTATION_BYTE_LIMIT)
          throw new HttpError(
            413,
            "Лимит временных данных ротации исчерпан. Повторите после истечения загруженных частей.",
          );
        return {
          token: await newFlow(
            c,
            rotationPurpose(a, chunk.operation),
            chunk,
            15,
          ),
        };
      });
    },
  );

  app.post("/api/rotation", async (req) => {
    const a = owner(req);
    recent(req);
    const input = z
      .object({
        snapshot: z.string().length(64),
        revokeId: uuid,
        epoch: z.number().int().positive(),
        recovery: encryptedSchema,
        keys: z
          .array(
            z.object({ id: uuid, publicKey: b64.length(43), sealedKey: b64 }),
          )
          .max(500),
        records: z.array(rotatedRowSchema).max(10000).default([]),
        history: z.array(rotatedRowSchema).max(50000).default([]),
        integrations: z
          .array(
            z
              .object({
                kind: z.literal("infra-billing"),
                box: encryptedSchema,
              })
              .strict(),
          )
          .max(10)
          .default([]),
        chunks: z.array(b64.length(43)).max(1500).default([]),
        operation: uuid.optional(),
      })
      .strict()
      .parse(req.body);
    await transaction(db, async (c) => {
      await lockVault(c);
      await lockRecentActor(c, a, true);
      if (input.chunks.length) {
        if (
          !input.operation ||
          input.records.length ||
          input.history.length ||
          new Set(input.chunks).size !== input.chunks.length
        )
          throw new HttpError(400, "Некорректный набор частей ротации.");
        const hashes = input.chunks.map(hash);
        const purpose = rotationPurpose(a, input.operation);
        const size = await c.query(
          "SELECT count(*)::int AS count, coalesce(sum(octet_length(payload::text)),0)::bigint AS bytes FROM flows WHERE token_hash=ANY($1::text[]) AND purpose=$2 AND expires_at>now()",
          [hashes, purpose],
        );
        if (
          size.rows[0].count !== hashes.length ||
          Number(size.rows[0].bytes) > ROTATION_BYTE_LIMIT
        )
          throw new HttpError(
            400,
            "Части ротации истекли или превышают 128 МиБ.",
          );
      }
      const s = await snapshot(c);
      if (
        snapshotHash(s) !== input.snapshot ||
        input.epoch !== s.vault.epoch + 1
      )
        throw new HttpError(
          409,
          "Хранилище изменилось. Повторите отключение участника.",
        );
      const revoked = s.users.find((u) => u.id === input.revokeId);
      if (!revoked || revoked.role === "owner")
        throw new HttpError(400, "Нельзя отключить этого участника.");
      const members = s.users.filter(
        (u) => u.status === "active" && u.id !== input.revokeId,
      );
      if (
        input.keys.length !== members.length ||
        new Set(input.keys.map((k) => k.id)).size !== members.length ||
        members.some(
          (u) =>
            !input.keys.find(
              (k) => k.id === u.id && k.publicKey === u.identity.publicKey,
            ),
        )
      )
        throw new HttpError(400, "Не всем участникам выданы новые ключи.");
      const missing = {
        records: new Set(s.records.map((r) => `${r.id}:${r.version}`)),
        history: new Set(s.history.map((r) => `${r.id}:${r.version}`)),
      };
      async function applyRows(
        kind: "records" | "history",
        rows: z.infer<typeof rotatedRowSchema>[],
      ) {
        const sql =
          kind === "records"
            ? "UPDATE records SET box=$1,epoch=$2 WHERE id=$3 AND version=$4"
            : "UPDATE record_history SET box=$1,epoch=$2 WHERE record_id=$3 AND version=$4";
        for (const row of rows) {
          if (!missing[kind].delete(`${row.id}:${row.version}`))
            throw new HttpError(
              400,
              "Некорректный набор зашифрованных записей.",
            );
          await c.query(sql, [row.box, input.epoch, row.id, row.version]);
        }
      }
      await applyRows("records", input.records);
      await applyRows("history", input.history);
      for (const part of input.chunks) {
        const result = await c.query(
          "DELETE FROM flows WHERE token_hash=$1 AND purpose=$2 AND expires_at>now() RETURNING payload",
          [hash(part), rotationPurpose(a, input.operation!)],
        );
        if (!result.rowCount)
          throw new HttpError(
            409,
            "Части ротации изменились. Повторите действие.",
          );
        const chunk = rotationChunkSchema.parse(result.rows[0].payload);
        await applyRows(chunk.kind, chunk.rows);
      }
      if (missing.records.size || missing.history.size)
        throw new HttpError(400, "Неполный набор зашифрованных записей.");
      const missingIntegrations = new Set(s.integrations.map((i) => i.kind));
      for (const item of input.integrations) {
        if (!missingIntegrations.delete(item.kind))
          throw new HttpError(400, "Некорректный набор настроек интеграций.");
        await c.query(
          "UPDATE vault_integrations SET box=$1,epoch=$2,updated_by=$3,updated_at=now() WHERE kind=$4",
          [item.box, input.epoch, a.user.id, item.kind],
        );
      }
      if (missingIntegrations.size)
        throw new HttpError(400, "Неполный набор настроек интеграций.");
      for (const key of input.keys)
        await c.query("UPDATE users SET sealed_key=$1 WHERE id=$2", [
          key.sealedKey,
          key.id,
        ]);
      await c.query(
        "UPDATE users SET status='suspended',sealed_key=NULL WHERE id=$1",
        [input.revokeId],
      );
      await c.query("DELETE FROM sessions WHERE user_id=$1", [input.revokeId]);
      await c.query("DELETE FROM trusted_devices WHERE user_id=$1", [
        input.revokeId,
      ]);
      // API tokens wrap the old epoch's vaultKey; purge them on key rotation.
      await c.query("DELETE FROM api_tokens");
      await c.query("UPDATE vaults SET epoch=$1,recovery=$2", [
        input.epoch,
        input.recovery,
      ]);
      await audit(c, a.user.id, "member.revoked", input.revokeId, {
        epoch: input.epoch,
      });
    });
    return { ok: true };
  });
}
