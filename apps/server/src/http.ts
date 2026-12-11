import type { FastifyReply, FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import { z } from "zod";
import {
  b64,
  identitySchema,
  type Encrypted,
  type Member,
  type StoredRecord,
} from "../../../packages/core/src/schemas.ts";
import { config } from "./config.ts";
import { type Database } from "./db.ts";
import { hash, token } from "./security.ts";

export class HttpError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export type UserRow = {
  id: string;
  username: string;
  display_name: string;
  role: "owner" | "admin";
  status: "pending" | "active" | "suspended";
  password_hash: string | null;
  password_login_version: number;
  identity: z.infer<typeof identitySchema>;
  sealed_key: string | null;
  created_at: Date;
};

export type Auth = {
  user: UserRow;
  sessionHash: string;
  csrf: string;
  method: string;
  authenticatedAt: Date;
  credentialId: string | null;
};

declare module "fastify" {
  interface FastifyRequest {
    auth: Auth | null;
  }
}

export const username = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9_.-]{3,64}$/);
export const loginSecret = b64.length(43);
export const displayName = z.string().trim().min(1).max(100);

export function sessionCookieName() {
  return config.secure ? "__Host-vault-session" : "vault-session";
}

export const member = (row: UserRow): Member => ({
  id: row.id,
  username: row.username,
  displayName: row.display_name,
  role: row.role,
  status: row.status,
  publicKey: row.identity.publicKey,
  createdAt: row.created_at.toISOString(),
});

export const mapRecord = (r: Record<string, unknown>): StoredRecord => ({
  id: r.id as string,
  version: r.version as number,
  epoch: r.epoch as number,
  box: r.box as StoredRecord["box"],
  updatedAt: (r.updated_at as Date).toISOString(),
  updatedBy: r.updated_by as string,
  deletedAt: r.deleted_at ? (r.deleted_at as Date).toISOString() : null,
});

export async function audit(
  db: Database | PoolClient,
  userId: string | null,
  action: string,
  target: string | null = null,
  detail: unknown = {},
) {
  await db.query(
    "INSERT INTO audit(user_id,action,target,detail) VALUES($1,$2,$3,$4)",
    [userId, action, target, JSON.stringify(detail)],
  );
}

export async function insertSession(
  db: Database | PoolClient,
  userId: string,
  method: string,
  credentialId: string | null = null,
) {
  const raw = token();
  const csrf = token();
  await db.query("DELETE FROM sessions WHERE expires_at<=now()");
  await db.query(
    "INSERT INTO sessions(token_hash,user_id,csrf,method,credential_id,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '12 hours')",
    [hash(raw), userId, csrf, method, credentialId],
  );
  return { raw, csrf };
}

export function respondWithSession(
  reply: FastifyReply,
  { raw, csrf }: { raw: string; csrf: string },
) {
  reply.setCookie(sessionCookieName(), raw, {
    path: "/",
    httpOnly: true,
    secure: config.secure,
    sameSite: "lax",
    maxAge: 43200,
  });
  return { csrf };
}

export function clearSessionCookie(reply: FastifyReply) {
  reply.clearCookie(sessionCookieName(), {
    path: "/",
    httpOnly: true,
    secure: config.secure,
    sameSite: "lax",
  });
}

export async function makeSession(
  db: Database,
  reply: FastifyReply,
  userId: string,
  method: string,
  credentialId: string | null = null,
) {
  return respondWithSession(
    reply,
    await insertSession(db, userId, method, credentialId),
  );
}

export function requireAuth(req: FastifyRequest): Auth {
  if (!req.auth) throw new HttpError(401, "Войдите в аккаунт.");
  return req.auth;
}

export function active(req: FastifyRequest): Auth {
  const a = requireAuth(req);
  if (a.user.status !== "active" || !a.user.sealed_key)
    throw new HttpError(403, "Доступ к хранилищу ещё не выдан.");
  return a;
}

export function owner(req: FastifyRequest): Auth {
  const a = active(req);
  if (a.user.role !== "owner")
    throw new HttpError(403, "Действие доступно только владельцу.");
  return a;
}

export function recent(req: FastifyRequest): Auth {
  const a = requireAuth(req);
  if (Date.now() - a.authenticatedAt.getTime() > 15 * 60 * 1000)
    throw new HttpError(403, "Для этого действия войдите заново.");
  return a;
}

export async function lockRecentActor(
  c: PoolClient,
  actor: Auth,
  ownerOnly = false,
) {
  // Match credential changes: lock the user before the session.
  const user = await c.query(
    "SELECT role,status,sealed_key FROM users WHERE id=$1 AND status<>'suspended' FOR UPDATE",
    [actor.user.id],
  );
  const current = user.rows[0];
  if (
    !current ||
    (ownerOnly &&
      (current.role !== "owner" ||
        current.status !== "active" ||
        !current.sealed_key))
  )
    throw new HttpError(403, "Недостаточно прав для этого действия.");
  const live = await c.query(
    "SELECT 1 FROM sessions WHERE token_hash=$1 AND user_id=$2 AND expires_at>clock_timestamp() AND authenticated_at>=clock_timestamp()-interval '15 minutes' FOR UPDATE",
    [actor.sessionHash, actor.user.id],
  );
  if (!live.rowCount)
    throw new HttpError(401, "Сессия истекла. Войдите заново.");
}

export async function newFlow(
  db: Database | PoolClient,
  purpose: string,
  payload: unknown,
  minutes = 5,
) {
  const raw = token();
  await db.query("DELETE FROM flows WHERE expires_at<=now()");
  await db.query(
    "INSERT INTO flows(token_hash,purpose,payload,expires_at) VALUES($1,$2,$3,now()+$4*interval '1 minute')",
    [hash(raw), purpose, JSON.stringify(payload), minutes],
  );
  return raw;
}

export async function takeFlow<T>(
  db: Database,
  raw: string,
  purpose: string,
): Promise<T> {
  const { rows } = await db.query(
    "DELETE FROM flows WHERE token_hash=$1 AND purpose=$2 AND expires_at>now() RETURNING payload",
    [hash(raw), purpose],
  );
  if (!rows[0])
    throw new HttpError(
      400,
      "Запрос истёк или уже использован. Повторите действие.",
    );
  return rows[0].payload as T;
}

export type StoredRecordRow = {
  id: string;
  version: number;
  epoch: number;
  box: Encrypted;
  updated_by: string;
  updated_at: Date;
  deleted_at: Date | null;
};

export function recordAuditAction(
  previous: Pick<StoredRecordRow, "deleted_at"> | undefined,
  deleted: boolean,
) {
  if (!previous) return "record.created";
  if (deleted) return "record.trashed";
  return previous.deleted_at ? "record.restored" : "record.updated";
}

export async function writeRecordVersion(
  c: PoolClient,
  {
    id,
    previous,
    version,
    epoch,
    box,
    actorId,
    deleted,
    auditDetail,
  }: {
    id: string;
    previous: StoredRecordRow | undefined;
    version: number;
    epoch: number;
    box: Encrypted;
    actorId: string;
    deleted: boolean;
    auditDetail?: unknown;
  },
): Promise<StoredRecord> {
  if (previous) {
    await c.query(
      "INSERT INTO record_history(record_id,version,epoch,box,updated_by,updated_at) VALUES($1,$2,$3,$4,$5,$6)",
      [
        id,
        previous.version,
        previous.epoch,
        previous.box,
        previous.updated_by,
        previous.updated_at,
      ],
    );
  }
  const { rows } = await c.query(
    "INSERT INTO records(id,version,epoch,box,updated_by,deleted_at) VALUES($1,$2,$3,$4,$5,CASE WHEN $6 THEN now() ELSE NULL END) ON CONFLICT(id) DO UPDATE SET version=EXCLUDED.version,epoch=EXCLUDED.epoch,box=EXCLUDED.box,updated_by=EXCLUDED.updated_by,updated_at=now(),deleted_at=EXCLUDED.deleted_at RETURNING *",
    [id, version, epoch, box, actorId, deleted],
  );
  await audit(
    c,
    actorId,
    recordAuditAction(previous, deleted),
    id,
    auditDetail,
  );
  return mapRecord(rows[0]);
}
