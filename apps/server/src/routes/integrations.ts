import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  b64,
  decode,
  encryptedSchema,
  erase,
  externalUuid,
  httpUrl,
  infraBillingProviderKindSchema,
  openInfraBillingConfigWithSubkey,
  ready,
  type Encrypted,
  type InfraBillingConfig,
} from "../../../../packages/core/src/index.ts";
import { lockVault, transaction, type Database } from "../db.ts";
import { HttpError, active, audit } from "../http.ts";
import {
  fetchInfraBillingSnapshot,
  mapRecordToProviderCredentials,
  pushCredentialsToInfraBilling,
} from "../infra-billing.ts";

const pushRecordPayloadSchema = z
  .object({
    url: z.string().max(2000).default(""),
    username: z.string().max(500).default(""),
    secret: z.string().max(100_000).default(""),
    totp: z
      .object({
        secret: z.string().max(1024),
        digits: z.union([z.literal(6), z.literal(8)]),
        period: z.union([z.literal(30), z.literal(60)]),
        algorithm: z.enum(["SHA1", "SHA256", "SHA512"]),
      })
      .nullable()
      .default(null),
    fields: z
      .array(
        z.object({
          name: z.string().min(1).max(100),
          value: z.string().max(20_000),
          secret: z.boolean(),
        }),
      )
      .max(30)
      .default([]),
  })
  .strict();

async function loadVaultInfraBillingConfig(
  req: FastifyRequest,
  db: Database,
): Promise<InfraBillingConfig> {
  await ready;
  const rawHeader = req.headers["x-custodian-integration-key"];
  const parsedKey = b64.length(43).safeParse(rawHeader);
  if (!parsedKey.success) {
    throw new HttpError(401, "Недействительный ключ интеграции.");
  }

  let subkey: Uint8Array | null = null;
  try {
    subkey = decode(parsedKey.data);
    if (subkey.length !== 32) {
      throw new HttpError(401, "Недействительный ключ интеграции.");
    }
    const { rows } = await db.query(
      `SELECT i.box, i.epoch, v.id AS vault_id
       FROM vault_integrations i
       JOIN vaults v ON v.id = i.vault_id
       WHERE i.kind = 'infra-billing' AND i.epoch = v.epoch`,
    );
    const row = rows[0];
    if (!row) {
      throw new HttpError(400, "Интеграция с infra-billing не настроена.");
    }
    try {
      return openInfraBillingConfigWithSubkey(
        row.box as Encrypted,
        subkey,
        row.vault_id as string,
        row.epoch as number,
      );
    } catch {
      throw new HttpError(
        401,
        "Не удалось расшифровать настройки infra-billing. Разблокируйте хранилище заново.",
      );
    }
  } finally {
    erase(subkey);
  }
}

export function registerIntegrationRoutes(app: FastifyInstance, db: Database) {
  app.get("/api/integrations/infra-billing", async (req) => {
    active(req);
    const { rows } = await db.query(
      `SELECT i.kind, i.epoch, i.box, i.updated_at, u.display_name
       FROM vault_integrations i
       JOIN vaults v ON v.id = i.vault_id
       LEFT JOIN users u ON u.id = i.updated_by
       WHERE i.kind = 'infra-billing' AND i.epoch = v.epoch`,
    );
    const row = rows[0];
    if (!row) return { configured: false as const };
    return {
      configured: true as const,
      epoch: row.epoch as number,
      box: row.box as Encrypted,
      updatedAt: (row.updated_at as Date).toISOString(),
      updatedByName: (row.display_name as string | null) ?? "Участник",
    };
  });

  app.put("/api/integrations/infra-billing", async (req) => {
    const a = active(req);
    const input = z
      .object({
        epoch: z.number().int().positive(),
        box: encryptedSchema,
      })
      .strict()
      .parse(req.body);

    return transaction(db, async (c) => {
      await lockVault(c);
      const live = await c.query(
        `SELECT u.display_name
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = $1 AND s.expires_at > now()
           AND u.status = 'active' AND u.sealed_key IS NOT NULL`,
        [a.sessionHash],
      );
      if (!live.rowCount) {
        throw new HttpError(403, "Доступ к хранилищу отозван.");
      }
      const vault = (await c.query("SELECT id, epoch FROM vaults")).rows[0];
      if (!vault || vault.epoch !== input.epoch) {
        throw new HttpError(
          409,
          "Ключ хранилища изменился. Разблокируйте его заново.",
        );
      }
      const { rows } = await c.query(
        `INSERT INTO vault_integrations(kind, vault_id, epoch, box, updated_by)
         VALUES('infra-billing', $1, $2, $3, $4)
         ON CONFLICT(kind) DO UPDATE
           SET epoch = EXCLUDED.epoch,
               box = EXCLUDED.box,
               updated_by = EXCLUDED.updated_by,
               updated_at = now()
         RETURNING updated_at`,
        [vault.id, input.epoch, input.box, a.user.id],
      );
      await audit(c, a.user.id, "integration.updated", "infra-billing");
      return {
        configured: true as const,
        epoch: input.epoch,
        box: input.box,
        updatedAt: (rows[0]!.updated_at as Date).toISOString(),
        updatedByName: live.rows[0]!.display_name as string,
      };
    });
  });

  app.delete("/api/integrations/infra-billing", async (req) => {
    const a = active(req);
    await transaction(db, async (c) => {
      await lockVault(c);
      const live = await c.query(
        `SELECT 1
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = $1 AND s.expires_at > now()
           AND u.status = 'active' AND u.sealed_key IS NOT NULL`,
        [a.sessionHash],
      );
      if (!live.rowCount) {
        throw new HttpError(403, "Доступ к хранилищу отозван.");
      }
      await c.query(
        "DELETE FROM vault_integrations WHERE kind = 'infra-billing'",
      );
      await audit(c, a.user.id, "integration.removed", "infra-billing");
    });
    return { ok: true };
  });

  // Unseals stored vault_integrations row in memory with the narrow integration subkey.
  app.post("/api/integrations/infra-billing/snapshot", async (req) => {
    active(req);
    const cfg = await loadVaultInfraBillingConfig(req, db);
    return fetchInfraBillingSnapshot(cfg);
  });

  app.post("/api/integrations/infra-billing/push", async (req) => {
    const a = active(req);
    const cfg = await loadVaultInfraBillingConfig(req, db);
    const input = z
      .object({
        recordId: z.uuid().optional(),
        record: pushRecordPayloadSchema,
        target: z.discriminatedUnion("mode", [
          z
            .object({
              mode: z.literal("update-account"),
              accountUuid: externalUuid,
              providerUuid: externalUuid.optional(),
              providerKind: infraBillingProviderKindSchema,
              triggerSync: z.boolean().optional(),
            })
            .strict(),
          z
            .object({
              mode: z.literal("create-provider"),
              name: z.string().trim().min(1).max(120),
              providerKind: infraBillingProviderKindSchema,
              loginUrl: httpUrl.optional(),
              accountLabel: z.string().trim().min(1).max(64).optional(),
              triggerSync: z.boolean().optional(),
            })
            .strict(),
        ]),
      })
      .strict()
      .parse(req.body);

    const credentials = mapRecordToProviderCredentials(
      input.record,
      input.target.providerKind,
    );
    const result = await pushCredentialsToInfraBilling(
      cfg,
      input.target.mode === "update-account"
        ? {
            mode: "update-account",
            accountUuid: input.target.accountUuid,
            providerUuid: input.target.providerUuid,
            providerKind: input.target.providerKind,
            credentials,
            triggerSync: input.target.triggerSync,
          }
        : {
            mode: "create-provider",
            name: input.target.name,
            providerKind: input.target.providerKind,
            loginUrl: input.target.loginUrl,
            accountLabel: input.target.accountLabel,
            credentials,
            triggerSync: input.target.triggerSync,
          },
    );
    await audit(
      db,
      a.user.id,
      "integration.pushed_credentials",
      input.recordId ?? result.accountUuid,
      {
        providerKind: result.providerKind,
        accountUuid: result.accountUuid,
        mode: input.target.mode,
      },
    );
    return result;
  });
}
