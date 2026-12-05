import type { ReactNode } from "react";
import { Check, Copy, Eye, EyeOff, KeyRound } from "lucide-react";
import type { DecryptedRecord } from "../../../../packages/core/src/index.ts";
import { formatDateTime } from "../lib/record-meta";
import { ErrorMessage } from "./forms";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";

export function PlainFieldRow({
  label,
  copyAriaLabel,
  copied,
  disabled,
  onCopy,
  children,
}: {
  label: string;
  copyAriaLabel: string;
  copied: boolean;
  disabled: boolean;
  onCopy: () => void;
  children: ReactNode;
}) {
  return (
    <div className="detail-field">
      <label>{label}</label>
      <div className="plain-value">
        {children}
        <Button
          variant="ghost"
          size="icon"
          aria-label={copyAriaLabel}
          disabled={disabled}
          onClick={onCopy}
        >
          {copied ? <Check size={15} /> : <Copy size={15} />}
        </Button>
      </div>
    </div>
  );
}

export function SecretFieldRow({
  label,
  value,
  shown,
  multiline,
  copied,
  revealing,
  copying,
  onReveal,
  onCopy,
}: {
  label: string;
  value: string;
  shown: boolean;
  multiline: boolean;
  copied: boolean;
  revealing: boolean;
  copying: boolean;
  onReveal: () => void;
  onCopy: () => void;
}) {
  return (
    <div className="detail-field">
      <label>{label}</label>
      <div className="secret-value">
        <div className={multiline && shown ? "multiline-secret" : "mono"}>
          {shown ? value : "••••••••••••••••"}
        </div>
        <div>
          <Button
            variant="ghost"
            size="icon"
            aria-label={`${shown ? "Скрыть" : "Показать"} ${label.toLowerCase()}`}
            aria-pressed={shown}
            aria-busy={revealing}
            disabled={revealing}
            onClick={onReveal}
          >
            {shown ? <EyeOff size={16} /> : <Eye size={16} />}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label={`Копировать ${label.toLowerCase()}`}
            aria-busy={copying}
            disabled={copying}
            onClick={onCopy}
          >
            {copied ? <Check size={15} /> : <Copy size={15} />}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function TotpFieldRow({
  revealed,
  code,
  codeError,
  copied,
  revealing,
  copying,
  onReveal,
  onEdit,
  onCopy,
}: {
  revealed: boolean;
  code: { code: string; remaining: number } | null;
  codeError: string;
  copied: boolean;
  revealing: boolean;
  copying: boolean;
  onReveal: () => void;
  onEdit: () => void;
  onCopy: (value: string) => void;
}) {
  return (
    <div className="detail-field">
      <label>Одноразовый код · 2FA</label>
      {!revealed ? (
        <Button
          variant="outline"
          className="full-width"
          disabled={revealing}
          aria-busy={revealing}
          onClick={onReveal}
        >
          <KeyRound size={16} />
          Показать код
        </Button>
      ) : codeError ? (
        <>
          <ErrorMessage error={codeError} />
          <Button variant="outline" size="sm" onClick={onEdit}>
            Редактировать TOTP
          </Button>
        </>
      ) : (
        <div className="totp-value">
          <span>
            {code!.code.slice(0, 3)} {code!.code.slice(3)}
          </span>
          <div>
            <small className="totp-remaining">{code!.remaining} с</small>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Копировать код 2FA"
              disabled={copying}
              onClick={() => onCopy(code!.code)}
            >
              {copied ? <Check size={15} /> : <Copy size={15} />}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

export function RecordTrashDialog({
  open,
  title,
  busy,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  title: string;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Переместить запись в корзину?"
      description={`«${title}» можно будет восстановить.`}
    >
      <div className="dialog-actions">
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => onOpenChange(false)}
        >
          Отмена
        </Button>
        <Button variant="destructive" disabled={busy} onClick={onConfirm}>
          В корзину
        </Button>
      </div>
    </Dialog>
  );
}

export function RecordHistoryDialog({
  open,
  history,
  busy,
  onOpenChange,
  onExitComplete,
  onRestore,
}: {
  open: boolean;
  history: DecryptedRecord[] | null;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onExitComplete: () => void;
  onRestore: (record: DecryptedRecord) => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      onExitComplete={onExitComplete}
      title="История записи"
      description="Восстановление создаёт новую версию и сохраняет текущую."
    >
      <div className="history-list">
        {history?.length === 0 ? (
          <p className="muted">Предыдущих версий пока нет.</p>
        ) : (
          history?.map((r) => (
            <div className="history-item" key={r.version}>
              <div>
                <strong>{r.data.title}</strong>
                <span>
                  Версия {r.version} · {formatDateTime(r.updatedAt)}
                </span>
              </div>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => onRestore(r)}
              >
                Восстановить
              </Button>
            </div>
          ))
        )}
      </div>
    </Dialog>
  );
}
