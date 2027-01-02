/**
 * Tauri wrappers for the Docker backend (src-tauri/src/docker.rs).
 */

import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  ComposeActionName,
  ContainerActionName,
  ContainerCreateSpec,
  ContainerUpdateSpec,
  DockerContainerDetail,
  DockerDiskUsage,
  DockerError,
  DockerErrorKind,
  DockerLogs,
  DockerPruneTarget,
  DockerSnapshot,
  DockerSnapshotScope,
  EnvSpec,
  EventsEvent,
  LogsEvent,
  NetworkCreateSpec,
  PullEvent,
  StatsEvent,
  TaskEvent,
} from "../types/docker";

const ERROR_KINDS: DockerErrorKind[] = [
  "notInstalled",
  "daemonUnavailable",
  "permissionDenied",
  "timeout",
  "invalidArgument",
  "commandFailed",
  "parse",
  "wsl",
  "distroNotRunning",
];

function toKind(value: unknown): DockerErrorKind {
  return typeof value === "string" && (ERROR_KINDS as string[]).includes(value)
    ? (value as DockerErrorKind)
    : "commandFailed";
}

/**
 * serde rejects an argument before the command body ever runs, and Tauri hands
 * that back as plain text ("invalid type: floating point `1.5`, expected u16",
 * "unknown field `hostProt`"). It is a form bug, not a Docker failure, and
 * labelling it "Docker command failed" sends the user looking at the daemon.
 */
function isArgumentRejection(message: string): boolean {
  return /^(invalid |unknown field|missing field|data did not match)/.test(message.trim());
}

function kindFor(candidate: { kind?: unknown }, message: string): DockerErrorKind {
  const kind = toKind(candidate.kind);
  return kind === "commandFailed" && isArgumentRejection(message) ? "invalidArgument" : kind;
}

/**
 * Normalise whatever Tauri rejected with into a DockerError. Commands return
 * a serialised `DockerError` (may arrive as an object or a JSON string).
 */
export function normalizeDockerError(error: unknown): DockerError {
  const fallbackMessage = "Docker operation failed";

  if (error && typeof error === "object") {
    const candidate = error as { message?: unknown; kind?: unknown };
    const message =
      typeof candidate.message === "string" && candidate.message.trim().length > 0
        ? candidate.message
        : typeof candidate.kind === "string"
          ? candidate.kind
          : fallbackMessage;
    return { kind: kindFor(candidate, message), message };
  }
  if (typeof error === "string") {
    try {
      const parsed = JSON.parse(error) as { message?: unknown; kind?: unknown };
      if (parsed && typeof parsed === "object") {
        const message =
          typeof parsed.message === "string" && parsed.message.trim().length > 0
            ? parsed.message
            : typeof parsed.kind === "string"
              ? parsed.kind
              : null;
        if (message !== null) {
          return { kind: kindFor(parsed, message), message };
        }
      }
    } catch {
      // plain string error
    }
    return {
      kind: isArgumentRejection(error) ? "invalidArgument" : "commandFailed",
      message: error,
    };
  }
  return { kind: "commandFailed", message: fallbackMessage };
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw normalizeDockerError(error);
  }
}

export const dockerService = {
  /** Engine probe plus resource lists in one WSL invocation. `scope` keeps
   * periodic refresh cheap: only the active tab's list is parsed. */
  snapshot: (distro: string, scope?: DockerSnapshotScope) =>
    scope && scope !== "all"
      ? call<DockerSnapshot>("docker_snapshot", { distro, scope })
      : call<DockerSnapshot>("docker_snapshot", { distro }),

  containerAction: (distro: string, id: string, action: ContainerActionName) =>
    call<void>("docker_container_action", { distro, id, action }),

  containerLogs: (distro: string, id: string, tail?: number) =>
    call<DockerLogs>("docker_container_logs", { distro, id, tail }),

  containerDetails: (distro: string, id: string) =>
    call<DockerContainerDetail>("docker_container_details", { distro, id }),

  /** Create a container; resolves to the new container id. */
  createContainer: (distro: string, spec: ContainerCreateSpec) =>
    call<string>("docker_container_create", { distro, spec }),

  /**
   * The command this spec stands for, rendered by the same code that builds the
   * argv. Credential-shaped env values come back masked, so copying the preview
   * does not copy a secret out of the dialog.
   */
  previewContainer: (spec: ContainerCreateSpec) =>
    call<string>("docker_container_preview", { spec }),

  /**
   * Start the live stats stream; samples arrive through the channel. `session`
   * identifies this start so a stop that races the spawn only cancels the
   * stream it belongs to (the Rust side compares session ids).
   */
  startStats: async (distro: string, session: number, onEvent: (event: StatsEvent) => void) => {
    const channel = new Channel<StatsEvent>();
    channel.onmessage = onEvent;
    await call<void>("docker_stats_start", { distro, session, onEvent: channel });
  },

  stopStats: (distro: string, session: number) =>
    call<void>("docker_stats_stop", { distro, session }),

  // ==================== Container management ====================

  updateContainer: (distro: string, id: string, spec: ContainerUpdateSpec) =>
    call<void>("docker_container_update", { distro, id, spec }),

  renameContainer: (distro: string, id: string, name: string) =>
    call<void>("docker_container_rename", { distro, id, name }),

  /** Open a console inside the container in the user's terminal. */
  openConsole: (distro: string, id: string, shell?: string) =>
    call<void>("docker_container_console", { distro, id, shell }),

  /** Start a `docker logs --follow` stream for one container. */
  startLogs: async (
    distro: string,
    id: string,
    tail: number,
    session: number,
    onEvent: (event: LogsEvent) => void,
  ) => {
    const channel = new Channel<LogsEvent>();
    channel.onmessage = onEvent;
    await call<void>("docker_logs_start", { distro, id, tail, session, onEvent: channel });
  },

  stopLogs: (distro: string, session: number) =>
    call<void>("docker_logs_stop", { distro, session }),

  // ==================== Volumes / networks ====================

  createVolume: (distro: string, name: string, driver?: string | null, opts?: EnvSpec[]) =>
    call<string>("docker_volume_create", { distro, name, driver, opts }),

  createNetwork: (distro: string, spec: NetworkCreateSpec) =>
    call<string>("docker_network_create", { distro, spec }),

  // ==================== Image pull stream ====================

  startPull: async (
    distro: string,
    image: string,
    session: number,
    onEvent: (event: PullEvent) => void,
  ) => {
    const channel = new Channel<PullEvent>();
    channel.onmessage = onEvent;
    await call<void>("docker_image_pull_start", { distro, image, session, onEvent: channel });
  },

  stopPull: (distro: string, session: number) =>
    call<void>("docker_image_pull_stop", { distro, session }),

  // ==================== Long-running tasks (command + output + stop) ====================

  startContainerCreate: async (
    distro: string,
    spec: ContainerCreateSpec,
    session: number,
    onEvent: (event: TaskEvent) => void,
  ) => {
    const channel = new Channel<TaskEvent>();
    channel.onmessage = onEvent;
    await call<void>("docker_container_create_start", { distro, spec, session, onEvent: channel });
  },

  startComposeAction: async (
    distro: string,
    project: string,
    action: ComposeActionName,
    legacy: boolean,
    removeVolumes: boolean,
    session: number,
    onEvent: (event: TaskEvent) => void,
  ) => {
    const channel = new Channel<TaskEvent>();
    channel.onmessage = onEvent;
    await call<void>("docker_compose_action_start", {
      distro,
      project,
      action,
      legacy,
      removeVolumes,
      session,
      onEvent: channel,
    });
  },

  stopTask: (distro: string, session: number) =>
    call<void>("docker_task_stop", { distro, session }),

  startPruneImages: async (
    distro: string,
    session: number,
    onEvent: (event: TaskEvent) => void,
  ) => {
    const channel = new Channel<TaskEvent>();
    channel.onmessage = onEvent;
    await call<void>("docker_prune_images_start", { distro, session, onEvent: channel });
  },

  startPruneVolumes: async (
    distro: string,
    session: number,
    onEvent: (event: TaskEvent) => void,
  ) => {
    const channel = new Channel<TaskEvent>();
    channel.onmessage = onEvent;
    await call<void>("docker_prune_volumes_start", { distro, session, onEvent: channel });
  },

  startPruneSystem: async (
    distro: string,
    all: boolean,
    volumes: boolean,
    session: number,
    onEvent: (event: TaskEvent) => void,
  ) => {
    const channel = new Channel<TaskEvent>();
    channel.onmessage = onEvent;
    await call<void>("docker_prune_system_start", {
      distro,
      all,
      volumes,
      session,
      onEvent: channel,
    });
  },

  startPruneTarget: async (
    distro: string,
    target: DockerPruneTarget,
    session: number,
    onEvent: (event: TaskEvent) => void,
  ) => {
    const channel = new Channel<TaskEvent>();
    channel.onmessage = onEvent;
    await call<void>("docker_prune_target_start", {
      distro,
      target,
      session,
      onEvent: channel,
    });
  },

  startEngineRestart: async (
    distro: string,
    session: number,
    onEvent: (event: TaskEvent) => void,
  ) => {
    const channel = new Channel<TaskEvent>();
    channel.onmessage = onEvent;
    await call<void>("docker_engine_restart_start", { distro, session, onEvent: channel });
  },

  // ==================== Docker events stream ====================

  startEvents: async (
    distro: string,
    session: number,
    onEvent: (event: EventsEvent) => void,
  ) => {
    const channel = new Channel<EventsEvent>();
    channel.onmessage = onEvent;
    await call<void>("docker_events_start", { distro, session, onEvent: channel });
  },

  stopEvents: (distro: string, session: number) =>
    call<void>("docker_events_stop", { distro, session }),

  // ==================== Disk usage ====================

  systemDf: (distro: string) => call<DockerDiskUsage>("docker_system_df", { distro }),

  pruneSystem: (distro: string, all: boolean, volumes: boolean) =>
    call<string>("docker_prune_system", { distro, all, volumes }),

  // ==================== Compose ====================

  composeRead: (distro: string, project: string) =>
    call<string | null>("docker_compose_read", { distro, project }),

  composeSave: (distro: string, project: string, content: string, legacy: boolean) =>
    call<void>("docker_compose_save", { distro, project, content, legacy }),

  composeDelete: (distro: string, project: string) =>
    call<void>("docker_compose_delete", { distro, project }),

  composeAction: (
    distro: string,
    project: string,
    action: ComposeActionName,
    legacy: boolean,
    removeVolumes = false,
  ) => call<string>("docker_compose_action", { distro, project, action, legacy, removeVolumes }),

  startComposeLogs: async (
    distro: string,
    project: string,
    tail: number,
    legacy: boolean,
    session: number,
    onEvent: (event: LogsEvent) => void,
  ) => {
    const channel = new Channel<LogsEvent>();
    channel.onmessage = onEvent;
    await call<void>("docker_compose_logs_start", {
      distro,
      project,
      tail,
      legacy,
      session,
      onEvent: channel,
    });
  },

  // ==================== Engine configuration ====================

  engineConfigGet: (distro: string) => call<string>("docker_engine_config_get", { distro }),

  engineConfigSave: (distro: string, content: string) =>
    call<void>("docker_engine_config_save", { distro, content }),

  engineRestart: (distro: string) => call<string>("docker_engine_restart", { distro }),

  registryLogin: (distro: string, registry: string, username: string, password: string) =>
    call<string>("docker_registry_login", { distro, registry, username, password }),

  removeImage: (distro: string, id: string, force = false) =>
    call<void>("docker_remove_image", { distro, id, force }),

  pruneImages: (distro: string) => call<string>("docker_prune_images", { distro }),

  removeVolume: (distro: string, name: string) =>
    call<void>("docker_remove_volume", { distro, name }),

  pruneVolumes: (distro: string) => call<string>("docker_prune_volumes", { distro }),

  removeNetwork: (distro: string, id: string) =>
    call<void>("docker_remove_network", { distro, id }),

  openWindow: (distro: string) => call<void>("open_docker_window", { distro }),

  windowTarget: () => call<string | null>("docker_window_target"),
};
