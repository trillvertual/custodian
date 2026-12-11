import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type RegistrationResponseJSON,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
} from "@simplewebauthn/server";
import {
  b64,
  encryptedSchema,
  identitySchema,
  uuid,
  type PublicAuthConfig,
  type SessionUser,
} from "../../../../packages/core/src/schemas.ts";
import { config } from "../config.ts";
import { lockVault, transaction, type Database } from "../db.ts";
import {
  HttpError,
  audit,
  clearSessionCookie,
  displayName,
  insertSession,
  lockRecentActor,
  loginSecret,
  makeSession,
  member,
  newFlow,
  recent,
  requireAuth,
  respondWithSession,
  takeFlow,
  username,
  type UserRow,
} from "../http.ts";
import { equal, passwordHash, verifyPassword } from "../security.ts";

// Run the same KDF for unknown users to avoid a fast username oracle.
const DUMMY_PASSWORD_HASH =
  "scrypt$65536$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

export function registerAuthRoutes(app: FastifyInstance, db: Database) {
  app.get("/api/health", async () => {
    await db.query("SELECT 1");
    return { ok: true };
  });

  app.get("/api/auth/config", async (): Promise<PublicAuthConfig> => ({
    initialized:
      (await db.query("SELECT 1 FROM vaults LIMIT 1")).rowCount !== 0,
    rpId: config.rpId,
  }));

  app.post(
    "/api/auth/bootstrap",
    { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const input = z
        .object({
          setupToken: z.string().max(256),
          id: uuid,
          vaultId: uuid,
          vaultName: z.string().trim().min(1).max(100),
          username,
          displayName,
          identity: identitySchema,
          sealedKey: b64,
          recovery: encryptedSchema,
          loginSecret,
        })
        .strict()
        .parse(req.body);
      if (!config.SETUP_TOKEN || !equal(input.setupToken, config.SETUP_TOKEN))
        throw new HttpError(403, "Неверный код первоначальной настройки.");
      const pw = await passwordHash(input.loginSecret);
      await transaction(db, async (c) => {
        await lockVault(c);
        if ((await c.query("SELECT 1 FROM vaults")).rowCount)
          throw new HttpError(409, "Владелец уже создан.");
        await c.query("INSERT INTO vaults(id,name,recovery) VALUES($1,$2,$3)", [
          input.vaultId,
          input.vaultName,
          input.recovery,
        ]);
        await c.query(
          "INSERT INTO users(id,username,display_name,role,status,password_hash,identity,sealed_key,password_login_version) VALUES($1,$2,$3,'owner','active',$4,$5,$6,1)",
          [
            input.id,
            input.username,
            input.displayName,
            pw,
            input.identity,
            input.sealedKey,
          ],
        );
        await audit(c, input.id, "vault.created", input.vaultId);
      });
      return makeSession(db, reply, input.id, "setup");
    },
  );

  app.post(
    "/api/auth/password",
    { config: { rateLimit: { max: 8, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const input = z
        .object({ username, loginSecret })
        .strict()
        .parse(req.body);
      const user = (
        await db.query(
          "SELECT * FROM users WHERE username=$1 AND status<>'suspended'",
          [input.username],
        )
      ).rows[0] as UserRow | undefined;
      const valid = await verifyPassword(
        input.loginSecret,
        user?.password_hash ?? DUMMY_PASSWORD_HASH,
      );
      if (!user?.password_hash || user.password_login_version !== 1 || !valid) {
        await audit(db, null, "auth.failed");
        throw new HttpError(401, "Неверный логин или пароль.");
      }
      // Serialize session creation with credential changes without holding a
      // row lock during scrypt.
      const session = await transaction(db, async (c) => {
        const current = (
          await c.query(
            "SELECT password_hash,password_login_version,status FROM users WHERE id=$1 FOR UPDATE",
            [user.id],
          )
        ).rows[0];
        if (
          !current ||
          current.status === "suspended" ||
          current.password_login_version !== 1 ||
          current.password_hash !== user.password_hash
        )
          return null;
        await audit(c, user.id, "auth.login", null, { method: "password" });
        return insertSession(c, user.id, "password");
      });
      if (!session) {
        await audit(db, null, "auth.failed");
        throw new HttpError(401, "Неверный логин или пароль.");
      }
      return respondWithSession(reply, session);
    },
  );

  app.get("/api/auth/session", async (req) => {
    const a = requireAuth(req);
    const vault = (await db.query("SELECT * FROM vaults LIMIT 1")).rows[0];
    const credentials = (
      await db.query("SELECT id,prf_wrap FROM credentials WHERE user_id=$1", [
        a.user.id,
      ])
    ).rows;
    const user: SessionUser = {
      ...member(a.user),
      identity: a.user.identity,
      sealedKey: a.user.sealed_key,
      passkeyWraps: Object.fromEntries(
        credentials.filter((c) => c.prf_wrap).map((c) => [c.id, c.prf_wrap]),
      ),
      vaultId: vault.id,
      epoch: vault.epoch,
      vaultName: vault.name,
    };
    return {
      user,
      csrf: a.csrf,
      method: a.method,
      credentialId: a.credentialId,
      passwordEnabled:
        !!a.user.password_hash && a.user.password_login_version === 1,
      identities: (
        await db.query("SELECT provider FROM identities WHERE user_id=$1", [
          a.user.id,
        ])
      ).rows.map((i) => i.provider),
      credentials: credentials.map((c) => ({ id: c.id, prf: !!c.prf_wrap })),
    };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    const a = requireAuth(req);
    await db.query("DELETE FROM sessions WHERE token_hash=$1", [a.sessionHash]);
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.post("/api/auth/password/set", async (req) => {
    const a = recent(req);
    const input = z
      .object({
        loginSecret,
        identity: identitySchema,
        baseIdentity: identitySchema,
      })
      .strict()
      .parse(req.body);
    const pw = await passwordHash(input.loginSecret);
    await transaction(db, async (c) => {
      await lockRecentActor(c, a);
      const current = (
        await c.query("SELECT identity FROM users WHERE id=$1 FOR UPDATE", [
          a.user.id,
        ])
      ).rows[0];
      if (input.identity.publicKey !== current.identity.publicKey)
        throw new HttpError(400, "Смена пароля не должна менять личный ключ.");
      if (
        JSON.stringify(identitySchema.parse(current.identity)) !==
        JSON.stringify(input.baseIdentity)
      )
        throw new HttpError(409, "Пароль уже изменён. Обновите страницу.");
      await c.query(
        "UPDATE users SET password_hash=$1,identity=$2,password_login_version=1 WHERE id=$3",
        [pw, input.identity, a.user.id],
      );
      await c.query(
        "DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2",
        [a.user.id, a.sessionHash],
      );
      await audit(c, a.user.id, "auth.password.changed");
    });
    return { ok: true };
  });

  app.delete("/api/auth/password", async (req) => {
    const a = recent(req);
    await transaction(db, async (c) => {
      await lockRecentActor(c, a);
      const alternatives = (
        await c.query(
          "SELECT 1 FROM credentials WHERE user_id=$1 AND prf_wrap IS NOT NULL",
          [a.user.id],
        )
      ).rowCount;
      if (!alternatives)
        throw new HttpError(
          400,
          "Сначала подключите Passkey с поддержкой открытия хранилища.",
        );
      await c.query("UPDATE users SET password_hash=NULL WHERE id=$1", [
        a.user.id,
      ]);
      await c.query(
        "DELETE FROM sessions WHERE user_id=$1 AND method='password' AND token_hash<>$2",
        [a.user.id, a.sessionHash],
      );
      await audit(c, a.user.id, "auth.password.disabled");
    });
    return { ok: true };
  });

  app.post("/api/auth/passkey/register/options", async (req) => {
    const a = recent(req);
    const existing = (
      await db.query("SELECT id FROM credentials WHERE user_id=$1", [a.user.id])
    ).rows;
    const options = await generateRegistrationOptions({
      rpName: "Custodian",
      rpID: config.rpId,
      userName: a.user.username,
      userID: Buffer.from(a.user.id),
      attestationType: "none",
      authenticatorSelection: {
        residentKey: "required",
        userVerification: "required",
      },
      excludeCredentials: existing.map((c) => ({ id: c.id })),
    });
    // PRF is added by the client and its output never sent to the server.
    return {
      options,
      flow: await newFlow(db, "passkey.register", {
        userId: a.user.id,
        challenge: options.challenge,
      }),
    };
  });

  app.post("/api/auth/passkey/register/verify", async (req) => {
    const a = recent(req);
    const input = z
      .object({
        flow: b64,
        response: z.custom<RegistrationResponseJSON>(
          (v) => !!v && typeof v === "object",
        ),
        wrap: encryptedSchema.optional(),
      })
      .strict()
      .parse(req.body);
    const flow = await takeFlow<{ userId: string; challenge: string }>(
      db,
      input.flow,
      "passkey.register",
    );
    if (flow.userId !== a.user.id)
      throw new HttpError(403, "Запрос принадлежит другой сессии.");
    const result = await verifyRegistrationResponse({
      response: input.response,
      expectedChallenge: flow.challenge,
      expectedOrigin: config.origin,
      expectedRPID: config.rpId,
      requireUserVerification: true,
    }).catch(() => {
      throw new HttpError(400, "Не удалось проверить Passkey.");
    });
    if (!result.verified || !result.registrationInfo)
      throw new HttpError(400, "Не удалось проверить Passkey.");
    const info = result.registrationInfo;
    await transaction(db, async (c) => {
      await lockRecentActor(c, a);
      const count = (
        await c.query(
          "SELECT count(*)::int AS n FROM credentials WHERE user_id=$1",
          [a.user.id],
        )
      ).rows[0].n;
      if (count >= 20)
        throw new HttpError(
          400,
          "Можно подключить до 20 Passkey. Сначала удалите неиспользуемый.",
        );
      await c.query(
        "INSERT INTO credentials(id,user_id,public_key,counter,transports,device_type,backed_up,prf_wrap) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
        [
          info.credential.id,
          a.user.id,
          Buffer.from(info.credential.publicKey),
          info.credential.counter,
          JSON.stringify(info.credential.transports ?? []),
          info.credentialDeviceType,
          info.credentialBackedUp,
          input.wrap ?? null,
        ],
      );
      await audit(c, a.user.id, "auth.passkey.added");
    });
    return { ok: true };
  });

  app.post(
    "/api/auth/passkey/options",
    { config: { rateLimit: { max: 15, timeWindow: "1 minute" } } },
    async () => {
      const options = await generateAuthenticationOptions({
        rpID: config.rpId,
        userVerification: "required",
      });
      return {
        options,
        flow: await newFlow(db, "passkey.login", {
          challenge: options.challenge,
        }),
      };
    },
  );

  app.post(
    "/api/auth/passkey/verify",
    { config: { rateLimit: { max: 15, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const input = z
        .object({
          flow: b64,
          response: z.custom<AuthenticationResponseJSON>(
            (v) => !!v && typeof v === "object",
          ),
        })
        .strict()
        .parse(req.body);
      const flow = await takeFlow<{ challenge: string }>(
        db,
        input.flow,
        "passkey.login",
      );
      const row = (
        await db.query(
          "SELECT c.*,u.status FROM credentials c JOIN users u ON u.id=c.user_id WHERE c.id=$1 AND u.status<>'suspended'",
          [input.response.id],
        )
      ).rows[0];
      if (!row) throw new HttpError(401, "Passkey не зарегистрирован.");
      const result = await verifyAuthenticationResponse({
        response: input.response,
        expectedChallenge: flow.challenge,
        expectedOrigin: config.origin,
        expectedRPID: config.rpId,
        requireUserVerification: true,
        credential: {
          id: row.id,
          publicKey: new Uint8Array(row.public_key),
          counter: Number(row.counter),
          transports: row.transports as AuthenticatorTransport[],
        },
      }).catch(() => {
        throw new HttpError(401, "Не удалось проверить Passkey.");
      });
      if (!result.verified)
        throw new HttpError(401, "Не удалось проверить Passkey.");
      const session = await transaction(db, async (c) => {
        const currentUser = (
          await c.query("SELECT status FROM users WHERE id=$1 FOR UPDATE", [
            row.user_id,
          ])
        ).rows[0];
        if (!currentUser || currentUser.status === "suspended") return null;
        const updated = await c.query(
          "UPDATE credentials SET counter=$1 WHERE id=$2 AND user_id=$3 AND counter=$4",
          [
            result.authenticationInfo.newCounter,
            row.id,
            row.user_id,
            row.counter,
          ],
        );
        if (!updated.rowCount)
          throw new HttpError(401, "Passkey изменился. Повторите вход.");
        await audit(c, row.user_id, "auth.login", null, { method: "passkey" });
        return insertSession(c, row.user_id, "passkey", row.id);
      });
      if (!session) throw new HttpError(401, "Passkey не зарегистрирован.");
      return respondWithSession(reply, session);
    },
  );

  app.post("/api/auth/passkey/wrap", async (req) => {
    const a = recent(req);
    const input = z
      .object({ id: b64, wrap: encryptedSchema })
      .strict()
      .parse(req.body);
    await transaction(db, async (c) => {
      await lockRecentActor(c, a);
      const result = await c.query(
        "UPDATE credentials SET prf_wrap=$1 WHERE id=$2 AND user_id=$3",
        [input.wrap, input.id, a.user.id],
      );
      if (!result.rowCount) throw new HttpError(404, "Passkey не найден.");
    });
    return { ok: true };
  });

  app.delete("/api/auth/passkey/:id", async (req) => {
    const a = recent(req);
    const id = z.object({ id: b64 }).parse(req.params).id;
    await transaction(db, async (c) => {
      await lockRecentActor(c, a);
      const current = (
        await c.query(
          "SELECT password_hash,password_login_version FROM users WHERE id=$1 FOR UPDATE",
          [a.user.id],
        )
      ).rows[0];
      const count = (
        await c.query(
          "SELECT count(*)::int AS n FROM credentials WHERE user_id=$1 AND id<>$2 AND prf_wrap IS NOT NULL",
          [a.user.id, id],
        )
      ).rows[0].n;
      if (
        !count &&
        !(current.password_hash && current.password_login_version === 1)
      )
        throw new HttpError(
          400,
          "Нельзя удалить последний способ входа и открытия хранилища.",
        );
      await c.query(
        "DELETE FROM sessions WHERE user_id=$1 AND credential_id=$2 AND token_hash<>$3",
        [a.user.id, id, a.sessionHash],
      );
      await c.query("DELETE FROM credentials WHERE user_id=$1 AND id=$2", [
        a.user.id,
        id,
      ]);
      await audit(c, a.user.id, "auth.passkey.removed");
    });
    return { ok: true };
  });
}
