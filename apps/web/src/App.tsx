import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  lazy,
  Suspense,
} from "react";
import { IconArrowsSort, IconPlus, IconRefresh } from "@tabler/icons-react";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Toaster } from "./components/ui/sonner";
import { AppLayout } from "./layout/AppLayout";
import { PageHeader } from "./components/page-header";
import { useVault, type VaultStore } from "./lib/store";
import { AuthScreen } from "./components/auth";
import { Brand } from "./components/brand";
import { RecoveryGate } from "./components/recovery-gate";
import { VaultSidebar } from "./components/vault-sidebar";
import { RecordsTable } from "./components/records-table";
import { RecordEditor } from "./components/record-editor";
import { RecordDetail } from "./components/record-detail";
import { Members } from "./components/members";
import { ApiMcpPage } from "./components/api-mcp";
import { Settings as SettingsPage, Activity } from "./components/settings";
import { Button } from "./components/ui/button";
import { buildBillingAttentionMap, useInfraBilling } from "./lib/infra-billing";
import { similarRecord } from "./lib/record-presets";
import { useRecentRecords } from "./lib/recent-records";
import {
  matchesRecordQuery,
  vaultFilterLabels,
  type VaultFilter,
} from "./lib/record-meta";
import { SearchPalette } from "./components/search-palette";
import type {
  DraftBody,
  VaultRecord,
} from "../../../packages/core/src/index.ts";

const RecordImport = lazy(() =>
  import("./components/record-import").then((module) => ({
    default: module.RecordImport,
  })),
);
const RecordBulk = lazy(() =>
  import("./components/record-bulk").then((module) => ({
    default: module.RecordBulk,
  })),
);
const Drafts = lazy(() =>
  import("./components/drafts").then((module) => ({ default: module.Drafts })),
);

export default function App() {
  const store = useVault();
  const [theme, setTheme] = useState(() => {
    try {
      return localStorage.getItem("vault-theme") === "light" ? "light" : "dark";
    } catch {
      return "dark";
    }
  });
  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    try {
      localStorage.setItem("vault-theme", theme);
    } catch {
      // The selected theme still works when browser storage is unavailable.
    }
  }, [theme]);
  return (
    <>
      <Toaster
        theme={theme === "dark" ? "dark" : "light"}
        position="bottom-right"
      />
      {store.loading ? (
        <div className="loading-screen" role="status">
          <Brand />
          <RefreshCw className="spin" />
          <span>Подключаем хранилище…</span>
        </div>
      ) : store.recovery ? (
        <RecoveryGate store={store} />
      ) : store.unlocked && store.session ? (
        <VaultShell store={store} theme={theme} setTheme={setTheme} />
      ) : store.error && !store.config ? (
        <main className="auth-page">
          <div className="auth-container">
            <Brand />
            <div className="auth-card">
              <h1>Не удалось подключиться</h1>
              <p role="alert">{store.error}</p>
              <Button onClick={() => location.reload()}>Повторить</Button>
            </div>
          </div>
        </main>
      ) : (
        <AuthScreen store={store} />
      )}
    </>
  );
}

function VaultShell({
  store,
  theme,
  setTheme,
}: {
  store: VaultStore;
  theme: string;
  setTheme: (value: string) => void;
}) {
  const [filter, setFilter] = useState<VaultFilter>("all");
  const [folder, setFolder] = useState("");
  const [page, setPage] = useState("vault");
  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<{
    key: string;
    recordId?: string;
    initialData?: VaultRecord;
    draftData?: DraftBody;
    draftId?: string;
  } | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [sort, setSort] = useState<"updated" | "title">("updated");
  const [refreshing, setRefreshing] = useState(false);
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [importMounted, setImportMounted] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [draftMounted, setDraftMounted] = useState(false);
  const [draftOpen, setDraftOpen] = useState(false);
  const [bulkIds, setBulkIds] = useState<string[] | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);

  useEffect(() => {
    setSelection(new Set());
  }, [filter, folder, page, search]);

  const searchRef = useRef<HTMLInputElement>(null);
  const user = store.session!.user;
  const recent = useRecentRecords(user.vaultId, user.id);
  const billing = useInfraBilling(store);
  const billingAttention = useMemo(
    () => buildBillingAttentionMap(store.records, billing.snapshot),
    [store.records, billing.snapshot],
  );

  function openRecord(id: string) {
    if (!store.keys.current) return;
    recent.remember(id);
    setSelected(id);
    setDetailOpen(true);
  }

  function createRecord(initialData?: VaultRecord) {
    setDetailOpen(false);
    setEditing({ key: crypto.randomUUID(), initialData });
    setEditorOpen(true);
  }

  useLayoutEffect(() => {
    const listener = (e: KeyboardEvent) => {
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key.toLowerCase() === "k" || e.code === "KeyK")
      ) {
        e.preventDefault();
        if (editing || importMounted || draftMounted || bulkIds) return;
        setDetailOpen(false);
        setSearchOpen((open) => !open);
      }
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !(e.target instanceof Element && e.target.closest('[role="dialog"]'))
      ) {
        if (!editing) setDetailOpen(false);
      }
    };
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, [editing, importMounted, draftMounted, bulkIds]);

  const live = store.records.filter((r) => !r.deletedAt);
  const folders = Array.from(
    new Set(live.map((r) => r.data.folder).filter(Boolean)),
  ).sort();
  const counts: Record<VaultFilter, number> = {
    all: live.length,
    favorite: live.filter((r) => r.data.favorite).length,
    login: live.filter((r) => r.data.type === "login").length,
    token: live.filter((r) => r.data.type === "token").length,
    ssh: live.filter((r) => r.data.type === "ssh").length,
    note: live.filter((r) => r.data.type === "note").length,
    trash: store.records.filter((r) => r.deletedAt).length,
  };
  const rows = store.records
    .filter(
      (r) =>
        (filter === "trash" ? !!r.deletedAt : !r.deletedAt) &&
        (filter === "all" ||
          filter === "trash" ||
          (filter === "favorite" && r.data.favorite) ||
          r.data.type === filter) &&
        (!folder || r.data.folder === folder),
    )
    .filter((r) => matchesRecordQuery(r, search))
    .sort((a, b) =>
      sort === "title"
        ? a.data.title.localeCompare(b.data.title, "ru")
        : b.updatedAt.localeCompare(a.updatedAt),
    );
  const record = store.records.find((r) => r.id === selected);
  const editRecord = editing?.recordId
    ? store.records.find((r) => r.id === editing?.recordId)
    : undefined;
  const noMethods =
    !store.session!.credentials.length &&
    !store.session!.identities.length &&
    !store.session!.passwordEnabled;

  function selectFilter(value: VaultFilter) {
    setPage("vault");
    setFilter(value);
    setFolder("");
    setDetailOpen(false);
    setSearch("");
  }

  const pageTitle =
    page === "vault"
      ? folder || vaultFilterLabels[filter]
      : page === "api"
        ? "API и MCP"
        : page === "members"
          ? "Команда"
          : page === "activity"
            ? "Журнал действий"
            : "Настройки";

  return (
    <AppLayout
      pageKey={page}
      vaultName={user.vaultName}
      displayName={user.displayName}
      role={user.role}
      theme={theme}
      onTheme={() => setTheme(theme === "dark" ? "light" : "dark")}
      onLock={store.lock}
      onLogout={() => store.logout().catch((e) => toast.error(e.message))}
      logoutDisabled={noMethods}
      onOpenSearch={() => {
        setDetailOpen(false);
        setSearchOpen(true);
      }}
      navigation={(close) => (
        <VaultSidebar
          page={page}
          filter={filter}
          folder={folder}
          folders={folders}
          counts={counts}
          onSelectFilter={selectFilter}
          onSelectFolder={(value) => {
            setPage("vault");
            setFilter("all");
            setFolder(value);
            setDetailOpen(false);
            setSearch("");
          }}
          onSelectPage={(value) => {
            setPage(value);
            setDetailOpen(false);
          }}
          onCloseDrawer={close}
        />
      )}
    >
      {noMethods && (
        <div className="setup-notice">
          <span>
            Подключите способ входа, чтобы вернуться в аккаунт после выхода.
          </span>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setPage("settings")}
          >
            Настроить вход
          </Button>
        </div>
      )}
      <div className="page-view" key={page}>
        {page === "api" ? (
          <ApiMcpPage store={store} billing={billing} />
        ) : page === "members" ? (
          <Members store={store} />
        ) : page === "activity" ? (
          <Activity />
        ) : page === "settings" ? (
          <SettingsPage store={store} />
        ) : (
          <>
            <div className="page-body">
              {store.unreadableCount > 0 && (
                <p role="alert" className="error-message">
                  Не удалось прочитать записи ({store.unreadableCount}).
                  Доступные записи можно открыть. Для восстановления проверьте
                  резервную копию.
                </p>
              )}
              <PageHeader
                title={pageTitle}
                actions={
                  <>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="desktop-action"
                      aria-label="Обновить записи"
                      disabled={refreshing}
                      onClick={async () => {
                        setRefreshing(true);
                        try {
                          await store.loadRecords();
                        } catch (e) {
                          toast.error((e as Error).message);
                        } finally {
                          setRefreshing(false);
                        }
                      }}
                    >
                      <IconRefresh
                        stroke={1.5}
                        className={refreshing ? "spin" : ""}
                      />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="desktop-action"
                      aria-label={
                        sort === "updated"
                          ? "Сортировать по названию"
                          : "Сортировать по изменению"
                      }
                      title={
                        sort === "updated"
                          ? "Сортировать по названию"
                          : "Сортировать по изменению"
                      }
                      onClick={() =>
                        setSort(sort === "updated" ? "title" : "updated")
                      }
                    >
                      <IconArrowsSort stroke={1.5} />
                    </Button>
                    {filter !== "trash" && (
                      <Button
                        size="sm"
                        aria-label="Добавить запись"
                        onClick={() => createRecord()}
                      >
                        <IconPlus stroke={1.5} />
                        <span className="add-label">Добавить</span>
                      </Button>
                    )}
                  </>
                }
              />
              <RecordsTable
                pageTitle={pageTitle}
                filter={filter}
                rows={rows}
                totalCount={filter === "trash" ? counts.trash : live.length}
                search={search}
                onSearchChange={setSearch}
                searchRef={searchRef}
                sort={sort}
                onSortTitle={() => setSort("title")}
                selection={selection}
                onSelectionChange={setSelection}
                toolsDisabled={
                  !!editing || importMounted || draftMounted || !!bulkIds
                }
                onOpenImport={() => {
                  setDetailOpen(false);
                  setImportMounted(true);
                  setImportOpen(true);
                }}
                onOpenDrafts={() => {
                  setDetailOpen(false);
                  setDraftMounted(true);
                  setDraftOpen(true);
                }}
                onOpenBulk={(ids) => {
                  setDetailOpen(false);
                  setBulkIds(ids);
                  setBulkOpen(true);
                }}
                onOpenRecord={openRecord}
                billingAttention={billingAttention}
              />
            </div>
            {record && (
              <RecordDetail
                key={record.id}
                open={detailOpen}
                onExitComplete={() =>
                  setSelected((current) =>
                    current === record.id ? null : current,
                  )
                }
                record={record}
                store={store}
                billing={billing}
                onClose={() => setDetailOpen(false)}
                onSimilar={() => createRecord(similarRecord(record.data))}
                onEdit={() => {
                  setEditing({ key: crypto.randomUUID(), recordId: record.id });
                  setEditorOpen(true);
                }}
              />
            )}
          </>
        )}
      </div>
      <SearchPalette
        open={searchOpen}
        onOpenChange={setSearchOpen}
        records={live}
        store={store}
        recentIds={recent.ids}
        onRemember={recent.remember}
        onSelect={(id) => {
          setPage("vault");
          setFilter("all");
          setFolder("");
          setSearch("");
          openRecord(id);
        }}
      />
      <Suspense
        fallback={
          <p role="status" className="muted">
            Загрузка инструмента…
          </p>
        }
      >
        {importMounted && (
          <RecordImport
            store={store}
            open={importOpen}
            onClose={() => setImportOpen(false)}
            onExitComplete={() => setImportMounted(false)}
          />
        )}
        {bulkIds && (
          <RecordBulk
            key={bulkIds.join(":")}
            store={store}
            ids={bulkIds}
            open={bulkOpen}
            onClose={() => setBulkOpen(false)}
            onDone={() => {
              setBulkOpen(false);
              setSelection(new Set());
            }}
            onExitComplete={() => setBulkIds(null)}
          />
        )}
        {draftMounted && (
          <Drafts
            store={store}
            open={draftOpen}
            onClose={() => setDraftOpen(false)}
            onExitComplete={() => setDraftMounted(false)}
            onOpenRecord={(id) => {
              setDraftOpen(false);
              setPage("vault");
              setFilter("all");
              setFolder("");
              setSearch("");
              openRecord(id);
            }}
            onRestore={(body, id) => {
              setDraftOpen(false);
              setEditing({
                key: crypto.randomUUID(),
                recordId: body.recordId ?? undefined,
                draftData: body,
                draftId: id,
              });
              setEditorOpen(true);
            }}
          />
        )}
      </Suspense>
      {editing && (
        <RecordEditor
          key={editing.key}
          store={store}
          record={editRecord}
          initialData={editing.initialData}
          draftData={editing.draftData}
          draftId={editing.draftId}
          billingSnapshot={billing.snapshot}
          open={editorOpen}
          onClose={() => setEditorOpen(false)}
          onExitComplete={() =>
            setEditing((current) => (current === editing ? null : current))
          }
          onSaved={(id) => {
            setEditorOpen(false);
            openRecord(id);
            toast.success("Запись сохранена.");
          }}
        />
      )}
    </AppLayout>
  );
}
