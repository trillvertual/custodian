import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import serverPkg from "../package.json" with { type: "json" };
import {
  infraBillingConfigSchema,
  normalizeInfraBillingBaseUrl,
  normalizeInfraBillingToken,
  type InfraBillingConfig,
  type InfraBillingProviderKind,
  type VaultRecord,
} from "../../../packages/core/src/index.ts";
import { config } from "./config.ts";
import { HttpError } from "./http.ts";

const REQUEST_TIMEOUT_MS = 15_000;
const AUTO_SELECT_FAMILY_TIMEOUT_MS = 500;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const USER_AGENT = `Custodian/${serverPkg.version}`;

const httpAgent = new http.Agent({
  keepAlive: false,
  autoSelectFamily: true,
  autoSelectFamilyAttemptTimeout: AUTO_SELECT_FAMILY_TIMEOUT_MS,
});

const httpsAgent = new https.Agent({
  keepAlive: false,
  autoSelectFamily: true,
  autoSelectFamilyAttemptTimeout: AUTO_SELECT_FAMILY_TIMEOUT_MS,
});

const PASSWORD_BASED_KINDS = new Set<string>([
  "selectel",
  "vkcloud",
  "hostvds",
  "billmgr",
  "hostbill",
  "beget",
  "doubleservers",
  "tubehosting",
]);

const ALLOWED_CONNECTOR_BASE_URLS: Partial<Record<string, readonly string[]>> =
  {
    aeza: ["https://my.aeza.net", "https://my.aeza.ru"],
    vdsina: ["https://userapi.vdsina.ru", "https://userapi.vdsina.com"],
    ishosting: [
      "https://api.ishosting.com",
      "https://api.ishosting.io",
      "https://my.ishosting.com",
      "https://my.ishosting.io",
    ],
    serverspace: [
      "https://api.serverspace.io",
      "https://api.serverspace.kz",
      "https://api.serverspace.ru",
      "https://api.serverspace.us",
      "https://api.serverspace.by",
      "https://api.serverspace.com.br",
      "https://api.serverspace.com.tr",
    ],
    hostvds: ["https://hostvds.com", "https://cloudcore.ru"],
  };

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

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => {
    if (!/^[0-9]{1,3}$/.test(p)) return -1;
    return Number(p);
  });
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedIpv4(
  v4: [number, number, number, number],
  allowPrivate: boolean,
): boolean {
  const [a, b, c, d] = v4;
  // Always block unspecified, link-local / cloud metadata, and multicast/broadcast.
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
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

function parseIpv6Groups(raw: string): number[] | null {
  const zoneIdx = raw.indexOf("%");
  const ip = (zoneIdx === -1 ? raw : raw.slice(0, zoneIdx)).toLowerCase();
  if (!ip.includes(":")) return null;

  let expanded = ip;
  const lastColon = expanded.lastIndexOf(":");
  const tail = expanded.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    expanded = `${expanded.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = expanded.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const parts = side.split(":");
    const out: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };

  if (halves.length === 1) {
    const groups = parseSide(halves[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(halves[0]!);
  const right = parseSide(halves[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function groupsToIpv4(
  hi: number,
  lo: number,
): [number, number, number, number] {
  return [(hi >>> 8) & 0xff, hi & 0xff, (lo >>> 8) & 0xff, lo & 0xff];
}

function allowPrivateIntegrationUrlsFromEnv(): boolean {
  const raw = process.env.ALLOW_PRIVATE_INTEGRATION_URLS?.trim().toLowerCase();
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  return config.allowPrivateIntegrationUrls;
}

export function isBlockedIntegrationIp(
  ip: string,
  allowPrivate = allowPrivateIntegrationUrlsFromEnv(),
): boolean {
  const normalized = ip.trim().toLowerCase();
  const v4 = parseIpv4(normalized);
  if (v4) {
    return isBlockedIpv4(v4, allowPrivate);
  }

  const g = parseIpv6Groups(normalized);
  if (!g) return true;

  const isAllZero = g.every((x) => x === 0);
  if (isAllZero) return true; // ::

  // IPv4-mapped ::ffff:0:0/96 (covers both ::ffff:127.0.0.1 and ::ffff:7f00:1)
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0xffff
  ) {
    return isBlockedIpv4(groupsToIpv4(g[6]!, g[7]!), allowPrivate);
  }
  // IPv4-translated ::ffff:0:0:0/96
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0xffff &&
    g[5] === 0
  ) {
    return isBlockedIpv4(groupsToIpv4(g[6]!, g[7]!), allowPrivate);
  }
  // NAT64 well-known prefix 64:ff9b::/96
  if (
    g[0] === 0x0064 &&
    g[1] === 0xff9b &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0
  ) {
    return isBlockedIpv4(groupsToIpv4(g[6]!, g[7]!), allowPrivate);
  }
  // 6to4 prefix 2002::/16 embeds IPv4 in groups 1 and 2
  if (g[0] === 0x2002) {
    return isBlockedIpv4(groupsToIpv4(g[1]!, g[2]!), allowPrivate);
  }
  // Loopback ::1
  const isLoopback =
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0 &&
    g[7] === 1;
  if (isLoopback) return !allowPrivate;
  // Deprecated IPv4-compatible ::/96 (excluding :: and ::1 handled above)
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0
  ) {
    return isBlockedIpv4(groupsToIpv4(g[6]!, g[7]!), allowPrivate);
  }
  // Link-local fe80::/10
  if ((g[0]! & 0xffc0) === 0xfe80) return true;
  // AWS EC2 IPv6 metadata fd00:ec2::254
  if (
    g[0] === 0xfd00 &&
    g[1] === 0x0ec2 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0 &&
    g[7] === 0x0254
  ) {
    return true;
  }
  // Multicast ff00::/8
  if ((g[0]! & 0xff00) === 0xff00) return true;
  // Discard prefix 100::/64
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  // Unique local fc00::/7
  if (!allowPrivate && (g[0]! & 0xfe00) === 0xfc00) return true;
  return false;
}

export type ResolvedAddress = {
  address: string;
  family: 4 | 6;
};

export type ResolvedEndpoint = {
  baseUrl: string;
  host: string;
  addresses: ResolvedAddress[];
};

async function resolveValidatedInfraBillingUrl(
  rawUrl: string,
  allowPrivate = allowPrivateIntegrationUrlsFromEnv(),
): Promise<ResolvedEndpoint> {
  const normalizedUrl = normalizeInfraBillingBaseUrl(rawUrl);
  let parsed: URL;
  try {
    parsed = new URL(normalizedUrl);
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
      "Локальные и частные адреса infra-billing отключены политикой сервера. Для localhost или Docker-сети задайте ALLOW_PRIVATE_INTEGRATION_URLS=true в .env.",
    );
  }

  let validatedAddresses: ResolvedAddress[];
  const ipVersion = isIP(host);
  if (ipVersion) {
    if (isBlockedIntegrationIp(host, allowPrivate)) {
      const hint =
        !allowPrivate && !isBlockedIntegrationIp(host, true)
          ? " Для локальной или Docker-сети задайте ALLOW_PRIVATE_INTEGRATION_URLS=true в .env."
          : "";
      throw new HttpError(
        400,
        `Адрес infra-billing заблокирован защитой от SSRF.${hint}`,
      );
    }
    validatedAddresses = [{ address: host, family: ipVersion as 4 | 6 }];
  } else {
    let addresses: { address: string; family: number }[];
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
      const onlyPrivateBlocked =
        !allowPrivate &&
        addresses.length > 0 &&
        addresses.every(
          (entry) => !isBlockedIntegrationIp(entry.address, true),
        );
      const hint = onlyPrivateBlocked
        ? " Если infra-billing работает в одной Docker-сети, LAN или VPN с Custodian, задайте ALLOW_PRIVATE_INTEGRATION_URLS=true в .env."
        : "";
      throw new HttpError(
        400,
        `Адрес infra-billing указывает на запрещённую внутреннюю сеть.${hint}`,
      );
    }
    // Deduplicate and order IPv4 before IPv6 while retaining all validated addresses so
    // Happy Eyeballs works smoothly inside IPv4-only Docker bridges and IPv6-only hosts alike.
    const seen = new Set<string>();
    const v4: ResolvedAddress[] = [];
    const v6: ResolvedAddress[] = [];
    for (const entry of addresses) {
      const fam: 4 | 6 = entry.family === 6 ? 6 : 4;
      const key = `${fam}:${entry.address}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (fam === 4) v4.push({ address: entry.address, family: 4 });
      else v6.push({ address: entry.address, family: 6 });
    }
    validatedAddresses = [...v4, ...v6];
  }

  return {
    baseUrl: normalizeInfraBillingBaseUrl(`${parsed.origin}${parsed.pathname}`),
    host,
    addresses: validatedAddresses,
  };
}

export async function validateInfraBillingBaseUrl(
  rawUrl: string,
  allowPrivate = allowPrivateIntegrationUrlsFromEnv(),
): Promise<string> {
  return (await resolveValidatedInfraBillingUrl(rawUrl, allowPrivate)).baseUrl;
}

const TLS_ERROR_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_TLS_HANDSHAKE_TIMEOUT",
]);

function extractNetworkErrorCode(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const e = err as {
    code?: unknown;
    name?: unknown;
    cause?: unknown;
    errors?: unknown[];
  };
  if (e.name === "TimeoutError" || e.name === "AbortError") {
    return String(e.name);
  }
  if (typeof e.code === "string" && e.code) return e.code;
  if (Array.isArray(e.errors)) {
    for (const inner of e.errors) {
      const code = extractNetworkErrorCode(inner);
      if (code) return code;
    }
  }
  if (e.cause) return extractNetworkErrorCode(e.cause);
  return null;
}

function describeNetworkError(err: unknown): string {
  const code = extractNetworkErrorCode(err);
  if (
    code === "TimeoutError" ||
    code === "AbortError" ||
    code === "ETIMEDOUT"
  ) {
    return "Превышено время ожидания ответа от infra-billing (15 сек).";
  }
  if (code === "ECONNREFUSED") {
    return "Сервер infra-billing отклонил соединение (ECONNREFUSED). Проверьте адрес, порт и статус сервиса.";
  }
  if (code === "ENETUNREACH" || code === "EHOSTUNREACH") {
    return "Сеть или хост infra-billing недоступны из контейнера Custodian.";
  }
  if (code && TLS_ERROR_CODES.has(code)) {
    return `Ошибка проверки TLS-сертификата infra-billing (${code}). Проверьте цепочку сертификатов и доменное имя.`;
  }
  if (code === "ECONNRESET" || code === "EPIPE") {
    return `Соединение с infra-billing было разорвано (${code}).`;
  }
  return "Не удалось связаться с сервером infra-billing (сетевой сбой, таймаут или запрещённое перенаправление).";
}

function decodeResponseBody(
  raw: Buffer,
  contentEncodingHeader: string | string[] | undefined,
): string {
  const encoding = (
    Array.isArray(contentEncodingHeader)
      ? contentEncodingHeader[0]
      : contentEncodingHeader
  )
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();

  if (!encoding || encoding === "identity") {
    return raw.toString("utf8");
  }
  try {
    const opts = { maxOutputLength: MAX_RESPONSE_BYTES };
    if (encoding === "gzip" || encoding === "x-gzip") {
      return gunzipSync(raw, opts).toString("utf8");
    }
    if (encoding === "deflate") {
      return inflateSync(raw, opts).toString("utf8");
    }
    if (encoding === "br") {
      return brotliDecompressSync(raw, opts).toString("utf8");
    }
  } catch (err) {
    const code = extractNetworkErrorCode(err);
    if (code === "ERR_BUFFER_TOO_LARGE") {
      throw new HttpError(502, "Ответ infra-billing превышает лимит 2 МиБ.");
    }
    throw new HttpError(
      502,
      `Не удалось распаковать ответ infra-billing (${encoding}).`,
    );
  }
  throw new HttpError(
    502,
    `Неподдерживаемое сжатие ответа infra-billing (${encoding}).`,
  );
}

export function pinnedHttpRequest(
  targetUrl: URL,
  endpoint: ResolvedEndpoint,
  init: {
    method: "GET" | "POST" | "PATCH";
    headers: Record<string, string>;
    body?: string;
  },
): Promise<{ statusCode: number; text: string }> {
  return new Promise((resolve, reject) => {
    const isHttps = targetUrl.protocol === "https:";
    const transport = isHttps ? https : http;
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let settled = false;
    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = transport.request(
      targetUrl,
      {
        method: init.method,
        headers: init.headers,
        signal,
        agent: isHttps ? httpsAgent : httpAgent,
        ...(isHttps && !isIP(endpoint.host)
          ? { servername: endpoint.host }
          : {}),
        lookup: (_hostname, options, callback) => {
          const all = typeof options === "object" && Boolean(options?.all);
          const wantedFamily =
            typeof options === "number"
              ? options
              : typeof options === "object" &&
                  (options?.family === 4 || options?.family === 6)
                ? options.family
                : 0;
          const matching = wantedFamily
            ? endpoint.addresses.filter((a) => a.family === wantedFamily)
            : endpoint.addresses;
          const selected = matching.length ? matching : endpoint.addresses;
          if (all) {
            callback(
              null,
              selected.map((a) => ({ address: a.address, family: a.family })),
            );
          } else {
            const first = selected[0]!;
            callback(null, first.address, first.family);
          }
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 300 && statusCode < 400) {
          const location =
            typeof res.headers.location === "string"
              ? res.headers.location
              : "";
          res.resume();
          req.destroy();
          let message = `Сервер infra-billing вернул запрещённое перенаправление (HTTP ${statusCode}). Укажите конечный базовый URL панели без редиректа.`;
          if (location && targetUrl.protocol === "http:") {
            try {
              const redirected = new URL(location, targetUrl);
              if (
                redirected.protocol === "https:" &&
                redirected.hostname.toLowerCase() ===
                  targetUrl.hostname.toLowerCase()
              ) {
                message = `Сервер infra-billing перенаправляет на HTTPS (HTTP ${statusCode}). Укажите адрес с https://.`;
              }
            } catch {
              // Keep generic redirect error message.
            }
          }
          finishError(new HttpError(502, message));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_RESPONSE_BYTES) {
            res.destroy();
            req.destroy();
            finishError(
              new HttpError(502, "Ответ infra-billing превышает лимит 2 МиБ."),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", (err) => {
          finishError(new HttpError(502, describeNetworkError(err)));
        });
        res.on("end", () => {
          if (settled) return;
          try {
            const text = decodeResponseBody(
              Buffer.concat(chunks),
              res.headers["content-encoding"],
            );
            settled = true;
            resolve({ statusCode, text });
          } catch (err) {
            finishError(
              err instanceof Error
                ? err
                : new HttpError(
                    502,
                    "Не удалось прочитать ответ infra-billing.",
                  ),
            );
          }
        });
      },
    );

    req.on("error", (err) => {
      finishError(new HttpError(502, describeNetworkError(err)));
    });

    if (init.body !== undefined) {
      req.write(init.body);
    }
    req.end();
  });
}

async function infraRequest<T>(
  cfg: InfraBillingConfig,
  path: string,
  init: {
    method?: "GET" | "POST" | "PATCH";
    body?: unknown;
    endpoint?: ResolvedEndpoint;
  } = {},
): Promise<T> {
  const valid = infraBillingConfigSchema.parse({
    baseUrl: normalizeInfraBillingBaseUrl(cfg.baseUrl),
    apiToken: normalizeInfraBillingToken(cfg.apiToken),
  });
  const endpoint =
    init.endpoint ?? (await resolveValidatedInfraBillingUrl(valid.baseUrl));
  const targetUrl = new URL(
    `${endpoint.baseUrl}/api${path.startsWith("/") ? path : `/${path}`}`,
  );
  const body = init.body !== undefined ? JSON.stringify(init.body) : undefined;
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Accept-Encoding": "identity",
    "User-Agent": USER_AGENT,
    Authorization: `Bearer ${valid.apiToken}`,
    ...(body !== undefined
      ? {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(body)),
        }
      : {}),
  };

  const { statusCode, text } = await pinnedHttpRequest(targetUrl, endpoint, {
    method: init.method ?? "GET",
    headers,
    body,
  });

  let data: unknown = null;
  let parsedJson = false;
  if (text) {
    try {
      data = JSON.parse(text);
      parsedJson = true;
    } catch {
      data = null;
    }
  }

  if (statusCode < 200 || statusCode >= 300) {
    const apiMessage =
      (data as { error?: { message?: string } | string; message?: string })
        ?.error &&
      typeof (data as { error?: { message?: string } }).error === "object"
        ? (data as { error: { message?: string } }).error.message
        : typeof (data as { error?: string })?.error === "string"
          ? (data as { error: string }).error
          : (data as { message?: string })?.message;
    if (statusCode === 401 || statusCode === 403) {
      throw new HttpError(
        statusCode,
        apiMessage
          ? `infra-billing отклонил токен: ${apiMessage}`
          : "infra-billing отклонил API-токен или недостаточно прав (нужен full для записи).",
      );
    }
    throw new HttpError(
      statusCode >= 400 && statusCode < 500 ? statusCode : 502,
      apiMessage
        ? `Ошибка infra-billing (${statusCode}): ${apiMessage}`
        : `Ошибка infra-billing (HTTP ${statusCode}).`,
    );
  }

  if (statusCode !== 204 && !parsedJson) {
    throw new HttpError(
      502,
      `Сервер infra-billing вернул не JSON (HTTP ${statusCode}). Проверьте базовый URL панели и отсутствие внешней страницы авторизации перед /api.`,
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
  const endpoint = await resolveValidatedInfraBillingUrl(cfg.baseUrl);
  const baseUrl = endpoint.baseUrl;
  const [rawProviders, rawServices, rawAnalytics] = await Promise.all([
    infraRequest<Record<string, unknown>[]>({ ...cfg, baseUrl }, "/providers", {
      endpoint,
    }),
    infraRequest<Record<string, unknown>[]>({ ...cfg, baseUrl }, "/services", {
      endpoint,
    }),
    infraRequest<Record<string, unknown>>(
      { ...cfg, baseUrl },
      "/analytics/summary",
      { endpoint },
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

function resolveConnectorBaseUrl(
  providerKind: InfraBillingProviderKind,
  fields: VaultRecord["fields"],
  recordUrl: string,
): string | undefined {
  const explicit = findCustomField(fields, ["baseurl", "apiurl"]);
  if (explicit) return explicit;
  const trimmedUrl = recordUrl.trim();
  if (!trimmedUrl.startsWith("http://") && !trimmedUrl.startsWith("https://")) {
    return undefined;
  }
  if (providerKind === "billmgr" || providerKind === "hostbill") {
    return trimmedUrl;
  }
  const allowed = ALLOWED_CONNECTOR_BASE_URLS[providerKind];
  if (!allowed) return undefined;
  try {
    const origin = new URL(trimmedUrl).origin.toLowerCase();
    return allowed.includes(origin) ? origin : undefined;
  } catch {
    return undefined;
  }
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
    "projectid",
    "аккаунт",
  ]);
  const projectName = findCustomField(record.fields, [
    "projectname",
    "project",
    "tenantid",
    "pid",
    "проект",
  ]);
  const panelId = findCustomField(record.fields, ["panelid", "панель"]);
  const baseUrlField = resolveConnectorBaseUrl(
    providerKind,
    record.fields,
    record.url,
  );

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
  if (
    baseUrlField &&
    (providerKind === "aeza" ||
      providerKind === "vdsina" ||
      providerKind === "serverspace" ||
      providerKind === "ishosting")
  ) {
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
