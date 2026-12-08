import type {
  DecryptedRecord,
  VaultRecord,
} from "../../../../packages/core/src/index.ts";

export const recordTypeLabels: Record<VaultRecord["type"], string> = {
  login: "Логин и пароль",
  token: "API-токен",
  ssh: "SSH-ключ",
  note: "Заметка",
};

export const vaultFilterLabels = {
  all: "Все записи",
  favorite: "Избранное",
  login: "Логины и пароли",
  token: "API-токены",
  ssh: "SSH-ключи",
  note: "Заметки",
  trash: "Корзина",
} as const;

export type VaultFilter = keyof typeof vaultFilterLabels;

export function secretFieldLabel(type: VaultRecord["type"], full = false) {
  if (type === "ssh") return full ? "Приватный ключ" : "SSH-ключ";
  if (type === "token") return "API-токен";
  return "Пароль";
}

export function matchesRecordQuery(
  record: DecryptedRecord,
  query: string,
  locale = "ru",
) {
  const needle = query.trim().toLocaleLowerCase(locale);
  if (!needle) return true;
  return [
    record.data.title,
    record.data.url,
    record.data.username,
    record.data.folder,
    ...record.data.tags,
    record.data.infraBilling?.label ?? "",
    record.data.infraBilling?.providerKind ?? "",
  ].some((value) => value.toLocaleLowerCase(locale).includes(needle));
}

export function formatShortDate(value: string) {
  return new Intl.DateTimeFormat("ru", {
    day: "numeric",
    month: "short",
  }).format(new Date(value));
}

export function formatDateTime(value: string) {
  return new Intl.DateTimeFormat("ru", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}
