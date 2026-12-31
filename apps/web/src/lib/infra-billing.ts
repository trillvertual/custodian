import { useCallback, useEffect, useRef, useState } from "react";
import {
  deriveInfraBillingKey,
  encode,
  erase,
  infraBillingConfigSchema,
  infraBillingProviderKindSchema,
  normalizeInfraBillingBaseUrl,
  normalizeInfraBillingToken,
  openInfraBillingConfig,
  sealInfraBillingConfig,
  type DecryptedRecord,
  type Encrypted,
  type InfraBillingConfig,
  type InfraBillingLink,
  type InfraBillingProviderKind,
  type VaultRecord,
} from "../../../../packages/core/src/index.ts";
import { api } from "./api";
import { blankRecord } from "./record-presets";
import type { VaultStore } from "./store";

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

export type InfraBillingStoredResponse =
  | { configured: false }
  | {
      configured: true;
      epoch: number;
      box: Encrypted;
      updatedAt: string;
      updatedByName: string;
    };

export const providerKindLabels: Record<InfraBillingProviderKind, string> = {
  timeweb: "Timeweb Cloud",
  hetzner: "Hetzner",
  hostkey: "Hostkey",
  netcup: "Netcup",
  hostbill: "HostBill",
  billmgr: "BILLmanager",
  selectel: "Selectel",
  "4vps": "4VPS",
  netlen: "Netlen",
  beget: "Beget",
  porkbun: "Porkbun",
  spaceship: "Spaceship",
  vultr: "Vultr",
  linode: "Linode / Akamai",
  aeza: "Aeza",
  vdsina: "VDSina",
  ruvds: "RUVDS",
  cloudflare: "Cloudflare",
  stormwall: "StormWall",
  netangels: "NetAngels",
  yandex: "Yandex Cloud",
  doubleservers: "DoubleServers",
  openrouter: "OpenRouter",
  hostup: "HostUp",
  hostvds: "HostVDS",
  datapacket: "DataPacket",
  tubehosting: "Tube Hosting",
  gcore: "Gcore",
  nodehost: "NodeHost",
  ishosting: "is*hosting",
  akenai: "Akenai",
  aws: "AWS",
  googlecloud: "Google Cloud",
  cloudru: "Cloud.ru",
  vkcloud: "VK Cloud",
  ultahost: "UltaHost",
  h2nexus: "H2NEXUS",
  senko: "Senko Digital",
  gigahost: "Gigahost",
  serverspace: "Serverspace",
  manual: "Вручную (без API)",
};

export const billingPeriodLabels: Record<string, string> = {
  hourly: "/ час",
  daily: "/ день",
  weekly: "/ нед",
  monthly: "/ мес",
  quarterly: "/ кв",
  semi_annual: "/ полгода",
  yearly: "/ год",
  biennial: "/ 2 года",
  triennial: "/ 3 года",
  onetime: "разово",
  one_time: "разово",
};

const PASSWORD_PROVIDER_KINDS = new Set<string>([
  "selectel",
  "vkcloud",
  "hostvds",
  "billmgr",
  "hostbill",
  "beget",
  "doubleservers",
]);

function coerceProviderKind(raw: string): InfraBillingProviderKind | undefined {
  const parsed = infraBillingProviderKindSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export type ResolvedRecordBilling = {
  link: InfraBillingLink;
  provider: InfraBillingProviderSummary | null;
  account: InfraBillingAccountSummary | null;
  service: InfraBillingServiceSummary | null;
  state: "ok" | "warn" | "failed" | "pending";
  statusLabel: string;
  attentionReason: string | null;
};

export function resolveRecordBillingDetails(
  link: InfraBillingLink | null | undefined,
  snapshot: InfraBillingSnapshot | null,
): ResolvedRecordBilling | null {
  if (!link) return null;
  if (!snapshot) {
    return {
      link,
      provider: null,
      account: null,
      service: null,
      state: "pending",
      statusLabel: link.label || "Привязано к infra-billing",
      attentionReason: null,
    };
  }

  const service = link.serviceUuid
    ? (snapshot.services.find((s) => s.uuid === link.serviceUuid) ?? null)
    : null;

  const targetProviderUuid = link.providerUuid ?? service?.providerUuid;
  let provider = targetProviderUuid
    ? (snapshot.providers.find((p) => p.uuid === targetProviderUuid) ?? null)
    : null;

  const targetAccountUuid = link.accountUuid ?? service?.accountUuid;
  let account: InfraBillingAccountSummary | null = null;
  if (targetAccountUuid) {
    if (provider) {
      account =
        provider.accounts.find((a) => a.uuid === targetAccountUuid) ?? null;
    }
    if (!account) {
      for (const p of snapshot.providers) {
        const found = p.accounts.find((a) => a.uuid === targetAccountUuid);
        if (found) {
          account = found;
          if (!provider) provider = p;
          break;
        }
      }
    }
  }

  if (!service && !account && !provider) {
    return {
      link,
      provider: null,
      account: null,
      service: null,
      state: "pending",
      statusLabel: link.label || "Объект не найден в infra-billing",
      attentionReason: null,
    };
  }

  if (account?.lastSyncError) {
    return {
      link,
      provider,
      account,
      service,
      state: "failed",
      statusLabel: "Ошибка синхронизации ключа",
      attentionReason: `Ошибка синхронизации в infra-billing: ${account.lastSyncError}`,
    };
  }

  if (service && service.daysOverdue !== null && service.daysOverdue > 0) {
    return {
      link,
      provider,
      account,
      service,
      state: "failed",
      statusLabel: `Просрочен на ${service.daysOverdue} дн.`,
      attentionReason: `Платёж просрочен на ${service.daysOverdue} дн.`,
    };
  }

  if (
    service?.severity === "critical" ||
    account?.runwaySeverity === "critical"
  ) {
    const reason =
      service?.covered === false
        ? "Недостаточно средств для следующего списания"
        : account?.runwayDaysLeft !== null &&
            account?.runwayDaysLeft !== undefined
          ? `Критически малый запас баланса (${account.runwayDaysLeft} дн.)`
          : "Требует срочного пополнения в infra-billing";
    return {
      link,
      provider,
      account,
      service,
      state: "failed",
      statusLabel: reason,
      attentionReason: reason,
    };
  }

  if (
    service?.severity === "warning" ||
    account?.runwaySeverity === "warning"
  ) {
    const reason =
      account?.runwayDaysLeft !== null && account?.runwayDaysLeft !== undefined
        ? `Запас баланса: ${account.runwayDaysLeft} дн.`
        : service?.daysUntil !== null && service?.daysUntil !== undefined
          ? `Списание через ${service.daysUntil} дн.`
          : "Скоро списание в infra-billing";
    return {
      link,
      provider,
      account,
      service,
      state: "warn",
      statusLabel: reason,
      attentionReason: reason,
    };
  }

  return {
    link,
    provider,
    account,
    service,
    state: "ok",
    statusLabel: service && !service.isActive ? "Неактивен" : "Активен",
    attentionReason: null,
  };
}

export function buildBillingAttentionMap(
  records: DecryptedRecord[],
  snapshot: InfraBillingSnapshot | null,
): Map<string, { state: "warn" | "failed"; label: string }> {
  const map = new Map<string, { state: "warn" | "failed"; label: string }>();
  if (!snapshot) return map;
  for (const r of records) {
    if (r.deletedAt || !r.data.infraBilling) continue;
    const resolved = resolveRecordBillingDetails(r.data.infraBilling, snapshot);
    if (
      resolved &&
      (resolved.state === "warn" || resolved.state === "failed") &&
      resolved.attentionReason
    ) {
      map.set(r.id, {
        state: resolved.state,
        label: resolved.attentionReason,
      });
    }
  }
  return map;
}

export type InfraBillingImportCandidate = {
  key: string;
  category: "account" | "service";
  alreadyLinked: boolean;
  subtitle: string;
  record: VaultRecord;
};

export function buildInfraBillingImportCandidates(
  snapshot: InfraBillingSnapshot,
  existingRecords: DecryptedRecord[],
): InfraBillingImportCandidate[] {
  const live = existingRecords.filter((r) => !r.deletedAt);
  const linkedServices = new Set<string>();
  const linkedAccounts = new Set<string>();

  for (const r of live) {
    const link = r.data.infraBilling;
    if (!link) continue;
    if (link.serviceUuid) linkedServices.add(link.serviceUuid);
    if (link.accountUuid && !link.serviceUuid) {
      linkedAccounts.add(link.accountUuid);
    }
  }

  const candidates: InfraBillingImportCandidate[] = [];

  for (const provider of snapshot.providers) {
    if (provider.kind === "manual") continue;
    const providerKind = coerceProviderKind(provider.kind);
    const isPassword = PASSWORD_PROVIDER_KINDS.has(provider.kind);

    for (const account of provider.accounts) {
      const label = account.label
        ? `${provider.name} · ${account.label}`
        : `${provider.name} API`;
      const base = blankRecord();
      const record: VaultRecord = {
        ...base,
        title: label.slice(0, 200),
        type: isPassword ? "login" : "token",
        url: provider.loginUrl ?? "",
        folder: "Провайдеры",
        tags: ["infra-billing", provider.kind.slice(0, 40)],
        note: account.balance
          ? `Аккаунт провайдера из infra-billing (${account.balance} ${account.balanceCurrency ?? ""}). Добавьте актуальный ключ для ротации.`
          : "Аккаунт провайдера из infra-billing. Добавьте актуальный API-ключ или пароль.",
        infraBilling: {
          providerUuid: provider.uuid,
          accountUuid: account.uuid,
          ...(providerKind ? { providerKind } : {}),
          label: label.slice(0, 200),
        },
      };
      candidates.push({
        key: `account:${account.uuid}`,
        category: "account",
        alreadyLinked: linkedAccounts.has(account.uuid),
        subtitle: `Аккаунт провайдера · ${providerKind ? providerKindLabels[providerKind] : provider.kind}`,
        record,
      });
    }
  }

  for (const service of snapshot.services) {
    const isServer = service.type === "vps" || service.type === "dedicated";
    const providerKind = coerceProviderKind(service.providerKind);
    const base = blankRecord();
    const label = `${service.providerName} · ${service.name}`;
    const noteParts = [
      service.description,
      service.externalId ? `Внешний ID: ${service.externalId}` : null,
      `Тариф: ${service.cost} ${service.currency} ${billingPeriodLabels[service.period] ?? service.period}`,
    ].filter(Boolean);

    const record: VaultRecord = {
      ...base,
      title: `${service.name} (${service.providerName})`.slice(0, 200),
      type: isServer ? "ssh" : "login",
      url: service.address || service.providerLoginUrl || "",
      username: isServer ? "root" : "",
      folder: "Инфраструктура",
      tags: ["infra-billing", service.providerKind, service.type]
        .filter((t) => Boolean(t && t.trim()))
        .map((t) => t.slice(0, 40))
        .slice(0, 20),
      note: noteParts.join("\n"),
      infraBilling: {
        providerUuid: service.providerUuid,
        ...(service.accountUuid ? { accountUuid: service.accountUuid } : {}),
        serviceUuid: service.uuid,
        ...(providerKind ? { providerKind } : {}),
        label: label.slice(0, 200),
      },
    };
    candidates.push({
      key: `service:${service.uuid}`,
      category: "service",
      alreadyLinked: linkedServices.has(service.uuid),
      subtitle: `${service.providerName} · ${service.cost} ${service.currency} ${billingPeriodLabels[service.period] ?? service.period}`,
      record,
    });
  }

  return candidates;
}

export type InfraBillingLinkOption = {
  value: string;
  label: string;
  link: InfraBillingLink | null;
};

export function serializeInfraBillingLinkKey(
  link: InfraBillingLink | null | undefined,
): string {
  if (!link) return "none";
  if (link.serviceUuid) return `service:${link.serviceUuid}`;
  if (link.accountUuid) return `account:${link.accountUuid}`;
  if (link.providerUuid) return `provider:${link.providerUuid}`;
  return "none";
}

export function buildInfraBillingLinkOptions(
  snapshot: InfraBillingSnapshot | null,
  currentLink: InfraBillingLink | null | undefined,
): InfraBillingLinkOption[] {
  const options: InfraBillingLinkOption[] = [
    { value: "none", label: "Не привязано", link: null },
  ];
  const seen = new Set<string>(["none"]);

  if (snapshot) {
    for (const provider of snapshot.providers) {
      const providerKind = coerceProviderKind(provider.kind);
      for (const account of provider.accounts) {
        const value = `account:${account.uuid}`;
        if (seen.has(value)) continue;
        seen.add(value);
        const label = account.label
          ? `Аккаунт: ${provider.name} (${account.label})`
          : `Аккаунт: ${provider.name}`;
        options.push({
          value,
          label,
          link: {
            providerUuid: provider.uuid,
            accountUuid: account.uuid,
            ...(providerKind ? { providerKind } : {}),
            label:
              `${provider.name}${account.label ? ` · ${account.label}` : ""}`.slice(
                0,
                200,
              ),
          },
        });
      }
    }

    for (const service of snapshot.services) {
      const value = `service:${service.uuid}`;
      if (seen.has(value)) continue;
      seen.add(value);
      const providerKind = coerceProviderKind(service.providerKind);
      options.push({
        value,
        label: `Сервис: ${service.name} (${service.providerName})`,
        link: {
          providerUuid: service.providerUuid,
          ...(service.accountUuid ? { accountUuid: service.accountUuid } : {}),
          serviceUuid: service.uuid,
          ...(providerKind ? { providerKind } : {}),
          label: `${service.providerName} · ${service.name}`.slice(0, 200),
        },
      });
    }
  }

  const currentKey = serializeInfraBillingLinkKey(currentLink);
  if (currentLink && currentKey !== "none" && !seen.has(currentKey)) {
    options.push({
      value: currentKey,
      label: currentLink.label
        ? `Текущая привязка: ${currentLink.label}`
        : "Текущая привязка infra-billing",
      link: currentLink,
    });
  }

  return options;
}

export function useInfraBilling(store: VaultStore) {
  const [configured, setConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [updatedByName, setUpdatedByName] = useState("");
  const [config, setConfig] = useState<InfraBillingConfig | null>(null);
  const [snapshot, setSnapshot] = useState<InfraBillingSnapshot | null>(null);

  const mounted = useRef(true);
  const generation = useRef(0);
  const storedBoxRef = useRef<{ epoch: number; box: Encrypted } | null>(null);

  const getIntegrationHeaders = useCallback((): Record<string, string> => {
    const currentKeys = store.keys.current;
    const session = store.session;
    if (!currentKeys || !session) {
      throw new Error("Хранилище заблокировано.");
    }
    const subkey = deriveInfraBillingKey(
      currentKeys.vaultKey,
      session.user.vaultId,
      session.user.epoch,
    );
    try {
      return { "X-Custodian-Integration-Key": encode(subkey) };
    } finally {
      erase(subkey);
    }
  }, [store.keys, store.session]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current += 1;
    };
  }, []);

  const fetchSnapshotWithConfig = useCallback(
    async (
      attempt = ++generation.current,
      currentKeys = store.keys.current,
    ) => {
      setRefreshing(true);
      setError("");
      try {
        const headers = getIntegrationHeaders();
        const snap = await api<InfraBillingSnapshot>(
          "/integrations/infra-billing/snapshot",
          "POST",
          undefined,
          headers,
        );
        if (
          mounted.current &&
          attempt === generation.current &&
          store.keys.current === currentKeys
        ) {
          setSnapshot(snap);
          setError("");
        }
        return snap;
      } catch (e) {
        if (
          mounted.current &&
          attempt === generation.current &&
          store.keys.current === currentKeys
        ) {
          setError(
            e instanceof Error
              ? e.message
              : "Не удалось загрузить данные infra-billing.",
          );
        }
        return null;
      } finally {
        if (mounted.current && attempt === generation.current) {
          setRefreshing(false);
        }
      }
    },
    [store.keys, getIntegrationHeaders],
  );

  const reload = useCallback(async () => {
    const currentKeys = store.keys.current;
    const session = store.session;
    if (!store.unlocked || !currentKeys || !session) {
      generation.current += 1;
      setConfigured(false);
      setConfig(null);
      setSnapshot(null);
      setError("");
      setLoading(false);
      return;
    }

    const attempt = ++generation.current;
    setLoading(true);
    setError("");
    try {
      const stored = await api<InfraBillingStoredResponse>(
        "/integrations/infra-billing",
      );
      if (
        !mounted.current ||
        attempt !== generation.current ||
        store.keys.current !== currentKeys
      ) {
        return;
      }
      if (!stored.configured) {
        storedBoxRef.current = null;
        setConfigured(false);
        setConfig(null);
        setSnapshot(null);
        setUpdatedAt(null);
        setUpdatedByName("");
        return;
      }
      const decrypted = openInfraBillingConfig(
        stored.box,
        currentKeys.vaultKey,
        session.user.vaultId,
        stored.epoch,
      );
      storedBoxRef.current = { epoch: stored.epoch, box: stored.box };
      setConfigured(true);
      setConfig(decrypted);
      setUpdatedAt(stored.updatedAt);
      setUpdatedByName(stored.updatedByName);
      await fetchSnapshotWithConfig(attempt, currentKeys);
    } catch (e) {
      if (
        mounted.current &&
        attempt === generation.current &&
        store.keys.current === currentKeys
      ) {
        setError(
          e instanceof Error
            ? e.message
            : "Не удалось прочитать настройки infra-billing.",
        );
      }
    } finally {
      if (mounted.current && attempt === generation.current) {
        setLoading(false);
      }
    }
  }, [store.unlocked, store.keys, store.session, fetchSnapshotWithConfig]);

  useEffect(() => {
    if (!store.unlocked || !store.session || !store.keys.current) {
      generation.current += 1;
      setConfigured(false);
      setConfig(null);
      setSnapshot(null);
      setError("");
      setLoading(false);
      return;
    }
    void reload();
  }, [
    store.unlocked,
    store.session?.user.vaultId,
    store.session?.user.epoch,
    reload,
  ]);

  const refreshSnapshot = useCallback(async () => {
    if (!config) return null;
    return fetchSnapshotWithConfig();
  }, [config, fetchSnapshotWithConfig]);

  const saveConfig = useCallback(
    async (baseUrl: string, apiToken: string) => {
      const currentKeys = store.keys.current;
      const session = store.session;
      if (!currentKeys || !session) {
        throw new Error("Хранилище заблокировано.");
      }
      const normalizedUrl = normalizeInfraBillingBaseUrl(baseUrl);
      const normalizedToken = normalizeInfraBillingToken(apiToken);
      const validated = infraBillingConfigSchema.safeParse({
        baseUrl: normalizedUrl,
        apiToken: normalizedToken,
      });
      if (!validated.success) {
        const hasUrlIssue = validated.error.issues.some(
          (i) => i.path[0] === "baseUrl",
        );
        throw new Error(
          hasUrlIssue
            ? "Укажите корректный адрес infra-billing с https:// или http:// (например, https://billing.example.com)."
            : "Укажите корректный API-токен infra-billing.",
        );
      }
      const cleanConfig: InfraBillingConfig = validated.data;
      const previousStored = storedBoxRef.current;
      const box = sealInfraBillingConfig(
        cleanConfig,
        currentKeys.vaultKey,
        session.user.vaultId,
        session.user.epoch,
      );
      const saved = await api<
        Extract<InfraBillingStoredResponse, { configured: true }>
      >("/integrations/infra-billing", "PUT", {
        epoch: session.user.epoch,
        box,
      });

      let snap: InfraBillingSnapshot;
      try {
        snap = await api<InfraBillingSnapshot>(
          "/integrations/infra-billing/snapshot",
          "POST",
          undefined,
          getIntegrationHeaders(),
        );
      } catch (err) {
        // Restore previous persisted state if verification fails.
        try {
          if (previousStored && previousStored.epoch === session.user.epoch) {
            await api("/integrations/infra-billing", "PUT", previousStored);
          } else {
            await api("/integrations/infra-billing", "DELETE");
          }
        } catch {
          // Best-effort rollback.
        }
        throw err;
      }

      if (mounted.current && store.keys.current === currentKeys) {
        generation.current += 1;
        storedBoxRef.current = { epoch: session.user.epoch, box };
        setConfigured(true);
        setConfig(cleanConfig);
        setSnapshot(snap);
        setUpdatedAt(saved.updatedAt);
        setUpdatedByName(saved.updatedByName);
        setError("");
      }
      return snap;
    },
    [store.keys, store.session, getIntegrationHeaders],
  );

  const disconnect = useCallback(async () => {
    await api("/integrations/infra-billing", "DELETE");
    if (mounted.current) {
      generation.current += 1;
      storedBoxRef.current = null;
      setConfigured(false);
      setConfig(null);
      setSnapshot(null);
      setUpdatedAt(null);
      setUpdatedByName("");
      setError("");
    }
  }, []);

  return {
    configured,
    loading,
    refreshing,
    error,
    updatedAt,
    updatedByName,
    config,
    snapshot,
    getIntegrationHeaders,
    reload,
    refreshSnapshot,
    saveConfig,
    disconnect,
  };
}

export type InfraBillingController = ReturnType<typeof useInfraBilling>;
