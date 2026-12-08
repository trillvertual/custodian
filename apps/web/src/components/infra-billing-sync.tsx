import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { ApiError } from "../lib/api";
import {
  buildInfraBillingImportCandidates,
  type InfraBillingSnapshot,
} from "../lib/infra-billing";
import { recordTypeLabels } from "../lib/record-meta";
import type { VaultStore } from "../lib/store";
import { ErrorMessage } from "./forms";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Dialog } from "./ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui/table";

export function InfraBillingSyncDialog({
  store,
  snapshot,
  open,
  onClose,
  onExitComplete,
}: {
  store: VaultStore;
  snapshot: InfraBillingSnapshot;
  open: boolean;
  onClose: () => void;
  onExitComplete?: () => void;
}) {
  const [chosen, setChosen] = useState<Set<string> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [page, setPage] = useState(0);
  const [prepared, setPrepared] = useState<ReturnType<
    VaultStore["prepareBatch"]
  > | null>(null);

  const mounted = useRef(true);
  const sending = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const candidates = useMemo(
    () => buildInfraBillingImportCandidates(snapshot, store.records),
    [snapshot, store.records],
  );

  const selected = useMemo(
    () =>
      candidates.filter((item) =>
        chosen ? chosen.has(item.key) : !item.alreadyLinked,
      ),
    [candidates, chosen],
  );

  const linkedCount = candidates.filter((item) => item.alreadyLinked).length;
  const frozen = busy || !!prepared;

  function toggleItem(key: string, checked: boolean) {
    const next = new Set(selected.map((item) => item.key));
    if (checked) next.add(key);
    else next.delete(key);
    setChosen(next);
  }

  async function submit() {
    if (sending.current || (!prepared && !selected.length)) return;
    sending.current = true;
    setBusy(true);
    setError("");
    const currentKeys = store.keys.current;
    try {
      const operation =
        prepared ??
        store.prepareBatch(selected.map((item) => ({ data: item.record })));
      setPrepared(operation);
      const result = await store.executeBatch(operation);
      if (
        mounted.current &&
        currentKeys !== null &&
        store.keys.current === currentKeys &&
        result
      ) {
        toast.success(
          `Создано записей из infra-billing: ${result.records.length}.`,
        );
        onClose();
      }
    } catch (e) {
      if (mounted.current && store.keys.current === currentKeys) {
        setError(
          e instanceof Error
            ? e.message
            : "Не удалось сохранить импортированные записи.",
        );
        if (e instanceof ApiError && e.status === 409) {
          setPrepared(null);
        }
      }
    } finally {
      sending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !sending.current) onClose();
      }}
      onExitComplete={onExitComplete}
      title="Импорт из infra-billing"
      description="Создаёт заготовки записей для сервисов и аккаунтов провайдеров с привязкой к биллингу. Секреты шифруются локально."
      wide
    >
      <div className="import-flow">
        <div className="import-scroll">
          {candidates.length === 0 ? (
            <div className="empty-state">
              <h2>В infra-billing пока нет объектов</h2>
              <p>Добавьте провайдера или сервис в панели infra-billing.</p>
            </div>
          ) : (
            <>
              <p className="muted">
                Выбрано {selected.length} из {candidates.length}. Уже привязано:{" "}
                {linkedCount}.
              </p>
              <div className="import-choice-actions">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={frozen}
                  onClick={() => setChosen(null)}
                >
                  Только непривязанные
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={frozen}
                  onClick={() =>
                    setChosen(new Set(candidates.map((item) => item.key)))
                  }
                >
                  Выбрать все
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={frozen}
                  onClick={() => setChosen(new Set())}
                >
                  Снять выбор
                </Button>
              </div>
              <Table scrollLabel="Объекты infra-billing для импорта">
                <TableHeader>
                  <TableRow>
                    <TableHead>Выбор</TableHead>
                    <TableHead>Объект</TableHead>
                    <TableHead>Статус</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {candidates.slice(page * 25, (page + 1) * 25).map((item) => (
                    <TableRow key={item.key}>
                      <TableCell>
                        <Checkbox
                          aria-label={`Импортировать ${item.record.title}`}
                          disabled={frozen}
                          checked={selected.some((s) => s.key === item.key)}
                          onCheckedChange={(val) =>
                            toggleItem(item.key, val === true)
                          }
                        />
                      </TableCell>
                      <TableCell>
                        <strong>{item.record.title}</strong>
                        <div className="muted">
                          {recordTypeLabels[item.record.type]} ·{" "}
                          {item.record.folder}
                        </div>
                        <div className="muted">{item.subtitle}</div>
                      </TableCell>
                      <TableCell>
                        <span>
                          {item.alreadyLinked ? "Уже привязано" : "Новый"}
                        </span>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {candidates.length > 25 && (
                <div className="import-choice-actions">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={page === 0}
                    onClick={() => setPage(page - 1)}
                  >
                    Назад
                  </Button>
                  <span>
                    Страница {page + 1} из {Math.ceil(candidates.length / 25)}
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={(page + 1) * 25 >= candidates.length}
                    onClick={() => setPage(page + 1)}
                  >
                    Далее
                  </Button>
                </div>
              )}
            </>
          )}
          <ErrorMessage error={error} />
        </div>
        <div className="dialog-actions">
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Закрыть
          </Button>
          <Button
            disabled={busy || (!prepared && !selected.length)}
            onClick={() => void submit()}
          >
            {busy
              ? "Сохранение…"
              : prepared
                ? "Повторить отправку"
                : `Создать записи (${selected.length})`}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
