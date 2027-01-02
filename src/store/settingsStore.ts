import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import type { AppSettings } from "../types/settings";
import { DEFAULT_SETTINGS } from "../types/settings";
import { logger, debug, info } from "../utils/logger";
import { usePreflightStore } from "./preflightStore";
import { useDistroStore } from "./distroStore";
import { wslService } from "../services/wslService";
import { useNotificationStore } from "./notificationStore";
import { registerSettingsReloader } from "./settingsSync";
import type { Distribution } from "../types/distribution";
import i18n from "../i18n";

type KeepAliveTarget = Pick<Distribution, "name" | "id">;
type KeepAliveChoices = Pick<AppSettings, "keepAliveDistros" | "keepAliveDistroIds">;

// Only the latest read may publish its result. Protect both representations
// of switches changed while that read is in progress, even after they settle.
let activeRead: KeepAliveTarget[] | undefined;

export function sameKeepAliveTarget(a: KeepAliveTarget, b: KeepAliveTarget) {
  return a.name.toLowerCase() === b.name.toLowerCase()
    || (!!a.id && a.id.toLowerCase() === b.id?.toLowerCase());
}

function mergeKeepAliveChoices(
  base: Partial<KeepAliveChoices>, overrides: KeepAliveChoices, targets: KeepAliveTarget[],
): KeepAliveChoices {
  function merge(key: keyof KeepAliveChoices, field: keyof KeepAliveTarget) {
    const current = base[key] ?? [];
    if (!targets.length) return current;
    const keys = new Set(targets.map((target) => target[field]?.toLowerCase()));
    const matches = (value: string) => keys.has(value.toLowerCase());
    const previous = current.filter(matches);
    const next = overrides[key].filter(matches);
    if (previous.length === next.length && previous.every((value, index) => value === next[index])) return current;
    return [...current.filter((value) => !matches(value)), ...next];
  }
  return {
    keepAliveDistros: merge("keepAliveDistros", "name"),
    keepAliveDistroIds: merge("keepAliveDistroIds", "id"),
  };
}

function withDashboardChoices(settings: AppSettings, current: KeepAliveChoices): AppSettings {
  return {
    ...settings,
    keepAliveDistros: current.keepAliveDistros,
    keepAliveDistroIds: current.keepAliveDistroIds,
  };
}

/**
 * Merge whatever came back from the backend over the defaults. Nested groups are merged
 * one level deep so a settings file written by an older version — which cannot know about
 * keys added since — still yields a complete `AppSettings`.
 */
export function mergeSettings(loaded: Partial<AppSettings> | null | undefined): AppSettings {
  const source = loaded || {};
  return {
    ...DEFAULT_SETTINGS,
    ...source,
    pollingIntervals: {
      ...DEFAULT_SETTINGS.pollingIntervals,
      ...(source.pollingIntervals || {}),
    },
    wslTimeouts: {
      ...DEFAULT_SETTINGS.wslTimeouts,
      ...(source.wslTimeouts || {}),
    },
    executablePaths: {
      ...DEFAULT_SETTINGS.executablePaths,
      ...(source.executablePaths || {}),
    },
    distributionSources: {
      ...DEFAULT_SETTINGS.distributionSources,
      ...(source.distributionSources || {}),
    },
    // Backend serializes Option<String>=None as null, which the spread
    // above would let override the "" default and feed a null into the
    // controlled Settings input (GH #138)
    defaultInstallBasePath: source.defaultInstallBasePath ?? DEFAULT_SETTINGS.defaultInstallBasePath,
  };
}

/**
 * Windows are separate webviews with separate stores, so saving settings here is invisible
 * to an already-open Docker window until something tells it. The refresh interval is such a
 * setting; a change in Settings would otherwise sit unused until the window was reopened.
 * Windows without the event API (unit tests) keep the settings they loaded.
 */
function broadcastSettings(settings: AppSettings): void {
  try {
    const pending = emit("settings-changed", settings);
    if (pending && typeof pending.catch === "function") pending.catch(() => undefined);
  } catch {
    // Not a Tauri context.
  }
}

interface SettingsStore {
  settings: AppSettings;
  isLoading: boolean;
  isSaving: boolean;
  error: string | null;
  /** True after loadSettings has completed at least once */
  hasLoaded: boolean;
  /** Distros whose keep-alive toggle request is in flight */
  keepAlivePending: KeepAliveTarget[];

  // Actions
  loadSettings: () => Promise<void>;
  saveSettings: (settings: AppSettings) => Promise<void>;
  updateSetting: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => Promise<void>;
  /** Toggle "Keep running" for a distribution and persist the choice */
  setKeepAliveDistro: (name: string, id: string | undefined, enabled: boolean) => Promise<void>;
}

export const useSettingsStore = create<SettingsStore>((set, get) => ({
  settings: DEFAULT_SETTINGS,
  isLoading: false,
  isSaving: false,
  error: null,
  hasLoaded: false,
  keepAlivePending: [],

  loadSettings: async () => {
    debug("[SettingsStore] Loading settings");
    const protectedTargets = [...get().keepAlivePending];
    activeRead = protectedTargets;
    set({ isLoading: true, error: null });
    try {
      const loaded = await invoke<Partial<AppSettings>>("get_settings");
      if (activeRead !== protectedTargets) return;
      // Merge with defaults to ensure new fields have values
      const settings: AppSettings = {
        ...mergeSettings(loaded),
        ...mergeKeepAliveChoices(loaded, get().settings, protectedTargets),
      };
      info("[SettingsStore] Settings loaded successfully");
      debug(`[SettingsStore] Loaded locale: ${settings.locale ?? "(undefined, will use auto)"}`);
      set({ settings, isLoading: false, hasLoaded: true });
    } catch (error) {
      if (activeRead !== protectedTargets) return;
      logger.error("Failed to load settings:", "SettingsStore", error);
      // The initial state already contains defaults. Preserve known settings on reload.
      set({ isLoading: false, hasLoaded: true });
    } finally {
      if (activeRead === protectedTargets) activeRead = undefined;
    }
  },

  saveSettings: async (settings: AppSettings) => {
    debug("[SettingsStore] Saving settings");
    set({ isSaving: true, error: null });

    // Capture old WSL path for comparison
    const oldWslPath = get().settings.executablePaths.wsl;

    try {
      const settingsToSave = withDashboardChoices(settings, get().settings);
      await invoke("save_settings", { settings: settingsToSave });
      info("[SettingsStore] Settings saved successfully");
      // Only the dashboard toggle (or a rename/delete) owns these choices.
      set((state) => ({
        settings: withDashboardChoices(settings, state.settings),
        isSaving: false,
      }));
      broadcastSettings(settingsToSave);

      // Auto-recheck preflight if WSL executable path changed
      const newWslPath = settings.executablePaths.wsl;
      if (oldWslPath !== newWslPath) {
        info("[SettingsStore] WSL path changed, triggering preflight recheck");
        usePreflightStore.getState().checkPreflight();
      }
    } catch (error) {
      logger.error("Failed to save settings:", "SettingsStore", error);
      set({
        error: error instanceof Error ? error.message : "Failed to save settings",
        isSaving: false,
      });
    }
  },

  updateSetting: async <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    debug(`[SettingsStore] Updating setting: ${key}`);
    const currentSettings = get().settings;
    const newSettings = { ...currentSettings, [key]: value };
    await get().saveSettings(newSettings);
  },

  setKeepAliveDistro: async (name, id, enabled) => {
    const target = { name, id };
    if (get().keepAlivePending.some((pending) => sameKeepAliveTarget(pending, target))) return;
    activeRead?.push(target);
    set((state) => ({ keepAlivePending: [...state.keepAlivePending, target] }));

    const syncChoice = (choices: KeepAliveChoices, targets: KeepAliveTarget[]) => {
      set(({ settings }) => ({ settings: { ...settings, ...mergeKeepAliveChoices(settings, choices, targets) } }));
    };
    try {
      let failure: string | undefined;
      let recovery: Promise<KeepAliveChoices | undefined> | undefined;
      try {
        await wslService.setKeepAliveDistro(name, id, enabled);
        if (!id) throw new Error(`Could not verify the registration of '${name}'.`);
        // A successful write pins the choice to this ID and retires the old name.
        syncChoice({ keepAliveDistros: [], keepAliveDistroIds: enabled ? [id] : [] }, [target]);
      } catch (error) {
        logger.error(`Failed to set keep-alive for ${name}:`, "SettingsStore", error);
        failure = error instanceof Error ? error.message : String(error);
        recovery = invoke<KeepAliveChoices>("get_settings").catch((readError) => {
          logger.error(`Could not verify keep-alive for ${name}:`, "SettingsStore", readError);
          return undefined;
        });
      }

      // A stale card can be the reason the command failed. Refresh even if
      // automatic polling is off, and reconcile only the affected registration.
      const [saved] = await Promise.all([recovery, useDistroStore.getState().fetchDistros(true)]);
      const inventory = useDistroStore.getState();
      if (saved) {
        const current = inventory.distributions.filter((d) => sameKeepAliveTarget(target, d));
        activeRead?.push(...current);
        syncChoice(saved, [target, ...current]);
      }
      if (failure !== undefined) {
        set({ error: failure });
        // An identical inventory failure already has a banner with timeout guidance.
        if (inventory.error !== failure) {
          useNotificationStore.getState().addNotification({
            type: "error",
            title: i18n.t("dashboard:card.keepAlive"),
            message: failure,
          });
        }
      }
    } finally {
      set((state) => ({
        keepAlivePending: state.keepAlivePending.filter((pending) => pending !== target),
      }));
    }
  },
}));

// Expose store for e2e testing
if (typeof window !== "undefined") {
  (window as unknown as { __settingsStore: typeof useSettingsStore }).__settingsStore =
    useSettingsStore;
}

registerSettingsReloader(async (change) => {
  if (!change) return useSettingsStore.getState().loadSettings();
  activeRead?.push(change);
  if (change.kind !== "verify") {
    // Mirror the completed operation if the authoritative read below fails.
    // A rename preserves the GUID and pins any legacy choice to it.
    useSettingsStore.setState(({ settings }) => {
      const names = settings.keepAliveDistros.filter((name) => name.toLowerCase() !== change.name.toLowerCase());
      let ids = settings.keepAliveDistroIds;
      const matches = (id: string) => id.toLowerCase() === change.id?.toLowerCase();
      if (change.kind === "delete") {
        ids = ids.filter((id) => !matches(id));
      } else if (change.kind === "rename" && names.length < settings.keepAliveDistros.length && !ids.some(matches)) {
        ids = [...ids, change.id];
      }
      return { settings: { ...settings, keepAliveDistros: names, keepAliveDistroIds: ids } };
    });
  }
  // A rename or deletion cannot own a settings edit or a different switch.
  const saved = await invoke<KeepAliveChoices>("get_settings");
  activeRead?.push(change);
  useSettingsStore.setState(({ settings, keepAlivePending }) => {
    if (keepAlivePending.some((target) => sameKeepAliveTarget(target, change))) return {};
    return { settings: { ...settings, ...mergeKeepAliveChoices(settings, saved, [change]) } };
  });
});



