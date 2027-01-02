/**
 * Engine configuration tab: /etc/docker/daemon.json view + edit (root writes
 * through `wsl -u root --exec tee`, no shell), restarting the engine with a
 * typed confirmation because dockerd stops every running container, a registry
 * `docker login` whose password only travels on stdin, and the `docker system
 * df` disk view with system prune.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  DockerContainer,
  DockerDiskUsage,
  DockerError,
  DockerPruneTarget,
} from "../types/docker";
import { dockerService, normalizeDockerError } from "../services/dockerService";
import { useDockerStore } from "../store/dockerStore";
import { useDockerEngineDraftStore } from "../store/dockerEngineDraftStore";
import { useNotificationStore } from "../store/notificationStore";
import { useSettingsStore } from "../store/settingsStore";
import { diskRefreshIntervalMs } from "./dockerRefresh";
import { useWindowVisible } from "../hooks/useWindowVisible";
import { Button, IconButton } from "./ui/Button";
import { Modal } from "./ui/Modal";
import { Input, Select } from "./ui/Input";
import { LoadingSpinner } from "./ui/States";
import { startDockerTask } from "./DockerTaskLog";
import {
  parseDaemonConfig,
  serializeDaemonConfig,
} from "./daemonFields";
import { StringListField } from "./ui/ListField";
import { CloseIcon, RefreshIcon, WarningIcon } from "./icons";

const CLEANUP_TARGETS: DockerPruneTarget[] = [
  "danglingImages",
  "stoppedContainers",
  "unusedNetworks",
  "buildCache",
  "unusedImages",
  "unusedVolumes",
];

const CLEANUP_COMMANDS: Record<DockerPruneTarget, string> = {
  danglingImages: "docker image prune -f",
  stoppedContainers: "docker container prune -f",
  unusedNetworks: "docker network prune -f",
  buildCache: "docker builder prune -f -a",
  unusedImages: "docker image prune -f -a",
  unusedVolumes: "docker volume prune -f",
};

const BUILTIN_NETWORKS = new Set(["bridge", "host", "none"]);

/**
 * daemon.json editor. The form is the default because the raw textarea made a
 * ordinary edit dangerous: applying a preset re-serialised the whole file and
 * overwrote working values with placeholders. Anything the form does not model is
 * preserved verbatim by `serializeDaemonConfig` and stays editable in the JSON view.
 */
function EngineConfigEditor({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation("docker");
  const [mode, setMode] = useState<"form" | "json">("form");
  const [model, setModel] = useState(() => parseDaemonConfig(value));
  const [text, setText] = useState(value);
  const [notice, setNotice] = useState<string | null>(null);

  // An external change (a reload, or the distro switch that re-keys this panel) wins
  // over local state; changes this component made itself are already in sync.
  useEffect(() => {
    if (value === text) return;
    setText(value);
    const parsed = parseDaemonConfig(value);
    setModel(parsed);
    if (parsed.error) setMode("json");
  }, [value, text]);

  const commit = (next: typeof model) => {
    setModel(next);
    const serialized = serializeDaemonConfig(next);
    setText(serialized);
    setNotice(null);
    onChange(serialized);
  };

  const patch = (fields: Partial<typeof model.fields>) =>
    commit({ ...model, fields: { ...model.fields, ...fields } });

  /**
   * Text edited in the JSON view has to re-parse immediately. The sync effect cannot do
   * it: it skips the change when `value === text`, which is exactly the state after this
   * component has written both — so the form kept rendering the file as it was *before*
   * the JSON edit, and the next form change serialised that stale model over it.
   */
  const changeText = (next: string) => {
    setText(next);
    setModel(parseDaemonConfig(next));
    onChange(next);
  };

  // A value the file holds in a shape the form cannot model stays in the file verbatim.
  // Its control is therefore read-only: leaving it editable and then ignoring what was
  // typed is how a repair reported success without repairing anything.
  const locked = (key: string) => disabled || model.preserved.includes(key);

  const otherKeys = [...Object.keys(model.other), ...model.preserved].filter(
    (key) => !model.knownPresent.includes(key) || model.preserved.includes(key),
  );

  /**
   * One textarea, mounted whether the JSON is valid or not. Rendering a separate editor
   * for the broken case — as this did — replaces the element the moment a quote is
   * deleted, and the caret goes with it: you could not type the closing character,
   * because typing it moved you out of the field you were typing in.
   */
  const editor = (
    <textarea
      className="min-h-[30vh] w-full resize-y rounded-md border border-theme-border-primary bg-theme-bg-primary px-3 py-2 font-mono text-[11px] leading-relaxed text-theme-text-secondary focus:outline-none focus:border-theme-border-accent"
      spellCheck={false}
      value={text}
      disabled={disabled}
      onChange={(event) => changeText(event.target.value)}
      data-testid="docker-engine-config-editor"
    />
  );

  return (
    <div className="space-y-3">
      {model.error && (
        <p
          className="rounded-md border border-theme-status-warning/40 bg-theme-status-warning/10 px-3 py-2 text-xs text-theme-text-secondary"
          data-testid="docker-engine-invalid"
        >
          {t("engineConfig.invalidJson")}
        </p>
      )}
      <div className="flex items-center gap-1">
        {(["form", "json"] as const).map((option) => (
          <button
            key={option}
            type="button"
            onClick={() => {
              setMode(option);
              setNotice(null);
            }}
            className={`rounded-md px-2.5 py-1 text-xs ${
              mode === option
                ? "bg-theme-bg-tertiary text-theme-text-primary"
                : "text-theme-text-muted hover:text-theme-text-secondary"
            }`}
            data-testid={`docker-engine-mode-${option}`}
          >
            {t(`engineConfig.mode.${option}`)}
          </button>
        ))}
        {otherKeys.length > 0 && (
          <span className="ml-auto text-[11px] text-theme-text-muted">
            {t("engineConfig.otherKeys", { count: otherKeys.length, keys: otherKeys.join(", ") })}
          </span>
        )}
      </div>

      {model.preserved.length > 0 && (
        <p className="text-[11px] text-theme-text-muted" data-testid="docker-engine-preserved">
          {t("engineConfig.preservedLocked", { keys: model.preserved.join(", ") })}
        </p>
      )}

      {notice && (
        <p className="text-[11px] text-theme-text-muted" role="status" data-testid="docker-engine-preset-notice">
          {notice}
        </p>
      )}

      {mode === "json" || model.error ? (
        editor
      ) : (
        <div className="space-y-4">
          <StringListField
            name="mirrors"
            label={t("engineConfig.field.mirrors")}

            values={model.fields.registryMirrors}
            placeholder="https://…"
            disabled={locked("registry-mirrors")}
            addLabel={t("engineConfig.addEntry")}
            removeLabel={t("create.removeRow")}
            onChange={(registryMirrors) => patch({ registryMirrors })}
          />
          <StringListField
            name="insecure"
            label={t("engineConfig.field.insecure")}

            values={model.fields.insecureRegistries}
            placeholder="registry:5000"
            disabled={locked("insecure-registries")}
            addLabel={t("engineConfig.addEntry")}
            removeLabel={t("create.removeRow")}
            onChange={(insecureRegistries) => patch({ insecureRegistries })}
          />
          <StringListField
            name="dns"
            label={t("engineConfig.field.dns")}

            values={model.fields.dns}
            placeholder="223.5.5.5"
            disabled={locked("dns")}
            addLabel={t("engineConfig.addEntry")}
            removeLabel={t("create.removeRow")}
            onChange={(dns) => patch({ dns })}
          />
          <div className="grid gap-3 sm:grid-cols-2">
            <Input
              size="sm"
              label={t("engineConfig.field.logDriver")}
              value={model.fields.logDriver}
              disabled={locked("log-driver")}
              placeholder="json-file"
              onChange={(event) => patch({ logDriver: event.target.value })}
            />
            <Select
              size="sm"
              label={t("engineConfig.field.liveRestore")}
              value={model.fields.liveRestore}
              disabled={locked("live-restore")}
              onChange={(event) =>
                patch({ liveRestore: event.target.value as "unset" | "on" | "off" })
              }
              options={[
                { value: "unset", label: t("engineConfig.option.unset") },
                { value: "on", label: t("engineConfig.option.on") },
                { value: "off", label: t("engineConfig.option.off") },
              ]}
            />
            <Input
              size="sm"
              label={t("engineConfig.field.logMaxSize")}
              value={model.fields.logMaxSize}
              disabled={locked("log-opts")}
              placeholder="10m"
              onChange={(event) => patch({ logMaxSize: event.target.value })}
            />
            <Input
              size="sm"
              label={t("engineConfig.field.logMaxFile")}
              value={model.fields.logMaxFile}
              disabled={locked("log-opts")}
              placeholder="3"
              onChange={(event) => patch({ logMaxFile: event.target.value })}
            />
            <Input
              size="sm"
              className="sm:col-span-2"
              label={t("engineConfig.field.dataRoot")}
              value={model.fields.dataRoot}
              disabled={locked("data-root")}
              placeholder="/var/lib/docker"
              onChange={(event) => patch({ dataRoot: event.target.value })}
            />
          </div>
        </div>
      )}
    </div>
  );
}

export function DockerEnginePanel({
  distro,
  containers,
  busy,
}: {
  distro: string;
  containers: DockerContainer[];
  busy: boolean;
}) {
  const { t } = useTranslation("docker");
  const draft = useDockerEngineDraftStore((state) => state.drafts[distro]);
  const config = draft?.text ?? "";
  const configLoaded = draft?.loaded ?? false;
  const [configLoading, setConfigLoading] = useState(true);
  const [configError, setConfigError] = useState<DockerError | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [applyOpen, setApplyOpen] = useState(false);
  const [applyText, setApplyText] = useState("");
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<DockerError | null>(null);

  const [registry, setRegistry] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginMessage, setLoginMessage] = useState<string | null>(null);
  const [loginError, setLoginError] = useState<DockerError | null>(null);

  const [disk, setDisk] = useState<DockerDiskUsage | null>(null);
  const [diskLoading, setDiskLoading] = useState(false);
  const [diskError, setDiskError] = useState<DockerError | null>(null);
  const [pruneTarget, setPruneTarget] = useState<DockerPruneTarget | null>(null);
  const [prunePhrase, setPrunePhrase] = useState("");
  const storedImages = useDockerStore((state) => state.images);
  const storedVolumes = useDockerStore((state) => state.volumes);
  const storedNetworks = useDockerStore((state) => state.networks);

  const runningContainers = useMemo(
    () => containers.filter((container) => container.running),
    [containers],
  );

  const cleanup = useMemo(() => {
    const entries = new Map((disk?.entries ?? []).map((entry) => [entry.kind, entry]));
    const dangling = storedImages.filter((image) => image.repoTags.length === 0);
    const danglingSize = dangling.reduce((total, image) => total + image.size, 0);
    const imagesEntry = entries.get("images");
    const containersEntry = entries.get("containers");
    const volumesEntry = entries.get("volumes");
    const cacheEntry = entries.get("buildCache");
    const stoppedCount =
      containersEntry && containersEntry.total >= containersEntry.active
        ? containersEntry.total - containersEntry.active
        : containers.filter((container) => !container.running).length;
    const unusedNetworkCount = storedNetworks.filter(
      (network) =>
        !BUILTIN_NETWORKS.has(network.name) && network.containers.length === 0,
    ).length;
    const usedVolumeNames = new Set(containers.flatMap((container) => container.volumeNames ?? []));
    const unusedVolumeCount =
      volumesEntry && volumesEntry.total >= volumesEntry.active
        ? volumesEntry.total - volumesEntry.active
        : storedVolumes.filter((volume) => !usedVolumeNames.has(volume.name)).length;
    return {
      danglingImages: {
        enabled: dangling.length > 0,
        meta: `${dangling.length} · ${formatSize(danglingSize)}`,
      },
      stoppedContainers: {
        enabled: stoppedCount > 0,
        meta: `${stoppedCount} · ${formatSize(containersEntry?.reclaimable ?? 0)}`,
      },
      unusedNetworks: {
        enabled: unusedNetworkCount > 0,
        meta: String(unusedNetworkCount),
      },
      buildCache: {
        enabled: (cacheEntry?.reclaimable ?? 0) > 0,
        meta: formatSize(cacheEntry?.reclaimable ?? 0),
      },
      unusedImages: {
        enabled: (imagesEntry?.reclaimable ?? 0) > 0,
        meta: formatSize(imagesEntry?.reclaimable ?? 0),
      },
      unusedVolumes: {
        enabled: unusedVolumeCount > 0,
        meta: formatSize(volumesEntry?.reclaimable ?? 0),
      },
    } satisfies Record<DockerPruneTarget, { enabled: boolean; meta: string }>;
  }, [containers, disk, storedImages, storedNetworks, storedVolumes]);

  /**
   * Requests belong to the distribution that started them. `distro` is a prop, so
   * switching distributions does not remount this component: without a generation
   * check, a slow read from the old distribution lands after the switch and puts
   * *its* daemon.json in the editor — where Save writes it into the new
   * distribution's `/etc/docker/daemon.json`. That is a silent wrong-file write.
   */
  const generation = useRef(0);
  /**
   * Ordering *within* one distribution: the reload button, a distro switch and a focus
   * read can overlap, and the slower of two replies must not land last and replace the
   * file the newer one is showing.
   */
  const configSeq = useRef(0);
  /** Same ordering for the disk figures, plus one read in flight at a time (`df` is slow). */
  const diskSeq = useRef(0);
  const diskInFlight = useRef(false);

  const loadConfig = useCallback(async (force = false) => {
    // A remount (Docker becoming ready during recovery, or returning to the Engine tab)
    // must not fetch over an unsaved draft. Only the explicit Refresh button forces a
    // reload from disk.
    if (!force && useDockerEngineDraftStore.getState().drafts[distro]?.loaded) {
      setConfigLoading(false);
      setConfigError(null);
      return;
    }
    const at = generation.current;
    const seq = ++configSeq.current;
    const isCurrent = () => generation.current === at && configSeq.current === seq;
    setConfigLoading(true);
    setConfigError(null);
    try {
      const text = await dockerService.engineConfigGet(distro);
      if (!isCurrent()) return;
      // Only a successful read replaces the draft (and marks it safe to Save). A failed
      // read leaves Save disabled instead of enabling a write of empty content over the
      // daemon.json the editor never saw.
      useDockerEngineDraftStore.getState().setDraft(distro, {
        text: text.trim() ? text : "{}\n",
        loaded: true,
        dirty: false,
      });
    } catch (raw) {
      if (!isCurrent()) return;
      setConfigError(normalizeDockerError(raw));
    } finally {
      if (isCurrent()) setConfigLoading(false);
    }
  }, [distro]);

  useEffect(() => {
    // Nothing on this panel may survive a distribution switch: not the loaded
    // file, not an error from the old engine, not the password field, and not a
    // response still in flight (which the bumped generation discards).
    generation.current += 1;
    // A reply still in flight belongs to the distribution that is no longer shown, and its
    // completion must not be allowed to hold the disk slot open for the new one.
    configSeq.current += 1;
    diskSeq.current += 1;
    diskInFlight.current = false;
    setConfigError(null);
    setSaved(false);
    setDisk(null);
    setDiskError(null);
    setRegistry("");
    setUsername("");
    setPassword("");
    setLoginMessage(null);
    setLoginError(null);
    setPruneTarget(null);
    setPrunePhrase("");
    void loadConfig(false);
    return () => {
      // A response still in flight must not write into the shared draft store after this
      // mount has gone away (tab switch, or recovery swapping to the ready panel).
      generation.current += 1;
      configSeq.current += 1;
      diskSeq.current += 1;
      diskInFlight.current = false;
    };
  }, [distro, loadConfig]);

  /**
   * `silent` is used by the automatic refresh: showing the spinner every tick would
   * replace the figures the user is reading with a placeholder, which is worse than a
   * number that is a few seconds old.
   *
   * Two more things are needed because the tick, the focus handler, the prune follow-up and
   * a click can all want a read and `df` is slow: only one read is in flight at a time (an
   * automatic one arriving during another is dropped rather than stacking expensive work),
   * and a reply may only apply if nothing newer has started — otherwise the first, slower
   * answer lands last and replaces the figures it is standing on, including the fresh read
   * after a prune.
   */
  const loadDisk = useCallback(
    async (silent = false) => {
      if (silent && diskInFlight.current) return;
      const at = generation.current;
      const seq = ++diskSeq.current;
      diskInFlight.current = true;
      if (!silent) setDiskLoading(true);
      setDiskError(null);
      const isCurrent = () => generation.current === at && diskSeq.current === seq;
      try {
        const usage = await dockerService.systemDf(distro);
        if (isCurrent()) setDisk(usage);
      } catch (raw) {
        if (isCurrent()) setDiskError(normalizeDockerError(raw));
      } finally {
        if (isCurrent()) {
          setDiskLoading(false);
          diskInFlight.current = false;
        }
      }
    },
    [distro],
  );

  /**
   * Disk usage used to be a button and nothing else: the numbers on this card came from
   * whatever `docker system df` answered when the tab was opened, and after a container was
   * removed or an image pulled they stayed there until someone thought to click. It now
   * reads once as soon as the engine answers, then follows the same refresh setting as the
   * rest of the Docker window — at half its rate, because `df` walks every layer.
   */
  const engineAvailable = useDockerStore((state) => state.engine?.available ?? false);
  const windowVisible = useWindowVisible();
  const dockerIntervalMs = useSettingsStore((state) => state.settings.pollingIntervals.docker);
  const pollingEnabled = useSettingsStore((state) => state.settings.pollingEnabled);
  const diskIntervalMs =
    pollingEnabled && engineAvailable ? diskRefreshIntervalMs(dockerIntervalMs) : null;

  useEffect(() => {
    if (!distro || !engineAvailable || !windowVisible) return;
    void loadDisk(true);
  }, [distro, engineAvailable, loadDisk, windowVisible]);

  useEffect(() => {
    if (!distro || !engineAvailable || diskIntervalMs === null || !windowVisible) return;
    const refresh = () => void loadDisk(true);
    const timer = window.setInterval(refresh, diskIntervalMs);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [distro, engineAvailable, diskIntervalMs, loadDisk, windowVisible]);

  const saveConfig = async () => {
    // Guard as well as disabling the button: an unread daemon.json must never be replaced
    // with an empty draft, however the save was triggered.
    if (!configLoaded || saving || busy) return;
    const savingConfig = config;
    setSaving(true);
    setSaved(false);
    setConfigError(null);
    try {
      await dockerService.engineConfigSave(distro, savingConfig);
      // The panel can be unmounted and remounted while this request is in flight. If the
      // user edited the shared draft in the meantime, finishing the older save must not
      // replace that newer text or mark it clean. The disk has the older version; the
      // newer draft stays dirty so the user can save it explicitly.
      const currentDraft = useDockerEngineDraftStore.getState().drafts[distro];
      if (currentDraft?.text === savingConfig) {
        useDockerEngineDraftStore.getState().setDraft(distro, {
          text: savingConfig,
          loaded: true,
          dirty: false,
        });
        setSaved(true);
      }
    } catch (raw) {
      setConfigError(normalizeDockerError(raw));
    } finally {
      setSaving(false);
    }
  };

  const applyRestart = async () => {
    setApplying(true);
    setApplyError(null);
    const outcome = await startDockerTask({
      title: t("engineConfig.restarting"),
      command: "systemctl restart docker || service docker restart (as root)",
      distro,
      run: (session, onEvent) =>
        dockerService.startEngineRestart(distro, session, onEvent),
    });
    setApplying(false);
    if (outcome === "done") {
      useNotificationStore.getState().addNotification({
        type: "success",
        title: t("engineConfig.restartedTitle"),
        message: t("engineConfig.restartedMessage", { distro }),
      });
      setApplyOpen(false);
      setApplyText("");
      void useDockerStore.getState().refresh();
    }
  };

  const login = async () => {
    setLoginBusy(true);
    setLoginError(null);
    setLoginMessage(null);
    try {
      const output = await dockerService.registryLogin(distro, registry.trim(), username.trim(), password);
      setLoginMessage(output || t("engineConfig.loginOk"));
      setPassword("");
    } catch (raw) {
      setLoginError(normalizeDockerError(raw));
    } finally {
      setLoginBusy(false);
      // Never keep the secret around after the attempt.
      setPassword("");
    }
  };

  const prune = async (target: DockerPruneTarget) => {
    setDiskError(null);
    const outcome = await startDockerTask({
      title: t("diskCleanup.confirmTitle", { target: t(`diskCleanup.cards.${target}`) }),
      command: CLEANUP_COMMANDS[target],
      distro,
      run: (session, onEvent) =>
        dockerService.startPruneTarget(distro, target, session, onEvent),
    });
    if (outcome === "done") {
      useNotificationStore.getState().addNotification({
        type: "success",
        title: t("diskCleanup.doneTitle"),
        message: t("task.done"),
      });
      await loadDisk();
      void useDockerStore.getState().refresh();
    }
  };

  const hasDataRoot = /"data-root"\s*:/.test(config);
  const pruneLabel = pruneTarget ? t(`diskCleanup.cards.${pruneTarget}`) : "";
  const prunePhraseValue = t("diskCleanup.phraseValue");

  return (
    <div className="space-y-4" data-testid="docker-engine-config">
      {/* daemon.json */}
      <section className="module-card p-4 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-theme-text-primary">{t("engineConfig.title")}</h2>
            <p className="text-[11px] text-theme-text-muted font-mono">/etc/docker/daemon.json</p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void loadConfig(true)}
            disabled={configLoading}
            icon={<RefreshIcon size="sm" className={configLoading ? "animate-spin" : ""} />}
          >
            {t("refresh")}
          </Button>
        </div>

        {configError && (
          <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs" role="alert">
            <span className="font-mono uppercase text-theme-status-error mr-2">{t(`errorKind.${configError.kind}`)}</span>
            <span className="text-theme-text-secondary break-words">{configError.message}</span>
          </div>
        )}

        {configLoading ? (
          <div className="flex items-center justify-center py-10">
            <LoadingSpinner size="md" label={t("loading")} />
          </div>
        ) : (
          <>
            <EngineConfigEditor
              value={config}
              disabled={saving || busy || !configLoaded}
              onChange={(next) => {
                useDockerEngineDraftStore.getState().setDraft(distro, {
                  text: next,
                  loaded: true,
                  dirty: true,
                });
                setSaved(false);
              }}
            />
            {hasDataRoot && (
              <p className="rounded-md border border-theme-status-warning/40 bg-theme-status-warning/10 px-3 py-2 text-xs text-theme-text-secondary">
                {t("engineConfig.dataRootWarning")}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2">
              {saved && <span className="mr-auto text-xs text-theme-status-success">{t("engineConfig.saved")}</span>}
              <Button variant="secondary" size="sm" disabled={!configLoaded || saving || busy} onClick={() => void saveConfig()} data-testid="docker-engine-config-save">
                {saving ? t("engineConfig.saving") : t("engineConfig.save")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={busy}
                onClick={() => {
                  setApplyText("");
                  setApplyError(null);
                  setApplyOpen(true);
                }}
                data-testid="docker-engine-config-apply"
              >
                {t("engineConfig.apply")}
              </Button>
            </div>
            <p className="text-[11px] text-theme-text-muted">{t("engineConfig.applyNote")}</p>
          </>
        )}
      </section>

      {/* Registry login */}
      <section className="module-card p-4 space-y-3">
        <h2 className="text-sm font-semibold text-theme-text-primary">{t("engineConfig.loginTitle")}</h2>
        <p className="text-[11px] text-theme-text-muted">{t("engineConfig.loginNote")}</p>
        {loginError && (
          <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs" role="alert">
            <span className="font-mono uppercase text-theme-status-error mr-2">{t(`errorKind.${loginError.kind}`)}</span>
            <span className="text-theme-text-secondary break-words">{loginError.message}</span>
          </div>
        )}
        {loginMessage && <p className="text-xs text-theme-status-success">{loginMessage}</p>}
        <div className="grid gap-3 sm:grid-cols-3">
          <Input size="sm" label={t("engineConfig.registry")} value={registry} placeholder="registry.example.com" onChange={(event) => setRegistry(event.target.value)} data-testid="docker-login-registry" />
          <Input size="sm" label={t("engineConfig.username")} value={username} onChange={(event) => setUsername(event.target.value)} data-testid="docker-login-username" />
          <Input
            size="sm"
            type="password"
            label={t("engineConfig.password")}
            value={password}
            autoComplete="off"
            onChange={(event) => setPassword(event.target.value)}
            data-testid="docker-login-password"
          />
        </div>
        <div className="flex justify-end">
          <Button
            variant="secondary"
            size="sm"
            disabled={loginBusy || !registry.trim() || !username.trim() || !password}
            onClick={() => void login()}
            data-testid="docker-login-submit"
          >
            {loginBusy ? t("engineConfig.loggingIn") : t("engineConfig.login")}
          </Button>
        </div>
      </section>

      {/* Disk usage */}
      <section className="module-card p-4 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-theme-text-primary">{t("disk.title")}</h2>
          <Button
            variant="ghost"
            size="sm"
            disabled={diskLoading}
            onClick={() => void loadDisk()}
            icon={<RefreshIcon size="sm" className={diskLoading ? "animate-spin" : ""} />}
            data-testid="docker-disk-refresh"
          >
            {t("disk.refresh")}
          </Button>
        </div>
        {diskError && (
          <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs" role="alert">
            <span className="font-mono uppercase text-theme-status-error mr-2">{t(`errorKind.${diskError.kind}`)}</span>
            <span className="text-theme-text-secondary break-words">{diskError.message}</span>
          </div>
        )}
        {diskLoading ? (
          <div className="flex items-center justify-center py-8">
            <LoadingSpinner size="md" label={t("loading")} />
          </div>
        ) : disk ? (
          <div className="space-y-2" data-testid="docker-disk-usage">
            {disk.entries.map((entry) => {
              const percent = disk.totalSize > 0 ? Math.round((entry.size / disk.totalSize) * 100) : 0;
              return (
                <div key={entry.kind} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-theme-text-secondary">{t(`disk.kind.${entry.kind}`)}</span>
                    <span className="font-mono text-theme-text-muted">
                      {formatSize(entry.size)} · {t("disk.reclaimable", { value: formatSize(entry.reclaimable) })}
                    </span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-theme-bg-tertiary">
                    <div className="h-full rounded-full bg-theme-accent-primary" style={{ width: `${percent}%` }} />
                  </div>
                </div>
              );
            })}
            <p className="pt-1 text-[11px] text-theme-text-muted">
              {t("disk.total", { size: formatSize(disk.totalSize), reclaimable: formatSize(disk.totalReclaimable) })}
            </p>
            <div className="grid gap-2 border-t border-theme-border-primary pt-3 sm:grid-cols-2" data-testid="docker-disk-cleanup">
              {CLEANUP_TARGETS.map((target) => {
                const state = cleanup[target];
                return (
                  <div
                    key={target}
                    className="flex min-w-0 flex-col gap-2 rounded-md border border-theme-border-primary bg-theme-bg-secondary/40 p-3"
                    data-testid={`docker-disk-cleanup-${target}`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-theme-text-primary">
                          {t(`diskCleanup.cards.${target}`)}
                        </p>
                        <p className="mt-1 text-[11px] leading-relaxed text-theme-text-muted">
                          {t(`diskCleanup.cards.${target}Hint`)}
                        </p>
                      </div>
                      <Button
                        variant="secondary"
                        size="sm"
                        className="shrink-0"
                        disabled={busy || !state.enabled}
                        onClick={() => {
                          setPrunePhrase("");
                          setPruneTarget(target);
                        }}
                        data-testid={`docker-disk-prune-${target}`}
                      >
                        {t("diskCleanup.prune")}
                      </Button>
                    </div>
                    <span className="font-mono text-[10px] text-theme-text-muted">{state.meta}</span>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <p className="text-xs text-theme-text-muted">{t("disk.empty")}</p>
        )}
      </section>

      {/* Apply / restart confirmation */}
      {applyOpen && (
        <Modal isOpen onClose={() => setApplyOpen(false)} size="lg" labelledBy="docker-engine-apply-title">
          <div className="p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h2 id="docker-engine-apply-title" className="text-sm font-semibold text-theme-text-primary">
                {t("engineConfig.applyTitle", { distro })}
              </h2>
              <IconButton icon={<CloseIcon size="sm" />} label={t("close")} variant="ghost" size="sm" onClick={() => setApplyOpen(false)} />
            </div>
            <div className="flex items-start gap-2 rounded-md border border-theme-status-warning/40 bg-theme-status-warning/10 px-3 py-2 text-xs text-theme-text-secondary">
              <WarningIcon size="sm" className="text-theme-status-warning shrink-0 mt-0.5" />
              <span>{t("engineConfig.applyWarning")}</span>
            </div>
            {runningContainers.length > 0 ? (
              <div className="space-y-1">
                <p className="text-xs text-theme-text-secondary">{t("engineConfig.applyContainers", { count: runningContainers.length })}</p>
                <div className="flex flex-wrap gap-1.5">
                  {runningContainers.map((container) => (
                    <span key={container.id} className="rounded border border-theme-border-secondary px-1.5 py-0.5 text-[10px] font-mono text-theme-text-muted">
                      {container.name}
                    </span>
                  ))}
                </div>
              </div>
            ) : (
              <p className="text-xs text-theme-text-muted">{t("engineConfig.applyNoContainers")}</p>
            )}
            {applyError && (
              <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs" role="alert">
                <span className="font-mono uppercase text-theme-status-error mr-2">{t(`errorKind.${applyError.kind}`)}</span>
                <span className="text-theme-text-secondary break-words">{applyError.message}</span>
              </div>
            )}
            <Input
              size="sm"
              label={t("engineConfig.typeDistro", { distro })}
              value={applyText}
              placeholder={distro}
              onChange={(event) => setApplyText(event.target.value)}
              data-testid="docker-engine-apply-confirm-input"
            />
            <div className="flex justify-end gap-2 border-t border-theme-border-primary pt-3">
              <Button variant="ghost" size="sm" onClick={() => setApplyOpen(false)} disabled={applying}>
                {t("close")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={applying || applyText.trim() !== distro}
                onClick={() => void applyRestart()}
                data-testid="docker-engine-apply-confirm"
              >
                {applying ? t("engineConfig.restarting") : t("engineConfig.confirmApply")}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {pruneTarget && (
        <Modal
          isOpen
          onClose={() => {
            setPruneTarget(null);
            setPrunePhrase("");
          }}
          size="lg"
          labelledBy="docker-disk-prune-confirm-title"
        >
          <div className="p-5 space-y-3" data-testid="docker-disk-prune-dialog">
            <div className="flex items-center justify-between gap-3">
              <h2 id="docker-disk-prune-confirm-title" className="text-sm font-semibold text-theme-text-primary">
                {t("diskCleanup.confirmTitle", { target: pruneLabel })}
              </h2>
              <IconButton
                icon={<CloseIcon size="sm" />}
                label={t("close")}
                variant="ghost"
                size="sm"
                onClick={() => {
                  setPruneTarget(null);
                  setPrunePhrase("");
                }}
              />
            </div>
            <p className="text-xs leading-relaxed text-theme-text-secondary">
              {t("diskCleanup.confirmMessage", { target: pruneLabel })}
            </p>
            <Input
              size="sm"
              label={t("diskCleanup.phrase")}
              value={prunePhrase}
              onChange={(event) => setPrunePhrase(event.target.value)}
              placeholder={t("diskCleanup.phrasePlaceholder", { phrase: prunePhraseValue })}
              data-testid="docker-disk-prune-phrase"
            />
            {prunePhrase.length > 0 && prunePhrase.trim() !== prunePhraseValue && (
              <p className="text-[11px] text-theme-status-error" role="alert">
                {t("diskCleanup.phraseMismatch")}
              </p>
            )}
            <div className="flex justify-end gap-2 border-t border-theme-border-primary pt-3">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setPruneTarget(null);
                  setPrunePhrase("");
                }}
              >
                {t("close")}
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={busy || prunePhrase.trim() !== prunePhraseValue}
                onClick={() => {
                  if (!pruneTarget) return;
                  const target = pruneTarget;
                  setPruneTarget(null);
                  setPrunePhrase("");
                  void prune(target);
                }}
                data-testid="docker-disk-prune-confirm"
              >
                {t("diskCleanup.confirm")}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

function formatSize(bytes: number): string {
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
