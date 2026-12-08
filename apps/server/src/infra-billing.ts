import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  infraBillingConfigSchema,
  stripTrailingSlashes,
  type InfraBillingConfig,
  type InfraBillingProviderKind,
  type VaultRecord,
} from "../../../packages/core/src/index.ts";
import { config } from "./config.ts";
import { HttpError } from "./http.ts";

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const PASSWORD_BASED_KINDS = new Set<string>([
  "selectel",
  "hostvds",
  "billmgr",
  "hostbill",
  "beget",
  "doubleservers",
  "tubehosting",
]);

const DUAL_KEY_KINDS = new Set<string>([
  "porkbun",
  "spaceship",
  "aws",
  "cloudru",
]);

export type InfraBillingAccountSummary = {
  uuid: string;
  providerUuid: string;
  label: string | null;
  isEnabled: boolean;
  isPostpaid: boolean;
  balance: string | null;
  balanceCurrency: string | null;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  servicesCount: number;
  runwayDaysLeft: number | null;
  runwayHoursLeft: number | null;
  runwaySeverity: "critical" | "warning" | "ok" | null;
  suggestedTopUp: string | null;
};

export type InfraBillingProviderSummary = {
  uuid: string;
  name: string;
  kind: string;
  loginUrl: string | null;
  servicesCount: number;
  balances: { amount: string; currency: string }[];
  accounts: InfraBillingAccountSummary[];
};

export type InfraBillingServiceSummary = {
  uuid: string;
  providerUuid: string;
  providerName: string;
  providerKind: string;
  providerLoginUrl: string | null;
  accountUuid: string;
  accountLabel: string | null;
  name: string;
  description: string | null;
  type: string;
  externalId: string | null;
  address: string | null;
  countryCode: string | null;
  cost: string;
  currency: string;
  period: string;
  nextBillingAt: string | null;
  isActive: boolean;
  isManaged: boolean;
  daysUntil: number | null;
  daysOverdue: number | null;
  covered: boolean | null;
  severity: "critical" | "warning" | "ok";
};

export type InfraBillingSnapshot = {
  baseUrl: string;
  fetchedAt: string;
  summary: {
    baseCurrency: string;
    monthlyTotal: string;
    yearlyProjection: string;
    providersCount: number;
    servicesCount: number;
    attentionCount: number;
  };
  providers: InfraBillingProviderSummary[];
  services: InfraBillingServiceSummary[];
};

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

export function isBlockedIntegrationIp(
  ip: string,
  allowPrivate = config.allowPrivateIntegrationUrls ||
    process.env.ALLOW_PRIVATE_INTEGRATION_URLS === "true",
): boolean {
  const normalized = ip.trim().toLowerCase();
  if (normalized.startsWith("::ffff:")) {
    return isBlockedIntegrationIp(normalized.slice(7), allowPrivate);
  }
  const v4 = parseIpv4(normalized);
  if (v4) {
    const [a, b] = [v4[0]!, v4[1]!];
    // Always block unspecified, link-local / cloud metadata, and multicast/broadcast.
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b === 100 && v4[2] === 100 && v4[3] === 200) return true;
    if (a >= 224) return true;
    if (!allowPrivate) {
      if (a === 127) return true;
      if (a === 10) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
    }
    return false;
  }

  // IPv6 checks
  if (normalized === "::") return true;
  // Link-local fe80::/10 and AWS EC2 metadata fd00:ec2::254
  if (/^fe[89ab][0-9a-f]:/.test(normalized)) return true;
  if (normalized === "fd00:ec2::254") return true;
  // Multicast ff00::/8
  if (normalized.startsWith("ff")) return true;
  if (!allowPrivate) {
    if (normalized === "::1") return true;
    // Unique local fc00::/7
    if (/^f[cd][0-9a-f]{2}:/.test(normalized)) return true;
  }
  return false;
}

export async function validateInfraBillingBaseUrl(
  rawUrl: string,
  allowPrivate = config.allowPrivateIntegrationUrls ||
    process.env.ALLOW_PRIVATE_INTEGRATION_URLS === "true",
): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new HttpError(400, "Некорректный адрес infra-billing.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new HttpError(
      400,
      "Адрес infra-billing должен использовать HTTP или HTTPS.",
    );
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(
      400,
      "Не передавайте логин или пароль в URL infra-billing.",
    );
  }
  if (parsed.search || parsed.hash) {
    throw new HttpError(
      400,
      "Укажите базовый адрес infra-billing без параметров запроса.",
    );
  }

  const host =
    parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
      ? parsed.hostname.slice(1, -1)
      : parsed.hostname;
  if (!host) throw new HttpError(400, "Некорректный хост infra-billing.");
  if (!allowPrivate && host.toLowerCase() === "localhost") {
    throw new HttpError(
      400,
      "Локальные и частные адреса infra-billing отключены политикой сервера.",
    );
  }

  if (isIP(host)) {
    if (isBlockedIntegrationIp(host, allowPrivate)) {
      throw new HttpError(
        400,
        "Адрес infra-billing заблокирован защитой от SSRF.",
      );
    }
  } else {
    let addresses: { address: string }[];
    try {
      addresses = await lookup(host, { all: true, verbatim: true });
    } catch {
      throw new HttpError(
        502,
        `Не удалось разрешить DNS-имя ${host} для infra-billing.`,
      );
    }
    if (
      !addresses.length ||
      addresses.some((entry) =>
        isBlockedIntegrationIp(entry.address, allowPrivate),
      )
    ) {
      throw new HttpError(
        400,
        "Адрес infra-billing указывает на запрещённую внутреннюю сеть.",
      );
    }
  }

  return stripTrailingSlashes(`${parsed.origin}${parsed.pathname}`);
}

async function infraRequest<T>(
  cfg: InfraBillingConfig,
  path: string,
  init: { method?: "GET" | "POST" | "PATCH"; body?: unknown } = {},
): Promise<T> {
  const valid = infraBillingConfigSchema.parse(cfg);
  const base = await validateInfraBillingBaseUrl(valid.baseUrl);
  const url = `${base}/api${path.startsWith("/") ? path : `/${path}`}`;

  let res: Response;
  try {
    res = await fetch(url, {
      method: init.method ?? "GET",
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${valid.apiToken}`,
        ...(init.body !== undefined
          ? { "Content-Type": "application/json" }
          : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch {
    throw new HttpError(
      502,
      "Не удалось связаться с сервером infra-billing (сетевой сбой, таймаут или запрещённое перенаправление).",
    );
  }

  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (reader) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new HttpError(502, "Ответ infra-billing превышает лимит 2 МиБ.");
      }
      chunks.push(value);
    }
  }
  const text = Buffer.concat(chunks).toString("utf8");
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    const apiMessage =
      (data as { error?: { message?: string } | string; message?: string })
        ?.error &&
      typeof (data as { error?: { message?: string } }).error === "object"
        ? (data as { error: { message?: string } }).error.message
        : typeof (data as { error?: string })?.error === "string"
          ? (data as { error: string }).error
          : (data as { message?: string })?.message;
    if (res.status === 401 || res.status === 403) {
      throw new HttpError(
        res.status,
        apiMessage
          ? `infra-billing отклонил токен: ${apiMessage}`
          : "infra-billing отклонил API-токен или недостаточно прав (нужен full для записи).",
      );
    }
    throw new HttpError(
      res.status >= 400 && res.status < 500 ? res.status : 502,
      apiMessage
        ? `Ошибка infra-billing (${res.status}): ${apiMessage}`
        : `Ошибка infra-billing (HTTP ${res.status}).`,
    );
  }

  return data as T;
}

function extractServiceAddress(
  meta: Record<string, unknown> | null,
): string | null {
  if (!meta || typeof meta !== "object") return null;
  for (const key of [
    "ip",
    "ipv4",
    "publicIp",
    "host",
    "hostname",
    "domain",
    "fqdn",
    "endpoint",
  ]) {
    const val = meta[key];
    if (typeof val === "string" && val.trim()) return val.trim().slice(0, 255);
    if (Array.isArray(val) && typeof val[0] === "string" && val[0].trim()) {
      return val[0].trim().slice(0, 255);
    }
  }
  return null;
}

export async function fetchInfraBillingSnapshot(
  cfg: InfraBillingConfig,
): Promise<InfraBillingSnapshot> {
  const baseUrl = await validateInfraBillingBaseUrl(cfg.baseUrl);
  const [rawProviders, rawServices, rawAnalytics] = await Promise.all([
    infraRequest<Record<string, unknown>[]>({ ...cfg, baseUrl }, "/providers"),
    infraRequest<Record<string, unknown>[]>({ ...cfg, baseUrl }, "/services"),
    infraRequest<Record<string, unknown>>(
      { ...cfg, baseUrl },
      "/analytics/summary",
    ),
  ]);

  const providersList = Array.isArray(rawProviders) ? rawProviders : [];
  const servicesList = Array.isArray(rawServices) ? rawServices : [];
  const analytics =
    rawAnalytics && typeof rawAnalytics === "object" ? rawAnalytics : {};

  const upcomingMap = new Map<
    string,
    {
      daysUntil: number;
      covered: boolean | null;
      severity: "critical" | "warning" | "ok";
    }
  >();
  for (const item of Array.isArray(analytics.upcomingBillings)
    ? analytics.upcomingBillings
    : []) {
    if (
      item &&
      typeof item === "object" &&
      typeof item.serviceUuid === "string"
    ) {
      upcomingMap.set(item.serviceUuid, {
        daysUntil: typeof item.daysUntil === "number" ? item.daysUntil : 0,
        covered: typeof item.covered === "boolean" ? item.covered : null,
        severity:
          item.severity === "critical" || item.severity === "warning"
            ? item.severity
            : "ok",
      });
    }
  }

  const overdueMap = new Map<string, number>();
  for (const item of Array.isArray(analytics.overdueBillings)
    ? analytics.overdueBillings
    : []) {
    if (
      item &&
      typeof item === "object" &&
      typeof item.serviceUuid === "string" &&
      typeof item.daysOverdue === "number"
    ) {
      overdueMap.set(item.serviceUuid, item.daysOverdue);
    }
  }

  const runwayMap = new Map<
    string,
    {
      daysLeft: number;
      hoursLeft: number;
      severity: "critical" | "warning" | "ok";
    }
  >();
  for (const item of Array.isArray(analytics.balanceRunway)
    ? analytics.balanceRunway
    : []) {
    if (
      item &&
      typeof item === "object" &&
      typeof item.accountUuid === "string"
    ) {
      runwayMap.set(item.accountUuid, {
        daysLeft: typeof item.daysLeft === "number" ? item.daysLeft : 0,
        hoursLeft: typeof item.hoursLeft === "number" ? item.hoursLeft : 0,
        severity:
          item.severity === "critical" || item.severity === "warning"
            ? item.severity
            : "ok",
      });
    }
  }

  const topUpMap = new Map<string, string>();
  for (const item of Array.isArray(analytics.balanceTopUps)
    ? analytics.balanceTopUps
    : []) {
    if (
      item &&
      typeof item === "object" &&
      typeof item.accountUuid === "string" &&
      typeof item.amount === "string"
    ) {
      topUpMap.set(item.accountUuid, item.amount);
    }
  }

  const providerById = new Map<
    string,
    {
      name: string;
      kind: string;
      loginUrl: string | null;
      accounts: Map<string, string | null>;
    }
  >();

  let attentionCount = 0;

  const providers: InfraBillingProviderSummary[] = providersList.map((p) => {
    const uuid = String(p.uuid ?? "");
    const name = String(p.name ?? "Провайдер");
    const kind = String(p.kind ?? "manual");
    const loginUrl = typeof p.loginUrl === "string" ? p.loginUrl : null;
    const rawAccounts = Array.isArray(p.accounts) ? p.accounts : [];
    const accountLabels = new Map<string, string | null>();

    const accounts: InfraBillingAccountSummary[] = rawAccounts.map((acc) => {
      const a = (acc ?? {}) as Record<string, unknown>;
      const accUuid = String(a.uuid ?? "");
      const label = typeof a.label === "string" ? a.label : null;
      accountLabels.set(accUuid, label);
      const runway = runwayMap.get(accUuid);
      const lastSyncError =
        typeof a.lastSyncError === "string" && a.lastSyncError
          ? a.lastSyncError
          : null;
      if (
        lastSyncError ||
        runway?.severity === "critical" ||
        runway?.severity === "warning"
      ) {
        attentionCount += 1;
      }
      return {
        uuid: accUuid,
        providerUuid: uuid,
        label,
        isEnabled: a.isEnabled !== false,
        isPostpaid: Boolean(a.isPostpaid),
        balance: typeof a.balance === "string" ? a.balance : null,
        balanceCurrency:
          typeof a.balanceCurrency === "string" ? a.balanceCurrency : null,
        lastSyncAt: typeof a.lastSyncAt === "string" ? a.lastSyncAt : null,
        lastSyncError,
        servicesCount:
          typeof a.servicesCount === "number" ? a.servicesCount : 0,
        runwayDaysLeft: runway ? runway.daysLeft : null,
        runwayHoursLeft: runway ? runway.hoursLeft : null,
        runwaySeverity: runway ? runway.severity : null,
        suggestedTopUp: topUpMap.get(accUuid) ?? null,
      };
    });

    providerById.set(uuid, { name, kind, loginUrl, accounts: accountLabels });

    const balances = (Array.isArray(p.balances) ? p.balances : [])
      .filter((b): b is { amount: string; currency: string } =>
        Boolean(
          b &&
          typeof b === "object" &&
          typeof (b as { amount?: unknown }).amount === "string" &&
          typeof (b as { currency?: unknown }).currency === "string",
        ),
      )
      .map((b) => ({ amount: b.amount, currency: b.currency }));

    return {
      uuid,
      name,
      kind,
      loginUrl,
      servicesCount: typeof p.servicesCount === "number" ? p.servicesCount : 0,
      balances,
      accounts,
    };
  });

  const services: InfraBillingServiceSummary[] = servicesList.map((s) => {
    const uuid = String(s.uuid ?? "");
    const providerUuid = String(s.providerUuid ?? "");
    const accountUuid = String(s.accountUuid ?? "");
    const prov = providerById.get(providerUuid);
    const upcoming = upcomingMap.get(uuid);
    const daysOverdue = overdueMap.get(uuid) ?? null;
    const severity: "critical" | "warning" | "ok" =
      daysOverdue !== null ? "critical" : upcoming ? upcoming.severity : "ok";
    if (severity !== "ok") attentionCount += 1;

    return {
      uuid,
      providerUuid,
      providerName: prov?.name ?? "Провайдер",
      providerKind: prov?.kind ?? "manual",
      providerLoginUrl: prov?.loginUrl ?? null,
      accountUuid,
      accountLabel: prov?.accounts.get(accountUuid) ?? null,
      name: String(s.name ?? "Сервис"),
      description: typeof s.description === "string" ? s.description : null,
      type: String(s.type ?? "other"),
      externalId: typeof s.externalId === "string" ? s.externalId : null,
      address: extractServiceAddress(
        s.meta && typeof s.meta === "object"
          ? (s.meta as Record<string, unknown>)
          : null,
      ),
      countryCode: typeof s.countryCode === "string" ? s.countryCode : null,
      cost: typeof s.cost === "string" ? s.cost : "0",
      currency: typeof s.currency === "string" ? s.currency : "USD",
      period: typeof s.period === "string" ? s.period : "monthly",
      nextBillingAt:
        typeof s.nextBillingAt === "string" ? s.nextBillingAt : null,
      isActive: s.isActive !== false,
      isManaged: Boolean(s.isManaged),
      daysUntil: upcoming ? upcoming.daysUntil : null,
      daysOverdue,
      covered: upcoming ? upcoming.covered : null,
      severity,
    };
  });

  return {
    baseUrl,
    fetchedAt: new Date().toISOString(),
    summary: {
      baseCurrency:
        typeof analytics.baseCurrency === "string"
          ? analytics.baseCurrency
          : "USD",
      monthlyTotal:
        typeof analytics.monthlyTotal === "string"
          ? analytics.monthlyTotal
          : "0",
      yearlyProjection:
        typeof analytics.yearlyProjection === "string"
          ? analytics.yearlyProjection
          : "0",
      providersCount: providers.length,
      servicesCount: services.length,
      attentionCount,
    },
    providers,
    services,
  };
}

function findCustomField(
  fields: VaultRecord["fields"],
  aliases: string[],
): string | undefined {
  const normalized = aliases.map((a) =>
    a.toLowerCase().replace(/[\s_-]+/g, ""),
  );
  for (const field of fields) {
    const key = field.name.toLowerCase().replace(/[\s_-]+/g, "");
    if (normalized.includes(key) && field.value.trim()) {
      return field.value.trim();
    }
  }
  return undefined;
}

export function mapRecordToProviderCredentials(
  record: Pick<VaultRecord, "url" | "username" | "secret" | "totp" | "fields">,
  providerKind: InfraBillingProviderKind,
): Record<string, string> {
  if (providerKind === "manual") {
    throw new HttpError(
      400,
      "Провайдер типа manual не использует API-ключи или автосинхронизацию.",
    );
  }
  const primarySecret =
    record.secret.trim() ||
    findCustomField(record.fields, [
      "token",
      "apitoken",
      "apikey",
      "апитокен",
      "токен",
      "ключ",
      "password",
      "пароль",
    ]) ||
    "";

  if (!primarySecret) {
    throw new HttpError(
      400,
      "В записи отсутствует секрет (API-токен или пароль) для передачи в infra-billing.",
    );
  }

  const payload: Record<string, string> = {};
  const accountId = findCustomField(record.fields, [
    "accountid",
    "account",
    "аккаунт",
  ]);
  const projectName = findCustomField(record.fields, [
    "projectname",
    "project",
    "tenantid",
    "проект",
  ]);
  const panelId = findCustomField(record.fields, ["panelid", "панель"]);
  const baseUrlField =
    findCustomField(record.fields, ["baseurl", "apiurl"]) ||
    (record.url.startsWith("http://") || record.url.startsWith("https://")
      ? record.url.trim()
      : undefined);

  if (accountId) payload.accountId = accountId;
  if (projectName) payload.projectName = projectName;
  if (panelId) payload.panelId = panelId;

  if (PASSWORD_BASED_KINDS.has(providerKind)) {
    payload.password = primarySecret;
    const login =
      record.username.trim() ||
      findCustomField(record.fields, ["username", "login", "логин", "email"]);
    if (login) payload.username = login;
    if (
      baseUrlField &&
      (providerKind === "billmgr" ||
        providerKind === "hostbill" ||
        providerKind === "hostvds")
    ) {
      payload.baseUrl = baseUrlField;
    }
    if (record.totp?.secret) {
      payload.totpSecret = record.totp.secret;
    }
    const apiPassword = findCustomField(record.fields, [
      "apipassword",
      "парольapi",
    ]);
    if (apiPassword) payload.apiPassword = apiPassword;
    const email = findCustomField(record.fields, ["email", "почта"]);
    if (email) payload.email = email;
    const webPassword = findCustomField(record.fields, ["webpassword"]);
    if (webPassword) payload.webPassword = webPassword;
    return payload;
  }

  if (DUAL_KEY_KINDS.has(providerKind)) {
    const keyId =
      record.username.trim() ||
      findCustomField(record.fields, [
        "accesskeyid",
        "apikey",
        "keyid",
        "token",
      ]);
    const secondarySecret = findCustomField(record.fields, [
      "secretkey",
      "secretaccesskey",
      "secretapikey",
      "apisecret",
      "секретныйключ",
    ]);
    if (keyId && secondarySecret) {
      payload.token = keyId;
      payload.secretKey = secondarySecret;
    } else if (keyId) {
      payload.token = keyId;
      payload.secretKey = primarySecret;
    } else if (secondarySecret) {
      payload.token = primarySecret;
      payload.secretKey = secondarySecret;
    } else {
      payload.token = primarySecret;
    }
    return payload;
  }

  payload.token = primarySecret;
  if (baseUrlField && (providerKind === "aeza" || providerKind === "vdsina")) {
    payload.baseUrl = baseUrlField;
  }
  return payload;
}

export async function pushCredentialsToInfraBilling(
  cfg: InfraBillingConfig,
  input:
    | {
        mode: "update-account";
        accountUuid: string;
        providerUuid?: string;
        providerKind: InfraBillingProviderKind;
        credentials: Record<string, string>;
        triggerSync?: boolean;
      }
    | {
        mode: "create-provider";
        name: string;
        providerKind: InfraBillingProviderKind;
        loginUrl?: string;
        accountLabel?: string;
        credentials: Record<string, string>;
        triggerSync?: boolean;
      },
): Promise<{
  providerUuid: string;
  accountUuid: string;
  providerKind: InfraBillingProviderKind;
  label: string;
  synced: boolean;
  syncError: string | null;
}> {
  let providerUuid: string;
  let accountUuid: string;
  let label: string;

  if (input.mode === "update-account") {
    const updated = await infraRequest<Record<string, unknown>>(
      cfg,
      `/provider-accounts/${encodeURIComponent(input.accountUuid)}`,
      {
        method: "PATCH",
        body: input.credentials,
      },
    );
    accountUuid = String(updated?.uuid ?? input.accountUuid);
    providerUuid = String(updated?.providerUuid ?? input.providerUuid ?? "");
    label =
      typeof updated?.label === "string" && updated.label
        ? updated.label
        : input.providerKind;
  } else {
    const created = await infraRequest<Record<string, unknown>>(
      cfg,
      "/providers",
      {
        method: "POST",
        body: {
          name: input.name.trim(),
          kind: input.providerKind,
          ...(input.loginUrl ? { loginUrl: input.loginUrl } : {}),
          account: {
            ...(input.accountLabel ? { label: input.accountLabel } : {}),
            ...input.credentials,
          },
        },
      },
    );
    providerUuid = String(created?.uuid ?? "");
    const firstAcc = Array.isArray(created?.accounts)
      ? (created.accounts[0] as Record<string, unknown> | undefined)
      : undefined;
    accountUuid = String(firstAcc?.uuid ?? "");
    label = String(created?.name ?? input.name);
    if (!providerUuid || !accountUuid) {
      throw new HttpError(
        502,
        "infra-billing создал провайдера, но не вернул идентификаторы аккаунта.",
      );
    }
  }

  let synced = false;
  let syncError: string | null = null;
  if (input.triggerSync !== false && accountUuid) {
    try {
      await infraRequest(
        cfg,
        `/provider-accounts/${encodeURIComponent(accountUuid)}/sync`,
        { method: "POST" },
      );
      synced = true;
    } catch (err) {
      syncError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    providerUuid,
    accountUuid,
    providerKind: input.providerKind,
    label,
    synced,
    syncError,
  };
}
