import {
  batchByteLimit,
  batchLimit,
  batchResultSchema,
  batchSchema,
  decryptJson,
  encryptJson,
  recordContext,
  recordSchema,
  type BatchResult,
  type DecryptedRecord,
  type RecordBatch,
  type StoredRecord,
  type VaultRecord,
} from "../../../../packages/core/src/index.ts";

export type RecordBatchChange = {
  data: VaultRecord;
  record?: DecryptedRecord;
  deleted?: boolean;
};

export function decryptStoredRecords(
  stored: StoredRecord[],
  vaultKey: Uint8Array,
  vaultId: string,
): { records: DecryptedRecord[]; unreadableCount: number } {
  const records: DecryptedRecord[] = [];
  for (const record of stored) {
    try {
      const data = recordSchema.parse(
        decryptJson(
          record.box,
          vaultKey,
          recordContext(vaultId, record.id, record.version, record.epoch),
        ),
      );
      records.push({ ...record, data });
    } catch {
      // A damaged envelope must not block recovery of intact records.
    }
  }
  return { records, unreadableCount: stored.length - records.length };
}

export function buildRecordBatch(
  changes: RecordBatchChange[],
  {
    vaultKey,
    vaultId,
    epoch,
  }: { vaultKey: Uint8Array; vaultId: string; epoch: number },
): RecordBatch {
  if (!changes.length || changes.length > batchLimit)
    throw new Error(`Выберите от 1 до ${batchLimit} записей.`);
  let estimatedBytes = 0;
  const encoder = new TextEncoder();
  const body: RecordBatch = batchSchema.parse({
    id: crypto.randomUUID(),
    epoch,
    records: changes.map(({ data, record, deleted = false }) => {
      const id = record?.id ?? crypto.randomUUID();
      const baseVersion = record?.version ?? 0;
      const parsed = recordSchema.parse(data);
      estimatedBytes +=
        Math.ceil((encoder.encode(JSON.stringify(parsed)).length + 16) / 3) *
          4 +
        200;
      if (estimatedBytes > batchByteLimit)
        throw new Error(
          "Операция превышает 8 МБ. Уменьшите количество записей.",
        );
      return {
        id,
        baseVersion,
        deleted,
        box: encryptJson(
          parsed,
          vaultKey,
          recordContext(vaultId, id, baseVersion + 1, epoch),
        ),
      };
    }),
  });
  if (encoder.encode(JSON.stringify(body)).length > batchByteLimit)
    throw new Error("Операция превышает 8 МБ. Уменьшите количество записей.");
  return body;
}

export function verifyBatchResult(
  raw: unknown,
  body: RecordBatch,
): BatchResult {
  const parsed = batchResultSchema.safeParse(raw);
  if (!parsed.success)
    throw new Error(
      "Не удалось проверить результат. Повторите отправку того же запроса.",
    );
  const result = parsed.data;
  if (
    result.id !== body.id ||
    result.records.length !== body.records.length ||
    result.records.some(
      (record) =>
        !body.records.some(
          (item) =>
            item.id === record.id && item.baseVersion + 1 === record.version,
        ),
    ) ||
    new Set(result.records.map((record) => record.id)).size !==
      result.records.length
  )
    throw new Error(
      "Не удалось проверить результат. Повторите отправку того же запроса.",
    );
  return result;
}
