import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  apiTokenScopeSchema,
  b64,
  decode,
  decryptJson,
  deriveApiTokenVerifier,
  encode,
  encryptJson,
  encryptedSchema,
  erase,
  openApiTokenVaultKey,
  parseApiToken,
  randomKey,
  ready,
  stripTrailingSlashes,
  uuid,
  type ApiTokenScope,
  type ApiTokenSummary,
  type Encrypted,
} from "../../../../packages/core/src/index.ts";
import { config } from "../config.ts";
import { lockVault, transaction, type Database } from "../db.ts";
import { HttpError, active, audit } from "../http.ts";
import { passwordHash, verifyPassword } from "../security.ts";

const MAX_TOKENS_PER_VAULT = 100;
const ENV_TICKET_TTL_MS = 60_000;
const MAX_ENV_TICKETS = 64;
// Run the same KDF for unknown token IDs to avoid a fast token-existence oracle.
const DUMMY_TOKEN_HASH =
  "scrypt$65536$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

export type AuthenticatedApiToken = {
  tokenId: string;
  tokenName: string;
  scope: ApiTokenScope;
  userId: string;
  vaultId: string;
  epoch: number;
  vaultKey: Uint8Array;
};

type EnvTicketEntry = {
  id: string;
  recordId: string;
  userId: string;
  tokenName: string;
  format: "shell" | "dotenv" | "json";
  expiresAt: number;
  box: Encrypted;
};

const envTickets = new Map<string, EnvTicketEntry>();

function pruneExpiredTickets(now = Date.now()) {
  for (const [key, entry] of envTickets) {
    if (entry.expiresAt <= now) envTickets.delete(key);
  }
}

const ticketContext = (id: string) => `custodian:mcp-env-ticket:v1:${id}`;

export async function createEnvInjectionTicket({
  recordId,
  userId,
  tokenName,
  variables,
  format = "shell",
}: {
  recordId: string;
  userId: string;
  tokenName: string;
  variables: Record<string, string>;
  format?: "shell" | "dotenv" | "json";
}): Promise<{
  ticket: string;
  expiresInSeconds: number;
  variableNames: string[];
  command: string;
}> {
  await ready;
  const now = Date.now();
  pruneExpiredTickets(now);
  while (envTickets.size >= MAX_ENV_TICKETS) {
    const oldest = envTickets.keys().next().value;
    if (!oldest) break;
    envTickets.delete(oldest);
  }
  const id = crypto.randomUUID();
  const ephemeralKey = randomKey();
  try {
    const box = encryptJson(variables, ephemeralKey, ticketContext(id));
    const ticket = `${id}.${encode(ephemeralKey)}`;
    envTickets.set(id, {
      id,
      recordId,
      userId,
      tokenName,
      format,
      expiresAt: now + ENV_TICKET_TTL_MS,
      box,
    });
    const endpoint = `${stripTrailingSlashes(config.origin)}/api/mcp/env`;
    const command =
      format === "shell"
        ? `eval "$(curl -fsSL -X POST '${endpoint}' -H 'X-Custodian-Ticket: ${ticket}')"`
        : `curl -fsSL -X POST '${endpoint}' -H 'X-Custodian-Ticket: ${ticket}'`;
    return {
      ticket,
      expiresInSeconds: Math.floor(ENV_TICKET_TTL_MS / 1000),
      variableNames: Object.keys(variables),
      command,
    };
  } finally {
    erase(ephemeralKey);
  }
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function formatEnvOutput(
  variables: Record<string, string>,
  format: "shell" | "dotenv" | "json",
): { contentType: string; body: string } {
  if (format === "json") {
    return {
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify(variables),
    };
  }
  if (format === "dotenv") {
    const lines = Object.entries(variables).map(
      ([k, v]) => `${k}=${JSON.stringify(v)}`,
    );
    return {
      contentType: "text/plain; charset=utf-8",
      body: lines.join("\n") + (lines.length ? "\n" : ""),
    };
  }
  const lines = Object.entries(variables).map(
    ([k, v]) => `export ${k}=${shellSingleQuote(v)}`,
  );
  return {
    contentType: "text/plain; charset=utf-8",
    body: lines.join("\n") + (lines.length ? "\n" : ""),
  };
}

export async function authenticateApiToken(
  req: FastifyRequest,
  db: Database,
): Promise<AuthenticatedApiToken> {
  await ready;
  const header = req.headers.authorization;
  if (
    typeof header !== "string" ||
    header.slice(0, 7).toLowerCase() !== "bearer "
  ) {
    throw new HttpError(
      401,
      "Укажите заголовок Authorization: Bearer <токен>.",
    );
  }
  const raw = header.slice(7).trim();
  const parsed = parseApiToken(raw);
  if (!parsed) {
    throw new HttpError(401, "Недействительный API-токен.");
  }

  try {
    const { rows } = await db.query(
      `SELECT t.id, t.vault_id, t.user_id, t.name, t.scope, t.epoch, t.verifier_hash, t.box,
              u.status AS user_status, u.sealed_key, v.epoch AS vault_epoch
       FROM api_tokens t
       JOIN users u ON u.id = t.user_id
       JOIN vaults v ON v.id = t.vault_id
       WHERE t.id = $1`,
      [parsed.id],
    );
    const row = rows[0];
    const verifier = deriveApiTokenVerifier(parsed.secret, parsed.id);
    const valid = await verifyPassword(
      verifier,
      row ? String(row.verifier_hash) : DUMMY_TOKEN_HASH,
    );
    if (!row || !valid) {
      throw new HttpError(401, "API-токен не найден или отозван.");
    }
    if (
      row.user_status !== "active" ||
      !row.sealed_key ||
      row.epoch !== row.vault_epoch
    ) {
      throw new HttpError(
        401,
        "API-токен недействителен: доступ участника или ключ хранилища изменился.",
      );
    }

    const vaultKey = openApiTokenVaultKey({
      secret: parsed.secret,
      box: row.box as Encrypted,
      vaultId: row.vault_id as string,
      tokenId: row.id as string,
      epoch: row.epoch as number,
    });

    await db.query("UPDATE api_tokens SET last_used_at = now() WHERE id = $1", [
      row.id,
    ]);

    return {
      tokenId: row.id as string,
      tokenName: row.name as string,
      scope: row.scope as ApiTokenScope,
      userId: row.user_id as string,
      vaultId: row.vault_id as string,
      epoch: row.epoch as number,
      vaultKey,
    };
  } finally {
    erase(parsed.secret);
  }
}

export function sanitizeEnvVarSuffix(name: string): string {
  const upper = name.trim().toUpperCase();
  let out = "";
  let prevUnderscore = true;
  for (let i = 0; i < upper.length && out.length < 48; i += 1) {
    const code = upper.charCodeAt(i);
    const isAlphaNum = (code >= 65 && code <= 90) || (code >= 48 && code <= 57);
    if (isAlphaNum) {
      out += upper[i]!;
      prevUnderscore = false;
    } else if (!prevUnderscore) {
      out += "_";
      prevUnderscore = true;
    }
  }
  if (out.endsWith("_")) {
    out = out.slice(0, -1);
  }
  return out;
}

export function registerTokenRoutes(app: FastifyInstance, db: Database) {
  app.get("/api/tokens", async (req): Promise<ApiTokenSummary[]> => {
    active(req);
    const { rows } = await db.query(
      `SELECT t.id, t.name, t.prefix, t.scope, t.epoch, t.user_id,
              u.display_name, t.created_at, t.last_used_at
       FROM api_tokens t
       JOIN users u ON u.id = t.user_id
       JOIN vaults v ON v.id = t.vault_id
       WHERE t.epoch = v.epoch AND u.status = 'active'
       ORDER BY t.created_at DESC, t.id`,
    );
    return rows.map((r) => ({
      id: r.id as string,
      name: r.name as string,
      prefix: r.prefix as string,
      scope: r.scope as ApiTokenScope,
      epoch: r.epoch as number,
      createdBy: r.user_id as string,
      createdByName: r.display_name as string,
      createdAt: (r.created_at as Date).toISOString(),
      lastUsedAt: r.last_used_at
        ? (r.last_used_at as Date).toISOString()
        : null,
    }));
  });

  app.post("/api/tokens", async (req): Promise<ApiTokenSummary> => {
    const a = active(req);
    const input = z
      .object({
        id: uuid,
        name: z.string().trim().min(1).max(80),
        prefix: z.string().regex(/^cst_[0-9a-f]{8}_[A-Za-z0-9_-]{4}$/i),
        scope: apiTokenScopeSchema.default("read"),
        epoch: z.number().int().positive(),
        verifier: b64.length(43),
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
      const count = await c.query(
        "SELECT count(*)::int AS count FROM api_tokens WHERE vault_id = $1",
        [vault.id],
      );
      if ((count.rows[0]?.count ?? 0) >= MAX_TOKENS_PER_VAULT) {
        throw new HttpError(
          400,
          `Достигнут лимит API-токенов (${MAX_TOKENS_PER_VAULT}). Отзовите неиспользуемые токены.`,
        );
      }
      const normalizedId = input.id.toLowerCase();
      const verifierHash = await passwordHash(input.verifier);
      const { rows } = await c.query(
        `INSERT INTO api_tokens(id, vault_id, user_id, name, prefix, scope, epoch, verifier_hash, box)
         VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id, name, prefix, scope, epoch, created_at, last_used_at`,
        [
          normalizedId,
          vault.id,
          a.user.id,
          input.name,
          input.prefix,
          input.scope,
          input.epoch,
          verifierHash,
          input.box,
        ],
      );
      await audit(c, a.user.id, "token.created", normalizedId, {
        name: input.name,
        scope: input.scope,
      });
      const r = rows[0]!;
      return {
        id: r.id as string,
        name: r.name as string,
        prefix: r.prefix as string,
        scope: r.scope as ApiTokenScope,
        epoch: r.epoch as number,
        createdBy: a.user.id,
        createdByName: live.rows[0]!.display_name as string,
        createdAt: (r.created_at as Date).toISOString(),
        lastUsedAt: null,
      };
    });
  });

  app.delete("/api/tokens/:id", async (req) => {
    const a = active(req);
    const id = z.object({ id: uuid }).parse(req.params).id.toLowerCase();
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
      const deleted = await c.query(
        "DELETE FROM api_tokens WHERE id = $1 RETURNING name, scope",
        [id],
      );
      if (!deleted.rowCount) {
        throw new HttpError(404, "API-токен не найден.");
      }
      await audit(c, a.user.id, "token.revoked", id, {
        name: deleted.rows[0]!.name,
        scope: deleted.rows[0]!.scope,
      });
    });
    return { ok: true };
  });

  app.post(
    "/api/mcp/env",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, reply) => {
      await ready;
      pruneExpiredTickets();
      const rawHeader = req.headers["x-custodian-ticket"];
      const ticket = typeof rawHeader === "string" ? rawHeader.trim() : "";
      const match =
        /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/i.exec(
          ticket,
        );
      if (!match) {
        throw new HttpError(401, "Недействительный одноразовый тикет.");
      }
      const id = match[1]!.toLowerCase();
      const entry = envTickets.get(id);
      // Single-use: remove immediately before attempting decryption.
      envTickets.delete(id);
      if (!entry || entry.expiresAt <= Date.now()) {
        throw new HttpError(
          410,
          "Одноразовый тикет истёк или уже использован.",
        );
      }
      let key: Uint8Array | null = null;
      try {
        key = decode(match[2]!);
        const variables = decryptJson<Record<string, string>>(
          entry.box,
          key,
          ticketContext(id),
        );
        await audit(db, entry.userId, "mcp.env_redeemed", entry.recordId, {
          token: entry.tokenName,
        });
        const out = formatEnvOutput(variables, entry.format);
        return reply
          .header("Cache-Control", "no-store")
          .type(out.contentType)
          .send(out.body);
      } catch {
        throw new HttpError(401, "Не удалось проверить одноразовый тикет.");
      } finally {
        erase(key);
      }
    },
  );
}
