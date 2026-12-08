import { useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, ExternalLink } from "lucide-react";
import { toast } from "sonner";
import {
  infraBillingProviderKinds,
  infraBillingProviderKindSchema,
  stripTrailingSlashes,
  type DecryptedRecord,
  type InfraBillingLink,
  type InfraBillingProviderKind,
} from "../../../../packages/core/src/index.ts";
import { api } from "../lib/api";
import {
  billingPeriodLabels,
  providerKindLabels,
  resolveRecordBillingDetails,
  type InfraBillingController,
} from "../lib/infra-billing";
import { formatShortDate } from "../lib/record-meta";
import type { VaultStore } from "../lib/store";
import { ErrorMessage, Field, Submit } from "./forms";
import { InkGlyph } from "./ink-glyph";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Dialog } from "./ui/dialog";
import { Form } from "./ui/form";
import { LabeledSelect } from "./ui/labeled-select";

const CONNECTOR_KINDS = infraBillingProviderKinds.filter(
  (k): k is Exclude<InfraBillingProviderKind, "manual"> => k !== "manual",
);

export function RecordBillingSection({
  record,
  store,
  billing,
  disabled = false,
}: {
  record: DecryptedRecord;
  store: VaultStore;
  billing?: InfraBillingController;
  disabled?: boolean;
}) {
  const [pushOpen, setPushOpen] = useState(false);

  const resolved = useMemo(
    () =>
      resolveRecordBillingDetails(
        record.data.infraBilling,
        billing?.snapshot ?? null,
      ),
    [record.data.infraBilling, billing?.snapshot],
  );

  const canPushSecret =
    !record.deletedAt &&
    Boolean(billing?.configured && billing.config) &&
    (record.data.type === "token" || record.data.type === "login") &&
    Boolean(
      record.data.secret.trim() ||
      record.data.fields.some((f) => Boolean(f.value.trim())),
    );

  if (!resolved && !canPushSecret) return null;

  const billingBaseUrl = (() => {
    const raw = billing?.snapshot?.baseUrl ?? billing?.config?.baseUrl;
    if (!raw) return null;
    try {
      const parsed = new URL(raw);
      return parsed.protocol === "http:" || parsed.protocol === "https:"
        ? stripTrailingSlashes(parsed.href)
        : null;
    } catch {
      return null;
    }
  })();

  return (
    <div className="detail-field detail-billing-section">
      <label>Биллинг · infra-billing</label>
      <div className="detail-billing-card">
        {resolved ? (
          <>
            <div className="detail-billing-header">
              <div className="detail-billing-title">
                <InkGlyph state={resolved.state} />
                <strong>
                  {resolved.service
                    ? `${resolved.service.name} · ${resolved.service.providerName}`
                    : resolved.provider
                      ? `${resolved.provider.name}${resolved.account?.label ? ` (${resolved.account.label})` : ""}`
                      : resolved.link.label || "Объект infra-billing"}
                </strong>
              </div>
              <span className="detail-billing-status">
                {resolved.statusLabel}
              </span>
            </div>
            {(resolved.service || resolved.account) && (
              <div className="detail-billing-grid">
                {resolved.service && (
                  <div>
                    <span>Стоимость</span>
                    <strong>
                      {resolved.service.cost} {resolved.service.currency}{" "}
                      {billingPeriodLabels[resolved.service.period] ??
                        resolved.service.period}
                    </strong>
                  </div>
                )}
                {resolved.service?.nextBillingAt && (
                  <div>
                    <span>Следующее списание</span>
                    <strong>
                      {formatShortDate(resolved.service.nextBillingAt)}
                    </strong>
                  </div>
                )}
                {resolved.account?.balance && (
                  <div>
                    <span>Баланс аккаунта</span>
                    <strong>
                      {resolved.account.balance}{" "}
                      {resolved.account.balanceCurrency ?? ""}
                    </strong>
                  </div>
                )}
                {resolved.account?.runwayDaysLeft !== null &&
                  resolved.account?.runwayDaysLeft !== undefined && (
                    <div>
                      <span>Запас средств</span>
                      <strong>{resolved.account.runwayDaysLeft} дн.</strong>
                    </div>
                  )}
              </div>
            )}
          </>
        ) : (
          <p className="muted">
            Запись не привязана к объекту infra-billing. Вы можете передать этот
            ключ напрямую в коннектор провайдера.
          </p>
        )}

        <div className="detail-billing-actions">
          {canPushSecret && (
            <Button
              variant="outline"
              size="sm"
              disabled={disabled}
              onClick={() => setPushOpen(true)}
            >
              <ArrowUpRight size={15} />
              {resolved?.account || record.data.infraBilling?.accountUuid
                ? "Обновить ключ в infra-billing"
                : "Передать ключ в infra-billing"}
            </Button>
          )}
          {billingBaseUrl && (
            <a
              href={billingBaseUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="detail-billing-link"
            >
              Открыть infra-billing
              <ExternalLink size={13} />
            </a>
          )}
        </div>
      </div>

      {canPushSecret && billing && (
        <PushToInfraBillingDialog
          open={pushOpen}
          onClose={() => setPushOpen(false)}
          record={record}
          store={store}
          billing={billing}
        />
      )}
    </div>
  );
}

function PushToInfraBillingDialog({
  open,
  onClose,
  record,
  store,
  billing,
}: {
  open: boolean;
  onClose: () => void;
  record: DecryptedRecord;
  store: VaultStore;
  billing: InfraBillingController;
}) {
  const existingAccounts = useMemo(() => {
    if (!billing.snapshot) return [];
    const list: {
      accountUuid: string;
      providerUuid: string;
      providerKind: InfraBillingProviderKind;
      label: string;
    }[] = [];
    for (const p of billing.snapshot.providers) {
      if (p.kind === "manual") continue;
      const parsedKind = infraBillingProviderKindSchema.safeParse(p.kind);
      if (!parsedKind.success) continue;
      for (const a of p.accounts) {
        list.push({
          accountUuid: a.uuid,
          providerUuid: p.uuid,
          providerKind: parsedKind.data,
          label: a.label ? `${p.name} (${a.label})` : p.name,
        });
      }
    }
    return list;
  }, [billing.snapshot]);

  const linkedAccountUuid = record.data.infraBilling?.accountUuid;
  const initialAccount =
    (linkedAccountUuid
      ? existingAccounts.find((a) => a.accountUuid === linkedAccountUuid)
      : undefined) ?? existingAccounts[0];

  const [mode, setMode] = useState<"update-account" | "create-provider">(
    initialAccount ? "update-account" : "create-provider",
  );
  const [selectedAccountUuid, setSelectedAccountUuid] = useState(
    initialAccount?.accountUuid ?? "",
  );
  const [providerKind, setProviderKind] = useState<InfraBillingProviderKind>(
    record.data.infraBilling?.providerKind &&
      record.data.infraBilling.providerKind !== "manual"
      ? record.data.infraBilling.providerKind
      : "cloudflare",
  );
  const [providerName, setProviderName] = useState(record.data.title);
  const [accountLabel, setAccountLabel] = useState("");
  const [triggerSync, setTriggerSync] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sending = useRef(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (sending.current || !billing.config) return;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      let target:
        | {
            mode: "update-account";
            accountUuid: string;
            providerUuid?: string;
            providerKind: InfraBillingProviderKind;
            triggerSync: boolean;
          }
        | {
            mode: "create-provider";
            name: string;
            providerKind: InfraBillingProviderKind;
            loginUrl?: string;
            accountLabel?: string;
            triggerSync: boolean;
          };

      if (mode === "update-account") {
        const chosen = existingAccounts.find(
          (a) => a.accountUuid === selectedAccountUuid,
        );
        if (!chosen) {
          throw new Error("Выберите аккаунт провайдера для обновления ключа.");
        }
        target = {
          mode: "update-account",
          accountUuid: chosen.accountUuid,
          providerUuid: chosen.providerUuid,
          providerKind: chosen.providerKind,
          triggerSync,
        };
      } else {
        const trimmedName = providerName.trim();
        if (!trimmedName) {
          throw new Error("Укажите название нового провайдера.");
        }
        const validLoginUrl = (() => {
          try {
            const u = new URL(record.data.url);
            return u.protocol === "http:" || u.protocol === "https:"
              ? u.href
              : undefined;
          } catch {
            return undefined;
          }
        })();
        target = {
          mode: "create-provider",
          name: trimmedName,
          providerKind,
          ...(validLoginUrl ? { loginUrl: validLoginUrl } : {}),
          ...(accountLabel.trim() ? { accountLabel: accountLabel.trim() } : {}),
          triggerSync,
        };
      }

      const pushed = await api<{
        providerUuid: string;
        accountUuid: string;
        providerKind: InfraBillingProviderKind;
        label: string;
        synced: boolean;
        syncError: string | null;
      }>(
        "/integrations/infra-billing/push",
        "POST",
        {
          recordId: record.id,
          record: {
            url: record.data.url,
            username: record.data.username,
            secret: record.data.secret,
            totp: record.data.totp,
            fields: record.data.fields,
          },
          target,
        },
        billing.getIntegrationHeaders(),
      );

      const nextLink: InfraBillingLink = {
        ...(record.data.infraBilling ?? {}),
        ...(pushed.providerUuid ? { providerUuid: pushed.providerUuid } : {}),
        accountUuid: pushed.accountUuid,
        providerKind: pushed.providerKind,
        label:
          pushed.label || record.data.infraBilling?.label || record.data.title,
      };

      await store.save(
        { ...record.data, infraBilling: nextLink },
        record,
        Boolean(record.deletedAt),
      );
      void billing.refreshSnapshot();

      if (pushed.syncError) {
        toast.warning(
          `Ключ передан в infra-billing, но синхронизация вернула ошибку: ${pushed.syncError}`,
        );
      } else {
        toast.success(
          pushed.synced
            ? "Ключ передан в infra-billing и синхронизирован."
            : "Ключ передан в infra-billing.",
        );
      }
      onClose();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Не удалось передать ключ в infra-billing.",
      );
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !sending.current) onClose();
      }}
      title="Передать ключ в infra-billing"
      description="Ключ отправляется напрямую в коннектор провайдера infra-billing, а запись связывается с аккаунтом."
    >
      <Form onSubmit={submit} className="form-stack">
        {existingAccounts.length > 0 && (
          <LabeledSelect
            label="Действие"
            value={mode}
            disabled={busy}
            options={[
              {
                value: "update-account",
                label: "Обновить ключ существующего аккаунта",
              },
              {
                value: "create-provider",
                label: "Создать нового провайдера в infra-billing",
              },
            ]}
            onChange={(v) => setMode(v as "update-account" | "create-provider")}
          />
        )}

        {mode === "update-account" && existingAccounts.length > 0 ? (
          <LabeledSelect
            label="Аккаунт провайдера в infra-billing"
            value={selectedAccountUuid}
            disabled={busy}
            options={existingAccounts.map((a) => ({
              value: a.accountUuid,
              label: `${a.label} · ${providerKindLabels[a.providerKind]}`,
            }))}
            onChange={setSelectedAccountUuid}
          />
        ) : (
          <>
            <LabeledSelect
              label="Коннектор провайдера"
              value={providerKind}
              disabled={busy}
              options={CONNECTOR_KINDS.map((k) => ({
                value: k,
                label: providerKindLabels[k],
              }))}
              onChange={(v) => setProviderKind(v as InfraBillingProviderKind)}
            />
            <Field
              label="Название провайдера"
              value={providerName}
              disabled={busy}
              maxLength={120}
              required
              onChange={(e) => setProviderName(e.target.value)}
            />
            <Field
              label="Метка аккаунта (необязательно)"
              value={accountLabel}
              disabled={busy}
              maxLength={64}
              placeholder="Например, Основной"
              onChange={(e) => setAccountLabel(e.target.value)}
            />
          </>
        )}

        <label className="check-label">
          <Checkbox
            checked={triggerSync}
            disabled={busy}
            onCheckedChange={(val) => setTriggerSync(val === true)}
          />
          Синхронизировать баланс и сервисы сразу после передачи ключа
        </label>

        <ErrorMessage error={error} />

        <div className="dialog-actions">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={onClose}
          >
            Отмена
          </Button>
          <Submit busy={busy}>Передать ключ</Submit>
        </div>
      </Form>
    </Dialog>
  );
}
