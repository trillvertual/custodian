import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  encryptedSchema,
  uuid,
} from "../../../../packages/core/src/schemas.ts";
import { lockVault, transaction, type Database } from "../db.ts";
import {
  HttpError,
  active,
  audit,
  mapRecord,
  owner,
  recent,
  writeRecordVersion,
  type StoredRecordRow,
} from "../http.ts";

export function registerRecordRoutes(app: FastifyInstance, db: Database) {
  app.get("/api/records", async (req) => {
    active(req);
    return (
      await db.query("SELECT * FROM records ORDER BY updated_at DESC,id")
    ).rows.map(mapRecord);
  });

  app.put("/api/records/:id", async (req) => {
    const a = active(req);
    const id = z.object({ id: uuid }).parse(req.params).id;
    const input = z
      .object({
        baseVersion: z.number().int().min(0),
        epoch: z.number().int().positive(),
        box: encryptedSchema,
        deleted: z.boolean().default(false),
      })
      .strict()
      .parse(req.body);
    return transaction(db, async (c) => {
      await lockVault(c);
      const live = await c.query(
        "SELECT 1 FROM sessions JOIN users ON users.id=sessions.user_id WHERE token_hash=$1 AND expires_at>now() AND users.status='active' AND users.sealed_key IS NOT NULL",
        [a.sessionHash],
      );
      if (!live.rowCount)
        throw new HttpError(403, "Доступ к хранилищу отозван.");
      const vault = (await c.query("SELECT epoch FROM vaults")).rows[0];
      if (vault.epoch !== input.epoch)
        throw new HttpError(
          409,
          "Ключ хранилища изменился. Разблокируйте его заново.",
        );
      const current = (
        await c.query("SELECT * FROM records WHERE id=$1 FOR UPDATE", [id])
      ).rows[0] as StoredRecordRow | undefined;
      if ((current?.version ?? 0) !== input.baseVersion)
        throw new HttpError(
          409,
          "Запись изменил другой админ. Обновите её перед сохранением.",
        );
      return writeRecordVersion(c, {
        id,
        previous: current,
        version: input.baseVersion + 1,
        epoch: input.epoch,
        box: input.box,
        actorId: a.user.id,
        deleted: input.deleted,
      });
    });
  });

  app.get("/api/records/:id/history", async (req) => {
    active(req);
    const id = z.object({ id: uuid }).parse(req.params).id;
    return (
      await db.query(
        "SELECT record_id AS id,version,epoch,box,updated_by,updated_at,NULL AS deleted_at FROM record_history WHERE record_id=$1 ORDER BY version DESC",
        [id],
      )
    ).rows.map(mapRecord);
  });

  app.post("/api/records/:id/event", async (req) => {
    const a = active(req);
    const id = z.object({ id: uuid }).parse(req.params).id;
    const input = z
      .object({ action: z.enum(["revealed", "copied"]) })
      .strict()
      .parse(req.body);
    if (!(await db.query("SELECT 1 FROM records WHERE id=$1", [id])).rowCount)
      throw new HttpError(404, "Запись не найдена.");
    await audit(db, a.user.id, `record.${input.action}`, id);
    return { ok: true };
  });

  app.get("/api/audit", async (req) => {
    owner(req);
    return (
      await db.query(
        "SELECT a.*,u.display_name FROM audit a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT 200",
      )
    ).rows.map((r) => ({
      id: String(r.id),
      action: r.action,
      target: r.target,
      displayName: r.display_name ?? "Система",
      createdAt: r.created_at.toISOString(),
      detail: r.detail,
    }));
  });

  app.get("/api/backup", async (req) => {
    const a = owner(req);
    recent(req);
    const result = await transaction(db, async (c) => {
      await c.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      return {
        format: "shared-vault-backup",
        version: 1,
        createdAt: new Date().toISOString(),
        vault: (await c.query("SELECT id,name,epoch,recovery FROM vaults"))
          .rows[0],
        records: (await c.query("SELECT * FROM records ORDER BY id")).rows.map(
          mapRecord,
        ),
      };
    });
    await audit(db, a.user.id, "vault.backup");
    return result;
  });
}
