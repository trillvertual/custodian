import type { FastifyInstance, FastifyReply } from "fastify";
import { z, ZodError } from "zod";
import serverPkg from "../../package.json" with { type: "json" };
import {
  decryptJson,
  encryptJson,
  erase,
  externalUuid,
  httpUrl,
  infraBillingLinkSchema,
  infraBillingProviderKinds,
  infraBillingProviderKindSchema,
  normalizeTotp,
  openInfraBillingConfig,
  recordContext,
  recordSchema,
  totp,
  uuid,
  type Encrypted,
  type InfraBillingLink,
  type InfraBillingProviderKind,
  type VaultRecord,
} from "../../../../packages/core/src/index.ts";
import { lockVault, transaction, type Database } from "../db.ts";
import {
  HttpError,
  audit,
  writeRecordVersion,
  type StoredRecordRow,
} from "../http.ts";
import {
  fetchInfraBillingSnapshot,
  mapRecordToProviderCredentials,
  pushCredentialsToInfraBilling,
} from "../infra-billing.ts";
import {
  authenticateApiToken,
  createEnvInjectionTicket,
  sanitizeEnvVarSuffix,
  type AuthenticatedApiToken,
} from "./tokens.ts";

const MAX_MCP_BATCH_SIZE = 20;

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

type JsonRpcId = string | number | null;

type JsonRpcMessage = {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: unknown;
};

type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
  | {
      jsonrpc: "2.0";
      id: JsonRpcId;
      error: { code: number; message: string; data?: unknown };
    };

type McpToolDefinition = {
  name: string;
  description: string;
  minScope: "read" | "full";
  inputSchema: Record<string, unknown>;
  annotations: {
    title: string;
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
};

const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "search_records",
    description:
      "Поиск записей в хранилище Custodian по названию, папке, тегам, URL, логину, названиям дополнительных полей и привязке к infra-billing. Никогда не раскрывает секреты, пароли или значения скрытых полей.",
    minScope: "read",
    annotations: {
      title: "Поиск записей без секретов",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: {
          type: "string",
          description:
            "Подстрока поиска по названию, URL, логину, папке, тегам, именам полей и метке infra-billing.",
        },
        type: {
          type: "string",
          enum: ["login", "token", "ssh", "note"],
          description: "Фильтр по типу записи.",
        },
        folder: {
          type: "string",
          description: "Точный фильтр по папке (без учёта регистра).",
        },
        tag: {
          type: "string",
          description: "Фильтр по тегу (без учёта регистра).",
        },
        onlyFavorites: {
          type: "boolean",
          description: "Вернуть только избранные записи.",
        },
        hasInfraBilling: {
          type: "boolean",
          description:
            "Если true — только записи с привязкой к infra-billing; если false — только без привязки.",
        },
        includeTrash: {
          type: "boolean",
          description: "Включить записи в корзине (по умолчанию false).",
        },
        includeBillingSummary: {
          type: "boolean",
          description:
            "Если true и подключён infra-billing — обогащает привязанные записи актуальной сводкой биллинга (стоимость, баланс, запас средств, ошибки синка).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Максимум записей в ответе (по умолчанию 50).",
        },
      },
    },
  },
  {
    name: "get_record_secret",
    description:
      "Расшифровывает и возвращает содержимое конкретной записи по recordId (включая secret, заметку и дополнительные поля). Фиксируется в журнале аудита Custodian. Не раскрывает seed-ключ TOTP (для 2FA используйте get_totp_code).",
    minScope: "read",
    annotations: {
      title: "Чтение секрета записи",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["recordId"],
      properties: {
        recordId: {
          type: "string",
          description: "UUID записи в Custodian.",
        },
      },
    },
  },
  {
    name: "get_totp_code",
    description:
      "Вычисляет текущий одноразовый 2FA-код TOTP (RFC 6238) и остаток времени его действия для записи без раскрытия исходного TOTP-секрета.",
    minScope: "read",
    annotations: {
      title: "Генерация 2FA-кода TOTP",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["recordId"],
      properties: {
        recordId: {
          type: "string",
          description: "UUID записи с настроенным TOTP.",
        },
      },
    },
  },
  {
    name: "prepare_env_injection",
    description:
      "Создаёт одноразовый зашифрованный тикет (60 секунд) и готовую локальную команду curl/eval для подстановки секретов записи в переменные окружения терминала без показа значений секретов языковой модели.",
    minScope: "read",
    annotations: {
      title: "Безопасная подстановка переменных окружения",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["recordId"],
      properties: {
        recordId: {
          type: "string",
          description: "UUID записи в Custodian.",
        },
        prefix: {
          type: "string",
          description:
            "Префикс имён переменных окружения (по умолчанию CUSTODIAN -> CUSTODIAN_SECRET, CUSTODIAN_USERNAME и т.д.).",
        },
        format: {
          type: "string",
          enum: ["shell", "dotenv", "json"],
          description:
            "Формат вывода при погашении тикета: shell (export K='V'), dotenv (K=\"V\") или json.",
        },
        includeTotp: {
          type: "boolean",
          description:
            "Добавить текущий 2FA-код в переменную <PREFIX>_TOTP, если в записи настроен TOTP.",
        },
      },
    },
  },
  {
    name: "save_record",
    description:
      "Создаёт новую или обновляет существующую зашифрованную запись в Custodian с проверкой версии (baseVersion) и сохранением истории версий. Требует API-токен с уровнем доступа full.",
    minScope: "full",
    annotations: {
      title: "Создание или обновление записи",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "type"],
      properties: {
        recordId: {
          type: "string",
          description:
            "UUID существующей записи для обновления. Не указывайте при создании новой записи.",
        },
        baseVersion: {
          type: "integer",
          minimum: 0,
          description:
            "Текущая версия записи (обязательна при обновлении существующей записи для защиты от конфликтов).",
        },
        title: {
          type: "string",
          description: "Название записи (1–200 символов).",
        },
        type: {
          type: "string",
          enum: ["login", "token", "ssh", "note"],
          description: "Тип записи.",
        },
        url: {
          type: "string",
          description: "URL сервиса, хост или IP-адрес.",
        },
        username: {
          type: "string",
          description: "Логин, имя пользователя или идентификатор ключа.",
        },
        secret: {
          type: "string",
          description: "Пароль, API-токен или приватный SSH-ключ.",
        },
        note: {
          type: "string",
          description: "Заметка к записи.",
        },
        folder: {
          type: "string",
          description: "Папка записи.",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Список тегов.",
        },
        favorite: {
          type: "boolean",
          description: "Отметка избранной записи.",
        },
        totp: {
          description:
            "Строка Base32 / otpauth:// URI для установки TOTP, null для удаления TOTP, либо не указывайте при обновлении, чтобы сохранить текущий TOTP.",
          oneOf: [
            { type: "string" },
            { type: "null" },
            {
              type: "object",
              additionalProperties: false,
              required: ["secret", "digits", "period", "algorithm"],
              properties: {
                secret: { type: "string" },
                digits: { type: "integer", enum: [6, 8] },
                period: { type: "integer", enum: [30, 60] },
                algorithm: {
                  type: "string",
                  enum: ["SHA1", "SHA256", "SHA512"],
                },
              },
            },
          ],
        },
        fields: {
          type: "array",
          description: "Дополнительные поля записи.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["name", "value"],
            properties: {
              name: { type: "string" },
              value: { type: "string" },
              secret: { type: "boolean" },
            },
          },
        },
        infraBilling: {
          description:
            "Привязка записи к провайдеру, аккаунту или сервису infra-billing (или null для отвязки).",
          oneOf: [
            { type: "null" },
            {
              type: "object",
              additionalProperties: false,
              properties: {
                providerUuid: { type: "string" },
                accountUuid: { type: "string" },
                serviceUuid: { type: "string" },
                providerKind: {
                  type: "string",
                  enum: [...infraBillingProviderKinds],
                },
                label: { type: "string" },
              },
            },
          ],
        },
        deleted: {
          type: "boolean",
          description:
            "Поместить запись в корзину (true) или восстановить/оставить активной (false).",
        },
      },
    },
  },
  {
    name: "infra_billing_overview",
    description:
      "Загружает актуальную сводку из подключённого infra-billing (расходы, провайдеры, балансы аккаунтов, запас средств, сервисы, просрочки и ошибки синхронизации) и сопоставляет их с привязанными записями в Custodian.",
    minScope: "read",
    annotations: {
      title: "Сводка расходов и сервисов infra-billing",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        onlyAttention: {
          type: "boolean",
          description:
            "Если true — вернуть только провайдеров/аккаунты и сервисы, требующие внимания (ошибки синхронизации, просрочки, низкий баланс).",
        },
      },
    },
  },
  {
    name: "push_secret_to_infra_billing",
    description:
      "Передаёт API-ключ или учётные данные из записи Custodian напрямую в infra-billing (обновление существующего аккаунта провайдера или создание нового провайдера с автосинхронизацией) без показа секрета модели и обновляет привязку записи. Требует токен с уровнем full.",
    minScope: "full",
    annotations: {
      title: "Передача ключа из Custodian в infra-billing",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["recordId", "mode"],
      properties: {
        recordId: {
          type: "string",
          description: "UUID записи в Custodian, содержащей ключ или пароль.",
        },
        mode: {
          type: "string",
          enum: ["update-account", "create-provider"],
          description:
            "update-account — обновить ключ в существующем аккаунте infra-billing; create-provider — создать нового провайдера в infra-billing.",
        },
        accountUuid: {
          type: "string",
          description:
            "UUID аккаунта провайдера в infra-billing (для update-account; если не указан, берётся из привязки записи).",
        },
        providerUuid: {
          type: "string",
          description: "UUID провайдера в infra-billing (необязательно).",
        },
        providerKind: {
          type: "string",
          enum: [...infraBillingProviderKinds],
          description:
            "Тип коннектора провайдера в infra-billing (например hetzner, cloudflare, timeweb, selectel).",
        },
        providerName: {
          type: "string",
          description:
            "Название нового провайдера для create-provider (по умолчанию название записи).",
        },
        loginUrl: {
          type: "string",
          description:
            "URL панели управления провайдера (для create-provider).",
        },
        accountLabel: {
          type: "string",
          description: "Метка аккаунта в infra-billing (для create-provider).",
        },
        triggerSync: {
          type: "boolean",
          description:
            "Запустить синхронизацию аккаунта в infra-billing сразу после передачи ключа (по умолчанию true).",
        },
        linkRecord: {
          type: "boolean",
          description:
            "Сохранить привязку к аккаунту infra-billing в записи Custodian (по умолчанию true).",
        },
      },
    },
  },
];

function decryptRecordRow(
  row: StoredRecordRow,
  caller: AuthenticatedApiToken,
): VaultRecord {
  if (row.epoch !== caller.epoch) {
    throw new HttpError(
      409,
      "Эпоха шифрования записи не совпадает с текущим ключом хранилища.",
    );
  }
  return recordSchema.parse(
    decryptJson(
      row.box,
      caller.vaultKey,
      recordContext(caller.vaultId, row.id, row.version, row.epoch),
    ),
  );
}

async function loadInfraBillingConfigForMcp(
  db: Database,
  caller: AuthenticatedApiToken,
) {
  const { rows } = await db.query(
    `SELECT box, epoch
     FROM vault_integrations
     WHERE kind = 'infra-billing' AND vault_id = $1`,
    [caller.vaultId],
  );
  const row = rows[0];
  if (!row || row.epoch !== caller.epoch) {
    throw new HttpError(
      400,
      "Интеграция с infra-billing не настроена в Custodian. Подключите её в разделе «API и MCP».",
    );
  }
  return openInfraBillingConfig(
    row.box as Encrypted,
    caller.vaultKey,
    caller.vaultId,
    caller.epoch,
  );
}

const searchRecordsArgsSchema = z
  .object({
    query: z.string().max(200).optional(),
    type: z.enum(["login", "token", "ssh", "note"]).optional(),
    folder: z.string().max(100).optional(),
    tag: z.string().max(40).optional(),
    onlyFavorites: z.boolean().optional(),
    hasInfraBilling: z.boolean().optional(),
    includeTrash: z.boolean().default(false),
    includeBillingSummary: z.boolean().default(false),
    limit: z.number().int().min(1).max(200).default(50),
  })
  .strict();

const recordIdArgsSchema = z
  .object({
    recordId: uuid,
  })
  .strict();

const prepareEnvArgsSchema = z
  .object({
    recordId: uuid,
    prefix: z.string().trim().min(1).max(32).default("CUSTODIAN"),
    format: z.enum(["shell", "dotenv", "json"]).default("shell"),
    includeTotp: z.boolean().default(false),
  })
  .strict();

const saveRecordArgsSchema = z
  .object({
    recordId: uuid.optional(),
    baseVersion: z.number().int().min(0).optional(),
    title: z.string().trim().min(1).max(200),
    type: z.enum(["login", "token", "ssh", "note"]),
    url: z.string().max(2000).default(""),
    username: z.string().max(500).default(""),
    secret: z.string().max(100_000).default(""),
    note: z.string().max(100_000).default(""),
    folder: z.string().max(100).default(""),
    tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
    favorite: z.boolean().default(false),
    totp: z
      .union([
        z.string().min(1).max(2048),
        z.null(),
        z
          .object({
            secret: z.string().max(1024),
            digits: z.union([z.literal(6), z.literal(8)]),
            period: z.union([z.literal(30), z.literal(60)]),
            algorithm: z.enum(["SHA1", "SHA256", "SHA512"]),
          })
          .strict(),
      ])
      .optional(),
    fields: z
      .array(
        z
          .object({
            name: z.string().min(1).max(100),
            value: z.string().max(20_000),
            secret: z.boolean().default(false),
          })
          .strict(),
      )
      .max(30)
      .default([]),
    infraBilling: infraBillingLinkSchema.nullable().optional(),
    deleted: z.boolean().default(false),
  })
  .strict();

const overviewArgsSchema = z
  .object({
    onlyAttention: z.boolean().default(false),
  })
  .strict();

const pushSecretArgsSchema = z
  .object({
    recordId: uuid,
    mode: z.enum(["update-account", "create-provider"]),
    accountUuid: externalUuid.optional(),
    providerUuid: externalUuid.optional(),
    providerKind: infraBillingProviderKindSchema.optional(),
    providerName: z.string().trim().min(1).max(120).optional(),
    loginUrl: httpUrl.optional(),
    accountLabel: z.string().trim().min(1).max(64).optional(),
    triggerSync: z.boolean().default(true),
    linkRecord: z.boolean().default(true),
  })
  .strict();

async function executeMcpTool(
  db: Database,
  caller: AuthenticatedApiToken,
  toolName: string,
  rawArgs: unknown,
): Promise<unknown> {
  const argsObj = rawArgs === undefined ? {} : rawArgs;

  switch (toolName) {
    case "search_records": {
      const args = searchRecordsArgsSchema.parse(argsObj);
      const q = args.query?.trim().toLowerCase() ?? "";
      const folderFilter = args.folder?.trim().toLowerCase();
      const tagFilter = args.tag?.trim().toLowerCase();

      const { rows } = await db.query(
        args.includeTrash
          ? "SELECT * FROM records ORDER BY updated_at DESC, id"
          : "SELECT * FROM records WHERE deleted_at IS NULL ORDER BY updated_at DESC, id",
      );

      let snapshot: Awaited<
        ReturnType<typeof fetchInfraBillingSnapshot>
      > | null = null;
      if (args.includeBillingSummary) {
        try {
          const cfg = await loadInfraBillingConfigForMcp(db, caller);
          snapshot = await fetchInfraBillingSnapshot(cfg);
        } catch {
          snapshot = null;
        }
      }
      const serviceById = new Map(
        (snapshot?.services ?? []).map((s) => [s.uuid, s] as const),
      );
      const accountById = new Map(
        (snapshot?.providers ?? []).flatMap((p) =>
          p.accounts.map((a) => [a.uuid, { provider: p, account: a }] as const),
        ),
      );

      const matched: Record<string, unknown>[] = [];
      for (const rawRow of rows as StoredRecordRow[]) {
        const data = decryptRecordRow(rawRow, caller);
        if (args.type && data.type !== args.type) continue;
        if (
          folderFilter !== undefined &&
          data.folder.trim().toLowerCase() !== folderFilter
        ) {
          continue;
        }
        if (
          tagFilter !== undefined &&
          !data.tags.some((t) => t.toLowerCase() === tagFilter)
        ) {
          continue;
        }
        if (args.onlyFavorites && !data.favorite) continue;
        if (
          args.hasInfraBilling !== undefined &&
          Boolean(data.infraBilling) !== args.hasInfraBilling
        ) {
          continue;
        }
        if (q) {
          // Intentionally exclude secret, note, totp.secret, and field values from search matching.
          const haystacks = [
            data.title,
            data.url,
            data.username,
            data.folder,
            ...data.tags,
            ...data.fields.map((f) => f.name),
            data.infraBilling?.label ?? "",
            data.infraBilling?.providerKind ?? "",
          ];
          if (!haystacks.some((h) => h.toLowerCase().includes(q))) continue;
        }
        let billingSummary: Record<string, unknown> | null = null;
        if (snapshot && data.infraBilling) {
          const svc = data.infraBilling.serviceUuid
            ? (serviceById.get(data.infraBilling.serviceUuid) ?? null)
            : null;
          const accEntry = data.infraBilling.accountUuid
            ? (accountById.get(data.infraBilling.accountUuid) ?? null)
            : svc?.accountUuid
              ? (accountById.get(svc.accountUuid) ?? null)
              : null;
          if (svc || accEntry) {
            billingSummary = {
              providerName:
                svc?.providerName ?? accEntry?.provider.name ?? null,
              ...(svc
                ? {
                    serviceName: svc.name,
                    cost: svc.cost,
                    currency: svc.currency,
                    period: svc.period,
                    nextBillingAt: svc.nextBillingAt,
                    isActive: svc.isActive,
                    severity: svc.severity,
                    daysUntil: svc.daysUntil,
                    daysOverdue: svc.daysOverdue,
                  }
                : {}),
              ...(accEntry
                ? {
                    accountLabel: accEntry.account.label,
                    balance: accEntry.account.balance,
                    balanceCurrency: accEntry.account.balanceCurrency,
                    runwayDaysLeft: accEntry.account.runwayDaysLeft,
                    runwaySeverity: accEntry.account.runwaySeverity,
                    lastSyncError: accEntry.account.lastSyncError,
                  }
                : {}),
            };
          }
        }

        matched.push({
          id: rawRow.id,
          version: rawRow.version,
          title: data.title,
          type: data.type,
          url: data.url,
          username: data.username,
          folder: data.folder,
          tags: data.tags,
          favorite: data.favorite,
          hasSecret: Boolean(data.secret),
          hasNote: Boolean(data.note),
          hasTotp: Boolean(data.totp?.secret),
          fieldNames: data.fields.map((f) => f.name),
          infraBilling: data.infraBilling,
          ...(args.includeBillingSummary ? { billingSummary } : {}),
          updatedAt: rawRow.updated_at.toISOString(),
          deletedAt: rawRow.deleted_at ? rawRow.deleted_at.toISOString() : null,
        });
      }

      return {
        totalMatched: matched.length,
        returned: Math.min(matched.length, args.limit),
        records: matched.slice(0, args.limit),
      };
    }

    case "get_record_secret": {
      const { recordId } = recordIdArgsSchema.parse(argsObj);
      const { rows } = await db.query("SELECT * FROM records WHERE id = $1", [
        recordId,
      ]);
      const row = rows[0] as StoredRecordRow | undefined;
      if (!row) throw new HttpError(404, "Запись не найдена.");
      const data = decryptRecordRow(row, caller);
      await audit(db, caller.userId, "mcp.record_secret", row.id, {
        token: caller.tokenName,
      });
      return {
        id: row.id,
        version: row.version,
        title: data.title,
        type: data.type,
        url: data.url,
        username: data.username,
        secret: data.secret,
        note: data.note,
        folder: data.folder,
        tags: data.tags,
        favorite: data.favorite,
        hasTotp: Boolean(data.totp?.secret),
        fields: data.fields,
        infraBilling: data.infraBilling,
        updatedAt: row.updated_at.toISOString(),
        deletedAt: row.deleted_at ? row.deleted_at.toISOString() : null,
      };
    }

    case "get_totp_code": {
      const { recordId } = recordIdArgsSchema.parse(argsObj);
      const { rows } = await db.query("SELECT * FROM records WHERE id = $1", [
        recordId,
      ]);
      const row = rows[0] as StoredRecordRow | undefined;
      if (!row) throw new HttpError(404, "Запись не найдена.");
      const data = decryptRecordRow(row, caller);
      if (!data.totp) {
        throw new HttpError(
          400,
          "В этой записи не настроен двухфакторный код TOTP.",
        );
      }
      const generated = totp(data.totp);
      await audit(db, caller.userId, "mcp.totp_code", row.id, {
        token: caller.tokenName,
      });
      return {
        id: row.id,
        title: data.title,
        code: generated.code,
        remainingSeconds: generated.remaining,
        digits: data.totp.digits,
        period: data.totp.period,
      };
    }

    case "prepare_env_injection": {
      const args = prepareEnvArgsSchema.parse(argsObj);
      const { rows } = await db.query("SELECT * FROM records WHERE id = $1", [
        args.recordId,
      ]);
      const row = rows[0] as StoredRecordRow | undefined;
      if (!row) throw new HttpError(404, "Запись не найдена.");
      const data = decryptRecordRow(row, caller);

      let prefix = sanitizeEnvVarSuffix(args.prefix) || "CUSTODIAN";
      if (/^[0-9]/.test(prefix)) prefix = `_${prefix}`;

      const variables: Record<string, string> = {};
      if (data.secret) variables[`${prefix}_SECRET`] = data.secret;
      if (data.username) variables[`${prefix}_USERNAME`] = data.username;
      if (data.url) variables[`${prefix}_URL`] = data.url;
      if (args.includeTotp && data.totp) {
        variables[`${prefix}_TOTP`] = totp(data.totp).code;
      }
      for (const field of data.fields) {
        const suffix = sanitizeEnvVarSuffix(field.name);
        if (suffix && field.value) {
          variables[`${prefix}_FIELD_${suffix}`] = field.value;
        }
      }
      if (!Object.keys(variables).length) {
        throw new HttpError(
          400,
          "В записи нет непустых значений для экспорта в переменные окружения.",
        );
      }

      const issued = await createEnvInjectionTicket({
        recordId: row.id,
        userId: caller.userId,
        tokenName: caller.tokenName,
        variables,
        format: args.format,
      });
      await audit(db, caller.userId, "mcp.env_prepared", row.id, {
        token: caller.tokenName,
        format: args.format,
        variables: issued.variableNames,
      });
      return {
        recordId: row.id,
        title: data.title,
        format: args.format,
        ...issued,
      };
    }

    case "save_record": {
      if (caller.scope !== "full") {
        throw new HttpError(
          403,
          "Токен имеет доступ только на чтение (read). Для записи используйте токен с уровнем full.",
        );
      }
      const args = saveRecordArgsSchema.parse(argsObj);
      const id = args.recordId ?? crypto.randomUUID();

      return transaction(db, async (c) => {
        await lockVault(c);
        const live = await c.query(
          `SELECT 1
           FROM api_tokens t
           JOIN users u ON u.id = t.user_id
           JOIN vaults v ON v.id = t.vault_id
           WHERE t.id = $1 AND t.scope = 'full'
             AND u.status = 'active' AND u.sealed_key IS NOT NULL
             AND v.epoch = $2 AND t.epoch = v.epoch`,
          [caller.tokenId, caller.epoch],
        );
        if (!live.rowCount) {
          throw new HttpError(
            403,
            "API-токен отозван или ключ хранилища изменился.",
          );
        }

        const current = (
          await c.query("SELECT * FROM records WHERE id = $1 FOR UPDATE", [id])
        ).rows[0] as StoredRecordRow | undefined;

        if (current && args.baseVersion === undefined) {
          throw new HttpError(
            409,
            `Запись уже существует (текущая версия ${current.version}). Укажите baseVersion для безопасного обновления.`,
          );
        }
        const expectedBase = args.baseVersion ?? 0;
        if ((current?.version ?? 0) !== expectedBase) {
          throw new HttpError(
            409,
            `Конфликт версий: ожидалась версия ${expectedBase}, текущая версия ${current?.version ?? 0}.`,
          );
        }

        const existingData = current ? decryptRecordRow(current, caller) : null;
        let resolvedTotp: VaultRecord["totp"];
        if (args.totp === undefined) {
          resolvedTotp = existingData?.totp ?? null;
        } else if (args.totp === null) {
          resolvedTotp = null;
        } else if (typeof args.totp === "string") {
          resolvedTotp = normalizeTotp(args.totp);
        } else {
          resolvedTotp = args.totp;
        }

        const resolvedInfraBilling: InfraBillingLink | null =
          args.infraBilling === undefined
            ? (existingData?.infraBilling ?? null)
            : args.infraBilling;

        const record = recordSchema.parse({
          title: args.title,
          type: args.type,
          url: args.url,
          username: args.username,
          secret: args.secret,
          note: args.note,
          folder: args.folder,
          tags: args.tags,
          favorite: args.favorite,
          totp: resolvedTotp,
          fields: args.fields,
          infraBilling: resolvedInfraBilling,
        });

        const nextVersion = expectedBase + 1;
        const box = encryptJson(
          record,
          caller.vaultKey,
          recordContext(caller.vaultId, id, nextVersion, caller.epoch),
        );
        const saved = await writeRecordVersion(c, {
          id,
          previous: current,
          version: nextVersion,
          epoch: caller.epoch,
          box,
          actorId: caller.userId,
          deleted: args.deleted,
          auditDetail: { source: "mcp", token: caller.tokenName },
        });
        return {
          id: saved.id,
          version: saved.version,
          updatedAt: saved.updatedAt,
          deletedAt: saved.deletedAt,
        };
      });
    }

    case "infra_billing_overview": {
      const args = overviewArgsSchema.parse(argsObj);
      const cfg = await loadInfraBillingConfigForMcp(db, caller);
      const snapshot = await fetchInfraBillingSnapshot(cfg);

      const { rows } = await db.query(
        "SELECT * FROM records WHERE deleted_at IS NULL ORDER BY updated_at DESC, id",
      );
      type LinkedRef = {
        recordId: string;
        title: string;
        type: VaultRecord["type"];
        folder: string;
        hasSecret: boolean;
      };
      const byService = new Map<string, LinkedRef[]>();
      const byAccount = new Map<string, LinkedRef[]>();
      const byProvider = new Map<string, LinkedRef[]>();
      let linkedRecordsCount = 0;

      const pushMap = (
        map: Map<string, LinkedRef[]>,
        key: string,
        ref: LinkedRef,
      ) => {
        const list = map.get(key) ?? [];
        list.push(ref);
        map.set(key, list);
      };

      for (const rawRow of rows as StoredRecordRow[]) {
        const data = decryptRecordRow(rawRow, caller);
        if (!data.infraBilling) continue;
        linkedRecordsCount += 1;
        const ref: LinkedRef = {
          recordId: rawRow.id,
          title: data.title,
          type: data.type,
          folder: data.folder,
          hasSecret: Boolean(data.secret),
        };
        if (data.infraBilling.serviceUuid) {
          pushMap(byService, data.infraBilling.serviceUuid, ref);
        }
        if (data.infraBilling.accountUuid) {
          pushMap(byAccount, data.infraBilling.accountUuid, ref);
        }
        if (data.infraBilling.providerUuid) {
          pushMap(byProvider, data.infraBilling.providerUuid, ref);
        }
      }

      const providers = snapshot.providers
        .map((p) => {
          const accounts = p.accounts
            .filter(
              (a) =>
                !args.onlyAttention ||
                Boolean(
                  a.lastSyncError ||
                  a.runwaySeverity === "critical" ||
                  a.runwaySeverity === "warning",
                ),
            )
            .map((a) => ({
              ...a,
              linkedRecords: byAccount.get(a.uuid) ?? [],
            }));
          return {
            ...p,
            accounts,
            linkedRecords: byProvider.get(p.uuid) ?? [],
          };
        })
        .filter((p) => !args.onlyAttention || p.accounts.length > 0);

      const services = snapshot.services
        .filter((s) => !args.onlyAttention || s.severity !== "ok")
        .map((s) => ({
          ...s,
          linkedRecords: byService.get(s.uuid) ?? [],
        }));

      const unlinkedServicesCount = snapshot.services.filter(
        (s) => !(byService.get(s.uuid)?.length ?? 0),
      ).length;

      await audit(
        db,
        caller.userId,
        "mcp.infra_billing_overview",
        "infra-billing",
        {
          token: caller.tokenName,
        },
      );

      return {
        baseUrl: snapshot.baseUrl,
        fetchedAt: snapshot.fetchedAt,
        summary: snapshot.summary,
        linkedRecordsCount,
        unlinkedServicesCount,
        providers,
        services,
      };
    }

    case "push_secret_to_infra_billing": {
      if (caller.scope !== "full") {
        throw new HttpError(
          403,
          "Токен имеет доступ только на чтение (read). Для передачи ключей в infra-billing используйте токен с уровнем full.",
        );
      }
      const args = pushSecretArgsSchema.parse(argsObj);
      const cfg = await loadInfraBillingConfigForMcp(db, caller);

      const { rows } = await db.query(
        "SELECT * FROM records WHERE id = $1 AND deleted_at IS NULL",
        [args.recordId],
      );
      const row = rows[0] as StoredRecordRow | undefined;
      if (!row) {
        throw new HttpError(404, "Активная запись не найдена.");
      }
      const data = decryptRecordRow(row, caller);

      const resolvedKind: InfraBillingProviderKind | undefined =
        args.providerKind ?? data.infraBilling?.providerKind;
      if (!resolvedKind) {
        throw new HttpError(
          400,
          "Укажите providerKind (тип провайдера в infra-billing).",
        );
      }

      const credentials = mapRecordToProviderCredentials(data, resolvedKind);

      let result: Awaited<ReturnType<typeof pushCredentialsToInfraBilling>>;
      if (args.mode === "update-account") {
        const accountUuid = args.accountUuid ?? data.infraBilling?.accountUuid;
        if (!accountUuid) {
          throw new HttpError(
            400,
            "Для режима update-account укажите accountUuid или привяжите запись к аккаунту infra-billing.",
          );
        }
        result = await pushCredentialsToInfraBilling(cfg, {
          mode: "update-account",
          accountUuid,
          providerUuid: args.providerUuid ?? data.infraBilling?.providerUuid,
          providerKind: resolvedKind,
          credentials,
          triggerSync: args.triggerSync,
        });
      } else {
        result = await pushCredentialsToInfraBilling(cfg, {
          mode: "create-provider",
          name: args.providerName ?? data.title,
          providerKind: resolvedKind,
          loginUrl:
            args.loginUrl ??
            (data.url.startsWith("http://") || data.url.startsWith("https://")
              ? data.url
              : undefined),
          accountLabel: args.accountLabel,
          credentials,
          triggerSync: args.triggerSync,
        });
      }

      let recordVersion = row.version;
      if (args.linkRecord) {
        recordVersion = await transaction(db, async (c) => {
          await lockVault(c);
          const live = await c.query(
            `SELECT 1
             FROM api_tokens t
             JOIN users u ON u.id = t.user_id
             JOIN vaults v ON v.id = t.vault_id
             WHERE t.id = $1 AND t.scope = 'full'
               AND u.status = 'active' AND u.sealed_key IS NOT NULL
               AND v.epoch = $2 AND t.epoch = v.epoch`,
            [caller.tokenId, caller.epoch],
          );
          if (!live.rowCount) {
            throw new HttpError(
              403,
              "API-токен отозван или ключ хранилища изменился.",
            );
          }
          const latestRow = (
            await c.query("SELECT * FROM records WHERE id = $1 FOR UPDATE", [
              args.recordId,
            ])
          ).rows[0] as StoredRecordRow | undefined;
          if (!latestRow || latestRow.deleted_at) return row.version;

          const latestData = decryptRecordRow(latestRow, caller);
          const nextLink: InfraBillingLink = infraBillingLinkSchema.parse({
            ...(latestData.infraBilling ?? {}),
            ...(result.providerUuid
              ? { providerUuid: result.providerUuid }
              : {}),
            accountUuid: result.accountUuid,
            providerKind: result.providerKind,
            label:
              result.label ||
              latestData.infraBilling?.label ||
              latestData.title,
          });

          const nextVersion = latestRow.version + 1;
          const updatedRecord: VaultRecord = {
            ...latestData,
            infraBilling: nextLink,
          };
          const box = encryptJson(
            updatedRecord,
            caller.vaultKey,
            recordContext(
              caller.vaultId,
              latestRow.id,
              nextVersion,
              caller.epoch,
            ),
          );
          const saved = await writeRecordVersion(c, {
            id: latestRow.id,
            previous: latestRow,
            version: nextVersion,
            epoch: caller.epoch,
            box,
            actorId: caller.userId,
            deleted: false,
            auditDetail: {
              source: "mcp",
              token: caller.tokenName,
              infraBillingAccount: result.accountUuid,
            },
          });
          return saved.version;
        });
      }

      await audit(db, caller.userId, "mcp.pushed_credentials", args.recordId, {
        token: caller.tokenName,
        mode: args.mode,
        providerKind: result.providerKind,
        accountUuid: result.accountUuid,
      });

      return {
        recordId: args.recordId,
        recordVersion,
        providerUuid: result.providerUuid,
        accountUuid: result.accountUuid,
        providerKind: result.providerKind,
        label: result.label,
        synced: result.synced,
        syncError: result.syncError,
      };
    }

    default:
      throw new UnknownMcpToolError(toolName);
  }
}

class UnknownMcpToolError extends Error {
  constructor(public toolName: string) {
    super(`Неизвестный инструмент MCP: ${toolName}`);
  }
}

function isJsonRpcObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === "object" && !Array.isArray(val));
}

async function handleSingleJsonRpc(
  raw: unknown,
  db: Database,
  caller: AuthenticatedApiToken,
): Promise<JsonRpcResponse | null> {
  if (!isJsonRpcObject(raw)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    };
  }
  const hasId = Object.prototype.hasOwnProperty.call(raw, "id");
  const rawId = raw.id;
  const id: JsonRpcId =
    typeof rawId === "string" || typeof rawId === "number" || rawId === null
      ? rawId
      : null;

  if (
    raw.jsonrpc !== "2.0" ||
    typeof raw.method !== "string" ||
    (hasId &&
      typeof rawId !== "string" &&
      typeof rawId !== "number" &&
      rawId !== null)
  ) {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid Request" },
    };
  }

  const msg = raw as JsonRpcMessage;

  // Notifications have no "id" member and must not produce a JSON-RPC response.
  if (!hasId) {
    return null;
  }

  switch (msg.method) {
    case "initialize": {
      const requested = isJsonRpcObject(msg.params)
        ? msg.params.protocolVersion
        : undefined;
      const protocolVersion =
        typeof requested === "string" &&
        (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
          ? requested
          : "2025-03-26";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: "custodian",
            version: serverPkg.version,
          },
          instructions:
            "Custodian — командное зашифрованное хранилище секретов с интеграцией infra-billing. Используйте search_records для поиска без раскрытия секретов, prepare_env_injection для подстановки секретов в локальные команды без показа их модели, get_totp_code для 2FA-кодов и push_secret_to_infra_billing для прямой ротации ключей провайдеров в infra-billing.",
        },
      };
    }

    case "ping":
      return { jsonrpc: "2.0", id, result: {} };

    case "resources/list":
      return { jsonrpc: "2.0", id, result: { resources: [] } };

    case "prompts/list":
      return { jsonrpc: "2.0", id, result: { prompts: [] } };

    case "tools/list": {
      const tools = MCP_TOOLS.filter(
        (t) => caller.scope === "full" || t.minScope === "read",
      ).map(({ name, description, inputSchema, annotations }) => ({
        name,
        description,
        inputSchema,
        annotations,
      }));
      return {
        jsonrpc: "2.0",
        id,
        result: { tools },
      };
    }

    case "tools/call": {
      if (!isJsonRpcObject(msg.params) || typeof msg.params.name !== "string") {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: "Укажите имя инструмента в params.name.",
          },
        };
      }
      const toolName = msg.params.name;
      const toolExists = MCP_TOOLS.some((t) => t.name === toolName);
      if (!toolExists) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            message: `Неизвестный инструмент MCP: ${toolName}`,
          },
        };
      }
      try {
        const output = await executeMcpTool(
          db,
          caller,
          toolName,
          msg.params.arguments,
        );
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(output, null, 2),
              },
            ],
            isError: false,
          },
        };
      } catch (err) {
        if (err instanceof UnknownMcpToolError) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: err.message },
          };
        }
        const message =
          err instanceof ZodError
            ? `Некорректные аргументы инструмента: ${err.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`
            : err instanceof Error
              ? err.message
              : "Ошибка выполнения инструмента.";
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: message }],
            isError: true,
          },
        };
      }
    }

    default:
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32601,
          message: `Method not found: ${msg.method}`,
        },
      };
  }
}

function sendMethodNotAllowed(reply: FastifyReply) {
  return reply
    .code(405)
    .header("Allow", "POST")
    .send({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed." },
      id: null,
    });
}

export function registerMcpRoutes(app: FastifyInstance, db: Database) {
  app.get("/api/mcp", async (_req, reply) => sendMethodNotAllowed(reply));
  app.delete("/api/mcp", async (_req, reply) => sendMethodNotAllowed(reply));

  app.post(
    "/api/mcp",
    { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
    async (req, reply) => {
      let caller: AuthenticatedApiToken;
      try {
        caller = await authenticateApiToken(req, db);
      } catch (err) {
        const status =
          err instanceof HttpError &&
          (err.statusCode === 401 || err.statusCode === 403)
            ? err.statusCode
            : 401;
        if (status === 401) {
          reply.header("WWW-Authenticate", 'Bearer realm="Custodian MCP"');
        }
        return reply.code(status).send({
          jsonrpc: "2.0",
          error: {
            code: -32001,
            message:
              err instanceof Error ? err.message : "Ошибка аутентификации MCP.",
          },
          id: null,
        });
      }

      try {
        const body = req.body;
        if (Array.isArray(body)) {
          if (body.length === 0 || body.length > MAX_MCP_BATCH_SIZE) {
            return reply.code(400).send({
              jsonrpc: "2.0",
              error: { code: -32600, message: "Invalid Request" },
              id: null,
            });
          }
          const responses: JsonRpcResponse[] = [];
          for (const item of body) {
            const res = await handleSingleJsonRpc(item, db, caller);
            if (res !== null) responses.push(res);
          }
          if (responses.length === 0) {
            return reply.code(202).send();
          }
          return reply.code(200).send(responses);
        }

        if (!isJsonRpcObject(body)) {
          return reply.code(400).send({
            jsonrpc: "2.0",
            error: { code: -32600, message: "Invalid Request" },
            id: null,
          });
        }

        const response = await handleSingleJsonRpc(body, db, caller);
        if (response === null) {
          return reply.code(202).send();
        }
        return reply.code(200).send(response);
      } finally {
        erase(caller.vaultKey);
      }
    },
  );
}
