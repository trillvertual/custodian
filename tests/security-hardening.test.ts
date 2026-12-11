import { describe, expect, it, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  createApiTokenMaterial,
  createIdentity,
  createRecovery,
  deriveLoginSecret,
  httpUrl,
  infraBillingConfigSchema,
  randomKey,
  ready,
  sealVaultKey,
} from "../packages/core/src/index.ts";
import { testDatabase } from "./database.ts";
import { migrate, type Database } from "../apps/server/src/db.ts";
import { buildApp } from "../apps/server/src/app.ts";
import { hash, passwordHash, token } from "../apps/server/src/security.ts";

describe("Security hardening regressions", () => {
  let db: Database;
  let app: FastifyInstance;
  const origin = "http://localhost:5173";

  beforeAll(async () => {
    process.env.APP_URL = origin;
    process.env.NODE_ENV = "test";
    await ready;
    db = await testDatabase();
    await migrate(db);
    app = await buildApp(db, { serveStatic: false, logger: false });
  });

  afterAll(async () => {
    await app.close();
    await db.end();
  });

  it("rejects non-HTTP(S) schemes in httpUrl and infraBillingConfigSchema", () => {
    expect(httpUrl.safeParse("https://billing.example.com").success).toBe(true);
    expect(httpUrl.safeParse("http://127.0.0.1:8080").success).toBe(true);
    expect(httpUrl.safeParse("javascript:alert(1)").success).toBe(false);
    expect(httpUrl.safeParse("data:text/html,<h1>x</h1>").success).toBe(false);
    expect(
      infraBillingConfigSchema.safeParse({
        baseUrl: "javascript:alert(1)",
        apiToken: "SYNTHETIC-TOKEN",
      }).success,
    ).toBe(false);
  });

  it("revokes passkey-bound sessions on passkey deletion, purges suspended member tokens/devices, and sets full clearCookie flags on logout", async () => {
    const vaultId = crypto.randomUUID();
    const ownerId = crypto.randomUUID();
    const adminId = crypto.randomUUID();
    const vaultKey = randomKey();

    const ownerPass = "SYNTHETIC-Owner-Hardening-2026!";
    const adminPass = "SYNTHETIC-Admin-Hardening-2026!";
    const ownerIdentity = createIdentity(ownerPass, ownerId);
    const adminIdentity = createIdentity(adminPass, adminId);
    const rescue = createRecovery(vaultKey, vaultId, 1);

    await db.query("INSERT INTO vaults(id,name,recovery) VALUES($1,$2,$3)", [
      vaultId,
      "Hardening Vault",
      rescue.box,
    ]);
    await db.query(
      "INSERT INTO users(id,username,display_name,role,status,password_hash,identity,sealed_key,password_login_version) VALUES($1,$2,$3,'owner','active',$4,$5,$6,1)",
      [
        ownerId,
        "owner-sec",
        "Owner Sec",
        await passwordHash(
          deriveLoginSecret(ownerPass, "owner-sec", "localhost"),
        ),
        ownerIdentity.identity,
        sealVaultKey(vaultKey, ownerIdentity.identity.publicKey, vaultId, 1),
      ],
    );
    await db.query(
      "INSERT INTO users(id,username,display_name,role,status,password_hash,identity,sealed_key,password_login_version) VALUES($1,$2,$3,'admin','active',$4,$5,$6,1)",
      [
        adminId,
        "admin-sec",
        "Admin Sec",
        await passwordHash(
          deriveLoginSecret(adminPass, "admin-sec", "localhost"),
        ),
        adminIdentity.identity,
        sealVaultKey(vaultKey, adminIdentity.identity.publicKey, vaultId, 1),
      ],
    );

    // Create a passkey credential and two sessions for owner: one password (current), one bound to that passkey.
    const credId = "Y3JlZC1zZWMtMQ";
    await db.query(
      "INSERT INTO credentials(id,user_id,public_key,counter,transports,device_type,backed_up) VALUES($1,$2,$3,0,'[]','singleDevice',false)",
      [credId, ownerId, Buffer.from("synthetic-key")],
    );

    const ownerRaw = token();
    const ownerCsrf = token();
    const otherPasskeyRaw = token();
    await db.query(
      "INSERT INTO sessions(token_hash,user_id,csrf,method,credential_id,expires_at) VALUES($1,$2,$3,'password',NULL,now()+interval '12 hours')",
      [hash(ownerRaw), ownerId, ownerCsrf],
    );
    await db.query(
      "INSERT INTO sessions(token_hash,user_id,csrf,method,credential_id,expires_at) VALUES($1,$2,$3,'passkey',$4,now()+interval '12 hours')",
      [hash(otherPasskeyRaw), ownerId, token(), credId],
    );

    // Deleting the passkey must revoke the other session authenticated by that passkey.
    const delCred = await app.inject({
      method: "DELETE",
      url: `/api/auth/passkey/${credId}`,
      headers: {
        origin,
        cookie: `vault-session=${ownerRaw}`,
        "x-csrf-token": ownerCsrf,
      },
    });
    expect(delCred.statusCode).toBe(200);

    const otherSessionCheck = await app.inject({
      method: "GET",
      url: "/api/auth/session",
      headers: { cookie: `vault-session=${otherPasskeyRaw}` },
    });
    expect(otherSessionCheck.statusCode).toBe(401);

    // Owner's current password session remains active.
    const ownSessionCheck = await app.inject({
      method: "GET",
      url: "/api/auth/session",
      headers: { cookie: `vault-session=${ownerRaw}` },
    });
    expect(ownSessionCheck.statusCode).toBe(200);

    // Seed an API token and a trusted device for admin, then suspend admin.
    const adminCredId = "YWRtaW4tY3JlZC0x";
    await db.query(
      "INSERT INTO credentials(id,user_id,public_key,counter,transports,device_type,backed_up) VALUES($1,$2,$3,0,'[]','singleDevice',false)",
      [adminCredId, adminId, Buffer.from("synthetic-admin-key")],
    );
    const deviceId = crypto.randomUUID();
    await db.query(
      "INSERT INTO trusted_devices(id,user_id,credential_id,vault_id,identity_public_key,label,box) VALUES($1,$2,$3,$4,$5,'Admin Browser',$6)",
      [
        deviceId,
        adminId,
        adminCredId,
        vaultId,
        adminIdentity.identity.publicKey,
        JSON.stringify({
          v: 1,
          algorithm: "AES-256-GCM",
          iv: "AAAAAAAAAAAAAAAA",
          ciphertext: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        }),
      ],
    );
    const adminToken = createApiTokenMaterial({
      vaultKey,
      vaultId,
      epoch: 1,
      name: "Admin Agent",
      scope: "read",
    });
    await db.query(
      "INSERT INTO api_tokens(id,vault_id,user_id,name,prefix,scope,epoch,verifier_hash,box) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [
        adminToken.registration.id,
        vaultId,
        adminId,
        adminToken.registration.name,
        adminToken.registration.prefix,
        adminToken.registration.scope,
        1,
        await passwordHash(adminToken.registration.verifier),
        adminToken.registration.box,
      ],
    );

    const suspendRes = await app.inject({
      method: "POST",
      url: `/api/members/${adminId}/suspend`,
      headers: {
        origin,
        cookie: `vault-session=${ownerRaw}`,
        "x-csrf-token": ownerCsrf,
      },
    });
    expect(suspendRes.statusCode).toBe(200);

    const remainingTokens = await db.query(
      "SELECT count(*)::int AS n FROM api_tokens WHERE user_id=$1",
      [adminId],
    );
    expect(remainingTokens.rows[0].n).toBe(0);
    const remainingDevices = await db.query(
      "SELECT count(*)::int AS n FROM trusted_devices WHERE user_id=$1",
      [adminId],
    );
    expect(remainingDevices.rows[0].n).toBe(0);

    // Logout sets matching HttpOnly + SameSite=Lax + Path=/ flags on clearCookie.
    const logoutRes = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: {
        origin,
        cookie: `vault-session=${ownerRaw}`,
        "x-csrf-token": ownerCsrf,
      },
    });
    expect(logoutRes.statusCode).toBe(200);
    const setCookie = String(logoutRes.headers["set-cookie"] ?? "");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
  });
});
