import { useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { usePollingStore } from "../store/pollingStore";
import { useHealthStore } from "../store/healthStore";
import { useSettingsStore } from "../store/settingsStore";
import { usePreflightStore } from "../store/preflightStore";
import { useDistroStore } from "../store/distroStore";
import { useConfigPendingStore } from "../store/configPendingStore";
import { logger } from "../utils/logger";

/**
 * Hook to manage polling lifecycle with visibility detection.
 * Should be called once at the app root level (App.tsx).
 *
 * Features:
 * - Starts polling once the app is focused and WSL is ready
 * - Pauses when window loses focus (minimized to tray, etc.)
 * - Resumes when window gains focus
 * - Syncs polling intervals from settings
 * - Fetches WSL version once on mount
 */
export function usePolling() {
  const [focused, setFocused] = useState(false);
  const fetchVersion = useHealthStore((state) => state.fetchVersion);
  const pollingIntervals = useSettingsStore((state) => state.settings.pollingIntervals);
  const pollingEnabled = useSettingsStore((state) => state.settings.pollingEnabled);
  const wslReady = usePreflightStore((state) => state.isReady);
  const compactingDistro = useDistroStore((state) => state.compactingDistro);

  // Both polling loops obey the same gates. Finishing compaction in the tray
  // must not resume background work until the user returns.
  const enabled = pollingEnabled && wslReady;
  const active = focused && !compactingDistro;
  useEffect(() => {
    const manager = usePollingStore.getState();
    if (!enabled) {
      if (manager.isRunning) manager.stop();
      return;
    }
    if (!active) {
      manager.pause();
      return;
    }
    if (manager.isRunning) manager.resume();
    else manager.start();

    const pending = useConfigPendingStore.getState();
    pending.startPolling();
    return pending.stopPolling;
  }, [enabled, active]);

  useEffect(() => () => usePollingStore.getState().stop(), []);

  // Fetch version info once when WSL becomes ready
  const versionFetched = useRef(false);
  useEffect(() => {
    if (wslReady && !versionFetched.current) {
      versionFetched.current = true;
      logger.info("WSL ready, fetching version info", "usePolling");
      fetchVersion();
    }
  }, [wslReady, fetchVersion]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let receivedEvent = false;

    async function observeFocus() {
      try {
        const appWindow = getCurrentWindow();
        const remove = await appWindow.onFocusChanged(({ payload }) => {
          receivedEvent = true;
          if (!disposed) setFocused(payload);
        });
        if (disposed) {
          remove();
          return;
        }
        unlisten = remove;
        // A focus event during the query is newer than its snapshot.
        const initial = await appWindow.isFocused().catch(() => !document.hidden);
        if (!disposed && !receivedEvent) setFocused(initial);
      } catch {
        if (disposed) return;
        unlisten?.();
        const syncVisibility = () => setFocused(!document.hidden);
        document.addEventListener("visibilitychange", syncVisibility);
        unlisten = () => document.removeEventListener("visibilitychange", syncVisibility);
        syncVisibility();
      }
    }
    void observeFocus();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // Sync settings with polling intervals (only on settings change, not on every render)
  const intervalsRef = useRef(pollingIntervals);
  useEffect(() => {
    // Skip if intervals haven't changed
    if (
      intervalsRef.current.distros === pollingIntervals.distros &&
      intervalsRef.current.resources === pollingIntervals.resources &&
      intervalsRef.current.health === pollingIntervals.health
    ) {
      return;
    }
    intervalsRef.current = pollingIntervals;

    // Only update if different from current config
    const { config, updateInterval } = usePollingStore.getState();

    if (pollingIntervals.distros !== config.distros.defaultInterval) {
      updateInterval("distros", pollingIntervals.distros);
    }
    if (pollingIntervals.resources !== config.resources.defaultInterval) {
      updateInterval("resources", pollingIntervals.resources);
    }
    if (pollingIntervals.health !== config.health.defaultInterval) {
      updateInterval("health", pollingIntervals.health);
    }
  }, [pollingIntervals]);
}
