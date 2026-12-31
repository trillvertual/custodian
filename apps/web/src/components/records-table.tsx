import { type RefObject } from "react";
import { IconArrowsSort, IconStar } from "@tabler/icons-react";
import { FilePenLine, Upload, X } from "lucide-react";
import type { DecryptedRecord } from "../../../../packages/core/src/index.ts";
import {
  formatShortDate,
  recordTypeLabels,
  type VaultFilter,
} from "../lib/record-meta";
import { CardHeadRow } from "./card-head-row";
import { InkGlyph } from "./ink-glyph";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import { Checkbox } from "./ui/checkbox";
import { Input } from "./ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui/table";

export function RecordsTable({
  pageTitle,
  filter,
  rows,
  totalCount,
  search,
  onSearchChange,
  searchRef,
  sort,
  onSortTitle,
  selection,
  onSelectionChange,
  toolsDisabled,
  onOpenImport,
  onOpenDrafts,
  onOpenBulk,
  onOpenRecord,
  billingAttention,
}: {
  pageTitle: string;
  filter: VaultFilter;
  rows: DecryptedRecord[];
  totalCount: number;
  search: string;
  onSearchChange: (value: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
  sort: "updated" | "title";
  onSortTitle: () => void;
  selection: Set<string>;
  onSelectionChange: (
    next: Set<string> | ((previous: Set<string>) => Set<string>),
  ) => void;
  toolsDisabled: boolean;
  onOpenImport: () => void;
  onOpenDrafts: () => void;
  onOpenBulk: (ids: string[]) => void;
  onOpenRecord: (id: string) => void;
  billingAttention?: Map<string, { state: "warn" | "failed"; label: string }>;
}) {
  const selectedRows = rows.filter((record) => selection.has(record.id));
  const allSelected = rows.length > 0 && selectedRows.length === rows.length;
  const someSelected = selectedRows.length > 0;

  return (
    <>
      {filter !== "trash" && (
        <div className="vault-tools">
          <div className="vault-tools-group">
            <Button
              size="sm"
              variant="outline"
              disabled={toolsDisabled}
              onClick={onOpenImport}
            >
              <Upload size={15} />
              Импорт
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={toolsDisabled}
              onClick={onOpenDrafts}
            >
              <FilePenLine size={15} />
              Черновики
            </Button>
          </div>
        </div>
      )}
      <Card className="records-card gap-0 overflow-hidden py-0">
        <CardHeadRow title={pageTitle} count={rows.length}>
          <Input
            ref={searchRef}
            className="record-search h-8 w-52 text-[13px]"
            aria-label="Поиск записей"
            placeholder="Фильтр записей…"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
          />
        </CardHeadRow>
        <Table className="records-table">
          <TableHeader>
            <TableRow>
              {filter !== "trash" && (
                <TableHead className="selection-column">
                  <Checkbox
                    aria-label="Выбрать все показанные записи"
                    disabled={!rows.length}
                    checked={
                      allSelected
                        ? true
                        : someSelected
                          ? "indeterminate"
                          : false
                    }
                    onCheckedChange={(checked) =>
                      onSelectionChange(
                        checked === true
                          ? new Set(rows.map((record) => record.id))
                          : new Set(),
                      )
                    }
                  />
                </TableHead>
              )}
              <TableHead
                className="pl-6"
                aria-sort={sort === "title" ? "ascending" : "none"}
              >
                <button
                  className="flex items-center gap-2"
                  onClick={onSortTitle}
                >
                  Название
                  <IconArrowsSort aria-hidden size={13} stroke={1.5} />
                </button>
              </TableHead>
              <TableHead className="type-column">Тип</TableHead>
              <TableHead className="login-column">Логин / адрес</TableHead>
              <TableHead className="tags-column">Теги</TableHead>
              <TableHead
                className="updated-column pr-6 text-right"
                aria-sort={sort === "updated" ? "descending" : "none"}
              >
                Изменено
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow
                key={r.id}
                className="cursor-pointer"
                onClick={() => onOpenRecord(r.id)}
              >
                {filter !== "trash" && (
                  <TableCell
                    className="selection-column-cell"
                    onClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => event.stopPropagation()}
                  >
                    <label
                      htmlFor={`select-record-${r.id}`}
                      className="selection-hit"
                    >
                      <Checkbox
                        id={`select-record-${r.id}`}
                        aria-label={`Выбрать ${r.data.title}`}
                        checked={selection.has(r.id)}
                        onCheckedChange={(checked) =>
                          onSelectionChange((previous) => {
                            const next = new Set(previous);
                            if (checked === true) next.add(r.id);
                            else next.delete(r.id);
                            return next;
                          })
                        }
                      />
                    </label>
                  </TableCell>
                )}
                <TableCell className="pl-6">
                  <div className="record-name">
                    <button
                      className="record-title"
                      aria-label={`Открыть ${r.data.title}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenRecord(r.id);
                      }}
                    >
                      {r.data.title}
                    </button>
                    {r.data.favorite && (
                      <IconStar
                        aria-label="Избранное"
                        stroke={1.5}
                        size={13}
                        className="text-ink-2"
                      />
                    )}
                    {billingAttention?.get(r.id) && (
                      <InkGlyph
                        state={billingAttention.get(r.id)!.state}
                        label={billingAttention.get(r.id)!.label}
                      />
                    )}
                  </div>
                  {r.data.folder && (
                    <span className="record-folder text-[13px] text-ink-2">
                      {r.data.folder}
                    </span>
                  )}
                </TableCell>
                <TableCell className="type-column text-[13px] text-ink-2">
                  {recordTypeLabels[r.data.type]}
                </TableCell>
                <TableCell className="login-column">
                  <span className="cell-login">
                    {r.data.username ||
                      r.data.url.replace(/^https?:\/\//, "") ||
                      "-"}
                  </span>
                </TableCell>
                <TableCell className="tags-column">
                  <div className="tag-list">
                    {r.data.tags.slice(0, 2).map((t) => (
                      <span className="tag" key={t}>
                        {t}
                      </span>
                    ))}
                    {r.data.totp && <span className="tag">2FA</span>}
                  </div>
                </TableCell>
                <TableCell className="updated-column pr-6 text-right text-[13px] text-ink-2">
                  {formatShortDate(r.updatedAt)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {rows.length === 0 && (
          <div className="empty-state">
            <h2>
              {search
                ? "Ничего не найдено"
                : filter === "trash"
                  ? "Корзина пуста"
                  : filter === "favorite"
                    ? "Нет избранных записей"
                    : "Нет записей"}
            </h2>
            <p>
              {search
                ? "Попробуйте другой запрос."
                : filter === "favorite"
                  ? "Отметьте нужные записи звёздочкой."
                  : filter === "trash"
                    ? "Удалённые записи появятся здесь."
                    : "Добавьте логин, API-токен, SSH-ключ или заметку."}
            </p>
            {search && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => onSearchChange("")}
              >
                Очистить поиск
              </Button>
            )}
          </div>
        )}
      </Card>
      <div className="records-footer text-[13px] text-ink-2">
        {rows.length} из {totalCount} записей
      </div>
      {filter !== "trash" && someSelected && (
        <section
          aria-label="Массовые действия"
          className="bulk-bar sticky bottom-4 z-10 mx-auto mt-4 flex w-fit max-w-full flex-wrap items-center gap-1.5 rounded-xl bg-popover p-2 pl-4 shadow-md"
        >
          <span
            aria-live="polite"
            className="mr-2 flex items-center gap-2 text-sm text-ink-2"
          >
            Выбрано: {selectedRows.length}
          </span>
          <Button
            size="sm"
            disabled={toolsDisabled}
            onClick={() => onOpenBulk(selectedRows.map((r) => r.id))}
          >
            Изменить выбранные
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Снять выбор записей"
            onClick={() => onSelectionChange(new Set())}
          >
            <X size={16} />
          </Button>
        </section>
      )}
    </>
  );
}
