import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { FastifyInstance } from "fastify";
import { testDatabase } from "./database.ts";
import { migrate, type Database } from "../apps/server/src/db.ts";
import { buildApp } from "../apps/server/src/app.ts";
import {
  fetchInfraBillingSnapshot,
  isBlockedIntegrationIp,
  mapRecordToProviderCredentials,
  pinnedHttpRequest,
  validateInfraBillingBaseUrl,
} from "../apps/server/src/infra-billing.ts";
import { rotateVaultKeys } from "../apps/web/src/lib/rotation.ts";
import {
  buildBillingAttentionMap,
  buildInfraBillingImportCandidates,
  buildInfraBillingLinkOptions,
  resolveRecordBillingDetails,
  type InfraBillingSnapshot,
} from "../apps/web/src/lib/infra-billing.ts";
import { matchesRecordQuery } from "../apps/web/src/lib/record-meta.ts";
import {
  createApiTokenMaterial,
  createIdentity,
  createRecovery,
  decryptJson,
  deriveInfraBillingKey,
  deriveLoginSecret,
  encode,
  encryptJson,
  normalizeInfraBillingBaseUrl,
  normalizeInfraBillingToken,
  openApiTokenVaultKey,
  openInfraBillingConfig,
  parseApiToken,
  randomKey,
  ready,
  recordContext,
  recordSchema,
  sealInfraBillingConfig,
  sealVaultKey,
  totp,
  type ApiTokenSummary,
  type DecryptedRecord,
  type Encrypted,
} from "../packages/core/src/index.ts";

describe("MCP server, zero-knowledge API tokens, and infra-billing integration", () => {
  let db: Database;
  let app: FastifyInstance;
  let mockServer: Server;
  let mockBillingUrl = "";

  const ownerId = randomUUID();
  const adminId = randomUUID();
  const vaultId = randomUUID();
  const cloudflareRecordId = randomUUID();
  const totpSecretSeed = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

  let vaultKey: Uint8Array;
  let ownerIdentity: ReturnType<typeof createIdentity>;
  let adminIdentity: ReturnType<typeof createIdentity>;
  let ownerCookie = "";
  let ownerCsrf = "";
  let adminCookie = "";
  let adminCsrf = "";

  const mockState = {
    expectedBearer: "SYNTHETIC-INFRA-BILLING-TOKEN",
    forceMode: "none" as
      "none" | "redirect" | "https-upgrade" | "html" | "gzip",
    lastUserAgent: "",
    patchedAccounts: [] as { uuid: string; body: Record<string, unknown> }[],
    createdProviders: [] as Record<string, unknown>[],
    syncedAccounts: [] as string[],
  };

  async function withForceMode<T>(
    mode: typeof mockState.forceMode,
    fn: () => Promise<T>,
  ): Promise<T> {
    mockState.forceMode = mode;
    try {
      return await fn();
    } finally {
      mockState.forceMode = "none";
    }
  }

  async function sessionSend(
    path: string,
    method: "GET" | "POST" | "PUT" | "DELETE" = "GET",
    body?: unknown,
    who: "owner" | "admin" = "owner",
    extraHeaders?: Record<string, string>,
  ) {
    return app.inject({
      method,
      url: `/api${path}`,
      headers: {
        origin: "http://localhost:5173",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        cookie: who === "owner" ? ownerCookie : adminCookie,
        "x-csrf-token": who === "owner" ? ownerCsrf : adminCsrf,
        ...extraHeaders,
      },
      payload: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function mcpCall(
    rawToken: string,
    payload: unknown,
    method: "POST" | "GET" | "DELETE" = "POST",
  ) {
    return app.inject({
      method,
      url: "/api/mcp",
      headers: {
        ...(rawToken ? { authorization: `Bearer ${rawToken}` } : {}),
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
      },
      payload: method === "POST" ? JSON.stringify(payload) : undefined,
    });
  }

  beforeAll(async () => {
    await ready;
    process.env.ALLOW_PRIVATE_INTEGRATION_URLS = "true";

    mockServer = createServer((req, res) => {
      mockState.lastUserAgent = String(req.headers["user-agent"] ?? "");
      if (mockState.forceMode === "redirect") {
        res.writeHead(302, {
          Location: "http://169.254.169.254/latest/meta-data",
        });
        res.end();
        return;
      }
      if (mockState.forceMode === "https-upgrade") {
        res.writeHead(301, {
          Location: `https://${req.headers.host}${req.url}`,
        });
        res.end();
        return;
      }
      if (mockState.forceMode === "html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><body>Login required</body></html>");
        return;
      }

      const auth = req.headers.authorization;
      if (auth !== `Bearer ${mockState.expectedBearer}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid API token" } }));
        return;
      }

      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const parsedBody = rawBody
          ? (JSON.parse(rawBody) as Record<string, unknown>)
          : {};
        const url = req.url ?? "/";

        res.setHeader("content-type", "application/json");

        if (req.method === "GET" && url === "/api/providers") {
          const payload = JSON.stringify([
            {
              uuid: "00000000-0000-0000-0000-000000000101",
              name: "Hetzner Prod",
              kind: "hetzner",
              loginUrl: "https://console.hetzner.cloud",
              servicesCount: 2,
              balances: [{ amount: "14.50", currency: "EUR" }],
              accounts: [
                {
                  uuid: "00000000-0000-0000-0000-000000000201",
                  providerUuid: "00000000-0000-0000-0000-000000000101",
                  label: "Main",
                  isEnabled: true,
                  isPostpaid: false,
                  balance: "14.50",
                  balanceCurrency: "EUR",
                  lastSyncAt: "2026-12-08T10:00:00.000Z",
                  lastSyncError: null,
                  servicesCount: 2,
                },
              ],
            },
            {
              uuid: "00000000-0000-0000-0000-000000000102",
              name: "Cloudflare Edge",
              kind: "cloudflare",
              loginUrl: "https://dash.cloudflare.com",
              servicesCount: 1,
              balances: [],
              accounts: [
                {
                  uuid: "00000000-0000-0000-0000-000000000202",
                  providerUuid: "00000000-0000-0000-0000-000000000102",
                  label: "DNS",
                  isEnabled: true,
                  isPostpaid: true,
                  balance: null,
                  balanceCurrency: null,
                  lastSyncAt: "2026-12-08T09:00:00.000Z",
                  lastSyncError: "Token expired (401)",
                  servicesCount: 1,
                },
              ],
            },
          ]);
          if (mockState.forceMode === "gzip") {
            res.setHeader("content-encoding", "gzip");
            res.end(gzipSync(Buffer.from(payload, "utf8")));
            return;
          }
          res.end(payload);
          return;
        }

        if (req.method === "GET" && url === "/api/services") {
          res.end(
            JSON.stringify([
              {
                uuid: "00000000-0000-0000-0000-000000000301",
                providerUuid: "00000000-0000-0000-0000-000000000101",
                accountUuid: "00000000-0000-0000-0000-000000000201",
                name: "hel1-vpn-node",
                description: "WireGuard exit node",
                type: "vps",
                externalId: "srv-42",
                meta: { ipv4: "203.0.113.42" },
                countryCode: "FI",
                cost: "9.90",
                currency: "EUR",
                period: "monthly",
                nextBillingAt: "2026-12-12T00:00:00.000Z",
                isActive: true,
                isManaged: true,
              },
            ]),
          );
          return;
        }

        if (req.method === "GET" && url === "/api/analytics/summary") {
          res.end(
            JSON.stringify({
              baseCurrency: "EUR",
              monthlyTotal: "24.90",
              yearlyProjection: "298.80",
              upcomingBillings: [
                {
                  serviceUuid: "00000000-0000-0000-0000-000000000301",
                  daysUntil: 4,
                  covered: true,
                  severity: "warning",
                },
              ],
              overdueBillings: [],
              balanceRunway: [
                {
                  accountUuid: "00000000-0000-0000-0000-000000000201",
                  daysLeft: 18,
                  hoursLeft: 432,
                  severity: "ok",
                },
              ],
              balanceTopUps: [],
            }),
          );
          return;
        }

        const patchMatch = /^\/api\/provider-accounts\/([^/]+)$/.exec(url);
        if (req.method === "PATCH" && patchMatch) {
          const accUuid = decodeURIComponent(patchMatch[1]!);
          mockState.patchedAccounts.push({ uuid: accUuid, body: parsedBody });
          res.end(
            JSON.stringify({
              uuid: accUuid,
              providerUuid: "00000000-0000-0000-0000-000000000102",
              label: "DNS",
            }),
          );
          return;
        }

        const syncMatch = /^\/api\/provider-accounts\/([^/]+)\/sync$/.exec(url);
        if (req.method === "POST" && syncMatch) {
          const accUuid = decodeURIComponent(syncMatch[1]!);
          mockState.syncedAccounts.push(accUuid);
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        if (req.method === "POST" && url === "/api/providers") {
          mockState.createdProviders.push(parsedBody);
          res.end(
            JSON.stringify({
              uuid: "00000000-0000-0000-0000-000000000199",
              name: parsedBody.name,
              kind: parsedBody.kind,
              accounts: [
                {
                  uuid: "00000000-0000-0000-0000-000000000299",
                  label:
                    (parsedBody.account as { label?: string } | undefined)
                      ?.label ?? "Primary",
                },
              ],
            }),
          );
          return;
        }

        res.writeHead(404);
        res.end(JSON.stringify({ error: "Not found" }));
      });
    });

    await new Promise<void>((resolve) => {
      mockServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = mockServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind mock infra-billing server");
    }
    mockBillingUrl = `http://127.0.0.1:${addr.port}`;

    db = await testDatabase();
    await migrate(db);
    app = await buildApp(db, { serveStatic: false, logger: false });
    await app.ready();

    vaultKey = randomKey();
    ownerIdentity = createIdentity("Owner synthetic pass 2026!", ownerId);
    adminIdentity = createIdentity("Admin synthetic pass 2026!", adminId);

    const recovery = createRecovery(vaultKey, vaultId, 1);
    const boot = await app.inject({
      method: "POST",
      url: "/api/auth/bootstrap",
      headers: {
        origin: "http://localhost:5173",
        "content-type": "application/json",
      },
      payload: JSON.stringify({
        setupToken: process.env.SETUP_TOKEN!,
        id: ownerId,
        vaultId,
        vaultName: "MCP Test Vault",
        username: "owner",
        displayName: "Owner",
        identity: ownerIdentity.identity,
        sealedKey: sealVaultKey(
          vaultKey,
          ownerIdentity.identity.publicKey,
          vaultId,
          1,
        ),
        recovery: recovery.box,
        loginSecret: deriveLoginSecret(
          "Owner synthetic pass 2026!",
          "owner",
          "localhost",
        ),
      }),
    });
    expect(boot.statusCode).toBe(200);
    ownerCookie = String(boot.headers["set-cookie"]).split(";")[0]!;
    ownerCsrf = boot.json().csrf;

    // Invite, join, and grant an active admin member.
    const inv = await sessionSend("/invites", "POST");
    expect(inv.statusCode).toBe(200);
    const inviteToken = new URL(inv.json().url).searchParams.get("invite")!;

    const joined = await app.inject({
      method: "POST",
      url: "/api/invites/accept",
      headers: {
        origin: "http://localhost:5173",
        "content-type": "application/json",
      },
      payload: JSON.stringify({
        invite: inviteToken,
        id: adminId,
        username: "admin",
        displayName: "Admin",
        identity: adminIdentity.identity,
        loginSecret: deriveLoginSecret(
          "Admin synthetic pass 2026!",
          "admin",
          "localhost",
        ),
      }),
    });
    expect(joined.statusCode).toBe(200);
    adminCookie = String(joined.headers["set-cookie"]).split(";")[0]!;
    adminCsrf = joined.json().csrf;

    const granted = await sessionSend(`/members/${adminId}/grant`, "POST", {
      publicKey: adminIdentity.identity.publicKey,
      sealedKey: sealVaultKey(
        vaultKey,
        adminIdentity.identity.publicKey,
        vaultId,
        1,
      ),
      epoch: 1,
    });
    expect(granted.statusCode).toBe(200);

    // Seed an encrypted Cloudflare record with secret, custom fields, TOTP, and infraBilling link.
    const initialRecord = recordSchema.parse({
      title: "Cloudflare Edge Token",
      type: "token",
      url: "https://dash.cloudflare.com",
      username: "ops@example.com",
      secret: "SYNTHETIC-CF-API-SECRET-VALUE",
      note: "Internal note never exposed in search",
      folder: "Инфраструктура",
      tags: ["production", "dns"],
      favorite: true,
      totp: {
        secret: totpSecretSeed,
        digits: 6,
        period: 30,
        algorithm: "SHA1",
      },
      fields: [
        {
          name: "Account ID",
          value: "cf-acct-999",
          secret: false,
        },
        {
          name: "Webhook Signing Key",
          value: "SYNTHETIC-WEBHOOK-SIGNING-VALUE",
          secret: true,
        },
      ],
      infraBilling: {
        providerUuid: "00000000-0000-0000-0000-000000000102",
        accountUuid: "00000000-0000-0000-0000-000000000202",
        providerKind: "cloudflare",
        label: "Cloudflare Edge · DNS",
      },
    });
    const putRes = await sessionSend(`/records/${cloudflareRecordId}`, "PUT", {
      baseVersion: 0,
      epoch: 1,
      box: encryptJson(
        initialRecord,
        vaultKey,
        recordContext(vaultId, cloudflareRecordId, 1, 1),
      ),
    });
    expect(putRes.statusCode).toBe(200);
  });

  afterAll(async () => {
    delete process.env.ALLOW_PRIVATE_INTEGRATION_URLS;
    await app?.close();
    await db?.end();
    await new Promise<void>((resolve) => {
      mockServer.close(() => resolve());
    });
  });

  it("seals and unseals vaultKey with domain separation in @vault/core", () => {
    const key = randomKey();
    const tid = randomUUID();
    const vid = randomUUID();
    const { rawToken, registration } = createApiTokenMaterial({
      vaultKey: key,
      vaultId: vid,
      epoch: 3,
      name: "Laptop MCP",
      scope: "full",
      id: tid,
    });
    expect(rawToken.startsWith(`cst_${tid.toLowerCase()}.`)).toBe(true);
    const parsed = parseApiToken(rawToken);
    expect(parsed).not.toBeNull();

    const recovered = openApiTokenVaultKey({
      secret: parsed!.secret,
      box: registration.box,
      vaultId: vid,
      tokenId: tid,
      epoch: 3,
    });
    expect(Buffer.from(recovered).equals(Buffer.from(key))).toBe(true);

    // Wrong epoch or vaultId must fail AEAD authentication.
    expect(() =>
      openApiTokenVaultKey({
        secret: parsed!.secret,
        box: registration.box,
        vaultId: vid,
        tokenId: tid,
        epoch: 4,
      }),
    ).toThrow();
    expect(() =>
      openApiTokenVaultKey({
        secret: parsed!.secret,
        box: registration.box,
        vaultId: randomUUID(),
        tokenId: tid,
        epoch: 3,
      }),
    ).toThrow();

    const cfgBox = sealInfraBillingConfig(
      { baseUrl: "https://billing.example.com/", apiToken: "SYNTHETIC-TOKEN" },
      key,
      vid,
      3,
    );
    expect(openInfraBillingConfig(cfgBox, key, vid, 3)).toEqual({
      baseUrl: "https://billing.example.com",
      apiToken: "SYNTHETIC-TOKEN",
    });
    expect(() => openInfraBillingConfig(cfgBox, key, vid, 2)).toThrow();
  });

  it("enforces SSRF IP/URL blocks and provider credential connector mappings", async () => {
    // Cloud metadata and link-local addresses remain blocked even when allowPrivate=true.
    expect(isBlockedIntegrationIp("169.254.169.254", true)).toBe(true);
    expect(isBlockedIntegrationIp("100.100.100.200", true)).toBe(true);
    expect(isBlockedIntegrationIp("0.0.0.0", true)).toBe(true);
    expect(isBlockedIntegrationIp("fe80::1", true)).toBe(true);
    expect(isBlockedIntegrationIp("fe80::1%eth0", true)).toBe(true);
    expect(isBlockedIntegrationIp("fd00:ec2::254", true)).toBe(true);
    // Hex-encoded IPv4-mapped IPv6 (as produced by URL().hostname), NAT64, and 6to4
    expect(isBlockedIntegrationIp("::ffff:a9fe:a9fe", true)).toBe(true);
    expect(isBlockedIntegrationIp("::ffff:169.254.169.254", true)).toBe(true);
    expect(isBlockedIntegrationIp("64:ff9b::a9fe:a9fe", true)).toBe(true);
    expect(isBlockedIntegrationIp("2002:a9fe:a9fe::1", true)).toBe(true);
    expect(isBlockedIntegrationIp("0:0:0:0:0:0:0:0", true)).toBe(true);

    // Private / loopback blocked when allowPrivate=false, allowed when allowPrivate=true.
    expect(isBlockedIntegrationIp("127.0.0.1", false)).toBe(true);
    expect(isBlockedIntegrationIp("10.10.0.5", false)).toBe(true);
    expect(isBlockedIntegrationIp("192.168.1.2", false)).toBe(true);
    expect(isBlockedIntegrationIp("::1", false)).toBe(true);
    expect(isBlockedIntegrationIp("0:0:0:0:0:0:0:1", false)).toBe(true);
    expect(isBlockedIntegrationIp("::ffff:7f00:1", false)).toBe(true);
    expect(isBlockedIntegrationIp("64:ff9b::7f00:1", false)).toBe(true);
    expect(isBlockedIntegrationIp("2002:7f00:0001::1", false)).toBe(true);
    expect(isBlockedIntegrationIp("127.0.0.1", true)).toBe(false);
    expect(isBlockedIntegrationIp("::ffff:7f00:1", true)).toBe(false);
    expect(isBlockedIntegrationIp("1.1.1.1", false)).toBe(false);
    expect(isBlockedIntegrationIp("2606:4700:4700::1111", false)).toBe(false);

    await expect(
      validateInfraBillingBaseUrl("http://169.254.169.254", true),
    ).rejects.toThrow(/SSRF/);
    await expect(
      validateInfraBillingBaseUrl("http://[::ffff:169.254.169.254]", true),
    ).rejects.toThrow(/SSRF/);
    await expect(
      validateInfraBillingBaseUrl("http://[::ffff:127.0.0.1]:3000", false),
    ).rejects.toThrow(/SSRF/);
    await expect(
      validateInfraBillingBaseUrl("http://127.0.0.1:3000", false),
    ).rejects.toThrow(/SSRF/);
    await expect(
      validateInfraBillingBaseUrl("ftp://example.com", true),
    ).rejects.toThrow(/HTTP/);
    await expect(
      validateInfraBillingBaseUrl("javascript:alert(1)", true),
    ).rejects.toThrow(/HTTP/);
    await expect(
      validateInfraBillingBaseUrl("https://user:pass@example.com", true),
    ).rejects.toThrow(/логин или пароль/);

    // Dual-key connector (porkbun)
    expect(
      mapRecordToProviderCredentials(
        {
          url: "https://porkbun.com",
          username: "pk1_key_id",
          secret: "sk1_secret_part",
          totp: null,
          fields: [],
        },
        "porkbun",
      ),
    ).toEqual({
      token: "pk1_key_id",
      secretKey: "sk1_secret_part",
    });

    // Password + TOTP + baseUrl connector (billmgr)
    expect(
      mapRecordToProviderCredentials(
        {
          url: "https://bill.example.com",
          username: "client42",
          secret: "SYNTHETIC-PASS",
          totp: {
            secret: totpSecretSeed,
            digits: 6,
            period: 30,
            algorithm: "SHA1",
          },
          fields: [{ name: "Project Name", value: "prod-eu", secret: false }],
        },
        "billmgr",
      ),
    ).toEqual({
      baseUrl: "https://bill.example.com",
      username: "client42",
      password: "SYNTHETIC-PASS",
      totpSecret: totpSecretSeed,
      projectName: "prod-eu",
    });

    expect(() =>
      mapRecordToProviderCredentials(
        { url: "", username: "", secret: "abc", totp: null, fields: [] },
        "manual",
      ),
    ).toThrow(/manual/);

    // 0.65.0–0.69.0 connectors: vkcloud (password-based + projectId/pid), serverspace, ishosting, gigahost, ultahost, h2nexus
    expect(
      mapRecordToProviderCredentials(
        {
          url: "https://mcs.mail.ru",
          username: "ops@example.com",
          secret: "SYNTHETIC-VK-PASS",
          totp: null,
          fields: [
            { name: "Project ID", value: "vk-proj-123", secret: false },
            { name: "PID", value: "mcs123456", secret: false },
          ],
        },
        "vkcloud",
      ),
    ).toEqual({
      username: "ops@example.com",
      password: "SYNTHETIC-VK-PASS",
      accountId: "vk-proj-123",
      projectName: "mcs123456",
    });

    // Cabinet login URLs must not be forwarded as API baseUrl unless allowlisted for the connector.
    expect(
      mapRecordToProviderCredentials(
        {
          url: "https://vdsina.ru",
          username: "",
          secret: "SYNTHETIC-VDSINA-TOKEN",
          totp: null,
          fields: [],
        },
        "vdsina",
      ),
    ).toEqual({ token: "SYNTHETIC-VDSINA-TOKEN" });

    expect(
      mapRecordToProviderCredentials(
        {
          url: "https://my.ishosting.io/dashboard",
          username: "",
          secret: "SYNTHETIC-ISH-TOKEN",
          totp: null,
          fields: [],
        },
        "ishosting",
      ),
    ).toEqual({
      token: "SYNTHETIC-ISH-TOKEN",
      baseUrl: "https://my.ishosting.io",
    });

    expect(
      mapRecordToProviderCredentials(
        {
          url: "https://api.serverspace.ru",
          username: "",
          secret: "SYNTHETIC-SS-TOKEN",
          totp: null,
          fields: [],
        },
        "serverspace",
      ),
    ).toEqual({
      token: "SYNTHETIC-SS-TOKEN",
      baseUrl: "https://api.serverspace.ru",
    });

    for (const kind of [
      "gigahost",
      "ultahost",
      "h2nexus",
      "senko",
      "tubehosting",
    ] as const) {
      expect(
        mapRecordToProviderCredentials(
          {
            url: "",
            username: "",
            secret: `SYNTHETIC-${kind}-KEY`,
            totp: null,
            fields: [],
          },
          kind,
        ),
      ).toEqual({ token: `SYNTHETIC-${kind}-KEY` });
    }
  });

  it("normalizes /api URLs and Bearer prefixes, handles gzip/HTML/HTTPS redirects, and falls back across pinned addresses", async () => {
    expect(
      normalizeInfraBillingBaseUrl("https://billing.example.com/api/"),
    ).toBe("https://billing.example.com");
    expect(
      normalizeInfraBillingBaseUrl("https://example.com/billing/API"),
    ).toBe("https://example.com/billing");
    expect(normalizeInfraBillingBaseUrl("http://api:3000/")).toBe(
      "http://api:3000",
    );
    expect(normalizeInfraBillingToken("  Bearer ib_test_token  ")).toBe(
      "ib_test_token",
    );
    expect(normalizeInfraBillingToken("ib_test_token")).toBe("ib_test_token");

    // Connecting with trailing /api and accidental "Bearer " prefix succeeds and sends User-Agent.
    await withForceMode("gzip", async () => {
      const snap = await fetchInfraBillingSnapshot({
        baseUrl: `${mockBillingUrl}/api/`,
        apiToken: `Bearer ${mockState.expectedBearer}`,
      });
      expect(snap.baseUrl).toBe(mockBillingUrl);
      expect(snap.summary.providersCount).toBe(2);
      expect(mockState.lastUserAgent).toMatch(/^Custodian\//);
    });

    // Non-JSON 200 HTML response fails loudly instead of returning an empty snapshot.
    await withForceMode("html", async () => {
      await expect(
        fetchInfraBillingSnapshot({
          baseUrl: mockBillingUrl,
          apiToken: mockState.expectedBearer,
        }),
      ).rejects.toThrow(/вернул не JSON/);
    });

    // Same-host HTTP -> HTTPS redirect reports a clear HTTPS hint.
    await withForceMode("https-upgrade", async () => {
      await expect(
        fetchInfraBillingSnapshot({
          baseUrl: mockBillingUrl,
          apiToken: mockState.expectedBearer,
        }),
      ).rejects.toThrow(/https:\/\//);
    });

    // Multi-address pinned lookup falls back from an unreachable IPv6 entry to a reachable IPv4 address.
    const parsedMock = new URL(`${mockBillingUrl}/api/providers`);
    const fallbackRes = await pinnedHttpRequest(
      parsedMock,
      {
        baseUrl: mockBillingUrl,
        host: "billing.test",
        addresses: [
          { address: "2001:db8::1", family: 6 },
          { address: "127.0.0.1", family: 4 },
        ],
      },
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${mockState.expectedBearer}`,
        },
      },
    );
    expect(fallbackRes.statusCode).toBe(200);
    expect(JSON.parse(fallbackRes.text)).toHaveLength(2);
  });

  it("allows both owner and active admin to manage API tokens and stores zero plaintext keys in DB", async () => {
    const readMat = createApiTokenMaterial({
      vaultKey,
      vaultId,
      epoch: 1,
      name: "Admin Read Token",
      scope: "read",
    });
    const fullMat = createApiTokenMaterial({
      vaultKey,
      vaultId,
      epoch: 1,
      name: "Owner Full Token",
      scope: "full",
    });

    const createRead = await sessionSend(
      "/tokens",
      "POST",
      readMat.registration,
      "admin",
    );
    expect(createRead.statusCode).toBe(200);
    expect(createRead.json().scope).toBe("read");
    expect(createRead.json().createdByName).toBe("Admin");

    const createFull = await sessionSend(
      "/tokens",
      "POST",
      fullMat.registration,
      "owner",
    );
    expect(createFull.statusCode).toBe(200);
    expect(createFull.json().scope).toBe("full");

    const listRes = await sessionSend("/tokens", "GET", undefined, "admin");
    expect(listRes.statusCode).toBe(200);
    const listed = listRes.json() as ApiTokenSummary[];
    expect(listed.map((t) => t.name)).toEqual(
      expect.arrayContaining(["Admin Read Token", "Owner Full Token"]),
    );

    // Inspect raw SQL rows: neither rawToken nor raw vaultKey bytes exist in DB.
    const rawRows = await db.query("SELECT * FROM api_tokens");
    const serializedDb = JSON.stringify(rawRows.rows);
    expect(serializedDb).not.toContain(readMat.rawToken.split(".")[1]!);
    expect(serializedDb).not.toContain(readMat.registration.verifier);

    // Exercise MCP JSON-RPC protocol, read/write scopes, search oracle safety, TOTP, and single-use env tickets.
    const get405 = await mcpCall(readMat.rawToken, undefined, "GET");
    expect(get405.statusCode).toBe(405);
    expect(get405.headers.allow).toBe("POST");

    const unauth = await mcpCall("", {
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
    });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.headers["www-authenticate"]).toContain("Bearer");

    const initRes = await mcpCall(readMat.rawToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    expect(initRes.statusCode).toBe(200);
    expect(initRes.json().result.protocolVersion).toBe("2025-03-26");
    expect(initRes.json().result.serverInfo.name).toBe("custodian");

    // Notification without id returns 202 Accepted with empty body.
    const notifRes = await mcpCall(readMat.rawToken, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notifRes.statusCode).toBe(202);
    expect(notifRes.body).toBe("");

    // tools/list filters write tools for read scope and exposes all 7 for full scope.
    const readTools = (
      await mcpCall(readMat.rawToken, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      })
    ).json().result.tools as { name: string }[];
    expect(readTools.map((t) => t.name)).toEqual([
      "search_records",
      "get_record_secret",
      "get_totp_code",
      "prepare_env_injection",
      "infra_billing_overview",
    ]);

    const fullTools = (
      await mcpCall(fullMat.rawToken, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/list",
      })
    ).json().result.tools as { name: string }[];
    expect(fullTools).toHaveLength(7);

    // search_records finds metadata without leaking secret/note/totp/field values.
    const searchRes = await mcpCall(readMat.rawToken, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "search_records",
        arguments: { query: "Cloudflare", hasInfraBilling: true },
      },
    });
    const searchText = searchRes.json().result.content[0].text as string;
    expect(searchText).not.toContain("SYNTHETIC-CF-API-SECRET-VALUE");
    expect(searchText).not.toContain("SYNTHETIC-WEBHOOK-SIGNING-VALUE");
    expect(searchText).not.toContain(totpSecretSeed);
    expect(searchText).not.toContain("Internal note never exposed");
    const searchData = JSON.parse(searchText);
    expect(searchData.totalMatched).toBe(1);
    expect(searchData.records[0].fieldNames).toEqual([
      "Account ID",
      "Webhook Signing Key",
    ]);

    // Searching by secret substring must return 0 matches (no search oracle).
    const oracleSearch = await mcpCall(readMat.rawToken, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "search_records",
        arguments: { query: "SYNTHETIC-CF-API-SECRET" },
      },
    });
    expect(
      JSON.parse(oracleSearch.json().result.content[0].text).totalMatched,
    ).toBe(0);

    // get_record_secret returns secret & fields, hides raw totp seed, and audits.
    const secretRes = await mcpCall(readMat.rawToken, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "get_record_secret",
        arguments: { recordId: cloudflareRecordId },
      },
    });
    const secretBody = secretRes.json().result.content[0].text as string;
    expect(secretBody).not.toContain(totpSecretSeed);
    const parsedSecret = JSON.parse(secretBody);
    expect(parsedSecret.secret).toBe("SYNTHETIC-CF-API-SECRET-VALUE");
    expect(parsedSecret.hasTotp).toBe(true);

    // get_totp_code returns valid live RFC 6238 code without seed.
    const totpRes = await mcpCall(readMat.rawToken, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "get_totp_code",
        arguments: { recordId: cloudflareRecordId },
      },
    });
    const totpText = totpRes.json().result.content[0].text as string;
    expect(totpText).not.toContain(totpSecretSeed);
    const totpJson = JSON.parse(totpText);
    expect(totpJson.code).toMatch(/^\d{6}$/);
    expect(
      totp({
        secret: totpSecretSeed,
        digits: 6,
        period: 30,
        algorithm: "SHA1",
      }).code,
    ).toBe(totpJson.code);

    // prepare_env_injection + single-use /api/mcp/env redemption without Origin/CSRF.
    const envPrep = await mcpCall(readMat.rawToken, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "prepare_env_injection",
        arguments: {
          recordId: cloudflareRecordId,
          prefix: "CF",
          format: "shell",
          includeTotp: true,
        },
      },
    });
    const envPrepText = envPrep.json().result.content[0].text as string;
    expect(envPrepText).not.toContain("SYNTHETIC-CF-API-SECRET-VALUE");
    expect(envPrepText).not.toContain("SYNTHETIC-WEBHOOK-SIGNING-VALUE");
    const envPrepData = JSON.parse(envPrepText);
    expect(envPrepData.variableNames).toEqual([
      "CF_SECRET",
      "CF_USERNAME",
      "CF_URL",
      "CF_TOTP",
      "CF_FIELD_ACCOUNT_ID",
      "CF_FIELD_WEBHOOK_SIGNING_KEY",
    ]);

    const redeem1 = await app.inject({
      method: "POST",
      url: "/api/mcp/env",
      headers: { "x-custodian-ticket": envPrepData.ticket },
    });
    expect(redeem1.statusCode).toBe(200);
    expect(redeem1.body).toContain(
      "export CF_SECRET='SYNTHETIC-CF-API-SECRET-VALUE'",
    );
    expect(redeem1.body).toContain("export CF_FIELD_ACCOUNT_ID='cf-acct-999'");

    // Second redemption of the single-use ticket must return 410 Gone.
    const redeem2 = await app.inject({
      method: "POST",
      url: "/api/mcp/env",
      headers: { "x-custodian-ticket": envPrepData.ticket },
    });
    expect(redeem2.statusCode).toBe(410);

    // Oversized JSON-RPC batch (>20) is rejected with Invalid Request (-32600).
    const hugeBatch = await mcpCall(
      readMat.rawToken,
      Array.from({ length: 21 }, (_, idx) => ({
        jsonrpc: "2.0",
        id: idx + 1,
        method: "ping",
      })),
    );
    expect(hugeBatch.statusCode).toBe(400);
    expect(hugeBatch.json().error.code).toBe(-32600);

    // save_record is blocked for read token and version-safe + TOTP-preserving for full token.
    const readDenied = await mcpCall(readMat.rawToken, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "save_record",
        arguments: { title: "Blocked", type: "note" },
      },
    });
    expect(readDenied.json().result.isError).toBe(true);
    expect(readDenied.json().result.content[0].text).toContain("read");

    // Update existing Cloudflare record via save_record without passing totp -> must preserve existing TOTP!
    const updateRes = await mcpCall(fullMat.rawToken, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "save_record",
        arguments: {
          recordId: cloudflareRecordId,
          baseVersion: 1,
          title: "Cloudflare Edge Token",
          type: "token",
          url: "https://dash.cloudflare.com",
          username: "ops@example.com",
          secret: "rotated-test-value",
          folder: "Инфраструктура",
          tags: ["production", "dns", "rotated"],
          favorite: true,
          fields: [{ name: "Account ID", value: "cf-acct-999", secret: false }],
        },
      },
    });
    expect(updateRes.json().result.isError).toBe(false);
    expect(JSON.parse(updateRes.json().result.content[0].text).version).toBe(2);

    // Stale baseVersion must fail with conflict error.
    const staleRes = await mcpCall(fullMat.rawToken, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "save_record",
        arguments: {
          recordId: cloudflareRecordId,
          baseVersion: 1,
          title: "Stale",
          type: "token",
        },
      },
    });
    expect(staleRes.json().result.isError).toBe(true);
    expect(staleRes.json().result.content[0].text).toContain("Конфликт версий");

    // Confirm TOTP still works after save_record update!
    const totpAfterUpdate = await mcpCall(readMat.rawToken, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "get_totp_code",
        arguments: { recordId: cloudflareRecordId },
      },
    });
    expect(totpAfterUpdate.json().result.isError).toBe(false);

    // Revoking the read token immediately blocks MCP requests with it.
    const delRead = await sessionSend(
      `/tokens/${readMat.registration.id}`,
      "DELETE",
      undefined,
      "owner",
    );
    expect(delRead.statusCode).toBe(200);
    const afterRevoke = await mcpCall(readMat.rawToken, {
      jsonrpc: "2.0",
      id: 13,
      method: "ping",
    });
    expect(afterRevoke.statusCode).toBe(401);
  });

  it("connects infra-billing, blocks redirects, cross-references overview, pushes secrets without LLM exposure, and rotates keys", async () => {
    const fullMat = createApiTokenMaterial({
      vaultKey,
      vaultId,
      epoch: 1,
      name: "Billing Ops Full",
      scope: "full",
    });
    expect(
      (await sessionSend("/tokens", "POST", fullMat.registration)).statusCode,
    ).toBe(200);

    const cfg = {
      baseUrl: mockBillingUrl,
      apiToken: mockState.expectedBearer,
    };
    const sealedCfg = sealInfraBillingConfig(cfg, vaultKey, vaultId, 1);

    const putInt = await sessionSend(
      "/integrations/infra-billing",
      "PUT",
      { epoch: 1, box: sealedCfg },
      "admin",
    );
    expect(putInt.statusCode).toBe(200);
    expect(putInt.json().updatedByName).toBe("Admin");

    // Verify DB stores only ciphertext for vault_integrations.
    const rawInt = JSON.stringify(
      (await db.query("SELECT * FROM vault_integrations")).rows,
    );
    expect(rawInt).not.toContain(mockBillingUrl);
    expect(rawInt).not.toContain(mockState.expectedBearer);

    // Missing or invalid X-Custodian-Integration-Key header is rejected with 401.
    expect(
      (
        await sessionSend(
          "/integrations/infra-billing/snapshot",
          "POST",
          undefined,
        )
      ).statusCode,
    ).toBe(401);

    const integrationHeaders = {
      "x-custodian-integration-key": encode(
        deriveInfraBillingKey(vaultKey, vaultId, 1),
      ),
    };

    // Verify HTTP redirects from infra-billing are blocked (redirect: "error").
    const redirectSnap = await withForceMode("redirect", () =>
      sessionSend(
        "/integrations/infra-billing/snapshot",
        "POST",
        undefined,
        "owner",
        integrationHeaders,
      ),
    );
    expect(redirectSnap.statusCode).toBe(502);

    // Normal snapshot succeeds and maps attention counts & service IP address.
    const snapRes = await sessionSend(
      "/integrations/infra-billing/snapshot",
      "POST",
      undefined,
      "owner",
      integrationHeaders,
    );
    expect(snapRes.statusCode).toBe(200);
    const snapshot = snapRes.json() as InfraBillingSnapshot;
    expect(snapshot.summary.providersCount).toBe(2);
    expect(snapshot.summary.servicesCount).toBe(1);
    expect(snapshot.summary.attentionCount).toBe(2);
    expect(snapshot.services[0]?.address).toBe("203.0.113.42");

    // Verify web client helpers on this snapshot.
    const storedRecordsRes = await sessionSend("/records");
    const decryptedRecords: DecryptedRecord[] = (
      storedRecordsRes.json() as {
        id: string;
        version: number;
        epoch: number;
        box: Encrypted;
        updatedAt: string;
        updatedBy: string;
        deletedAt: string | null;
      }[]
    ).map((r) => ({
      ...r,
      data: recordSchema.parse(
        decryptJson(
          r.box,
          vaultKey,
          recordContext(vaultId, r.id, r.version, r.epoch),
        ),
      ),
    }));
    const attentionMap = buildBillingAttentionMap(decryptedRecords, snapshot);
    expect(attentionMap.get(cloudflareRecordId)).toEqual({
      state: "failed",
      label: "Ошибка синхронизации в infra-billing: Token expired (401)",
    });
    const resolved = resolveRecordBillingDetails(
      decryptedRecords[0]!.data.infraBilling,
      snapshot,
    );
    expect(resolved?.state).toBe("failed");

    const candidates = buildInfraBillingImportCandidates(
      snapshot,
      decryptedRecords,
    );
    expect(candidates).toHaveLength(3); // 2 accounts + 1 VPS service
    expect(
      candidates.find(
        (c) => c.key === "account:00000000-0000-0000-0000-000000000202",
      )?.alreadyLinked,
    ).toBe(true);
    expect(
      candidates.find(
        (c) => c.key === "service:00000000-0000-0000-0000-000000000301",
      )?.record.type,
    ).toBe("ssh");
    expect(
      buildInfraBillingLinkOptions(
        snapshot,
        decryptedRecords[0]!.data.infraBilling,
      ).length,
    ).toBe(4);
    expect(matchesRecordQuery(decryptedRecords[0]!, "cloudflare")).toBe(true);

    // MCP search_records with includeBillingSummary attaches live billingSummary without secrets!
    const enrichedSearch = await mcpCall(fullMat.rawToken, {
      jsonrpc: "2.0",
      id: 19,
      method: "tools/call",
      params: {
        name: "search_records",
        arguments: {
          query: "Cloudflare",
          includeBillingSummary: true,
        },
      },
    });
    const enrichedText = enrichedSearch.json().result.content[0].text as string;
    expect(enrichedText).not.toContain("rotated-test-value");
    const enrichedData = JSON.parse(enrichedText);
    expect(enrichedData.records[0].billingSummary).toMatchObject({
      providerName: "Cloudflare Edge",
      accountLabel: "DNS",
      lastSyncError: "Token expired (401)",
    });

    // MCP infra_billing_overview cross-references the linked Custodian record.
    const overviewMcp = await mcpCall(fullMat.rawToken, {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: {
        name: "infra_billing_overview",
        arguments: { onlyAttention: true },
      },
    });
    expect(overviewMcp.json().result.isError).toBe(false);
    const overviewData = JSON.parse(
      overviewMcp.json().result.content[0].text as string,
    );
    expect(overviewData.linkedRecordsCount).toBe(1);
    expect(
      overviewData.providers[0].accounts[0].linkedRecords[0].recordId,
    ).toBe(cloudflareRecordId);

    // MCP push_secret_to_infra_billing rotates the key directly into mock infra-billing without returning secret to LLM!
    const pushMcp = await mcpCall(fullMat.rawToken, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "push_secret_to_infra_billing",
        arguments: {
          recordId: cloudflareRecordId,
          mode: "update-account",
        },
      },
    });
    expect(pushMcp.json().result.isError).toBe(false);
    const pushText = pushMcp.json().result.content[0].text as string;
    expect(pushText).not.toContain("rotated-test-value");
    const pushData = JSON.parse(pushText);
    expect(pushData.synced).toBe(true);
    expect(pushData.recordVersion).toBe(3);
    expect(mockState.patchedAccounts).toEqual([
      {
        uuid: "00000000-0000-0000-0000-000000000202",
        body: {
          token: "rotated-test-value",
          accountId: "cf-acct-999",
        },
      },
    ]);
    expect(mockState.syncedAccounts).toContain(
      "00000000-0000-0000-0000-000000000202",
    );

    // Web UI /api/integrations/infra-billing/push in create-provider mode.
    const webPush = await sessionSend(
      "/integrations/infra-billing/push",
      "POST",
      {
        recordId: cloudflareRecordId,
        record: {
          url: "https://console.hetzner.cloud",
          username: "",
          secret: "SYNTHETIC-NEW-HETZNER-TOKEN",
          totp: null,
          fields: [],
        },
        target: {
          mode: "create-provider",
          name: "Hetzner Staging",
          providerKind: "hetzner",
          accountLabel: "Staging",
          triggerSync: true,
        },
      },
      "owner",
      integrationHeaders,
    );
    expect(webPush.statusCode).toBe(200);
    expect(webPush.json().providerUuid).toBe(
      "00000000-0000-0000-0000-000000000199",
    );
    expect(mockState.createdProviders[0]).toMatchObject({
      name: "Hetzner Staging",
      kind: "hetzner",
      account: {
        label: "Staging",
        token: "SYNTHETIC-NEW-HETZNER-TOKEN",
      },
    });

    // Finally: Revoke admin & rotate vault key to epoch 2!
    // Old-epoch API tokens must be purged, and vault_integrations must be re-encrypted to epoch 2!
    const nextVaultKey = randomKey();
    const nextRecovery = createRecovery(nextVaultKey, vaultId, 2);
    const rotated = await rotateVaultKeys({
      vaultId,
      currentEpoch: 1,
      currentVaultKey: vaultKey,
      nextVaultKey,
      revokeId: adminId,
      recoveryBox: nextRecovery.box,
      isActive: () => true,
      client: async <T>(
        path: string,
        method = "GET",
        body?: unknown,
      ): Promise<T> => {
        const res = await sessionSend(
          path,
          method as "GET" | "POST" | "PUT" | "DELETE",
          body,
          "owner",
        );
        if (res.statusCode >= 400) {
          throw new Error(
            `Rotation request ${method} ${path} failed: ${res.body}`,
          );
        }
        return res.json() as T;
      },
    });
    expect(rotated).toBe(true);

    // Old epoch=1 MCP token is purged and rejected with 401.
    const oldTokenAfterRotation = await mcpCall(fullMat.rawToken, {
      jsonrpc: "2.0",
      id: 99,
      method: "ping",
    });
    expect(oldTokenAfterRotation.statusCode).toBe(401);
    expect((await sessionSend("/tokens")).json()).toEqual([]);

    // Integration config is now at epoch 2 and decrypts cleanly with nextVaultKey!
    const intAfterRotation = (
      await sessionSend("/integrations/infra-billing")
    ).json();
    expect(intAfterRotation.configured).toBe(true);
    expect(intAfterRotation.epoch).toBe(2);
    expect(
      openInfraBillingConfig(
        intAfterRotation.box as Encrypted,
        nextVaultKey,
        vaultId,
        2,
      ),
    ).toEqual(cfg);
  });
});
