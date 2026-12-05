import { useState, type FormEvent } from "react";
import {
  ShieldCheck,
  Fingerprint,
  ArrowRight,
  LogOut,
  Copy,
} from "lucide-react";
import { toast } from "sonner";
import {
  createIdentity,
  erase,
  fingerprint,
  deriveLoginSecret,
} from "../../../../../packages/core/src/index.ts";
import type { VaultStore } from "../../lib/store";
import { api, copyToClipboard } from "../../lib/api";
import { authenticatePasskey } from "../../lib/passkey";
import { RwpPromo } from "../rwp-promo";
import { Brand } from "../brand";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Form } from "../ui/form";
import { Field, PasswordField, Submit, ErrorMessage } from "../forms";

export function UnlockScreen({ store }: { store: VaultStore }) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reset, setReset] = useState(false);
  const [savedFingerprint, setSavedFingerprint] = useState("");
  const [remember, setRemember] = useState(false);
  const user = store.session!.user;

  async function unlock(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await store.unlock(password, remember);
      setPassword("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function passkey() {
    setBusy(true);
    setError("");
    try {
      const result = await authenticatePasskey();
      await store.passkeyUnlock(result.id, result.prf);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function recover(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const created = createIdentity(password, user.id);
      try {
        await api("/identity/reset", "POST", {
          identity: created.identity,
          loginSecret: deriveLoginSecret(
            password,
            user.username,
            store.config!.rpId,
          ),
        });
        setSavedFingerprint(fingerprint(created.identity.publicKey));
        await store.refreshSession();
        setPassword("");
        setReset(false);
      } finally {
        erase(created.privateKey);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-page">
      <div className="auth-container">
        <Brand />
        <div className="auth-card">
          <h1>
            {reset
              ? "Восстановить доступ"
              : user.status === "pending"
                ? "Нужно подтверждение владельца"
                : "Хранилище заблокировано"}
          </h1>
          <p>
            {reset
              ? "Создайте новый пароль. Владелец должен проверить ваш отпечаток и заново выдать ключ."
              : user.status === "pending"
                ? "Передайте владельцу отпечаток своего ключа."
                : `${user.vaultName} · ${user.displayName}`}
          </p>
          {reset ? (
            <Form
              id="custodian-recovery"
              onSubmit={recover}
              className="form-stack"
              autoComplete="on"
            >
              <Field
                label="Логин"
                id="custodian-recovery-username"
                name="username"
                value={user.username}
                readOnly
                autoComplete="username"
                passwordManager="allow"
              />
              <PasswordField
                label="Новый пароль"
                id="custodian-recovery-password"
                name="new-password"
                passwordManager="allow"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                minLength={14}
                maxLength={256}
                autoComplete="new-password"
                required
              />
              <Submit busy={busy}>Запросить новый ключ</Submit>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setReset(false)}
              >
                Отмена
              </Button>
            </Form>
          ) : user.status === "pending" ? (
            <>
              <div className="fingerprint-box">
                <span>Отпечаток вашего ключа</span>
                <code>{savedFingerprint || fingerprint(user.publicKey)}</code>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-3"
                  onClick={async () => {
                    try {
                      await copyToClipboard(
                        savedFingerprint || fingerprint(user.publicKey),
                      );
                      toast.success("Отпечаток скопирован.");
                    } catch (e) {
                      setError((e as Error).message);
                    }
                  }}
                >
                  <Copy size={14} />
                  Скопировать отпечаток
                </Button>
              </div>
              <Button
                variant="outline"
                className="full-width"
                disabled={busy}
                aria-busy={busy}
                onClick={async () => {
                  setBusy(true);
                  setError("");
                  try {
                    await store.refreshSession();
                  } catch (e) {
                    setError((e as Error).message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Проверить доступ
              </Button>
            </>
          ) : (
            <>
              {store.unlockHint && <p role="status">{store.unlockHint}</p>}
              {store.session!.passwordEnabled && (
                <Form
                  id="custodian-unlock"
                  onSubmit={unlock}
                  className="form-stack"
                  autoComplete="on"
                >
                  <Field
                    label="Логин"
                    id="custodian-unlock-username"
                    name="username"
                    value={user.username}
                    readOnly
                    autoComplete="username"
                    passwordManager="allow"
                  />
                  <PasswordField
                    label="Пароль"
                    id="custodian-unlock-password"
                    name="password"
                    passwordManager="allow"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="current-password"
                    autoFocus
                    required
                  />
                  {store.session!.method === "passkey" &&
                    store.session!.credentialId && (
                      <div className="field">
                        <label className="check-label">
                          <Checkbox
                            checked={remember}
                            disabled={busy}
                            onCheckedChange={(value) =>
                              setRemember(value === true)
                            }
                          />
                          Доверять этому браузеру
                        </label>
                        <small>
                          После настройки для открытия записей хватит Passkey.
                          Ключ останется в этом профиле браузера. На общем
                          компьютере не включайте эту опцию.
                        </small>
                      </div>
                    )}
                  <Submit busy={busy}>
                    Разблокировать
                    <ArrowRight size={16} />
                  </Submit>
                </Form>
              )}
              {store.session!.credentials.length > 0 && (
                <Button
                  variant="outline"
                  className="full-width unlock-passkey"
                  disabled={busy}
                  onClick={passkey}
                >
                  <Fingerprint size={17} />
                  Разблокировать с Passkey
                </Button>
              )}
              {user.role === "owner" ? (
                <p className="text-button password-fallback">
                  Не помните пароль? Восстановите доступ с rescue-ключом через
                  CLI.
                </p>
              ) : (
                <button
                  type="button"
                  className="text-button password-fallback"
                  onClick={() => setReset(true)}
                >
                  Не помню пароль
                </button>
              )}
            </>
          )}
          <ErrorMessage error={error} />
          <Button
            variant="ghost"
            className="full-width logout-button"
            disabled={busy}
            onClick={() => store.logout().catch((e) => setError(e.message))}
          >
            <LogOut size={16} />
            Выйти из аккаунта
          </Button>
        </div>
        <p className="auth-foot">
          <ShieldCheck size={14} />
          Ключи хранятся только в памяти открытой страницы
        </p>
        <div className="mt-5">
          <RwpPromo side="top" />
        </div>
      </div>
    </main>
  );
}
