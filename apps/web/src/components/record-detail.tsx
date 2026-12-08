import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Copy,
  ExternalLink,
  History,
  LockKeyhole,
  Pencil,
  RotateCcw,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import {
  decryptJson,
  recordContext,
  recordSchema,
  totp,
  type DecryptedRecord,
  type StoredRecord,
} from "../../../../packages/core/src/index.ts";
import { api, copyToClipboard } from "../lib/api";
import {
  formatDateTime,
  recordTypeLabels,
  secretFieldLabel,
} from "../lib/record-meta";
import type { VaultStore } from "../lib/store";
import type { InfraBillingController } from "../lib/infra-billing";
import { useDialogExit } from "../lib/use-dialog-exit";
import { RecordBillingSection } from "./infra-billing-detail";
import {
  PlainFieldRow,
  RecordHistoryDialog,
  RecordTrashDialog,
  SecretFieldRow,
  TotpFieldRow,
} from "./record-detail-parts";
import { Button } from "./ui/button";
import {
  Dialog as DialogRoot,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "./ui/dialog-primitives";

export function RecordDetail({
  record,
  store,
  billing,
  onClose,
  onEdit,
  onSimilar,
  open,
  onExitComplete,
}: {
  record: DecryptedRecord;
  store: VaultStore;
  billing?: InfraBillingController;
  onClose: () => void;
  onEdit: () => void;
  onSimilar?: () => void;
  open: boolean;
  onExitComplete: () => void;
}) {
  const exit = useDialogExit(open, onExitComplete);
  const [show, setShow] = useState<Record<string, boolean>>({});
  const [remove, setRemove] = useState(false);
  const [history, setHistory] = useState<DecryptedRecord[] | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [tick, setTick] = useState(Date.now());
  const [codes, setCodes] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState("");
  const [pending, setPending] = useState<string[]>([]);
  const mounted = useRef(true);
  const actions = useRef(new Set<string>());
  const saving = useRef(false);
  const fields = JSON.stringify(record.data.fields);
  const totpConfig = JSON.stringify(record.data.totp);
  const view = useMemo(
    () => ({ open, recordId: record.id, keys: store.keys.current }),
    [open, record.id, record.data.secret, totpConfig, fields],
  );
  const currentView = useRef(view);
  currentView.current = view;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  function isCurrent(snapshot: typeof view) {
    return (
      mounted.current &&
      snapshot.open &&
      currentView.current === snapshot &&
      snapshot.keys !== null &&
      store.keys.current === snapshot.keys
    );
  }

  function isActiveRecord(snapshot: typeof view) {
    return (
      mounted.current &&
      currentView.current.open &&
      currentView.current.recordId === snapshot.recordId &&
      snapshot.keys !== null &&
      store.keys.current === snapshot.keys
    );
  }

  function beginAction(name: string) {
    if (actions.current.has(name)) return false;
    actions.current.add(name);
    setPending([...actions.current]);
    return true;
  }

  function endAction(name: string) {
    actions.current.delete(name);
    if (mounted.current) setPending([...actions.current]);
  }

  useLayoutEffect(() => {
    // A version update must not remount the modal. Hide values only when closed
    // or when their contents changed, so a new secret still requires an audit event.
    setShow({});
    setCodes(false);
    setHistory(null);
    setHistoryOpen(false);
    setCopied("");
    if (!open) setRemove(false);
  }, [view]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(""), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (!codes) return;
    const timer = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [codes]);

  async function event(action: "revealed" | "copied") {
    await api(`/records/${record.id}/event`, "POST", { action });
  }

  async function copy(value: string, name: string, secret = false) {
    const action = `copy-${name}`;
    if (!beginAction(action)) return;
    const snapshot = currentView.current;
    try {
      if (secret) await event("copied");
      if (!isCurrent(snapshot)) return;
      await copyToClipboard(value);
      if (!isCurrent(snapshot)) return;
      setCopied(name);
      toast.success("Скопировано");
    } catch (e) {
      if (isCurrent(snapshot))
        toast.error((e as Error).message || "Не удалось скопировать.");
    } finally {
      endAction(action);
    }
  }

  async function reveal(name: string) {
    const action = `reveal-${name}`;
    if (!beginAction(action)) return;
    const snapshot = currentView.current;
    const wasShown = show[name];
    try {
      if (!wasShown) await event("revealed");
      if (isCurrent(snapshot)) setShow((s) => ({ ...s, [name]: !wasShown }));
    } catch (e) {
      if (isCurrent(snapshot)) toast.error((e as Error).message);
    } finally {
      endAction(action);
    }
  }

  async function revealCodes() {
    if (!beginAction("reveal-totp")) return;
    const snapshot = currentView.current;
    try {
      await event("revealed");
      if (!isCurrent(snapshot)) return;
      setTick(Date.now());
      setCodes(true);
    } catch (e) {
      if (isCurrent(snapshot)) toast.error((e as Error).message);
    } finally {
      endAction("reveal-totp");
    }
  }

  async function saveRecord(
    data: DecryptedRecord["data"],
    deleted: boolean,
    onSuccess?: () => void,
  ) {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    const snapshot = currentView.current;
    try {
      await store.save(data, record, deleted);
      if (isActiveRecord(snapshot)) onSuccess?.();
    } catch (e) {
      if (isActiveRecord(snapshot)) toast.error((e as Error).message);
    } finally {
      saving.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  async function loadHistory() {
    if (!beginAction("history")) return;
    const snapshot = currentView.current;
    setLoadingHistory(true);
    try {
      const result = await api<StoredRecord[]>(`/records/${record.id}/history`);
      if (!isCurrent(snapshot)) return;
      setHistory(
        result.map((r) => ({
          ...r,
          data: recordSchema.parse(
            decryptJson(
              r.box,
              snapshot.keys!.vaultKey,
              recordContext(
                store.session!.user.vaultId,
                r.id,
                r.version,
                r.epoch,
              ),
            ),
          ),
        })),
      );
      setHistoryOpen(true);
    } catch (e) {
      if (isCurrent(snapshot)) toast.error((e as Error).message);
    } finally {
      endAction("history");
      if (mounted.current) setLoadingHistory(false);
    }
  }

  const validUrl = (() => {
    try {
      const url = new URL(record.data.url);
      return ["http:", "https:"].includes(url.protocol) ? url.href : null;
    } catch {
      return null;
    }
  })();

  let code: ReturnType<typeof totp> | null = null;
  let codeError = "";
  if (record.data.totp && codes) {
    try {
      code = totp(record.data.totp, tick);
    } catch {
      codeError =
        "Не удалось сгенерировать код 2FA. Проверьте секрет TOTP в редакторе записи.";
    }
  }

  return (
    <DialogRoot
      open={open}
      onOpenChange={(next) => {
        if (!next && !saving.current) onClose();
      }}
    >
      <DialogContent
        className="detail-pane"
        showCloseButton={false}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          exit.ref.current?.focus();
        }}
        {...exit}
      >
        <DialogDescription className="sr-only">
          Сведения о записи
        </DialogDescription>
        <div className="detail-top">
          <div className="detail-heading">
            <DialogTitle>{record.data.title}</DialogTitle>
            <span className="detail-kind">
              {recordTypeLabels[record.data.type]}
            </span>
          </div>
          <div className="detail-tools">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={
                record.data.favorite ? "Убрать из избранного" : "В избранное"
              }
              aria-pressed={record.data.favorite}
              disabled={busy}
              aria-busy={busy}
              onClick={() =>
                saveRecord(
                  { ...record.data, favorite: !record.data.favorite },
                  !!record.deletedAt,
                )
              }
            >
              <Star
                size={16}
                className={record.data.favorite ? "favorite-icon" : ""}
              />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Заблокировать"
              onClick={store.lock}
            >
              <LockKeyhole size={16} />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Закрыть сведения"
              disabled={busy}
              onClick={onClose}
            >
              <X size={18} />
            </Button>
          </div>
        </div>
        <div className="detail-body">
          {record.deletedAt ? (
            <div className="notice">
              В корзине с {formatDateTime(record.deletedAt)}
            </div>
          ) : null}
          {record.data.url && (
            <PlainFieldRow
              label="Сайт / адрес"
              copyAriaLabel="Копировать адрес"
              copied={copied === "url"}
              disabled={pending.includes("copy-url")}
              onCopy={() => void copy(record.data.url, "url")}
            >
              {validUrl ? (
                <a href={validUrl} target="_blank" rel="noreferrer">
                  {record.data.url.replace(/^https?:\/\//, "")}
                  <ExternalLink size={13} />
                </a>
              ) : (
                <span>{record.data.url}</span>
              )}
            </PlainFieldRow>
          )}
          {record.data.username && (
            <PlainFieldRow
              label="Логин / пользователь"
              copyAriaLabel="Копировать логин"
              copied={copied === "username"}
              disabled={pending.includes("copy-username")}
              onCopy={() => void copy(record.data.username, "username")}
            >
              <span>{record.data.username}</span>
            </PlainFieldRow>
          )}
          {record.data.secret && (
            <SecretFieldRow
              label={secretFieldLabel(record.data.type, true)}
              value={record.data.secret}
              shown={!!show.secret}
              multiline={record.data.type === "ssh"}
              copied={copied === "secret"}
              revealing={pending.includes("reveal-secret")}
              copying={pending.includes("copy-secret")}
              onReveal={() => void reveal("secret")}
              onCopy={() => void copy(record.data.secret, "secret", true)}
            />
          )}
          {record.data.totp && (
            <TotpFieldRow
              revealed={codes}
              code={code}
              codeError={codeError}
              copied={copied === "totp"}
              revealing={pending.includes("reveal-totp")}
              copying={pending.includes("copy-totp")}
              onReveal={() => void revealCodes()}
              onEdit={onEdit}
              onCopy={(value) => void copy(value, "totp", true)}
            />
          )}
          {record.data.fields.map((f, i) =>
            f.secret ? (
              <div key={i}>
                <SecretFieldRow
                  label={f.name}
                  value={f.value}
                  shown={!!show[`field-${i}`]}
                  multiline={f.value.includes("\n")}
                  copied={copied === `field-${i}`}
                  revealing={pending.includes(`reveal-field-${i}`)}
                  copying={pending.includes(`copy-field-${i}`)}
                  onReveal={() => void reveal(`field-${i}`)}
                  onCopy={() => void copy(f.value, `field-${i}`, true)}
                />
              </div>
            ) : (
              <PlainFieldRow
                key={i}
                label={f.name}
                copyAriaLabel={`Копировать ${f.name}`}
                copied={copied === `field-${i}`}
                disabled={pending.includes(`copy-field-${i}`)}
                onCopy={() => void copy(f.value, `field-${i}`)}
              >
                <span>{f.value}</span>
              </PlainFieldRow>
            ),
          )}
          {record.data.note && (
            <div className="detail-field">
              <label>Заметка</label>
              <p className="note-text">{record.data.note}</p>
            </div>
          )}
          <RecordBillingSection
            record={record}
            store={store}
            billing={billing}
            disabled={busy}
          />
          <div className="detail-organize">
            {record.data.tags.length > 0 && (
              <div className="detail-field">
                <label>Теги</label>
                <div className="tag-list">
                  {record.data.tags.map((t) => (
                    <span className="tag" key={t}>
                      {t}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {record.data.folder && (
              <div className="detail-field">
                <label>Папка</label>
                <span>{record.data.folder}</span>
              </div>
            )}
          </div>
          <div className="detail-meta">
            <div>
              <span>Последнее изменение</span>
              <strong>{formatDateTime(record.updatedAt)}</strong>
            </div>
            <div>
              <span>Версия</span>
              <strong>{record.version}</strong>
            </div>
          </div>
          <Button
            variant="ghost"
            className="history-button"
            disabled={loadingHistory}
            onClick={loadHistory}
          >
            <History size={16} />
            История изменений
          </Button>
        </div>
        <div className="detail-actions">
          {record.deletedAt ? (
            <Button
              className="full-width"
              variant="outline"
              disabled={busy}
              onClick={() =>
                saveRecord(record.data, false, () =>
                  toast.success("Запись восстановлена."),
                )
              }
            >
              <RotateCcw size={16} />
              Восстановить
            </Button>
          ) : (
            <>
              <Button
                variant="ghost"
                className="detail-delete"
                aria-label="Переместить в корзину"
                disabled={busy}
                onClick={() => setRemove(true)}
              >
                <Trash2 size={17} />
                <span>В корзину</span>
              </Button>
              {onSimilar && (
                <Button variant="outline" disabled={busy} onClick={onSimilar}>
                  <Copy size={15} />
                  Создать похожую
                </Button>
              )}
              <Button variant="outline" disabled={busy} onClick={onEdit}>
                <Pencil size={15} />
                Редактировать
              </Button>
            </>
          )}
        </div>
        <RecordTrashDialog
          open={remove}
          title={record.data.title}
          busy={busy}
          onOpenChange={(next) => {
            if (!saving.current) setRemove(next);
          }}
          onConfirm={() =>
            void saveRecord(record.data, true, () => {
              setRemove(false);
              onClose();
              toast.success("Запись в корзине.");
            })
          }
        />
        <RecordHistoryDialog
          open={historyOpen}
          history={history}
          busy={busy}
          onOpenChange={(next) => {
            if (!next && !saving.current) setHistoryOpen(false);
          }}
          onExitComplete={() => setHistory(null)}
          onRestore={(r) =>
            void saveRecord(r.data, false, () => {
              setHistoryOpen(false);
              toast.success("Версия восстановлена.");
            })
          }
        />
      </DialogContent>
    </DialogRoot>
  );
}
