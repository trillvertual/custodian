import { useEffect, useRef, useState } from "react";
import { Fingerprint, KeyRound } from "lucide-react";
import { toast } from "sonner";
import { erase } from "../../../../../packages/core/src/index.ts";
import type { VaultStore } from "../../lib/store";
import { api } from "../../lib/api";
import {
  authenticatePasskey,
  registerPasskey,
  enablePrfWrap,
  cancelPasskeyCeremony,
  type PasskeyEnrollmentOperation,
} from "../../lib/passkey";
import { TrustedBrowsers } from "../trusted-browsers";
import { Button } from "../ui/button";
import { Form } from "../ui/form";
import { Field, PasswordField, Submit, ErrorMessage } from "../forms";

export function Enrollment({ store }: { store: VaultStore }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const session = store.session!;
  const decryptingKeys = session.credentials.filter((c) => c.prf);
  const mounted = useRef(true);
  const currentStore = useRef(store);
  currentStore.current = store;
  const enrollment = useRef<PasskeyEnrollmentOperation | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (enrollment.current) {
        enrollment.current = null;
        cancelPasskeyCeremony();
      }
    };
  }, []);

  function beginEnrollment() {
    if (enrollment.current) return null;
    const keys = store.keys.current;
    const { id, vaultId, epoch } = session.user;
    const operation: PasskeyEnrollmentOperation = {
      assertActive: () => {
        const current = currentStore.current;
        if (
          !mounted.current ||
          enrollment.current !== operation ||
          !keys ||
          current.keys.current !== keys ||
          !current.unlocked ||
          current.session?.user.id !== id ||
          current.session.user.vaultId !== vaultId ||
          current.session.user.epoch !== epoch ||
          current.session.user.status !== "active"
        )
          throw new Error("Настройка Passkey отменена.");
      },
      getPrivateKey: () => {
        operation.assertActive();
        return currentStore.current.keys.current!.privateKey;
      },
    };
    enrollment.current = operation;
    setBusy(true);
    setError("");
    return operation;
  }

  function finishEnrollment(operation: PasskeyEnrollmentOperation) {
    if (enrollment.current !== operation) return;
    enrollment.current = null;
    if (mounted.current) setBusy(false);
  }

  async function add() {
    const operation = beginEnrollment();
    if (!operation) return;
    try {
      const result = await registerPasskey(operation, session.user.id);
      operation.assertActive();
      await store.refreshSession();
      operation.assertActive();
      toast.success(
        result.prf
          ? "Passkey подключён для входа и открытия записей."
          : "Passkey подключён для входа. На этом устройстве для открытия записей нужен пароль.",
      );
    } catch (e) {
      if (mounted.current) setError((e as Error).message);
    } finally {
      finishEnrollment(operation);
    }
  }

  async function setupUnlock(id: string) {
    const operation = beginEnrollment();
    if (!operation) return;
    let prf: Uint8Array | null = null;
    try {
      operation.assertActive();
      const authenticated = await authenticatePasskey(
        id,
        operation.assertActive,
      );
      prf = authenticated.prf;
      operation.assertActive();
      if (!prf)
        throw new Error(
          "Этот Passkey не поддерживает открытие записей. Используйте пароль или другой Passkey.",
        );
      await enablePrfWrap(operation, session.user.id, authenticated.id, prf);
      operation.assertActive();
      await store.refreshSession();
      operation.assertActive();
      toast.success("Passkey настроен для входа и разблокировки хранилища.");
    } catch (e) {
      if (mounted.current) setError((e as Error).message);
    } finally {
      erase(prf);
      finishEnrollment(operation);
    }
  }

  async function remove(id: string) {
    setBusy(true);
    setError("");
    try {
      await api("/auth/passkey/" + id, "DELETE");
      await store.refreshSession();
      toast.success("Passkey отключён.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="enrollment">
      <h2>Способы входа</h2>
      <div className="enrollment-row">
        <span>
          <KeyRound size={17} />
          Пароль
        </span>
        <div className="auth-method-actions">
          <Button
            size="sm"
            variant="outline"
            disabled={busy || !store.unlocked}
            onClick={() => {
              setError("");
              setShowPassword(!showPassword);
            }}
          >
            {session.passwordEnabled ? "Изменить" : "Включить"}
          </Button>
          {session.passwordEnabled && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || !decryptingKeys.length}
              onClick={async () => {
                setBusy(true);
                setError("");
                try {
                  await api("/auth/password", "DELETE");
                  await store.refreshSession();
                  toast.success("Вход по паролю отключён.");
                } catch (e) {
                  setError((e as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              Отключить
            </Button>
          )}
        </div>
      </div>
      {showPassword && (
        <Form
          id="custodian-change-password"
          autoComplete="on"
          className="form-stack"
          onSubmit={async (e) => {
            e.preventDefault();
            setError("");
            if (password !== confirm) {
              setError("Пароли не совпадают.");
              return;
            }
            setBusy(true);
            try {
              await store.changePassword(password);
              setPassword("");
              setConfirm("");
              setShowPassword(false);
              toast.success("Пароль сохранён.");
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <Field
            label="Логин"
            id="custodian-change-username"
            name="username"
            value={session.user.username}
            readOnly
            autoComplete="username"
            passwordManager="allow"
          />
          <PasswordField
            label="Новый пароль"
            id="custodian-change-password-value"
            name="new-password"
            passwordManager="allow"
            hint="От 14 до 256 символов. Для входа и открытия записей."
            minLength={14}
            maxLength={256}
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          <PasswordField
            label="Повторите пароль"
            id="custodian-change-password-confirm"
            name="confirm-password"
            passwordManager="allow"
            minLength={14}
            maxLength={256}
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            required
          />
          <Submit busy={busy}>Сохранить пароль</Submit>
        </Form>
      )}
      <div className="enrollment-row">
        <span>
          <Fingerprint size={18} />
          Passkey
        </span>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || !store.unlocked}
          onClick={add}
        >
          {session.credentials.length ? "Добавить" : "Подключить"}
        </Button>
      </div>
      {session.credentials.map((credential, index) => (
        <div className="enrollment-row" key={credential.id}>
          <span>
            Passkey {index + 1}
            <small>
              {credential.prf
                ? "Вход и открытие записей"
                : "Вход; записи открываются доверенным браузером или паролем"}
            </small>
          </span>
          <div className="auth-method-actions">
            {!credential.prf && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !store.unlocked}
                onClick={() => setupUnlock(credential.id)}
              >
                Настроить разблокировку
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              disabled={
                busy ||
                (!session.passwordEnabled &&
                  credential.prf &&
                  decryptingKeys.length === 1)
              }
              onClick={() => remove(credential.id)}
            >
              Отключить
            </Button>
          </div>
        </div>
      ))}
      {!decryptingKeys.length && (
        <p>
          Для входа без повторного пароля можно запомнить этот браузер. Чтобы
          полностью отключить парольный вход, нужен Passkey с PRF.
        </p>
      )}
      <TrustedBrowsers store={store} />
      <ErrorMessage error={error} />
    </div>
  );
}
