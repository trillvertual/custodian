import { useState } from "react";
import { Check, Download, KeyRound } from "lucide-react";
import type { VaultStore } from "../lib/store";
import { recoveryDownload } from "../lib/api";
import { Brand } from "./brand";
import { RwpPromo } from "./rwp-promo";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";

export function RecoveryGate({ store }: { store: VaultStore }) {
  const [saved, setSaved] = useState(false);
  const [downloaded, setDownloaded] = useState(false);
  const recovery = store.recovery!;

  return (
    <main className="auth-page">
      <div className="auth-container">
        <Brand />
        <div className="auth-card">
          <div className="auth-symbol">
            <KeyRound size={24} />
          </div>
          <h1>Сохраните rescue-ключ</h1>
          <p>
            Он понадобится, если команда потеряет доступ к хранилищу. Храните
            файл отдельно от сервера.
          </p>
          <Button
            className="full-width"
            onClick={() => {
              recoveryDownload(recovery.code, recovery.name, recovery.epoch);
              setDownloaded(true);
            }}
          >
            <Download size={17} />
            Скачать rescue-ключ
          </Button>
          <label className="check-label">
            <Checkbox
              checked={saved}
              disabled={!downloaded}
              onCheckedChange={(checked) => setSaved(checked === true)}
            />
            Я сохранил файл в надёжном месте
          </label>
          <Button
            variant="outline"
            className="full-width"
            disabled={!saved || !downloaded}
            onClick={() => store.setRecovery(null)}
          >
            <Check size={17} />
            Продолжить
          </Button>
        </div>
        <div className="mt-5">
          <RwpPromo side="top" />
        </div>
      </div>
    </main>
  );
}
