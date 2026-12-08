import {
  IconDatabase,
  IconFileText,
  IconFolder,
  IconHistory,
  IconKey,
  IconPlugConnected,
  IconSettings,
  IconStar,
  IconTerminal2,
  IconTrash,
  IconUsers,
  IconWorld,
} from "@tabler/icons-react";
import { NavGroup, NavItem } from "../layout/AppLayout";
import { vaultFilterLabels, type VaultFilter } from "../lib/record-meta";

const typeIcons = {
  login: IconWorld,
  token: IconKey,
  ssh: IconTerminal2,
  note: IconFileText,
};

const managementItems = [
  { value: "api", label: "API и MCP", icon: IconPlugConnected },
  { value: "members", label: "Команда", icon: IconUsers },
  { value: "activity", label: "Журнал действий", icon: IconHistory },
  { value: "settings", label: "Настройки", icon: IconSettings },
] as const;

export function VaultSidebar({
  page,
  filter,
  folder,
  folders,
  counts,
  onSelectFilter,
  onSelectFolder,
  onSelectPage,
  onCloseDrawer,
}: {
  page: string;
  filter: VaultFilter;
  folder: string;
  folders: string[];
  counts: Record<VaultFilter, number>;
  onSelectFilter: (filter: VaultFilter) => void;
  onSelectFolder: (folder: string) => void;
  onSelectPage: (page: "api" | "members" | "activity" | "settings") => void;
  onCloseDrawer: () => void;
}) {
  return (
    <>
      <NavGroup title="Хранилище">
        {(["all", "favorite"] as VaultFilter[]).map((f) => (
          <NavItem
            key={f}
            active={page === "vault" && filter === f && !folder}
            icon={
              f === "all" ? (
                <IconDatabase stroke={1.5} />
              ) : (
                <IconStar stroke={1.5} />
              )
            }
            label={vaultFilterLabels[f]}
            count={counts[f]}
            onClick={() => {
              onSelectFilter(f);
              onCloseDrawer();
            }}
          />
        ))}
      </NavGroup>
      <NavGroup title="Записи">
        {(["login", "token", "ssh", "note"] as const).map((f) => {
          const Icon = typeIcons[f];
          return (
            <NavItem
              key={f}
              active={page === "vault" && filter === f && !folder}
              icon={<Icon stroke={1.5} />}
              label={vaultFilterLabels[f]}
              count={counts[f]}
              onClick={() => {
                onSelectFilter(f);
                onCloseDrawer();
              }}
            />
          );
        })}
      </NavGroup>
      {folders.length > 0 && (
        <NavGroup title="Папки">
          {folders.map((value) => (
            <NavItem
              key={value}
              active={page === "vault" && folder === value}
              icon={<IconFolder stroke={1.5} />}
              label={value}
              ariaLabel={`Папка ${value}`}
              onClick={() => {
                onSelectFolder(value);
                onCloseDrawer();
              }}
            />
          ))}
        </NavGroup>
      )}
      <NavGroup title="Управление">
        {managementItems.map((item) => (
          <NavItem
            key={item.value}
            active={page === item.value}
            icon={<item.icon stroke={1.5} />}
            label={item.label}
            onClick={() => {
              onSelectPage(item.value);
              onCloseDrawer();
            }}
          />
        ))}
        <NavItem
          active={page === "vault" && filter === "trash"}
          icon={<IconTrash stroke={1.5} />}
          label="Корзина"
          count={counts.trash}
          onClick={() => {
            onSelectFilter("trash");
            onCloseDrawer();
          }}
        />
      </NavGroup>
    </>
  );
}
