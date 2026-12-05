import { useEffect, useState, type FormEvent } from "react";
import { ShieldCheck, ArrowRight } from "lucide-react";
import { toast } from "sonner";
import {
  createIdentity,
  randomKey,
  createRecovery,
  sealVaultKey,
  erase,
  deriveLoginSecret,
} from "../../../../../packages/core/src/index.ts";
import type { VaultStore } from "../../lib/store";
import { api, setCsrf } from "../../lib/api";
import { RwpPromo } from "../rwp-promo";
import { Brand } from "../brand";
import { Button } from "../ui/button";
import { Form } from "../ui/form";
import { Field, PasswordField, Submit, ErrorMessage } from "../forms";

export function SetupScreen({
  store,
  invite,
}: {
  store: VaultStore;
  invite: string | null;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [vaultName, setVaultName] = useState("Хранилище команды");
  const [displayName, setDisplayName] = useState("");
  const [username, setUsername] = useState("");
  const [setupToken, setSetupToken] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [inviteState, setInviteState] = useState<
    "loading" | "ready" | "invalid"
  >(invite ? "loading" : "ready");

  useEffect(() => {
    if (!invite) return;
    let active = true;
    setInviteState("loading");
    api<{ vaultName: string }>("/invites/inspect", "POST", { invite })
      .then((r) => {
        if (!active) return;
        setVaultName(r.vaultName);
        setInviteState("ready");
      })
      .catch((e) => {
        if (!active) return;
        setError(e.message);
        setInviteState("invalid");
      });
    return () => {
      active = false;
    };
  }, [invite]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (inviteState !== "ready") return;
    setError("");
    if (password !== confirm) {
      setError("Пароли не совпадают.");
      return;
    }
    setBusy(true);
    let privateKey: Uint8Array | undefined;
    let key: Uint8Array | undefined;
    try {
      const id = crypto.randomUUID();
      const vaultId = crypto.randomUUID();
      const created = createIdentity(password, id);
      privateKey = created.privateKey;
      const loginSecret = deriveLoginSecret(
        password,
        username,
        store.config!.rpId,
      );
      let result: { csrf: string };
      if (invite) {
        result = await api("/invites/accept", "POST", {
          invite,
          id,
          username,
          displayName,
          identity: created.identity,
          loginSecret,
        });
      } else {
        key = randomKey();
        const rescue = createRecovery(key, vaultId, 1);
        result = await api("/auth/bootstrap", "POST", {
          setupToken,
          id,
          vaultId,
          vaultName,
          username,
          displayName,
          identity: created.identity,
          sealedKey: sealVaultKey(key, created.identity.publicKey, vaultId, 1),
          recovery: rescue.box,
          loginSecret,
        });
        store.setRecovery({ code: rescue.code, name: vaultName, epoch: 1 });
      }
      setCsrf(result.csrf);
      store.setConfig({ ...store.config!, initialized: true });
      const session = await store.refreshSession();
      setPassword("");
      setConfirm("");
      setSetupToken("");
      if (invite) {
        history.replaceState(null, "", location.pathname);
        toast.success("Аккаунт создан. Дождитесь подтверждения владельца.");
      } else if (session && privateKey) {
        await store.unlockWithPrivate(privateKey, session);
        privateKey = undefined;
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      erase(privateKey);
      erase(key);
      setBusy(false);
    }
  }

  return (
    <main className="auth-page">
      <div className="auth-container setup-container">
        <Brand />
        <div className="auth-card">
          <h1>{invite ? "Присоединиться к команде" : "Создать хранилище"}</h1>
          <p>
            {invite
              ? inviteState === "loading"
                ? "Проверяем приглашение…"
                : inviteState === "invalid"
                  ? "Приглашение недоступно. Запросите новую ссылку у владельца."
                  : `Вас пригласили в ${vaultName}.`
              : "Создайте аккаунт владельца и хранилище команды."}
          </p>
          {inviteState === "invalid" ? (
            <>
              <ErrorMessage error={error} />
              <Button
                variant="outline"
                className="full-width mt-4"
                onClick={() => location.assign(location.pathname)}
              >
                Вернуться ко входу
              </Button>
            </>
          ) : (
            <Form
              id="custodian-registration"
              onSubmit={submit}
              className="form-stack"
              autoComplete="on"
            >
              {!invite && (
                <>
                  <Field
                    label="Код первоначальной настройки"
                    id="custodian-setup-token"
                    name="setup-token"
                    hint="Из SETUP_TOKEN в конфигурации сервера."
                    value={setupToken}
                    onChange={(e) => setSetupToken(e.target.value)}
                    type="password"
                    autoComplete="off"
                    required
                  />
                  <Field
                    label="Название хранилища"
                    id="custodian-vault-name"
                    name="vault-name"
                    value={vaultName}
                    onChange={(e) => setVaultName(e.target.value)}
                    maxLength={100}
                    required
                  />
                </>
              )}
              <div className="form-grid">
                <Field
                  label="Ваше имя"
                  id="custodian-display-name"
                  name="display-name"
                  passwordManager="allow"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  maxLength={100}
                  autoComplete="name"
                  disabled={inviteState !== "ready"}
                  required
                />
                <Field
                  label="Логин"
                  id="custodian-registration-username"
                  name="username"
                  passwordManager="allow"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  pattern="[a-z0-9_.\-]{3,64}"
                  hint="3-64 символа: строчные латинские буквы, цифры, точка, дефис и _."
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  minLength={3}
                  maxLength={64}
                  disabled={inviteState !== "ready"}
                  required
                />
              </div>
              <PasswordField
                label="Пароль"
                id="custodian-registration-password"
                name="new-password"
                passwordManager="allow"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                minLength={14}
                maxLength={256}
                autoComplete="new-password"
                hint="От 14 до 256 символов. Для входа и открытия записей."
                disabled={inviteState !== "ready"}
                required
              />
              <PasswordField
                label="Повторите пароль"
                id="custodian-registration-confirm"
                name="confirm-password"
                passwordManager="allow"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                minLength={14}
                maxLength={256}
                autoComplete="new-password"
                disabled={inviteState !== "ready"}
                required
              />
              <ErrorMessage error={error} />
              <Submit busy={busy} disabled={inviteState !== "ready"}>
                {invite ? "Создать аккаунт" : "Создать хранилище"}
                <ArrowRight size={16} />
              </Submit>
            </Form>
          )}
        </div>
        <p className="auth-foot">
          <ShieldCheck size={14} />
          Записи шифруются в браузере до отправки на сервер
        </p>
        <div className="mt-5">
          <RwpPromo side="top" />
        </div>
      </div>
    </main>
  );
}
