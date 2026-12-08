import {
  decryptJson,
  encryptJson,
  integrationContext,
  recordContext,
  rotationChunkRowLimit,
  sealVaultKey,
  type Encrypted,
  type Member,
  type StoredRecord,
} from "../../../../packages/core/src/index.ts";
import { api } from "./api";

const ROTATION_CHUNK_BYTE_BUDGET = 4 * 1024 * 1024;

export type RotationSnapshot = {
  snapshot: string;
  epoch: number;
  members: Member[];
  records: StoredRecord[];
  history: StoredRecord[];
  integrations?: { kind: "infra-billing"; epoch: number; box: Encrypted }[];
};

type RotatedRow = {
  id: string;
  version: number;
  box: Encrypted;
};

export async function rotateVaultKeys({
  vaultId,
  currentEpoch,
  currentVaultKey,
  nextVaultKey,
  revokeId,
  recoveryBox,
  isActive,
  client = api,
}: {
  vaultId: string;
  currentEpoch: number;
  currentVaultKey: Uint8Array;
  nextVaultKey: Uint8Array;
  revokeId: string;
  recoveryBox: Encrypted;
  isActive: () => boolean;
  client?: typeof api;
}): Promise<boolean> {
  const snapshot = await client<RotationSnapshot>("/rotation");
  if (!isActive()) return false;
  if (snapshot.epoch !== currentEpoch)
    throw new Error("Ключ изменился. Разблокируйте хранилище заново.");

  const nextEpoch = snapshot.epoch + 1;
  const rotateRow = (r: StoredRecord): RotatedRow => ({
    id: r.id,
    version: r.version,
    box: encryptJson(
      decryptJson(
        r.box,
        currentVaultKey,
        recordContext(vaultId, r.id, r.version, r.epoch),
      ),
      nextVaultKey,
      recordContext(vaultId, r.id, r.version, nextEpoch),
    ),
  });

  const operation = crypto.randomUUID();
  const chunks: string[] = [];

  for (const kind of ["records", "history"] as const) {
    let rows: RotatedRow[] = [];
    let bytes = 0;

    async function upload() {
      if (!rows.length) return;
      if (!isActive()) throw new Error("Смена ключа отменена.");
      const result = await client<{ token: string }>(
        "/rotation/chunks",
        "POST",
        {
          operation,
          kind,
          rows,
        },
      );
      chunks.push(result.token);
      rows = [];
      bytes = 0;
    }

    for (const record of snapshot[kind]) {
      const row = rotateRow(record);
      // The encrypted row contains only ASCII JSON and base64url.
      const length = JSON.stringify(row).length + 1;
      if (
        rows.length >= rotationChunkRowLimit ||
        bytes + length > ROTATION_CHUNK_BYTE_BUDGET
      )
        await upload();
      rows.push(row);
      bytes += length;
    }
    await upload();
  }

  if (!isActive()) return false;

  const rotatedIntegrations = (snapshot.integrations ?? []).map((item) => ({
    kind: item.kind,
    box: encryptJson(
      decryptJson(
        item.box,
        currentVaultKey,
        integrationContext(vaultId, item.kind, item.epoch),
      ),
      nextVaultKey,
      integrationContext(vaultId, item.kind, nextEpoch),
    ),
  }));

  await client("/rotation", "POST", {
    snapshot: snapshot.snapshot,
    revokeId,
    epoch: nextEpoch,
    recovery: recoveryBox,
    keys: snapshot.members
      .filter((m) => m.status === "active" && m.id !== revokeId)
      .map((m) => ({
        id: m.id,
        publicKey: m.publicKey,
        sealedKey: sealVaultKey(nextVaultKey, m.publicKey, vaultId, nextEpoch),
      })),
    ...(rotatedIntegrations.length
      ? { integrations: rotatedIntegrations }
      : {}),
    operation,
    chunks,
  });
  return true;
}
