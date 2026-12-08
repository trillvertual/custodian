import "./dom.ts";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  createIdentity,
  decryptJson,
  encryptJson,
  erase,
  openVaultKey,
  randomKey,
  ready,
  recordContext,
  type DecryptedRecord,
  type StoredRecord,
  type VaultRecord,
} from "../packages/core/src/index.ts";
import { recordAuditAction } from "../apps/server/src/http.ts";
import {
  matchesRecordQuery,
  secretFieldLabel,
} from "../apps/web/src/lib/record-meta.ts";
import {
  buildRecordBatch,
  decryptStoredRecords,
  verifyBatchResult,
} from "../apps/web/src/lib/vault-records.ts";
import { rotateVaultKeys } from "../apps/web/src/lib/rotation.ts";

beforeAll(async () => {
  await ready;
});

beforeEach(() => {
  vi.restoreAllMocks();
});

const sampleRecord = (overrides: Partial<VaultRecord> = {}): VaultRecord => ({
  type: "login",
  title: "Панель Remnawave",
  url: "https://panel.example.test",
  username: "ops-admin",
  secret: "SYNTHETIC-ONLY-secret-value",
  note: "",
  folder: "Инфраструктура",
  tags: ["vpn", "prod"],
  favorite: false,
  totp: null,
  fields: [],
  infraBilling: null,
  ...overrides,
});

it("classifies record audit actions for create, update, trash, and restore", () => {
  expect(recordAuditAction(undefined, false)).toBe("record.created");
  expect(recordAuditAction({ deleted_at: null }, false)).toBe("record.updated");
  expect(recordAuditAction({ deleted_at: null }, true)).toBe("record.trashed");
  expect(recordAuditAction({ deleted_at: new Date() }, false)).toBe(
    "record.restored",
  );
  expect(recordAuditAction({ deleted_at: new Date() }, true)).toBe(
    "record.trashed",
  );
});

it("matches record queries across title, url, username, folder, and tags", () => {
  const entry: DecryptedRecord = {
    id: crypto.randomUUID(),
    version: 1,
    epoch: 1,
    box: { v: 1, nonce: "a", ciphertext: "b" },
    updatedAt: new Date().toISOString(),
    updatedBy: crypto.randomUUID(),
    deletedAt: null,
    data: sampleRecord(),
  };
  expect(matchesRecordQuery(entry, "")).toBe(true);
  expect(matchesRecordQuery(entry, "РЕМНАВЕЙВ")).toBe(false);
  expect(matchesRecordQuery(entry, "панель")).toBe(true);
  expect(matchesRecordQuery(entry, "EXAMPLE.TEST")).toBe(true);
  expect(matchesRecordQuery(entry, "ops-admin")).toBe(true);
  expect(matchesRecordQuery(entry, "инфраструктура")).toBe(true);
  expect(matchesRecordQuery(entry, "PROD")).toBe(true);
  expect(secretFieldLabel("login")).toBe("Пароль");
  expect(secretFieldLabel("token")).toBe("API-токен");
  expect(secretFieldLabel("ssh")).toBe("SSH-ключ");
  expect(secretFieldLabel("ssh", true)).toBe("Приватный ключ");
});

it("decrypts intact records while counting damaged envelopes separately", () => {
  const vaultId = crypto.randomUUID();
  const vaultKey = randomKey();
  const otherKey = randomKey();
  const goodId = crypto.randomUUID();
  const badId = crypto.randomUUID();
  const now = new Date().toISOString();
  const actorId = crypto.randomUUID();
  try {
    const stored: StoredRecord[] = [
      {
        id: goodId,
        version: 1,
        epoch: 1,
        box: encryptJson(
          sampleRecord({ title: "Intact" }),
          vaultKey,
          recordContext(vaultId, goodId, 1, 1),
        ),
        updatedAt: now,
        updatedBy: actorId,
        deletedAt: null,
      },
      {
        id: badId,
        version: 1,
        epoch: 1,
        box: encryptJson(
          sampleRecord({ title: "Corrupted" }),
          otherKey,
          recordContext(vaultId, badId, 1, 1),
        ),
        updatedAt: now,
        updatedBy: actorId,
        deletedAt: null,
      },
    ];
    const result = decryptStoredRecords(stored, vaultKey, vaultId);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]?.data.title).toBe("Intact");
    expect(result.unreadableCount).toBe(1);
  } finally {
    erase(vaultKey);
    erase(otherKey);
  }
});

it("builds and verifies record batches and rejects mismatched server receipts", () => {
  const vaultId = crypto.randomUUID();
  const vaultKey = randomKey();
  try {
    expect(() => buildRecordBatch([], { vaultKey, vaultId, epoch: 1 })).toThrow(
      "Выберите от 1 до",
    );
    const batch = buildRecordBatch([{ data: sampleRecord() }], {
      vaultKey,
      vaultId,
      epoch: 2,
    });
    expect(batch.records).toHaveLength(1);
    const createdId = batch.records[0]!.id;
    const verified = verifyBatchResult(
      { id: batch.id, records: [{ id: createdId, version: 1 }] },
      batch,
    );
    expect(verified.records[0]).toEqual({ id: createdId, version: 1 });
    expect(() =>
      verifyBatchResult(
        { id: crypto.randomUUID(), records: [{ id: createdId, version: 1 }] },
        batch,
      ),
    ).toThrow("Не удалось проверить результат");
    expect(() =>
      verifyBatchResult(
        { id: batch.id, records: [{ id: createdId, version: 2 }] },
        batch,
      ),
    ).toThrow("Не удалось проверить результат");
  } finally {
    erase(vaultKey);
  }
});

it("rotates records and history in chunks, seals only active remaining members, and stops on cancellation", async () => {
  const vaultId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const revokedId = crypto.randomUUID();
  const recordId = crypto.randomUUID();
  const oldKey = randomKey();
  const newKey = randomKey();
  const ownerIdentity = createIdentity("SYNTHETIC-ONLY-owner-pass-14", ownerId);
  const revokedIdentity = createIdentity(
    "SYNTHETIC-ONLY-admin-pass-14",
    revokedId,
  );
  const now = new Date().toISOString();
  const recordBox = encryptJson(
    sampleRecord({ title: "Edge Node" }),
    oldKey,
    recordContext(vaultId, recordId, 2, 1),
  );
  const historyBox = encryptJson(
    sampleRecord({ title: "Edge Node v1" }),
    oldKey,
    recordContext(vaultId, recordId, 1, 1),
  );
  const recoveryBox = encryptJson(
    { k: "recovery" },
    newKey,
    recordContext(vaultId, crypto.randomUUID(), 1, 2),
  );
  const snapshotBody = {
    snapshot: "a".repeat(64),
    epoch: 1,
    members: [
      {
        id: ownerId,
        username: "owner",
        displayName: "Owner",
        role: "owner" as const,
        status: "active" as const,
        publicKey: ownerIdentity.identity.publicKey,
        createdAt: now,
      },
      {
        id: revokedId,
        username: "admin",
        displayName: "Admin",
        role: "admin" as const,
        status: "active" as const,
        publicKey: revokedIdentity.identity.publicKey,
        createdAt: now,
      },
    ],
    records: [
      {
        id: recordId,
        version: 2,
        epoch: 1,
        box: recordBox,
        updatedAt: now,
        updatedBy: ownerId,
        deletedAt: null,
      },
    ],
    history: [
      {
        id: recordId,
        version: 1,
        epoch: 1,
        box: historyBox,
        updatedAt: now,
        updatedBy: ownerId,
        deletedAt: null,
      },
    ],
  };

  const calls: { url: string; method: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    if (url.endsWith("/rotation") && method === "GET") {
      return { ok: true, status: 200, json: async () => snapshotBody };
    }
    if (url.endsWith("/rotation/chunks")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ token: `tok-${calls.length}` }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });

  try {
    const done = await rotateVaultKeys({
      vaultId,
      currentEpoch: 1,
      currentVaultKey: oldKey,
      nextVaultKey: newKey,
      revokeId: revokedId,
      recoveryBox,
      isActive: () => true,
    });
    expect(done).toBe(true);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "GET /api/rotation",
      "POST /api/rotation/chunks",
      "POST /api/rotation/chunks",
      "POST /api/rotation",
    ]);

    const recordChunk = calls[1]!.body as {
      kind: string;
      rows: { id: string; version: number; box: StoredRecord["box"] }[];
    };
    expect(recordChunk.kind).toBe("records");
    expect(
      decryptJson<VaultRecord>(
        recordChunk.rows[0]!.box,
        newKey,
        recordContext(vaultId, recordId, 2, 2),
      ).title,
    ).toBe("Edge Node");

    const finalPayload = calls[3]!.body as {
      epoch: number;
      revokeId: string;
      keys: { id: string; sealedKey: string }[];
      chunks: string[];
    };
    expect(finalPayload.epoch).toBe(2);
    expect(finalPayload.revokeId).toBe(revokedId);
    expect(finalPayload.keys).toHaveLength(1);
    expect(finalPayload.keys[0]!.id).toBe(ownerId);
    expect(finalPayload.chunks).toHaveLength(2);
    const unwrapped = openVaultKey(
      finalPayload.keys[0]!.sealedKey,
      ownerIdentity.privateKey,
      vaultId,
      2,
    );
    expect(unwrapped).toEqual(newKey);
    erase(unwrapped);

    // Cancellation mid-flight must return false without posting chunks or commit.
    const beforeAbort = calls.length;
    const cancelled = await rotateVaultKeys({
      vaultId,
      currentEpoch: 1,
      currentVaultKey: oldKey,
      nextVaultKey: newKey,
      revokeId: revokedId,
      recoveryBox,
      isActive: () => false,
    });
    expect(cancelled).toBe(false);
    expect(calls.length).toBe(beforeAbort + 1);
  } finally {
    erase(oldKey);
    erase(newKey);
    erase(ownerIdentity.privateKey);
    erase(revokedIdentity.privateKey);
  }
});
