import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  b64,
  identitySchema,
  uuid,
} from "../../../../packages/core/src/schemas.ts";
import { config } from "../config.ts";
import { lockVault, transaction, type Database } from "../db.ts";
import {
  HttpError,
  active,
  audit,
  displayName,
  lockRecentActor,
  loginSecret,
  makeSession,
  member,
  owner,
  recent,
  requireAuth,
  username,
} from "../http.ts";
import { hash, passwordHash, token } from "../security.ts";

export function registerMemberRoutes(app: FastifyInstance, db: Database) {
  app.get("/api/members", async (req) => {
    active(req);
    return (await db.query("SELECT * FROM users ORDER BY created_at")).rows.map(
      member,
    );
  });

  app.post("/api/invites", async (req) => {
    const a = owner(req);
    recent(req);
    const raw = token();
    await transaction(db, async (c) => {
      await lockVault(c);
      await lockRecentActor(c, a, true);
      await c.query("DELETE FROM invites WHERE expires_at<=now()");
      await c.query(
        "INSERT INTO invites(token_hash,created_by,expires_at) VALUES($1,$2,now()+interval '24 hours')",
        [hash(raw), a.user.id],
      );
      await audit(c, a.user.id, "member.invited");
    });
    return {
      url: `${config.origin}/?invite=${raw}`,
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    };
  });

  app.post(
    "/api/invites/inspect",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req) => {
      const { invite } = z.object({ invite: b64 }).strict().parse(req.body);
      const row = (
        await db.query(
          "SELECT 1 FROM invites WHERE token_hash=$1 AND expires_at>now() AND used_at IS NULL",
          [hash(invite)],
        )
      ).rows[0];
      if (!row)
        throw new HttpError(404, "Приглашение недействительно или истекло.");
      return {
        valid: true,
        vaultName: (await db.query("SELECT name FROM vaults LIMIT 1")).rows[0]
          .name,
      };
    },
  );

  app.post(
    "/api/invites/accept",
    { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const input = z
        .object({
          invite: b64,
          id: uuid,
          username,
          displayName,
          identity: identitySchema,
          loginSecret,
        })
        .strict()
        .parse(req.body);
      const pw = await passwordHash(input.loginSecret);
      await transaction(db, async (c) => {
        await lockVault(c);
        const result = await c.query(
          "UPDATE invites SET used_at=now() WHERE token_hash=$1 AND expires_at>now() AND used_at IS NULL RETURNING token_hash",
          [hash(input.invite)],
        );
        if (!result.rowCount)
          throw new HttpError(404, "Приглашение недействительно или истекло.");
        await c.query(
          "INSERT INTO users(id,username,display_name,role,status,password_hash,identity,password_login_version) VALUES($1,$2,$3,'admin','pending',$4,$5,1)",
          [input.id, input.username, input.displayName, pw, input.identity],
        );
        await audit(c, input.id, "member.joined");
      });
      return makeSession(db, reply, input.id, "invite");
    },
  );

  app.post("/api/members/:id/grant", async (req) => {
    const a = owner(req);
    recent(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    const input = z
      .object({
        publicKey: b64.length(43),
        sealedKey: b64,
        epoch: z.number().int().positive(),
      })
      .strict()
      .parse(req.body);
    await transaction(db, async (c) => {
      await lockVault(c);
      await lockRecentActor(c, a, true);
      const vault = (await c.query("SELECT epoch FROM vaults")).rows[0];
      if (vault.epoch !== input.epoch)
        throw new HttpError(
          409,
          "Ключ хранилища изменился. Обновите страницу.",
        );
      const result = await c.query(
        "UPDATE users SET status='active',sealed_key=$1 WHERE id=$2 AND status='pending' AND identity->>'publicKey'=$3",
        [input.sealedKey, id, input.publicKey],
      );
      if (!result.rowCount)
        throw new HttpError(
          409,
          "Ключ участника изменился или доступ уже выдан.",
        );
      await audit(c, a.user.id, "member.approved", id);
    });
    return { ok: true };
  });

  app.post("/api/members/:id/suspend", async (req) => {
    const a = owner(req);
    recent(req);
    const { id } = z.object({ id: uuid }).parse(req.params);
    return transaction(db, async (c) => {
      await lockVault(c);
      await lockRecentActor(c, a, true);
      const result = await c.query(
        "UPDATE users SET status='suspended',sealed_key=NULL WHERE id=$1 AND role='admin' RETURNING id",
        [id],
      );
      if (!result.rowCount)
        throw new HttpError(404, "Администратор не найден.");
      await c.query("DELETE FROM sessions WHERE user_id=$1", [id]);
      await c.query("DELETE FROM trusted_devices WHERE user_id=$1", [id]);
      await c.query("DELETE FROM api_tokens WHERE user_id=$1", [id]);
      await audit(c, a.user.id, "member.suspended", id);
      return { ok: true };
    });
  });

  app.post("/api/identity/reset", async (req) => {
    const a = requireAuth(req);
    recent(req);
    if (a.user.role === "owner")
      throw new HttpError(
        400,
        "Для восстановления владельца используйте rescue CLI.",
      );
    const input = z
      .object({ identity: identitySchema, loginSecret })
      .strict()
      .parse(req.body);
    const pw = await passwordHash(input.loginSecret);
    await transaction(db, async (c) => {
      await lockVault(c);
      const live = await c.query(
        "SELECT 1 FROM sessions JOIN users ON users.id=sessions.user_id WHERE token_hash=$1 AND expires_at>now() AND users.status<>'suspended' FOR UPDATE OF users",
        [a.sessionHash],
      );
      if (!live.rowCount)
        throw new HttpError(401, "Сессия истекла. Войдите заново.");
      await c.query(
        "UPDATE users SET identity=$1,password_hash=$3,password_login_version=1,sealed_key=NULL,status='pending' WHERE id=$2",
        [input.identity, a.user.id, pw],
      );
      await c.query("UPDATE credentials SET prf_wrap=NULL WHERE user_id=$1", [
        a.user.id,
      ]);
      await c.query("DELETE FROM trusted_devices WHERE user_id=$1", [
        a.user.id,
      ]);
      await c.query(
        "DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2",
        [a.user.id, a.sessionHash],
      );
      await audit(c, a.user.id, "member.recovery.requested");
    });
    return { ok: true };
  });
}
