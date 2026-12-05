import { useState, type FormEvent } from "react";
import { ShieldCheck, Fingerprint, ArrowRight } from "lucide-react";
import type { VaultStore } from "../lib/store";
import { authenticatePasskey } from "../lib/passkey";
import { RwpPromo } from "./rwp-promo";
import { Brand } from "./brand";
import { Button } from "./ui/button";
import { Form } from "./ui/form";
import { Field, PasswordField, Submit, ErrorMessage } from "./forms";
import { SetupScreen } from "./auth/setup-screen";
import { UnlockScreen } from "./auth/unlock-screen";

export { Brand } from "./brand";
export { UnlockScreen } from "./auth/unlock-screen";
export { Enrollment } from "./auth/enrollment";

export function AuthScreen({ store }: { store: VaultStore }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const params = new URLSearchParams(location.search);
  const invite = params.get("invite");

  if (!store.config?.initialized || invite)
    return <SetupScreen store={store} invite={invite} />;
  if (store.session) return <UnlockScreen store={store} />;

  async function passwordSubmit(e: FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      await store.login(username, password);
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

  return (
    <main className="auth-page">
      <div className="auth-container">
        <Brand />
        <div className="auth-card">
          <h1>Вход в хранилище</h1>
          <p>Войдите в аккаунт команды.</p>
          <Button className="full-width" disabled={busy} onClick={passkey}>
            <Fingerprint size={18} />
            Войти с Passkey
          </Button>
          <div className="auth-divider">
            <span>или по паролю</span>
          </div>
          <Form
            id="custodian-login"
            onSubmit={passwordSubmit}
            className="form-stack"
            autoComplete="on"
          >
            <Field
              label="Логин"
              id="custodian-login-username"
              name="username"
              passwordManager="allow"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              required
            />
            <PasswordField
              label="Пароль"
              id="custodian-login-password"
              name="password"
              passwordManager="allow"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              required
            />
            <Submit busy={busy}>
              Войти
              <ArrowRight size={16} />
            </Submit>
          </Form>
          <ErrorMessage error={error || store.error} />
        </div>
        <p className="auth-foot">
          <ShieldCheck size={14} />
          Регистрация только по приглашению владельца
        </p>
        <div className="mt-5">
          <RwpPromo side="top" />
        </div>
      </div>
    </main>
  );
}
