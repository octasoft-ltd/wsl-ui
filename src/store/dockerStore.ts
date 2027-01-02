/**
 * Docker page state: one distro is active at a time; every refresh reloads the
 * engine status and the four resource lists together so the tabs never show
 * data from different points in time.
 *
 * Mutating actions take the target distro explicitly. This guarantees a
 * confirmation dialog that was opened against distro A can never delete or
 * prune resources in distro B after the selection changed.
 */

import { create } from "zustand";
import { dockerService, normalizeDockerError } from "../services/dockerService";
import i18n from "../i18n";
import { useNotificationStore } from "./notificationStore";
import type {
  ComposeActionName,
  ComposeTool,
  ContainerActionName,
  ContainerCreateSpec,
  ContainerUpdateSpec,
  DockerContainer,
  DockerEngine,
  DockerError,
  DockerImage,
  DockerNetwork,
  DockerSnapshotScope,
  DockerVolume,
  EnvSpec,
  NetworkCreateSpec,
} from "../types/docker";

export type DockerTab = "containers" | "images" | "volumes" | "networks" | "stacks" | "engine";

export interface DockerStore {
  distro: string | null;
  engine: DockerEngine | null;
  tab: DockerTab;
  containers: DockerContainer[];
  images: DockerImage[];
  volumes: DockerVolume[];
  networks: DockerNetwork[];
  compose: ComposeTool;
  /**
   * Compose projects that have a saved file, including ones never started.
   * Container labels alone would make a fresh stack disappear before `up`.
   */
  composeProjects: string[];
  loading: boolean;
  error: DockerError | null;
  /** Where the current error came from; silent refreshes only clear refresh errors. */
  errorOrigin: "refresh" | "action" | null;
  /**
   * Resource lists the last snapshot could not read. The snapshot still carries
   * the lists that did work, so the page shows them with a warning naming the
   * tab that is incomplete instead of failing the whole refresh.
   */
  snapshotErrors: DockerError[];
  /** Key of the action currently running (e.g. `container:stop:<id>`). */
  pendingAction: string | null;
  /** Internal owner id of the running action; guards against key collisions. */
  pendingOwner: number;
  /** Internal token of the refresh currently in flight (0 when idle). */
  refreshInFlightToken: number;

  setTab: (tab: DockerTab) => void;
  selectDistro: (distro: string | null) => void;
  /**
   * Reload the snapshot. `silent` skips the `loading` flag so a periodic
   * background refresh never disables the page's buttons or shows a spinner,
   * and it never supersedes a refresh that is already running.
   */
  refresh: (options?: { silent?: boolean; scope?: DockerSnapshotScope }) => Promise<void>;
  clearError: () => void;

  containerAction: (distro: string, id: string, action: ContainerActionName) => Promise<boolean>;
  /** One-shot write, so it takes the page lock like the other actions. */
  createContainer: (distro: string, spec: ContainerCreateSpec) => Promise<boolean>;
  updateContainer: (distro: string, id: string, spec: ContainerUpdateSpec) => Promise<boolean>;
  renameContainer: (distro: string, id: string, name: string) => Promise<boolean>;
  createVolume: (
    distro: string,
    name: string,
    driver?: string | null,
    opts?: EnvSpec[],
  ) => Promise<boolean>;
  createNetwork: (distro: string, spec: NetworkCreateSpec) => Promise<boolean>;
  pruneSystem: (distro: string, all: boolean, volumes: boolean) => Promise<boolean>;
  composeAction: (
    distro: string,
    project: string,
    action: ComposeActionName,
    legacy: boolean,
    removeVolumes?: boolean,
  ) => Promise<boolean>;
  composeSave: (distro: string, project: string, content: string, legacy: boolean) => Promise<boolean>;
  composeDelete: (distro: string, project: string) => Promise<boolean>;
  containerBatchAction: (
    distro: string,
    ids: string[],
    action: ContainerActionName,
  ) => Promise<{ succeeded: number; failed: number } | null>;
  removeImage: (distro: string, id: string, force?: boolean) => Promise<boolean>;
  pruneImages: (distro: string) => Promise<boolean>;
  removeVolume: (distro: string, name: string) => Promise<boolean>;
  pruneVolumes: (distro: string) => Promise<boolean>;
  removeNetwork: (distro: string, id: string) => Promise<boolean>;
}

/** Guards against out-of-order responses when the distro changes mid-load. */
let loadToken = 0;
/** Unique owner id per action run: a finishing action only clears its own flag. */
let actionOwnerSeq = 0;

function emptyResources() {
  return {
    containers: [] as DockerContainer[],
    images: [] as DockerImage[],
    volumes: [] as DockerVolume[],
    networks: [] as DockerNetwork[],
    // Compose files live on disk, but until a snapshot answers there is nothing
    // to list.
    composeProjects: [] as string[],
  };
}

const NO_COMPOSE: ComposeTool = { available: false, legacy: false, version: null };

export const useDockerStore = create<DockerStore>((set, get) => {
  /** Clear `pendingAction` only when the running action is still `owner`. */
  const settleAction = (owner: number) =>
    set((state) =>
      state.pendingOwner === owner ? { pendingAction: null, pendingOwner: 0 } : {},
    );

  const perform = async (
    key: string,
    targetDistro: string,
    run: (distro: string) => Promise<void>,
  ): Promise<boolean> => {
    // Refuse when the active distro changed since the action was prepared.
    if (!targetDistro || get().distro !== targetDistro || get().pendingAction) {
      return false;
    }

    const owner = ++actionOwnerSeq;
    set({ pendingAction: key, pendingOwner: owner, error: null, errorOrigin: null });
    try {
      await run(targetDistro);
    } catch (raw) {
      if (get().distro === targetDistro) {
        set({ error: normalizeDockerError(raw), errorOrigin: "action" });
      }
      settleAction(owner);
      return false;
    }

    if (get().distro === targetDistro) {
      await get().refresh();
    }
    settleAction(owner);
    return true;
  };

  return {
    distro: null,
    engine: null,
    tab: "containers",
    ...emptyResources(),
    compose: NO_COMPOSE,
    loading: false,
    error: null,
    errorOrigin: null,
    snapshotErrors: [],
    pendingAction: null,
    pendingOwner: 0,
    refreshInFlightToken: 0,

    setTab: (tab) => set({ tab }),
    clearError: () => set({ error: null, errorOrigin: null }),

    selectDistro: (distro) => {
      // Selecting the distro that is already active must not wipe its state:
      // the Docker window re-applies its initial target and a same-distro
      // reset would cancel the in-flight refresh without starting a new one.
      if (get().distro === distro) return;
      loadToken += 1;
      set({
        distro,
        engine: null,
        ...emptyResources(),
        compose: NO_COMPOSE,
        error: null,
        errorOrigin: null,
        snapshotErrors: [],
        loading: false,
        // An action bound to the previous distro can no longer apply to this
        // selection, so it must not block actions on the new one.
        pendingAction: null,
        pendingOwner: 0,
        // The in-flight refresh belonged to the previous distro; the new one
        // starts its own immediately.
        refreshInFlightToken: 0,
      });
    },

    refresh: async (options) => {
      const distro = get().distro;
      if (!distro) return;
      const silent = options?.silent === true;
      const scope: DockerSnapshotScope = options?.scope ?? "all";
      // A background refresh never supersedes one that is already running:
      // bumping the token would discard the in-flight result, and if snapshots
      // take longer than the timer interval no refresh would ever complete.
      // This guard is shared by the timer, focus and visibility refreshes.
      if (silent && get().refreshInFlightToken !== 0) return;
      const token = ++loadToken;
      set({ refreshInFlightToken: token });
      if (!silent) {
        set({ loading: true, error: null, errorOrigin: null });
      }

      try {
        const snapshot =
          scope === "all"
            ? await dockerService.snapshot(distro)
            : await dockerService.snapshot(distro, scope);
        if (token !== loadToken) return;

        if (!snapshot.engine.available) {
          set((state) => ({
            engine: snapshot.engine,
            ...emptyResources(),
            // Compose detection and the list of saved files come from the
            // filesystem, printed before the engine is queried, so they stay
            // correct — and the definitions stay editable — with a stopped daemon.
            compose: snapshot.compose ?? NO_COMPOSE,
            composeProjects: snapshot.composeProjects ?? [],
            snapshotErrors: [],
            loading: false,
            // A silent success clears only stale refresh errors, never an
            // action error the user has not seen yet.
            ...(silent && state.errorOrigin === "refresh"
              ? { error: null, errorOrigin: null }
              : {}),
          }));
          return;
        }

        const snapshotErrors = snapshot.errors ?? [];
        set((state) => ({
          engine: snapshot.engine,
          // A scoped poll only owns the list(s) it asked for; everything else
          // keeps its last authoritative value (the backend returns [] for
          // sections it deliberately skipped).
          containers:
            scope === "all" ||
            scope === "containers" ||
            scope === "networks" ||
            scope === "images" ||
            scope === "volumes"
              ? snapshot.containers
              : state.containers,
          images: scope === "all" || scope === "images" ? snapshot.images : state.images,
          volumes: scope === "all" || scope === "volumes" ? snapshot.volumes : state.volumes,
          networks: scope === "all" || scope === "networks" ? snapshot.networks : state.networks,
          compose: snapshot.compose ?? NO_COMPOSE,
          composeProjects: snapshot.composeProjects ?? [],
          snapshotErrors,
          loading: false,
          ...(silent && state.errorOrigin === "refresh"
            ? { error: null, errorOrigin: null }
            : {}),
        }));
      } catch (raw) {
        if (token !== loadToken) return;
        const error = normalizeDockerError(raw);
        set((state) => ({
          loading: false,
          error,
          errorOrigin: "refresh",
          // The whole snapshot failed; per-list warnings would be stale.
          snapshotErrors: [],
          // Keep the unavailable panel meaningful even when the snapshot call
          // itself fails instead of returning `available: false`.
          engine: state.engine ?? { distro, available: false, serverVersion: null, error },
        }));
      } finally {
        // Only the refresh that still owns the in-flight slot releases it; a
        // superseded one leaves the newer token in place.
        if (get().refreshInFlightToken === token) {
          set({ refreshInFlightToken: 0 });
        }
      }
    },

    containerAction: (distro, id, action) =>
      perform(`container:${action}:${id}`, distro, (target) =>
        dockerService.containerAction(target, id, action),
      ),

    createContainer: (distro, spec) =>
      perform("container:create", distro, (target) =>
        dockerService.createContainer(target, spec).then(() => undefined),
      ),

    updateContainer: (distro, id, spec) =>
      perform(`container:update:${id}`, distro, (target) =>
        dockerService.updateContainer(target, id, spec),
      ),

    renameContainer: (distro, id, name) =>
      perform(`container:rename:${id}`, distro, (target) =>
        dockerService.renameContainer(target, id, name),
      ),

    createVolume: (distro, name, driver = null, opts = []) =>
      perform("volume:create", distro, (target) =>
        dockerService.createVolume(target, name, driver, opts).then(() => undefined),
      ),

    createNetwork: (distro, spec) =>
      perform("network:create", distro, (target) =>
        dockerService.createNetwork(target, spec).then(() => undefined),
      ),

    pruneSystem: (distro, all, volumes) =>
      perform("system:prune", distro, async (target) => {
        const output = await dockerService.pruneSystem(target, all, volumes);
        useNotificationStore.getState().addNotification({
          type: "success",
          title: i18n.t("docker:prune.systemDone"),
          message: output.trim() || i18n.t("docker:prune.nothing"),
        });
      }),

    composeAction: (distro, project, action, legacy, removeVolumes = false) =>
      perform(`compose:${action}:${project}`, distro, (target) =>
        dockerService
          .composeAction(target, project, action, legacy, removeVolumes)
          .then(() => undefined),
      ),

    composeSave: (distro, project, content, legacy) =>
      perform(`compose:save:${project}`, distro, (target) =>
        dockerService.composeSave(target, project, content, legacy),
      ),

    composeDelete: (distro, project) =>
      perform(`compose:delete:${project}`, distro, (target) =>
        dockerService.composeDelete(target, project),
      ),

    containerBatchAction: async (distro, ids, action) => {
      if (!distro || get().distro !== distro || get().pendingAction || ids.length === 0) {
        return null;
      }
      const owner = ++actionOwnerSeq;
      set({
        pendingAction: `container:batch:${action}`,
        pendingOwner: owner,
        error: null,
        errorOrigin: null,
      });
      let succeeded = 0;
      let failed = 0;
      try {
        // The backend has one task/action slot per distribution, so run the
        // targets one at a time and keep going after an individual failure.
        for (const id of ids) {
          try {
            await dockerService.containerAction(distro, id, action);
            succeeded += 1;
          } catch {
            failed += 1;
          }
        }
        if (get().distro === distro) await get().refresh();
      } finally {
        settleAction(owner);
      }
      return { succeeded, failed };
    },

    removeImage: (distro, id, force = false) =>
      perform(`image:remove:${id}`, distro, (target) => dockerService.removeImage(target, id, force)),

    pruneImages: (distro) =>
      perform("image:prune", distro, async (target) => {
        const output = await dockerService.pruneImages(target);
        useNotificationStore.getState().addNotification({
          type: "success",
          title: i18n.t("docker:prune.imagesDone"),
          message: output.trim() || i18n.t("docker:prune.nothing"),
        });
      }),

    removeVolume: (distro, name) =>
      perform(`volume:remove:${name}`, distro, (target) =>
        dockerService.removeVolume(target, name),
      ),

    pruneVolumes: (distro) =>
      perform("volume:prune", distro, async (target) => {
        const output = await dockerService.pruneVolumes(target);
        useNotificationStore.getState().addNotification({
          type: "success",
          title: i18n.t("docker:prune.volumesDone"),
          message: output.trim() || i18n.t("docker:prune.nothing"),
        });
      }),

    removeNetwork: (distro, id) =>
      perform(`network:remove:${id}`, distro, (target) =>
        dockerService.removeNetwork(target, id),
      ),
  };
});
