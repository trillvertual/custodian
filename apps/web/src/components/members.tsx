import { useEffect, useRef, useState } from "react";
import {
  Check,
  ShieldCheck,
  UserPlus,
  UserRoundMinus,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import {
  createRecovery,
  erase,
  randomKey,
  sealVaultKey,
  type Member,
} from "../../../../packages/core/src/index.ts";
import { api, copyToClipboard, recoveryDownload } from "../lib/api";
import { rotateVaultKeys } from "../lib/rotation";
import type { VaultStore } from "../lib/store";
import { CardHeadRow } from "./card-head-row";
import { ErrorMessage } from "./forms";
import {
  GrantAccessDialog,
  InviteDialog,
  RevokeMemberDialog,
} from "./member-dialogs";
import { PageHeader } from "./page-header";
import { TableLoading } from "./table-loading";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui/table";

export function Members({ store }: { store: VaultStore }) {
  const [members, setMembers] = useState<Member[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [invite, setInvite] = useState("");
  const [inviteOpen, setInviteOpen] = useState(false);
  const [grant, setGrant] = useState<Member | null>(null);
  const [grantOpen, setGrantOpen] = useState(false);
  const [verified, setVerified] = useState(false);
  const [revoke, setRevoke] = useState<Member | null>(null);
  const [revokeOpen, setRevokeOpen] = useState(false);
  const [recovery, setRecovery] = useState<{
    code: string;
    box: ReturnType<typeof createRecovery>["box"];
    key: Uint8Array;
  } | null>(null);
  const [downloaded, setDownloaded] = useState(false);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copying, setCopying] = useState(false);
  const mutation = useRef(false);
  const mounted = useRef(true);
  const latestLoad = useRef(0);
  const user = store.session!.user;

  const load = () => {
    const request = ++latestLoad.current;
    return api<Member[]>("/members")
      .then((rows) => {
        if (!mounted.current || request !== latestLoad.current) return;
        setMembers(rows);
        setError("");
      })
      .catch((e) => {
        if (mounted.current && request === latestLoad.current)
          setError(e.message);
      })
      .finally(() => {
        if (mounted.current && request === latestLoad.current)
          setLoading(false);
      });
  };

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
      latestLoad.current += 1;
    };
  }, []);

  useEffect(
    () => () => {
      erase(recovery?.key);
    },
    [recovery],
  );

  function beginMutation() {
    if (mutation.current) return false;
    mutation.current = true;
    setBusy(true);
    return true;
  }

  function endMutation() {
    mutation.current = false;
    if (mounted.current) setBusy(false);
  }

  async function inviteMember() {
    if (!beginMutation()) return;
    try {
      const result = await api<{ url: string }>("/invites", "POST");
      if (mounted.current) {
        setInvite(result.url);
        setInviteOpen(true);
      }
    } catch (e) {
      if (mounted.current) toast.error((e as Error).message);
    } finally {
      endMutation();
    }
  }

  async function copyInvite() {
    if (copying) return;
    setCopying(true);
    try {
      await copyToClipboard(invite);
      if (mounted.current) toast.success("Ссылка скопирована.");
    } catch (e) {
      if (mounted.current) toast.error((e as Error).message);
    } finally {
      if (mounted.current) setCopying(false);
    }
  }

  async function approve() {
    if (!grant || !grantOpen || !verified || !beginMutation()) return;
    try {
      await api(`/members/${grant.id}/grant`, "POST", {
        publicKey: grant.publicKey,
        sealedKey: sealVaultKey(
          store.keys.current!.vaultKey,
          grant.publicKey,
          user.vaultId,
          user.epoch,
        ),
        epoch: user.epoch,
      });
      if (!mounted.current) return;
      setGrantOpen(false);
      await load();
      toast.success("Доступ выдан.");
    } catch (e) {
      if (mounted.current) toast.error((e as Error).message);
    } finally {
      endMutation();
    }
  }

  function startRevoke(m: Member) {
    if (mutation.current) return;
    const key = randomKey();
    const rescue = createRecovery(key, user.vaultId, user.epoch + 1);
    setRecovery({ ...rescue, key });
    setDownloaded(false);
    setSaved(false);
    setRevoke(m);
    setRevokeOpen(true);
  }

  async function suspend() {
    if (!revoke || !beginMutation()) return;
    try {
      await api(`/members/${revoke.id}/suspend`, "POST");
      if (!mounted.current) return;
      setRevokeOpen(false);
      await load();
      toast.success(
        "Доступ отключён. Смена ключа доступна в списке участников.",
      );
    } catch (error) {
      if (mounted.current) toast.error((error as Error).message);
    } finally {
      endMutation();
    }
  }

  async function disable() {
    if (
      !revoke ||
      !revokeOpen ||
      !recovery ||
      !downloaded ||
      !saved ||
      !beginMutation()
    )
      return;
    const currentKeys = store.keys.current;
    try {
      if (!currentKeys) throw new Error("Хранилище заблокировано.");
      const rotated = await rotateVaultKeys({
        vaultId: user.vaultId,
        currentEpoch: user.epoch,
        currentVaultKey: currentKeys.vaultKey,
        nextVaultKey: recovery.key,
        revokeId: revoke.id,
        recoveryBox: recovery.box,
        isActive: () => mounted.current && store.keys.current === currentKeys,
      });
      if (!rotated) return;
      if (mounted.current) {
        setRevoke(null);
        setRevokeOpen(false);
        setRecovery(null);
      }
      store.lock();
      await store.refreshSession();
      toast.success("Участник отключён. Ключ хранилища обновлён.");
    } catch (e) {
      if (mounted.current) toast.error((e as Error).message);
    } finally {
      endMutation();
    }
  }

  return (
    <div className="page-body">
      <PageHeader
        title="Команда"
        actions={
          user.role === "owner" && (
            <Button size="sm" onClick={inviteMember} disabled={busy}>
              <UserPlus size={16} />
              Пригласить
            </Button>
          )
        }
      />
      <div className="notice inline-notice">
        <ShieldCheck size={17} />
        <span>
          Все активные админы могут просматривать и редактировать записи.
          Участниками управляет владелец.
        </span>
      </div>
      <ErrorMessage error={error} />
      {error && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            setLoading(true);
            void load();
          }}
        >
          Повторить загрузку
        </Button>
      )}
      <Card className="table-frame members-card gap-0 py-0" aria-busy={loading}>
        <CardHeadRow
          title="Участники"
          count={loading ? undefined : members.length}
        />
        <Table className="members-table">
          <TableHeader>
            <TableRow>
              <TableHead>Участник</TableHead>
              <TableHead>Роль</TableHead>
              <TableHead>Доступ</TableHead>
              <TableHead>
                <span className="sr-only">Действия</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && <TableLoading columns={4} />}
            {!loading &&
              members.map((m) => (
                <TableRow key={m.id}>
                  <TableCell>
                    <div className="member-name">
                      <div className="avatar">
                        {m.displayName.slice(0, 1).toUpperCase()}
                      </div>
                      <div>
                        <strong>
                          {m.displayName}
                          {m.id === user.id && <small> · вы</small>}
                        </strong>
                        <span>@{m.username}</span>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell>
                    {m.role === "owner" ? "Владелец" : "Администратор"}
                  </TableCell>
                  <TableCell>
                    <span className={`status status-${m.status}`}>
                      {m.status === "active"
                        ? "Активен"
                        : m.status === "pending"
                          ? "Ожидает ключ"
                          : "Отключён"}
                    </span>
                  </TableCell>
                  <TableCell>
                    {user.role === "owner" && m.role !== "owner" && (
                      <div className="row-actions">
                        {m.status === "pending" && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            onClick={() => {
                              setGrant(m);
                              setGrantOpen(true);
                              setVerified(false);
                            }}
                          >
                            <Check size={14} />
                            Выдать доступ
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={
                            m.status === "suspended"
                              ? `Сменить ключ после отключения ${m.displayName}`
                              : `Отключить ${m.displayName}`
                          }
                          disabled={busy}
                          onClick={() => startRevoke(m)}
                        >
                          <UserRoundMinus size={17} />
                        </Button>
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              ))}
          </TableBody>
        </Table>
      </Card>
      <p className="footnote">
        <Users size={15} />
        Для восстановления потерянного доступа админ создаёт новый личный ключ.
        Владелец сверяет отпечаток и выдаёт доступ повторно.
      </p>
      <InviteDialog
        open={inviteOpen}
        invite={invite}
        copying={copying}
        onOpenChange={(open) => {
          if (!open) setInviteOpen(false);
        }}
        onExitComplete={() => setInvite("")}
        onCopy={() => void copyInvite()}
      />
      <GrantAccessDialog
        open={grantOpen}
        member={grant}
        verified={verified}
        busy={busy}
        onVerifiedChange={setVerified}
        onOpenChange={(open) => {
          if (!open && !mutation.current) setGrantOpen(false);
        }}
        onExitComplete={() => {
          setGrant(null);
          setVerified(false);
        }}
        onApprove={() => void approve()}
      />
      <RevokeMemberDialog
        open={revokeOpen}
        member={revoke}
        downloaded={downloaded}
        saved={saved}
        busy={busy}
        onOpenChange={(open) => {
          if (!open && !mutation.current) setRevokeOpen(false);
        }}
        onExitComplete={() => {
          setRevoke(null);
          setRecovery(null);
        }}
        onDownload={() => {
          recoveryDownload(recovery!.code, user.vaultName, user.epoch + 1);
          setDownloaded(true);
        }}
        onSavedChange={setSaved}
        onSuspend={() => void suspend()}
        onDisable={() => void disable()}
      />
    </div>
  );
}
