import { Copy, Download } from "lucide-react";
import {
  fingerprint,
  type Member,
} from "../../../../packages/core/src/index.ts";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Dialog } from "./ui/dialog";
import { SelectableValue } from "./ui/selectable-value";

export function InviteDialog({
  open,
  invite,
  copying,
  onOpenChange,
  onExitComplete,
  onCopy,
}: {
  open: boolean;
  invite: string;
  copying: boolean;
  onOpenChange: (open: boolean) => void;
  onExitComplete: () => void;
  onCopy: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      onExitComplete={onExitComplete}
      title="Приглашение в команду"
      description="Ссылка действует 24 часа и используется один раз."
    >
      <div className="invite-link">
        <SelectableValue label="Ссылка приглашения" value={invite} />
        <Button
          variant="outline"
          size="icon"
          aria-label="Копировать приглашение"
          disabled={copying}
          aria-busy={copying}
          onClick={onCopy}
        >
          <Copy size={16} />
        </Button>
      </div>
      <p className="muted">
        Передайте её админу лично. После регистрации проверьте отпечаток его
        ключа.
      </p>
    </Dialog>
  );
}

export function GrantAccessDialog({
  open,
  member,
  verified,
  busy,
  onVerifiedChange,
  onOpenChange,
  onExitComplete,
  onApprove,
}: {
  open: boolean;
  member: Member | null;
  verified: boolean;
  busy: boolean;
  onVerifiedChange: (checked: boolean) => void;
  onOpenChange: (open: boolean) => void;
  onExitComplete: () => void;
  onApprove: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      onExitComplete={onExitComplete}
      title="Выдать ключ хранилища"
      description={`Сверьте этот отпечаток с ${member?.displayName} через доверенный канал.`}
    >
      {member && (
        <>
          <div className="fingerprint-box">
            <code>{fingerprint(member.publicKey)}</code>
          </div>
          <label className="check-label">
            <Checkbox
              checked={verified}
              disabled={busy}
              onCheckedChange={(checked) => onVerifiedChange(checked === true)}
            />
            Я проверил личность и отпечаток ключа
          </label>
          <div className="dialog-actions">
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              Отмена
            </Button>
            <Button disabled={!verified || busy} onClick={onApprove}>
              Выдать доступ
            </Button>
          </div>
        </>
      )}
    </Dialog>
  );
}

export function RevokeMemberDialog({
  open,
  member,
  downloaded,
  saved,
  busy,
  onOpenChange,
  onExitComplete,
  onDownload,
  onSavedChange,
  onSuspend,
  onDisable,
}: {
  open: boolean;
  member: Member | null;
  downloaded: boolean;
  saved: boolean;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onExitComplete: () => void;
  onDownload: () => void;
  onSavedChange: (checked: boolean) => void;
  onSuspend: () => void;
  onDisable: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      onExitComplete={onExitComplete}
      title={
        member?.status === "suspended"
          ? "Сменить ключ хранилища?"
          : `Отключить ${member?.displayName ?? "участника"}?`
      }
      description="Приложение сменит ключ и перешифрует хранилище, корзину и историю."
    >
      <p>
        Скопированные ранее пароли останутся у участника. Измените их в
        соответствующих сервисах.
      </p>
      <p>
        Перед сменой ключа сохраните новый rescue-ключ. Старый ключ нужен для
        старых резервных копий.
      </p>
      <Button variant="outline" disabled={busy} onClick={onDownload}>
        <Download size={16} />
        Скачать новый rescue-ключ
      </Button>
      <label className="check-label">
        <Checkbox
          checked={saved}
          disabled={!downloaded || busy}
          onCheckedChange={(checked) => onSavedChange(checked === true)}
        />
        Новый ключ сохранён отдельно от сервера
      </label>
      <div className="dialog-actions">
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => onOpenChange(false)}
        >
          Отмена
        </Button>
        {member?.status !== "suspended" && (
          <Button variant="outline" disabled={busy} onClick={onSuspend}>
            Отключить сейчас, сменить ключ позже
          </Button>
        )}
        <Button
          variant="destructive"
          disabled={!downloaded || !saved || busy}
          onClick={onDisable}
        >
          {member?.status === "suspended"
            ? "Сменить ключ"
            : "Отключить и сменить ключ"}
        </Button>
      </div>
    </Dialog>
  );
}
