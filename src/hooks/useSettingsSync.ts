import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import type { AppSettings } from "../types/settings";
import { mergeSettings, useSettingsStore } from "../store/settingsStore";

/**
 * Follow settings saved in another window.
 *
 * Each Tauri window is its own webview with its own store, so the Docker window would
 * otherwise poll on whatever was configured when it opened: change the refresh interval in
 * Settings and an already-open Docker window ignores it. `settingsStore` broadcasts every
 * save; this applies it here.
 */
export function useSettingsSync(options?: { ensureLoad?: boolean }): void {
  const ensureLoad = options?.ensureLoad ?? false;

  useEffect(() => {
    if (!ensureLoad) return;
    const store = useSettingsStore.getState();
    if (!store.hasLoaded) void store.loadSettings();
  }, [ensureLoad]);

  useEffect(() => {
    const unlisten = listen<AppSettings>("settings-changed", (event) => {
      const next = event.payload;
      if (!next || typeof next !== "object") return;
      // Merge rather than replace: a payload from an older build may be missing keys this
      // window's defaults provide.
      useSettingsStore.setState({ settings: mergeSettings(next) });
    });
    return () => {
      void unlisten.then((fn) => fn()).catch(() => undefined);
    };
  }, []);
}
