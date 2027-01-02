/**
 * Types mirroring the Rust Docker backend (src-tauri/src/docker.rs).
 */

export type DockerErrorKind =
  | "notInstalled"
  | "daemonUnavailable"
  | "permissionDenied"
  | "timeout"
  | "invalidArgument"
  | "commandFailed"
  | "parse"
  | "wsl"
  | "distroNotRunning";

export interface DockerError {
  kind: DockerErrorKind;
  message: string;
}

export interface DockerEngine {
  distro: string;
  available: boolean;
  serverVersion: string | null;
  error: DockerError | null;
}

export interface DockerPortBinding {
  containerPort: string;
  hostIp: string | null;
  hostPort: string | null;
}

export interface DockerContainer {
  id: string;
  name: string;
  image: string;
  /** Full image ID; the name alone cannot tell which image an untagged row uses. */
  imageId?: string;
  /** Named volumes mounted by this container. */
  volumeNames?: string[];
  state: string;
  running: boolean;
  health: string | null;
  composeProject: string | null;
  composeService: string | null;
  ports: DockerPortBinding[];
}

export interface DockerImage {
  id: string;
  repoTags: string[];
  repoDigests: string[];
  created: string;
  size: number;
}

export interface DockerVolume {
  name: string;
  driver: string;
  mountpoint: string;
  scope: string;
  createdAt: string | null;
}

export interface DockerNetworkContainer {
  id: string;
  name: string;
  ipv4: string;
  ipv6: string;
}

export interface DockerNetwork {
  id: string;
  name: string;
  driver: string;
  scope: string;
  subnet?: string;
  internal: boolean;
  containers: DockerNetworkContainer[];
}

export interface DockerSnapshot {
  engine: DockerEngine;
  containers: DockerContainer[];
  images: DockerImage[];
  volumes: DockerVolume[];
  networks: DockerNetwork[];
  /** Compose availability, detected inside the same snapshot invocation. */
  compose?: ComposeTool;
  /**
   * Projects with a saved compose file, whether or not any of their containers
   * exist yet. A stack that was written but never started has no labels to find.
   */
  composeProjects?: string[];
  /**
   * Resource lists this snapshot could not read. The lists that did answer
   * still describe the same engine, so a partial snapshot keeps them.
   */
  errors: DockerError[];
}

export interface DockerLogs {
  stdout: string;
  stderr: string;
}

export interface DockerContainerStats {
  id: string;
  name: string;
  cpuPercent: number;
  memoryUsed: number;
  memoryLimit: number;
  memoryPercent: number;
  networkRx?: number;
  networkTx?: number;
  blockRead?: number;
  blockWrite?: number;
  pids?: number;
}

export type ContainerActionName = "start" | "stop" | "restart" | "remove" | "pause" | "unpause";

export interface DockerContainerMount {
  kind: string;
  name: string;
  source: string;
  destination: string;
  readOnly: boolean;
}

export interface DockerContainerNetworkInfo {
  name: string;
  ipv4Address: string;
  ipv6Address: string;
  gateway: string;
  macAddress: string;
  aliases: string[];
}

export interface DockerContainerProcess {
  pid: number;
  user: string;
  cpu: string;
  memory: string;
  elapsed: string;
  command: string;
}

export interface DockerEnvironmentVariable {
  key: string;
  value: string;
}

export interface DockerContainerDetail {
  id: string;
  name: string;
  image: string;
  imageId: string;
  created: string;
  command: string;
  restartPolicy: string;
  state: string;
  running: boolean;
  health: string | null;
  ports: DockerPortBinding[];
  mounts: DockerContainerMount[];
  networks: DockerContainerNetworkInfo[];
  environment: DockerEnvironmentVariable[];
  processes: DockerContainerProcess[];
}

export type DockerPruneTarget =
  | "danglingImages"
  | "unusedImages"
  | "stoppedContainers"
  | "unusedNetworks"
  | "unusedVolumes"
  | "buildCache";

/** One message on the stats channel: a sample, or the stream's final error. */
export type StatsEvent =
  | { type: "stats"; data: DockerContainerStats }
  | { type: "error"; data: DockerError };

// ==================== Container creation ====================

/** Mirrors `ContainerCreateSpec` and friends in `src-tauri/src/docker.rs`. The
 * Rust side is the authority: it validates every field and builds the argv, so
 * the UI cannot express a command the backend would refuse. */

export type MountKind = "bind" | "volume" | "tmpfs";

export type RestartPolicy = "no" | "always" | "unless-stopped" | "on-failure";

export interface PortSpec {
  containerPort: number;
  hostPort?: number | null;
  /** Bind the published port to one interface, e.g. 127.0.0.1. */
  hostIp?: string | null;
  protocol?: "tcp" | "udp" | "sctp" | null;
}

export interface MountSpec {
  /** Host path for a bind, volume name for a volume, absent for tmpfs. */
  source?: string | null;
  target: string;
  readOnly: boolean;
  kind: MountKind;
}

export interface EnvSpec {
  key: string;
  value: string;
}

export interface ContainerCreateSpec {
  image: string;
  name: string;
  restart?: string | null;
  ports: PortSpec[];
  mounts: MountSpec[];
  env: EnvSpec[];
  labels: EnvSpec[];
  networks: string[];
  networkAliases: string[];
  command: string[];
  entrypoint?: string | null;
  workingDir?: string | null;
  user?: string | null;
  hostname?: string | null;
  memory?: string | null;
  memoryReservation?: string | null;
  cpus?: string | null;
  cpuset?: string | null;
  privileged: boolean;
  publishAll: boolean;
  pullAlways: boolean;
}

// ==================== Container management ====================

/** Fields `docker update` can change; ports, env and mounts are immutable. */
export interface ContainerUpdateSpec {
  restart?: string | null;
  memory?: string | null;
  memorySwap?: string | null;
  cpus?: string | null;
  cpuset?: string | null;
}

export interface NetworkCreateSpec {
  name: string;
  driver?: string | null;
  subnet?: string | null;
  gateway?: string | null;
  ipRange?: string | null;
  internal: boolean;
  attachable: boolean;
  ipv6: boolean;
  labels: EnvSpec[];
}

export interface DiskUsageEntry {
  /** images | containers | volumes | buildCache */
  kind: string;
  total: number;
  active: number;
  size: number;
  reclaimable: number;
}

export interface DockerDiskUsage {
  entries: DiskUsageEntry[];
  totalSize: number;
  totalReclaimable: number;
}

export type PullEvent =
  | { type: "line"; data: string }
  | { type: "done" }
  | { type: "error"; data: DockerError };

/** Messages of a long-running Docker task (container create, compose action). */
export type TaskEvent =
  | { type: "command"; data: string }
  | { type: "line"; data: string }
  | { type: "done" }
  | { type: "error"; data: DockerError };

/** Messages of the `docker events` stream that drives event-based refreshes. */
export type EventsEvent =
  | { type: "event"; data: string }
  | { type: "done" }
  | { type: "error"; data: DockerError };

/** Resource scope of a snapshot request; `all` is the initial/action refresh. */
export type DockerSnapshotScope =
  | "all"
  | "containers"
  | "images"
  | "volumes"
  | "networks"
  | "engine";

export type LogsEvent =
  | { type: "line"; data: string }
  | { type: "done" }
  | { type: "error"; data: DockerError };

export interface ComposeTool {
  available: boolean;
  legacy: boolean;
  version: string | null;
}

// ==================== Compose ====================

export type ComposeActionName = "up" | "down" | "restart" | "stop" | "pull";
