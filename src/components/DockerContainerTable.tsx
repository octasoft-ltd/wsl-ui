import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { DockerContainer, DockerPortBinding } from "../types/docker";
import { useDockerStatsStore } from "../store/dockerStatsStore";
import { IconButton } from "./ui/Button";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  EditIcon,
  InfoIcon,
  LogsIcon,
  PauseIcon,
  PlayIcon,
  ResetIcon,
  SettingsIcon,
  StopIcon,
  TerminalWindowIcon,
  TrashIcon,
} from "./icons";
import type { ContainerActionName } from "../types/docker";

export type ContainerSortKey = "name" | "image" | "state" | "cpu" | "memory" | "network" | "pids";
export interface ContainerSortState {
  key: ContainerSortKey;
  direction: "asc" | "desc";
}

export interface DockerContainerTableProps {
  containers: DockerContainer[];
  selectedIds: Set<string>;
  onToggleSelect: (id: string) => void;
  onToggleAll: (ids: string[]) => void;
  sort: ContainerSortState;
  onSort: (key: ContainerSortKey) => void;
  groupByCompose: boolean;
  busy: boolean;
  onDetails: (container: DockerContainer) => void;
  onAction: (container: DockerContainer, action: ContainerActionName) => void;
  onLogs: (container: DockerContainer) => void;
  onConsole: (container: DockerContainer) => void;
  onUpdate: (container: DockerContainer) => void;
  onRename: (container: DockerContainer) => void;
}

function formatSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

function shortId(value: string): string {
  return value.replace(/^sha256:/, "").slice(0, 12);
}

function portLabel(port: DockerPortBinding): string {
  const host = port.hostPort ? `${port.hostIp || "0.0.0.0"}:${port.hostPort} → ` : "";
  return `${host}${port.containerPort}`;
}

function ContainerTableRow({
  container,
  selected,
  onToggleSelect,
  busy,
  onDetails,
  onAction,
  onLogs,
  onConsole,
  onUpdate,
  onRename,
}: {
  container: DockerContainer;
  selected: boolean;
  onToggleSelect: (id: string) => void;
  busy: boolean;
} & Pick<
  DockerContainerTableProps,
  "onDetails" | "onAction" | "onLogs" | "onConsole" | "onUpdate" | "onRename"
>) {
  const { t } = useTranslation("docker");
  const stats = useDockerStatsStore((state) => {
    if (Object.prototype.hasOwnProperty.call(state.samples, container.id)) {
      return state.samples[container.id];
    }
    if (container.name && Object.prototype.hasOwnProperty.call(state.samples, container.name)) {
      return state.samples[container.name];
    }
    return undefined;
  });
  const stateKey = `state.${container.state}`;
  const translatedState = t(stateKey);
  const stateText = translatedState === stateKey ? container.state : translatedState;
  const healthKey = container.health ? `health.${container.health}` : "";
  const translatedHealth = healthKey ? t(healthKey) : "";
  const healthText = container.health && container.health !== "none"
    ? translatedHealth === healthKey ? container.health : translatedHealth
    : "—";
  const active =
    container.running || container.state === "paused" || container.state === "restarting";
  const dotClass =
    container.state === "running"
      ? "status-dot status-dot-running"
      : container.state === "paused" || container.state === "restarting"
        ? "status-dot status-dot-warning"
        : "status-dot status-dot-stopped";
  const portText = container.ports.map(portLabel);
  const visiblePorts = portText.slice(0, 2);
  const compose = container.composeProject
    ? `${container.composeProject}${container.composeService ? ` / ${container.composeService}` : ""}`
    : null;

  return (
    <tr
      className={`border-b border-theme-border-primary/60 last:border-b-0 hover:bg-theme-bg-hover/40 ${
        selected ? "bg-theme-bg-hover/30" : ""
      }`}
      data-testid={`container-row-${container.name}`}
    >
      <td className="px-3 py-2">
        <input
          type="checkbox"
          className="h-3.5 w-3.5 accent-theme-accent-primary"
          checked={selected}
          disabled={busy}
          onChange={() => onToggleSelect(container.id)}
          aria-label={container.name}
          data-testid={`container-select-${container.name}`}
        />
      </td>
      <td className="max-w-[260px] px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className={dotClass} />
          <button
            type="button"
            className="min-w-0 truncate text-left font-mono text-xs font-semibold text-theme-text-primary hover:text-theme-accent-primary"
            onClick={() => onDetails(container)}
            title={container.name}
            data-testid={`container-name-${container.name}`}
          >
            {container.name || shortId(container.id)}
          </button>
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] font-mono text-theme-text-muted">
          <span>{shortId(container.id)}</span>
          {compose && <span className="badge-accent">{compose}</span>}
        </div>
      </td>
      <td className="max-w-[220px] px-3 py-2">
        <span className="block truncate font-mono text-[11px] text-theme-text-secondary" title={container.image}>
          {container.image}
        </span>
      </td>
      <td className="whitespace-nowrap px-3 py-2 text-[11px] text-theme-text-secondary">{stateText}</td>
      <td className="whitespace-nowrap px-3 py-2 text-[11px] text-theme-text-secondary">{healthText}</td>
      <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-theme-text-secondary">
        {stats ? `${stats.cpuPercent.toFixed(1)}%` : "—"}
      </td>
      <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-theme-text-secondary">
        {stats ? `${formatSize(stats.memoryUsed)} / ${formatSize(stats.memoryLimit)}` : "—"}
      </td>
      <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-theme-text-secondary">
        {stats ? `↓ ${formatSize(stats.networkRx)} ↑ ${formatSize(stats.networkTx)}` : "—"}
      </td>
      <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-theme-text-secondary">
        {stats ? `R ${formatSize(stats.blockRead)} W ${formatSize(stats.blockWrite)}` : "—"}
      </td>
      <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-theme-text-secondary">
        {stats ? stats.pids ?? 0 : "—"}
      </td>
      <td className="max-w-[240px] px-3 py-2">
        <div className="flex flex-wrap gap-1">
          {visiblePorts.length === 0 ? (
            <span className="text-[10px] text-theme-text-muted">{t("containers.noPorts")}</span>
          ) : (
            visiblePorts.map((port, index) => (
              <span
                key={`${port}-${index}`}
                className="rounded border border-theme-border-secondary bg-theme-bg-tertiary px-1.5 py-0.5 font-mono text-[10px] text-theme-text-secondary"
              >
                {port}
              </span>
            ))
          )}
          {portText.length > visiblePorts.length && (
            <span
              className="rounded border border-theme-border-secondary bg-theme-bg-tertiary px-1.5 py-0.5 font-mono text-[10px] text-theme-text-muted"
              title={portText.join("\n")}
            >
              +{portText.length - visiblePorts.length}
            </span>
          )}
        </div>
      </td>
      <td className="px-3 py-2">
        <div className="flex items-center justify-end gap-0.5">
          <IconButton
            icon={<InfoIcon size="sm" />}
            label={t("containerList.details")}
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => onDetails(container)}
            data-testid={`container-details-${container.name}`}
          />
          {container.state === "running" || container.state === "restarting" ? (
            <IconButton
              icon={<StopIcon size="sm" />}
              label={t("action.stop")}
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => onAction(container, "stop")}
              data-testid={`container-row-stop-${container.name}`}
            />
          ) : container.state === "paused" ? (
            <IconButton
              icon={<PlayIcon size="sm" />}
              label={t("action.unpause")}
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => onAction(container, "unpause")}
            />
          ) : (
            <IconButton
              icon={<PlayIcon size="sm" />}
              label={t("action.start")}
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => onAction(container, "start")}
              data-testid={`container-row-start-${container.name}`}
            />
          )}
          {container.state === "running" && (
            <IconButton
              icon={<PauseIcon size="sm" />}
              label={t("containerList.pause")}
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => onAction(container, "pause")}
              data-testid={`container-row-pause-${container.name}`}
            />
          )}
          {active && (
            <IconButton
              icon={<ResetIcon size="sm" />}
              label={t("action.restart")}
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => onAction(container, "restart")}
              data-testid={`container-row-restart-${container.name}`}
            />
          )}
          <IconButton
            icon={<LogsIcon size="sm" />}
            label={t("action.logs")}
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => onLogs(container)}
          />
          {container.state === "running" && (
            <IconButton
              icon={<TerminalWindowIcon size="sm" />}
              label={t("action.console")}
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => onConsole(container)}
            />
          )}
          <IconButton
            icon={<SettingsIcon size="sm" />}
            label={t("action.update")}
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => onUpdate(container)}
            data-testid={`container-row-update-${container.name}`}
          />
          <IconButton
            icon={<EditIcon size="sm" />}
            label={t("action.rename")}
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => onRename(container)}
            data-testid={`container-row-rename-${container.name}`}
          />
          <IconButton
            icon={<TrashIcon size="sm" />}
            label={t("action.delete")}
            variant="ghost"
            colorScheme="red"
            size="sm"
            disabled={busy}
            onClick={() => onAction(container, "remove")}
            data-testid={`container-row-delete-${container.name}`}
          />
        </div>
      </td>
    </tr>
  );
}

function SortHeader({
  label,
  sortKey,
  sort,
  onSort,
  className,
}: {
  label: string;
  sortKey: ContainerSortKey;
  sort: ContainerSortState;
  onSort: (key: ContainerSortKey) => void;
  className?: string;
}) {
  const { t } = useTranslation("docker");
  const active = sort.key === sortKey;
  const title = active
    ? sort.direction === "asc"
      ? t("containerList.sortAscending")
      : t("containerList.sortDescending")
    : t("containerList.sortColumn");
  return (
    <th className={`px-3 py-2 font-normal ${className ?? ""}`} aria-sort={active ? (sort.direction === "asc" ? "ascending" : "descending") : "none"}>
      <button
        type="button"
        className={`inline-flex items-center gap-1 uppercase tracking-wider hover:text-theme-text-primary ${
          active ? "text-theme-accent-primary" : ""
        }`}
        onClick={() => onSort(sortKey)}
        title={title}
      >
        {label}
        {active && (sort.direction === "asc" ? <ChevronUpIcon size="sm" /> : <ChevronDownIcon size="sm" />)}
      </button>
    </th>
  );
}

export function DockerContainerTable({
  containers,
  selectedIds,
  onToggleSelect,
  onToggleAll,
  sort,
  onSort,
  groupByCompose,
  busy,
  onDetails,
  onAction,
  onLogs,
  onConsole,
  onUpdate,
  onRename,
}: DockerContainerTableProps) {
  const { t } = useTranslation("docker");
  const groups = useMemo(() => {
    if (!groupByCompose) return [{ key: "__all", project: null as string | null, items: containers }];
    const map = new Map<string, DockerContainer[]>();
    for (const container of containers) {
      const project = container.composeProject || "";
      const list = map.get(project) ?? [];
      list.push(container);
      map.set(project, list);
    }
    return [...map.entries()].map(([project, items]) => ({
      key: project || "__ungrouped",
      project: project || null,
      items,
    }));
  }, [containers, groupByCompose]);

  const visibleIds = containers.map((container) => container.id);
  const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id));

  return (
    <div className="module-card overflow-x-auto" data-testid="docker-container-table">
      <table className="w-full min-w-[1180px] text-xs">
        <thead>
          <tr className="border-b border-theme-border-primary text-left data-label">
            <th className="w-8 px-3 py-2 font-normal">
              <input
                type="checkbox"
                className="h-3.5 w-3.5 accent-theme-accent-primary"
                checked={allSelected}
                disabled={busy || visibleIds.length === 0}
                onChange={() => onToggleAll(visibleIds)}
                aria-label={t("containerList.selectAll")}
                data-testid="container-select-all"
              />
            </th>
            <SortHeader label={t("containerList.columns.name")} sortKey="name" sort={sort} onSort={onSort} />
            <SortHeader label={t("containerList.columns.image")} sortKey="image" sort={sort} onSort={onSort} />
            <SortHeader label={t("containerList.columns.state")} sortKey="state" sort={sort} onSort={onSort} />
            <th className="whitespace-nowrap px-3 py-2 font-normal">{t("containerList.columns.health")}</th>
            <SortHeader label={t("containerList.columns.cpu")} sortKey="cpu" sort={sort} onSort={onSort} />
            <SortHeader label={t("containerList.columns.memory")} sortKey="memory" sort={sort} onSort={onSort} />
            <SortHeader label={t("containerList.columns.networkIo")} sortKey="network" sort={sort} onSort={onSort} />
            <th className="whitespace-nowrap px-3 py-2 font-normal">{t("containerList.columns.blockIo")}</th>
            <SortHeader label={t("containerList.columns.pids")} sortKey="pids" sort={sort} onSort={onSort} />
            <th className="whitespace-nowrap px-3 py-2 font-normal">{t("containerList.columns.ports")}</th>
            <th className="whitespace-nowrap px-3 py-2 text-right font-normal">{t("containerList.columns.actions")}</th>
          </tr>
        </thead>
        {groups.map((group) => (
          <tbody key={group.key}>
            {groupByCompose && (
              <tr className="bg-theme-bg-secondary/70">
                <td colSpan={12} className="px-3 py-1.5">
                  <span className="text-[11px] font-semibold text-theme-text-primary">
                    {group.project ?? t("containerList.ungrouped")}
                  </span>
                  <span className="ml-2 font-mono text-[10px] text-theme-text-muted">
                    {t("containerList.groupCount", { count: group.items.length })}
                  </span>
                </td>
              </tr>
            )}
            {group.items.map((container) => (
              <ContainerTableRow
                key={container.id}
                container={container}
                selected={selectedIds.has(container.id)}
                onToggleSelect={onToggleSelect}
                busy={busy}
                onDetails={onDetails}
                onAction={onAction}
                onLogs={onLogs}
                onConsole={onConsole}
                onUpdate={onUpdate}
                onRename={onRename}
              />
            ))}
          </tbody>
        ))}
      </table>
    </div>
  );
}
