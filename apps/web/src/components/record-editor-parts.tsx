import { Plus, Trash2 } from "lucide-react";
import type { VaultRecord } from "../../../../packages/core/src/index.ts";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Dialog } from "./ui/dialog";
import { Input } from "./ui/input";

export function CustomFieldsSection({
  fields,
  onChange,
}: {
  fields: VaultRecord["fields"];
  onChange: (next: VaultRecord["fields"]) => void;
}) {
  return (
    <>
      <div className="custom-fields-heading">
        <h3>Дополнительные поля</h3>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={fields.length >= 30}
          onClick={() =>
            onChange([...fields, { name: "", value: "", secret: true }])
          }
        >
          <Plus size={14} />
          Добавить
        </Button>
      </div>
      {fields.map((field, index) => (
        <div className="custom-field" key={index}>
          <Input
            aria-label={`Название поля ${index + 1}`}
            placeholder="Название"
            value={field.name}
            maxLength={100}
            required
            onChange={(e) =>
              onChange(
                fields.map((f, i) =>
                  i === index ? { ...f, name: e.target.value } : f,
                ),
              )
            }
          />
          <Input
            aria-label={`Значение поля ${index + 1}`}
            placeholder="Значение"
            type={field.secret ? "password" : "text"}
            value={field.value}
            maxLength={20000}
            onChange={(e) =>
              onChange(
                fields.map((f, i) =>
                  i === index ? { ...f, value: e.target.value } : f,
                ),
              )
            }
          />
          <label className="check-label">
            <Checkbox
              checked={field.secret}
              onCheckedChange={(checked) =>
                onChange(
                  fields.map((f, i) =>
                    i === index ? { ...f, secret: checked === true } : f,
                  ),
                )
              }
            />
            Секрет
          </label>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Удалить поле"
            onClick={() => onChange(fields.filter((_, i) => i !== index))}
          >
            <Trash2 size={15} />
          </Button>
        </div>
      ))}
    </>
  );
}

export function TemplateConfirmDialog({
  open,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
      title="Применить другой шаблон?"
      description="Введённые поля будут заменены полями выбранного шаблона."
    >
      <div className="dialog-actions">
        <Button variant="outline" onClick={onCancel}>
          Оставить поля
        </Button>
        <Button onClick={onConfirm}>Применить шаблон</Button>
      </div>
    </Dialog>
  );
}

export function DiscardDraftDialog({
  open,
  busy,
  onOpenChange,
  onCloseWithoutDraft,
  onCloseWithDraft,
}: {
  open: boolean;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseWithoutDraft: () => void;
  onCloseWithDraft: () => void;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Закрыть без сохранения?"
      description="Можно сохранить зашифрованный черновик на этом устройстве или удалить его."
    >
      <div className="dialog-actions">
        <Button variant="outline" onClick={() => onOpenChange(false)}>
          Продолжить редактирование
        </Button>
        <Button
          variant="destructive"
          disabled={busy}
          onClick={onCloseWithoutDraft}
        >
          Не сохранять
        </Button>
        <Button disabled={busy} onClick={onCloseWithDraft}>
          Сохранить черновик и закрыть
        </Button>
      </div>
    </Dialog>
  );
}
