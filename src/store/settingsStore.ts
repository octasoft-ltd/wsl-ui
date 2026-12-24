import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import type { AppSettings } from "../types/settings";
import { DEFAULT_SETTINGS } from "../types/settings";
import { logger, debug, info } from "../utils/logger";
import { usePreflightStore } from "./preflightStore";
import { registerSettingsReloader } from "./settingsSync";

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
  // Actions
  loadSettings: () => Promise<void>;
  saveSettings: (settings: AppSettings) => Promise<void>;
  updateSetting: <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => Promise<void>;
}

export const useSettingsStore = create<SettingsStore>((set, get) => ({
  settings: DEFAULT_SETTINGS,
  isLoading: false,
  isSaving: false,
  error: null,
  hasLoaded: false,

  loadSettings: async () => {
    debug("[SettingsStore] Loading settings");
    set({ isLoading: true, error: null });
    try {
      const loaded = await invoke<Partial<AppSettings>>("get_settings");
      // Merge with defaults to ensure new fields have values
      const settings = mergeSettings(loaded);
      info("[SettingsStore] Settings loaded successfully");
      debug(`[SettingsStore] Loaded locale: ${settings.locale ?? "(undefined, will use auto)"}`);
      set({ settings, isLoading: false, hasLoaded: true });
    } catch (error) {
      logger.error("Failed to load settings:", "SettingsStore", error);
      // Use defaults if loading fails
      set({ settings: DEFAULT_SETTINGS, isLoading: false, hasLoaded: true });
    }
  },

  saveSettings: async (settings: AppSettings) => {
    debug("[SettingsStore] Saving settings");
    set({ isSaving: true, error: null });

    // Capture old WSL path for comparison
    const oldWslPath = get().settings.executablePaths.wsl;

    try {
      await invoke("save_settings", { settings });
      info("[SettingsStore] Settings saved successfully");
      set({ settings, isSaving: false });
      broadcastSettings(settings);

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


}));

// Expose store for e2e testing
if (typeof window !== "undefined") {
  (window as unknown as { __settingsStore: typeof useSettingsStore }).__settingsStore =
    useSettingsStore;
}

registerSettingsReloader(() => useSettingsStore.getState().loadSettings());



