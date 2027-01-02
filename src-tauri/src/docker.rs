//! Docker Engine access for WSL distributions.
//!
//! Every request runs the `docker` CLI inside the selected distribution through
//! the WSL executor and passes each argument as its own argv element: there is
//! no shell and no string interpolation, so user-supplied IDs and names cannot
//! break out into the distribution's shell.
//!
//! Structured results come from `docker inspect` JSON rather than the
//! human-readable CLI tables. Detection is per distribution, so the same code
//! works when several distros run their own Docker daemon.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Read};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::utils::looks_secret;
use crate::validation::validate_distro_name;
use crate::wsl::executor::wsl_command::CommandOutput;
use crate::wsl::executor::wsl_executor;
use crate::wsl::WslError;

/// Distro the Docker window should open with (or switch to when it already exists).
static DOCKER_WINDOW_TARGET: LazyLock<Mutex<Option<String>>> = LazyLock::new(|| Mutex::new(None));

const DEFAULT_LOG_TAIL: usize = 200;
const MAX_LOG_TAIL: usize = 10_000;
/// Upper bound for each captured stream, so a chatty container cannot send an
/// unbounded payload over IPC.
const MAX_LOG_BYTES: usize = 2 * 1024 * 1024;

// ==================== Types ====================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DockerErrorKind {
    NotInstalled,
    DaemonUnavailable,
    PermissionDenied,
    Timeout,
    InvalidArgument,
    CommandFailed,
    Parse,
    Wsl,
    DistroNotRunning,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerError {
    pub kind: DockerErrorKind,
    pub message: String,
}

impl DockerError {
    fn new(kind: DockerErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerEngine {
    pub distro: String,
    pub available: bool,
    pub server_version: Option<String>,
    pub error: Option<DockerError>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerPortBinding {
    /// Container-side port, e.g. `80/tcp`.
    pub container_port: String,
    pub host_ip: Option<String>,
    pub host_port: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainer {
    pub id: String,
    pub name: String,
    pub image: String,
    /// Full image ID (the name in `image` can be a tag or a short ID).
    pub image_id: String,
    /// Named volumes attached to this container, used to show volume consumers.
    pub volume_names: Vec<String>,
    pub state: String,
    pub running: bool,
    pub health: Option<String>,
    pub compose_project: Option<String>,
    pub compose_service: Option<String>,
    pub ports: Vec<DockerPortBinding>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerImage {
    pub id: String,
    pub repo_tags: Vec<String>,
    pub repo_digests: Vec<String>,
    /// RFC 3339 timestamp (the HTTP API reports epoch seconds; converted).
    pub created: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerVolume {
    pub name: String,
    pub driver: String,
    pub mountpoint: String,
    pub scope: String,
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerNetworkContainer {
    pub id: String,
    pub name: String,
    pub ipv4: String,
    pub ipv6: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerNetwork {
    pub id: String,
    pub name: String,
    pub driver: String,
    pub scope: String,
    pub subnet: String,
    pub internal: bool,
    pub containers: Vec<DockerNetworkContainer>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainerMount {
    pub kind: String,
    pub name: String,
    pub source: String,
    pub destination: String,
    pub read_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainerNetworkInfo {
    pub name: String,
    pub ipv4_address: String,
    pub ipv6_address: String,
    pub gateway: String,
    pub mac_address: String,
    pub aliases: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainerProcess {
    pub pid: u32,
    pub user: String,
    pub cpu: String,
    pub memory: String,
    pub elapsed: String,
    pub command: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerEnvironmentVariable {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainerDetail {
    pub id: String,
    pub name: String,
    pub image: String,
    pub image_id: String,
    pub created: String,
    pub command: String,
    pub restart_policy: String,
    pub state: String,
    pub running: bool,
    pub health: Option<String>,
    pub ports: Vec<DockerPortBinding>,
    pub mounts: Vec<DockerContainerMount>,
    pub networks: Vec<DockerContainerNetworkInfo>,
    pub environment: Vec<DockerEnvironmentVariable>,
    pub processes: Vec<DockerContainerProcess>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerLogs {
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainerStats {
    pub id: String,
    pub name: String,
    pub cpu_percent: f64,
    pub memory_used: u64,
    pub memory_limit: u64,
    pub memory_percent: f64,
    pub network_rx: u64,
    pub network_tx: u64,
    pub block_read: u64,
    pub block_write: u64,
    pub pids: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContainerAction {
    Start,
    Stop,
    Restart,
    Remove,
    Pause,
    Unpause,
}

impl ContainerAction {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "start" => Some(Self::Start),
            "stop" => Some(Self::Stop),
            "restart" => Some(Self::Restart),
            "remove" => Some(Self::Remove),
            "pause" => Some(Self::Pause),
            "unpause" => Some(Self::Unpause),
            _ => None,
        }
    }
}

// ==================== Management request types ====================

/// Fields `docker update` can change on a running container. Ports, env and
/// mounts are immutable in Docker; the UI offers "duplicate" for those.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContainerUpdateSpec {
    #[serde(default)]
    pub restart: Option<String>,
    #[serde(default)]
    pub memory: Option<String>,
    #[serde(default)]
    pub memory_swap: Option<String>,
    #[serde(default)]
    pub cpus: Option<String>,
    #[serde(default)]
    pub cpuset: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NetworkCreateSpec {
    pub name: String,
    #[serde(default)]
    pub driver: Option<String>,
    #[serde(default)]
    pub subnet: Option<String>,
    #[serde(default)]
    pub gateway: Option<String>,
    #[serde(default)]
    pub ip_range: Option<String>,
    #[serde(default)]
    pub internal: bool,
    #[serde(default)]
    pub attachable: bool,
    #[serde(default)]
    pub ipv6: bool,
    #[serde(default)]
    pub labels: Vec<EnvSpec>,
}

/// One row of `docker system df`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskUsageEntry {
    /// Stable English id the UI translates: images | containers | volumes | buildCache.
    pub kind: String,
    pub total: u64,
    pub active: u64,
    pub size: u64,
    pub reclaimable: u64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerDiskUsage {
    pub entries: Vec<DiskUsageEntry>,
    pub total_size: u64,
    pub total_reclaimable: u64,
}

/// Message pushed through the stats channel: a sample, or — when the stream
/// died before producing any — a single classified error.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "type", content = "data")]
pub enum StatsEvent {
    Stats(DockerContainerStats),
    Error(DockerError),
}

/// Messages of a `docker pull` stream: progress lines, a final success or
/// the classified failure that ended the stream.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "type", content = "data")]
pub enum PullEvent {
    Line(String),
    Done,
    Error(DockerError),
}

/// Messages of a long-running Docker command started from the UI: the exact
/// command line, its output, and how it ended.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "type", content = "data")]
pub enum TaskEvent {
    Command(String),
    Line(String),
    Done,
    Error(DockerError),
}

/// Messages of the `docker events` stream that drives event-based refreshes.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "type", content = "data")]
pub enum EventsEvent {
    Event(String),
    Done,
    Error(DockerError),
}

/// Messages of a `docker logs --follow` stream (container or compose).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "type", content = "data")]
pub enum LogsEvent {
    Line(String),
    Done,
    Error(DockerError),
}

/// Whether `docker compose` (v2 plugin) or `docker-compose` (v1) is present,
/// detected once per snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ComposeTool {
    pub available: bool,
    pub legacy: bool,
    pub version: Option<String>,
}

// ==================== Process plumbing ====================

fn validate_distro(distro: &str) -> Result<(), DockerError> {
    validate_distro_name(distro).map_err(|e| {
        DockerError::new(
            DockerErrorKind::InvalidArgument,
            format!("invalid distribution name: {}", e),
        )
    })
}

fn validate_ref(value: &str, what: &str) -> Result<(), DockerError> {
    let mut chars = value.chars();
    let valid_start = matches!(chars.next(), Some(c) if c.is_ascii_alphanumeric());
    let valid_rest = value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
    if !valid_start || !valid_rest || value.len() > 256 {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            format!("invalid {}: '{}'", what, value),
        ));
    }
    Ok(())
}

/// Image references (IDs, tags, registry paths, digests) contain characters
/// such as `:`, `/` and `@`, so they cannot use the strict container/volume
/// charset. Arguments are passed to `wsl --exec docker` as argv (no shell), and
/// the whitelist below still only allows Docker reference characters.
fn validate_image_ref(value: &str) -> Result<(), DockerError> {
    let valid = !value.is_empty()
        && value.len() <= 512
        && !value.starts_with('-')
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-' | ':' | '/' | '@'));
    if !valid {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            format!("invalid image: '{}'", value),
        ));
    }
    Ok(())
}

fn classify_failure(distro: &str, stderr: &str, stdout: &str) -> DockerError {
    let combined = format!("{}\n{}", stderr, stdout).to_lowercase();
    let message = if stderr.trim().is_empty() {
        stdout.trim().to_string()
    } else {
        stderr.trim().to_string()
    };

    // Permission first: "dial unix /var/run/docker.sock: connect: permission
    // denied" must not be reported as a stopped daemon.
    if combined.contains("permission denied") || combined.contains("got permission denied") {
        return DockerError::new(
            DockerErrorKind::PermissionDenied,
            format!(
                "permission denied for the Docker socket in '{}' (is the user in the docker group?)",
                distro
            ),
        );
    }
    // Daemon/socket problems next: messages like "network foo not found" or
    // "No such image" must not be misreported as a missing Docker CLI.
    if combined.contains("cannot connect to the docker daemon")
        || combined.contains("is the docker daemon running")
        || combined.contains("failed to connect to the docker daemon")
        || combined.contains("dial unix /var/run/docker.sock")
    {
        return DockerError::new(
            DockerErrorKind::DaemonUnavailable,
            format!("Docker daemon is not running in '{}'", distro),
        );
    }
    // Only signals that the executable itself is missing mean "not installed".
    if combined.contains("command not found")
        || combined.contains("executable file not found")
        || combined.contains("docker: not found")
        || combined.contains("docker: no such file or directory")
    {
        return DockerError::new(
            DockerErrorKind::NotInstalled,
            format!("docker is not installed in '{}'", distro),
        );
    }

    DockerError::new(
        DockerErrorKind::CommandFailed,
        if message.is_empty() {
            format!("docker command failed in '{}'", distro)
        } else {
            message
        },
    )
}

fn map_wsl_error(distro: &str, error: WslError) -> DockerError {
    match error {
        WslError::Timeout(message) => DockerError::new(
            DockerErrorKind::Timeout,
            format!("docker command timed out in '{}': {}", distro, message),
        ),
        other => DockerError::new(DockerErrorKind::Wsl, other.to_string()),
    }
}

fn run_docker_output(distro: &str, args: &[&str]) -> Result<CommandOutput, DockerError> {
    run_docker_command(distro, args, None)
}

/// `timeout_secs` is `None` for the shared default. Pulling an image as part of a
/// create can legitimately outlive that default, and a timeout there reads like
/// "the form was wrong" unless the call asks for more room.
///
/// Every call goes through `exec_program_with_stdin`, so both branches share one
/// plumbing path: the same pipe draining, the same kill-on-deadline and the same
/// output decoding inside the executor. Going through `exec_program` instead
/// would also leave the child's stdin attached to whatever the app's console is,
/// so a docker command that reads stdin would hang there rather than see EOF.
fn run_docker_command(
    distro: &str,
    args: &[&str],
    timeout_secs: Option<u64>,
) -> Result<CommandOutput, DockerError> {
    let secs = timeout_secs.unwrap_or_else(|| crate::settings::get_timeout_config().default_secs);
    let output = wsl_executor()
        .exec_program_with_stdin(distro, None, "docker", args, &[], false, secs)
        .map_err(|error| map_wsl_error(distro, error))?;
    if !output.success {
        return Err(classify_failure(distro, &output.stderr, &output.stdout));
    }
    Ok(output)
}

fn run_docker(distro: &str, args: &[&str]) -> Result<String, DockerError> {
    run_docker_output(distro, args).map(|output| output.stdout)
}

fn parse_inspect_array(stdout: &str, what: &str) -> Result<Vec<Value>, DockerError> {
    let value: Value = serde_json::from_str(stdout.trim()).map_err(|e| {
        DockerError::new(
            DockerErrorKind::Parse,
            format!("failed to parse docker {} inspect output: {}", what, e),
        )
    })?;
    value.as_array().cloned().ok_or_else(|| {
        DockerError::new(
            DockerErrorKind::Parse,
            format!("docker {} inspect output was not a JSON array", what),
        )
    })
}

fn str_at(value: &Value, pointer: &str) -> Option<String> {
    value
        .pointer(pointer)
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn string_array(value: &Value, pointer: &str) -> Vec<String> {
    value
        .pointer(pointer)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// `wsl -d <distro> --exec ...` starts a stopped distribution, so every Docker
/// command verifies the distribution is running first. The running list is
/// cached briefly so parallel commands of one refresh share a single
/// `wsl -l --running`. The TTL is deliberately short: within it, a distro that
/// was stopped externally can still pass the check and be started again.
fn ensure_distro_running(distro: &str) -> Result<(), DockerError> {
    use std::time::{Duration, Instant};

    static CACHE: LazyLock<Mutex<Option<(Instant, Vec<String>)>>> =
        LazyLock::new(|| Mutex::new(None));
    const TTL: Duration = Duration::from_millis(500);

    let now = Instant::now();
    let cached = CACHE.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let running = match cached {
        Some((at, names)) if now.duration_since(at) < TTL => names,
        _ => {
            let names = crate::wsl::list_running_distribution_names().map_err(|error| {
                DockerError::new(
                    DockerErrorKind::Wsl,
                    format!("failed to list running distributions: {}", error),
                )
            })?;
            *CACHE.lock().unwrap_or_else(|e| e.into_inner()) = Some((now, names.clone()));
            names
        }
    };

    if running.iter().any(|name| name.eq_ignore_ascii_case(distro)) {
        Ok(())
    } else {
        Err(DockerError::new(
            DockerErrorKind::DistroNotRunning,
            format!("distribution '{}' is not running", distro),
        ))
    }
}

// ==================== Containers ====================

/// Containers that still hold resources (and appear in `docker stats`): the
/// CLI inspect `State.Running` flag disagrees with the list API for `paused`
/// containers, so both paths derive this from the status string instead.
fn state_is_running(state: &str) -> bool {
    matches!(state, "running" | "paused")
}

fn parse_container(container: Value) -> DockerContainer {
    let state = str_at(&container, "/State/Status").unwrap_or_else(|| "unknown".to_string());
    DockerContainer {
        id: str_at(&container, "/Id").unwrap_or_default(),
        name: str_at(&container, "/Name")
            .unwrap_or_default()
            .trim_start_matches('/')
            .to_string(),
        image: str_at(&container, "/Config/Image")
            .or_else(|| str_at(&container, "/Image"))
            .unwrap_or_default(),
        image_id: str_at(&container, "/Image").unwrap_or_default(),
        volume_names: volume_names_from_mounts(container.get("Mounts")),
        running: state_is_running(&state),
        state,
        health: str_at(&container, "/State/Health/Status"),
        compose_project: str_at(&container, "/Config/Labels/com.docker.compose.project"),
        compose_service: str_at(&container, "/Config/Labels/com.docker.compose.service"),
        ports: parse_ports(container.pointer("/NetworkSettings/Ports")),
    }
}

/// Same container, from the `GET /containers/json?all=1` HTTP response.
/// That shape omits `State.Health`, so the health word is read from the
/// trailing parenthesised part of `Status` (e.g. `Up 3 hours (healthy)`).
fn parse_container_http(container: &Value) -> DockerContainer {
    let state = str_at(container, "/State").unwrap_or_else(|| "unknown".to_string());
    DockerContainer {
        id: str_at(container, "/Id").unwrap_or_default(),
        name: str_at(container, "/Names/0")
            .unwrap_or_default()
            .trim_start_matches('/')
            .to_string(),
        image: str_at(container, "/Image").unwrap_or_default(),
        image_id: str_at(container, "/ImageID").unwrap_or_default(),
        volume_names: volume_names_from_mounts(container.get("Mounts")),
        running: state_is_running(&state),
        state,
        health: health_from_status(&str_at(container, "/Status").unwrap_or_default()),
        compose_project: str_at(container, "/Labels/com.docker.compose.project"),
        compose_service: str_at(container, "/Labels/com.docker.compose.service"),
        ports: parse_http_ports(container.get("Ports")),
    }
}

/// Named volumes attached to a container. `/containers/json` and
/// `docker inspect` both expose `/Mounts` with the same Type/Name fields.
fn volume_names_from_mounts(mounts: Option<&Value>) -> Vec<String> {
    let mut names = Vec::new();
    if let Some(items) = mounts.and_then(Value::as_array) {
        for mount in items {
            if str_at(mount, "/Type").as_deref() != Some("volume") {
                continue;
            }
            if let Some(name) = str_at(mount, "/Name") {
                if !name.is_empty() && !names.contains(&name) {
                    names.push(name);
                }
            }
        }
    }
    names
}

/// IPAM subnet from `/networks` / `docker network inspect`. Engines without
/// IPAM (host/none) simply leave it empty.
fn network_subnet(network: &Value) -> String {
    network
        .pointer("/IPAM/Config")
        .and_then(Value::as_array)
        .and_then(|configs| configs.first())
        .and_then(|config| str_at(config, "/Subnet"))
        .unwrap_or_default()
}

/// Extract the health word Docker appends to the human `Status` text.
fn health_from_status(status: &str) -> Option<String> {
    let rest = status.trim().strip_suffix(')')?;
    let (_, keyword) = rest.rsplit_once('(')?;
    match keyword.trim() {
        "healthy" => Some("healthy".to_string()),
        "unhealthy" => Some("unhealthy".to_string()),
        "health: starting" => Some("starting".to_string()),
        _ => None,
    }
}

/// `Ports` in `/containers/json`: `{PrivatePort, PublicPort?, Type, IP?}`.
fn parse_http_ports(ports: Option<&Value>) -> Vec<DockerPortBinding> {
    let mut result = Vec::new();
    if let Some(items) = ports.and_then(Value::as_array) {
        for item in items {
            let Some(private_port) = item.get("PrivatePort").and_then(Value::as_u64) else {
                continue;
            };
            let protocol = item.get("Type").and_then(Value::as_str).unwrap_or("tcp");
            result.push(DockerPortBinding {
                container_port: format!("{}/{}", private_port, protocol),
                host_ip: str_at(item, "/IP"),
                host_port: item
                    .get("PublicPort")
                    .and_then(Value::as_u64)
                    .map(|port| port.to_string()),
            });
        }
    }
    sort_ports(result)
}

fn parse_ports(ports: Option<&Value>) -> Vec<DockerPortBinding> {
    let mut result = Vec::new();
    if let Some(map) = ports.and_then(Value::as_object) {
        for (container_port, bindings) in map {
            match bindings.as_array() {
                Some(bindings) if !bindings.is_empty() => {
                    for binding in bindings {
                        result.push(DockerPortBinding {
                            container_port: container_port.clone(),
                            host_ip: str_at(binding, "/HostIp"),
                            host_port: str_at(binding, "/HostPort"),
                        });
                    }
                }
                _ => result.push(DockerPortBinding {
                    container_port: container_port.clone(),
                    host_ip: None,
                    host_port: None,
                }),
            }
        }
    }
    sort_ports(result)
}

fn sort_ports(mut result: Vec<DockerPortBinding>) -> Vec<DockerPortBinding> {
    result.sort_by(|a, b| {
        a.container_port
            .cmp(&b.container_port)
            .then_with(|| a.host_port.cmp(&b.host_port))
    });
    result
}

pub fn container_action(
    distro: &str,
    container: &str,
    action: ContainerAction,
) -> Result<(), DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    validate_ref(container, "container")?;
    match action {
        ContainerAction::Start => {
            run_docker(distro, &["start", container])?;
        }
        ContainerAction::Stop => {
            run_docker(distro, &["stop", container])?;
        }
        ContainerAction::Restart => {
            run_docker(distro, &["restart", container])?;
        }
        ContainerAction::Remove => {
            run_docker(distro, &["rm", "-f", container])?;
        }
        ContainerAction::Pause => {
            run_docker(distro, &["pause", container])?;
        }
        ContainerAction::Unpause => {
            run_docker(distro, &["unpause", container])?;
        }
    }
    Ok(())
}

pub fn container_logs(
    distro: &str,
    container: &str,
    tail: Option<usize>,
) -> Result<DockerLogs, DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    validate_ref(container, "container")?;
    let tail = tail.unwrap_or(DEFAULT_LOG_TAIL);
    if tail == 0 || tail > MAX_LOG_TAIL {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            format!("log tail must be between 1 and {}", MAX_LOG_TAIL),
        ));
    }
    let tail_arg = tail.to_string();
    let output = run_docker_output(
        distro,
        &["logs", "--timestamps", "--tail", &tail_arg, container],
    )?;
    Ok(DockerLogs {
        stdout: truncate_stream(output.stdout),
        stderr: truncate_stream(output.stderr),
    })
}

/// Quote one argv word for the read-only "start command" row in the details
/// dialog. This never goes back to a shell; it only keeps argument boundaries
/// visible to the user.
fn quote_command_arg(arg: &str) -> String {
    if arg.is_empty() {
        return "\"\"".to_string();
    }
    let plain = arg.chars().all(|c| {
        c.is_ascii_alphanumeric()
            || matches!(c, '_' | '.' | '/' | ':' | '@' | '%' | '+' | '=' | ',' | '-')
    });
    if plain {
        arg.to_string()
    } else {
        format!("'{}'", arg.replace('\'', "'\\''"))
    }
}

fn container_command(value: &Value) -> String {
    let mut parts = Vec::new();
    for pointer in ["/Config/Entrypoint", "/Config/Cmd"] {
        if let Some(items) = value.pointer(pointer).and_then(Value::as_array) {
            for item in items {
                if let Some(arg) = item.as_str() {
                    parts.push(quote_command_arg(arg));
                }
            }
        }
    }
    parts.join(" ")
}

fn container_restart_policy(value: &Value) -> String {
    let name = str_at(value, "/HostConfig/RestartPolicy/Name").unwrap_or_default();
    let retries = value
        .pointer("/HostConfig/RestartPolicy/MaximumRetryCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if name == "on-failure" && retries > 0 {
        format!("on-failure:{}", retries)
    } else if name.is_empty() {
        "no".to_string()
    } else {
        name
    }
}

fn parse_container_environment(value: &Value) -> Vec<DockerEnvironmentVariable> {
    let mut result = Vec::new();
    if let Some(items) = value.pointer("/Config/Env").and_then(Value::as_array) {
        for item in items {
            let Some(entry) = item.as_str() else {
                continue;
            };
            let (key, value) = entry.split_once('=').unwrap_or((entry, ""));
            result.push(DockerEnvironmentVariable {
                key: key.to_string(),
                value: value.to_string(),
            });
        }
    }
    result
}

fn parse_container_mounts(value: &Value) -> Vec<DockerContainerMount> {
    let mut result = Vec::new();
    if let Some(items) = value.get("Mounts").and_then(Value::as_array) {
        for mount in items {
            result.push(DockerContainerMount {
                kind: str_at(mount, "/Type").unwrap_or_default(),
                name: str_at(mount, "/Name").unwrap_or_default(),
                source: str_at(mount, "/Source").unwrap_or_default(),
                destination: str_at(mount, "/Destination").unwrap_or_default(),
                read_only: mount
                    .get("RW")
                    .and_then(Value::as_bool)
                    .map(|rw| !rw)
                    .unwrap_or(false),
            });
        }
    }
    result
}

fn parse_container_network_info(value: &Value) -> Vec<DockerContainerNetworkInfo> {
    let mut result = Vec::new();
    if let Some(networks) = value
        .pointer("/NetworkSettings/Networks")
        .and_then(Value::as_object)
    {
        for (name, endpoint) in networks {
            result.push(DockerContainerNetworkInfo {
                name: name.clone(),
                ipv4_address: str_at(endpoint, "/IPAddress").unwrap_or_default(),
                ipv6_address: str_at(endpoint, "/GlobalIPv6Address").unwrap_or_default(),
                gateway: str_at(endpoint, "/Gateway").unwrap_or_default(),
                mac_address: str_at(endpoint, "/MacAddress").unwrap_or_default(),
                aliases: string_array(endpoint, "/Aliases"),
            });
        }
    }
    result.sort_by(|a, b| a.name.cmp(&b.name));
    result
}

fn parse_container_processes(stdout: &str) -> Vec<DockerContainerProcess> {
    let mut result = Vec::new();
    for line in stdout.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 6 {
            continue;
        }
        let Ok(pid) = parts[0].parse::<u32>() else {
            continue;
        };
        result.push(DockerContainerProcess {
            pid,
            user: parts[1].to_string(),
            cpu: parts[2].to_string(),
            memory: parts[3].to_string(),
            elapsed: parts[4].to_string(),
            command: parts[5..].join(" "),
        });
    }
    result
}

fn read_container_processes(distro: &str, container: &str) -> Vec<DockerContainerProcess> {
    // `docker top` accepts ps arguments on Linux. Some minimal distributions
    // reject -eo; the default output is still parseable when its first column
    // is a PID, and an empty list is safer than failing the whole details view.
    for args in [
        vec!["top", container, "-eo", "pid,user,pcpu,pmem,etime,args"],
        vec!["top", container],
    ] {
        if let Ok(output) = run_docker_output(distro, &args) {
            let processes = parse_container_processes(&output.stdout);
            if !processes.is_empty() {
                return processes;
            }
        }
    }
    Vec::new()
}

fn parse_container_detail(
    container: &Value,
    processes: Vec<DockerContainerProcess>,
) -> DockerContainerDetail {
    let state = str_at(container, "/State/Status").unwrap_or_else(|| "unknown".to_string());
    let running = container
        .pointer("/State/Running")
        .and_then(Value::as_bool)
        .unwrap_or_else(|| state_is_running(&state));
    DockerContainerDetail {
        id: str_at(container, "/Id").unwrap_or_default(),
        name: str_at(container, "/Name")
            .unwrap_or_default()
            .trim_start_matches('/')
            .to_string(),
        image: str_at(container, "/Config/Image")
            .or_else(|| str_at(container, "/Image"))
            .unwrap_or_default(),
        image_id: str_at(container, "/Image").unwrap_or_default(),
        created: str_at(container, "/Created").unwrap_or_default(),
        command: container_command(container),
        restart_policy: container_restart_policy(container),
        state,
        running,
        health: str_at(container, "/State/Health/Status"),
        ports: parse_ports(container.pointer("/NetworkSettings/Ports")),
        mounts: parse_container_mounts(container),
        networks: parse_container_network_info(container),
        environment: parse_container_environment(container),
        processes,
    }
}

pub fn container_details(
    distro: &str,
    container: &str,
) -> Result<DockerContainerDetail, DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    validate_ref(container, "container")?;
    let output = run_docker_output(distro, &["inspect", container])?;
    let values = parse_inspect_array(&output.stdout, "container")?;
    let value = values.into_iter().next().ok_or_else(|| {
        DockerError::new(
            DockerErrorKind::Parse,
            "docker inspect returned no container details",
        )
    })?;
    let running = value
        .pointer("/State/Running")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let processes = if running {
        read_container_processes(distro, container)
    } else {
        Vec::new()
    };
    Ok(parse_container_detail(&value, processes))
}

// ==================== Container creation ====================
// ==================== Container creation ====================

// Bounds that keep one `docker run` far below the distro's `execve` argv limit
// and stop a form from becoming an unbounded paste target.
const MAX_PORTS: usize = 64;
const MAX_MOUNTS: usize = 64;
const MAX_ENV: usize = 128;
const MAX_LABELS: usize = 64;
const MAX_NETWORKS: usize = 16;
const MAX_ALIASES: usize = 16;
const MAX_COMMAND_WORDS: usize = 64;
const MAX_ARGV: usize = 800;
/// Character budget for the argv as it will be handed to `wsl.exe`. Windows
/// caps a command line at 32,767 characters, and `+3` per element above accounts
/// for quoting and a space, so this stays comfortably inside it.
const MAX_ARGV_BYTES: usize = 24_000;
const MAX_ENV_VALUE_LEN: usize = 8 * 1024;
const MAX_PATH_LEN: usize = 4096;
const MAX_TOKEN_LEN: usize = 1024;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortSpec {
    pub container_port: u16,
    #[serde(default)]
    pub host_port: Option<u16>,
    #[serde(default)]
    pub host_ip: Option<String>,
    #[serde(default)]
    pub protocol: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MountKind {
    Bind,
    Volume,
    Tmpfs,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MountSpec {
    /// Bind host path or named volume. A tmpfs mount has none.
    #[serde(default)]
    pub source: Option<String>,
    pub target: String,
    #[serde(default)]
    pub read_only: bool,
    pub kind: MountKind,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnvSpec {
    pub key: String,
    #[serde(default)]
    pub value: String,
}

/// Everything the create form collects. Field names map one-to-one onto the
/// `docker run` options in `build_create_args`; nothing here reaches a shell.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContainerCreateSpec {
    pub image: String,
    pub name: String,
    #[serde(default)]
    pub restart: Option<String>,
    #[serde(default)]
    pub ports: Vec<PortSpec>,
    #[serde(default)]
    pub mounts: Vec<MountSpec>,
    #[serde(default)]
    pub env: Vec<EnvSpec>,
    #[serde(default)]
    pub labels: Vec<EnvSpec>,
    #[serde(default)]
    pub networks: Vec<String>,
    #[serde(default)]
    pub network_aliases: Vec<String>,
    #[serde(default)]
    pub command: Vec<String>,
    #[serde(default)]
    pub entrypoint: Option<String>,
    #[serde(default)]
    pub working_dir: Option<String>,
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default)]
    pub hostname: Option<String>,
    #[serde(default)]
    pub memory: Option<String>,
    #[serde(default)]
    pub memory_reservation: Option<String>,
    #[serde(default)]
    pub cpus: Option<String>,
    #[serde(default)]
    pub cpuset: Option<String>,
    #[serde(default)]
    pub privileged: bool,
    #[serde(default)]
    pub publish_all: bool,
    /// `--pull always`: refuse a stale local copy of the tag.
    #[serde(default)]
    pub pull_always: bool,
}

fn invalid(what: &str, value: &str) -> DockerError {
    DockerError::new(
        DockerErrorKind::InvalidArgument,
        format!("invalid {}: '{}'", what, value),
    )
}

fn too_many(what: &str, limit: usize) -> DockerError {
    DockerError::new(
        DockerErrorKind::InvalidArgument,
        format!("too many {}: the limit is {}", what, limit),
    )
}

/// Docker's own name rule: alphanumerics plus `_`, `.` and `-`, starting with an
/// alphanumeric.
fn validate_container_name(value: &str) -> Result<(), DockerError> {
    let valid = !value.is_empty()
        && value.len() <= 128
        && value
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
    if !valid {
        return Err(invalid("container name", value));
    }
    Ok(())
}

/// A single-token option value. The leading `-` is refused even though nothing
/// here goes through a shell: `wsl --exec docker -w -x /app` would hand `-x` to
/// the CLI as the working directory's flag instead of its value.
fn validate_option_value(value: &str, what: &str, max_len: usize) -> Result<(), DockerError> {
    let valid = !value.is_empty()
        && value.len() <= max_len
        && !value.starts_with('-')
        && !value.chars().any(|c| (c as u32) < 0x20 || (c as u32) == 0x7f);
    if !valid {
        return Err(invalid(what, value));
    }
    Ok(())
}

/// Absolute path inside the distribution. `..` is refused so a bind source
/// cannot be quietly rewritten by the kernel's path resolution after we have
/// shown the preview.
fn validate_abs_path(value: &str, what: &str) -> Result<(), DockerError> {
    validate_option_value(value, what, MAX_PATH_LEN)?;
    if !value.starts_with('/') || value.split('/').any(|segment| segment == "..") {
        return Err(invalid(what, value));
    }
    Ok(())
}

fn validate_env_key(value: &str) -> Result<(), DockerError> {
    let mut chars = value.chars();
    let valid = value.len() <= 256
        && chars
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_');
    if !valid {
        return Err(invalid("environment variable name", value));
    }
    Ok(())
}

/// Values are free text (that is the point of an env var), so only the shapes
/// that would break the argv contract are refused.
fn validate_env_value(value: &str) -> Result<(), DockerError> {
    let valid = value.len() <= MAX_ENV_VALUE_LEN
        && !value
            .chars()
            .any(|c| (c as u32) < 0x20 && c != '\t' || (c as u32) == 0x7f);
    if !valid {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            "environment value must be plain text of at most 8192 characters".to_string(),
        ));
    }
    Ok(())
}

/// Label keys are freer than env keys (dots and dashes are conventional) but
/// still cannot contain the separator or look like an option.
fn validate_label_key(value: &str) -> Result<(), DockerError> {
    let valid = !value.is_empty()
        && value.len() <= 256
        && !value.starts_with('-')
        && !value.contains('=')
        && !value.chars().any(|c| (c as u32) < 0x20 || (c as u32) == 0x7f);
    if !valid {
        return Err(invalid("label name", value));
    }
    Ok(())
}

fn validate_restart(value: &str) -> Result<(), DockerError> {
    let retry_ok = value.strip_prefix("on-failure:").map_or(false, |retries| {
        retries
            .parse::<u32>()
            .map_or(false, |n| n > 0 && n <= 1000)
    });
    let valid = matches!(value, "no" | "always" | "unless-stopped") || value == "on-failure" || retry_ok;
    if !valid {
        return Err(invalid("restart policy", value));
    }
    Ok(())
}

/// `docker` sizes: plain bytes or a binary suffix (`512k`, `1g`, `1024m`).
fn validate_size(value: &str, what: &str) -> Result<(), DockerError> {
    let (number, unit) = match value.chars().last() {
        Some(last) if !last.is_ascii_digit() => value.split_at(value.len() - last.len_utf8()),
        _ => (value, ""),
    };
    let number_ok = !number.is_empty()
        && number.len() <= 16
        && number
            .chars()
            .all(|c| c.is_ascii_digit() || c == '.')
        && number
            .parse::<f64>()
            .ok()
            .is_some_and(|amount| amount.is_finite() && amount > 0.0);
    let unit_ok = unit.is_empty()
        || matches!(unit, "b" | "B" | "k" | "K" | "m" | "M" | "g" | "G");
    if !number_ok || !unit_ok {
        return Err(invalid(what, value));
    }
    Ok(())
}

fn validate_cpus(value: &str) -> Result<(), DockerError> {
    let valid = value.len() <= 16
        && value
            .chars()
            .all(|c| c.is_ascii_digit() || c == '.')
        && value
            .parse::<f64>()
            .ok()
            .is_some_and(|amount| amount.is_finite() && amount > 0.0);
    if !valid {
        return Err(invalid("CPU limit", value));
    }
    Ok(())
}

/// CPU list syntax: `0`, `0-3`, `0,2,4-7`.
fn validate_cpuset(value: &str) -> Result<(), DockerError> {
    let valid = !value.is_empty()
        && value.len() <= 256
        && !value.starts_with('-')
        && value
            .chars()
            .all(|c| c.is_ascii_digit() || c == ',' || c == '-');
    if !valid {
        return Err(invalid("CPU set", value));
    }
    Ok(())
}

/// Words after `--`: the CLI stops parsing its own options there, so a leading
/// `-` is legitimate (e.g. `sh -c`). An empty word is not — `docker run … -- ''`
/// starts a container whose argv contains an empty program name, which fails at
/// start and leaves the name reserved for the retry.
fn validate_command_word(value: &str) -> Result<(), DockerError> {
    let valid = !value.is_empty()
        && value.len() <= MAX_TOKEN_LEN
        && !value.chars().any(|c| (c as u32) < 0x20 || (c as u32) == 0x7f);
    if !valid {
        return Err(invalid("command argument", value));
    }
    Ok(())
}

/// Docker's published-port syntax needs an IPv6 host in brackets
/// (`[::1]:8080:80/tcp`); without them the CLI splits on the wrong colons.
fn bracketed_ipv6(ip: &str) -> String {
    if ip.contains(':') {
        format!("[{}]", ip)
    } else {
        ip.to_string()
    }
}

fn port_arg(port: &PortSpec) -> Result<String, DockerError> {
    if port.container_port == 0 {
        return Err(invalid("container port", "0"));
    }
    let protocol = match port.protocol.as_deref().map(str::trim) {
        None | Some("") => "tcp",
        Some("tcp") => "tcp",
        Some("udp") => "udp",
        Some("sctp") => "sctp",
        Some(other) => return Err(invalid("protocol", other)),
    };
    let mut out = String::new();
    if let Some(ip) = port.host_ip.as_deref().map(str::trim).filter(|ip| !ip.is_empty()) {
        // An IP literal only: a hostname here would be a DNS lookup the CLI
        // cannot do the way the user expects, and the grammar is easy to get
        // wrong, so `IpAddr` decides.
        if ip.parse::<std::net::IpAddr>().is_err() {
            return Err(invalid("host IP", ip));
        }
        if port.host_port.is_none() {
            return Err(DockerError::new(
                DockerErrorKind::InvalidArgument,
                format!("host IP '{}' needs a host port", ip),
            ));
        }
        out.push_str(&bracketed_ipv6(ip));
        out.push(':');
    }
    if let Some(host) = port.host_port {
        out.push_str(&host.to_string());
        out.push(':');
    }
    out.push_str(&port.container_port.to_string());
    out.push('/');
    out.push_str(protocol);
    Ok(out)
}

/// Paths inside `--mount type=bind,source=…,target=…` are split on `,` and `=`
/// by the CLI, so a path containing either would silently change the mount's
/// meaning (or error out with a confusing message). Linux allows both, so the
/// form refuses them instead of emitting something other than what it shows.
fn validate_mount_path(value: &str, what: &str) -> Result<(), DockerError> {
    validate_abs_path(value, what)?;
    if value.contains(',') || value.contains('=') {
        return Err(invalid(what, value));
    }
    Ok(())
}

fn mount_arg(mount: &MountSpec) -> Result<String, DockerError> {
    validate_mount_path(mount.target.trim(), "mount target")?;
    let mut parts: Vec<String> = Vec::with_capacity(4);
    match mount.kind {
        MountKind::Bind => {
            let source = mount
                .source
                .as_deref()
                .filter(|source| !source.trim().is_empty())
                .ok_or_else(|| invalid("bind source", ""))?;
            validate_mount_path(source.trim(), "bind source")?;
            parts.push("type=bind".to_string());
            parts.push(format!("source={}", source.trim()));
        }
        MountKind::Volume => {
            let source = mount
                .source
                .as_deref()
                .filter(|source| !source.trim().is_empty())
                .ok_or_else(|| invalid("volume name", ""))?;
            validate_ref(source.trim(), "volume name")
                .map_err(|_| invalid("volume name", source))?;
            parts.push("type=volume".to_string());
            parts.push(format!("source={}", source.trim()));
        }
        MountKind::Tmpfs => {
            if mount.source.as_deref().is_some_and(|s| !s.trim().is_empty()) {
                return Err(DockerError::new(
                    DockerErrorKind::InvalidArgument,
                    "a tmpfs mount has no source".to_string(),
                ));
            }
            parts.push("type=tmpfs".to_string());
        }
    }
    parts.push(format!("target={}", mount.target.trim()));
    if mount.read_only {
        parts.push("readonly".to_string());
    }
    Ok(parts.join(","))
}

/// Build the `docker run` argv. Pure, so the injection rules and the exact
/// argument order are covered by unit tests instead of by a live daemon.
fn build_create_args(spec: &ContainerCreateSpec) -> Result<Vec<String>, DockerError> {
    validate_image_ref(&spec.image)?;
    validate_container_name(&spec.name)?;
    if spec.ports.len() > MAX_PORTS {
        return Err(too_many("port mappings", MAX_PORTS));
    }
    if spec.mounts.len() > MAX_MOUNTS {
        return Err(too_many("mounts", MAX_MOUNTS));
    }
    if spec.env.len() > MAX_ENV {
        return Err(too_many("environment variables", MAX_ENV));
    }
    if spec.labels.len() > MAX_LABELS {
        return Err(too_many("labels", MAX_LABELS));
    }
    if spec.networks.len() > MAX_NETWORKS {
        return Err(too_many("networks", MAX_NETWORKS));
    }
    if spec.network_aliases.len() > MAX_ALIASES {
        return Err(too_many("network aliases", MAX_ALIASES));
    }
    if spec.command.len() > MAX_COMMAND_WORDS {
        return Err(too_many("command arguments", MAX_COMMAND_WORDS));
    }

    let mut args: Vec<String> = vec![
        "run".to_string(),
        "--detach".to_string(),
        "--name".to_string(),
        spec.name.clone(),
    ];

    if let Some(restart) = spec.restart.as_deref().map(str::trim) {
        if !restart.is_empty() {
            validate_restart(restart)?;
            args.push("--restart".to_string());
            args.push(restart.to_string());
        }
    }
    if spec.pull_always {
        args.push("--pull".to_string());
        args.push("always".to_string());
    }
    if spec.publish_all {
        args.push("-P".to_string());
    }

    for (flag, label, value, kind) in [
        ("-w", "working directory", &spec.working_dir, FieldKind::Path),
        ("-u", "user", &spec.user, FieldKind::Token),
        ("--hostname", "hostname", &spec.hostname, FieldKind::Token),
        ("--entrypoint", "entrypoint", &spec.entrypoint, FieldKind::Token),
        ("--memory", "memory limit", &spec.memory, FieldKind::Size),
        (
            "--memory-reservation",
            "memory reservation",
            &spec.memory_reservation,
            FieldKind::Size,
        ),
        ("--cpus", "CPU limit", &spec.cpus, FieldKind::Cpus),
        ("--cpuset-cpus", "CPU set", &spec.cpuset, FieldKind::Cpuset),
    ] {
        let Some(raw) = value else { continue };
        let value = raw.trim();
        if value.is_empty() {
            continue;
        }
        match kind {
            FieldKind::Path => validate_abs_path(value, label)?,
            FieldKind::Size => validate_size(value, label)?,
            FieldKind::Cpus => validate_cpus(value)?,
            FieldKind::Cpuset => validate_cpuset(value)?,
            FieldKind::Token => validate_option_value(value, label, MAX_TOKEN_LEN)?,
        }
        args.push(flag.to_string());
        args.push(value.to_string());
    }

    for port in &spec.ports {
        args.push("-p".to_string());
        args.push(port_arg(port)?);
    }
    for mount in &spec.mounts {
        args.push("--mount".to_string());
        args.push(mount_arg(mount)?);
    }
    for entry in &spec.env {
        validate_env_key(&entry.key)?;
        validate_env_value(&entry.value)?;
        args.push("-e".to_string());
        args.push(format!("{}={}", entry.key, entry.value));
    }
    for label in &spec.labels {
        validate_label_key(&label.key)?;
        validate_env_value(&label.value)?;
        args.push("-l".to_string());
        args.push(format!("{}={}", label.key, label.value));
    }
    for network in &spec.networks {
        let network = network.trim();
        if network.is_empty() {
            continue;
        }
        validate_ref(network, "network").map_err(|_| invalid("network", network))?;
        args.push("--network".to_string());
        args.push(network.to_string());
    }
    for alias in &spec.network_aliases {
        let alias = alias.trim();
        if alias.is_empty() {
            continue;
        }
        validate_ref(alias, "network alias").map_err(|_| invalid("network alias", alias))?;
        args.push("--network-alias".to_string());
        args.push(alias.to_string());
    }
    if spec.privileged {
        args.push("--privileged".to_string());
    }

    args.push(spec.image.clone());

    // `--` keeps the container's own command from being read as more docker
    // flags, which is why command words only need the control-character guard.
    if !spec.command.is_empty() {
        args.push("--".to_string());
        for word in &spec.command {
            validate_command_word(word)?;
            args.push(word.clone());
        }
    }

    if args.len() > MAX_ARGV {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            format!(
                "too many arguments for one docker run ({} > {})",
                args.len(),
                MAX_ARGV
            ),
        ));
    }
    // The binding limit is not the element count but the length of the Windows
    // command line that carries it: `CreateProcess` caps that at 32,767
    // characters, and blowing it fails inside the spawn with an obscure OS error
    // instead of here. Env and label values are the fields that can grow.
    let bytes: usize = args.iter().map(|arg| arg.len() + 3).sum();
    if bytes > MAX_ARGV_BYTES {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            format!(
                "the form produces too much command text ({} characters, the limit is {}); move long values into a file the container reads",
                bytes,
                MAX_ARGV_BYTES
            ),
        ));
    }
    Ok(args)
}

#[derive(Clone, Copy)]
enum FieldKind {
    Path,
    Size,
    Cpus,
    Cpuset,
    Token,
}

/// Render one argv element for the preview. Bracketed IPv6 addresses and the
/// characters Docker puts in front of them stay unquoted so the preview reads
/// like the command users would type; everything else is quoted for display.
fn preview_word(value: &str) -> String {
    let plain = !value.is_empty()
        && value.chars().all(|c| {
            c.is_ascii_alphanumeric()
                || matches!(c, '_' | '.' | '-' | '/' | ':' | '=' | '@' | '+' | ',' | '%' | '[' | ']')
        });
    if plain {
        return value.to_string();
    }
    let mut quoted = String::from("'");
    for ch in value.chars() {
        if ch == '\'' {
            quoted.push_str("'\\''");
        } else {
            quoted.push(ch);
        }
    }
    quoted.push('\'');
    quoted
}

/// Human-readable form of the argv vector. The app never executes this string;
/// it is shown so the user can see what the form actually means.
fn preview_command(args: &[String]) -> String {
    let mut out = String::from("docker");
    let mut masks_next = false;
    for arg in args {
        out.push(' ');
        if masks_next {
            masks_next = false;
            match arg.split_once('=') {
                Some((key, _)) if looks_secret(key) => {
                    out.push_str(&preview_word(&format!("{}=***", key)))
                }
                _ => out.push_str(&preview_word(arg)),
            }
            continue;
        }
        masks_next = arg == "-e";
        out.push_str(&preview_word(arg));
    }
    out
}

/// Render an invocation whose program is not necessarily `docker` (for
/// example the legacy `docker-compose` binary).
fn preview_invocation(program: &str, args: &[String]) -> String {
    let mut out = preview_word(program);
    for arg in args {
        out.push(' ');
        out.push_str(&preview_word(arg));
    }
    out
}

fn create_container(distro: &str, spec: &ContainerCreateSpec) -> Result<String, DockerError> {
    validate_distro(distro)?;
    // Validate and build first: a malformed form should report the field that is
    // wrong rather than complaining about the distribution it was aimed at.
    let args = build_create_args(spec)?;
    ensure_distro_running(distro)?;
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    // `docker run` may pull first — with --pull always, or simply an image that
    // is not present yet — and the default command timeout is not enough for a
    // real download; its failure would otherwise read like a rejected form.
    Ok(run_docker_command(distro, &refs, Some(CREATE_TIMEOUT_SECS))?
        .stdout
        .trim()
        .to_string())
}

// ==================== Container update / rename ====================

/// Minimal-diff argv for `docker update`: only the fields the form actually
/// filled in. Ports, env and mounts cannot be changed in place by Docker, so
/// they are not part of this struct at all.
fn build_update_args(id: &str, spec: &ContainerUpdateSpec) -> Result<Vec<String>, DockerError> {
    validate_ref(id, "container")?;
    let mut args: Vec<String> = vec!["update".to_string()];
    if let Some(restart) = spec
        .restart
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        validate_restart(restart)?;
        args.push("--restart".into());
        args.push(restart.to_string());
    }
    if let Some(memory) = spec
        .memory
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        validate_size(memory, "memory limit")?;
        args.push("--memory".into());
        args.push(memory.to_string());
    }
    if let Some(swap) = spec
        .memory_swap
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        // `-1` is Docker's "unlimited swap relative to memory" spelling.
        if swap != "-1" {
            validate_size(swap, "memory swap")?;
        }
        args.push("--memory-swap".into());
        args.push(swap.to_string());
    }
    if let Some(cpus) = spec
        .cpus
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        validate_cpus(cpus)?;
        args.push("--cpus".into());
        args.push(cpus.to_string());
    }
    if let Some(cpuset) = spec
        .cpuset
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        validate_cpuset(cpuset)?;
        args.push("--cpuset-cpus".into());
        args.push(cpuset.to_string());
    }
    if args.len() == 1 {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            "no container fields were changed",
        ));
    }
    args.push(id.to_string());
    Ok(args)
}

fn update_container(
    distro: &str,
    id: &str,
    spec: &ContainerUpdateSpec,
) -> Result<(), DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    let args = build_update_args(id, spec)?;
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    run_docker(distro, &refs)?;
    Ok(())
}

fn rename_container(distro: &str, id: &str, name: &str) -> Result<(), DockerError> {
    validate_distro(distro)?;
    validate_ref(id, "container")?;
    validate_container_name(name)?;
    ensure_distro_running(distro)?;
    run_docker(distro, &["rename", id, name])?;
    Ok(())
}

// ==================== Volume / network creation ====================

fn build_volume_create_args(
    name: &str,
    driver: Option<&str>,
    opts: &[EnvSpec],
) -> Result<Vec<String>, DockerError> {
    validate_ref(name, "volume")?;
    if opts.len() > MAX_LABELS {
        return Err(too_many("volume options", MAX_LABELS));
    }
    let mut args: Vec<String> = vec![
        "volume".to_string(),
        "create".to_string(),
        "--name".to_string(),
        name.to_string(),
    ];
    if let Some(driver) = driver.map(str::trim).filter(|value| !value.is_empty()) {
        validate_ref(driver, "volume driver")?;
        args.push("--driver".into());
        args.push(driver.to_string());
    }
    for opt in opts {
        let key = opt.key.trim();
        validate_label_key(key)?;
        let value = opt.value.trim();
        if value.len() > MAX_PATH_LEN
            || value.starts_with('-')
            || value.chars().any(|c| (c as u32) < 0x20 || (c as u32) == 0x7f)
        {
            return Err(invalid("volume option value", value));
        }
        args.push("-o".into());
        args.push(format!("{}={}", key, value));
    }
    Ok(args)
}

fn create_volume(
    distro: &str,
    name: &str,
    driver: Option<&str>,
    opts: &[EnvSpec],
) -> Result<String, DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    let args = build_volume_create_args(name, driver, opts)?;
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    // `docker volume create` prints the volume name on success.
    Ok(run_docker(distro, &refs)?.trim().to_string())
}

fn validate_cidr4(value: &str, what: &str) -> Result<(), DockerError> {
    let Some((ip, prefix)) = value.split_once('/') else {
        return Err(invalid(what, value));
    };
    let address_ok = ip.parse::<std::net::Ipv4Addr>().is_ok();
    let prefix_ok = prefix
        .parse::<u8>()
        .is_ok_and(|length| length <= 32);
    if !address_ok || !prefix_ok {
        return Err(invalid(what, value));
    }
    Ok(())
}

fn build_network_create_args(spec: &NetworkCreateSpec) -> Result<Vec<String>, DockerError> {
    validate_ref(&spec.name, "network")?;
    if spec.labels.len() > MAX_LABELS {
        return Err(too_many("labels", MAX_LABELS));
    }
    let mut args: Vec<String> = vec!["network".to_string(), "create".to_string()];
    if let Some(driver) = spec
        .driver
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        validate_ref(driver, "network driver")?;
        args.push("--driver".into());
        args.push(driver.to_string());
    }
    if let Some(subnet) = spec
        .subnet
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        validate_cidr4(subnet, "subnet")?;
        args.push("--subnet".into());
        args.push(subnet.to_string());
    }
    if let Some(gateway) = spec
        .gateway
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        if gateway.parse::<std::net::Ipv4Addr>().is_err() {
            return Err(invalid("gateway", gateway));
        }
        args.push("--gateway".into());
        args.push(gateway.to_string());
    }
    if let Some(range) = spec
        .ip_range
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        validate_cidr4(range, "IP range")?;
        args.push("--ip-range".into());
        args.push(range.to_string());
    }
    if spec.internal {
        args.push("--internal".into());
    }
    if spec.attachable {
        args.push("--attachable".into());
    }
    if spec.ipv6 {
        args.push("--ipv6".into());
    }
    for label in &spec.labels {
        let key = label.key.trim();
        validate_label_key(key)?;
        validate_env_value(&label.value)?;
        if label.value.contains('\n') || label.value.contains('\t') {
            return Err(invalid("label value", &label.value));
        }
        args.push("--label".into());
        args.push(format!("{}={}", key, label.value));
    }
    args.push(spec.name.clone());
    Ok(args)
}

fn create_network(distro: &str, spec: &NetworkCreateSpec) -> Result<String, DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    let args = build_network_create_args(spec)?;
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    // `docker network create` prints the new network id on success.
    Ok(run_docker(distro, &refs)?.trim().to_string())
}

// ==================== Disk usage ====================

fn disk_usage_kind(value: &str) -> Option<&'static str> {
    match value.trim().to_ascii_lowercase().as_str() {
        "images" | "image" => Some("images"),
        "containers" | "container" => Some("containers"),
        "local volumes" | "volumes" | "volume" => Some("volumes"),
        "build cache" | "buildcache" => Some("buildCache"),
        _ => None,
    }
}

/// Size strings can carry a reclaimable percentage, e.g. `11.63MB (70%)`.
fn parse_size_with_percent(text: &str) -> u64 {
    let head = text.split('(').next().unwrap_or(text);
    parse_docker_size(head)
}

fn parse_docker_size_lenient(value: &Value) -> Option<u64> {
    match value {
        Value::Number(number) => number
            .as_u64()
            .or_else(|| number.as_f64().filter(|v| *v >= 0.0).map(|v| v.round() as u64)),
        Value::String(text) => Some(parse_size_with_percent(text)),
        _ => None,
    }
}

fn parse_system_df_json(body: &str) -> Result<Vec<DiskUsageEntry>, DockerError> {
    let value: Value = serde_json::from_str(body.trim()).map_err(|e| {
        DockerError::new(
            DockerErrorKind::Parse,
            format!("failed to parse docker system df output: {}", e),
        )
    })?;
    let items = value.as_array().ok_or_else(|| {
        DockerError::new(
            DockerErrorKind::Parse,
            "docker system df output was not a JSON array",
        )
    })?;
    let mut entries = Vec::new();
    for item in items {
        // `--format json` emits the CLI template fields: Type / TotalCount /
        // Active / Size / Reclaimable (the last two are human strings).
        let kind_raw = item
            .get("Type")
            .or_else(|| item.get("type"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let Some(kind) = disk_usage_kind(kind_raw) else {
            continue;
        };
        let total = item
            .get("TotalCount")
            .or_else(|| item.get("totalCount"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let active = item
            .get("Active")
            .or_else(|| item.get("active"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let size = item
            .get("Size")
            .or_else(|| item.get("size"))
            .and_then(parse_docker_size_lenient)
            .unwrap_or(0);
        let reclaimable = item
            .get("Reclaimable")
            .or_else(|| item.get("reclaimable"))
            .and_then(parse_docker_size_lenient)
            .unwrap_or(0);
        entries.push(DiskUsageEntry {
            kind: kind.to_string(),
            total,
            active,
            size,
            reclaimable,
        });
    }
    Ok(entries)
}

fn strip_prefix_ci<'a>(value: &'a str, prefix: &str) -> Option<&'a str> {
    let head = value.get(..prefix.len())?;
    head.eq_ignore_ascii_case(prefix)
        .then(|| &value[prefix.len()..])
}

fn parse_system_df_table(body: &str) -> Result<Vec<DiskUsageEntry>, DockerError> {
    let mut entries = Vec::new();
    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.to_ascii_uppercase().starts_with("TYPE") {
            continue;
        }
        let (kind, rest) = if let Some(rest) = strip_prefix_ci(trimmed, "local volumes") {
            ("volumes", rest)
        } else if let Some(rest) = strip_prefix_ci(trimmed, "build cache") {
            ("buildCache", rest)
        } else if let Some(rest) = strip_prefix_ci(trimmed, "images") {
            ("images", rest)
        } else if let Some(rest) = strip_prefix_ci(trimmed, "containers") {
            ("containers", rest)
        } else {
            continue;
        };
        let parts: Vec<&str> = rest.split_whitespace().collect();
        if parts.len() < 4 {
            continue;
        }
        let total = parts[0].parse::<u64>().unwrap_or(0);
        let active = parts[1].parse::<u64>().unwrap_or(0);
        entries.push(DiskUsageEntry {
            kind: kind.to_string(),
            total,
            active,
            size: parse_docker_size(parts[2]),
            reclaimable: parse_size_with_percent(&parts[3..].join(" ")),
        });
    }
    if entries.is_empty() {
        return Err(DockerError::new(
            DockerErrorKind::Parse,
            "could not read the docker system df table",
        ));
    }
    Ok(entries)
}

fn system_df(distro: &str) -> Result<DockerDiskUsage, DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    // Current CLIs support `--format json`; older ones (and any parse quirk)
    // fall back to the table parser.
    let entries = match run_docker(distro, &["system", "df", "--format", "json"]) {
        Ok(body) => match parse_system_df_json(&body) {
            Ok(entries) if !entries.is_empty() => entries,
            _ => {
                let table = run_docker(distro, &["system", "df"])?;
                parse_system_df_table(&table)?
            }
        },
        Err(_) => {
            let table = run_docker(distro, &["system", "df"])?;
            parse_system_df_table(&table)?
        }
    };
    let total_size = entries.iter().map(|entry| entry.size).sum();
    let total_reclaimable = entries.iter().map(|entry| entry.reclaimable).sum();
    Ok(DockerDiskUsage {
        entries,
        total_size,
        total_reclaimable,
    })
}

fn prune_system(distro: &str, all: bool, volumes: bool) -> Result<String, DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    let mut args: Vec<&str> = vec!["system", "prune"];
    if all {
        args.push("-a");
    }
    if volumes {
        args.push("--volumes");
    }
    args.push("-f");
    run_docker(distro, &args)
}

/// Keep the newest `MAX_LOG_BYTES` bytes. Docker logs are chronological, so the
/// end holds the most recent (and usually most relevant) messages.
fn truncate_stream(value: String) -> String {
    if value.len() <= MAX_LOG_BYTES {
        return value;
    }
    let mut start = value.len() - MAX_LOG_BYTES;
    while !value.is_char_boundary(start) {
        start += 1;
    }
    let mut result = String::from("… (earlier output truncated) …\n");
    result.push_str(&value[start..]);
    result
}

/// `docker stats` emits terminal control sequences (cursor home / line clear)
/// even when its stdout is a pipe; strip them before parsing JSON lines.
fn strip_ansi_sequences(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '\u{1b}' {
            out.push(ch);
            continue;
        }
        match chars.peek() {
            // CSI sequence: ESC [ ... final byte in 0x40..=0x7E
            Some('[') => {
                chars.next();
                for next in chars.by_ref() {
                    if ('\u{40}'..='\u{7e}').contains(&next) {
                        break;
                    }
                }
            }
            // OSC sequence terminated by BEL or ST (ESC \)
            Some(']') => {
                chars.next();
                while let Some(next) = chars.next() {
                    if next == '\u{07}' {
                        break;
                    }
                    if next == '\u{1b}' && chars.peek() == Some(&'\\') {
                        chars.next();
                        break;
                    }
                }
            }
            // Two-character escape
            Some(_) => {
                chars.next();
            }
            None => {}
        }
    }
    out
}

fn parse_stats_line(line: &str) -> Option<DockerContainerStats> {
    let cleaned = strip_ansi_sequences(line);
    let value: Value = serde_json::from_str(cleaned.trim()).ok()?;
    let id = str_at(&value, "/ID").or_else(|| str_at(&value, "/Container"))?;
    if id.is_empty() {
        return None;
    }
    let (memory_used, memory_limit) = value
        .get("MemUsage")
        .and_then(Value::as_str)
        .map(parse_memory_usage)
        .unwrap_or((0, 0));
    let (network_rx, network_tx) = value
        .get("NetIO")
        .and_then(Value::as_str)
        .map(parse_io_pair)
        .unwrap_or((0, 0));
    let (block_read, block_write) = value
        .get("BlockIO")
        .and_then(Value::as_str)
        .map(parse_io_pair)
        .unwrap_or((0, 0));
    let pids = value
        .get("PIDs")
        .and_then(Value::as_str)
        .and_then(|text| text.trim().parse::<u64>().ok())
        .unwrap_or(0);

    Some(DockerContainerStats {
        id,
        name: str_at(&value, "/Name").unwrap_or_default(),
        cpu_percent: value
            .get("CPUPerc")
            .and_then(Value::as_str)
            .map(parse_percent)
            .unwrap_or(0.0),
        memory_used,
        memory_limit,
        memory_percent: value
            .get("MemPerc")
            .and_then(Value::as_str)
            .map(parse_percent)
            .unwrap_or(0.0),
        network_rx,
        network_tx,
        block_read,
        block_write,
        pids,
    })
}

fn parse_percent(text: &str) -> f64 {
    text.trim()
        .trim_end_matches('%')
        .trim()
        .parse()
        .unwrap_or(0.0)
}

fn parse_memory_usage(text: &str) -> (u64, u64) {
    let mut parts = text.split(" / ");
    let used = parts.next().map(parse_docker_size).unwrap_or(0);
    let limit = parts.next().map(parse_docker_size).unwrap_or(0);
    (used, limit)
}

fn parse_io_pair(text: &str) -> (u64, u64) {
    let mut parts = text.split(" / ");
    let first = parts.next().map(parse_docker_size).unwrap_or(0);
    let second = parts.next().map(parse_docker_size).unwrap_or(0);
    (first, second)
}

/// Parse Docker CLI size strings such as `47.68MiB`, `471kB`, `15.6GiB`.
/// Docker reports memory in binary units (KiB/MiB/GiB) and I/O in decimal
/// units (kB/MB/GB), so both families are accepted.
fn parse_docker_size(text: &str) -> u64 {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return 0;
    }
    let split_at = trimmed
        .find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-'))
        .unwrap_or(trimmed.len());
    let (number, unit) = trimmed.split_at(split_at);
    let value: f64 = number.parse().unwrap_or(0.0);
    let multiplier = match unit.trim().to_ascii_lowercase().as_str() {
        "" | "b" => 1.0,
        "kb" | "k" => 1_000.0,
        "mb" | "m" => 1_000_000.0,
        "gb" | "g" => 1_000_000_000.0,
        "tb" | "t" => 1_000_000_000_000.0,
        "kib" => 1024.0,
        "mib" => 1024.0 * 1024.0,
        "gib" => 1024.0 * 1024.0 * 1024.0,
        "tib" => 1024.0 * 1024.0 * 1024.0 * 1024.0,
        _ => 1.0,
    };
    if value <= 0.0 {
        0
    } else {
        (value * multiplier).round() as u64
    }
}

// ==================== Images ====================

fn parse_image(image: Value) -> DockerImage {
    DockerImage {
        id: str_at(&image, "/Id").unwrap_or_default(),
        repo_tags: string_array(&image, "/RepoTags"),
        repo_digests: string_array(&image, "/RepoDigests"),
        created: str_at(&image, "/Created").unwrap_or_default(),
        size: image.get("Size").and_then(Value::as_u64).unwrap_or(0),
    }
}

/// Same image, from the `GET /images/json` HTTP response: `Created` is epoch
/// seconds there, so it is converted to the RFC 3339 string the UI formats.
fn parse_image_http(image: &Value) -> DockerImage {
    let created = image
        .get("Created")
        .and_then(Value::as_u64)
        .map(epoch_to_iso)
        .unwrap_or_default();
    DockerImage {
        id: str_at(image, "/Id").unwrap_or_default(),
        repo_tags: string_array(image, "/RepoTags"),
        repo_digests: string_array(image, "/RepoDigests"),
        created,
        size: image.get("Size").and_then(Value::as_u64).unwrap_or(0),
    }
}

/// Convert Unix epoch seconds to `YYYY-MM-DDTHH:MM:SSZ` without a date crate
/// (civil-from-days, Howard Hinnant's algorithm).
fn epoch_to_iso(seconds: u64) -> String {
    let secs = seconds as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (hour, minute, second) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        year, month, day, hour, minute, second
    )
}

pub fn remove_image(distro: &str, image: &str, force: bool) -> Result<(), DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    validate_image_ref(image)?;
    if force {
        run_docker(distro, &["rmi", "-f", image])?;
    } else {
        run_docker(distro, &["rmi", image])?;
    }
    Ok(())
}

pub fn prune_images(distro: &str) -> Result<String, DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    run_docker(distro, &["image", "prune", "-f"])
}

// ==================== Volumes ====================

fn parse_volume(volume: Value) -> DockerVolume {
    DockerVolume {
        name: str_at(&volume, "/Name").unwrap_or_default(),
        driver: str_at(&volume, "/Driver").unwrap_or_default(),
        mountpoint: str_at(&volume, "/Mountpoint").unwrap_or_default(),
        scope: str_at(&volume, "/Scope").unwrap_or_default(),
        created_at: str_at(&volume, "/CreatedAt"),
    }
}

pub fn remove_volume(distro: &str, name: &str) -> Result<(), DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    validate_ref(name, "volume")?;
    run_docker(distro, &["volume", "rm", name])?;
    Ok(())
}

pub fn prune_volumes(distro: &str) -> Result<String, DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    run_docker(distro, &["volume", "prune", "-f"])
}

/// Per-category cleanup used by the disk usage cards. Only the fixed command
/// shapes below are accepted; the caller cannot inject arbitrary prune flags.
fn prune_target_args(target: &str) -> Result<Vec<&'static str>, DockerError> {
    match target {
        "danglingImages" => Ok(vec!["image", "prune", "-f"]),
        "unusedImages" => Ok(vec!["image", "prune", "-f", "-a"]),
        "stoppedContainers" => Ok(vec!["container", "prune", "-f"]),
        "unusedNetworks" => Ok(vec!["network", "prune", "-f"]),
        "unusedVolumes" => Ok(vec!["volume", "prune", "-f"]),
        "buildCache" => Ok(vec!["builder", "prune", "-f", "-a"]),
        other => Err(invalid("prune target", other)),
    }
}

// ==================== Networks ====================

fn parse_network(network: Value) -> DockerNetwork {
    let containers = network
        .pointer("/Containers")
        .and_then(Value::as_object)
        .map(|entries| {
            entries
                .iter()
                .map(|(id, info)| DockerNetworkContainer {
                    id: id.clone(),
                    name: str_at(info, "/Name").unwrap_or_default(),
                    ipv4: str_at(info, "/IPv4Address").unwrap_or_default(),
                    ipv6: str_at(info, "/IPv6Address").unwrap_or_default(),
                })
                .collect()
        })
        .unwrap_or_default();

    DockerNetwork {
        id: str_at(&network, "/Id").unwrap_or_default(),
        name: str_at(&network, "/Name").unwrap_or_default(),
        driver: str_at(&network, "/Driver").unwrap_or_default(),
        scope: str_at(&network, "/Scope").unwrap_or_default(),
        subnet: network_subnet(&network),
        internal: network
            .pointer("/Internal")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        containers,
    }
}

pub fn remove_network(distro: &str, network: &str) -> Result<(), DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    validate_ref(network, "network")?;
    run_docker(distro, &["network", "rm", network])?;
    Ok(())
}

// ==================== Snapshot ====================

/// One engine probe plus all four resource lists, fetched through a single
/// `wsl.exe` shell so a refresh pays the WSL startup cost only once.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerSnapshot {
    pub engine: DockerEngine,
    pub containers: Vec<DockerContainer>,
    pub images: Vec<DockerImage>,
    pub volumes: Vec<DockerVolume>,
    pub networks: Vec<DockerNetwork>,
    /// Compose availability, detected inside the same snapshot script.
    pub compose: ComposeTool,
    /// Projects with a saved compose file under the distro user's home, whether
    /// or not they have ever been started. Container labels alone would hide a
    /// stack that is written but not running.
    pub compose_projects: Vec<String>,
    /// Lists that could not be read. The other sections still describe the
    /// engine as of this one invocation, so a single broken query degrades its
    /// own tab instead of blanking the whole page.
    pub errors: Vec<DockerError>,
}

/// Fixed shell script (no user input): run each Docker query once and emit
/// sections framed by `@@NAME:status` lines. A section is only marked `ok`
/// when the command actually succeeded — failures carry the CLI message so
/// the snapshot reports them instead of pretending the list is empty.
///
/// Fast path: when the daemon is reachable the same way the CLI would reach
/// it (default unix socket, no `DOCKER_HOST` / `currentContext` override) and
/// `curl` is installed, the five reads go through the Docker Engine HTTP API
/// — one tiny curl instead of nine docker CLI startups. Any failure (socket
/// blocked because the user needs sudo, daemon down, curl missing, custom
/// context...) falls through to the CLI pipeline, which owns the canonical
/// error classification, so behaviour never gets worse than before.
/// `@@FORMAT:http` tells the parser which shape the sections carry; its
/// absence means CLI inspect output.
const SNAPSHOT_SCRIPT: &str = r#"
mask="${2-cinv}"
compose=""
probe=""
if [ "$1" = "compose" ]; then
  probe=1
else
  # Asking `docker compose version` costs a CLI start plus a plugin start on every
  # refresh, which is the one cost the HTTP fast path was built to avoid. The
  # plugin's well-known locations answer the same question for free, and v1 is a
  # PATH lookup (a builtin, so no process). Only when neither can answer — a
  # snap or custom plugin dir — is the real probe paid for.
  for p in /usr/libexec/docker/cli-plugins/docker-compose \
           /usr/lib/docker/cli-plugins/docker-compose \
           /usr/local/lib/docker/cli-plugins/docker-compose \
           /usr/local/libexec/docker/cli-plugins/docker-compose \
           "$HOME/.docker/cli-plugins/docker-compose"; do
    if [ -x "$p" ]; then compose="v2"; break; fi
  done
  if [ -z "$compose" ] && command -v docker-compose >/dev/null 2>&1; then compose="v1"; fi
  if [ -z "$compose" ] && command -v docker >/dev/null 2>&1; then probe=1; fi
fi
if [ -n "$probe" ]; then
  if c=$(docker compose version --short 2>/dev/null); then compose="v2	$c"
  elif c=$(docker-compose --version 2>/dev/null); then compose="v1	$c"; fi
fi
printf '@@COMPOSE:ok\n%s\n' "$compose"

# Saved compose definitions, one project name per line. A stack only appears in
# `docker ps` after it was started, so the container section cannot be the stack
# list: a file the user wrote and has not run yet would vanish from the UI. This
# is a directory glob with no engine contact, so it also answers while the daemon
# is down, which is when the definition matters most.
count=0
stacks=$(for dir in "$HOME"/.wsl-ui/compose/*/; do
  [ -f "${dir}docker-compose.yaml" ] || continue
  name=${dir%/}
  name=${name##*/}
  [ -n "$name" ] || continue
  count=$((count + 1))
  [ "$count" -le 200 ] || continue
  printf '%s\n' "$name"
done)
printf '@@STACKS:ok\n%s\n' "$stacks"

fast=""
if [ -z "$DOCKER_HOST" ] && [ -z "$DOCKER_CONTEXT" ] && [ -z "$DOCKER_CONFIG" ] && command -v curl >/dev/null 2>&1; then
  if [ -f "$HOME/.docker/config.json" ] && grep -q '"currentContext"' "$HOME/.docker/config.json" 2>/dev/null; then
    fast=""
  elif [ -S /var/run/docker.sock ]; then
    fast=1
  fi
fi

if [ -n "$fast" ]; then
  fetch() { curl -fsS --max-time 10 --unix-socket /var/run/docker.sock "http://localhost$1" 2>/dev/null; }
  info=$(fetch /info); rc=$?
  containers=""; images=""; volumes=""; networks=""
  if [ $rc -eq 0 ]; then case "$mask" in *c*) containers=$(fetch '/containers/json?all=1'); rc=$?;; esac; fi
  if [ $rc -eq 0 ]; then case "$mask" in *i*) images=$(fetch /images/json); rc=$?;; esac; fi
  if [ $rc -eq 0 ]; then case "$mask" in *v*) volumes=$(fetch /volumes); rc=$?;; esac; fi
  if [ $rc -eq 0 ]; then case "$mask" in *n*) networks=$(fetch /networks); rc=$?;; esac; fi
  if [ $rc -eq 0 ] && [ -n "$info" ]; then
    printf '@@FORMAT:http\n'
    printf '@@ENGINE:ok\n%s\n' "$info"
    case "$mask" in *c*) printf '@@CONTAINERS:ok\n%s\n' "$containers";; esac
    case "$mask" in *i*) printf '@@IMAGES:ok\n%s\n' "$images";; esac
    case "$mask" in *v*) printf '@@VOLUMES:ok\n%s\n' "$volumes";; esac
    case "$mask" in *n*) printf '@@NETWORKS:ok\n%s\n' "$networks";; esac
    exit 0
  fi
fi

errfile=$(mktemp 2>/dev/null) || {
  # A predictable fallback under shared /tmp invites symlink attacks from
  # other local users, so the CLI pipeline refuses to run without mktemp.
  printf '@@ENGINE:err\n%s\n' "mktemp is unavailable; cannot run the Docker snapshot safely"
  exit 0
}
trap 'rm -f "$errfile"' 0

info=$(docker info --format '{{json .}}' 2>"$errfile")
if [ $? -ne 0 ]; then
  printf '@@ENGINE:err\n%s\n' "$(cat "$errfile" 2>/dev/null)"
  exit 0
fi
printf '@@ENGINE:ok\n%s\n' "$info"

dump() {
  name=$1; type=$2; shift 2
  ids=$("$@" 2>"$errfile")
  if [ $? -ne 0 ]; then
    # Return, never exit: a failing list is that list's problem, and the
    # sections after it still have to be reported.
    printf '@@%s:err\n%s\n' "$name" "$(cat "$errfile" 2>/dev/null)"
    return 0
  fi
  if [ -z "$ids" ]; then printf '@@%s:ok\n[]\n' "$name"; return 0; fi
  set -- $ids
  if [ $# -gt 100 ]; then
    # Inspect in batches of 100 ids so large hosts stay well below ARG_MAX.
    acc=""; sep=""
    while [ $# -gt 0 ]; do
      batch=""; n=0
      while [ $# -gt 0 ] && [ $n -lt 100 ]; do batch="$batch $1"; shift; n=$((n+1)); done
      chunk=$(docker inspect --type "$type" $batch 2>"$errfile")
      rc=$?
      if [ $rc -ne 0 ] && [ -z "$chunk" ]; then
        err=$(cat "$errfile" 2>/dev/null)
        case "$err" in
          *"No such"*|*"no such"*) continue ;;
          *) printf '@@%s:err\n%s\n' "$name" "$err"; return 0 ;;
        esac
      fi
      inner=$(printf '%s' "$chunk" | tr -d '\n')
      inner=${inner#[}
      inner=${inner%]}
      if [ -n "$inner" ]; then
        acc="$acc$sep$inner"
        sep=","
      fi
    done
    printf '@@%s:ok\n[%s]\n' "$name" "$acc"
    return 0
  fi
  out=$(docker inspect --type "$type" $ids 2>"$errfile")
  if [ -n "$out" ]; then
    printf '@@%s:ok\n%s\n' "$name" "$out"
    return 0
  fi
  err=$(cat "$errfile" 2>/dev/null)
  case "$err" in
    *"No such"*|*"no such"*)
      # Every listed object vanished before inspect ran; an empty list is
      # the truthful answer, not a failure.
      printf '@@%s:ok\n[]\n' "$name" ;;
    *)
      printf '@@%s:err\n%s\n' "$name" "$err" ;;
  esac
}

case "$mask" in *c*) dump CONTAINERS container docker ps -aq --no-trunc;; esac
case "$mask" in *i*) dump IMAGES image docker images -aq --no-trunc;; esac
case "$mask" in *v*) dump VOLUMES volume docker volume ls -q;; esac
case "$mask" in *n*) dump NETWORKS network docker network ls -q --no-trunc;; esac
"#;

fn parse_snapshot_sections(stdout: &str) -> Vec<(String, String, String)> {
    let mut sections: Vec<(String, String, String)> = Vec::new();
    let mut current: Option<(String, String, String)> = None;
    for line in stdout.lines() {
        if let Some(rest) = line.strip_prefix("@@") {
            if let Some(section) = current.take() {
                sections.push(section);
            }
            let (name, status) = rest.split_once(':').unwrap_or((rest, "ok"));
            current = Some((name.to_string(), status.to_string(), String::new()));
        } else if let Some(section) = current.as_mut() {
            section.2.push_str(line);
            section.2.push('\n');
        }
    }
    if let Some(section) = current.take() {
        sections.push(section);
    }
    sections
}

fn snapshot_section<'a>(
    sections: &'a [(String, String, String)],
    name: &str,
) -> Option<&'a (String, String, String)> {
    sections
        .iter()
        .find(|(section_name, _, _)| section_name == name)
}

/// Body of a successful snapshot section; a missing section (truncated
/// output) or an `err` status becomes a classified error.
fn snapshot_body<'a>(
    distro: &str,
    sections: &'a [(String, String, String)],
    name: &str,
) -> Result<&'a str, DockerError> {
    let Some((_, status, body)) = snapshot_section(sections, name) else {
        return Err(DockerError::new(
            DockerErrorKind::CommandFailed,
            format!(
                "no {} section in the Docker snapshot from '{}'",
                name.to_lowercase(),
                distro
            ),
        ));
    };
    if status != "ok" {
        return Err(classify_failure(distro, body, ""));
    }
    Ok(body)
}

fn section_label(name: &str) -> &'static str {
    match name {
        "CONTAINERS" => "containers",
        "IMAGES" => "images",
        "VOLUMES" => "volumes",
        "NETWORKS" => "networks",
        _ => "resources",
    }
}

/// Name the list an error came from: several lists can fail in one snapshot and
/// the UI shows the errors as text, so each message has to say what is missing.
fn section_error(distro: &str, name: &str, error: DockerError) -> DockerError {
    DockerError::new(
        error.kind,
        format!(
            "could not read {} in '{}': {}",
            section_label(name),
            distro,
            error.message
        ),
    )
}

/// Read one resource list out of the snapshot. A section that failed (or never
/// got written) is recorded in `errors` and yields an empty list, so the other
/// lists and the engine state of the same invocation stay usable.
fn section_values(
    distro: &str,
    sections: &[(String, String, String)],
    name: &str,
    read: impl FnOnce(&str) -> Result<Vec<Value>, DockerError>,
    errors: &mut Vec<DockerError>,
) -> Vec<Value> {
    let body = match snapshot_body(distro, sections, name) {
        Ok(body) => body,
        Err(error) => {
            errors.push(section_error(distro, name, error));
            return Vec::new();
        }
    };
    match read(body) {
        Ok(values) => values,
        Err(error) => {
            errors.push(section_error(distro, name, error));
            Vec::new()
        }
    }
}

fn parse_json_array(body: &str, what: &str) -> Result<Vec<Value>, DockerError> {
    let value: Value = serde_json::from_str(body.trim()).map_err(|e| {
        DockerError::new(
            DockerErrorKind::Parse,
            format!("failed to parse docker {} output: {}", what, e),
        )
    })?;
    value.as_array().cloned().ok_or_else(|| {
        DockerError::new(
            DockerErrorKind::Parse,
            format!("docker {} output was not a JSON array", what),
        )
    })
}

/// `GET /volumes` wraps its list: `{"Volumes": [...] | null, "Warnings": ...}`.
fn parse_volume_list(body: &str) -> Result<Vec<Value>, DockerError> {
    let value: Value = serde_json::from_str(body.trim()).map_err(|e| {
        DockerError::new(
            DockerErrorKind::Parse,
            format!("failed to parse docker volumes output: {}", e),
        )
    })?;
    match value.get("Volumes") {
        Some(Value::Array(items)) => Ok(items.clone()),
        Some(Value::Null) => Ok(Vec::new()),
        _ => Err(DockerError::new(
            DockerErrorKind::Parse,
            "docker volumes response has no 'Volumes' field",
        )),
    }
}

/// Build network-attachment lists from `/containers/json`'s
/// `NetworkSettings.Networks`, so the Networks tab never depends on whether
/// the `/networks` list fills in its own `Containers` map (some engines
/// return it empty in the list response).
fn network_attachments(containers: &[Value]) -> HashMap<String, Vec<DockerNetworkContainer>> {
    let mut map: HashMap<String, Vec<DockerNetworkContainer>> = HashMap::new();
    for container in containers {
        // Network endpoints only exist while the container holds them; a
        // stopped container in the `all=1` list would over-report
        // attachments compared to `docker network inspect`.
        let running = matches!(
            str_at(container, "/State").as_deref(),
            Some("running") | Some("paused")
        );
        if !running {
            continue;
        }
        let Some(networks) = container
            .pointer("/NetworkSettings/Networks")
            .and_then(Value::as_object)
        else {
            continue;
        };
        let id = str_at(container, "/Id").unwrap_or_default();
        let name = str_at(container, "/Names/0")
            .unwrap_or_default()
            .trim_start_matches('/')
            .to_string();
        for (net_name, endpoint) in networks {
            let entry = DockerNetworkContainer {
                id: id.clone(),
                name: name.clone(),
                ipv4: str_at(endpoint, "/IPAddress").unwrap_or_default(),
                ipv6: str_at(endpoint, "/GlobalIPv6Address").unwrap_or_default(),
            };
            let keys = [str_at(endpoint, "/NetworkID"), Some(net_name.clone())];
            for key in keys.into_iter().flatten() {
                map.entry(key).or_default().push(entry.clone());
            }
        }
    }
    map
}

fn snapshot_http_resources(
    distro: &str,
    sections: &[(String, String, String)],
    errors: &mut Vec<DockerError>,
    scope: SnapshotScope,
) -> (
    Vec<DockerContainer>,
    Vec<DockerImage>,
    Vec<DockerVolume>,
    Vec<DockerNetwork>,
) {
    let containers = if scope.containers {
        section_values(distro, sections, "CONTAINERS", |body| {
            parse_json_array(body, "containers")
        }, errors)
    } else {
        Vec::new()
    };
    let images = if scope.images {
        section_values(distro, sections, "IMAGES", |body| {
            parse_json_array(body, "images")
        }, errors)
    } else {
        Vec::new()
    };
    let volumes = if scope.volumes {
        section_values(distro, sections, "VOLUMES", parse_volume_list, errors)
    } else {
        Vec::new()
    };
    let networks = if scope.networks {
        section_values(distro, sections, "NETWORKS", |body| {
            parse_json_array(body, "networks")
        }, errors)
    } else {
        Vec::new()
    };

    let containers = dedupe_values(containers, "/Id");
    let attachments = network_attachments(&containers);
    let networks = dedupe_values(networks, "/Id")
        .into_iter()
        .map(|value| {
            let mut network = parse_network(value);
            if let Some(derived) = attachments
                .get(&network.id)
                .or_else(|| attachments.get(&network.name))
            {
                network.containers = derived.clone();
            }
            network
        })
        .collect();

    (
        containers.iter().map(parse_container_http).collect(),
        dedupe_values(images, "/Id")
            .iter()
            .map(parse_image_http)
            .collect(),
        dedupe_values(volumes, "/Name")
            .into_iter()
            .map(parse_volume)
            .collect(),
        networks,
    )
}

fn snapshot_cli_resources(
    distro: &str,
    sections: &[(String, String, String)],
    errors: &mut Vec<DockerError>,
    scope: SnapshotScope,
) -> (
    Vec<DockerContainer>,
    Vec<DockerImage>,
    Vec<DockerVolume>,
    Vec<DockerNetwork>,
) {
    let containers = if scope.containers {
        section_values(distro, sections, "CONTAINERS", |body| {
            parse_inspect_array(body, "container")
        }, errors)
    } else {
        Vec::new()
    };
    let images = if scope.images {
        section_values(distro, sections, "IMAGES", |body| {
            parse_inspect_array(body, "image")
        }, errors)
    } else {
        Vec::new()
    };
    let volumes = if scope.volumes {
        section_values(distro, sections, "VOLUMES", |body| {
            parse_inspect_array(body, "volume")
        }, errors)
    } else {
        Vec::new()
    };
    let networks = if scope.networks {
        section_values(distro, sections, "NETWORKS", |body| {
            parse_inspect_array(body, "network")
        }, errors)
    } else {
        Vec::new()
    };

    (
        dedupe_values(containers, "/Id")
            .into_iter()
            .map(parse_container)
            .collect(),
        dedupe_values(images, "/Id")
            .into_iter()
            .map(parse_image)
            .collect(),
        dedupe_values(volumes, "/Name")
            .into_iter()
            .map(parse_volume)
            .collect(),
        dedupe_values(networks, "/Id")
            .into_iter()
            .map(parse_network)
            .collect(),
    )
}

/// `docker images -aq` (and similar list commands) repeat an ID per tag, so
/// the inspect output can contain the same object several times; keep the
/// first copy.
fn dedupe_values(values: Vec<Value>, pointer: &str) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut result = Vec::with_capacity(values.len());
    for value in values {
        match str_at(&value, pointer) {
            Some(key) => {
                if seen.insert(key) {
                    result.push(value);
                }
            }
            None => result.push(value),
        }
    }
    result
}

/// Which resource lists a snapshot request needs. Periodic safety polls only
/// read the active tab; first load, actions and Docker events use a full one.
#[derive(Clone, Copy, Debug)]
struct SnapshotScope {
    containers: bool,
    images: bool,
    volumes: bool,
    networks: bool,
}

impl SnapshotScope {
    const FULL: Self = Self {
        containers: true,
        images: true,
        volumes: true,
        networks: true,
    };

    fn parse(scope: Option<&str>) -> Result<Self, DockerError> {
        Ok(match scope.unwrap_or("all") {
            "all" => Self::FULL,
            "containers" => Self {
                containers: true,
                images: false,
                volumes: false,
                networks: false,
            },
            "images" => Self {
                // Image cards show which containers use them, so this scope also
                // reads the container list (the extra section is cheap in the same
                // snapshot invocation).
                containers: true,
                images: true,
                volumes: false,
                networks: false,
            },
            "volumes" => Self {
                // Volume cards list the containers that mount them.
                containers: true,
                images: false,
                volumes: true,
                networks: false,
            },
            // Network cards show attached containers, so a network snapshot
            // reads the container list too.
            "networks" => Self {
                containers: true,
                images: false,
                volumes: false,
                networks: true,
            },
            "engine" => Self {
                containers: false,
                images: false,
                volumes: false,
                networks: false,
            },
            other => return Err(invalid("snapshot scope", other)),
        })
    }

    fn mask(&self) -> String {
        let mut mask = String::new();
        if self.containers {
            mask.push('c');
        }
        if self.images {
            mask.push('i');
        }
        if self.volumes {
            mask.push('v');
        }
        if self.networks {
            mask.push('n');
        }
        mask
    }
}

#[cfg(test)]
fn parse_snapshot(distro: &str, stdout: &str) -> Result<DockerSnapshot, DockerError> {
    parse_snapshot_scoped(distro, stdout, SnapshotScope::FULL)
}

fn parse_snapshot_scoped(
    distro: &str,
    stdout: &str,
    scope: SnapshotScope,
) -> Result<DockerSnapshot, DockerError> {
    let sections = parse_snapshot_sections(stdout);
    let engine = match snapshot_section(&sections, "ENGINE") {
        Some((_, status, body)) if status == "ok" => {
            // A successful exit with non-JSON output means the response was
            // corrupted (e.g. a warning line mixed into stdout): report it
            // instead of claiming the engine is available with no version.
            match serde_json::from_str::<Value>(body.trim()) {
                Ok(value) => DockerEngine {
                    distro: distro.to_string(),
                    available: true,
                    server_version: str_at(&value, "/ServerVersion"),
                    error: None,
                },
                Err(error) => DockerEngine {
                    distro: distro.to_string(),
                    available: false,
                    server_version: None,
                    error: Some(DockerError::new(
                        DockerErrorKind::Parse,
                        format!(
                            "failed to parse docker info output from '{}': {}",
                            distro, error
                        ),
                    )),
                },
            }
        }
        Some((_, _, body)) => DockerEngine {
            distro: distro.to_string(),
            available: false,
            server_version: None,
            error: Some(classify_failure(distro, body, "")),
        },
        None => DockerEngine {
            distro: distro.to_string(),
            available: false,
            server_version: None,
            error: Some(DockerError::new(
                DockerErrorKind::CommandFailed,
                format!("no Docker engine response from '{}'", distro),
            )),
        },
    };

    let compose = parse_compose_section(&sections);
    // Read before the engine check: saved definitions are on disk, so they are
    // worth showing even when the daemon cannot be reached.
    let compose_projects = parse_stacks_section(&sections);
    if !engine.available {
        return Ok(DockerSnapshot {
            engine,
            containers: Vec::new(),
            images: Vec::new(),
            volumes: Vec::new(),
            networks: Vec::new(),
            compose,
            compose_projects,
            errors: Vec::new(),
        });
    }

    let http = snapshot_section(&sections, "FORMAT")
        .map(|(_, status, _)| status == "http")
        .unwrap_or(false);
    let mut errors = Vec::new();
    let (containers, images, volumes, networks) = if http {
        snapshot_http_resources(distro, &sections, &mut errors, scope)
    } else {
        snapshot_cli_resources(distro, &sections, &mut errors, scope)
    };

    Ok(DockerSnapshot {
        engine,
        containers,
        images,
        volumes,
        networks,
        compose,
        compose_projects,
        errors,
    })
}

/// `@@COMPOSE` carries `v2<TAB>2.29.1` or `v1<TAB>docker-compose version ...`;
/// an empty body means neither `docker compose` nor `docker-compose` answered.
fn parse_compose_section(sections: &[(String, String, String)]) -> ComposeTool {
    let Some((_, status, body)) = snapshot_section(sections, "COMPOSE") else {
        return ComposeTool::default();
    };
    if status != "ok" {
        return ComposeTool::default();
    }
    let body = body.trim();
    if body.is_empty() {
        return ComposeTool::default();
    }
    let (flavor, version) = body.split_once(['\t', ' ']).unwrap_or((body, ""));
    let version = version.trim();
    ComposeTool {
        available: true,
        legacy: flavor == "v1",
        version: (!version.is_empty()).then(|| version.to_string()),
    }
}

/// `@@STACKS` carries one project directory name per line. Names are filtered
/// through the same rule `validate_compose_project` enforces on input: the
/// directory was created by this app, but a hand-made one could hold anything,
/// and the UI puts these strings into later commands.
fn parse_stacks_section(sections: &[(String, String, String)]) -> Vec<String> {
    let Some((_, status, body)) = snapshot_section(sections, "STACKS") else {
        return Vec::new();
    };
    if status != "ok" {
        return Vec::new();
    }
    let mut projects: Vec<String> = Vec::new();
    for line in body.lines() {
        let name = line.trim();
        if validate_compose_project(name).is_err() {
            continue;
        }
        if !projects.iter().any(|known| known == name) {
            projects.push(name.to_string());
        }
        if projects.len() >= 200 {
            break;
        }
    }
    projects
}


/// Compose versions change only when the user installs something, so the probe
/// result is reused for a while instead of being asked again each refresh.
static COMPOSE_VERSIONS: LazyLock<Mutex<HashMap<String, (std::time::Instant, Option<String>)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
const COMPOSE_PROBE_TTL: std::time::Duration = std::time::Duration::from_secs(600);

fn compose_probe_due(distro: &str) -> bool {
    let now = std::time::Instant::now();
    COMPOSE_VERSIONS
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .get(distro)
        .map_or(true, |(at, _)| now.duration_since(*at) >= COMPOSE_PROBE_TTL)
}

/// Fill in the version that the cheap path-based detection cannot know, from the
/// last probe. A distro whose compose install changed within the TTL keeps the
/// old version string; the compose commands themselves never depend on it.
fn apply_cached_compose_version(distro: &str, snapshot: &mut DockerSnapshot) {
    if !snapshot.compose.available || snapshot.compose.version.is_some() {
        return;
    }
    let cached = COMPOSE_VERSIONS
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .get(distro)
        .cloned();
    if let Some((_, version)) = cached {
        snapshot.compose.version = version;
    }
}

fn remember_compose_version(distro: &str, snapshot: &DockerSnapshot) {
    if !snapshot.compose.available {
        return;
    }
    COMPOSE_VERSIONS
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .insert(
            distro.to_string(),
            (std::time::Instant::now(), snapshot.compose.version.clone()),
        );
}

fn load_snapshot(distro: &str, scope: SnapshotScope) -> Result<DockerSnapshot, DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    // The script takes one argument: "compose" forces the real version probe,
    // anything else lets it answer from installed plugin paths for free.
    let probe = if compose_probe_due(distro) { "compose" } else { "" };
    let mask = scope.mask();
    let output = wsl_executor()
        // `--exec` keeps the script as one argv element; `wsl -- sh -c ...`
        // would run it through the distro's default shell first.
        .exec_program(distro, None, "sh", &["-c", SNAPSHOT_SCRIPT, "snapshot", probe, &mask])
        .map_err(|error| map_wsl_error(distro, error))?;

    if output.stdout.trim().is_empty() {
        let error = if output.success {
            DockerError::new(
                DockerErrorKind::CommandFailed,
                format!("no Docker output from '{}'", distro),
            )
        } else {
            classify_failure(distro, &output.stderr, &output.stdout)
        };
        return Ok(DockerSnapshot {
            engine: DockerEngine {
                distro: distro.to_string(),
                available: false,
                server_version: None,
                error: Some(error),
            },
            containers: Vec::new(),
            images: Vec::new(),
            volumes: Vec::new(),
            networks: Vec::new(),
            compose: ComposeTool::default(),
            compose_projects: Vec::new(),
            errors: Vec::new(),
        });
    }

    let mut snapshot = parse_snapshot_scoped(distro, &output.stdout, scope)?;
    if probe == "compose" {
        remember_compose_version(distro, &snapshot);
    } else {
        apply_cached_compose_version(distro, &mut snapshot);
    }
    Ok(snapshot)
}

// ==================== Long-lived streams ====================

/// Streams are keyed by the kind of output they carry and the distribution
/// they run in, so one distribution can hold a stats stream, an image pull
/// and a log follow at the same time without reaping each other.
#[derive(Clone, PartialEq, Eq, Hash)]
struct StreamKey {
    kind: &'static str,
    distro: String,
}

/// A container can print one enormous line (`docker logs` does not wrap), and a
/// follow stream would push it whole through IPC into the DOM, where the
/// line-count ring cap cannot help: the retained line is the oversized one.
/// Truncating after the fact does not work either — `BufReader::lines()` has
/// already allocated the entire line before anything can inspect it. The cap is
/// therefore applied while reading: at most `MAX_STREAM_LINE` bytes of a line are
/// kept, the rest is discarded up to the next newline.
const MAX_STREAM_LINE: usize = 8 * 1024;
/// How much command output is retained to classify a failed stream.
const MAX_STREAM_DIAGNOSTICS: usize = 32 * 1024;
const TRUNCATION_MARKER: &str = "… (line truncated)";

fn take_stream_bytes(pending: &mut Vec<u8>, truncated: &mut bool, bytes: &[u8]) {
    let room = MAX_STREAM_LINE.saturating_sub(pending.len());
    if bytes.len() > room {
        *truncated = true;
    }
    pending.extend_from_slice(&bytes[..room.min(bytes.len())]);
}

/// Emit one buffered line. Returns whether reading should continue; a blank line
/// is skipped without asking the consumer.
fn emit_stream_line<F: FnMut(String) -> bool>(
    pending: &mut Vec<u8>,
    truncated: bool,
    on_line: &mut F,
) -> bool {
    let bytes = std::mem::take(pending);
    if bytes.iter().all(|byte| byte.is_ascii_whitespace()) {
        return true;
    }
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    if truncated {
        text.push_str(TRUNCATION_MARKER);
    }
    on_line(text)
}

/// Read `child`'s output line by line without ever buffering a whole line.
/// `on_line` returns false when the consumer is gone (the IPC channel died with
/// the webview), and reading stops so the caller can reap the child instead of
/// waiting for output nobody will receive.
fn read_capped_lines<R: Read, F: FnMut(String) -> bool>(read: R, mut on_line: F) {
    let mut read = std::io::BufReader::new(read);
    let mut pending: Vec<u8> = Vec::new();
    let mut truncated = false;
    loop {
        // `fill_buf` borrows the reader, so the chunk is copied before consuming.
        let chunk = match read.fill_buf() {
            Ok(chunk) if !chunk.is_empty() => chunk.to_vec(),
            _ => break,
        };
        let len = chunk.len();
        let mut start = 0usize;
        for index in 0..len {
            if chunk[index] != b'\n' {
                continue;
            }
            take_stream_bytes(&mut pending, &mut truncated, &chunk[start..index]);
            if !emit_stream_line(&mut pending, truncated, &mut on_line) {
                return;
            }
            truncated = false;
            start = index + 1;
        }
        take_stream_bytes(&mut pending, &mut truncated, &chunk[start..]);
        read.consume(len);
    }
    let _ = emit_stream_line(&mut pending, truncated, &mut on_line);
}

fn stream_key(kind: &'static str, distro: &str) -> StreamKey {    StreamKey {
        kind,
        distro: distro.to_string(),
    }
}

/// One long-lived child process a frontend session owns: `docker stats`, an
/// image pull, or a log follow.
struct StreamHandle {
    /// Frontend-provided session id of the start request that owns this
    /// process; stop requests name the session they cancel.
    session: u64,
    /// Rust-side unique id per spawn. The reader thread keys its cleanup on
    /// this (not the frontend session), so a session id reused after a
    /// webview reload can never make a stale reader reap a healthy stream.
    generation: u64,
    /// PID file created inside the distribution by the stream wrapper. The
    /// Linux process group is terminated through this file; killing wsl.exe
    /// alone only closes the Windows-side client.
    pid_file: String,
    /// The wrapper (and pid file owner) runs as root for privileged tasks.
    as_root: bool,
    child: std::process::Child,
}

#[derive(Default)]
struct StreamHub {
    streams: HashMap<StreamKey, StreamHandle>,
    /// Sessions with a start that has entered its spawn but has not registered
    /// or failed yet. A stop only records a cancellation while its session is
    /// pending here, so stops for dead or already-registered streams leave
    /// nothing behind that could suppress a reused id later.
    pending: HashMap<StreamKey, HashSet<u64>>,
    /// Sessions whose stop raced a pending start; the late start consumes its
    /// exact entry at registration and discards itself. Entries are also
    /// removed when their start fails before registering, so this map cannot
    /// accumulate stale ids.
    cancelled: HashMap<StreamKey, HashSet<u64>>,
    /// Bumped by `stop_all_streams` (Docker window / app exit); a start that
    /// captured an older value belongs to a closed window and never registers.
    epoch: u64,
}

static STREAM_HUB: LazyLock<Mutex<StreamHub>> = LazyLock::new(|| Mutex::new(StreamHub::default()));
static STREAM_GENERATION: AtomicU64 = AtomicU64::new(0);

fn lock_hub() -> std::sync::MutexGuard<'static, StreamHub> {
    STREAM_HUB.lock().unwrap_or_else(|e| e.into_inner())
}

fn next_generation() -> u64 {
    STREAM_GENERATION.fetch_add(1, Ordering::Relaxed) + 1
}

fn current_epoch() -> u64 {
    lock_hub().epoch
}

/// Removes the pending marker (and any cancellation recorded while this start
/// was in flight) on every exit path of a stream start, so a failed or
/// discarded spawn can never leak a cancellation that suppresses a future
/// stream reusing the session id.
struct StartGuard {
    key: StreamKey,
    session: u64,
    /// Cleared once the stream is registered; until then the guard owns the
    /// child and kills it on drop.
    registered: bool,
    child: Option<std::process::Child>,
    /// PID file used by the in-distro wrapper for process-group termination.
    pid_file: String,
    /// Executed with `wsl -u root`; cancellation must use the same identity.
    as_root: bool,
}

/// 128 bits of OS randomness rendered as hex. Stream PID files and daemon.json temp
/// names must not be guessable by another user who can create entries in `/tmp` or
/// `/etc/docker`; process id and a counter are not enough.
fn random_token() -> Option<String> {
    let mut bytes = [0u8; 16];
    #[cfg(windows)]
    {
        #[link(name = "bcrypt")]
        extern "system" {
            fn BCryptGenRandom(
                algorithm: *mut core::ffi::c_void,
                buffer: *mut u8,
                length: u32,
                flags: u32,
            ) -> i32;
        }
        const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
        // SAFETY: `bytes` is a valid writable buffer of `length`; a null algorithm with
        // the system-preferred-RNG flag is the documented way to ask BCrypt for entropy.
        let status = unsafe {
            BCryptGenRandom(
                core::ptr::null_mut(),
                bytes.as_mut_ptr(),
                bytes.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status != 0 {
            return None;
        }
    }
    #[cfg(not(windows))]
    {
        use std::io::Read;
        std::fs::File::open("/dev/urandom")
            .ok()?
            .read_exact(&mut bytes)
            .ok()?;
    }
    Some(bytes.iter().map(|byte| format!("{:02x}", byte)).collect())
}

impl StartGuard {
    /// Marks the start as pending *before* any slow work so a stop that races
    /// the spawn can record a cancellation for it.
    fn begin(key: StreamKey, session: u64, as_root: bool) -> Result<Self, DockerError> {
        let token = random_token().ok_or_else(|| {
            DockerError::new(
                DockerErrorKind::CommandFailed,
                "could not generate a private stream token",
            )
        })?;
        lock_hub()
            .pending
            .entry(key.clone())
            .or_default()
            .insert(session);
        Ok(Self {
            key,
            session,
            registered: false,
            child: None,
            // A private per-stream directory; the random token is not predictable, and
            // the wrapper creates the directory with mode 0700 before writing the PID.
            pid_file: format!("/tmp/wsl-ui-docker-{}/pid", token),
            as_root,
        })
    }

    /// Registration under one lock: reject a cancelled or stale-epoch start,
    /// refuse to supersede a newer session, and take ownership of the child on
    /// success. Returns `Some(replaced)` when this start became the current
    /// stream, `None` when it must discard itself (the guard kills the child).
    fn register(&mut self, generation: u64, epoch: u64) -> Option<Option<StreamHandle>> {
        let mut hub = lock_hub();
        let stale_window = hub.epoch != epoch;
        let was_cancelled = hub
            .cancelled
            .get_mut(&self.key)
            .is_some_and(|sessions| sessions.remove(&self.session));
        if stale_window || was_cancelled {
            return None;
        }
        if let Some(existing) = hub.streams.get(&self.key) {
            // A newer frontend session already holds this stream: this spawn
            // is the stale racer and must not replace it.
            if existing.session > self.session {
                return None;
            }
        }
        let child = self.child.take()?;
        let replaced = hub.streams.insert(
            self.key.clone(),
            StreamHandle {
                session: self.session,
                generation,
                pid_file: self.pid_file.clone(),
                as_root: self.as_root,
                child,
            },
        );
        self.registered = true;
        Some(replaced)
    }
}

impl Drop for StartGuard {
    fn drop(&mut self) {
        let mut hub = lock_hub();
        if let Some(sessions) = hub.pending.get_mut(&self.key) {
            sessions.remove(&self.session);
        }
        if !self.registered {
            // The start never became the current stream: also forget any
            // cancellation recorded for it.
            if let Some(sessions) = hub.cancelled.get_mut(&self.key) {
                sessions.remove(&self.session);
            }
            let child = self.child.take();
            let distro = self.key.distro.clone();
            let pid_file = self.pid_file.clone();
            let as_root = self.as_root;
            drop(hub);
            if let Some(child) = child {
                // A late start discarded after a stop may already have spawned
                // a process group inside the distribution; clean that too.
                stop_in_distro(&distro, &pid_file, as_root);
                kill_child(child);
            }
        }
    }
}

fn kill_child(mut child: std::process::Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// Thin process-group wrapper for every streamed Docker command. `setsid` makes
/// the wrapper a session/group leader so a cancel can terminate the whole tree
/// inside the distribution, not only the Windows-side `wsl.exe` client.
const STREAM_WRAPPER: &str = r#"p="$1"; shift
d=${p%/*}
umask 077
mkdir -m 700 "$d" || exit 1
if setsid -w true 2>/dev/null; then
  exec setsid -w sh -c 'f=$1; shift; d=${f%/*}; umask 077; set -C; echo $$ > "$f" || { rmdir "$d" 2>/dev/null; exit 1; }; "$@"; rc=$?; rm -f "$f"; rmdir "$d" 2>/dev/null; exit $rc' wsl-ui-stream "$p" "$@"
fi
set -C; echo $$ > "$p" || { rmdir "$d" 2>/dev/null; exit 1; }
"$@" & c=$!
trap 'kill -s TERM "$c" 2>/dev/null; wait "$c" 2>/dev/null; rm -f "$p"; rmdir "$d" 2>/dev/null; exit 143' TERM INT
wait "$c"; rc=$?
rm -f "$p"
rmdir "$d" 2>/dev/null
exit $rc"#;

/// Runs in a *new* WSL process only when the distribution is still running, so
/// cancellation never starts a stopped distribution as a side effect.
const STREAM_STOP_SCRIPT: &str = r#"p="$1"; shift
d=${p%/*}
uid=$(id -u) || exit 0
# The directory must be ours, a real directory, and inaccessible to anyone else. A
# caller who pre-created an entry in shared /tmp therefore cannot hand us a PID file.
[ -d "$d" ] && [ ! -L "$d" ] || exit 0
[ "$(stat -c %u -- "$d" 2>/dev/null)" = "$uid" ] || exit 0
case "$(stat -c %a -- "$d" 2>/dev/null)" in 700|0700) ;; *) exit 0;; esac
# Cancellation can race the wrapper's first instruction: wait briefly for the PID.
i=0
while [ ! -f "$p" ] && [ "$i" -lt 10 ]; do sleep 0.05; i=$((i+1)); done
[ -f "$p" ] && [ ! -L "$p" ] || { rmdir "$d" 2>/dev/null; exit 0; }
[ "$(stat -c %u -- "$p" 2>/dev/null)" = "$uid" ] || exit 0
case "$(stat -c %a -- "$p" 2>/dev/null)" in 600|0600) ;; *) exit 0;; esac
pid=$(cat "$p" 2>/dev/null) || exit 0
case "$pid" in ''|*[!0-9]*) exit 0;; esac
[ "$pid" -gt 1 ] || exit 0
pgrp=""
check() {
  [ -d "$d" ] && [ ! -L "$d" ] || return 1
  [ "$(stat -c %u -- "$d" 2>/dev/null)" = "$uid" ] || return 1
  [ -f "$p" ] && [ ! -L "$p" ] || return 1
  [ "$(stat -c %u -- "$p" 2>/dev/null)" = "$uid" ] || return 1
  [ -r "/proc/$pid/cmdline" ] || return 1
  # The process must belong to the same identity that owns the private directory.
  [ "$(stat -c %u -- "/proc/$pid" 2>/dev/null)" = "$uid" ] || return 1
  s=$(cat "/proc/$pid/stat" 2>/dev/null) || return 1
  rest=${s##*) }
  set -- $rest
  [ "$#" -ge 3 ] || return 1
  pgrp=$3
  [ "$pgrp" -gt 1 ] 2>/dev/null || return 1
  # Only our wrapper is allowed: cmdline must carry the exact marker and this stream's
  # private PID path as separate argv entries, not an unrelated process with any PID.
  marker=0
  file=0
  cmd=$(tr '\000' '\n' < "/proc/$pid/cmdline" 2>/dev/null) || return 1
  oldifs=$IFS
  IFS='
'
  for arg in $cmd; do
    [ "$arg" = "wsl-ui-stream" ] && marker=1
    [ "$arg" = "$p" ] && file=1
  done
  IFS=$oldifs
  [ "$marker" -eq 1 ] && [ "$file" -eq 1 ]
}
check || exit 0
if [ "$pgrp" = "$pid" ]; then
  kill -s TERM -- "-$pid" 2>/dev/null
fi
kill -s TERM "$pid" 2>/dev/null
i=0
while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 20 ]; do sleep 0.1; i=$((i+1)); done
# Re-check before the un-catchable signal: the wrapper may have exited and its PID
# could have been reused since the first check.
if check; then
  if [ "$pgrp" = "$pid" ]; then
    kill -s KILL -- "-$pid" 2>/dev/null
  fi
  kill -s KILL "$pid" 2>/dev/null
fi
rm -f "$p"
rmdir "$d" 2>/dev/null
exit 0"#;

/// Terminate the process group inside the distribution before killing the
/// Windows-side `wsl.exe` client. Killing the client alone can leave the Linux
/// command (a pull, log follow, compose run, …) running in the background.
fn stop_in_distro(distro: &str, pid_file: &str, as_root: bool) {
    let running = crate::wsl::list_running_distribution_names()
        .map(|names| names.iter().any(|name| name.eq_ignore_ascii_case(distro)))
        .unwrap_or(false);
    if !running {
        return;
    }
    let _ = wsl_executor().exec_program_with_stdin(
        distro,
        None,
        "sh",
        &["-c", STREAM_STOP_SCRIPT, "stop", pid_file],
        &[],
        as_root,
        15,
    );
}

/// Remove a registered stream and terminate its Linux-side process group.
fn terminate_stream(key: &StreamKey, stream: StreamHandle) {
    stop_in_distro(&key.distro, &stream.pid_file, stream.as_root);
    kill_child(stream.child);
}

/// Takes our own registration back, keyed on the spawn generation so a reused
/// session id can never make a stale reader reap a newer stream.
fn take_stream_if_current(key: &StreamKey, generation: u64) -> Option<StreamHandle> {
    let mut hub = lock_hub();
    if hub
        .streams
        .get(key)
        .map(|stream| stream.generation)
        == Some(generation)
    {
        hub.streams.remove(key)
    } else {
        None
    }
}

/// Stop the stream owned by `session`. A stop for an older session leaves the
/// newer stream alone; a stop that arrives while its start is still spawning
/// records the cancellation (only then, so nothing stale accumulates) and the
/// late start discards itself.
fn stop_stream(key: &StreamKey, session: u64) {
    let stream = {
        let mut hub = lock_hub();
        let current = hub.streams.get(key).map(|stream| stream.session);
        if current == Some(session) {
            hub.streams.remove(key)
        } else {
            if hub
                .pending
                .get(key)
                .is_some_and(|sessions| sessions.contains(&session))
            {
                hub.cancelled.entry(key.clone()).or_default().insert(session);
            }
            None
        }
    };
    if let Some(stream) = stream {
        terminate_stream(key, stream);
    }
}

/// Kill every stream (app exit or Docker window close) and reject starts that
/// were still spawning when the window went away.
pub fn stop_all_streams() {
    let streams: Vec<(StreamKey, StreamHandle)> = {
        let mut hub = lock_hub();
        hub.epoch = hub.epoch.wrapping_add(1);
        hub.cancelled.clear();
        hub.pending.clear();
        std::mem::take(&mut hub.streams).into_iter().collect()
    };
    for (key, stream) in streams {
        terminate_stream(&key, stream);
    }
}

/// Runs `program args...` inside a distribution as argv for `wsl.exe`, with
/// stdio piped for a long-lived reader. The command is wrapped in a small
/// `sh` process-group leader so cancellation can reach the Linux process tree.
fn spawn_stream_child(
    distro: &str,
    as_root: bool,
    program: &str,
    args: &[String],
    pid_file: &str,
) -> Result<std::process::Child, DockerError> {
    let wsl_path = crate::settings::get_executable_paths().wsl;
    let mut command = crate::utils::wsl_command(&wsl_path);
    command.arg("-d").arg(distro);
    if as_root {
        command.arg("-u").arg("root");
    }
    command
        .arg("--exec")
        .arg("sh")
        .arg("-c")
        .arg(STREAM_WRAPPER)
        .arg("wsl-ui-stream")
        .arg(pid_file)
        .arg(program)
        .args(args);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command.spawn().map_err(|error| {
        DockerError::new(
            DockerErrorKind::Wsl,
            format!("failed to start {} in '{}': {}", program, distro, error),
        )
    })
}

// ==================== Tauri commands ====================

#[tauri::command]
pub async fn docker_container_action(
    distro: String,
    id: String,
    action: String,
) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    validate_ref(&id, "container")?;
    let action = ContainerAction::parse(&action).ok_or_else(|| {
        DockerError::new(
            DockerErrorKind::InvalidArgument,
            format!("unknown container action: {}", action),
        )
    })?;
    tokio::task::spawn_blocking(move || container_action(&distro, &id, action))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_container_logs(
    distro: String,
    id: String,
    tail: Option<usize>,
) -> Result<DockerLogs, DockerError> {
    validate_distro(&distro)?;
    validate_ref(&id, "container")?;
    tokio::task::spawn_blocking(move || container_logs(&distro, &id, tail))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_container_details(
    distro: String,
    id: String,
) -> Result<DockerContainerDetail, DockerError> {
    validate_distro(&distro)?;
    validate_ref(&id, "container")?;
    tokio::task::spawn_blocking(move || container_details(&distro, &id))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

/// Create a container from the form. Answers with the new container id.
#[tauri::command]
pub async fn docker_container_create(
    distro: String,
    spec: ContainerCreateSpec,
) -> Result<String, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || create_container(&distro, &spec))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

/// Validate a form and render the command it stands for, without touching a
/// daemon. The create dialog shows this so the user sees the same argument
/// vector the app will execute.
#[tauri::command]
pub fn docker_container_preview(spec: ContainerCreateSpec) -> Result<String, DockerError> {
    Ok(preview_command(&build_create_args(&spec)?))
}

#[tauri::command]
pub async fn docker_remove_image(
    distro: String,
    id: String,
    force: bool,
) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    validate_image_ref(&id)?;
    tokio::task::spawn_blocking(move || remove_image(&distro, &id, force))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_prune_images(distro: String) -> Result<String, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || prune_images(&distro))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_remove_volume(distro: String, name: String) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    validate_ref(&name, "volume")?;
    tokio::task::spawn_blocking(move || remove_volume(&distro, &name))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_prune_volumes(distro: String) -> Result<String, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || prune_volumes(&distro))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_remove_network(distro: String, id: String) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    validate_ref(&id, "network")?;
    tokio::task::spawn_blocking(move || remove_network(&distro, &id))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

// ==================== Docker window ====================

/// Open the Docker UI in its own window (or focus it and switch the distro).
#[tauri::command]
pub async fn open_docker_window(app: AppHandle, distro: String) -> Result<(), DockerError> {
    validate_distro(&distro)?;

    if let Some(window) = app.get_webview_window("docker") {
        focus_existing_docker_window(&window, &distro);
        return Ok(());
    }

    *DOCKER_WINDOW_TARGET
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some(distro.clone());

    match WebviewWindowBuilder::new(&app, "docker", WebviewUrl::App("index.html".into()))
        .title("Docker — WSL UI")
        .inner_size(1280.0, 840.0)
        .min_inner_size(960.0, 600.0)
        .center()
        .build()
    {
        Ok(_) => Ok(()),
        Err(build_error) => {
            // Two clicks can race creating the same label; if the other call
            // won, just treat this one as focusing the existing window.
            if let Some(window) = app.get_webview_window("docker") {
                focus_existing_docker_window(&window, &distro);
                Ok(())
            } else {
                Err(DockerError::new(
                    DockerErrorKind::Wsl,
                    format!("failed to open the Docker window: {}", build_error),
                ))
            }
        }
    }
}

fn focus_existing_docker_window(window: &tauri::WebviewWindow, distro: &str) {
    *DOCKER_WINDOW_TARGET
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some(distro.to_string());
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    // Always emit: the window compares the target with the distro it is
    // currently showing, so the same distro only raises the window while a
    // different one (or one changed in-window) switches over.
    let _ = window.emit("docker-select-distro", distro);
}

/// Initial distro for a freshly created Docker window.
#[tauri::command]
pub fn docker_window_target() -> Option<String> {
    DOCKER_WINDOW_TARGET
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone()
}

/// Forget the requested distro when the Docker window closes, so a later
/// re-open always starts from the card the user actually clicked.
pub fn clear_docker_window_target() {
    *DOCKER_WINDOW_TARGET
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = None;
}

#[tauri::command]
pub async fn docker_snapshot(
    distro: String,
    scope: Option<String>,
) -> Result<DockerSnapshot, DockerError> {
    let scope = SnapshotScope::parse(scope.as_deref())?;
    tokio::task::spawn_blocking(move || load_snapshot(&distro, scope))
        .await
        .map_err(|error| DockerError::new(DockerErrorKind::CommandFailed, error.to_string()))?
}

#[tauri::command]
pub async fn docker_stats_start(
    distro: String,
    session: u64,
    on_event: tauri::ipc::Channel<StatsEvent>,
) -> Result<(), DockerError> {
    tokio::task::spawn_blocking(move || -> Result<(), DockerError> {
        validate_distro(&distro)?;
        if session == 0 {
            return Err(DockerError::new(
                DockerErrorKind::InvalidArgument,
                "stats session id must be positive",
            ));
        }

        // Mark the start pending before any slow work; the guard owns the
        // child from spawn on and kills it if registration never happens.
        let key = stream_key("stats", &distro);
        let mut guard = StartGuard::begin(key.clone(), session, false)?;
        // Capture the window epoch before the slow spawn so a shutdown that
        // happens while we spawn makes the registration below discard itself.
        let epoch = current_epoch();

        // The pending entry and the epoch are taken *before* the readiness check: a tab
        // switch or a closed dialog during `ensure_distro_running` must find something to
        // cancel, or the stop is discarded and this start later spawns a stream
        // whose cleanup already ran.
        ensure_distro_running(&distro)?;
        let args: Vec<String> = ["stats", "--no-trunc", "--format", "{{json .}}"]
            .iter()
            .map(|arg| arg.to_string())
            .collect();
        let mut child = spawn_stream_child(&distro, false, "docker", &args, &guard.pid_file)?;
        let stdout = child.stdout.take();
        // Collect stderr so a stream that dies before its first sample can
        // report why instead of silently yielding no numbers.
        let stderr = child.stderr.take();
        guard.child = Some(child);
        let Some(stdout) = stdout else {
            return Err(DockerError::new(
                DockerErrorKind::Wsl,
                format!("docker stats in '{}' has no output pipe", distro),
            ));
        };
        let stderr_text = Arc::new(Mutex::new(String::new()));
        let stderr_join = stderr.map(|stderr| {
            let sink = Arc::clone(&stderr_text);
            std::thread::spawn(move || {
                let mut text = String::new();
                let _ = std::io::BufReader::new(stderr).read_to_string(&mut text);
                *sink.lock().unwrap_or_else(|e| e.into_inner()) = text;
            })
        });

        let generation = next_generation();
        // Register only if this start still owns the window, its exact session
        // was not cancelled by a racing stop, and no newer session already
        // holds the stream. Discarded starts kill their child via the guard.
        match guard.register(generation, epoch) {
            Some(replaced) => {
                if let Some(old) = replaced {
                    terminate_stream(&key, old);
                }
            }
            None => return Ok(()),
        }

        let stream_distro = distro.clone();
        std::thread::spawn(move || {
            let mut saw_sample = false;
            let mut send_failed = false;
            read_capped_lines(stdout, |line| {
                let Some(stats) = parse_stats_line(&line) else {
                    return true;
                };
                saw_sample = true;
                if on_event.send(StatsEvent::Stats(stats)).is_err() {
                    send_failed = true;
                    return false;
                }
                true
            });
            // Reap *our* stream, identified by the spawn generation so a
            // reused session id cannot make this reader kill a newer stream.
            // The channel may have closed while the process is still alive,
            // so kill it before waiting instead of blocking on an endless
            // stream.
            let leftover = take_stream_if_current(&key, generation);
            let owned_reap = leftover.is_some();
            if let Some(stream) = leftover {
                kill_child(stream.child);
            }
            // Our stream ended on its own before any sample: surface the
            // reason (the UI keeps showing the last known state until the
            // next snapshot disagrees).
            if owned_reap && !saw_sample && !send_failed {
                if let Some(handle) = stderr_join {
                    let _ = handle.join();
                }
                let message = stderr_text
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .trim()
                    .to_string();
                // `docker stats` exits quietly once nothing is running left,
                // which is a healthy idle engine, not a failure: every real
                // problem (daemon down, socket denied, CLI missing) writes to
                // stderr. Staying silent here keeps the last snapshot's truth.
                if !message.is_empty() {
                    let _ = on_event.send(StatsEvent::Error(classify_failure(
                        &stream_distro, &message, "",
                    )));
                }
            }
        });

        Ok(())
    })
    .await
    .map_err(|error| DockerError::new(DockerErrorKind::CommandFailed, error.to_string()))?
}

#[tauri::command]
pub fn docker_stats_stop(distro: String, session: u64) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    stop_stream(&stream_key("stats", &distro), session);
    Ok(())
}

// ==================== Container update / rename ====================

#[tauri::command]
pub async fn docker_container_update(
    distro: String,
    id: String,
    spec: ContainerUpdateSpec,
) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || update_container(&distro, &id, &spec))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_container_rename(
    distro: String,
    id: String,
    name: String,
) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || rename_container(&distro, &id, &name))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

// ==================== Volume / network creation ====================

#[tauri::command]
pub async fn docker_volume_create(
    distro: String,
    name: String,
    driver: Option<String>,
    opts: Option<Vec<EnvSpec>>,
) -> Result<String, DockerError> {
    validate_distro(&distro)?;
    let opts = opts.unwrap_or_default();
    tokio::task::spawn_blocking(move || create_volume(&distro, &name, driver.as_deref(), &opts))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_network_create(
    distro: String,
    spec: NetworkCreateSpec,
) -> Result<String, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || create_network(&distro, &spec))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

// ==================== Disk usage ====================

#[tauri::command]
pub async fn docker_system_df(distro: String) -> Result<DockerDiskUsage, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || system_df(&distro))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_prune_system(
    distro: String,
    all: bool,
    volumes: bool,
) -> Result<String, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || prune_system(&distro, all, volumes))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

// ==================== Container console ====================

/// Open a console inside a running container by handing `docker exec -it` to
/// the user's terminal. The container id and the shell name are validated
/// before they are joined into the shell line the terminal runs.
#[tauri::command]
pub async fn docker_container_console(
    distro: String,
    id: String,
    shell: Option<String>,
) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    validate_ref(&id, "container")?;
    let shell = match shell.as_deref().map(str::trim).unwrap_or("") {
        "" => "sh",
        value @ ("sh" | "bash" | "zsh" | "fish") => value,
        other => {
            return Err(DockerError::new(
                DockerErrorKind::InvalidArgument,
                format!("unsupported shell: {}", other),
            ))
        }
    };
    let command = format!("docker exec -it {} {}", id, shell);
    let terminal_command = crate::settings::get_settings().terminal_command;
    tokio::task::spawn_blocking(move || {
        crate::wsl::WslService::open_terminal_with_command(
            &distro,
            None,
            &command,
            &terminal_command,
        )
        .map_err(|error| map_wsl_error(&distro, error))
    })
    .await
    .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

// ==================== Image pull stream ====================

fn wait_child(mut child: std::process::Child) -> bool {
    child.wait().map(|status| status.success()).unwrap_or(false)
}

#[tauri::command]
pub async fn docker_image_pull_start(
    distro: String,
    image: String,
    session: u64,
    on_event: tauri::ipc::Channel<PullEvent>,
) -> Result<(), DockerError> {
    tokio::task::spawn_blocking(move || -> Result<(), DockerError> {
        validate_distro(&distro)?;
        validate_image_ref(&image)?;
        if session == 0 {
            return Err(DockerError::new(
                DockerErrorKind::InvalidArgument,
                "pull session id must be positive",
            ));
        }

        let key = stream_key("pull", &distro);
        let mut guard = StartGuard::begin(key.clone(), session, false)?;
        let epoch = current_epoch();

        // The pending entry and the epoch are taken *before* the readiness check: a tab
        // switch or a closed dialog during `ensure_distro_running` must find something to
        // cancel, or the stop is discarded and this start later spawns a stream
        // whose cleanup already ran.
        ensure_distro_running(&distro)?;
        // `docker pull` has no `--progress` flag (the CLI reference lists only
        // `-a`, `--platform` and `-q`), so passing one would fail the whole pull.
        // Layer progress is printed to stderr when stdout is a pipe, and the
        // digest/status lines land on stdout on some versions, so both pipes are
        // forwarded to the channel and neither is assumed to carry data.
        let args: Vec<String> = vec!["pull".to_string(), image.clone()];
        let mut child = spawn_stream_child(&distro, false, "docker", &args, &guard.pid_file)?;
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        guard.child = Some(child);

        let collected = Arc::new(Mutex::new(String::new()));
        // A dead channel means the frontend is gone: stop reading and reap the
        // child instead of waiting for a pull that nobody is watching.
        let send_failed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut readers = Vec::new();
        if let Some(stderr) = stderr {
            let sink = Arc::clone(&collected);
            let events = on_event.clone();
            let send_failed = Arc::clone(&send_failed);
            readers.push(std::thread::spawn(move || {
                read_capped_lines(stderr, |line| {
                    {
                        let mut text = sink.lock().unwrap_or_else(|e| e.into_inner());
                        if text.len() < MAX_STREAM_DIAGNOSTICS {
                            text.push_str(&line);
                            text.push('\n');
                        }
                    }
                    if events.send(PullEvent::Line(line)).is_err() {
                        send_failed.store(true, Ordering::Relaxed);
                        return false;
                    }
                    true
                });
            }));
        }
        if let Some(stdout) = stdout {
            let events = on_event.clone();
            let send_failed = Arc::clone(&send_failed);
            readers.push(std::thread::spawn(move || {
                read_capped_lines(stdout, |line| {
                    if events.send(PullEvent::Line(line)).is_err() {
                        send_failed.store(true, Ordering::Relaxed);
                        return false;
                    }
                    true
                });
            }));
        }

        let generation = next_generation();
        match guard.register(generation, epoch) {
            Some(replaced) => {
                if let Some(old) = replaced {
                    terminate_stream(&key, old);
                }
            }
            None => return Ok(()),
        }

        let stream_distro = distro.clone();
        std::thread::spawn(move || {
            for reader in readers {
                let _ = reader.join();
            }
            // A stopped or superseded stream sends nothing: whoever stopped it
            // owns the outcome.
            let Some(stream) = take_stream_if_current(&key, generation) else {
                return;
            };
            if send_failed.load(Ordering::Relaxed) {
                // The follow pipe stays open for the life of the pull, so a
                // reader that gave up would otherwise leave the child running.
                kill_child(stream.child);
                return;
            }
            if wait_child(stream.child) {
                let _ = on_event.send(PullEvent::Done);
            } else {
                let message = collected
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                let error = classify_failure(&stream_distro, &message, "");
                let _ = on_event.send(PullEvent::Error(error));
            }
        });

        Ok(())
    })
    .await
    .map_err(|error| DockerError::new(DockerErrorKind::CommandFailed, error.to_string()))?
}

#[tauri::command]
pub fn docker_image_pull_stop(distro: String, session: u64) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    stop_stream(&stream_key("pull", &distro), session);
    Ok(())
}

// ==================== Long-running Docker tasks ====================

/// Run a finite Docker command while streaming its output and keeping it
/// interruptible. Tasks share one stream slot per distribution; a stop only
/// names the session it cancels, so a late start can never kill a newer task.
fn run_task_stream(
    distro: String,
    program: String,
    args: Vec<String>,
    display: String,
    session: u64,
    on_event: tauri::ipc::Channel<TaskEvent>,
    as_root: bool,
) -> Result<(), DockerError> {
    if session == 0 {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            "task session id must be positive",
        ));
    }

    let key = stream_key("task", &distro);
    let mut guard = StartGuard::begin(key.clone(), session, as_root)?;
    let epoch = current_epoch();
    // The command line is shown even when the readiness check below fails, so
    // the UI can put the failure next to what was actually attempted.
    let _ = on_event.send(TaskEvent::Command(display));
    ensure_distro_running(&distro)?;
    let mut child = spawn_stream_child(&distro, as_root, &program, &args, &guard.pid_file)?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    guard.child = Some(child);

    let collected = Arc::new(Mutex::new(String::new()));
    let send_failed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut readers = Vec::new();
    if let Some(stderr) = stderr {
        let sink = Arc::clone(&collected);
        let events = on_event.clone();
        let send_failed = Arc::clone(&send_failed);
        readers.push(std::thread::spawn(move || {
            read_capped_lines(stderr, |line| {
                {
                    let mut text = sink.lock().unwrap_or_else(|e| e.into_inner());
                    if text.len() < MAX_STREAM_DIAGNOSTICS {
                        text.push_str(&line);
                        text.push('\n');
                    }
                }
                if events.send(TaskEvent::Line(line)).is_err() {
                    send_failed.store(true, Ordering::Relaxed);
                    return false;
                }
                true
            });
        }));
    }
    if let Some(stdout) = stdout {
        let sink = Arc::clone(&collected);
        let events = on_event.clone();
        let send_failed = Arc::clone(&send_failed);
        readers.push(std::thread::spawn(move || {
            read_capped_lines(stdout, |line| {
                {
                    let mut text = sink.lock().unwrap_or_else(|e| e.into_inner());
                    if text.len() < MAX_STREAM_DIAGNOSTICS {
                        text.push_str(&line);
                        text.push('\n');
                    }
                }
                if events.send(TaskEvent::Line(line)).is_err() {
                    send_failed.store(true, Ordering::Relaxed);
                    return false;
                }
                true
            });
        }));
    }

    let generation = next_generation();
    match guard.register(generation, epoch) {
        Some(replaced) => {
            if let Some(old) = replaced {
                terminate_stream(&key, old);
            }
        }
        None => return Ok(()),
    }

    let stream_distro = distro.clone();
    std::thread::spawn(move || {
        for reader in readers {
            let _ = reader.join();
        }
        // A stopped or superseded task sends nothing: whoever stopped it owns
        // the outcome. In particular a cancelled pull must not report an error.
        let Some(stream) = take_stream_if_current(&key, generation) else {
            return;
        };
        if send_failed.load(Ordering::Relaxed) {
            // The frontend is gone; do not leave the command running unwatched.
            kill_child(stream.child);
            return;
        }
        if wait_child(stream.child) {
            let _ = on_event.send(TaskEvent::Done);
        } else {
            let message = collected
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            let error = classify_failure(&stream_distro, &message, "");
            let _ = on_event.send(TaskEvent::Error(error));
        }
    });

    Ok(())
}

/// Create a container while streaming `docker run` output. `docker run` may
/// pull the image first, so this is one of the actions that can outlive the
/// default command timeout and needs to be interruptible.
#[tauri::command]
pub async fn docker_container_create_start(
    distro: String,
    spec: ContainerCreateSpec,
    session: u64,
    on_event: tauri::ipc::Channel<TaskEvent>,
) -> Result<(), DockerError> {
    tokio::task::spawn_blocking(move || -> Result<(), DockerError> {
        validate_distro(&distro)?;
        let args = build_create_args(&spec)?;
        let display = preview_command(&args);
        run_task_stream(
            distro,
            "docker".to_string(),
            args,
            display,
            session,
            on_event,
            false,
        )
    })
    .await
    .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

/// Compose actions (`pull`, `up`, `down`, `stop`, `restart`) while streaming
/// output. The command string carries the exact compose file the action uses.
#[tauri::command]
pub async fn docker_compose_action_start(
    distro: String,
    project: String,
    action: String,
    legacy: bool,
    remove_volumes: Option<bool>,
    session: u64,
    on_event: tauri::ipc::Channel<TaskEvent>,
) -> Result<(), DockerError> {
    tokio::task::spawn_blocking(move || -> Result<(), DockerError> {
        validate_distro(&distro)?;
        validate_compose_project(&project)?;
        let (rest, _timeout) = compose_action_args(&action, remove_volumes.unwrap_or(false))?;
        let file = compose_file_path(&distro, &project)?;
        let (program, args) = compose_program_and_args(legacy, &project, &file, &rest);
        let display = preview_invocation(&program, &args);
        run_task_stream(distro, program, args, display, session, on_event, false)
    })
    .await
    .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub fn docker_task_stop(distro: String, session: u64) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    stop_stream(&stream_key("task", &distro), session);
    Ok(())
}

/// Stream `docker image prune -f` so it can show output and be cancelled.
#[tauri::command]
pub async fn docker_prune_images_start(
    distro: String,
    session: u64,
    on_event: tauri::ipc::Channel<TaskEvent>,
) -> Result<(), DockerError> {
    tokio::task::spawn_blocking(move || -> Result<(), DockerError> {
        validate_distro(&distro)?;
        let args = vec!["image".to_string(), "prune".to_string(), "-f".to_string()];
        let display = preview_command(&args);
        run_task_stream(distro, "docker".to_string(), args, display, session, on_event, false)
    })
    .await
    .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_prune_volumes_start(
    distro: String,
    session: u64,
    on_event: tauri::ipc::Channel<TaskEvent>,
) -> Result<(), DockerError> {
    tokio::task::spawn_blocking(move || -> Result<(), DockerError> {
        validate_distro(&distro)?;
        let args = vec!["volume".to_string(), "prune".to_string(), "-f".to_string()];
        let display = preview_command(&args);
        run_task_stream(distro, "docker".to_string(), args, display, session, on_event, false)
    })
    .await
    .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_prune_system_start(
    distro: String,
    all: bool,
    volumes: bool,
    session: u64,
    on_event: tauri::ipc::Channel<TaskEvent>,
) -> Result<(), DockerError> {
    tokio::task::spawn_blocking(move || -> Result<(), DockerError> {
        validate_distro(&distro)?;
        let mut args = vec!["system".to_string(), "prune".to_string(), "-f".to_string()];
        if all {
            args.push("--all".to_string());
        }
        if volumes {
            args.push("--volumes".to_string());
        }
        let display = preview_command(&args);
        run_task_stream(distro, "docker".to_string(), args, display, session, on_event, false)
    })
    .await
    .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_prune_target_start(
    distro: String,
    target: String,
    session: u64,
    on_event: tauri::ipc::Channel<TaskEvent>,
) -> Result<(), DockerError> {
    tokio::task::spawn_blocking(move || -> Result<(), DockerError> {
        validate_distro(&distro)?;
        let args: Vec<String> = prune_target_args(&target)?
            .into_iter()
            .map(str::to_string)
            .collect();
        let display = preview_command(&args);
        run_task_stream(distro, "docker".to_string(), args, display, session, on_event, false)
    })
    .await
    .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

/// Restart the Docker service as root while streaming the fixed script output.
#[tauri::command]
pub async fn docker_engine_restart_start(
    distro: String,
    session: u64,
    on_event: tauri::ipc::Channel<TaskEvent>,
) -> Result<(), DockerError> {
    tokio::task::spawn_blocking(move || -> Result<(), DockerError> {
        validate_distro(&distro)?;
        let args = vec![
            "-c".to_string(),
            "systemctl restart docker 2>&1 || service docker restart 2>&1".to_string(),
        ];
        let display = "systemctl restart docker || service docker restart (as root)".to_string();
        run_task_stream(distro, "sh".to_string(), args, display, session, on_event, true)
    })
    .await
    .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

/// Long-lived `docker events` stream. The frontend uses it to refresh only when
/// something actually changed instead of polling every resource on a timer.
#[tauri::command]
pub async fn docker_events_start(
    distro: String,
    session: u64,
    on_event: tauri::ipc::Channel<EventsEvent>,
) -> Result<(), DockerError> {
    tokio::task::spawn_blocking(move || -> Result<(), DockerError> {
        validate_distro(&distro)?;
        if session == 0 {
            return Err(DockerError::new(
                DockerErrorKind::InvalidArgument,
                "events session id must be positive",
            ));
        }
        let key = stream_key("events", &distro);
        let mut guard = StartGuard::begin(key.clone(), session, false)?;
        let epoch = current_epoch();
        ensure_distro_running(&distro)?;
        let args = vec![
            "events".to_string(),
            "--format".to_string(),
            "{{json .}}".to_string(),
        ];
        let mut child = spawn_stream_child(&distro, false, "docker", &args, &guard.pid_file)?;
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        guard.child = Some(child);

        let collected = Arc::new(Mutex::new(String::new()));
        let send_failed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut readers = Vec::new();
        if let Some(stderr) = stderr {
            let sink = Arc::clone(&collected);
            readers.push(std::thread::spawn(move || {
                read_capped_lines(stderr, |line| {
                    let mut text = sink.lock().unwrap_or_else(|e| e.into_inner());
                    if text.len() < MAX_STREAM_DIAGNOSTICS {
                        text.push_str(&line);
                        text.push('\n');
                    }
                    true
                });
            }));
        }
        if let Some(stdout) = stdout {
            let events = on_event.clone();
            let send_failed = Arc::clone(&send_failed);
            readers.push(std::thread::spawn(move || {
                read_capped_lines(stdout, |line| {
                    if events.send(EventsEvent::Event(line)).is_err() {
                        send_failed.store(true, Ordering::Relaxed);
                        return false;
                    }
                    true
                });
            }));
        }

        let generation = next_generation();
        match guard.register(generation, epoch) {
            Some(replaced) => {
                if let Some(old) = replaced {
                    terminate_stream(&key, old);
                }
            }
            None => return Ok(()),
        }

        let stream_distro = distro.clone();
        std::thread::spawn(move || {
            for reader in readers {
                let _ = reader.join();
            }
            let Some(stream) = take_stream_if_current(&key, generation) else {
                return;
            };
            if send_failed.load(Ordering::Relaxed) {
                kill_child(stream.child);
                return;
            }
            if wait_child(stream.child) {
                let _ = on_event.send(EventsEvent::Done);
            } else {
                let message = collected
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                let error = classify_failure(&stream_distro, &message, "");
                let _ = on_event.send(EventsEvent::Error(error));
            }
        });
        Ok(())
    })
    .await
    .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub fn docker_events_stop(distro: String, session: u64) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    stop_stream(&stream_key("events", &distro), session);
    Ok(())
}

// ==================== Log follow stream ====================

fn validate_log_tail(tail: Option<usize>) -> Result<String, DockerError> {
    let tail = tail.unwrap_or(DEFAULT_LOG_TAIL);
    if tail == 0 || tail > MAX_LOG_TAIL {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            format!("log tail must be between 1 and {}", MAX_LOG_TAIL),
        ));
    }
    Ok(tail.to_string())
}

/// Shared reader for `docker logs --follow` (container) and `compose logs`
/// (stack). Both stream through the "logs" slot of the stream hub.
fn run_log_stream(
    distro: &str,
    program: &str,
    args: &[String],
    session: u64,
    on_event: tauri::ipc::Channel<LogsEvent>,
) -> Result<(), DockerError> {
    if session == 0 {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            "logs session id must be positive",
        ));
    }

    let key = stream_key("logs", distro);
    let mut guard = StartGuard::begin(key.clone(), session, false)?;
    let epoch = current_epoch();

    // The pending entry and the epoch are taken *before* the readiness check: a tab
    // switch or a closed dialog during `ensure_distro_running` must find something to
    // cancel, or the stop is discarded and this start later spawns a stream
    // whose cleanup already ran.
    ensure_distro_running(distro)?;
    let mut child = spawn_stream_child(distro, false, program, args, &guard.pid_file)?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    guard.child = Some(child);

    let collected = Arc::new(Mutex::new(String::new()));
    // A dead channel means the frontend went away while `--follow` keeps the
    // pipes open: stop reading and kill the child instead of waiting forever.
    let send_failed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut readers = Vec::new();
    if let Some(stderr) = stderr {
        let sink = Arc::clone(&collected);
        let events = on_event.clone();
        let send_failed = Arc::clone(&send_failed);
        readers.push(std::thread::spawn(move || {
            read_capped_lines(stderr, |line| {
                {
                    let mut text = sink.lock().unwrap_or_else(|e| e.into_inner());
                    if text.len() < MAX_STREAM_DIAGNOSTICS {
                        text.push_str(&line);
                        text.push('\n');
                    }
                }
                if events.send(LogsEvent::Line(line)).is_err() {
                    send_failed.store(true, Ordering::Relaxed);
                    return false;
                }
                true
            });
        }));
    }
    if let Some(stdout) = stdout {
        let events = on_event.clone();
        let send_failed = Arc::clone(&send_failed);
        readers.push(std::thread::spawn(move || {
            read_capped_lines(stdout, |line| {
                if events.send(LogsEvent::Line(line)).is_err() {
                    send_failed.store(true, Ordering::Relaxed);
                    return false;
                }
                true
            });
        }));
    }

    let generation = next_generation();
    match guard.register(generation, epoch) {
        Some(replaced) => {
            if let Some(old) = replaced {
                terminate_stream(&key, old);
            }
        }
        None => return Ok(()),
    }

    let stream_distro = distro.to_string();
    std::thread::spawn(move || {
        for reader in readers {
            let _ = reader.join();
        }
        let Some(stream) = take_stream_if_current(&key, generation) else {
            return;
        };
        if send_failed.load(Ordering::Relaxed) {
            kill_child(stream.child);
            return;
        }
        if wait_child(stream.child) {
            let _ = on_event.send(LogsEvent::Done);
        } else {
            let message = collected.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if !message.trim().is_empty() {
                let _ = on_event.send(LogsEvent::Error(classify_failure(
                    &stream_distro,
                    &message,
                    "",
                )));
            }
        }
    });

    Ok(())
}

#[tauri::command]
pub async fn docker_logs_start(
    distro: String,
    id: String,
    tail: Option<usize>,
    session: u64,
    on_event: tauri::ipc::Channel<LogsEvent>,
) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    validate_ref(&id, "container")?;
    let tail = validate_log_tail(tail)?;
    tokio::task::spawn_blocking(move || {
        let args: Vec<String> = vec![
            "logs".to_string(),
            "--follow".to_string(),
            "--timestamps".to_string(),
            "--tail".to_string(),
            tail,
            id,
        ];
        run_log_stream(&distro, "docker", &args, session, on_event)
    })
    .await
    .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub fn docker_logs_stop(distro: String, session: u64) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    stop_stream(&stream_key("logs", &distro), session);
    Ok(())
}

// ==================== Compose stacks ====================

const MAX_COMPOSE_FILE_BYTES: usize = 512 * 1024;
/// A create can carry an image download, so it gets compose's room rather than
/// the default command timeout.
const CREATE_TIMEOUT_SECS: u64 = 600;
/// One-shot compose actions (`up`, `pull`) can take a while on a slow network.
const COMPOSE_TIMEOUT_SECS: u64 = 600;

fn validate_compose_project(value: &str) -> Result<(), DockerError> {
    let valid = !value.is_empty()
        && value.len() <= 64
        && value
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && value.chars().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '_' | '.' | '-')
        });
    if !valid {
        return Err(invalid("compose project", value));
    }
    Ok(())
}

/// The distro user's home directory. A fixed `sh -c` read: the path is needed
/// to place compose files under it, and nothing user-supplied is interpolated
/// into the script.
fn distro_home(distro: &str) -> Result<String, DockerError> {
    let output = wsl_executor()
        .exec_program(distro, None, "sh", &["-c", "printf %s \"$HOME\""])
        .map_err(|error| map_wsl_error(distro, error))?;
    let home = output.stdout.trim().to_string();
    if !output.success || !home.starts_with('/') || home.contains('\n') {
        return Err(DockerError::new(
            DockerErrorKind::CommandFailed,
            format!("could not determine the home directory in '{}'", distro),
        ));
    }
    Ok(home)
}

fn compose_directory(distro: &str, project: &str) -> Result<String, DockerError> {
    validate_compose_project(project)?;
    Ok(format!(
        "{}/.wsl-ui/compose/{}",
        distro_home(distro)?,
        project
    ))
}

fn compose_file_path(distro: &str, project: &str) -> Result<String, DockerError> {
    Ok(format!(
        "{}/docker-compose.yaml",
        compose_directory(distro, project)?
    ))
}

/// Program + argv for one compose invocation. v2 is the `docker compose`
/// plugin; v1 is the standalone `docker-compose` binary. The only place the
/// difference lives.
fn compose_program_and_args(
    legacy: bool,
    project: &str,
    file: &str,
    rest: &[&str],
) -> (String, Vec<String>) {
    let mut args: Vec<String> = Vec::with_capacity(rest.len() + 6);
    if !legacy {
        args.push("compose".to_string());
    }
    args.push("-p".to_string());
    args.push(project.to_string());
    args.push("-f".to_string());
    args.push(file.to_string());
    args.extend(rest.iter().map(|arg| arg.to_string()));
    (
        if legacy {
            "docker-compose".to_string()
        } else {
            "docker".to_string()
        },
        args,
    )
}

fn run_compose(
    distro: &str,
    legacy: bool,
    project: &str,
    rest: &[&str],
    timeout_secs: u64,
) -> Result<CommandOutput, DockerError> {
    let file = compose_file_path(distro, project)?;
    let (program, args) = compose_program_and_args(legacy, project, &file, rest);
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    wsl_executor()
        .exec_program_with_stdin(distro, None, &program, &refs, &[], false, timeout_secs)
        .map_err(|error| map_wsl_error(distro, error))
}

fn compose_read(distro: &str, project: &str) -> Result<Option<String>, DockerError> {
    validate_distro(distro)?;
    validate_compose_project(project)?;
    ensure_distro_running(distro)?;
    let path = compose_file_path(distro, project)?;
    let output = wsl_executor()
        .exec_program(distro, None, "cat", &["--", &path])
        .map_err(|error| map_wsl_error(distro, error))?;
    if output.success {
        return Ok(Some(output.stdout));
    }
    let combined = format!("{}{}", output.stderr, output.stdout).to_lowercase();
    if combined.contains("no such file") || combined.contains("cannot open") {
        return Ok(None);
    }
    Err(classify_failure(distro, &output.stderr, &output.stdout))
}

fn compose_save(
    distro: &str,
    project: &str,
    content: &str,
    legacy: bool,
) -> Result<(), DockerError> {
    validate_distro(distro)?;
    validate_compose_project(project)?;
    if content.len() > MAX_COMPOSE_FILE_BYTES {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            format!(
                "compose file is larger than {} KiB",
                MAX_COMPOSE_FILE_BYTES / 1024
            ),
        ));
    }
    ensure_distro_running(distro)?;
    let dir = compose_directory(distro, project)?;
    let path = format!("{}/docker-compose.yaml", dir);
    // Validate before replacing. Writing the new content straight to the working
    // file means one syntax error destroys a stack's definition, and Stop,
    // Restart and Delete would then run against the broken file.
    let tmp = format!("{}.wsl-ui-tmp", path);
    let mkdir = wsl_executor()
        .exec_program(distro, None, "mkdir", &["-p", "--", &dir])
        .map_err(|error| map_wsl_error(distro, error))?;
    if !mkdir.success {
        return Err(classify_failure(distro, &mkdir.stderr, &mkdir.stdout));
    }
    let write = wsl_executor()
        .exec_program_with_stdin(
            distro,
            None,
            "tee",
            &["--", tmp.as_str()],
            content.as_bytes(),
            false,
            60,
        )
        .map_err(|error| map_wsl_error(distro, error))?;
    if !write.success {
        let _ = wsl_executor().exec_program(distro, None, "rm", &["-f", "--", &tmp]);
        return Err(classify_failure(distro, &write.stderr, &write.stdout));
    }
    // The engine is the YAML authority: `config` reports syntax and semantic
    // errors with line numbers, so there is no parser in the app.
    let quiet = if legacy { "-q" } else { "--quiet" };
    let (program, args) = compose_program_and_args(legacy, project, &tmp, &["config", quiet]);
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let validation = wsl_executor()
        .exec_program_with_stdin(
            distro,
            None,
            &program,
            &refs,
            &[],
            false,
            60,
        )
        .map_err(|error| map_wsl_error(distro, error))?;
    if !validation.success {
        // Leave the working file alone and say what is wrong.
        let _ = wsl_executor().exec_program(distro, None, "rm", &["-f", "--", &tmp]);
        return Err(classify_failure(
            distro,
            &validation.stderr,
            &validation.stdout,
        ));
    }
    let replace = wsl_executor()
        .exec_program(distro, None, "mv", &["-f", "--", &tmp, &path])
        .map_err(|error| map_wsl_error(distro, error))?;
    if !replace.success {
        let _ = wsl_executor().exec_program(distro, None, "rm", &["-f", "--", &tmp]);
        return Err(classify_failure(distro, &replace.stderr, &replace.stdout));
    }
    Ok(())
}

fn compose_delete(distro: &str, project: &str) -> Result<(), DockerError> {
    validate_distro(distro)?;
    validate_compose_project(project)?;
    ensure_distro_running(distro)?;
    let dir = compose_directory(distro, project)?;
    let path = format!("{}/docker-compose.yaml", dir);
    let remove = wsl_executor()
        .exec_program(distro, None, "rm", &["-f", "--", &path])
        .map_err(|error| map_wsl_error(distro, error))?;
    if !remove.success {
        return Err(classify_failure(distro, &remove.stderr, &remove.stdout));
    }
    // Best effort: only removes the directory when it is already empty.
    let _ = wsl_executor().exec_program(distro, None, "rmdir", &["--", &dir]);
    Ok(())
}

fn compose_action(
    distro: &str,
    project: &str,
    action: &str,
    legacy: bool,
    remove_volumes: bool,
) -> Result<String, DockerError> {
    validate_distro(distro)?;
    validate_compose_project(project)?;
    let (rest, timeout_secs) = compose_action_args(action, remove_volumes)?;
    ensure_distro_running(distro)?;
    let output = run_compose(distro, legacy, project, &rest, timeout_secs)?;
    if !output.success {
        return Err(classify_failure(distro, &output.stderr, &output.stdout));
    }
    // Compose writes the service summary to stdout and warnings to stderr;
    // joining them without a separator glues the last row to the first warning.
    let stdout = output.stdout.trim();
    let stderr = output.stderr.trim();
    let combined = match (stdout.is_empty(), stderr.is_empty()) {
        (true, _) => stderr.to_string(),
        (_, true) => stdout.to_string(),
        _ => format!("{}\n{}", stdout, stderr),
    };
    Ok(combined)
}

/// Subcommand arguments and timeout for one compose action.
fn compose_action_args(
    action: &str,
    remove_volumes: bool,
) -> Result<(Vec<&'static str>, u64), DockerError> {
    Ok(match action {
        "up" => (vec!["up", "--detach"], COMPOSE_TIMEOUT_SECS),
        "down" => (
            if remove_volumes {
                vec!["down", "-v"]
            } else {
                vec!["down"]
            },
            300,
        ),
        "restart" => (vec!["restart"], 300),
        "stop" => (vec!["stop"], 120),
        "pull" => (vec!["pull"], COMPOSE_TIMEOUT_SECS),
        other => {
            return Err(DockerError::new(
                DockerErrorKind::InvalidArgument,
                format!("unknown compose action: {}", other),
            ))
        }
    })
}

#[tauri::command]
pub async fn docker_compose_read(
    distro: String,
    project: String,
) -> Result<Option<String>, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || compose_read(&distro, &project))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_compose_save(
    distro: String,
    project: String,
    content: String,
    legacy: bool,
) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || compose_save(&distro, &project, &content, legacy))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_compose_delete(distro: String, project: String) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || compose_delete(&distro, &project))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_compose_action(
    distro: String,
    project: String,
    action: String,
    legacy: bool,
    remove_volumes: Option<bool>,
) -> Result<String, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || {
        compose_action(&distro, &project, &action, legacy, remove_volumes.unwrap_or(false))
    })
    .await
    .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_compose_logs_start(
    distro: String,
    project: String,
    tail: Option<usize>,
    legacy: bool,
    session: u64,
    on_event: tauri::ipc::Channel<LogsEvent>,
) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    validate_compose_project(&project)?;
    let tail = validate_log_tail(tail)?;
    tokio::task::spawn_blocking(move || {
        let file = compose_file_path(&distro, &project)?;
        let rest: [&str; 4] = ["logs", "--follow", "--tail", tail.as_str()];
        let (program, args) = compose_program_and_args(legacy, &project, &file, &rest);
        run_log_stream(&distro, &program, &args, session, on_event)
    })
    .await
    .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

// ==================== Engine configuration ====================

const DAEMON_JSON: &str = "/etc/docker/daemon.json";

/// Each save gets its own temp name. Saves are not serialized across panel mounts, so
/// a shared fixed temp file lets two overlapping requests overwrite or move each
/// other's content (or leave mixed JSON that stops Docker from starting). The final
/// rename is atomic within `/etc/docker`, so the last completed save wins cleanly.
fn daemon_json_temp_path() -> Result<String, DockerError> {
    let token = random_token().ok_or_else(|| {
        DockerError::new(
            DockerErrorKind::CommandFailed,
            "could not generate a temporary daemon.json name",
        )
    })?;
    Ok(format!("/etc/docker/daemon.json.wsl-ui-tmp-{token}"))
}

fn engine_config_get(distro: &str) -> Result<String, DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    // /etc/docker is root-owned; read as root without a shell.
    let output = wsl_executor()
        .exec_program_with_stdin(distro, None, "cat", &["--", DAEMON_JSON], &[], true, 30)
        .map_err(|error| map_wsl_error(distro, error))?;
    if output.success {
        return Ok(output.stdout);
    }
    let combined = format!("{}{}", output.stderr, output.stdout).to_lowercase();
    if combined.contains("no such file") || combined.contains("does not exist") {
        // A missing daemon.json is Docker's default configuration.
        return Ok(String::new());
    }
    Err(classify_failure(distro, &output.stderr, &output.stdout))
}

fn validate_daemon_json(content: &str) -> Result<(), DockerError> {
    if content.trim().is_empty() {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            "daemon.json content is empty",
        ));
    }
    let value: Value = serde_json::from_str(content).map_err(|error| {
        DockerError::new(
            DockerErrorKind::InvalidArgument,
            format!("daemon.json is not valid JSON: {}", error),
        )
    })?;
    if !value.is_object() {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            "daemon.json must contain a JSON object",
        ));
    }
    Ok(())
}

fn engine_config_save(distro: &str, content: &str) -> Result<(), DockerError> {
    validate_distro(distro)?;
    if content.len() > 256 * 1024 {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            "daemon.json is too large",
        ));
    }
    validate_daemon_json(content)?;
    ensure_distro_running(distro)?;
    engine_config_write(distro, content)
}

/// The mode to give the replacement `daemon.json`: the one the file has now, or
/// `0600` when there is nothing to copy. Anything unexpected falls back to `0600`,
/// which also keeps the result safe to hand to `chmod` as a single argument.
fn normalize_file_mode(raw: &str) -> String {
    let trimmed = raw.trim();
    let octal = !trimmed.is_empty()
        && trimmed.len() <= 4
        && trimmed.chars().all(|digit| ('0'..='7').contains(&digit));
    if octal {
        format!("{trimmed:0>4}")
    } else {
        "0600".to_string()
    }
}

fn daemon_json_mode(distro: &str) -> String {
    let stat = wsl_executor().exec_program_with_stdin(
        distro,
        None,
        "stat",
        &["-c", "%a", "--", DAEMON_JSON],
        &[],
        true,
        30,
    );
    match stat {
        Ok(output) if output.success => normalize_file_mode(&output.stdout),
        _ => "0600".to_string(),
    }
}

fn engine_config_write(distro: &str, body: &str) -> Result<(), DockerError> {
    let tmp = daemon_json_temp_path()?;
    let mkdir = wsl_executor()
        .exec_program_with_stdin(distro, None, "mkdir", &["-p", "--", "/etc/docker"], &[], true, 30)
        .map_err(|error| map_wsl_error(distro, error))?;
    if !mkdir.success {
        return Err(classify_failure(distro, &mkdir.stderr, &mkdir.stdout));
    }
    // The replacement must never be more readable than the file it replaces. `tee`
    // would create the temp under root's umask (commonly 022, so 0644) and the `mv`
    // below would leave a `daemon.json` every user in the distribution can read —
    // that is where logging credentials and registry options live. So ask the current
    // file for its mode, create the temp, and set that mode *before* anything is
    // written into it.
    let mode = daemon_json_mode(distro);
    let touch = wsl_executor()
        .exec_program_with_stdin(distro, None, "touch", &["--", tmp.as_str()], &[], true, 30)
        .map_err(|error| map_wsl_error(distro, error))?;
    let chmod = wsl_executor()
        .exec_program_with_stdin(
            distro,
            None,
            "chmod",
            &[mode.as_str(), "--", tmp.as_str()],
            &[],
            true,
            30,
        )
        .map_err(|error| map_wsl_error(distro, error))?;
    if !touch.success || !chmod.success {
        // Nothing written yet, and the temp may carry the wrong mode: remove it
        // rather than leave it for a later `tee` to fill in.
        let _ = wsl_executor().exec_program_with_stdin(
            distro,
            None,
            "rm",
            &["-f", "--", tmp.as_str()],
            &[],
            true,
            30,
        );
        return Err(classify_failure(distro, &chmod.stderr, &chmod.stdout));
    }
    let mut lined = body.to_string();
    if !lined.ends_with('\n') {
        lined.push('\n');
    }
    let write = wsl_executor()
        .exec_program_with_stdin(
            distro,
            None,
            "tee",
            &["--", tmp.as_str()],
            lined.as_bytes(),
            true,
            30,
        )
        .map_err(|error| map_wsl_error(distro, error))?;
    if !write.success {
        let _ = wsl_executor().exec_program_with_stdin(
            distro,
            None,
            "rm",
            &["-f", "--", tmp.as_str()],
            &[],
            true,
            30,
        );
        return Err(classify_failure(distro, &write.stderr, &write.stdout));
    }
    let rename = wsl_executor()
        .exec_program_with_stdin(
            distro,
            None,
            "mv",
            &["-f", "--", tmp.as_str(), DAEMON_JSON],
            &[],
            true,
            30,
        )
        .map_err(|error| map_wsl_error(distro, error))?;
    if !rename.success {
        let _ = wsl_executor().exec_program_with_stdin(
            distro,
            None,
            "rm",
            &["-f", "--", tmp.as_str()],
            &[],
            true,
            30,
        );
        return Err(classify_failure(distro, &rename.stderr, &rename.stdout));
    }
    Ok(())
}

fn engine_restart(distro: &str) -> Result<String, DockerError> {
    validate_distro(distro)?;
    ensure_distro_running(distro)?;
    // Fixed script: systemd first, then the SysV service wrapper. Distributions
    // that start dockerd by hand have neither; the message says so.
    let output = wsl_executor()
        .exec_as_root(
            distro,
            None,
            "systemctl restart docker 2>&1 || service docker restart 2>&1",
        )
        .map_err(|error| map_wsl_error(distro, error))?;
    if !output.success {
        return Err(DockerError::new(
            DockerErrorKind::CommandFailed,
            format!(
                "could not restart the Docker service in '{}' (is dockerd managed by systemd or the service wrapper?): {}",
                distro,
                format!("{}{}", output.stderr, output.stdout).trim()
            ),
        ));
    }
    Ok(output.stdout.trim().to_string())
}

// ==================== Registry login ====================

fn validate_registry(value: &str) -> Result<(), DockerError> {
    let valid = !value.is_empty()
        && value.len() <= 255
        && !value.starts_with('-')
        && !value
            .chars()
            .any(|c| (c as u32) < 0x20 || (c as u32) == 0x7f)
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '/'));
    if !valid {
        return Err(invalid("registry", value));
    }
    Ok(())
}

fn registry_login(
    distro: &str,
    registry: &str,
    username: &str,
    password: &str,
) -> Result<String, DockerError> {
    validate_distro(distro)?;
    validate_registry(registry)?;
    validate_option_value(username, "username", 256)?;
    if password.is_empty() {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            "a password is required",
        ));
    }
    if password.len() > 8 * 1024 {
        return Err(DockerError::new(
            DockerErrorKind::InvalidArgument,
            "the password is too long",
        ));
    }
    ensure_distro_running(distro)?;
    let mut stdin = Vec::with_capacity(password.len() + 1);
    stdin.extend_from_slice(password.as_bytes());
    stdin.push(b'\n');
    let args = ["login", "--username", username, "--password-stdin", registry];
    let output = wsl_executor()
        .exec_program_with_stdin(distro, None, "docker", &args, &stdin, false, 60)
        .map_err(|error| map_wsl_error(distro, error))?;
    if !output.success {
        let error = classify_failure(distro, &output.stderr, &output.stdout);
        // The credential never goes onto argv, and it must not come back in an
        // error message either.
        let message = error.message.replace(password, "***");
        return Err(DockerError::new(error.kind, message));
    }
    Ok(output.stdout.trim().to_string())
}

// ==================== Compose / engine commands ====================

#[tauri::command]
pub async fn docker_engine_config_get(distro: String) -> Result<String, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || engine_config_get(&distro))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_engine_config_save(distro: String, content: String) -> Result<(), DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || engine_config_save(&distro, &content))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_engine_restart(distro: String) -> Result<String, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || engine_restart(&distro))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

#[tauri::command]
pub async fn docker_registry_login(
    distro: String,
    registry: String,
    username: String,
    password: String,
) -> Result<String, DockerError> {
    validate_distro(&distro)?;
    tokio::task::spawn_blocking(move || registry_login(&distro, &registry, &username, &password))
        .await
        .map_err(|e| DockerError::new(DockerErrorKind::CommandFailed, e.to_string()))?
}

// ==================== Tests ====================

#[cfg(test)]
mod tests {
    #[test]
    fn replacement_config_keeps_the_existing_mode() {
        // `stat -c %a` answers with the digits and a newline; anything else must not
        // reach chmod as a free-form argument.
        assert_eq!(normalize_file_mode("600\n"), "0600");
        assert_eq!(normalize_file_mode(" 644 "), "0644");
        assert_eq!(normalize_file_mode("1777"), "1777");
        for unexpected in ["", "\n", "-644", "0o644", "644555", "rw-r--r--", "6 4 4"] {
            assert_eq!(normalize_file_mode(unexpected), "0600", "{unexpected:?}");
        }
    }

    use super::*;

    #[test]
    fn validate_ref_rejects_option_like_and_whitespace_values() {
        assert!(validate_ref("--rm", "container").is_err());
        assert!(validate_ref("abc def", "container").is_err());
        assert!(validate_ref("", "container").is_err());
        assert!(validate_ref(&"a".repeat(257), "container").is_err());
        assert!(validate_ref("f3a2b1c0d9e8", "container").is_ok());
        assert!(validate_ref("my_volume-1.data", "volume").is_ok());
    }

    #[test]
    fn classify_failure_maps_common_failures() {
        let not_installed = classify_failure("Ubuntu", "docker: No such file or directory", "");
        assert_eq!(not_installed.kind, DockerErrorKind::NotInstalled);

        let daemon = classify_failure(
            "Ubuntu",
            "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
            "",
        );
        assert_eq!(daemon.kind, DockerErrorKind::DaemonUnavailable);

        let permission = classify_failure(
            "Ubuntu",
            "permission denied while trying to connect to the Docker daemon socket",
            "",
        );
        assert_eq!(permission.kind, DockerErrorKind::PermissionDenied);

        let generic = classify_failure("Ubuntu", "some other failure", "");
        assert_eq!(generic.kind, DockerErrorKind::CommandFailed);
        assert_eq!(generic.message, "some other failure");
    }

    #[test]
    fn parses_container_inspect_with_ports_and_compose_labels() {
        let inspect = r#"[
            {
                "Id": "abc123",
                "Name": "/web",
                "Image": "sha256:img",
                "Config": {
                    "Image": "nginx:latest",
                    "Cmd": ["nginx", "-g", "daemon off;"],
                    "Labels": {
                        "com.docker.compose.project": "site",
                        "com.docker.compose.service": "web"
                    }
                },
                "Created": "2026-01-01T00:00:00Z",
                "Mounts": [
                    {"Type": "volume", "Name": "site_data", "Source": "/var/lib/docker/volumes/site_data/_data", "Destination": "/data", "RW": true},
                    {"Type": "bind", "Source": "/tmp", "Destination": "/tmp", "RW": false}
                ],
                "State": {"Status": "running", "Running": true, "StartedAt": "2026-01-01T00:00:01Z", "FinishedAt": "0001-01-01T00:00:00Z"},
                "HostConfig": {"RestartPolicy": {"Name": "unless-stopped"}},
                "NetworkSettings": {"Ports": {"80/tcp": [{"HostIp": "0.0.0.0", "HostPort": "8080"}], "443/tcp": null}}
            }
        ]"#;
        let values = parse_inspect_array(inspect, "container").unwrap();
        assert_eq!(values.len(), 1);
        let container = parse_container(values[0].clone());

        assert_eq!(container.id, "abc123");
        assert_eq!(container.name, "web");
        assert_eq!(container.image, "nginx:latest");
        assert_eq!(container.image_id, "sha256:img");
        assert_eq!(container.volume_names, vec!["site_data"]);
        assert!(container.running);
        assert_eq!(container.health, None);
        assert_eq!(container.compose_project.as_deref(), Some("site"));
        assert_eq!(container.compose_service.as_deref(), Some("web"));
        assert_eq!(container.ports.len(), 2);
        let published = container
            .ports
            .iter()
            .find(|p| p.container_port == "80/tcp")
            .unwrap();
        assert_eq!(published.host_port.as_deref(), Some("8080"));
        let exposed = container
            .ports
            .iter()
            .find(|p| p.container_port == "443/tcp")
            .unwrap();
        assert_eq!(exposed.host_port, None);
    }

    #[test]
    fn parses_network_inspect_with_attached_containers() {
        let inspect = r#"[
            {
                "Id": "net1",
                "Name": "bridge",
                "Driver": "bridge",
                "Scope": "local",
                "IPAM": {"Config": [{"Subnet": "172.17.0.0/16"}]},
                "Internal": false,
                "Containers": {
                    "abc123": {"Name": "web", "IPv4Address": "172.17.0.2/16", "IPv6Address": ""}
                }
            }
        ]"#;
        let values = parse_inspect_array(inspect, "network").unwrap();
        let network = parse_network(values[0].clone());
        assert_eq!(network.name, "bridge");
        assert_eq!(network.containers.len(), 1);
        assert_eq!(network.containers[0].id, "abc123");
        assert_eq!(network.containers[0].ipv4, "172.17.0.2/16");
        assert_eq!(network.subnet, "172.17.0.0/16");
    }

    #[test]
    fn parses_container_details_environment_networks_mounts_and_processes() {
        let inspect = r#"[{
            "Id": "abc123",
            "Name": "/web",
            "Image": "sha256:img",
            "Created": "2026-01-01T00:00:00Z",
            "Config": {
                "Image": "nginx:latest",
                "Entrypoint": ["/docker-entrypoint.sh"],
                "Cmd": ["nginx", "-g", "daemon off;"],
                "Env": ["PATH=/usr/bin", "EMPTY=", "PLAIN"]
            },
            "State": {"Status": "running", "Running": true, "Health": {"Status": "healthy"}},
            "HostConfig": {"RestartPolicy": {"Name": "on-failure", "MaximumRetryCount": 3}},
            "Mounts": [{"Type": "volume", "Name": "site_data", "Source": "/s", "Destination": "/data", "RW": false}],
            "NetworkSettings": {
                "Ports": {"80/tcp": [{"HostIp": "127.0.0.1", "HostPort": "8080"}]},
                "Networks": {
                    "frontend": {"IPAddress": "172.18.0.2", "GlobalIPv6Address": "", "Gateway": "172.18.0.1", "MacAddress": "02:42:ac:12:00:02", "Aliases": ["web", "site-web-1"]}
                }
            }
        }]"#;
        let values = parse_inspect_array(inspect, "container").unwrap();
        let processes = parse_container_processes(
            "PID USER %CPU %MEM ELAPSED COMMAND\n1 root 0.5 1.2 2-03:04:05 nginx -g daemon off;\n",
        );
        assert_eq!(processes.len(), 1);
        assert_eq!(processes[0].pid, 1);
        assert_eq!(processes[0].command, "nginx -g daemon off;");

        let detail = parse_container_detail(&values[0], processes);
        assert_eq!(detail.id, "abc123");
        assert_eq!(detail.name, "web");
        assert_eq!(detail.image, "nginx:latest");
        assert_eq!(detail.image_id, "sha256:img");
        assert_eq!(detail.command, "/docker-entrypoint.sh nginx -g 'daemon off;'");
        assert_eq!(detail.restart_policy, "on-failure:3");
        assert_eq!(detail.health.as_deref(), Some("healthy"));
        assert_eq!(detail.ports[0].host_port.as_deref(), Some("8080"));
        assert_eq!(detail.mounts.len(), 1);
        assert!(detail.mounts[0].read_only);
        assert_eq!(detail.mounts[0].name, "site_data");
        assert_eq!(detail.networks[0].name, "frontend");
        assert_eq!(detail.networks[0].ipv4_address, "172.18.0.2");
        assert_eq!(detail.networks[0].aliases, vec!["web", "site-web-1"]);
        assert_eq!(
            detail.environment,
            vec![
                DockerEnvironmentVariable { key: "PATH".into(), value: "/usr/bin".into() },
                DockerEnvironmentVariable { key: "EMPTY".into(), value: "".into() },
                DockerEnvironmentVariable { key: "PLAIN".into(), value: "".into() },
            ]
        );
        assert_eq!(detail.processes.len(), 1);
    }

    #[test]
    fn rejects_non_array_inspect_output() {
        let error = parse_inspect_array("{}", "container").unwrap_err();
        assert_eq!(error.kind, DockerErrorKind::Parse);
    }

    #[test]
    fn container_action_parses_known_actions() {
        assert_eq!(
            ContainerAction::parse("start"),
            Some(ContainerAction::Start)
        );
        assert_eq!(
            ContainerAction::parse("remove"),
            Some(ContainerAction::Remove)
        );
        assert_eq!(
            ContainerAction::parse("unpause"),
            Some(ContainerAction::Unpause)
        );
        assert_eq!(
            ContainerAction::parse("pause"),
            Some(ContainerAction::Pause)
        );
        assert_eq!(ContainerAction::parse("boom"), None);
    }

    #[test]
    fn image_ref_accepts_ids_tags_and_registry_paths() {
        assert!(validate_image_ref("sha256:6f3a1c2b9d8e").is_ok());
        assert!(validate_image_ref("nginx:latest").is_ok());
        assert!(validate_image_ref("ghcr.io/org/app:1.0").is_ok());
        assert!(validate_image_ref("repo@sha256:0123456789abcdef").is_ok());
        assert!(validate_image_ref("--force").is_err());
        assert!(validate_image_ref("image name").is_err());
        assert!(validate_image_ref("").is_err());
        assert!(validate_image_ref("nginx;reboot").is_err());
        assert!(validate_image_ref("$(id)").is_err());
        assert!(validate_image_ref("nginx`id`").is_err());
    }

    #[test]
    fn truncate_stream_caps_output_on_a_char_boundary() {
        let short = String::from("ok");
        assert_eq!(truncate_stream(short), "ok");

        let mut long = String::from("OLDEST\n");
        long.push_str(&"a".repeat(MAX_LOG_BYTES));
        long.push_str("\nNEWEST");
        let truncated = truncate_stream(long);
        assert!(truncated.starts_with("… (earlier output truncated) …\n"));
        assert!(truncated.ends_with("\nNEWEST"));
        assert!(truncated.len() <= MAX_LOG_BYTES + 64);
    }

    #[test]
    fn docker_missing_signal_is_not_confused_with_lookup_failures() {
        let missing = classify_failure("Ubuntu", "docker: No such file or directory", "");
        assert_eq!(missing.kind, DockerErrorKind::NotInstalled);

        let lookup = classify_failure(
            "Ubuntu",
            "Error response from daemon: network foo not found",
            "",
        );
        assert_eq!(lookup.kind, DockerErrorKind::CommandFailed);

        let socket = classify_failure(
            "Ubuntu",
            "dial unix /var/run/docker.sock: connect: no such file or directory",
            "",
        );
        assert_eq!(socket.kind, DockerErrorKind::DaemonUnavailable);

        let socket_denied = classify_failure(
            "Ubuntu",
            "dial unix /var/run/docker.sock: connect: permission denied",
            "",
        );
        assert_eq!(socket_denied.kind, DockerErrorKind::PermissionDenied);
    }

    #[test]
    fn parses_docker_stats_line() {
        let line = r#"{"BlockIO":"110MB / 471kB","CPUPerc":"0.45%","Container":"abc123","ID":"abc123","MemPerc":"0.61%","MemUsage":"47.68MiB / 7.654GiB","Name":"web","NetIO":"84.7kB / 57.4kB","PIDs":"9"}"#;
        let stats = parse_stats_line(line).unwrap();
        assert_eq!(stats.id, "abc123");
        assert_eq!(stats.name, "web");
        assert!((stats.cpu_percent - 0.45).abs() < 1e-9);
        assert!((stats.memory_percent - 0.61).abs() < 1e-9);
        assert_eq!(
            stats.memory_used,
            (47.68_f64 * 1024.0 * 1024.0).round() as u64
        );
        assert_eq!(
            stats.memory_limit,
            (7.654_f64 * 1024.0 * 1024.0 * 1024.0).round() as u64
        );
        assert_eq!(stats.network_rx, 84_700);
        assert_eq!(stats.network_tx, 57_400);
        assert_eq!(stats.block_read, 110_000_000);
        assert_eq!(stats.block_write, 471_000);
        assert_eq!(stats.pids, 9);
    }

    #[test]
    fn parses_docker_sizes_in_binary_and_decimal_units() {
        assert_eq!(parse_docker_size("0B"), 0);
        assert_eq!(parse_docker_size("471kB"), 471_000);
        assert_eq!(
            parse_docker_size("47.68MiB"),
            (47.68_f64 * 1024.0 * 1024.0).round() as u64
        );
        assert_eq!(parse_docker_size("1GiB"), 1024 * 1024 * 1024);
    }

    #[test]
    fn memory_usage_splits_used_and_limit() {
        let (used, limit) = parse_memory_usage("224.4MiB / 7.654GiB");
        assert_eq!(used, (224.4_f64 * 1024.0 * 1024.0).round() as u64);
        assert_eq!(limit, (7.654_f64 * 1024.0 * 1024.0 * 1024.0).round() as u64);
    }

    #[test]
    fn stats_parser_ignores_terminal_control_sequences() {
        let line = concat!(
            "\u{1b}[J\u{1b}[H{\"ID\":\"abc123\",\"Name\":\"web\",\"CPUPerc\":\"1.50%\",",
            "\"MemUsage\":\"10MiB / 1GiB\",\"MemPerc\":\"0.98%\"}"
        );

        let stats = parse_stats_line(line).expect("stats line should parse");

        assert_eq!(stats.id, "abc123");
        assert_eq!(stats.name, "web");
        assert!((stats.cpu_percent - 1.5).abs() < f64::EPSILON);
        assert_eq!(stats.memory_used, 10 * 1024 * 1024);
        assert_eq!(stats.memory_limit, 1024 * 1024 * 1024);
    }

    #[test]
    fn parses_snapshot_sections_into_engine_and_lists() {
        let stdout = concat!(
            "@@ENGINE:ok\n{\"ServerVersion\":\"29.10.2\"}\n",
            "@@CONTAINERS:ok\n[{\"Id\":\"abc123\",\"Name\":\"/web\",\"Image\":\"sha256:img\",",
            "\"Config\":{\"Image\":\"nginx:latest\",\"Cmd\":[\"nginx\"]},",
            "\"Created\":\"2026-01-01T00:00:00Z\",",
            "\"State\":{\"Status\":\"running\",\"Running\":true},",
            "\"HostConfig\":{\"RestartPolicy\":{\"Name\":\"no\"}}}]\n",
            "@@IMAGES:ok\n[{\"Id\":\"sha256:img\",\"RepoTags\":[\"nginx:latest\"],",
            "\"RepoDigests\":[],\"Created\":\"2026-01-01T00:00:00Z\",\"Size\":123,",
            "\"Architecture\":\"amd64\",\"Os\":\"linux\"}]\n",
            "@@VOLUMES:ok\n[{\"Name\":\"data\",\"Driver\":\"local\",",
            "\"Mountpoint\":\"/var/lib/docker/volumes/data\",\"Scope\":\"local\"}]\n",
            "@@NETWORKS:ok\n[{\"Id\":\"n1\",\"Name\":\"bridge\",\"Driver\":\"bridge\",",
            "\"Scope\":\"local\",\"Internal\":false,\"Containers\":{}}]\n",
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("snapshot should parse");

        assert!(snapshot.engine.available);
        assert_eq!(snapshot.engine.server_version.as_deref(), Some("29.10.2"));
        assert_eq!(snapshot.containers.len(), 1);
        assert_eq!(snapshot.containers[0].name, "web");
        assert_eq!(snapshot.images.len(), 1);
        assert_eq!(snapshot.volumes.len(), 1);
        assert_eq!(snapshot.volumes[0].name, "data");
        assert_eq!(snapshot.networks.len(), 1);
    }

    #[test]
    fn snapshot_engine_failure_reports_unavailable_without_resources() {
        let stdout = concat!(
            "@@ENGINE:err\n",
            "Cannot connect to the Docker daemon at unix:///var/run/docker.sock\n",
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("engine failure is a snapshot");

        assert!(!snapshot.engine.available);
        assert_eq!(
            snapshot.engine.error.as_ref().map(|error| error.kind),
            Some(DockerErrorKind::DaemonUnavailable)
        );
        assert!(snapshot.containers.is_empty());
        assert!(snapshot.images.is_empty());
        assert!(snapshot.volumes.is_empty());
        assert!(snapshot.networks.is_empty());
    }

    #[test]
    fn snapshot_reports_failed_resource_sections_instead_of_empty_lists() {
        let stdout = concat!(
            "@@ENGINE:ok\n{\"ServerVersion\":\"29.10.2\"}\n",
            "@@CONTAINERS:err\n",
            "Cannot connect to the Docker daemon at unix:///var/run/docker.sock\n",
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("section failure is still a snapshot");

        assert!(snapshot.engine.available);
        // The failed list is reported, not shown as an empty (truthful-looking)
        // list, and the lists the script never reached are reported too.
        assert!(snapshot.containers.is_empty());
        assert_eq!(snapshot.errors.len(), 4);
        assert_eq!(snapshot.errors[0].kind, DockerErrorKind::DaemonUnavailable);
        assert!(snapshot.errors[0].message.contains("containers"));
    }

    #[test]
    fn one_failing_list_does_not_discard_the_other_three() {
        let stdout = concat!(
            "@@ENGINE:ok\n{\"ServerVersion\":\"29.10.2\"}\n",
            "@@CONTAINERS:ok\n[{\"Id\":\"c1\",\"Name\":\"/web\",\"State\":\"running\"}]\n",
            "@@IMAGES:err\nError response from daemon: plugin volume-path failed\n",
            "@@VOLUMES:ok\n[]\n",
            "@@NETWORKS:ok\n[]\n",
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("snapshot should stay usable");

        assert_eq!(snapshot.containers.len(), 1);
        assert_eq!(snapshot.containers[0].name, "web");
        assert!(snapshot.images.is_empty());
        assert_eq!(snapshot.errors.len(), 1);
        assert!(snapshot.errors[0].message.contains("images"));
    }

    #[test]
    fn snapshot_rejects_malformed_inspect_output() {
        let stdout = concat!(
            "@@ENGINE:ok\n{\"ServerVersion\":\"29.10.2\"}\n",
            "@@CONTAINERS:ok\nnot json\n",
            "@@IMAGES:ok\n[]\n",
            "@@VOLUMES:ok\n[]\n",
            "@@NETWORKS:ok\n[]\n",
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("bad JSON must not read as empty");

        assert_eq!(snapshot.errors.len(), 1);
        assert_eq!(snapshot.errors[0].kind, DockerErrorKind::Parse);
    }

    #[test]
    fn snapshot_dedupes_repeated_ids_from_multi_tag_images() {
        let image = concat!(
            "[{\"Id\":\"sha256:img\",\"RepoTags\":[\"nginx:latest\",\"nginx:1\"],",
            "\"RepoDigests\":[],\"Created\":\"2026-01-01T00:00:00Z\",\"Size\":123,",
            "\"Architecture\":\"amd64\",\"Os\":\"linux\"},",
            "{\"Id\":\"sha256:img\",\"RepoTags\":[\"nginx:latest\",\"nginx:1\"],",
            "\"RepoDigests\":[],\"Created\":\"2026-01-01T00:00:00Z\",\"Size\":123,",
            "\"Architecture\":\"amd64\",\"Os\":\"linux\"}]"
        );
        let stdout = format!(
            "@@ENGINE:ok\n{{\"ServerVersion\":\"29.10.2\"}}\n\
             @@CONTAINERS:ok\n[]\n\
             @@IMAGES:ok\n{}\n\
             @@VOLUMES:ok\n[]\n\
             @@NETWORKS:ok\n[]\n",
            image
        );

        let snapshot = parse_snapshot("Ubuntu", &stdout).expect("snapshot should parse");

        assert_eq!(snapshot.images.len(), 1);
        assert_eq!(snapshot.images[0].repo_tags.len(), 2);
    }

    #[test]
    fn stats_parser_handles_osc_sequences_terminated_by_st() {
        let line = concat!(
            "\u{1b}]0;title\u{1b}\\{\"ID\":\"abc123\",\"Name\":\"web\",\"CPUPerc\":\"2.00%\",",
            "\"MemUsage\":\"10MiB / 1GiB\",\"MemPerc\":\"0.98%\"}"
        );

        let stats = parse_stats_line(line).expect("stats line should parse");

        assert_eq!(stats.id, "abc123");
        assert!((stats.cpu_percent - 2.0).abs() < f64::EPSILON);
    }

    #[test]
    fn snapshot_reports_malformed_engine_info_as_unavailable() {
        let stdout = concat!(
            "@@ENGINE:ok\n",
            "WARNING: something leaked into stdout\n",
            "{\"ServerVersion\":\"29.10.2\"}\n",
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("engine failure is a snapshot");

        assert!(!snapshot.engine.available);
        assert_eq!(
            snapshot.engine.error.as_ref().map(|error| error.kind),
            Some(DockerErrorKind::Parse)
        );
    }

    #[test]
    fn snapshot_reports_missing_resource_sections() {
        let stdout = concat!(
            "@@ENGINE:ok\n{\"ServerVersion\":\"29.10.2\"}\n",
            "@@CONTAINERS:ok\n[]\n",
            // A truncated snapshot has no IMAGES/VOLUMES/NETWORKS sections.
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("truncated snapshot still reports engine");

        // Truncation degrades each missing list on its own; the containers
        // section that did arrive is still shown.
        assert_eq!(snapshot.containers.len(), 0);
        assert_eq!(snapshot.errors.len(), 3);
        assert_eq!(snapshot.errors[0].kind, DockerErrorKind::CommandFailed);
        assert!(snapshot.errors[0].message.contains("images section"));
    }

    #[test]
    fn epoch_converts_to_rfc3339() {
        assert_eq!(epoch_to_iso(0), "1970-01-01T00:00:00Z");
        assert_eq!(epoch_to_iso(1_700_000_000), "2023-11-14T22:13:20Z");
        // Leap day.
        assert_eq!(epoch_to_iso(1_709_164_800), "2024-02-29T00:00:00Z");
    }

    #[test]
    fn parses_http_container_list_items() {
        let item: Value = serde_json::from_str(
            r#"{
                "Id": "abc123",
                "Names": ["/web"],
                "Image": "nginx:latest",
                "State": "running",
                "Status": "Up 3 hours (healthy)",
                "Labels": {
                    "com.docker.compose.project": "site",
                    "com.docker.compose.service": "web"
                },
                "Ports": [
                    {"IP": "0.0.0.0", "PrivatePort": 80, "PublicPort": 8080, "Type": "tcp"},
                    {"PrivatePort": 443, "Type": "tcp"}
                ]
            }"#,
        )
        .unwrap();

        let container = parse_container_http(&item);

        assert_eq!(container.id, "abc123");
        assert_eq!(container.name, "web");
        assert_eq!(container.image, "nginx:latest");
        assert_eq!(container.state, "running");
        assert!(container.running);
        assert_eq!(container.health.as_deref(), Some("healthy"));
        assert_eq!(container.compose_project.as_deref(), Some("site"));
        assert_eq!(container.compose_service.as_deref(), Some("web"));
        let published = container
            .ports
            .iter()
            .find(|p| p.container_port == "80/tcp")
            .unwrap();
        assert_eq!(published.host_ip.as_deref(), Some("0.0.0.0"));
        assert_eq!(published.host_port.as_deref(), Some("8080"));
        let exposed = container
            .ports
            .iter()
            .find(|p| p.container_port == "443/tcp")
            .unwrap();
        assert_eq!(exposed.host_port, None);
    }

    #[test]
    fn health_from_status_matches_docker_wording() {
        assert_eq!(
            health_from_status("Up 3 hours (healthy)").as_deref(),
            Some("healthy")
        );
        assert_eq!(
            health_from_status("Up 1 minute (unhealthy)").as_deref(),
            Some("unhealthy")
        );
        assert_eq!(
            health_from_status("Up 5 seconds (health: starting)").as_deref(),
            Some("starting")
        );
        assert_eq!(health_from_status("Up 3 hours"), None);
        assert_eq!(health_from_status("Exited (0) 2 minutes ago"), None);
    }

    #[test]
    fn parses_http_image_list_items() {
        let item: Value = serde_json::from_str(
            r#"{
                "Id": "sha256:img",
                "RepoTags": ["nginx:latest", "nginx:1"],
                "RepoDigests": ["nginx@sha256:abc"],
                "Created": 1700000000,
                "Size": 142000000
            }"#,
        )
        .unwrap();
        let image = parse_image_http(&item);
        assert_eq!(image.id, "sha256:img");
        assert_eq!(image.repo_tags.len(), 2);
        assert_eq!(image.created, "2023-11-14T22:13:20Z");
        assert_eq!(image.size, 142_000_000);

        let dangling: Value = serde_json::from_str(
            r#"{"Id":"sha256:d","RepoTags":null,"RepoDigests":[],"Created":0,"Size":1}"#,
        )
        .unwrap();
        assert!(parse_image_http(&dangling).repo_tags.is_empty());
    }

    #[test]
    fn parses_http_format_snapshot_sections() {
        let stdout = concat!(
            "@@FORMAT:http\n",
            "@@ENGINE:ok\n{\"ServerVersion\":\"29.10.2\"}\n",
            "@@CONTAINERS:ok\n[{\"Id\":\"abc123\",\"Names\":[\"/web\"],\"Image\":\"nginx\",",
            "\"State\":\"running\",\"Status\":\"Up 1 hour (healthy)\",\"Labels\":{},\"Ports\":[]}]\n",
            "@@IMAGES:ok\n[{\"Id\":\"sha256:img\",\"RepoTags\":[\"nginx:latest\"],",
            "\"RepoDigests\":[],\"Created\":1700000000,\"Size\":123}]\n",
            "@@VOLUMES:ok\n{\"Volumes\":null,\"Warnings\":null}\n",
            "@@NETWORKS:ok\n[{\"Id\":\"n1\",\"Name\":\"bridge\",\"Driver\":\"bridge\",",
            "\"Scope\":\"local\",\"Internal\":false,\"Containers\":{}}]\n",
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("http snapshot should parse");

        assert!(snapshot.engine.available);
        assert!(snapshot.errors.is_empty());
        assert_eq!(snapshot.containers.len(), 1);
        assert_eq!(snapshot.containers[0].name, "web");
        assert_eq!(snapshot.containers[0].health.as_deref(), Some("healthy"));
        assert_eq!(snapshot.images.len(), 1);
        assert_eq!(snapshot.images[0].created, "2023-11-14T22:13:20Z");
        assert!(snapshot.volumes.is_empty());
        assert_eq!(snapshot.networks.len(), 1);
    }

    #[test]
    fn http_snapshot_rejects_malformed_volume_response() {
        let stdout = concat!(
            "@@FORMAT:http\n",
            "@@ENGINE:ok\n{\"ServerVersion\":\"29.10.2\"}\n",
            "@@CONTAINERS:ok\n[]\n",
            "@@IMAGES:ok\n[]\n",
            "@@VOLUMES:ok\n{\"Warnings\":null}\n",
            "@@NETWORKS:ok\n[]\n",
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("malformed Volumes must not read as empty");

        assert_eq!(snapshot.errors.len(), 1);
        assert_eq!(snapshot.errors[0].kind, DockerErrorKind::Parse);
        assert!(snapshot.errors[0].message.contains("volumes"));
        // The lists that answered normally are untouched.
        assert_eq!(snapshot.networks.len(), 0);
    }

    #[test]
    fn http_snapshot_derives_network_attachments_from_containers() {
        let stdout = concat!(
            "@@FORMAT:http\n",
            "@@ENGINE:ok\n{\"ServerVersion\":\"29.10.2\"}\n",
            "@@CONTAINERS:ok\n[{\"Id\":\"abc123\",\"Names\":[\"/web\"],\"Image\":\"nginx\",",
            "\"State\":\"running\",\"Status\":\"Up 1 hour\",\"Labels\":{},\"Ports\":[],",
            "\"NetworkSettings\":{\"Networks\":{\"bridge\":{\"NetworkID\":\"n1\",",
            "\"IPAddress\":\"172.17.0.2\",\"GlobalIPv6Address\":\"\"}}}},",
            "{\"Id\":\"gone456\",\"Names\":[\"/old\"],\"Image\":\"nginx\",",
            "\"State\":\"exited\",\"Status\":\"Exited (0) 2 hours ago\",\"Labels\":{},\"Ports\":[],",
            "\"NetworkSettings\":{\"Networks\":{\"bridge\":{\"NetworkID\":\"n1\",",
            "\"IPAddress\":\"\",\"GlobalIPv6Address\":\"\"}}}}]\n",
            "@@IMAGES:ok\n[]\n",
            "@@VOLUMES:ok\n{\"Volumes\":[]}\n",
            "@@NETWORKS:ok\n[{\"Id\":\"n1\",\"Name\":\"bridge\",\"Driver\":\"bridge\",",
            "\"Scope\":\"local\",\"Internal\":false,\"Containers\":{}}]\n",
        );

        let snapshot = parse_snapshot("Ubuntu", stdout).expect("http snapshot should parse");

        let network = &snapshot.networks[0];
        // Only the running container counts; the exited one no longer holds
        // an endpoint (matching `docker network inspect`).
        assert_eq!(network.containers.len(), 1);
        assert_eq!(network.containers[0].name, "web");
        assert_eq!(network.containers[0].ipv4, "172.17.0.2");
    }

    #[test]
    fn paused_containers_report_running_on_both_paths() {
        let inspect: Value = serde_json::from_str(
            r#"{"Id":"p1","Name":"/frozen","Config":{"Image":"nginx"},
               "State":{"Status":"paused","Running":false,"Paused":true},
               "NetworkSettings":{"Ports":{}}}"#,
        )
        .unwrap();
        let list: Value = serde_json::from_str(
            r#"{"Id":"p1","Names":["/frozen"],"Image":"nginx","State":"paused",
               "Status":"Up (Paused)","Labels":{},"Ports":[]}"#,
        )
        .unwrap();

        let cli = parse_container(inspect);
        let http = parse_container_http(&list);

        // The two snapshot paths must agree; the raw inspect `Running` flag is
        // intentionally ignored in favour of the status string.
        assert_eq!(cli.state, "paused");
        assert_eq!(http.state, "paused");
        assert_eq!(cli.running, http.running);
        assert!(cli.running);
    }

    #[test]
    fn cancelled_session_never_outlives_its_start() {
        let distro = "guard-lifecycle-distro";
        let key = stream_key("stats", distro);
        // A stop for a session that is neither the live stream nor a pending
        // start records nothing, so a reused id cannot be permanently
        // suppressed by a stale cancellation.
        stop_stream(&key, 12345);
        assert!(lock_hub()
            .cancelled
            .get(&key)
            .map_or(true, |s| s.is_empty()));

        // A stop that races a pending start records the cancellation, and the
        // unregistered start's guard then clears it on drop.
        let guard = StartGuard::begin(key.clone(), 60, false).expect("generate stream token");
        assert!(lock_hub()
            .pending
            .get(&key)
            .is_some_and(|s| s.contains(&60)));
        stop_stream(&key, 60);
        assert!(lock_hub()
            .cancelled
            .get(&key)
            .is_some_and(|s| s.contains(&60)));
        drop(guard);
        let hub = lock_hub();
        assert!(hub
            .pending
            .get(&key)
            .map_or(true, |s| s.is_empty()));
        assert!(hub
            .cancelled
            .get(&key)
            .map_or(true, |s| s.is_empty()));
    }

    #[test]
    fn stream_pid_paths_and_daemon_temp_names_are_unpredictable_per_request() {
        let key = stream_key("stats", "token-test-distro");
        let first_guard = StartGuard::begin(key.clone(), 101, false).expect("stream token");
        let second_guard = StartGuard::begin(key.clone(), 102, true).expect("stream token");
        assert_ne!(first_guard.pid_file, second_guard.pid_file);
        assert!(first_guard.pid_file.starts_with("/tmp/wsl-ui-docker-"));
        assert!(first_guard.pid_file.ends_with("/pid"));
        // The private directory is what stops another user pre-creating the PID file;
        // the stop script verifies ownership/identity before either signal.
        assert!(STREAM_WRAPPER.contains("mkdir -m 700"));
        assert!(STREAM_STOP_SCRIPT.contains("stat -c %u"));
        assert!(STREAM_STOP_SCRIPT.contains("wsl-ui-stream"));
        drop(first_guard);
        drop(second_guard);

        let first_temp = daemon_json_temp_path().expect("daemon temp token");
        let second_temp = daemon_json_temp_path().expect("daemon temp token");
        assert_ne!(first_temp, second_temp);
        assert!(first_temp.starts_with("/etc/docker/daemon.json.wsl-ui-tmp-"));
        assert!(second_temp.starts_with("/etc/docker/daemon.json.wsl-ui-tmp-"));
    }

    #[test]
    fn stats_events_serialize_with_type_and_data() {
        let sample = StatsEvent::Stats(DockerContainerStats {
            id: "abc".to_string(),
            name: "web".to_string(),
            cpu_percent: 1.5,
            memory_used: 2,
            memory_limit: 3,
            memory_percent: 4.5,
            network_rx: 5,
            network_tx: 6,
            block_read: 7,
            block_write: 8,
            pids: 9,
        });
        let value = serde_json::to_value(&sample).unwrap();
        assert_eq!(value["type"], "stats");
        assert_eq!(value["data"]["cpuPercent"], 1.5);
        assert_eq!(value["data"]["networkRx"], 5);
        assert_eq!(value["data"]["blockWrite"], 8);
        assert_eq!(value["data"]["pids"], 9);

        let failure = StatsEvent::Error(DockerError::new(
            DockerErrorKind::DaemonUnavailable,
            "daemon gone",
        ));
        let value = serde_json::to_value(&failure).unwrap();
        assert_eq!(value["type"], "error");
        assert_eq!(value["data"]["kind"], "daemonUnavailable");
        assert_eq!(value["data"]["message"], "daemon gone");
    }

    fn test_spec() -> ContainerCreateSpec {
        ContainerCreateSpec {
            image: "nginx:1.27".to_string(),
            name: "web".to_string(),
            restart: None,
            ports: Vec::new(),
            mounts: Vec::new(),
            env: Vec::new(),
            labels: Vec::new(),
            networks: Vec::new(),
            network_aliases: Vec::new(),
            command: Vec::new(),
            entrypoint: None,
            working_dir: None,
            user: None,
            hostname: None,
            memory: None,
            memory_reservation: None,
            cpus: None,
            cpuset: None,
            privileged: false,
            publish_all: false,
            pull_always: false,
        }
    }

    fn bind(source: &str, target: &str, kind: MountKind) -> MountSpec {
        MountSpec {
            source: Some(source.to_string()),
            target: target.to_string(),
            read_only: false,
            kind,
        }
    }

    fn port(container: u16, host: Option<u16>, ip: Option<&str>, proto: Option<&str>) -> PortSpec {
        PortSpec {
            container_port: container,
            host_port: host,
            host_ip: ip.map(str::to_string),
            protocol: proto.map(str::to_string),
        }
    }

    #[test]
    fn build_create_args_lays_out_the_documented_argv() {
        let mut spec = test_spec();
        spec.restart = Some("unless-stopped".to_string());
        spec.pull_always = true;
        spec.working_dir = Some("/srv/app".to_string());
        spec.user = Some("1000:1000".to_string());
        spec.hostname = Some("web01".to_string());
        spec.entrypoint = Some("/docker-entrypoint.sh".to_string());
        spec.memory = Some("512m".to_string());
        spec.memory_reservation = Some("128m".to_string());
        spec.cpus = Some("1.5".to_string());
        spec.cpuset = Some("0-3".to_string());
        spec.ports = vec![
            port(80, Some(8080), Some("127.0.0.1"), None),
            port(53, Some(5353), None, Some("udp")),
        ];
        spec.mounts = vec![
            MountSpec {
                source: Some("/data/html".to_string()),
                target: "/usr/share/nginx/html".to_string(),
                read_only: true,
                kind: MountKind::Bind,
            },
            bind("db_data", "/var/lib/mysql", MountKind::Volume),
            MountSpec {
                source: None,
                target: "/dev/shm".to_string(),
                read_only: false,
                kind: MountKind::Tmpfs,
            },
        ];
        spec.env = vec![EnvSpec {
            key: "MODE".to_string(),
            value: "production".to_string(),
        }];
        spec.labels = vec![EnvSpec {
            key: "app.tier".to_string(),
            value: "web".to_string(),
        }];
        spec.networks = vec!["backend".to_string()];
        spec.network_aliases = vec!["api".to_string()];
        spec.command = vec!["nginx".to_string(), "-g".to_string(), "daemon off;".to_string()];

        let args = build_create_args(&spec).expect("spec should be valid");
        let expected = [
            "run",
            "--detach",
            "--name",
            "web",
            "--restart",
            "unless-stopped",
            "--pull",
            "always",
            "-w",
            "/srv/app",
            "-u",
            "1000:1000",
            "--hostname",
            "web01",
            "--entrypoint",
            "/docker-entrypoint.sh",
            "--memory",
            "512m",
            "--memory-reservation",
            "128m",
            "--cpus",
            "1.5",
            "--cpuset-cpus",
            "0-3",
            "-p",
            "127.0.0.1:8080:80/tcp",
            "-p",
            "5353:53/udp",
            "--mount",
            "type=bind,source=/data/html,target=/usr/share/nginx/html,readonly",
            "--mount",
            "type=volume,source=db_data,target=/var/lib/mysql",
            "--mount",
            "type=tmpfs,target=/dev/shm",
            "-e",
            "MODE=production",
            "-l",
            "app.tier=web",
            "--network",
            "backend",
            "--network-alias",
            "api",
            "nginx:1.27",
            "--",
            "nginx",
            "-g",
            "daemon off;",
        ];

        let expected: Vec<String> = expected.iter().map(|a| a.to_string()).collect();
        assert_eq!(args, expected);
    }

    #[test]
    fn create_spec_refutes_option_injection_in_every_free_form_field() {
        // A value that starts with `-` would be read as another docker option:
        // the argv goes straight to the CLI, so the guard has to be in Rust.
        let cases: Vec<(&str, Box<dyn Fn(&mut ContainerCreateSpec)>)> = vec![
            ("name", Box::new(|s| s.name = "--privileged".to_string())),
            ("working dir", Box::new(|s| s.working_dir = Some("-v".to_string()))),
            ("user", Box::new(|s| s.user = Some("-u".to_string()))),
            ("entrypoint", Box::new(|s| s.entrypoint = Some("--rm".to_string()))),
            ("hostname", Box::new(|s| s.hostname = Some("-h".to_string()))),
            (
                "relative bind path",
                Box::new(|s| s.mounts = vec![bind("etc", "/x", MountKind::Bind)]),
            ),
            (
                "dot dot bind path",
                Box::new(|s| s.mounts = vec![bind("/data/../../etc", "/x", MountKind::Bind)]),
            ),
            (
                "volume name",
                Box::new(|s| s.mounts = vec![bind("-x", "/x", MountKind::Volume)]),
            ),
            (
                "tmpfs source",
                Box::new(|s| s.mounts = vec![bind("/dev/sda", "/x", MountKind::Tmpfs)]),
            ),
            (
                "mount target",
                Box::new(|s| s.mounts = vec![bind("v", "relative/target", MountKind::Volume)]),
            ),
            (
                "env key",
                Box::new(|s| {
                    s.env = vec![EnvSpec {
                        key: "1BAD".to_string(),
                        value: "x".to_string(),
                    }]
                }),
            ),
            (
                "label key",
                Box::new(|s| {
                    s.labels = vec![EnvSpec {
                        key: "has=equals".to_string(),
                        value: "x".to_string(),
                    }]
                }),
            ),
            ("network", Box::new(|s| s.networks = vec!["-e".to_string()])),
            ("alias", Box::new(|s| s.network_aliases = vec!["-x".to_string()])),
            ("restart", Box::new(|s| s.restart = Some("on-failure:0".to_string()))),
            (
                "protocol",
                Box::new(|s| s.ports = vec![port(80, None, None, Some("icmp"))]),
            ),
            (
                "host ip hostname",
                Box::new(|s| s.ports = vec![port(80, Some(8080), Some("evil.example"), None)]),
            ),
            (
                "ip without host port",
                Box::new(|s| s.ports = vec![port(80, None, Some("127.0.0.1"), None)]),
            ),
            ("memory", Box::new(|s| s.memory = Some("0".to_string()))),
            ("cpus", Box::new(|s| s.cpus = Some("0".to_string()))),
            ("cpuset", Box::new(|s| s.cpuset = Some("0;rm".to_string()))),
            (
                "control character",
                Box::new(|s| s.command = vec!["sh\u{7}".to_string()]),
            ),
        ];

        for (what, mutate) in cases {
            let mut spec = test_spec();
            mutate(&mut spec);
            let error = build_create_args(&spec)
                .err()
                .unwrap_or_else(|| panic!("{} must be rejected", what));
            assert_eq!(error.kind, DockerErrorKind::InvalidArgument, "{}", what);
        }
    }

    #[test]
    fn command_words_after_the_separator_are_not_docker_options() {
        let mut spec = test_spec();
        // `-g` belongs to nginx, not to docker, and is safe because everything
        // after `--` stops being parsed as a docker option.
        spec.command = vec!["-g".to_string(), "daemon off;".to_string()];

        let args = build_create_args(&spec).expect("command should be accepted");
        let image_at = args.iter().position(|a| a == "nginx:1.27").unwrap();

        assert_eq!(args[image_at + 1], "--");
        assert_eq!(args[image_at + 2], "-g");
        assert_eq!(args[image_at + 3], "daemon off;");
    }

    #[test]
    fn create_spec_enforces_collection_bounds() {
        let oversized = PortSpec {
            container_port: 8080,
            host_port: None,
            host_ip: None,
            protocol: None,
        };
        let mut spec = test_spec();
        spec.ports = vec![oversized.clone(); MAX_PORTS + 1];
        assert!(build_create_args(&spec).is_err());

        let mut spec = test_spec();
        spec.env = vec![
            EnvSpec {
                key: "K".to_string(),
                value: "v".to_string(),
            };
            MAX_ENV + 1
        ];
        assert!(build_create_args(&spec).is_err());

        // The same shape just inside the limit is accepted.
        let mut spec = test_spec();
        spec.ports = vec![oversized; MAX_PORTS];
        assert!(build_create_args(&spec).is_ok());
    }

    #[test]
    fn preview_quotes_for_reading_and_masks_credentials_but_never_changes_argv() {
        let mut spec = test_spec();
        spec.command = vec!["sh".to_string(), "-c".to_string(), "echo a b".to_string()];
        spec.env = vec![
            EnvSpec {
                key: "DB_PASSWORD".to_string(),
                value: "hunter2".to_string(),
            },
            EnvSpec {
                key: "APP_MODE".to_string(),
                value: "prod".to_string(),
            },
        ];

        let args = build_create_args(&spec).expect("spec should be valid");
        let preview = preview_command(&args);

        assert!(preview.starts_with("docker run --detach --name web"));
        assert!(preview.contains("APP_MODE=prod"));
        assert!(preview.contains("DB_PASSWORD=***"));
        assert!(!preview.contains("hunter2"));
        // A value with a space is quoted for display; argv keeps it as one word.
        assert!(preview.contains("'echo a b'"));
        assert!(args.iter().any(|a| a == "echo a b"));
    }

    #[test]
    fn update_args_emit_only_the_changed_fields() {
        let spec = ContainerUpdateSpec {
            restart: None,
            memory: Some("512m".to_string()),
            memory_swap: None,
            cpus: Some("1.5".to_string()),
            cpuset: None,
        };
        let args = build_update_args("web", &spec).unwrap();
        assert_eq!(
            args,
            vec!["update", "--memory", "512m", "--cpus", "1.5", "web"]
        );

        let empty = ContainerUpdateSpec::default();
        assert_eq!(
            build_update_args("web", &empty).unwrap_err().kind,
            DockerErrorKind::InvalidArgument
        );
        let bad = ContainerUpdateSpec {
            cpus: Some("-2".into()),
            ..Default::default()
        };
        assert!(build_update_args("web", &bad).is_err());
        let bad_id = ContainerUpdateSpec {
            restart: Some("always".into()),
            ..Default::default()
        };
        assert!(build_update_args("--all", &bad_id).is_err());
    }

    #[test]
    fn network_create_validates_cidr_and_names() {
        let spec = NetworkCreateSpec {
            name: "app-net".to_string(),
            driver: Some("bridge".to_string()),
            subnet: Some("172.28.0.0/16".to_string()),
            gateway: Some("172.28.0.1".to_string()),
            ip_range: Some("172.28.5.0/24".to_string()),
            internal: false,
            attachable: true,
            ipv6: false,
            labels: vec![EnvSpec {
                key: "app".to_string(),
                value: "web".to_string(),
            }],
        };
        let args = build_network_create_args(&spec).unwrap();
        assert_eq!(&args[..2], ["network", "create"]);
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--subnet", "172.28.0.0/16"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--gateway", "172.28.0.1"]));
        assert!(args.iter().any(|arg| arg == "--attachable"));
        assert_eq!(args.last().map(String::as_str), Some("app-net"));

        let bad_subnet = NetworkCreateSpec {
            name: "x".into(),
            subnet: Some("999.1.1.0/16".into()),
            ..Default::default()
        };
        assert!(build_network_create_args(&bad_subnet).is_err());
        let bad_name = NetworkCreateSpec {
            name: "--rm".into(),
            ..Default::default()
        };
        assert!(build_network_create_args(&bad_name).is_err());
    }

    #[test]
    fn volume_create_args_build_and_reject_option_values() {
        let opts = vec![EnvSpec {
            key: "type".into(),
            value: "nfs".into(),
        }];
        let args = build_volume_create_args("data", Some("local"), &opts).unwrap();
        assert_eq!(
            args,
            vec![
                "volume", "create", "--name", "data", "--driver", "local", "-o", "type=nfs"
            ]
        );
        let bad = EnvSpec {
            key: "type".into(),
            value: "--x".into(),
        };
        assert!(build_volume_create_args("data", None, &[bad]).is_err());
        assert!(build_volume_create_args("--rm", None, &[]).is_err());
    }

    #[test]
    fn system_df_parses_json_and_table() {
        let json = r#"[
          {"Type":"Images","TotalCount":5,"Active":2,"Size":"16.43MB","Reclaimable":"11.63MB (70%)"},
          {"Type":"Containers","TotalCount":2,"Active":1,"Size":"212B","Reclaimable":"0B (0%)"},
          {"Type":"Local Volumes","TotalCount":1,"Active":1,"Size":"36B","Reclaimable":"0B (0%)"},
          {"Type":"Build Cache","TotalCount":3,"Active":0,"Size":"1.5kB","Reclaimable":"1.5kB (100%)"}
        ]"#;
        let entries = parse_system_df_json(json).unwrap();
        assert_eq!(entries.len(), 4);
        assert_eq!(entries[0].kind, "images");
        assert_eq!(entries[0].total, 5);
        assert_eq!(entries[0].active, 2);
        assert_eq!(entries[0].reclaimable, 11_630_000);
        assert_eq!(entries[3].kind, "buildCache");

        let table = "TYPE                TOTAL               ACTIVE              SIZE                RECLAIMABLE\nImages              5                   2                   16.43MB             11.63MB (70%)\nContainers          2                   0                   212B                212B (100%)\nLocal Volumes       2                   1                   36B                 0B (0%)\n";
        let entries = parse_system_df_table(table).unwrap();
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[2].kind, "volumes");
        assert_eq!(entries[0].size, 16_430_000);
        assert_eq!(entries[0].reclaimable, 11_630_000);
    }

    /// `docker system df --format json` carries human-readable sizes ("1.2GB",
    /// "0B (0%)") while the HTTP `/system/df` payload carries byte counts, and the
    /// table fallback carries the strings again. All three have to land on the
    /// same unit, or the disk bar silently disagrees with its own fallback.
    #[test]
    fn system_df_sizes_agree_across_json_string_json_number_and_table() {
        let strings = r#"[{"Type":"Images","TotalCount":5,"Active":2,"Size":"1.2GB","Reclaimable":"500MB (42%)"}]"#;
        let numbers = r#"[{"Type":"Images","TotalCount":5,"Active":2,"Size":1200000000,"Reclaimable":500000000}]"#;
        let table = "TYPE     TOTAL   ACTIVE  SIZE     RECLAIMABLE\nImages   5       2       1.2GB    500MB (42%)\n";

        let from_strings = parse_system_df_json(strings).unwrap();
        let from_numbers = parse_system_df_json(numbers).unwrap();
        let from_table = parse_system_df_table(table).unwrap();

        for entries in [&from_strings, &from_numbers, &from_table] {
            assert_eq!(entries.len(), 1);
            assert_eq!(entries[0].size, 1_200_000_000, "same magnitude");
            assert_eq!(entries[0].reclaimable, 500_000_000);
        }
        assert_eq!(from_strings, from_numbers);
        assert_eq!(from_strings, from_table);
    }

    #[test]
    fn system_df_reads_zero_and_binary_units() {
        let json = r#"[
          {"Type":"Containers","TotalCount":0,"Active":0,"Size":"0B","Reclaimable":"0B (0%)"},
          {"Type":"Local Volumes","TotalCount":1,"Active":1,"Size":"2GiB","Reclaimable":"1KiB (50%)"}
        ]"#;
        let entries = parse_system_df_json(json).unwrap();
        assert_eq!(entries[0].size, 0);
        assert_eq!(entries[0].reclaimable, 0);
        // Binary units are their own scale; reading `2GiB` as 2e9 would be a 7%
        // error the table path would not reproduce.
        assert_eq!(entries[1].size, 2 * 1024 * 1024 * 1024);
        assert_eq!(entries[1].reclaimable, 1024);
    }

    #[test]
    fn compose_section_and_program_args() {
        let sections = vec![(
            "COMPOSE".to_string(),
            "ok".to_string(),
            "v2\t2.29.1\n".to_string(),
        )];
        let tool = parse_compose_section(&sections);
        assert!(tool.available);
        assert!(!tool.legacy);
        assert_eq!(tool.version.as_deref(), Some("2.29.1"));

        let legacy = parse_compose_section(&[(
            "COMPOSE".to_string(),
            "ok".to_string(),
            "v1\tdocker-compose version 1.29.2\n".to_string(),
        )]);
        assert!(legacy.available && legacy.legacy);

        let absent = parse_compose_section(&[(
            "COMPOSE".to_string(),
            "ok".to_string(),
            "\n".to_string(),
        )]);
        assert!(!absent.available);

        let (program, args) = compose_program_and_args(
            false,
            "site",
            "/home/u/.wsl-ui/compose/site/docker-compose.yaml",
            &["up", "--detach"],
        );
        assert_eq!(program, "docker");
        assert_eq!(
            args,
            vec![
                "compose",
                "-p",
                "site",
                "-f",
                "/home/u/.wsl-ui/compose/site/docker-compose.yaml",
                "up",
                "--detach"
            ]
        );

        let (program, args) = compose_program_and_args(true, "site", "/p.yaml", &["down"]);
        assert_eq!(program, "docker-compose");
        assert_eq!(args, vec!["-p", "site", "-f", "/p.yaml", "down"]);
    }

    #[test]
    fn compose_project_and_daemon_json_validation() {
        assert!(validate_compose_project("site").is_ok());
        assert!(validate_compose_project("MySite").is_err());
        assert!(validate_compose_project("../x").is_err());
        assert!(validate_compose_project("-site").is_err());
        assert!(validate_daemon_json("{\"log-driver\":\"json-file\"}").is_ok());
        assert!(validate_daemon_json("[]").is_err());
        assert!(validate_daemon_json("{").is_err());
        // An empty editor is not a request to replace daemon.json with `{}`.
        assert!(validate_daemon_json("").is_err());
        assert!(validate_registry("registry.example.com:5000").is_ok());
        assert!(validate_registry("-x").is_err());
    }

    #[test]
    fn pull_and_logs_events_serialize_with_tag_and_content() {
        let done = serde_json::to_value(PullEvent::Done).unwrap();
        assert_eq!(done["type"], "done");
        let line = serde_json::to_value(PullEvent::Line("layer: ok".into())).unwrap();
        assert_eq!(line["type"], "line");
        assert_eq!(line["data"], "layer: ok");
        let err = serde_json::to_value(LogsEvent::Error(DockerError::new(
            DockerErrorKind::Timeout,
            "slow",
        )))
        .unwrap();
        assert_eq!(err["type"], "error");
        assert_eq!(err["data"]["kind"], "timeout");
    }

    #[test]
    fn task_events_serialize_with_tag_and_content() {
        let command =
            serde_json::to_value(TaskEvent::Command("docker pull nginx:1.27".into())).unwrap();
        assert_eq!(command["type"], "command");
        assert_eq!(command["data"], "docker pull nginx:1.27");
        let done = serde_json::to_value(TaskEvent::Done).unwrap();
        assert_eq!(done["type"], "done");
        let line = serde_json::to_value(TaskEvent::Line("layer: ok".into())).unwrap();
        assert_eq!(line["type"], "line");
        assert_eq!(line["data"], "layer: ok");
        let err = serde_json::to_value(TaskEvent::Error(DockerError::new(
            DockerErrorKind::CommandFailed,
            "boom",
        )))
        .unwrap();
        assert_eq!(err["type"], "error");
        assert_eq!(err["data"]["kind"], "commandFailed");
    }

    #[test]
    fn events_events_serialize_with_tag_and_content() {
        let event = serde_json::to_value(EventsEvent::Event(
            r#"{"Type":"container","Action":"start"}"#.into(),
        ))
        .unwrap();
        assert_eq!(event["type"], "event");
        assert_eq!(event["data"], r#"{"Type":"container","Action":"start"}"#);
        let done = serde_json::to_value(EventsEvent::Done).unwrap();
        assert_eq!(done["type"], "done");
        let err = serde_json::to_value(EventsEvent::Error(DockerError::new(
            DockerErrorKind::Wsl,
            "gone",
        )))
        .unwrap();
        assert_eq!(err["type"], "error");
        assert_eq!(err["data"]["kind"], "wsl");
    }

    #[test]
    fn snapshot_scope_masks_only_requested_resources() {
        assert_eq!(SnapshotScope::parse(None).unwrap().mask(), "civn");
        assert_eq!(
            SnapshotScope::parse(Some("containers")).unwrap().mask(),
            "c"
        );
        // Images and volumes read containers too so their cards can show usage.
        assert_eq!(SnapshotScope::parse(Some("images")).unwrap().mask(), "ci");
        assert_eq!(SnapshotScope::parse(Some("volumes")).unwrap().mask(), "cv");
        assert_eq!(
            SnapshotScope::parse(Some("networks")).unwrap().mask(),
            "cn"
        );
        assert_eq!(SnapshotScope::parse(Some("engine")).unwrap().mask(), "");
        assert_eq!(
            SnapshotScope::parse(Some("bogus")).unwrap_err().kind,
            DockerErrorKind::InvalidArgument
        );
    }

    #[test]
    fn scoped_snapshot_ignores_unrequested_sections() {
        let stdout = "@@COMPOSE:ok\nv2\t2.29.1\n@@STACKS:ok\n@@FORMAT:http\n@@ENGINE:ok\n{\"ServerVersion\":\"27.5.1\"}\n@@CONTAINERS:ok\n[]\n@@IMAGES:ok\n[]\n";
        assert_eq!(SnapshotScope::parse(Some("images")).unwrap().mask(), "ci");
        assert_eq!(SnapshotScope::parse(Some("volumes")).unwrap().mask(), "cv");
        let snapshot = parse_snapshot_scoped(
            "Ubuntu",
            stdout,
            SnapshotScope::parse(Some("images")).unwrap(),
        )
        .unwrap();
        assert!(snapshot.engine.available);
        assert!(snapshot.errors.is_empty());
        assert!(snapshot.containers.is_empty());
        assert!(snapshot.images.is_empty());
        assert!(snapshot.volumes.is_empty());
        assert!(snapshot.networks.is_empty());
    }

    #[test]
    fn prune_targets_are_fixed_command_shapes() {
        assert_eq!(
            prune_target_args("danglingImages").unwrap(),
            vec!["image", "prune", "-f"]
        );
        assert_eq!(
            prune_target_args("unusedImages").unwrap(),
            vec!["image", "prune", "-f", "-a"]
        );
        assert_eq!(
            prune_target_args("stoppedContainers").unwrap(),
            vec!["container", "prune", "-f"]
        );
        assert_eq!(
            prune_target_args("unusedNetworks").unwrap(),
            vec!["network", "prune", "-f"]
        );
        assert_eq!(
            prune_target_args("unusedVolumes").unwrap(),
            vec!["volume", "prune", "-f"]
        );
        assert_eq!(
            prune_target_args("buildCache").unwrap(),
            vec!["builder", "prune", "-f", "-a"]
        );
        assert_eq!(
            prune_target_args("system;reboot").unwrap_err().kind,
            DockerErrorKind::InvalidArgument
        );
    }

    #[test]
    fn compose_action_args_cover_every_action_and_reject_unknown() {
        assert_eq!(
            compose_action_args("up", false).unwrap().0,
            vec!["up", "--detach"]
        );
        assert_eq!(compose_action_args("down", false).unwrap().0, vec!["down"]);
        assert_eq!(
            compose_action_args("down", true).unwrap().0,
            vec!["down", "-v"]
        );
        assert_eq!(
            compose_action_args("restart", false).unwrap().0,
            vec!["restart"]
        );
        assert_eq!(compose_action_args("stop", false).unwrap().0, vec!["stop"]);
        assert_eq!(compose_action_args("pull", false).unwrap().0, vec!["pull"]);
        assert_eq!(
            compose_action_args("bogus", false).unwrap_err().kind,
            DockerErrorKind::InvalidArgument
        );
    }

    #[test]
    fn create_args_bracket_ipv6_hosts_and_refuse_ambiguous_mount_paths() {
        let mut spec = test_spec();
        spec.ports = vec![port(80, Some(8080), Some("::1"), None)];

        let args = build_create_args(&spec).expect("ipv6 host should be accepted");
        assert!(
            args.iter().any(|a| a == "[::1]:8080:80/tcp"),
            "docker needs an IPv6 host in brackets: {:?}",
            args
        );

        // `,` and `=` are the separators inside a --mount value; a path holding
        // one would silently mean something else than the preview shows.
        for (what, source, target) in [
            ("comma in source", "/srv/a,b", "/x"),
            ("equals in target", "/srv/a", "/x=y"),
        ] {
            let mut spec = test_spec();
            spec.mounts = vec![bind(source, target, MountKind::Bind)];
            let error = build_create_args(&spec)
                .err()
                .unwrap_or_else(|| panic!("{} must be rejected", what));
            assert_eq!(error.kind, DockerErrorKind::InvalidArgument, "{}", what);
        }
    }

    #[test]
    fn create_args_refuse_empty_command_words() {
        // An empty element after `--` yields a container that cannot start and
        // still occupies the requested name, so the retry fails on a conflict.
        let mut spec = test_spec();
        spec.command = vec![String::new()];

        let error = build_create_args(&spec).expect_err("empty command word must be rejected");
        assert_eq!(error.kind, DockerErrorKind::InvalidArgument);
    }

    #[test]
    fn create_args_bound_the_command_text_not_only_the_element_count() {
        // 128 env entries stay inside the element cap, so only a byte budget
        // catches the case that breaks the Windows command-line limit.
        let mut spec = test_spec();
        spec.env = (0..MAX_ENV)
            .map(|index| EnvSpec {
                key: format!("VAR_{}", index),
                value: "x".repeat(200),
            })
            .collect();

        let error = build_create_args(&spec).expect_err("oversized command text must be refused");
        assert_eq!(error.kind, DockerErrorKind::InvalidArgument);
        assert!(error.message.contains("characters"), "{}", error.message);
    }

    #[test]
    fn snapshot_lists_saved_compose_stacks() {
        let stdout = concat!(
            "@@COMPOSE:ok\nv2\t2.29.1\n",
            "@@STACKS:ok\nweb\nBad Name\napi\napi\n\n",
            "@@FORMAT:http\n",
            "@@ENGINE:ok\n{\"ServerVersion\":\"29.10.2\"}\n",
            "@@CONTAINERS:ok\n[]\n",
            "@@IMAGES:ok\n[]\n",
            "@@VOLUMES:ok\n{\"Volumes\":[]}\n",
            "@@NETWORKS:ok\n[]\n",
        );
        let snapshot = parse_snapshot("Ubuntu", stdout).expect("snapshot");
        // Unvalidated directory names never reach the UI, and a project listed
        // twice is one stack.
        assert_eq!(
            snapshot.compose_projects,
            vec!["web".to_string(), "api".to_string()]
        );
    }

    #[test]
    fn saved_stacks_survive_an_unavailable_engine() {
        // The stack list is a filesystem glob printed before the engine query, so
        // a stopped daemon still shows what the user has saved to start later.
        let stdout = "@@COMPOSE:ok\n\n@@STACKS:ok\ndb\n@@ENGINE:err\nCannot connect to the Docker daemon at unix:///var/run/docker.sock\n";
        let snapshot = parse_snapshot("Ubuntu", stdout).expect("snapshot");
        assert!(!snapshot.engine.available);
        assert_eq!(snapshot.compose_projects, vec!["db".to_string()]);
    }

    #[test]
    fn stream_lines_are_capped_while_reading() {
        let mut lines: Vec<String> = Vec::new();
        let input = format!("short\n{}\ntail\n", "x".repeat(MAX_STREAM_LINE + 100));
        read_capped_lines(input.as_bytes(), |line| {
            lines.push(line);
            true
        });
        assert_eq!(lines.first().map(String::as_str), Some("short"));
        let capped = lines.get(1).expect("oversized line kept");
        assert!(capped.len() < MAX_STREAM_LINE + 40);
        assert!(capped.ends_with(TRUNCATION_MARKER));
        assert_eq!(lines.get(2).map(String::as_str), Some("tail"));
        assert!(lines.get(3).is_none(), "trailing newline yields no line");
    }

    #[test]
    fn stream_lines_never_split_a_multibyte_character() {
        // Three-byte characters do not divide `MAX_STREAM_LINE`, so the byte cap
        // lands mid-character; the reader must still hand out valid UTF-8.
        let mut lines: Vec<String> = Vec::new();
        let input = "日".repeat(MAX_STREAM_LINE);
        read_capped_lines(input.as_bytes(), |line| {
            lines.push(line);
            true
        });
        let capped = lines.into_iter().next().expect("one line");
        assert!(capped.ends_with(TRUNCATION_MARKER));
        assert!(std::str::from_utf8(capped.as_bytes()).is_ok());
    }

    #[test]
    fn stream_reader_stops_when_the_consumer_is_gone() {
        let mut seen = 0usize;
        read_capped_lines("one\ntwo\nthree\n".as_bytes(), |line| {
            assert!(!line.is_empty());
            seen += 1;
            seen < 2
        });
        // The third line is still in the buffer but never demanded.
        assert_eq!(seen, 2);
    }

    #[test]
    fn stream_reader_keeps_an_unterminated_final_line() {
        let mut lines: Vec<String> = Vec::new();
        read_capped_lines("flushed\npartial".as_bytes(), |line| {
            lines.push(line);
            true
        });
        assert_eq!(lines, vec!["flushed".to_string(), "partial".to_string()]);
    }

    #[test]
    fn stream_reader_skips_blank_lines() {
        let mut lines: Vec<String> = Vec::new();
        read_capped_lines("a\n\n  \r\nb\n".as_bytes(), |line| {
            lines.push(line);
            true
        });
        assert_eq!(lines, vec!["a".to_string(), "b".to_string()]);
    }

    #[test]
    fn compose_section_reads_probe_and_path_only_shapes() {
        // Probed shape: `v2<TAB>2.29.1` / `v1 docker-compose version 1.29.2`.
        let probed = vec![(
            "COMPOSE".to_string(),
            "ok".to_string(),
            "v2\t2.29.1\n".to_string(),
        )];
        let tool = parse_compose_section(&probed);
        assert!(tool.available && !tool.legacy);
        assert_eq!(tool.version.as_deref(), Some("2.29.1"));

        // Cheap shape: the plugin was found on disk, so no version was asked for.
        // The Stacks tab must still consider compose available.
        let cheap = vec![(
            "COMPOSE".to_string(),
            "ok".to_string(),
            "v2\n".to_string(),
        )];
        let tool = parse_compose_section(&cheap);
        assert!(tool.available && !tool.legacy);
        assert_eq!(tool.version, None);

        // Nothing installed: an empty body is "unavailable", not "unknown v2".
        let none = vec![(
            "COMPOSE".to_string(),
            "ok".to_string(),
            "\n".to_string(),
        )];
        assert_eq!(parse_compose_section(&none), ComposeTool::default());

        // A missing section (older snapshot, truncated output) is also unavailable.
        assert_eq!(parse_compose_section(&[]), ComposeTool::default());
    }
}
