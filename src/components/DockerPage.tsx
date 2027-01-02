/**
 * Docker page — manage Docker engines running inside WSL distributions.
 *
 * Visual language follows the rest of WSL UI: Mission Control cards, mono
 * labels, status dots and the same button/modal primitives.
 */

import { useWindowVisible } from "../hooks/useWindowVisible";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useDistroStore } from "../store/distroStore";
import { useDockerStore, type DockerTab } from "../store/dockerStore";
import type {
  ComposeActionName,
  ContainerActionName,
  ContainerCreateSpec,
  ContainerUpdateSpec,
  DockerContainer,
  DockerContainerStats,
  DockerError,
  DockerImage,
  DockerNetwork,
  DockerPortBinding,
  DockerSnapshotScope,
  DockerVolume,
  EnvSpec,
  MountKind,
  MountSpec,
  NetworkCreateSpec,
  PortSpec,
  PullEvent,
  StatsEvent,
} from "../types/docker";
import { dockerService, normalizeDockerError } from "../services/dockerService";
import { useSettingsStore } from "../store/settingsStore";
import { dockerRefreshIntervalMs } from "./dockerRefresh";
import { wslService } from "../services/wslService";
import { setupCommandsFor } from "./dockerSetup";
import { DockerComposePanel } from "./DockerComposePanel";
import { DockerContainerDetailDialog } from "./DockerContainerDetailDialog";
import {
  DockerContainerTable,
  type ContainerSortKey,
  type ContainerSortState,
} from "./DockerContainerTable";
import { DockerEnginePanel } from "./DockerEnginePanel";
import { DockerLogsDialog } from "./DockerLogsDialog";
import {
  DockerTaskLog,
  cancelDockerTask,
  startDockerTask,
  useDockerTaskRunning,
} from "./DockerTaskLog";
import { useBatchedLines } from "../hooks/useBatchedLines";
import { useDockerStatsStore } from "../store/dockerStatsStore";
import { useNotificationStore } from "../store/notificationStore";
import { Button, IconButton } from "./ui/Button";
import { Modal } from "./ui/Modal";
import { Checkbox, Input, Select } from "./ui/Input";
import { LoadingSpinner } from "./ui/States";
import { ConfirmDialog } from "./ConfirmDialog";
import { NotificationBanner } from "./NotificationBanner";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  ContainerIcon,
  CopyIcon,
  EditIcon,
  ErrorCircleIcon,
  ExternalLinkIcon,
  FolderIcon,
  GridIcon,
  InfoIcon,
  LogsIcon,
  NetworkIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  ResetIcon,
  SettingsIcon,
  StopIcon,
  TerminalIcon,
  TerminalWindowIcon,
  TrashIcon,
  WarningIcon,
} from "./icons";

/** Docker's own install docs — the same place the help dialog points to. */
const DOCKER_DOCS_URL = "https://docs.docker.com/engine/install/";

interface ConfirmState {
  /** The distro this dialog was opened for. */
  distro: string;
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: (distro: string) => void;
}

const TAB_IDS: DockerTab[] = ["containers", "images", "volumes", "networks", "stacks", "engine"];

/**
 * Session id for stats streams (compared in Rust). Time-based so a window
 * reload, which resets module state, still outranks earlier sessions.
 */
let lastStatsSession = 0;
function nextStatsSession(): number {
  lastStatsSession = Math.max(Date.now(), lastStatsSession + 1);
  return lastStatsSession;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function shortId(id: string): string {
  const bare = id.startsWith("sha256:") ? id.slice(7) : id;
  return bare.slice(0, 12);
}

function formatDate(value: string | null, locale?: string): string {
  if (!value) return "—";
  const normalized = value.replace(/(\.\d{3})\d+/, "$1");
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(locale);
}

function portLabel(port: DockerPortBinding): string {
  const containerPort = port.containerPort;
  if (!port.hostPort) return containerPort;
  return `${port.hostPort} → ${containerPort}`;
}

function coreStateKind(state: string): "running" | "paused" | "restarting" | "stopped" {
  if (state === "running") return "running";
  if (state === "paused") return "paused";
  if (state === "restarting") return "restarting";
  return "stopped";
}

/** Docker health values (`healthy`, `unhealthy`, `starting`) in the UI language. */
function translateHealth(t: TFunction, health: string): string {
  const key = `health.${health}`;
  const translated = t(key as string);
  return translated === key ? health : translated;
}

/** Built-in Docker networks cannot be removed. */
const BUILTIN_NETWORKS = new Set(["bridge", "host", "none"]);

/** Replace one row of a repeatable field without rebuilding the list by hand. */
function patchRow<T>(rows: T[], index: number, patch: Partial<T>): T[] {
  return rows.map((row, i) => (i === index ? { ...row, ...patch } : row));
}

/**
 * Port fields have three valid outcomes — empty (clear the value), a usable
 * number, and text that is not a port — so the result is reported explicitly.
 * Returning `NaN` as an "invalid" sentinel is what hid the original bug:
 * `parsed === Number.NaN` is always false, so bad text was neither reported nor
 * kept out of the spec. Letting it through was worse than a missed message: JSON
 * turns `NaN` into `null`, the optional Rust host port reads that as absent, and
 * Docker silently picks a random port instead of rejecting the input.
 */
export function parsePort(value: string): { invalid: boolean; port?: number } {
  const text = value.trim();
  if (text === "") return { invalid: false };
  // Digits only: `Number()` would also accept "1e3" and "0x50", and rewriting
  // what the user typed into a different port number is not what a port field is
  // for. 0 is legal and means "pick a free host port".
  if (!/^\d+$/.test(text)) return { invalid: true };
  const parsed = Number(text);
  if (parsed > 65535) return { invalid: true };
  return { invalid: false, port: parsed };
}

/**
 * Remove one row's validation errors from an index-keyed record and shift the
 * rows below it up. Rows are keyed by position, so deleting row 2 of 4 without
 * re-keying would leave row 3 showing row 4's message — and, for the deleted row
 * itself, leave an invisible error keeping Create disabled after the bad input is
 * gone.
 */
export function removeIndexedRowError(
  errors: Record<string, string | undefined>,
  index: number,
): Record<string, string | undefined> {
  const next: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(errors)) {
    const match = /^(host|container)-(\d+)$/.exec(key);
    if (!match) {
      next[key] = value;
      continue;
    }
    const row = Number(match[2]);
    if (row === index) continue;
    next[`${match[1]}-${row > index ? row - 1 : row}`] = value;
  }
  return next;
}

const SECTION_LABEL =
  "text-[11px] font-mono uppercase tracking-wider text-theme-text-muted mb-2 flex items-center justify-between";

/**
 * Create-container form. The command preview is produced by the same Rust
 * builder that will run, and it reports the backend's own validation errors as
 * the user types, so the form cannot promise a command the daemon would refuse.
 */
function CreateDialog({
  images,
  networks,
  busy,
  onClose,
  onSubmit,
}: {
  images: DockerImage[];
  networks: DockerNetwork[];
  busy: boolean;
  onClose: () => void;
  onSubmit: (spec: ContainerCreateSpec, newNetworks: string[]) => Promise<boolean | "handled">;
}) {
  const { t } = useTranslation("docker");
  const [image, setImage] = useState("");
  const [name, setName] = useState("");
  const [restart, setRestart] = useState("unless-stopped");
  const [ports, setPorts] = useState<PortSpec[]>([]);
  const [mounts, setMounts] = useState<MountSpec[]>([]);
  const [env, setEnv] = useState<EnvSpec[]>([]);
  const [labels, setLabels] = useState<EnvSpec[]>([]);
  const [command, setCommand] = useState<string[]>([]);
  const [networkNames, setNetworkNames] = useState<string[]>([]);
  const [newNetwork, setNewNetwork] = useState("");
  const [entrypoint, setEntrypoint] = useState("");
  const [workingDir, setWorkingDir] = useState("");
  const [user, setUser] = useState("");
  const [hostname, setHostname] = useState("");
  const [memory, setMemory] = useState("");
  const [memoryReservation, setMemoryReservation] = useState("");
  const [cpus, setCpus] = useState("");
  const [cpuset, setCpuset] = useState("");
  const [privileged, setPrivileged] = useState(false);
  const [publishAll, setPublishAll] = useState(false);
  const [pullAlways, setPullAlways] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [preview, setPreview] = useState("");
  const [previewPending, setPreviewPending] = useState(true);
  const [previewError, setPreviewError] = useState<DockerError | null>(null);
  const [submitError, setSubmitError] = useState<DockerError | null>(null);
  /** Per-row input errors (unreadable port), keyed by section + row index. */
  const [rowErrors, setRowErrors] = useState<Record<string, string | undefined>>({});
  const [confirmPrivileged, setConfirmPrivileged] = useState(false);

  const spec: ContainerCreateSpec = useMemo(
    () => ({
      image: image.trim(),
      name: name.trim(),
      restart,
      ports,
      // Rows the user added but never filled must not be sent: the backend
      // rightly rejects an empty variable name or an empty mount, which would
      // otherwise disable the button the instant the row was added.
      mounts: mounts.filter((row) =>
        row.kind === "tmpfs" ? row.target.trim() !== "" : row.target.trim() !== "" || (row.source ?? "").trim() !== "",
      ),
      env: env.filter((row) => row.key.trim() !== ""),
      labels: labels.filter((row) => row.key.trim() !== ""),
      networks: networkNames,
      networkAliases: [],
      command: command.filter((word) => word.trim() !== ""),
      entrypoint: entrypoint.trim() || null,
      workingDir: workingDir.trim() || null,
      user: user.trim() || null,
      hostname: hostname.trim() || null,
      memory: memory.trim() || null,
      memoryReservation: memoryReservation.trim() || null,
      cpus: cpus.trim() || null,
      cpuset: cpuset.trim() || null,
      privileged,
      publishAll,
      pullAlways,
    }),
    [
      image,
      name,
      restart,
      ports,
      mounts,
      env,
      labels,
      command,
      networkNames,
      entrypoint,
      workingDir,
      user,
      hostname,
      memory,
      memoryReservation,
      cpus,
      cpuset,
      privileged,
      publishAll,
      pullAlways,
    ],
  );

  // Debounced: the preview command is a pure call, but typing should not pay an
  // IPC round trip per keystroke. The previous result is dropped *immediately*,
  // because keeping it on screen would show a command the form no longer means —
  // and the button's enabled state is derived from that same result.
  useEffect(() => {
    let cancelled = false;
    setPreview("");
    setPreviewError(null);
    // An empty form is not an error state: asking the builder to validate a
    // half-typed name would show "invalid container name: ''" before the user
    // has done anything wrong.
    if (!spec.image || !spec.name) {
      setPreviewPending(false);
      return () => {
        cancelled = true;
      };
    }
    setPreviewPending(true);
    const timer = window.setTimeout(() => {
      dockerService
        .previewContainer(spec)
        .then((command) => {
          if (cancelled) return;
          setPreview(command);
          setPreviewError(null);
          setPreviewPending(false);
        })
        .catch((raw) => {
          if (cancelled) return;
          setPreview("");
          setPreviewError(normalizeDockerError(raw));
          setPreviewPending(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [spec]);

  /**
   * Drop a port row together with its validation errors, so a deleted bad port
   * cannot keep Create disabled with nothing on screen to explain it.
   */
  const removePort = useCallback((index: number) => {
    setPorts((rows) => rows.filter((_, i) => i !== index));
    setRowErrors((errors) => removeIndexedRowError(errors, index));
  }, []);

  const submit = useCallback(async () => {
    if (privileged && !confirmPrivileged) {
      setConfirmPrivileged(true);
      return;
    }
    const known = new Set(networks.map((network) => network.name));
    const missing = networkNames.filter((name) => !known.has(name));
    setSubmitError(null);
    const result = await onSubmit(spec, missing);
    if (result === false) {
      // The store also holds failures from background refreshes; attributing one
      // of those to this create would be wrong, and a refusal because another
      // action owns the lock leaves `error` untouched altogether.
      const state = useDockerStore.getState();
      setSubmitError(
        state.errorOrigin === "action"
          ? state.error
          : { kind: "commandFailed", message: t("create.busy") },
      );
      setConfirmPrivileged(false);
    } else if (result === "handled") {
      // The task dialog already shows the failure or the user's interruption.
      setConfirmPrivileged(false);
    }
  }, [confirmPrivileged, networks, networkNames, onSubmit, privileged, spec, t]);

  const toggleNetwork = (name: string) =>
    setNetworkNames((current) =>
      current.includes(name) ? current.filter((n) => n !== name) : [...current, name],
    );

  const addNetworkByName = () => {
    const candidate = newNetwork.trim();
    if (!candidate) return;
    setNetworkNames((names) => (names.includes(candidate) ? names : [...names, candidate]));
    setNewNetwork("");
  };

  // A create that has already been sent must not be dismissed by an escape key or
  // a stray click: the request is still running and the form is its only record.
  const requestClose = useCallback(() => {
    if (!busy) onClose();
  }, [busy, onClose]);

  return (
    <Modal
      isOpen
      onClose={requestClose}
      closeOnBackdrop={!busy}
      size="xl"
      labelledBy="docker-create-title"
    >
      <div className="flex max-h-[78vh] flex-col gap-4 overflow-hidden p-5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h2 id="docker-create-title" className="text-sm font-semibold text-theme-text-primary">
              {t("create.title")}
            </h2>
            {/* Privileged lives under Advanced; collapsing it must not hide the fact
                that the container being created would run privileged. */}
            {privileged && !showAdvanced && (
              <span
                className="rounded border border-theme-status-warning/40 bg-theme-status-warning/10 px-1.5 py-0.5 text-[10px] font-mono uppercase tracking-wider text-theme-status-warning"
                data-testid="docker-create-privileged-badge"
              >
                {t("create.privileged")}
              </span>
            )}
          </div>
          <IconButton
            icon={<CloseIcon size="sm" />}
            label={t("close")}
            variant="ghost"
            size="sm"
            onClick={requestClose}
            disabled={busy}
          />
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto pr-1">
          {submitError && (
            <div
              className="flex items-start gap-2 rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs"
              role="alert"
              data-testid="docker-create-error"
            >
              <ErrorCircleIcon size="sm" className="text-theme-status-error mt-0.5 shrink-0" />
              <div className="min-w-0 break-words text-theme-text-secondary">
                <span className="font-mono uppercase tracking-wider text-theme-status-error">
                  {t(`errorKind.${submitError.kind}`)}
                </span>
                <span className="ml-2">{submitError.message}</span>
              </div>
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <Input
              size="sm"
              label={t("create.image")}
              value={image}
              onChange={(event) => setImage(event.target.value)}
              placeholder="nginx:1.27"
              data-testid="docker-create-image"
            />
            <Input
              size="sm"
              label={t("create.name")}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="web"
              helperText={t("create.nameHint")}
              data-testid="docker-create-name"
            />
            <Select
              size="sm"
              label={t("create.restart")}
              value={restart}
              onChange={(event) => setRestart(event.target.value)}
              options={[
                { value: "unless-stopped", label: t("create.restartUnlessStopped") },
                { value: "always", label: t("create.restartAlways") },
                { value: "on-failure", label: t("create.restartOnFailure") },
                { value: "no", label: t("create.restartNo") },
              ]}
              data-testid="docker-create-restart"
            />
            <Select
              size="sm"
              label={t("create.imageSuggest")}
              value=""
              onChange={(event) => event.target.value && setImage(event.target.value)}
              options={images.flatMap((entry) =>
                entry.repoTags.length > 0
                  ? entry.repoTags.map((tag) => ({ value: tag, label: tag }))
                  : [{ value: entry.id, label: entry.id }],
              )}
              placeholder={t("create.imageSuggestPlaceholder")}
              data-testid="docker-create-image-suggest"
            />
          </div>

          <section>
            <p className={SECTION_LABEL}>
              <span>{t("create.ports")}</span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setPorts((rows) => [...rows, { containerPort: 80, protocol: "tcp" }])}
                data-testid="docker-create-add-port"
              >
                {t("create.addPort")}
              </Button>
            </p>
            {ports.length === 0 ? (
              <p className="text-xs text-theme-text-muted">{t("containers.noPorts")}</p>
            ) : (
              <div className="space-y-2">
                {ports.map((row, index) => (
                  <div key={index} className="flex flex-wrap items-end gap-2">
                    <Input
                      size="sm"
                      className="w-24"
                      label={t("create.hostPort")}
                      inputMode="numeric"
                      error={rowErrors[`host-${index}`]}
                      value={row.hostPort === undefined || row.hostPort === null ? "" : String(row.hostPort)}
                      onChange={(event) => {
                        const { invalid, port } = parsePort(event.target.value);
                        setRowErrors((errors) => ({ ...errors, [`host-${index}`]: invalid ? t("create.portInvalid") : undefined }));
                        if (invalid) return;
                        setPorts((rows) => patchRow(rows, index, { hostPort: port }));
                      }}
                    />
                    <Input
                      size="sm"
                      className="w-24"
                      inputMode="numeric"
                      label={t("create.containerPort")}
                      error={rowErrors[`container-${index}`]}
                      value={String(row.containerPort)}
                      onChange={(event) => {
                        const { invalid, port } = parsePort(event.target.value);
                        setRowErrors((errors) => ({ ...errors, [`container-${index}`]: invalid ? t("create.portInvalid") : undefined }));
                        // A container port is required, so blank text clears the
                        // error but never the value.
                        if (invalid || port === undefined) return;
                        setPorts((rows) => patchRow(rows, index, { containerPort: port }));
                      }}
                    />
                    <Input
                      size="sm"
                      className="w-36"
                      label={t("create.hostIp")}
                      value={row.hostIp ?? ""}
                      placeholder="127.0.0.1"
                      onChange={(event) =>
                        setPorts((rows) =>
                          patchRow(rows, index, { hostIp: event.target.value || undefined }),
                        )
                      }
                    />
                    <Select
                      size="sm"
                      className="w-24"
                      label={t("create.protocol")}
                      value={row.protocol ?? "tcp"}
                      onChange={(event) =>
                        setPorts((rows) => patchRow(rows, index, {
                          protocol: event.target.value as PortSpec["protocol"],
                        }))
                      }
                      options={[
                        { value: "tcp", label: "tcp" },
                        { value: "udp", label: "udp" },
                        { value: "sctp", label: "sctp" },
                      ]}
                    />
                    <IconButton
                      icon={<TrashIcon size="sm" />}
                      label={t("create.removeRow")}
                      variant="ghost"
                      size="sm"
                      onClick={() => removePort(index)}
                      data-testid={`docker-create-remove-port-${index}`}
                    />
                  </div>
                ))}
              </div>
            )}
          </section>

          <section>
            <p className={SECTION_LABEL}>
              <span>{t("create.mounts")}</span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  setMounts((rows) => [
                    ...rows,
                    { kind: "volume", source: "", target: "", readOnly: false },
                  ])
                }
                data-testid="docker-create-add-mount"
              >
                {t("create.addMount")}
              </Button>
            </p>
            {mounts.length === 0 ? (
              <p className="text-xs text-theme-text-muted">{t("create.mountsEmpty")}</p>
            ) : (
              <div className="space-y-2">
                {mounts.map((row, index) => (
                  <div key={index} className="flex flex-wrap items-end gap-2">
                    <Select
                      size="sm"
                      className="w-28"
                      label={t("create.mountKind")}
                      value={row.kind}
                      onChange={(event) => {
                        const kind = event.target.value as MountKind;
                        setMounts((rows) =>
                          patchRow(rows, index, {
                            kind,
                            // A tmpfs mount has no source, and the backend says
                            // so — but the field is disabled once tmpfs is chosen,
                            // so a leftover path would be an unfixable error.
                            ...(kind === "tmpfs" ? { source: "" } : {}),
                          }),
                        );
                      }}
                      options={[
                        { value: "volume", label: t("create.kindVolume") },
                        { value: "bind", label: t("create.kindBind") },
                        { value: "tmpfs", label: t("create.kindTmpfs") },
                      ]}
                    />
                    <Input
                      size="sm"
                      className="min-w-40 flex-1"
                      label={row.kind === "volume" ? t("create.volumeName") : t("create.sourcePath")}
                      value={row.source ?? ""}
                      disabled={row.kind === "tmpfs"}
                      placeholder={row.kind === "bind" ? "/data/app" : "app_data"}
                      onChange={(event) =>
                        setMounts((rows) =>
                          patchRow(rows, index, { source: event.target.value }),
                        )
                      }
                    />
                    <Input
                      size="sm"
                      className="min-w-40 flex-1"
                      label={t("create.targetPath")}
                      value={row.target}
                      placeholder="/var/lib/data"
                      onChange={(event) =>
                        setMounts((rows) => patchRow(rows, index, { target: event.target.value }),
                        )
                      }
                    />
                    <Checkbox
                      label={t("create.readOnly")}
                      checked={row.readOnly}
                      onChange={(event) =>
                        setMounts((rows) => patchRow(rows, index, { readOnly: event.target.checked }),
                        )
                      }
                    />
                    <IconButton
                      icon={<TrashIcon size="sm" />}
                      label={t("create.removeRow")}
                      variant="ghost"
                      size="sm"
                      onClick={() => setMounts((rows) => rows.filter((_, i) => i !== index))}
                    />
                  </div>
                ))}
              </div>
            )}
          </section>

          <div className="grid gap-4 lg:grid-cols-2">
            <KeyValueSection
              title={t("create.env")}
              addLabel={t("create.addEnv")}
              emptyLabel={t("create.envEmpty")}
              keyPlaceholder="MODE"
              valuePlaceholder="production"
              note={t("create.envNote")}
              rows={env}
              onChange={setEnv}
            />
            <KeyValueSection
              title={t("create.labels")}
              addLabel={t("create.addLabel")}
              emptyLabel={t("create.labelsEmpty")}
              keyPlaceholder="app.tier"
              valuePlaceholder="web"
              rows={labels}
              onChange={setLabels}
            />
          </div>

          <section>
            <p className={SECTION_LABEL}>
              <span>{t("create.networks")}</span>
            </p>
            {networks.length === 0 ? (
              <p className="text-xs text-theme-text-muted">{t("create.networksEmpty")}</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {networks.map((network) => (
                  <button
                    key={network.id}
                    type="button"
                    onClick={() => toggleNetwork(network.name)}
                    className={`rounded-md border px-2 py-1 text-xs transition-colors ${
                      networkNames.includes(network.name)
                        ? "border-theme-accent-primary/40 bg-theme-accent-primary/20 text-theme-accent-primary"
                        : "border-theme-border-primary text-theme-text-muted hover:text-theme-text-secondary"
                    }`}
                  >
                    {network.name}
                  </button>
                ))}
              </div>
            )}
            {networkNames.some((name) => !networks.some((network) => network.name === name)) && (
              <div className="mt-2 flex flex-wrap gap-2">
                {networkNames
                  .filter((name) => !networks.some((network) => network.name === name))
                  .map((name) => (
                    <span
                      key={name}
                      className="inline-flex items-center gap-1 rounded-md border border-theme-accent-primary/40 bg-theme-accent-primary/20 px-2 py-1 text-xs text-theme-accent-primary"
                    >
                      {name}
                      <span className="text-[10px] text-theme-text-muted">{t("create.networkNewBadge")}</span>
                      <button
                        type="button"
                        aria-label={t("create.removeRow")}
                        onClick={() => toggleNetwork(name)}
                        className="ml-1 text-theme-text-muted hover:text-theme-text-primary"
                      >
                        ×
                      </button>
                    </span>
                  ))}
              </div>
            )}
            <div className="mt-2 flex items-end gap-2">
              <Input
                size="sm"
                className="w-56"
                label={t("create.networkNew")}
                placeholder="my_network"
                value={newNetwork}
                onChange={(event) => setNewNetwork(event.target.value)}
                data-testid="docker-create-network-name"
              />
              <Button
                variant="ghost"
                size="sm"
                onClick={addNetworkByName}
                disabled={!newNetwork.trim()}
                data-testid="docker-create-network-add"
              >
                {t("create.networkAdd")}
              </Button>
            </div>
            <p className="mt-1 text-[11px] text-theme-text-muted">{t("create.networkNewHint")}</p>
          </section>

          <section>
            <p className={SECTION_LABEL}>
              <span>{t("create.command")}</span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setCommand((rows) => [...rows, ""])}
                data-testid="docker-create-add-command"
              >
                {t("create.addCommandArg")}
              </Button>
            </p>
            {command.length === 0 ? (
              <p className="text-xs text-theme-text-muted">{t("create.commandEmpty")}</p>
            ) : (
              <div className="space-y-2">
                {command.map((word, index) => (
                  <div key={index} className="flex items-end gap-2">
                    <Input
                      size="sm"
                      className="flex-1"
                      value={word}
                      onChange={(event) =>
                        setCommand((rows) => rows.map((w, i) => (i === index ? event.target.value : w)))
                      }
                    />
                    <IconButton
                      icon={<TrashIcon size="sm" />}
                      label={t("create.removeRow")}
                      variant="ghost"
                      size="sm"
                      onClick={() => setCommand((rows) => rows.filter((_, i) => i !== index))}
                    />
                  </div>
                ))}
              </div>
            )}
          </section>

          <button
            type="button"
            onClick={() => setShowAdvanced((open) => !open)}
            className="text-xs font-mono uppercase tracking-wider text-theme-text-muted hover:text-theme-text-secondary"
            data-testid="docker-create-advanced-toggle"
          >
            {showAdvanced ? "▾" : "▸"} {t("create.advanced")}
          </button>

          {showAdvanced && (
            <div className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <Input
                  size="sm"
                  label={t("create.entrypoint")}
                  value={entrypoint}
                  onChange={(event) => setEntrypoint(event.target.value)}
                />
                <Input
                  size="sm"
                  label={t("create.workingDir")}
                  value={workingDir}
                  placeholder="/srv/app"
                  onChange={(event) => setWorkingDir(event.target.value)}
                />
                <Input
                  size="sm"
                  label={t("create.user")}
                  value={user}
                  placeholder="1000:1000"
                  onChange={(event) => setUser(event.target.value)}
                />
                <Input
                  size="sm"
                  label={t("create.hostname")}
                  value={hostname}
                  onChange={(event) => setHostname(event.target.value)}
                />
                <Input
                  size="sm"
                  label={t("create.memory")}
                  value={memory}
                  placeholder="512m"
                  onChange={(event) => setMemory(event.target.value)}
                />
                <Input
                  size="sm"
                  label={t("create.memoryReservation")}
                  value={memoryReservation}
                  placeholder="128m"
                  onChange={(event) => setMemoryReservation(event.target.value)}
                />
                <Input
                  size="sm"
                  label={t("create.cpus")}
                  value={cpus}
                  placeholder="1.5"
                  onChange={(event) => setCpus(event.target.value)}
                />
                <Input
                  size="sm"
                  label={t("create.cpuset")}
                  value={cpuset}
                  placeholder="0-3"
                  onChange={(event) => setCpuset(event.target.value)}
                />
              </div>
              <Checkbox
                label={t("create.pullAlways")}
                checked={pullAlways}
                onChange={(event) => setPullAlways(event.target.checked)}
              />
              <Checkbox
                label={t("create.publishAll")}
                checked={publishAll}
                onChange={(event) => setPublishAll(event.target.checked)}
              />
              <Checkbox
                label={t("create.privileged")}
                description={t("create.privilegedHint")}
                checked={privileged}
                onChange={(event) => {
                  setPrivileged(event.target.checked);
                  setConfirmPrivileged(false);
                }}
              />
              {privileged && (
                <p
                  className="rounded-md border border-theme-status-warning/40 bg-theme-status-warning/10 px-3 py-2 text-xs text-theme-text-secondary"
                  data-testid="docker-create-privileged-warning"
                >
                  {t("create.privilegedWarning")}
                </p>
              )}
            </div>
          )}

          <section>
            <p className={SECTION_LABEL}>
              <span>{t("create.preview")}</span>
            </p>
            <pre
              className="overflow-x-auto whitespace-pre-wrap rounded-md border border-theme-border-primary bg-theme-bg-primary px-3 py-2 font-mono text-[11px] text-theme-text-secondary"
              data-testid="docker-create-preview"
            >
              {preview || (previewError ? previewError.message : t("create.previewPending"))}
            </pre>
            <p className="mt-1 text-[11px] text-theme-text-muted">{t("create.previewNote")}</p>
          </section>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-theme-border-primary pt-3">
          <Button variant="ghost" size="sm" onClick={requestClose} disabled={busy}>
            {t("close")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => void submit()}
            disabled={
              busy ||
              previewPending ||
              Boolean(previewError) ||
              !spec.image ||
              !spec.name ||
              Object.values(rowErrors).some(Boolean)
            }
            data-testid="docker-create-submit"
          >
            {busy ? t("create.creating") : confirmPrivileged ? t("create.confirmPrivileged") : t("create.submit")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** Container limits editor: only the fields Docker can change in place. */
function UpdateDialog({
  container,
  busy,
  onClose,
  onSubmit,
}: {
  container: DockerContainer;
  busy: boolean;
  onClose: () => void;
  onSubmit: (spec: ContainerUpdateSpec) => Promise<boolean>;
}) {
  const { t } = useTranslation("docker");
  const [restart, setRestart] = useState("");
  const [memory, setMemory] = useState("");
  const [memorySwap, setMemorySwap] = useState("");
  const [cpus, setCpus] = useState("");
  const [cpuset, setCpuset] = useState("");
  const [error, setError] = useState<DockerError | null>(null);

  const spec: ContainerUpdateSpec = {
    restart: restart || null,
    memory: memory.trim() || null,
    memorySwap: memorySwap.trim() || null,
    cpus: cpus.trim() || null,
    cpuset: cpuset.trim() || null,
  };
  const changed = Boolean(restart || memory.trim() || memorySwap.trim() || cpus.trim() || cpuset.trim());

  const submit = async () => {
    const ok = await onSubmit(spec);
    if (!ok) setError(useDockerStore.getState().error);
  };

  return (
    <Modal isOpen onClose={onClose} size="lg" labelledBy="docker-update-title">
      <div className="p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 id="docker-update-title" className="text-sm font-semibold text-theme-text-primary">
            {t("update.title", { name: container.name })}
          </h2>
          <IconButton icon={<CloseIcon size="sm" />} label={t("close")} variant="ghost" size="sm" onClick={onClose} />
        </div>
        <p className="text-[11px] text-theme-text-muted">{t("update.immutableNote")}</p>
        {error && (
          <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs" role="alert">
            <span className="font-mono uppercase text-theme-status-error mr-2">{t(`errorKind.${error.kind}`)}</span>
            <span className="text-theme-text-secondary break-words">{error.message}</span>
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <Select
            size="sm"
            label={t("update.restart")}
            value={restart}
            onChange={(event) => setRestart(event.target.value)}
            options={[
              { value: "", label: t("update.unchanged") },
              { value: "no", label: t("create.restartNo") },
              { value: "always", label: t("create.restartAlways") },
              { value: "unless-stopped", label: t("create.restartUnlessStopped") },
              { value: "on-failure", label: t("create.restartOnFailure") },
            ]}
          />
          <div />
          <Input size="sm" label={t("create.memory")} value={memory} placeholder="512m" onChange={(event) => setMemory(event.target.value)} />
          <Input size="sm" label={t("update.memorySwap")} value={memorySwap} placeholder="-1" onChange={(event) => setMemorySwap(event.target.value)} />
          <Input size="sm" label={t("create.cpus")} value={cpus} placeholder="1.5" onChange={(event) => setCpus(event.target.value)} />
          <Input size="sm" label={t("create.cpuset")} value={cpuset} placeholder="0-3" onChange={(event) => setCpuset(event.target.value)} />
        </div>
        <div className="flex justify-end gap-2 border-t border-theme-border-primary pt-3">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            {t("close")}
          </Button>
          <Button variant="primary" size="sm" disabled={busy || !changed} onClick={() => void submit()} data-testid="docker-update-submit">
            {t("update.submit")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function RenameDialog({
  container,
  busy,
  onClose,
  onSubmit,
}: {
  container: DockerContainer;
  busy: boolean;
  onClose: () => void;
  onSubmit: (name: string) => Promise<boolean>;
}) {
  const { t } = useTranslation("docker");
  const [name, setName] = useState(container.name);
  const [error, setError] = useState<DockerError | null>(null);

  return (
    <Modal isOpen onClose={onClose} size="md" labelledBy="docker-rename-title">
      <div className="p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 id="docker-rename-title" className="text-sm font-semibold text-theme-text-primary">
            {t("rename.title", { name: container.name })}
          </h2>
          <IconButton icon={<CloseIcon size="sm" />} label={t("close")} variant="ghost" size="sm" onClick={onClose} />
        </div>
        {error && (
          <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs" role="alert">
            <span className="font-mono uppercase text-theme-status-error mr-2">{t(`errorKind.${error.kind}`)}</span>
            <span className="text-theme-text-secondary break-words">{error.message}</span>
          </div>
        )}
        <Input
          size="sm"
          label={t("create.name")}
          value={name}
          onChange={(event) => setName(event.target.value)}
          helperText={t("create.nameHint")}
          data-testid="docker-rename-input"
        />
        <div className="flex justify-end gap-2 border-t border-theme-border-primary pt-3">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            {t("close")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={busy || !name.trim() || name.trim() === container.name}
            onClick={async () => {
              if (!(await onSubmit(name.trim()))) setError(useDockerStore.getState().error);
            }}
            data-testid="docker-rename-submit"
          >
            {t("rename.submit")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function VolumeCreateDialog({
  busy,
  onClose,
  onSubmit,
}: {
  busy: boolean;
  onClose: () => void;
  onSubmit: (name: string, driver: string | null, opts: EnvSpec[]) => Promise<boolean>;
}) {
  const { t } = useTranslation("docker");
  const [name, setName] = useState("");
  const [driver, setDriver] = useState("");
  const [opts, setOpts] = useState<EnvSpec[]>([]);
  const [error, setError] = useState<DockerError | null>(null);

  return (
    <Modal isOpen onClose={onClose} size="lg" labelledBy="docker-volume-create-title">
      <div className="p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 id="docker-volume-create-title" className="text-sm font-semibold text-theme-text-primary">
            {t("volumes.create")}
          </h2>
          <IconButton icon={<CloseIcon size="sm" />} label={t("close")} variant="ghost" size="sm" onClick={onClose} />
        </div>
        {error && (
          <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs" role="alert">
            <span className="font-mono uppercase text-theme-status-error mr-2">{t(`errorKind.${error.kind}`)}</span>
            <span className="text-theme-text-secondary break-words">{error.message}</span>
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <Input size="sm" label={t("volumes.name")} value={name} placeholder="app_data" onChange={(event) => setName(event.target.value)} />
          <Input size="sm" label={t("volumes.driver")} value={driver} placeholder="local" onChange={(event) => setDriver(event.target.value)} />
        </div>
        <KeyValueSection
          title={t("volumes.options")}
          addLabel={t("create.addEnv")}
          emptyLabel={t("volumes.optionsEmpty")}
          keyPlaceholder="type"
          valuePlaceholder="nfs"
          rows={opts}
          onChange={setOpts}
        />
        <div className="flex justify-end gap-2 border-t border-theme-border-primary pt-3">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            {t("close")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={busy || !name.trim()}
            onClick={async () => {
              const ok = await onSubmit(name.trim(), driver.trim() || null, opts);
              if (!ok) setError(useDockerStore.getState().error);
            }}
            data-testid="docker-volume-create-submit"
          >
            {t("volumes.create")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function NetworkCreateDialog({
  busy,
  onClose,
  onSubmit,
}: {
  busy: boolean;
  onClose: () => void;
  onSubmit: (spec: NetworkCreateSpec) => Promise<boolean>;
}) {
  const { t } = useTranslation("docker");
  const [name, setName] = useState("");
  const [driver, setDriver] = useState("bridge");
  const [subnet, setSubnet] = useState("");
  const [gateway, setGateway] = useState("");
  const [ipRange, setIpRange] = useState("");
  const [internal, setInternal] = useState(false);
  const [attachable, setAttachable] = useState(false);
  const [ipv6, setIpv6] = useState(false);
  const [error, setError] = useState<DockerError | null>(null);

  const spec: NetworkCreateSpec = {
    name: name.trim(),
    driver,
    subnet: subnet.trim() || null,
    gateway: gateway.trim() || null,
    ipRange: ipRange.trim() || null,
    internal,
    attachable,
    ipv6,
    labels: [],
  };

  return (
    <Modal isOpen onClose={onClose} size="lg" labelledBy="docker-network-create-title">
      <div className="p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 id="docker-network-create-title" className="text-sm font-semibold text-theme-text-primary">
            {t("networks.create")}
          </h2>
          <IconButton icon={<CloseIcon size="sm" />} label={t("close")} variant="ghost" size="sm" onClick={onClose} />
        </div>
        {error && (
          <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs" role="alert">
            <span className="font-mono uppercase text-theme-status-error mr-2">{t(`errorKind.${error.kind}`)}</span>
            <span className="text-theme-text-secondary break-words">{error.message}</span>
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <Input size="sm" label={t("networks.name")} value={name} placeholder="app_net" onChange={(event) => setName(event.target.value)} />
          <Select
            size="sm"
            label={t("networks.driver")}
            value={driver}
            onChange={(event) => setDriver(event.target.value)}
            options={["bridge", "overlay", "macvlan", "ipvlan", "none"].map((value) => ({ value, label: value }))}
          />
          <Input size="sm" label={t("networks.subnet")} value={subnet} placeholder="172.28.0.0/16" onChange={(event) => setSubnet(event.target.value)} />
          <Input size="sm" label={t("networks.gateway")} value={gateway} placeholder="172.28.0.1" onChange={(event) => setGateway(event.target.value)} />
          <Input size="sm" label={t("networks.ipRange")} value={ipRange} placeholder="172.28.5.0/24" onChange={(event) => setIpRange(event.target.value)} />
        </div>
        <div className="flex flex-wrap gap-4">
          <Checkbox label={t("networks.internal")} checked={internal} onChange={(event) => setInternal(event.target.checked)} />
          <Checkbox label={t("networks.attachable")} checked={attachable} onChange={(event) => setAttachable(event.target.checked)} />
          <Checkbox label={t("networks.ipv6")} checked={ipv6} onChange={(event) => setIpv6(event.target.checked)} />
        </div>
        <div className="flex justify-end gap-2 border-t border-theme-border-primary pt-3">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            {t("close")}
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={busy || !name.trim()}
            onClick={async () => {
              const ok = await onSubmit(spec);
              if (!ok) setError(useDockerStore.getState().error);
            }}
            data-testid="docker-network-create-submit"
          >
            {t("networks.create")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** Pull an image with live progress; ownership follows the stream session. */
function PullDialog({ distro, onClose }: { distro: string; onClose: () => void }) {
  const { t } = useTranslation("docker");
  const [image, setImage] = useState("");
  const [command, setCommand] = useState("");
  const { lines, push, flush, clear } = useBatchedLines(500, 80);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<DockerError | null>(null);
  const [done, setDone] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const sessionRef = useRef(0);

  useEffect(() => () => {
    if (sessionRef.current) {
      void dockerService.stopPull(distro, sessionRef.current).catch(() => undefined);
      sessionRef.current = 0;
    }
  }, [distro]);

  const start = async () => {
    const target = image.trim();
    if (!target || running) return;
    const session = nextStatsSession();
    sessionRef.current = session;
    setCommand(`docker pull ${target}`);
    clear();
    setError(null);
    setDone(false);
    setCancelled(false);
    setRunning(true);
    try {
      await dockerService.startPull(distro, target, session, (event: PullEvent) => {
        // Errors after a user cancel come from the killed process, not from a
        // failed pull: the cancel owns the outcome and must win the state race.
        if (sessionRef.current !== session) return;
        if (event.type === "line") {
          push(event.data);
        } else if (event.type === "error") {
          sessionRef.current = 0;
          flush();
          setError(event.data);
          setRunning(false);
        } else {
          sessionRef.current = 0;
          flush();
          setDone(true);
          setRunning(false);
          void useDockerStore.getState().refresh({ silent: true, scope: "images" });
        }
      });
    } catch (raw) {
      if (sessionRef.current !== session) return;
      sessionRef.current = 0;
      setError(normalizeDockerError(raw));
      setRunning(false);
    }
  };

  const cancel = async () => {
    const session = sessionRef.current;
    if (!session) return;
    sessionRef.current = 0;
    flush();
    setRunning(false);
    setCancelled(true);
    await dockerService.stopPull(distro, session).catch(() => undefined);
    // A cancelled pull can still have downloaded some layers / created a
    // partial image entry; refresh what is actually there.
    void useDockerStore.getState().refresh({ silent: true, scope: "images" });
  };

  return (
    <Modal isOpen onClose={onClose} size="lg" labelledBy="docker-pull-title">
      <div className="p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 id="docker-pull-title" className="text-sm font-semibold text-theme-text-primary">
            {t("images.pull")}
          </h2>
          <IconButton icon={<CloseIcon size="sm" />} label={t("close")} variant="ghost" size="sm" onClick={onClose} />
        </div>
        <div className="flex items-end gap-2">
          <Input
            size="sm"
            className="flex-1"
            label={t("pull.image")}
            value={image}
            placeholder="nginx:1.27"
            disabled={running}
            onChange={(event) => setImage(event.target.value)}
            data-testid="docker-pull-image"
          />
          <Button
            variant="primary"
            size="sm"
            disabled={running || !image.trim()}
            onClick={() => void start()}
            data-testid="docker-pull-start"
          >
            {t("pull.start")}
          </Button>
          {running && (
            <Button
              variant="secondary"
              size="sm"
              icon={<StopIcon size="sm" />}
              onClick={() => void cancel()}
              data-testid="docker-pull-cancel"
            >
              {t("task.interrupt")}
            </Button>
          )}
        </div>
        {command && (
          <div className="space-y-1">
            <p className="data-label">{t("task.command")}</p>
            <pre
              className="overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-theme-border-primary bg-theme-bg-primary px-3 py-2 font-mono text-[11px] text-theme-text-primary"
              data-testid="docker-pull-command"
            >
              {`$ ${command}`}
            </pre>
          </div>
        )}
        {error && (
          <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs" role="alert">
            <span className="font-mono uppercase text-theme-status-error mr-2">{t(`errorKind.${error.kind}`)}</span>
            <span className="text-theme-text-secondary break-words">{error.message}</span>
          </div>
        )}
        {done && !error && (
          <p className="text-xs text-theme-status-success" data-testid="docker-pull-done">
            {t("pull.done")}
          </p>
        )}
        {cancelled && !error && !done && (
          <p className="text-xs text-theme-status-warning" data-testid="docker-pull-cancelled">
            {t("task.interrupted")}
          </p>
        )}
        <pre className="max-h-[45vh] overflow-auto whitespace-pre-wrap break-all rounded-md border border-theme-border-primary bg-theme-bg-primary px-3 py-2 font-mono text-[11px] text-theme-text-secondary" data-testid="docker-pull-output">
          {lines.join("\n") || (running ? t("pull.waiting") : "")}
        </pre>
      </div>
    </Modal>
  );
}

/** Two-column repeatable key/value rows (env vars and labels share the shape). */
function KeyValueSection({
  title,
  addLabel,
  emptyLabel,
  note,
  keyPlaceholder,
  valuePlaceholder,
  rows,
  onChange,
}: {
  title: string;
  addLabel: string;
  emptyLabel: string;
  note?: string;
  keyPlaceholder: string;
  valuePlaceholder: string;
  rows: EnvSpec[];
  onChange: (rows: EnvSpec[]) => void;
}) {
  const { t } = useTranslation("docker");
  return (
    <section>
      <p className={SECTION_LABEL}>
        <span>{title}</span>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onChange([...rows, { key: "", value: "" }])}
        >
          {addLabel}
        </Button>
      </p>
      {rows.length === 0 ? (
        <p className="text-xs text-theme-text-muted">{emptyLabel}</p>
      ) : (
        <div className="space-y-2">
          {rows.map((row, index) => (
            <div key={index} className="flex items-end gap-2">
              <Input
                size="sm"
                className="min-w-0 flex-1"
                value={row.key}
                placeholder={keyPlaceholder}
                onChange={(event) => onChange(patchRow(rows, index, { key: event.target.value }))}
              />
              <Input
                size="sm"
                className="min-w-0 flex-1"
                value={row.value}
                placeholder={valuePlaceholder}
                onChange={(event) => onChange(patchRow(rows, index, { value: event.target.value }))}
              />
              <IconButton
                icon={<TrashIcon size="sm" />}
                label={t("create.removeRow")}
                variant="ghost"
                size="sm"
                onClick={() => onChange(rows.filter((_, i) => i !== index))}
              />
            </div>
          ))}
        </div>
      )}
      {note && <p className="mt-1 text-[11px] text-theme-text-muted">{note}</p>}
    </section>
  );
}


/**
 * What to run inside the distribution so the engine becomes reachable. The
 * remote-desktop flow does the same thing for xrdp: explain, hand over the
 * commands and a terminal, and never run anything privileged from the app.
 */
function SetupCommands({
  distro,
  distroId,
  kind,
}: {
  distro: string;
  distroId?: string;
  kind: string;
}) {
  const { t } = useTranslation("docker");
  const [copied, setCopied] = useState(false);
  const [terminalFailed, setTerminalFailed] = useState(false);
  const commands = setupCommandsFor(kind);

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(commands);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // No clipboard permission in this webview: the block can still be
      // selected by hand.
      setCopied(false);
    }
  }, [commands]);

  const openTerminal = useCallback(async () => {
    try {
      setTerminalFailed(false);
      await wslService.openTerminal(distro, distroId);
    } catch {
      setTerminalFailed(true);
    }
  }, [distro, distroId]);

  return (
    <div className="mt-4" data-testid="docker-setup">
      <p className="text-[11px] font-mono uppercase tracking-wider text-theme-text-muted">
        {t("setup.commands")}
      </p>
      <pre className="mt-1 overflow-x-auto whitespace-pre rounded-md border border-theme-border-primary bg-theme-bg-primary px-3 py-2 font-mono text-[11px] text-theme-text-secondary">
        {commands}
      </pre>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void copy()}
          icon={copied ? <CheckIcon size="sm" /> : <CopyIcon size="sm" />}
          data-testid="docker-setup-copy"
        >
          {copied ? t("setup.copied") : t("setup.copy")}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => void openTerminal()}
          icon={<TerminalIcon size="sm" />}
          data-testid="docker-setup-terminal"
        >
          {t("setup.openTerminal", { distro })}
        </Button>
        <a
          href={DOCKER_DOCS_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-1 text-xs text-theme-accent-primary hover:underline"
          data-testid="docker-setup-docs"
        >
          {t("setup.docs")}
          <ExternalLinkIcon size="sm" />
        </a>
      </div>
      {terminalFailed && (
        <p className="mt-2 text-xs text-theme-status-warning break-words">
          {t("setup.terminalFailed")}
        </p>
      )}
    </div>
  );
}

export function DockerPage() {
  const { t, i18n } = useTranslation("docker");
  const distributions = useDistroStore((s) => s.distributions);
  const distroListLoading = useDistroStore((s) => s.isLoading);
  const notifications = useNotificationStore((s) => s.notifications);
  const removeNotification = useNotificationStore((s) => s.removeNotification);

  const distro = useDockerStore((s) => s.distro);
  const engine = useDockerStore((s) => s.engine);
  const tab = useDockerStore((s) => s.tab);
  const containers = useDockerStore((s) => s.containers);
  const images = useDockerStore((s) => s.images);
  const volumes = useDockerStore((s) => s.volumes);
  const networks = useDockerStore((s) => s.networks);
  const loading = useDockerStore((s) => s.loading);
  const error = useDockerStore((s) => s.error);
  const snapshotErrors = useDockerStore((s) => s.snapshotErrors);
  const pendingAction = useDockerStore((s) => s.pendingAction);
  const setTab = useDockerStore((s) => s.setTab);
  const selectDistro = useDockerStore((s) => s.selectDistro);
  const refresh = useDockerStore((s) => s.refresh);
  const clearError = useDockerStore((s) => s.clearError);
  const containerAction = useDockerStore((s) => s.containerAction);
  const updateContainer = useDockerStore((s) => s.updateContainer);
  const renameContainer = useDockerStore((s) => s.renameContainer);
  const createNetwork = useDockerStore((s) => s.createNetwork);
  const compose = useDockerStore((s) => s.compose);
  const savedComposeProjects = useDockerStore((s) => s.composeProjects);
  const composeSave = useDockerStore((s) => s.composeSave);
  const composeDelete = useDockerStore((s) => s.composeDelete);
  const containerBatchAction = useDockerStore((s) => s.containerBatchAction);
  const removeImage = useDockerStore((s) => s.removeImage);
  const removeVolume = useDockerStore((s) => s.removeVolume);
  const removeNetwork = useDockerStore((s) => s.removeNetwork);

  const taskRunning = useDockerTaskRunning();
  const statsError = useDockerStatsStore((s) => s.error);

  const runningDistros = useMemo(
    () => distributions.filter((d) => d.state === "Running").map((d) => d.name),
    [distributions],
  );

  // Registry id when the app knows it, so opening a terminal targets this
  // distribution even if another one shares its name.
  const distroId = useMemo(
    () => distributions.find((d) => d.name === distro)?.id,
    [distributions, distro],
  );

  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [updateTarget, setUpdateTarget] = useState<DockerContainer | null>(null);
  const [renameTarget, setRenameTarget] = useState<DockerContainer | null>(null);
  const [volumeCreateOpen, setVolumeCreateOpen] = useState(false);
  const [networkCreateOpen, setNetworkCreateOpen] = useState(false);
  const [pullOpen, setPullOpen] = useState(false);
  const [logsTarget, setLogsTarget] = useState<{ distro: string; container: DockerContainer } | null>(
    null,
  );
  const [logsTail, setLogsTail] = useState(200);
  const [containerView, setContainerView] = useState<"cards" | "list">("cards");
  const [containerSearch, setContainerSearch] = useState("");
  const [containerFilter, setContainerFilter] = useState<"all" | "running" | "stopped">("all");
  const [containerSort, setContainerSort] = useState<ContainerSortState>({
    key: "name",
    direction: "asc",
  });
  const [containerGroupByCompose, setContainerGroupByCompose] = useState(false);
  const [selectedContainerIds, setSelectedContainerIds] = useState<Set<string>>(new Set());
  const [detailTarget, setDetailTarget] = useState<DockerContainer | null>(null);
  const [eventsConnected, setEventsConnected] = useState(false);
  const [eventsRetry, setEventsRetry] = useState(0);
  // Follows Settings locale and window visibility; see useWindowVisible.
  const windowVisible = useWindowVisible();
  /** Last time a background refresh was requested; collapses focus/visibility bursts. */
  const lastSilentRefreshAt = useRef(0);

  const distroRunning = distro !== null && runningDistros.includes(distro);

  // Subscribe only to the values the active sort actually reads. Returning a
  // compact string keeps the selector equality cheap while still re-sorting when
  // a CPU/memory/network/PIDs sample changes; string sorts stay subscription-free.
  const sortSignature = useDockerStatsStore((state) => {
    if (
      containerSort.key !== "cpu" &&
      containerSort.key !== "memory" &&
      containerSort.key !== "network" &&
      containerSort.key !== "pids"
    ) {
      return "";
    }
    return containers
      .map((container) => {
        const sample =
          (Object.prototype.hasOwnProperty.call(state.samples, container.id)
            ? state.samples[container.id]
            : undefined) ??
          (Object.prototype.hasOwnProperty.call(state.samples, container.name)
            ? state.samples[container.name]
            : undefined);
        switch (containerSort.key) {
          case "cpu":
            return sample?.cpuPercent ?? 0;
          case "memory":
            return sample?.memoryUsed ?? 0;
          case "network":
            return (sample?.networkRx ?? 0) + (sample?.networkTx ?? 0);
          case "pids":
            return sample?.pids ?? 0;
          default:
            return 0;
        }
      })
      .join("|");
  });

  const visibleContainers = useMemo(() => {
    const query = containerSearch.trim().toLowerCase();
    const active = (container: DockerContainer) =>
      container.running ||
      container.state === "paused" ||
      container.state === "restarting";
    const filtered = containers.filter((container) => {
      if (containerFilter === "running" && !active(container)) return false;
      if (containerFilter === "stopped" && active(container)) return false;
      if (!query) return true;
      return [
        container.name,
        container.image,
        container.id,
        container.composeProject,
        container.composeService,
      ]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(query));
    });
    const samples = useDockerStatsStore.getState().samples;
    const statsOf = (container: DockerContainer) =>
      Object.prototype.hasOwnProperty.call(samples, container.id)
        ? samples[container.id]
        : Object.prototype.hasOwnProperty.call(samples, container.name)
          ? samples[container.name]
          : undefined;
    const direction = containerSort.direction === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
      let comparison = 0;
      switch (containerSort.key) {
        case "name":
          comparison = a.name.localeCompare(b.name, i18n.language);
          break;
        case "image":
          comparison = a.image.localeCompare(b.image, i18n.language);
          break;
        case "state":
          comparison = a.state.localeCompare(b.state, i18n.language);
          break;
        case "cpu":
          comparison = (statsOf(a)?.cpuPercent ?? 0) - (statsOf(b)?.cpuPercent ?? 0);
          break;
        case "memory":
          comparison = (statsOf(a)?.memoryUsed ?? 0) - (statsOf(b)?.memoryUsed ?? 0);
          break;
        case "network": {
          const aStats = statsOf(a);
          const bStats = statsOf(b);
          const aNet = (aStats?.networkRx ?? 0) + (aStats?.networkTx ?? 0);
          const bNet = (bStats?.networkRx ?? 0) + (bStats?.networkTx ?? 0);
          comparison = aNet - bNet;
          break;
        }
        case "pids":
          comparison = (statsOf(a)?.pids ?? 0) - (statsOf(b)?.pids ?? 0);
          break;
      }
      return comparison * direction;
    });
  }, [
    containers,
    containerSearch,
    containerFilter,
    containerSort,
    sortSignature,
    i18n.language,
  ]);

  // Keep multi-select bounded to containers that still exist after a refresh.
  useEffect(() => {
    setSelectedContainerIds((previous) => {
      if (previous.size === 0) return previous;
      const live = new Set(containers.map((container) => container.id));
      const next = new Set([...previous].filter((id) => live.has(id)));
      return next.size === previous.size ? previous : next;
    });
  }, [containers]);

  // Search, batch selection and an open details dialog belong to the current
  // distribution/tab; never carry them over to another context.
  useEffect(() => {
    setSelectedContainerIds(new Set());
    setContainerSearch("");
    setContainerFilter("all");
    setDetailTarget(null);
  }, [distro, tab]);

  // Closing the Docker page must not leave a task dialog/controller alive in
  // the webview; the backend also stops every stream on window close.
  useEffect(() => () => void cancelDockerTask(), []);

  // Without an explicit request (a window opened without a target) fall back to
  // the first running distribution. An explicit choice is never replaced.
  useEffect(() => {
    if (distro) return;
    if (distroListLoading || runningDistros.length === 0) return;
    selectDistro(runningDistros[0]);
  }, [distro, distroListLoading, runningDistros, selectDistro]);

  // Load the engine and lists only while the selected distribution is running;
  // `wsl -d` would otherwise start a stopped distribution.
  useEffect(() => {
    if (!distro || !distroRunning) return;
    void refresh();
  }, [distro, distroRunning, refresh]);

  // Pause background work while the window is hidden (minimised / closed to
  // tray): stats and periodic refreshes stop and resume when it is shown.
  // Showing the window refreshes the distro list first, so a distro that was
  // stopped while hidden is not poked with a (failing) snapshot request.
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      if (!useDockerStore.getState().distro) return;
      void useDistroStore
        .getState()
        .fetchDistros(true)
        .then(() => {
          const latest = useDockerStore.getState();
          const running = latest.distro
            ? useDistroStore
                .getState()
                .distributions.some((d) => d.state === "Running" && d.name === latest.distro)
            : false;
          if (running && Date.now() - lastSilentRefreshAt.current >= 3000) {
            lastSilentRefreshAt.current = Date.now();
            void latest.refresh({ silent: true });
          }
        })
        .catch(() => undefined);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  // A silent periodic refresh keeps container state and counts accurate when containers
  // change outside the app. It skips the `loading` flag, so buttons stay enabled and no
  // spinner flickers. Regaining focus refreshes at once; becoming visible is handled by
  // the visibility effect above, which refreshes the distro list first.
  //
  // The rate comes from Settings → Polling and adapts *around* it — quicker while
  // containers are running, much slower with no engine to read — instead of carrying its
  // own numbers that the setting could not reach. Only scheduled while the selected distro
  // is running: a refresh against a stopped distro would either start it or surface a
  // pointless "not running" error.
  const hasRunningContainers = containers.some((container) => container.running);
  const dockerIntervalMs = useSettingsStore((state) => state.settings.pollingIntervals.docker);
  const pollingEnabled = useSettingsStore((state) => state.settings.pollingEnabled);
  const tabScope: DockerSnapshotScope =
    tab === "containers" || tab === "stacks"
      ? "containers"
      : tab === "images"
        ? "images"
        : tab === "volumes"
          ? "volumes"
          : tab === "networks"
            ? "networks"
            : "engine";
  const refreshIntervalMs = dockerRefreshIntervalMs({
    baseMs: dockerIntervalMs,
    pollingEnabled,
    engineKnown: engine !== null,
    engineAvailable: engine?.available ?? false,
    engineErrorKind: engine?.error?.kind,
    hasRunningContainers,
    eventsConnected,
  });

  // Docker-native `docker events --format '{{json .}}'`: changes on the host
  // arrive immediately, so the timer below becomes only a slow safety poll.
  // The stream is tied to the visible window and stops whenever the Docker
  // window is hidden; polling then takes over again.
  useEffect(() => {
    if (!distro || !distroRunning || !windowVisible || !engine?.available) {
      setEventsConnected(false);
      return;
    }
    let disposed = false;
    let ended = false;
    const session = nextStatsSession();
    let timer: number | null = null;
    let retry: number | null = null;
    const scheduleRetry = () => {
      if (disposed || retry !== null) return;
      retry = window.setTimeout(() => {
        retry = null;
        if (!disposed) setEventsRetry((count) => count + 1);
      }, 5000);
    };
    const scheduleRefresh = () => {
      if (disposed || timer !== null) return;
      timer = window.setTimeout(() => {
        timer = null;
        if (disposed || document.visibilityState !== "visible") return;
        const state = useDockerStore.getState();
        if (state.refreshInFlightToken !== 0) {
          // A snapshot that started before this event may not contain it; try
          // again once that request has settled, coalescing the burst.
          scheduleRefresh();
          return;
        }
        // A full snapshot keeps every tab badge correct; events are coalesced
        // over 600 ms so compose starts do not trigger a burst of snapshots.
        void state.refresh({ silent: true });
      }, 600);
    };
    setEventsConnected(false);
    dockerService
      .startEvents(distro, session, (event) => {
        if (disposed) return;
        if (event.type === "event") {
          scheduleRefresh();
        } else {
          // The daemon may have been restarted (or the distro stopped); refresh
          // the distro list now and reconnect after a short delay while the
          // normal polling fallback keeps the page current.
          ended = true;
          setEventsConnected(false);
          void useDistroStore.getState().fetchDistros(true).catch(() => undefined);
          // Re-read the engine state cheaply: if the daemon went away, this
          // switches the page to the fast daemon-unavailable retry interval.
          void useDockerStore.getState().refresh({ silent: true, scope: "engine" });
          scheduleRetry();
        }
      })
      .then(() => {
        if (!disposed && !ended) {
          setEventsConnected(true);
          // Events that happened between the initial snapshot and this stream
          // subscription (or while reconnecting) must not wait for the safety
          // poll. scheduleRefresh also catches them up once.
          scheduleRefresh();
        }
      })
      .catch(() => {
        if (!disposed) {
          ended = true;
          setEventsConnected(false);
          scheduleRetry();
        }
      });
    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
      if (retry !== null) window.clearTimeout(retry);
      void dockerService.stopEvents(distro, session).catch(() => undefined);
      setEventsConnected(false);
    };
  }, [distro, distroRunning, windowVisible, engine?.available, eventsRetry]);

  useEffect(() => {
    if (!distro || !distroRunning || !windowVisible) return;
    const refreshScoped = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastSilentRefreshAt.current < 3000) return;
      lastSilentRefreshAt.current = now;
      void useDockerStore.getState().refresh({ silent: true, scope: tabScope });
    };
    // Focus / visibility needs every badge current; the timer only needs the
    // tab the user is looking at. Both skip when the window is hidden.
    const refreshOnFocus = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastSilentRefreshAt.current < 3000) return;
      lastSilentRefreshAt.current = now;
      void useDockerStore.getState().refresh({ silent: true });
    };
    // With automatic refresh off the timer is gone but the focus listener is not: the
    // switch means "do not poll", not "do not update".
    const timer =
      refreshIntervalMs === null
        ? null
        : window.setInterval(refreshScoped, refreshIntervalMs);
    window.addEventListener("focus", refreshOnFocus);
    return () => {
      if (timer !== null) window.clearInterval(timer);
      window.removeEventListener("focus", refreshOnFocus);
    };
  }, [distro, distroRunning, windowVisible, refreshIntervalMs, tabScope]);

  // Switching tabs should show that tab's data immediately; the last full
  // snapshot may be up to one safety-poll old. Only the newly visible list is
  // parsed, not all four.
  const previousTab = useRef(tab);
  useEffect(() => {
    if (previousTab.current === tab) return;
    previousTab.current = tab;
    if (!distro || !distroRunning || !windowVisible) return;
    void useDockerStore.getState().refresh({ silent: true, scope: tabScope });
  }, [tab, distro, distroRunning, windowVisible, tabScope]);

  // A dialog opened against the previous distro must not stay open after the
  // selection changes; the resources it names belong to another engine.
  useEffect(() => {
    // A task belongs to the distro it was started on; never let it keep
    // running (or report back into this dialog) after the selection changes.
    void cancelDockerTask();
    setConfirm(null);
    setCreateOpen(false);
    setUpdateTarget(null);
    setRenameTarget(null);
    setVolumeCreateOpen(false);
    setNetworkCreateOpen(false);
    setPullOpen(false);
    setLogsTarget(null);
    useDockerStatsStore.getState().reset();
  }, [distro]);

  // Live CPU / memory samples come from one long-lived `docker stats` stream
  // per distro: Docker pushes about one sample per second, so nothing is
  // polled. The stream stops when the tab changes, the window is hidden,
  // nothing is running, the distro changes, or the Docker window closes
  // (Rust kills the process).
  const statsDistro =
    distro &&
    distroRunning &&
    windowVisible &&
    engine?.available &&
    tab === "containers" &&
    hasRunningContainers
      ? distro
      : null;

  useEffect(() => {
    if (!statsDistro) return;
    let disposed = false;
    // Session ids tie a stop to exactly the start it cancels: if the spawn of
    // an earlier start finishes after its stop arrived, the Rust side discards
    // it instead of letting it replace the current stream.
    const session = nextStatsSession();
    // `docker stats` emits one line per container in a burst each second;
    // coalesce a burst into a single state update (and therefore a single
    // render) instead of one render per container per second.
    const pending = new Map<string, DockerContainerStats>();
    let flushTimer: number | null = null;
    const flush = () => {
      flushTimer = null;
      if (disposed || pending.size === 0) return;
      const batch = Array.from(pending.values());
      pending.clear();
      // A dedicated store means only the container cards whose sample changed
      // re-render, not the whole Docker page on every stats tick.
      useDockerStatsStore.getState().addSamples(batch);
    };
    const onEvent = (event: StatsEvent) => {
      if (disposed) return;
      if (event.type === "error") {
        // The stream died before its first sample; show why instead of
        // silently keeping stale numbers.
        useDockerStatsStore.getState().setError(event.data);
        return;
      }
      useDockerStatsStore.getState().setError(null);
      pending.set(event.data.id, event.data);
      if (flushTimer === null) {
        flushTimer = window.setTimeout(flush, 150);
      }
    };

    useDockerStatsStore.getState().setError(null);
    dockerService.startStats(statsDistro, session, onEvent).catch((error) => {
      // Stats are supplementary; keep showing the last successful sample.
      if (!disposed) console.error("[docker] stats stream failed", error);
    });
    return () => {
      disposed = true;
      if (flushTimer !== null) window.clearTimeout(flushTimer);
      void dockerService.stopStats(statsDistro, session).catch(() => undefined);
    };
  }, [statsDistro]);

  // Drop cached samples of containers that are no longer running, so a
  // restarted container never flashes its pre-stop CPU/memory numbers and the
  // map cannot grow unbounded.
  useEffect(() => {
    const live = new Set<string>();
    for (const container of containers) {
      if (container.running) {
        live.add(container.id);
        live.add(container.name);
      }
    }
    useDockerStatsStore.getState().retain(live);
  }, [containers]);

  const busy = loading || Boolean(pendingAction) || taskRunning;
  const distroUnavailable = distroRunning && engine !== null && !engine.available;
  const distroNotRunning = distro !== null && !distroRunning && !distroListLoading;

  const engineBadge = useMemo(() => {
    if (!distro) {
      return { dot: "status-dot status-dot-stopped", label: t("engine.noDistro") };
    }
    if (!distroRunning) {
      return { dot: "status-dot status-dot-stopped", label: t("errorKind.distroNotRunning") };
    }
    if (!engine) {
      return { dot: "status-dot status-dot-warning animate-pulse", label: t("engine.checking") };
    }
    if (engine.available) {
      return {
        dot: "status-dot status-dot-running",
        label: t("engine.connected", { version: engine.serverVersion ?? "?" }),
      };
    }
    return {
      dot: "status-dot status-dot-error",
      label: t(`errorKind.${engine.error?.kind ?? "commandFailed"}`),
    };
  }, [distro, distroRunning, engine, t]);

  const openLogs = useCallback((container: DockerContainer) => {
    const current = useDockerStore.getState().distro;
    if (!current) return;
    setLogsTarget({ distro: current, container });
  }, []);

  const askConfirm = useCallback((targetDistro: string, state: Omit<ConfirmState, "distro">) => {
    if (!targetDistro || useDockerStore.getState().distro !== targetDistro) return;
    setConfirm({ ...state, distro: targetDistro });
  }, []);

  const doContainerAction = useCallback(
    async (targetDistro: string, container: DockerContainer, action: ContainerActionName) => {
      await containerAction(targetDistro, container.id, action);
    },
    [containerAction],
  );

  const confirmContainerAction = useCallback(
    (targetDistro: string, container: DockerContainer, action: ContainerActionName) => {
      if (action === "remove") {
        askConfirm(targetDistro, {
          title: t("containers.deleteTitle"),
          message: t("containers.deleteMessage", { name: container.name }),
          confirmLabel: t("action.delete"),
          danger: true,
          onConfirm: (dialogDistro) => {
            setConfirm(null);
            void doContainerAction(dialogDistro, container, "remove");
          },
        });
        return;
      }
      void doContainerAction(targetDistro, container, action);
    },
    [askConfirm, doContainerAction, t],
  );

  const actionLabel = useCallback(
    (action: ContainerActionName): string => {
      if (action === "remove") return t("action.delete");
      if (action === "pause") return t("containerList.pause");
      return t(`action.${action}`);
    },
    [t],
  );

  const confirmBatchAction = useCallback(
    (action: ContainerActionName) => {
      const targetDistro = useDockerStore.getState().distro;
      if (!targetDistro || selectedContainerIds.size === 0) return;
      const ids = [...selectedContainerIds];
      const label = actionLabel(action);
      askConfirm(targetDistro, {
        title: t("containerList.batchConfirmTitle", { action: label, count: ids.length }),
        message: t("containerList.batchConfirmMessage", { action: label, count: ids.length }),
        confirmLabel: t("containerList.batchConfirm"),
        danger: action === "remove" || action === "stop",
        onConfirm: (dialogDistro) => {
          setConfirm(null);
          void (async () => {
            const result = await containerBatchAction(dialogDistro, ids, action);
            if (!result) return;
            const { succeeded, failed } = result;
            useNotificationStore.getState().addNotification({
              type: failed === 0 ? "success" : "warning",
              title:
                failed === 0
                  ? t("containerList.batchSuccess", { succeeded })
                  : t("containerList.batchDone", { succeeded, failed }),
              message: t("containerList.batchMessage", { action: label }),
            });
            if (failed === 0) {
              setSelectedContainerIds((current) => {
                const next = new Set(current);
                for (const id of ids) next.delete(id);
                return next;
              });
            }
          })();
        },
      });
    },
    [actionLabel, askConfirm, containerBatchAction, selectedContainerIds, t],
  );

  const runComposeAction = useCallback(
    async (
      targetDistro: string,
      project: string,
      action: ComposeActionName,
      legacy: boolean,
      removeVolumes = false,
    ): Promise<boolean> => {
      if (useDockerStore.getState().distro !== targetDistro) return false;
      const outcome = await startDockerTask({
        title: t("task.composeTitle", { project }),
        distro: targetDistro,
        run: (session, onEvent) =>
          dockerService.startComposeAction(
            targetDistro,
            project,
            action,
            legacy,
            removeVolumes,
            session,
            onEvent,
          ),
      });
      // Even a cancelled `up` can have created some containers; refresh so the
      // lists reflect whatever actually happened.
      if (outcome !== "failed" && useDockerStore.getState().distro === targetDistro) {
        await useDockerStore.getState().refresh();
      }
      return outcome === "done";
    },
    [t],
  );

  const submitCreate = useCallback(
    async (spec: ContainerCreateSpec, newNetworks: string[]): Promise<boolean | "handled"> => {
      const target = useDockerStore.getState().distro;
      if (!target || target !== distro) return false;
      // A newly added network must exist before `docker run` can attach to it.
      for (const name of newNetworks) {
        const created = await createNetwork(target, {
          name,
          driver: null,
          subnet: null,
          gateway: null,
          ipRange: null,
          internal: false,
          attachable: false,
          ipv6: false,
          labels: [],
        });
        if (!created) return false;
      }
      // Show the exact same rendered argv in the task dialog even if the
      // backend rejects the request before it can emit its Command event.
      let command = "";
      try {
        command = await dockerService.previewContainer(spec);
      } catch {
        // The streaming start below reports the validation failure.
      }
      const outcome = await startDockerTask({
        title: t("create.title"),
        command,
        distro: target,
        run: (session, onEvent) =>
          dockerService.startContainerCreate(target, spec, session, onEvent),
      });
      if (outcome !== "failed" && useDockerStore.getState().distro === target) {
        await useDockerStore.getState().refresh();
      }
      // Failures are already shown in the task dialog (including validation
      // and user interruption), so the form must not replace them with a
      // misleading generic error.
      return outcome === "done" ? true : "handled";
    },
    [createNetwork, distro, t],
  );

  const runPruneImages = useCallback(
    async (targetDistro: string) => {
      if (useDockerStore.getState().distro !== targetDistro) return;
      const outcome = await startDockerTask({
        title: t("images.prune"),
        command: "docker image prune -f",
        distro: targetDistro,
        run: (session, onEvent) =>
          dockerService.startPruneImages(targetDistro, session, onEvent),
      });
      if (outcome !== "failed" && useDockerStore.getState().distro === targetDistro) {
        await useDockerStore.getState().refresh();
      }
    },
    [t],
  );

  const runPruneVolumes = useCallback(
    async (targetDistro: string) => {
      if (useDockerStore.getState().distro !== targetDistro) return;
      const outcome = await startDockerTask({
        title: t("volumes.prune"),
        command: "docker volume prune -f",
        distro: targetDistro,
        run: (session, onEvent) =>
          dockerService.startPruneVolumes(targetDistro, session, onEvent),
      });
      if (outcome !== "failed" && useDockerStore.getState().distro === targetDistro) {
        await useDockerStore.getState().refresh();
      }
    },
    [t],
  );

  const composeProjects = useMemo(() => {
    // The badge counts the stacks the tab will show, and a saved definition that
    // was never started is one of them.
    const projects = new Set<string>(savedComposeProjects);
    for (const container of containers) {
      if (container.composeProject) projects.add(container.composeProject);
    }
    return projects;
  }, [containers, savedComposeProjects]);

  const tabCounts: Record<DockerTab, number> = {
    containers: containers.length,
    images: images.length,
    volumes: volumes.length,
    networks: networks.length,
    stacks: composeProjects.size,
    engine: 0,
  };

  const tabIcon: Record<DockerTab, ReactNode> = {
    containers: <ContainerIcon size="sm" />,
    images: <GridIcon size="sm" />,
    volumes: <FolderIcon size="sm" />,
    networks: <NetworkIcon size="sm" />,
    stacks: <GridIcon size="sm" />,
    engine: <SettingsIcon size="sm" />,
  };

  const renderTabBar = () => (
    <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
      <div
        className="flex items-center gap-1 p-1 bg-theme-bg-tertiary/50 rounded-lg border border-theme-border-primary"
        data-testid="docker-tabs"
        role="tablist"
      >
        {TAB_IDS.map((id) => {
          const selected = tab === id;
          return (
            <button
              key={id}
              role="tab"
              aria-selected={selected}
              onClick={() => setTab(id)}
              data-testid={`docker-tab-${id}`}
              className={`flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-md transition-all border ${
                selected
                  ? "bg-theme-accent-primary/20 text-theme-accent-primary border-theme-accent-primary/30"
                  : "border-transparent text-theme-text-muted hover:text-theme-text-secondary hover:bg-theme-bg-hover"
              }`}
            >
              {tabIcon[id]}
              {t(`tab.${id}`)}
              <span className="text-[10px] font-mono opacity-70">{tabCounts[id]}</span>
            </button>
          );
        })}
      </div>

      <div className="flex items-center gap-2">
        {tab === "images" && (
          <Button
            variant="primary"
            size="sm"
            disabled={busy}
            onClick={() => setPullOpen(true)}
            data-testid="docker-image-pull-button"
          >
            {t("images.pull")}
          </Button>
        )}
        {tab === "containers" && (
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => setPullOpen(true)}
            data-testid="docker-image-pull-button-containers"
          >
            {t("images.pull")}
          </Button>
        )}
        {tab === "volumes" && (
          <Button
            variant="primary"
            size="sm"
            disabled={busy}
            onClick={() => setVolumeCreateOpen(true)}
            data-testid="docker-volume-create-button"
          >
            {t("volumes.create")}
          </Button>
        )}
        {tab === "networks" && (
          <Button
            variant="primary"
            size="sm"
            disabled={busy}
            onClick={() => setNetworkCreateOpen(true)}
            data-testid="docker-network-create-button"
          >
            {t("networks.create")}
          </Button>
        )}
        {tab === "images" && (
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() =>
              askConfirm(distro ?? "", {
                title: t("images.pruneTitle"),
                message: t("images.pruneMessage"),
                confirmLabel: t("images.prune"),
                onConfirm: (dialogDistro) => {
                  setConfirm(null);
                  void runPruneImages(dialogDistro);
                },
              })
            }
          >
            {t("images.prune")}
          </Button>
        )}
        {tab === "volumes" && (
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() =>
              askConfirm(distro ?? "", {
                title: t("volumes.pruneTitle"),
                message: t("volumes.pruneMessage"),
                confirmLabel: t("volumes.prune"),
                onConfirm: (dialogDistro) => {
                  setConfirm(null);
                  void runPruneVolumes(dialogDistro);
                },
              })
            }
          >
            {t("volumes.prune")}
          </Button>
        )}
      </div>
    </div>
  );

  const renderContainers = () => {
    if (!distro) return null;
    const batchActions: ContainerActionName[] = [
      "start",
      "stop",
      "restart",
      "pause",
      "unpause",
      "remove",
    ];
    const toolbar = (
      <div className="flex flex-wrap items-center gap-2" data-testid="docker-container-toolbar">
        <div className="inline-flex overflow-hidden rounded-md border border-theme-border-primary" role="group">
          <button
            type="button"
            onClick={() => {
              setContainerView("cards");
              setSelectedContainerIds(new Set());
            }}
            className={`px-3 py-1.5 text-xs transition-colors ${
              containerView === "cards"
                ? "bg-theme-bg-tertiary text-theme-text-primary"
                : "bg-theme-bg-secondary text-theme-text-muted hover:text-theme-text-primary"
            }`}
            data-testid="docker-container-view-cards"
          >
            {t("containerList.viewCards")}
          </button>
          <button
            type="button"
            onClick={() => setContainerView("list")}
            className={`px-3 py-1.5 text-xs transition-colors ${
              containerView === "list"
                ? "bg-theme-bg-tertiary text-theme-text-primary"
                : "bg-theme-bg-secondary text-theme-text-muted hover:text-theme-text-primary"
            }`}
            data-testid="docker-container-view-list"
          >
            {t("containerList.viewList")}
          </button>
        </div>
        <div className="min-w-[220px] flex-1">
          <Input
            size="sm"
            value={containerSearch}
            onChange={(event) => setContainerSearch(event.target.value)}
            placeholder={t("containerList.searchPlaceholder")}
            data-testid="docker-container-search"
          />
        </div>
        <Select
          size="sm"
          className="w-36"
          value={containerFilter}
          onChange={(event) =>
            setContainerFilter(event.target.value as "all" | "running" | "stopped")
          }
          options={[
            { value: "all", label: t("containerList.filterAll") },
            { value: "running", label: t("containerList.filterRunning") },
            { value: "stopped", label: t("containerList.filterStopped") },
          ]}
          data-testid="docker-container-filter"
        />
        {containerView === "list" && (
          <Checkbox
            label={t("containerList.groupByCompose")}
            checked={containerGroupByCompose}
            onChange={(event) => setContainerGroupByCompose(event.target.checked)}
            data-testid="docker-container-group"
          />
        )}
        <span className="ml-auto text-[11px] font-mono text-theme-text-muted">
          {t("containerList.count", {
            visible: visibleContainers.length,
            total: containers.length,
          })}
        </span>
      </div>
    );
    const batchBar =
      containerView === "list" && selectedContainerIds.size > 0 ? (
        <div
          className="flex flex-wrap items-center gap-2 rounded-md border border-theme-accent-primary/30 bg-theme-bg-secondary/60 px-3 py-2"
          data-testid="docker-container-batch-bar"
        >
          <span className="text-xs font-medium text-theme-text-primary">
            {t("containerList.selectedCount", { count: selectedContainerIds.size })}
          </span>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => setSelectedContainerIds(new Set())}
            data-testid="docker-container-clear-selection"
          >
            {t("containerList.clearSelection")}
          </Button>
          {batchActions.map((action) => (
            <Button
              key={action}
              variant={action === "remove" ? "danger" : "secondary"}
              size="sm"
              disabled={busy}
              onClick={() => confirmBatchAction(action)}
              data-testid={`docker-batch-${action}`}
            >
              {actionLabel(action)}
            </Button>
          ))}
        </div>
      ) : null;

    return (
      <div className="space-y-3">
        {toolbar}
        {batchBar}
        {containers.length === 0 ? (
          <div className="module-card p-8 text-center text-sm text-theme-text-muted">
            {loading ? <LoadingSpinner size="md" label={t("loading")} /> : t("containers.empty")}
          </div>
        ) : visibleContainers.length === 0 ? (
          <div
            className="module-card p-8 text-center text-sm text-theme-text-muted"
            data-testid="docker-container-no-match"
          >
            {t("containerList.noMatch")}
          </div>
        ) : containerView === "list" ? (
          <DockerContainerTable
            containers={visibleContainers}
            selectedIds={selectedContainerIds}
            onToggleSelect={(id) =>
              setSelectedContainerIds((current) => {
                const next = new Set(current);
                if (next.has(id)) next.delete(id);
                else next.add(id);
                return next;
              })
            }
            onToggleAll={(ids) =>
              setSelectedContainerIds((current) => {
                const next = new Set(current);
                const all = ids.length > 0 && ids.every((id) => next.has(id));
                for (const id of ids) {
                  if (all) next.delete(id);
                  else next.add(id);
                }
                return next;
              })
            }
            sort={containerSort}
            onSort={(key: ContainerSortKey) =>
              setContainerSort((current) => ({
                key,
                direction: current.key === key && current.direction === "asc" ? "desc" : "asc",
              }))
            }
            groupByCompose={containerGroupByCompose}
            busy={busy}
            onDetails={(container) => setDetailTarget(container)}
            onAction={(container, action) => confirmContainerAction(distro, container, action)}
            onLogs={openLogs}
            onConsole={(container) => {
              void dockerService.openConsole(distro, container.id).catch((raw) => {
                useNotificationStore.getState().addNotification({
                  type: "error",
                  title: t("console.failed"),
                  message: normalizeDockerError(raw).message,
                });
              });
            }}
            onUpdate={(container) => setUpdateTarget(container)}
            onRename={(container) => setRenameTarget(container)}
          />
        ) : (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {visibleContainers.map((container) => (
              <ContainerCard
                key={container.id}
                container={container}
                busy={busy}
                onAction={(action) => confirmContainerAction(distro, container, action)}
                onLogs={() => openLogs(container)}
                onUpdate={() => setUpdateTarget(container)}
                onRename={() => setRenameTarget(container)}
                onConsole={() => {
                  void dockerService.openConsole(distro, container.id).catch((raw) => {
                    useNotificationStore.getState().addNotification({
                      type: "error",
                      title: t("console.failed"),
                      message: normalizeDockerError(raw).message,
                    });
                  });
                }}
                onDetails={() => setDetailTarget(container)}
                t={t}
                locale={i18n.language}
              />
            ))}
          </div>
        )}
      </div>
    );
  };

  const renderImages = () => {
    if (!distro) return null;
    if (images.length === 0) {
      return (
        <div className="module-card p-8 text-center text-sm text-theme-text-muted">
          {loading ? <LoadingSpinner size="md" label={t("loading")} /> : t("images.empty")}
        </div>
      );
    }
    return (
      <div className="module-card overflow-hidden">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left data-label border-b border-theme-border-primary">
              <th className="px-4 py-3 font-normal">{t("column.name")}</th>
              <th className="px-4 py-3 font-normal">{t("column.id")}</th>
              <th className="px-4 py-3 font-normal">{t("column.size")}</th>
              <th className="px-4 py-3 font-normal">{t("column.created")}</th>
              <th className="px-4 py-3 font-normal">{t("relations.usage")}</th>
              <th className="px-4 py-3 font-normal text-right">{t("column.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {images.map((image) => (
              <ImageRow
                key={`${image.id}-${image.repoTags[0] ?? "none"}`}
                image={image}
                containers={containers}
                busy={busy}
                t={t}
                locale={i18n.language}
                onDelete={() =>
                  askConfirm(distro ?? "", {
                    title: t("images.deleteTitle"),
                    message:
                      t("images.deleteMessage", {
                        name:
                          image.repoTags.length > 0
                            ? image.repoTags.join(", ")
                            : shortId(image.id),
                      }) +
                      (image.repoTags.length > 1 ? `\n${t("images.deleteAllTags")}` : ""),
                    confirmLabel: t("action.delete"),
                    danger: true,
                    onConfirm: (dialogDistro) => {
                      setConfirm(null);
                      // Force only when the image has several tags; the
                      // confirmation lists them all.
                      void removeImage(dialogDistro, image.id, image.repoTags.length > 1);
                    },
                  })
                }
              />
            ))}
          </tbody>
        </table>
      </div>
    );
  };

  const renderVolumes = () => {
    if (!distro) return null;
    if (volumes.length === 0) {
      return (
        <div className="module-card p-8 text-center text-sm text-theme-text-muted">
          {loading ? <LoadingSpinner size="md" label={t("loading")} /> : t("volumes.empty")}
        </div>
      );
    }
    return (
      <div className="grid gap-3">
        {volumes.map((volume) => (
          <VolumeRow
            key={volume.name}
            volume={volume}
            containers={containers}
            busy={busy}
            t={t}
            locale={i18n.language}
            onDelete={() =>
              askConfirm(distro ?? "", {
                title: t("volumes.deleteTitle"),
                message: t("volumes.deleteMessage", { name: volume.name }),
                confirmLabel: t("action.delete"),
                danger: true,
                onConfirm: (dialogDistro) => {
                  setConfirm(null);
                  void removeVolume(dialogDistro, volume.name);
                },
              })
            }
          />
        ))}
      </div>
    );
  };

  const renderNetworks = () => {
    if (!distro) return null;
    if (networks.length === 0) {
      return (
        <div className="module-card p-8 text-center text-sm text-theme-text-muted">
          {loading ? <LoadingSpinner size="md" label={t("loading")} /> : t("networks.empty")}
        </div>
      );
    }
    return (
      <div className="grid gap-3">
        {networks.map((network) => (
          <NetworkRow
            key={network.id}
            network={network}
            busy={busy}
            t={t}
            locale={i18n.language}
            onDelete={() =>
              askConfirm(distro ?? "", {
                title: t("networks.deleteTitle"),
                message: t("networks.deleteMessage", { name: network.name }),
                confirmLabel: t("action.delete"),
                danger: true,
                onConfirm: (dialogDistro) => {
                  setConfirm(null);
                  void removeNetwork(dialogDistro, network.id);
                },
              })
            }
          />
        ))}
      </div>
    );
  };

  return (
    <div className="flex flex-1 min-h-0 flex-col bg-theme-bg-primary text-theme-text-primary">
      {/* Page header */}
      <header className="flex items-center justify-between gap-4 px-6 py-4 border-b border-theme-border-primary bg-theme-bg-secondary/80 backdrop-blur relative">
        <div className="flex items-center gap-3 min-w-0">
          <div className="p-2 rounded-lg bg-theme-accent-primary/15 text-theme-accent-primary">
            <ContainerIcon size="md" />
          </div>
          <div className="min-w-0">
            <h1 className="text-lg font-semibold leading-tight">{t("title")}</h1>
            <p className="text-xs text-theme-text-muted truncate">{t("subtitle")}</p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <label htmlFor="docker-distro" className="data-label hidden sm:inline">
              {t("distro")}
            </label>
            <select
              id="docker-distro"
              data-testid="docker-distro-select"
              value={distro ?? ""}
              onChange={(event) => selectDistro(event.target.value || null)}
              className="bg-theme-bg-tertiary border border-theme-border-secondary rounded-md px-2.5 py-1.5 text-sm text-theme-text-primary focus:outline-none focus:border-theme-border-accent"
            >
              {runningDistros.length === 0 && !distro && (
                <option value="">{t("noRunningDistro")}</option>
              )}
              {runningDistros.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
              {distro && !runningDistros.includes(distro) && (
                <option key={distro} value={distro}>
                  {distro}
                </option>
              )}
            </select>
          </div>

          <span
            className="hidden md:inline-flex items-center gap-2 px-2.5 py-1.5 rounded-md bg-theme-bg-tertiary border border-theme-border-primary text-[11px] font-mono text-theme-text-secondary"
            title={engineBadge.label}
            data-testid="docker-engine-badge"
          >
            <span className={engineBadge.dot} />
            <span className="max-w-[180px] truncate">{engineBadge.label}</span>
          </span>

          {engine?.available && (
            <Button
              variant="primary"
              size="sm"
              data-testid="docker-create-button"
              disabled={busy}
              onClick={() => setCreateOpen(true)}
              icon={<PlusIcon size="sm" />}
            >
              {t("create.button")}
            </Button>
          )}

          <Button
            variant="secondary"
            size="sm"
            data-testid="docker-refresh-button"
            disabled={busy || !distro}
            onClick={() => void refresh()}
            icon={<RefreshIcon size="sm" className={loading ? "animate-spin" : ""} />}
          >
            {t("refresh")}
          </Button>
        </div>

        <div className="absolute bottom-0 left-0 right-0 h-px bg-gradient-to-r from-transparent via-[#f97316]/30 to-transparent" />
      </header>

      <main className="flex-1 overflow-auto px-6 py-5">
        {/* Notifications raised while on this page (e.g. prune results) */}
        {notifications.map((notification) => (
          <NotificationBanner
            key={notification.id}
            type={notification.type}
            title={notification.title}
            message={notification.message}
            autoDismiss={notification.autoDismiss}
            onDismiss={() => removeNotification(notification.id)}
          />
        ))}

        {/* Action / refresh error */}
        {error && (
          <div
            className="mb-4 flex items-start gap-3 rounded-lg border border-theme-status-error/40 bg-theme-status-error/10 px-4 py-3"
            role="alert"
            data-testid="docker-error"
          >
            <ErrorCircleIcon size="md" className="text-theme-status-error mt-0.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-mono uppercase tracking-wider text-theme-status-error">
                {t(`errorKind.${error.kind}`)}
              </p>
              <p className="mt-1 text-sm text-theme-text-secondary break-words">{error.message}</p>
            </div>
            <IconButton
              icon={<CloseIcon size="sm" />}
              label={t("dismiss")}
              variant="ghost"
              size="sm"
              onClick={clearError}
            />
          </div>
        )}

        {/* Distro list is still loading */}
        {distributions.length === 0 && distroListLoading && (
          <div className="flex items-center justify-center py-16">
            <LoadingSpinner size="md" label={t("loading")} />
          </div>
        )}

        {/* Selected distro is not running */}
        {distroNotRunning && (
          <div className="module-card p-8 max-w-2xl mx-auto mt-8" data-testid="docker-distro-stopped">
            <div className="flex items-start gap-3">
              <WarningIcon size="lg" className="text-theme-status-warning shrink-0 mt-0.5" />
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-theme-text-primary">
                  {t("errorKind.distroNotRunning")}
                </h2>
                <p className="mt-1 text-xs text-theme-text-secondary break-words">
                  {t("hint.distroNotRunning", { distro: distro ?? "" })}
                </p>
              </div>
            </div>
          </div>
        )}

        {/* No running distro */}
        {!distro && !distroListLoading && (
          <div className="module-card p-10 text-center max-w-xl mx-auto mt-10" data-testid="docker-empty-distro">
            <ContainerIcon size="xl" className="mx-auto text-theme-text-muted mb-3" />
            <h2 className="text-sm font-semibold text-theme-text-primary mb-1">
              {t("empty.noDistroTitle")}
            </h2>
            <p className="text-xs text-theme-text-muted">{t("empty.noDistroHint")}</p>
          </div>
        )}

        {/* Engine not available */}
        {distroRunning && distroUnavailable && (
          <div className="module-card p-8 max-w-2xl mx-auto mt-8" data-testid="docker-unavailable">
            <div className="flex items-start gap-3">
              <WarningIcon size="lg" className="text-theme-status-warning shrink-0 mt-0.5" />
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-theme-text-primary">
                  {t(`errorKind.${engine?.error?.kind ?? "commandFailed"}`)}
                </h2>
                <p className="mt-1 text-xs text-theme-text-secondary break-words">
                  {engine?.error?.message ?? t("engine.unavailable")}
                </p>
                <div className="mt-3 rounded-md bg-theme-bg-primary border border-theme-border-primary px-3 py-2 font-mono text-[11px] text-theme-text-muted">
                  {t(`hint.${engine?.error?.kind ?? "commandFailed"}`)}
                </div>
                {distro && (
                  <SetupCommands
                    distro={distro}
                    distroId={distroId}
                    kind={engine?.error?.kind ?? "commandFailed"}
                  />
                )}
              </div>
            </div>
          </div>
        )}

        {/* The stacks and engine tabs are otherwise only reachable from the ready
            layout, so while the daemon is down there is nothing to click: editing
            daemon.json, restarting Docker and working on saved compose files are
            exactly what this state needs, so surface them here instead of hiding
            them behind the failure. */}
        {distroRunning && distroUnavailable && distro && (
          <div className="mt-4 space-y-4">
            {compose.available && (
              <div data-testid="docker-stacks">
                <DockerComposePanel
                  key={distro}
                  distro={distro}
                  containers={containers}
                  savedProjects={savedComposeProjects}
                  compose={compose}
                  busy={busy}
                  onAction={runComposeAction}
                  onSave={composeSave}
                  onDelete={composeDelete}
                />
              </div>
            )}
            <div className="max-w-2xl mx-auto space-y-3">
              <p className="text-xs text-theme-text-secondary">{t("engine.recoveryHint")}</p>
              <div data-testid="docker-engine-recovery">
                <DockerEnginePanel key={distro} distro={distro} containers={containers} busy={busy} />
              </div>
            </div>
          </div>
        )}

        {/* Loading the first snapshot for the running distro */}
        {distroRunning && !engine && (
          <div className="flex items-center justify-center py-16">
            <LoadingSpinner size="md" label={t("loading")} />
          </div>
        )}

        {/* Ready */}
        {distroRunning && engine?.available && (
          <div data-testid="docker-content">
            {/* One list failed while the others answered: show what is missing
                instead of pretending the tab is empty. */}
            {snapshotErrors.length > 0 && (
              <div
                className="mb-3 flex items-start gap-2 rounded-md border border-theme-status-warning/40 bg-theme-status-warning/10 px-3 py-2 text-xs"
                role="status"
                data-testid="docker-partial-warning"
              >
                <WarningIcon size="sm" className="text-theme-status-warning shrink-0 mt-0.5" />
                <ul className="min-w-0 space-y-1">
                  {snapshotErrors.map((listError) => (
                    <li key={`${listError.kind}:${listError.message}`} className="break-words">
                      <span className="font-mono uppercase tracking-wider text-theme-status-warning">
                        {t(`errorKind.${listError.kind}`)}
                      </span>
                      <span className="ml-2 text-theme-text-secondary">{listError.message}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {renderTabBar()}
            {tab === "containers" && statsError && (
              <div
                className="mb-3 flex items-start gap-2 rounded-md border border-theme-status-warning/40 bg-theme-status-warning/10 px-3 py-2 text-xs"
                role="status"
                data-testid="docker-stats-error"
              >
                <WarningIcon size="sm" className="text-theme-status-warning shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <span className="font-mono uppercase tracking-wider text-theme-status-warning">
                    {t(`errorKind.${statsError.kind}`)}
                  </span>
                  <span className="ml-2 text-theme-text-secondary break-words">
                    {statsError.message}
                  </span>
                </div>
              </div>
            )}
            {tab === "containers" && renderContainers()}
            {tab === "images" && renderImages()}
            {tab === "volumes" && renderVolumes()}
            {tab === "networks" && renderNetworks()}
            {tab === "stacks" && distro && (
              <DockerComposePanel
                key={distro}
                distro={distro}
                containers={containers}
                savedProjects={savedComposeProjects}
                compose={compose}
                busy={busy}
                onAction={runComposeAction}
                onSave={composeSave}
                onDelete={composeDelete}
              />
            )}
            {tab === "engine" && distro && (
              <DockerEnginePanel key={distro} distro={distro} containers={containers} busy={busy} />
            )}
          </div>
        )}
      </main>

      {logsTarget && logsTarget.distro === distro && (
        <DockerLogsDialog
          distro={logsTarget.distro}
          container={logsTarget.container}
          tail={logsTail}
          onTailChange={setLogsTail}
          windowVisible={windowVisible}
          onClose={() => setLogsTarget(null)}
        />
      )}

      {createOpen && distro && (
        <CreateDialog
          images={images}
          networks={networks}
          busy={busy}
          onClose={() => setCreateOpen(false)}
          onSubmit={async (spec, newNetworks) => {
            const result = await submitCreate(spec, newNetworks);
            if (result === true) setCreateOpen(false);
            return result;
          }}
        />
      )}

      {updateTarget && distro && (
        <UpdateDialog
          container={updateTarget}
          busy={busy}
          onClose={() => setUpdateTarget(null)}
          onSubmit={async (spec) => {
            const ok = await updateContainer(distro, updateTarget.id, spec);
            if (ok) setUpdateTarget(null);
            return ok;
          }}
        />
      )}

      {renameTarget && distro && (
        <RenameDialog
          container={renameTarget}
          busy={busy}
          onClose={() => setRenameTarget(null)}
          onSubmit={async (name) => {
            const ok = await renameContainer(distro, renameTarget.id, name);
            if (ok) setRenameTarget(null);
            return ok;
          }}
        />
      )}

      {volumeCreateOpen && distro && (
        <VolumeCreateDialog
          busy={busy}
          onClose={() => setVolumeCreateOpen(false)}
          onSubmit={async (name, driver, opts) => {
            const ok = await useDockerStore.getState().createVolume(distro, name, driver, opts);
            if (ok) setVolumeCreateOpen(false);
            return ok;
          }}
        />
      )}

      {networkCreateOpen && distro && (
        <NetworkCreateDialog
          busy={busy}
          onClose={() => setNetworkCreateOpen(false)}
          onSubmit={async (spec) => {
            const ok = await createNetwork(distro, spec);
            if (ok) setNetworkCreateOpen(false);
            return ok;
          }}
        />
      )}

      {pullOpen && distro && <PullDialog distro={distro} onClose={() => setPullOpen(false)} />}

      {detailTarget && distro && (
        <DockerContainerDetailDialog
          distro={distro}
          container={detailTarget}
          onClose={() => setDetailTarget(null)}
        />
      )}

      <DockerTaskLog />

      <ConfirmDialog
        isOpen={Boolean(confirm)}
        title={confirm?.title ?? ""}
        message={confirm?.message ?? ""}
        confirmLabel={confirm?.confirmLabel ?? ""}
        danger={confirm?.danger}
        onConfirm={() => {
          if (!confirm) return;
          const target = confirm.distro;
          setConfirm(null);
          // The selection changed since the dialog opened: never apply the
          // action to the newly active distro.
          if (!target || useDockerStore.getState().distro !== target) return;
          confirm.onConfirm(target);
        }}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}

interface RowCommon {
  busy: boolean;
  t: TFunction;
  locale: string;
}

function ContainerCard({
  container,
  busy,
  onAction,
  onLogs,
  onUpdate,
  onRename,
  onConsole,
  onDetails,
  t,
}: RowCommon & {
  container: DockerContainer;
  onAction: (action: ContainerActionName) => void;
  onLogs: () => void;
  onUpdate: () => void;
  onRename: () => void;
  onConsole: () => void;
  onDetails: () => void;
}) {
  // Subscribe to this container's sample only, with an own-property lookup so
  // a container named like an Object.prototype member cannot read garbage.
  const stats = useDockerStatsStore((state) => {
    if (Object.prototype.hasOwnProperty.call(state.samples, container.id)) {
      return state.samples[container.id];
    }
    if (Object.prototype.hasOwnProperty.call(state.samples, container.name)) {
      return state.samples[container.name];
    }
    return undefined;
  });
  const kind = coreStateKind(container.state);
  const dotClass =
    kind === "running"
      ? "status-dot status-dot-running"
      : kind === "paused" || kind === "restarting"
        ? "status-dot status-dot-warning"
        : "status-dot status-dot-stopped";
  const stateLabel = ["running", "paused", "exited", "created", "restarting", "dead"].includes(
    container.state,
  )
    ? t(`state.${container.state}` as string)
    : container.state;
  const healthText =
    container.health && container.health !== "none"
      ? translateHealth(t, container.health)
      : null;

  const compose = container.composeProject
    ? `${container.composeProject}${container.composeService ? ` / ${container.composeService}` : ""}`
    : null;

  return (
    <div className="module-card p-4 flex flex-col gap-3" data-testid={`docker-container-${container.name}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <span className={dotClass} />
          <h3 className="text-sm font-semibold text-theme-text-primary truncate" title={container.name}>
            {container.name || shortId(container.id)}
          </h3>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <IconButton
            icon={<InfoIcon size="sm" />}
            label={t("containerList.details")}
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={onDetails}
            data-testid={`container-details-${container.name}`}
          />
          <span
            className={`${
              kind === "running"
                ? "badge-online"
                : kind === "paused" || kind === "restarting"
                  ? "badge-accent"
                  : "badge-offline"
            } shrink-0`}
          >
            {healthText ? `${stateLabel} · ${healthText}` : stateLabel}
          </span>
        </div>
      </div>

      <div className="min-w-0 space-y-1">
        <p className="text-xs font-mono text-theme-text-secondary truncate" title={container.image}>
          {container.image}
        </p>
        <p className="text-[10px] font-mono text-theme-text-muted">
          {shortId(container.id)}
          {compose && <span className="ml-2 badge-accent">{compose}</span>}
        </p>
      </div>

      <div className="flex flex-wrap gap-1.5 min-h-[1.5rem]">
        {container.ports.length === 0 ? (
          <span className="text-[10px] text-theme-text-muted">{t("containers.noPorts")}</span>
        ) : (
          container.ports.map((port) => (
            <span
              key={`${container.id}-${port.containerPort}-${port.hostIp ?? ""}-${port.hostPort ?? ""}`}
              className="px-1.5 py-0.5 rounded border border-theme-border-secondary bg-theme-bg-tertiary text-[10px] font-mono text-theme-text-secondary"
            >
              {portLabel(port)}
            </span>
          ))
        )}
      </div>

      {container.running && (
        <div className="grid grid-cols-2 gap-3">
          <StatBar
            label={t("stats.cpu")}
            valueText={stats ? `${stats.cpuPercent.toFixed(1)}%` : "—"}
            percent={stats ? stats.cpuPercent : null}
            barClassName="bg-theme-status-warning"
          />
          <StatBar
            label={t("stats.memory")}
            valueText={
              stats
                ? `${formatBytes(stats.memoryUsed)} / ${formatBytes(stats.memoryLimit)} · ${stats.memoryPercent.toFixed(1)}%`
                : "—"
            }
            percent={stats ? stats.memoryPercent : null}
            barClassName="bg-theme-accent-primary"
          />
        </div>
      )}

      {container.running && stats && (
        <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-[10px] text-theme-text-muted">
          <span>
            {t("containerList.networkIo")}: ↓ {formatBytes(stats.networkRx ?? 0)} ↑{" "}
            {formatBytes(stats.networkTx ?? 0)}
          </span>
          <span>
            {t("containerList.blockIo")}: R {formatBytes(stats.blockRead ?? 0)} W{" "}
            {formatBytes(stats.blockWrite ?? 0)}
          </span>
          <span>{t("containerList.pids")}: {stats.pids ?? 0}</span>
        </div>
      )}

      <div className="mt-auto flex flex-wrap items-center gap-1.5 border-t border-theme-border-primary pt-3">
        {kind === "running" || kind === "restarting" ? (
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => onAction("stop")}
            icon={<StopIcon size="sm" />}
            data-testid={`container-stop-${container.name}`}
          >
            {t("action.stop")}
          </Button>
        ) : kind === "paused" ? (
          <Button
            variant="success"
            size="sm"
            disabled={busy}
            onClick={() => onAction("unpause")}
            icon={<PlayIcon size="sm" />}
            data-testid={`container-unpause-${container.name}`}
          >
            {t("action.unpause")}
          </Button>
        ) : (
          <Button
            variant="success"
            size="sm"
            disabled={busy}
            onClick={() => onAction("start")}
            icon={<PlayIcon size="sm" />}
            data-testid={`container-start-${container.name}`}
          >
            {t("action.start")}
          </Button>
        )}
        {kind === "running" && (
          <IconButton
            icon={<PauseIcon size="sm" />}
            label={t("containerList.pause")}
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => onAction("pause")}
            data-testid={`container-pause-${container.name}`}
          />
        )}
        {kind !== "paused" && (
          <IconButton
            icon={<ResetIcon size="sm" />}
            label={t("action.restart")}
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => onAction("restart")}
            data-testid={`container-restart-${container.name}`}
          />
        )}
        <IconButton
          icon={<LogsIcon size="sm" />}
          label={t("action.logs")}
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={onLogs}
          data-testid={`container-logs-${container.name}`}
        />
        {kind === "running" && (
          <IconButton
            icon={<TerminalWindowIcon size="sm" />}
            label={t("action.console")}
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={onConsole}
            data-testid={`container-console-${container.name}`}
          />
        )}
        <IconButton
          icon={<SettingsIcon size="sm" />}
          label={t("action.update")}
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={onUpdate}
          data-testid={`container-update-${container.name}`}
        />
        <IconButton
          icon={<EditIcon size="sm" />}
          label={t("action.rename")}
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={onRename}
          data-testid={`container-rename-${container.name}`}
        />
        <IconButton
          icon={<TrashIcon size="sm" />}
          label={t("action.delete")}
          variant="ghost"
          colorScheme="red"
          size="sm"
          disabled={busy}
          onClick={() => onAction("remove")}
          data-testid={`container-delete-${container.name}`}
        />
      </div>
    </div>
  );
}

function ImageRow({
  image,
  containers,
  busy,
  t,
  locale,
  onDelete,
}: RowCommon & {
  image: DockerImage;
  containers: DockerContainer[];
  onDelete: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const imageBare = image.id.replace(/^sha256:/, "");
  const users = containers.filter((container) => {
    const imageId = (container.imageId ?? "").replace(/^sha256:/, "");
    if (imageId !== "") {
      // The ID is authoritative. After a tag is moved to a newer image an old
      // container still has the old ID even though its image name matches.
      return (
        imageId === imageBare ||
        imageId.startsWith(imageBare) ||
        imageBare.startsWith(imageId)
      );
    }
    const imageName = (container.image ?? "").replace(/^sha256:/, "");
    return (
      image.repoTags.includes(container.image) ||
      (imageName !== "" &&
        (imageName === imageBare || imageBare.startsWith(imageName)))
    );
  });
  return (
    <>
      <tr className="border-b border-theme-border-primary/60 last:border-b-0 hover:bg-theme-bg-hover/40">
        <td className="px-4 py-3">
          <div className="flex items-start gap-1.5">
            {users.length > 0 && (
              <button
                type="button"
                onClick={() => setExpanded((value) => !value)}
                aria-expanded={expanded}
                aria-label={expanded ? t("relations.collapse") : t("relations.expand")}
                className="mt-0.5 rounded p-0.5 text-theme-text-muted hover:bg-theme-bg-tertiary hover:text-theme-text-primary"
                data-testid={`image-expand-${shortId(image.id)}`}
              >
                {expanded ? <ChevronDownIcon size="sm" /> : <ChevronRightIcon size="sm" />}
              </button>
            )}
            {image.repoTags.length > 0 ? (
              <span className="flex flex-wrap gap-x-2 gap-y-1">
                {image.repoTags.map((tag) => (
                  <span key={tag} className="font-mono text-theme-text-primary">
                    {tag}
                  </span>
                ))}
              </span>
            ) : (
              <span className="badge-offline">{t("images.dangling")}</span>
            )}
          </div>
        </td>
        <td className="px-4 py-3 font-mono text-theme-text-muted">{shortId(image.id)}</td>
        <td className="px-4 py-3 font-mono text-theme-text-secondary">{formatBytes(image.size)}</td>
        <td className="px-4 py-3 text-theme-text-muted">{formatDate(image.created, locale)}</td>
        <td className="px-4 py-3">
          {users.length > 0 ? (
            <span className="badge-accent">{t("relations.inUse", { count: users.length })}</span>
          ) : (
            <span className="badge-offline">{t("relations.unused")}</span>
          )}
        </td>
        <td className="px-4 py-3 text-right">
          <IconButton
            icon={<TrashIcon size="sm" />}
            label={t("action.delete")}
            variant="ghost"
            colorScheme="red"
            size="sm"
            disabled={busy}
            onClick={onDelete}
            data-testid={`image-delete-${shortId(image.id)}`}
          />
        </td>
      </tr>
      {expanded && (
        <tr className="border-b border-theme-border-primary/60" data-testid={`image-members-${shortId(image.id)}`}>
          <td colSpan={6} className="bg-theme-bg-secondary/30 px-4 py-3">
            <p className="mb-2 text-[10px] font-mono uppercase tracking-wider text-theme-text-muted">
              {t("relations.usedBy")}
            </p>
            <div className="flex flex-wrap gap-1.5">
              {users.map((container) => (
                <span
                  key={container.id}
                  className="rounded border border-theme-border-secondary bg-theme-bg-tertiary px-2 py-0.5 font-mono text-[10px] text-theme-text-secondary"
                >
                  {container.name || shortId(container.id)}
                </span>
              ))}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function VolumeRow({
  volume,
  containers,
  busy,
  t,
  locale,
  onDelete,
}: RowCommon & {
  volume: DockerVolume;
  containers: DockerContainer[];
  onDelete: () => void;
}) {
  const consumers = containers.filter((container) =>
    (container.volumeNames ?? []).includes(volume.name),
  );
  return (
    <div className="module-card px-4 py-3 space-y-2">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
        <div className="flex items-center gap-2">
          <FolderIcon size="sm" className="text-theme-text-muted shrink-0" />
          <span className="font-mono text-sm text-theme-text-primary truncate" title={volume.name}>
            {volume.name}
          </span>
          <span className="badge-accent">{volume.driver}</span>
          <span className="badge-offline">{volume.scope}</span>
          {consumers.length > 0 ? (
            <span className="badge-accent">{t("relations.inUse", { count: consumers.length })}</span>
          ) : (
            <span className="badge-offline">{t("relations.unused")}</span>
          )}
        </div>
        <p
          className="mt-1 text-[11px] font-mono text-theme-text-muted truncate"
          title={volume.mountpoint}
        >
          {volume.mountpoint}
        </p>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <span className="text-[10px] text-theme-text-muted hidden lg:inline">
          {formatDate(volume.createdAt, locale)}
        </span>
        <IconButton
          icon={<TrashIcon size="sm" />}
          label={t("action.delete")}
          variant="ghost"
          colorScheme="red"
          size="sm"
          disabled={busy}
          onClick={onDelete}
          data-testid={`volume-delete-${volume.name}`}
        />
      </div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[10px] font-mono uppercase tracking-wider text-theme-text-muted">
          {t("relations.volumeUsedBy")}
        </span>
        {consumers.length === 0 ? (
          <span className="text-[11px] text-theme-text-muted">{t("relations.noConsumers")}</span>
        ) : (
          consumers.map((container) => (
            <span
              key={container.id}
              className="rounded border border-theme-border-secondary bg-theme-bg-tertiary px-1.5 py-0.5 font-mono text-[10px] text-theme-text-secondary"
            >
              {container.name || shortId(container.id)}
            </span>
          ))
        )}
      </div>
    </div>
  );
}

function NetworkRow({
  network,
  busy,
  t,
  onDelete,
}: RowCommon & { network: DockerNetwork; onDelete: () => void }) {
  const builtin = BUILTIN_NETWORKS.has(network.name);
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="module-card px-4 py-3 space-y-2">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <NetworkIcon size="sm" className="text-theme-text-muted shrink-0" />
          <span className="font-mono text-sm text-theme-text-primary truncate" title={network.name}>
            {network.name}
          </span>
          <span className="badge-accent">{network.driver}</span>
          <span className="badge-offline">{network.scope}</span>
          {network.internal && <span className="badge-offline">{t("networks.internal")}</span>}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-theme-text-muted">
          {network.subnet && (
            <span className="font-mono">
              {t("relations.subnet")}: {network.subnet}
            </span>
          )}
          <button
            type="button"
            onClick={() => setExpanded((value) => !value)}
            disabled={network.containers.length === 0}
            aria-expanded={expanded}
            className="inline-flex items-center gap-1 rounded text-theme-text-muted hover:text-theme-text-primary disabled:cursor-default disabled:hover:text-theme-text-muted"
            data-testid={`network-expand-${network.name}`}
          >
            {network.containers.length > 0 &&
              (expanded ? <ChevronDownIcon size="sm" /> : <ChevronRightIcon size="sm" />)}
            <span>
              {network.containers.length === 0
                ? t("networks.noContainers")
                : t("relations.members", { count: network.containers.length })}
            </span>
          </button>
        </div>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <IconButton
          icon={<TrashIcon size="sm" />}
          label={builtin ? t("networks.builtin") : t("action.delete")}
          variant="ghost"
          colorScheme="red"
          size="sm"
          disabled={busy || builtin}
          onClick={onDelete}
          data-testid={`network-delete-${network.name}`}
        />
      </div>
      </div>
      {expanded && network.containers.length > 0 && (
        <div className="flex flex-wrap gap-1.5" data-testid={`network-members-${network.name}`}>
          {network.containers.map((container) => (
            <span
              key={container.id}
              className="inline-flex flex-wrap items-center gap-1.5 rounded border border-theme-border-secondary bg-theme-bg-tertiary px-1.5 py-0.5 font-mono text-[10px] text-theme-text-secondary"
            >
              <span>{container.name || shortId(container.id)}</span>
              {container.ipv4 && <span className="text-theme-text-muted">{container.ipv4}</span>}
              {container.ipv6 && <span className="text-theme-text-muted">{container.ipv6}</span>}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
function StatBar({
  label,
  valueText,
  percent,
  barClassName,
}: {
  label: string;
  valueText: string;
  percent: number | null;
  barClassName: string;
}) {
  const width = percent === null ? 0 : Math.max(0, Math.min(100, percent));
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2">
        <span className="data-label">{label}</span>
        <span
          className="truncate font-mono text-[10px] text-theme-text-secondary"
          title={valueText}
        >
          {valueText}
        </span>
      </div>
      <div className="mt-1 h-1 overflow-hidden rounded-full bg-theme-bg-tertiary">
        <div
          className={`h-full rounded-full transition-all duration-500 ${barClassName}`}
          style={{ width: `${width}%` }}
        />
      </div>
    </div>
  );
}
