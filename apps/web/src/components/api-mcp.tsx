import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Copy,
  Download,
  Plug,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import {
  createApiTokenMaterial,
  type ApiTokenScope,
  type ApiTokenSummary,
} from "../../../../packages/core/src/index.ts";
import { api, copyToClipboard } from "../lib/api";
import type { InfraBillingController } from "../lib/infra-billing";
import { formatDateTime, formatShortDate } from "../lib/record-meta";
import type { VaultStore } from "../lib/store";
import { CardHeadRow } from "./card-head-row";
import { ErrorMessage, Field, PasswordField, Submit } from "./forms";
import { InfraBillingSyncDialog } from "./infra-billing-sync";
import { InkGlyph, type InkState } from "./ink-glyph";
import { PageHeader } from "./page-header";
import { TableLoading } from "./table-loading";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import { Dialog } from "./ui/dialog";
import { Form } from "./ui/form";
import { LabeledSelect } from "./ui/labeled-select";
import { SelectableValue } from "./ui/selectable-value";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui/table";

function buildMcpClientJson(endpoint: string, tokenPlaceholder: string) {
  return JSON.stringify(
    {
      mcpServers: {
        custodian: {
          type: "http",
          url: endpoint,
          headers: {
            Authorization: `Bearer ${tokenPlaceholder}`,
          },
        },
      },
    },
    null,
    2,
  );
}

export function ApiMcpPage({
  store,
  billing,
}: {
  store: VaultStore;
  billing: InfraBillingController;
}) {
  const [tokens, setTokens] = useState<ApiTokenSummary[]>([]);
  const [loadingTokens, setLoadingTokens] = useState(true);
  const [tokensError, setTokensError] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [tokenName, setTokenName] = useState("");
  const [tokenScope, setTokenScope] = useState<ApiTokenScope>("read");
  const [creatingToken, setCreatingToken] = useState(false);
  const [createError, setCreateError] = useState("");
  const [revealedToken, setRevealedToken] = useState<{
    rawToken: string;
    name: string;
    scope: ApiTokenScope;
  } | null>(null);
  const [revealOpen, setRevealOpen] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<ApiTokenSummary | null>(
    null,
  );
  const [revokeOpen, setRevokeOpen] = useState(false);
  const [revoking, setRevoking] = useState(false);

  const [configOpen, setConfigOpen] = useState(false);
  const [billingUrl, setBillingUrl] = useState("");
  const [billingToken, setBillingToken] = useState("");
  const [savingBilling, setSavingBilling] = useState(false);
  const [billingFormError, setBillingFormError] = useState("");
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncMounted, setSyncMounted] = useState(false);

  const mounted = useRef(true);
  const latestLoad = useRef(0);
  const mcpEndpoint = `${location.origin}/api/mcp`;

  const snippetTemplate = useMemo(
    () => buildMcpClientJson(mcpEndpoint, "<ВСТАВЬТЕ_ТОКЕН_CUSTODIAN>"),
    [mcpEndpoint],
  );

  function loadTokens() {
    const reqId = ++latestLoad.current;
    setLoadingTokens(true);
    setTokensError("");
    return api<ApiTokenSummary[]>("/tokens")
      .then((list) => {
        if (mounted.current && reqId === latestLoad.current) {
          setTokens(list);
        }
      })
      .catch((e) => {
        if (mounted.current && reqId === latestLoad.current) {
          setTokensError(
            e instanceof Error ? e.message : "Не удалось загрузить токены.",
          );
        }
      })
      .finally(() => {
        if (mounted.current && reqId === latestLoad.current) {
          setLoadingTokens(false);
        }
      });
  }

  useEffect(() => {
    mounted.current = true;
    void loadTokens();
    return () => {
      mounted.current = false;
      latestLoad.current += 1;
    };
  }, []);

  async function copyText(value: string, successMessage: string) {
    try {
      await copyToClipboard(value);
      if (mounted.current) toast.success(successMessage);
    } catch (e) {
      if (mounted.current) {
        toast.error(e instanceof Error ? e.message : "Не удалось скопировать.");
      }
    }
  }

  async function handleCreateToken(e: FormEvent) {
    e.preventDefault();
    if (creatingToken) return;
    const currentKeys = store.keys.current;
    const session = store.session;
    if (!currentKeys || !session) {
      setCreateError("Хранилище заблокировано.");
      return;
    }
    const trimmed = tokenName.trim();
    if (!trimmed) {
      setCreateError("Укажите название API-токена.");
      return;
    }

    setCreatingToken(true);
    setCreateError("");
    try {
      const material = createApiTokenMaterial({
        vaultKey: currentKeys.vaultKey,
        vaultId: session.user.vaultId,
        epoch: session.user.epoch,
        name: trimmed,
        scope: tokenScope,
      });
      const created = await api<ApiTokenSummary>(
        "/tokens",
        "POST",
        material.registration,
      );
      if (!mounted.current) return;
      setTokens((prev) => [created, ...prev]);
      setCreateOpen(false);
      setTokenName("");
      setTokenScope("read");
      setRevealedToken({
        rawToken: material.rawToken,
        name: created.name,
        scope: created.scope,
      });
      setRevealOpen(true);
    } catch (err) {
      if (mounted.current) {
        setCreateError(
          err instanceof Error ? err.message : "Не удалось выпустить токен.",
        );
      }
    } finally {
      if (mounted.current) setCreatingToken(false);
    }
  }

  async function handleRevokeToken() {
    if (!revokeTarget || revoking) return;
    setRevoking(true);
    try {
      await api(`/tokens/${revokeTarget.id}`, "DELETE");
      if (!mounted.current) return;
      setTokens((prev) => prev.filter((t) => t.id !== revokeTarget.id));
      setRevokeOpen(false);
      toast.success("API-токен отозван.");
    } catch (err) {
      if (mounted.current) {
        toast.error(
          err instanceof Error ? err.message : "Не удалось отозвать токен.",
        );
      }
    } finally {
      if (mounted.current) setRevoking(false);
    }
  }

  function openBillingConfigDialog() {
    setBillingUrl(billing.config?.baseUrl ?? "");
    setBillingToken(billing.config?.apiToken ?? "");
    setBillingFormError("");
    setConfigOpen(true);
  }

  async function handleSaveBilling(e: FormEvent) {
    e.preventDefault();
    if (savingBilling) return;
    setSavingBilling(true);
    setBillingFormError("");
    try {
      await billing.saveConfig(billingUrl, billingToken);
      if (!mounted.current) return;
      setConfigOpen(false);
      toast.success("Интеграция с infra-billing сохранена.");
    } catch (err) {
      if (mounted.current) {
        setBillingFormError(
          err instanceof Error
            ? err.message
            : "Не удалось подключить infra-billing.",
        );
      }
    } finally {
      if (mounted.current) setSavingBilling(false);
    }
  }

  async function handleDisconnectBilling() {
    if (disconnecting) return;
    setDisconnecting(true);
    try {
      await billing.disconnect();
      if (!mounted.current) return;
      setDisconnectOpen(false);
      toast.success("Интеграция с infra-billing отключена.");
    } catch (err) {
      if (mounted.current) {
        toast.error(
          err instanceof Error
            ? err.message
            : "Не удалось отключить infra-billing.",
        );
      }
    } finally {
      if (mounted.current) setDisconnecting(false);
    }
  }

  const billingGlyph: { state: InkState; text: string } =
    billing.loading || billing.refreshing
      ? { state: "progress", text: "Синхронизация…" }
      : !billing.configured
        ? { state: "off", text: "Не подключено" }
        : billing.error
          ? { state: "failed", text: "Ошибка связи" }
          : (billing.snapshot?.summary.attentionCount ?? 0) > 0
            ? {
                state: "warn",
                text: `Подключено · требуют внимания: ${billing.snapshot!.summary.attentionCount}`,
              }
            : { state: "ok", text: "Подключено" };

  return (
    <div className="page-body api-mcp-page">
      <PageHeader
        title="API и MCP"
        actions={
          <Button
            size="sm"
            onClick={() => {
              setCreateError("");
              setCreateOpen(true);
            }}
          >
            <Plus size={16} />
            Выпустить токен
          </Button>
        }
      />

      <div className="notice inline-notice">
        <ShieldCheck size={17} />
        <span>
          Удалённый MCP-сервер позволяет ИИ-агентам безопасно искать записи,
          подставлять переменные окружения без показа секретов модели и
          управлять ключами провайдеров в infra-billing.
        </span>
      </div>

      <div className="settings-columns api-mcp-columns">
        <section className="settings-section">
          <h2>Подключение MCP-клиента</h2>
          <p>
            Используйте Streamable HTTP транспорт в Claude Code, Cursor, Codex
            или T3 Code. Ключ хранилища запечатан секретом токена и в открытом
            виде в базе не хранится.
          </p>
          <div className="invite-link">
            <SelectableValue label="Адрес MCP-сервера" value={mcpEndpoint} />
            <Button
              variant="outline"
              size="icon"
              aria-label="Копировать адрес MCP-сервера"
              onClick={() =>
                void copyText(mcpEndpoint, "Адрес MCP-сервера скопирован.")
              }
            >
              <Copy size={16} />
            </Button>
          </div>
          <div className="code-block api-snippet-block">
            <pre className="api-snippet-pre">
              <code>{snippetTemplate}</code>
            </pre>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              void copyText(snippetTemplate, "Шаблон JSON-конфига скопирован.")
            }
          >
            <Copy size={15} />
            Копировать шаблон JSON
          </Button>
        </section>

        <section className="settings-section infra-billing-section">
          <div className="billing-section-head">
            <h2>Интеграция с infra-billing</h2>
            <span className="billing-status-pill">
              <InkGlyph state={billingGlyph.state} />
              <span>{billingGlyph.text}</span>
            </span>
          </div>
          <p>
            Связывает записи с провайдерами и сервисами infra-billing,
            показывает балансы и статусы оплат и передаёт API-ключи напрямую в
            коннекторы.
          </p>

          {billing.configured ? (
            <>
              {billing.snapshot && (
                <div className="billing-metrics">
                  <div>
                    <span>Провайдеров</span>
                    <strong>{billing.snapshot.summary.providersCount}</strong>
                  </div>
                  <div>
                    <span>Сервисов</span>
                    <strong>{billing.snapshot.summary.servicesCount}</strong>
                  </div>
                  <div>
                    <span>В месяц</span>
                    <strong>
                      {billing.snapshot.summary.monthlyTotal}{" "}
                      {billing.snapshot.summary.baseCurrency}
                    </strong>
                  </div>
                  <div>
                    <span>Внимания</span>
                    <strong>{billing.snapshot.summary.attentionCount}</strong>
                  </div>
                </div>
              )}

              {billing.config && (
                <p className="muted billing-endpoint-note">
                  Панель: <span className="mono">{billing.config.baseUrl}</span>
                  {billing.updatedByName
                    ? ` · настроил ${billing.updatedByName}`
                    : ""}
                </p>
              )}

              <ErrorMessage error={billing.error} />

              <div className="billing-card-actions">
                {billing.snapshot && (
                  <Button
                    size="sm"
                    onClick={() => {
                      setSyncMounted(true);
                      setSyncOpen(true);
                    }}
                  >
                    <Download size={15} />
                    Импорт из infra-billing
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={billing.refreshing}
                  onClick={() => void billing.refreshSnapshot()}
                >
                  <RefreshCw
                    size={15}
                    className={billing.refreshing ? "spin" : ""}
                  />
                  Обновить сводку
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={openBillingConfigDialog}
                >
                  Изменить подключение
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setDisconnectOpen(true)}
                >
                  Отключить
                </Button>
              </div>
            </>
          ) : (
            <>
              <ErrorMessage error={billing.error} />
              <Button variant="outline" onClick={openBillingConfigDialog}>
                <Plug size={16} />
                Подключить infra-billing
              </Button>
            </>
          )}
        </section>
      </div>

      <ErrorMessage error={tokensError} />
      {tokensError && (
        <Button
          variant="outline"
          size="sm"
          disabled={loadingTokens}
          onClick={() => void loadTokens()}
        >
          Повторить загрузку токенов
        </Button>
      )}

      <Card
        className="table-frame tokens-card gap-0 py-0"
        aria-busy={loadingTokens}
      >
        <CardHeadRow
          title="API-токены"
          count={loadingTokens ? undefined : tokens.length}
        />
        <Table scrollLabel="API-токены">
          <TableHeader>
            <TableRow>
              <TableHead>Название</TableHead>
              <TableHead>Доступ</TableHead>
              <TableHead>Создан</TableHead>
              <TableHead>Использован</TableHead>
              <TableHead>
                <span className="sr-only">Действия</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loadingTokens && <TableLoading columns={5} />}
            {!loadingTokens &&
              tokens.map((t) => (
                <TableRow key={t.id}>
                  <TableCell>
                    <strong>{t.name}</strong>
                    <div className="muted mono">
                      {t.prefix}… · {t.createdByName}
                    </div>
                  </TableCell>
                  <TableCell>
                    <span
                      className={`status ${t.scope === "full" ? "status-pending" : "status-active"}`}
                    >
                      {t.scope === "full"
                        ? "Полный доступ (full)"
                        : "Только чтение (read)"}
                    </span>
                  </TableCell>
                  <TableCell className="muted">
                    {formatShortDate(t.createdAt)}
                  </TableCell>
                  <TableCell className="muted">
                    {t.lastUsedAt
                      ? formatDateTime(t.lastUsedAt)
                      : "Не использовался"}
                  </TableCell>
                  <TableCell>
                    <div className="row-actions">
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Отозвать токен ${t.name}`}
                        onClick={() => {
                          setRevokeTarget(t);
                          setRevokeOpen(true);
                        }}
                      >
                        <Trash2 size={16} />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
          </TableBody>
        </Table>
        {!loadingTokens && !tokens.length && !tokensError && (
          <div className="empty-state">
            <h2>Выпущенных токенов нет</h2>
            <p>
              Создайте токен с уровнем read или full для подключения
              MCP-клиента.
            </p>
          </div>
        )}
      </Card>

      <p className="footnote">
        При отключении участника и смене ключа хранилища все ранее выпущенные
        API-токены автоматически аннулируются, а настройки infra-billing
        перешифровываются новым ключом.
      </p>

      <Dialog
        open={createOpen}
        onOpenChange={(next) => {
          if (!next && !creatingToken) setCreateOpen(false);
        }}
        title="Выпустить API-токен"
        description="Секрет токена генерируется в браузере и запечатывает текущий ключ хранилища."
      >
        <Form onSubmit={handleCreateToken} className="form-stack">
          <Field
            label="Название токена"
            autoFocus
            value={tokenName}
            disabled={creatingToken}
            maxLength={80}
            placeholder="Например, Claude Code"
            required
            onChange={(e) => setTokenName(e.target.value)}
          />
          <LabeledSelect
            label="Уровень доступа"
            value={tokenScope}
            disabled={creatingToken}
            options={[
              {
                value: "read",
                label:
                  "Только чтение (read) — поиск, чтение, TOTP и env-тикеты",
              },
              {
                value: "full",
                label: "Полный доступ (full) — чтение, запись и ротация ключей",
              },
            ]}
            onChange={(v) => setTokenScope(v as ApiTokenScope)}
          />
          <ErrorMessage error={createError} />
          <div className="dialog-actions">
            <Button
              type="button"
              variant="outline"
              disabled={creatingToken}
              onClick={() => setCreateOpen(false)}
            >
              Отмена
            </Button>
            <Submit busy={creatingToken}>Выпустить</Submit>
          </div>
        </Form>
      </Dialog>

      <Dialog
        open={revealOpen}
        onOpenChange={(next) => {
          if (!next) setRevealOpen(false);
        }}
        onExitComplete={() => setRevealedToken(null)}
        title="API-токен выпущен"
        description="Сохраните токен сейчас. После закрытия окна его полный секрет больше не отображается."
      >
        {revealedToken && (
          <>
            <div className="invite-link">
              <SelectableValue
                label="Новый API-токен"
                value={revealedToken.rawToken}
              />
              <Button
                variant="outline"
                size="icon"
                aria-label="Копировать API-токен"
                onClick={() =>
                  void copyText(revealedToken.rawToken, "API-токен скопирован.")
                }
              >
                <Copy size={16} />
              </Button>
            </div>
            <p className="muted">
              Токен «{revealedToken.name}» (доступ:{" "}
              {revealedToken.scope === "full" ? "full" : "read"}).
            </p>
            <div className="dialog-actions">
              <Button
                variant="outline"
                onClick={() =>
                  void copyText(
                    buildMcpClientJson(mcpEndpoint, revealedToken.rawToken),
                    "Готовый JSON-конфиг MCP скопирован.",
                  )
                }
              >
                <Copy size={15} />
                Копировать готовый JSON для MCP
              </Button>
              <Button onClick={() => setRevealOpen(false)}>Готово</Button>
            </div>
          </>
        )}
      </Dialog>

      <Dialog
        open={revokeOpen}
        onOpenChange={(next) => {
          if (!next && !revoking) setRevokeOpen(false);
        }}
        onExitComplete={() => setRevokeTarget(null)}
        title="Отозвать API-токен?"
        description="Подключённый к этому токену MCP-клиент сразу потеряет доступ к хранилищу."
      >
        {revokeTarget && (
          <>
            <p>
              Токен <strong>{revokeTarget.name}</strong> ({revokeTarget.prefix}
              …) будет удалён без возможности восстановления.
            </p>
            <div className="dialog-actions">
              <Button
                variant="outline"
                disabled={revoking}
                onClick={() => setRevokeOpen(false)}
              >
                Отмена
              </Button>
              <Button
                variant="destructive"
                disabled={revoking}
                onClick={() => void handleRevokeToken()}
              >
                Отозвать токен
              </Button>
            </div>
          </>
        )}
      </Dialog>

      <Dialog
        open={configOpen}
        onOpenChange={(next) => {
          if (!next && !savingBilling) setConfigOpen(false);
        }}
        title="Подключение infra-billing"
        description="Адрес и API-токен проверяются и сохраняются в хранилище в зашифрованном виде."
      >
        <Form onSubmit={handleSaveBilling} className="form-stack">
          <Field
            label="Адрес панели infra-billing"
            autoFocus
            value={billingUrl}
            disabled={savingBilling}
            maxLength={500}
            placeholder="https://billing.example.com"
            hint="Базовый URL панели без /api. Для локальных и Docker-адресов включите ALLOW_PRIVATE_INTEGRATION_URLS=true в .env."
            required
            onChange={(e) => setBillingUrl(e.target.value)}
          />
          <PasswordField
            label="API-токен infra-billing"
            value={billingToken}
            disabled={savingBilling}
            maxLength={2048}
            required
            hint="Для просмотра сводки достаточно токена read; для передачи ключей провайдеров укажите токен с уровнем full."
            onChange={(e) => setBillingToken(e.target.value)}
          />
          <ErrorMessage error={billingFormError} />
          <div className="dialog-actions">
            <Button
              type="button"
              variant="outline"
              disabled={savingBilling}
              onClick={() => setConfigOpen(false)}
            >
              Отмена
            </Button>
            <Submit busy={savingBilling}>Проверить и сохранить</Submit>
          </div>
        </Form>
      </Dialog>

      <Dialog
        open={disconnectOpen}
        onOpenChange={(next) => {
          if (!next && !disconnecting) setDisconnectOpen(false);
        }}
        title="Отключить infra-billing?"
        description="Зашифрованный токен подключения будет удалён из хранилища. Созданные ранее записи останутся."
      >
        <div className="dialog-actions">
          <Button
            variant="outline"
            disabled={disconnecting}
            onClick={() => setDisconnectOpen(false)}
          >
            Отмена
          </Button>
          <Button
            variant="destructive"
            disabled={disconnecting}
            onClick={() => void handleDisconnectBilling()}
          >
            Отключить
          </Button>
        </div>
      </Dialog>

      {syncMounted && billing.snapshot && (
        <InfraBillingSyncDialog
          store={store}
          snapshot={billing.snapshot}
          open={syncOpen}
          onClose={() => setSyncOpen(false)}
          onExitComplete={() => setSyncMounted(false)}
        />
      )}
    </div>
  );
}
