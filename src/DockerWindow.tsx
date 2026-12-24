/**
 * Root component of the standalone Docker window (label `docker`).
 * The window opens with the distro picked on a card; while it is open, clicking
 * another card's Docker button emits `docker-select-distro`.
 */

import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { DockerPage } from "./components/DockerPage";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { distroListIntervalMs } from "./components/dockerRefresh";
import { useLocaleSync } from "./hooks/useLocaleSync";
import { useSettingsSync } from "./hooks/useSettingsSync";
import { dockerService } from "./services/dockerService";
import { useDistroStore } from "./store/distroStore";
import { useDockerStore } from "./store/dockerStore";
import { useSettingsStore } from "./store/settingsStore";

export function DockerWindow() {
  useLocaleSync({ ensureSettings: true });
  // The refresh cadences below come from Settings → Polling, and this window outlives the
  // moment they were last saved: without following the broadcast, an open Docker window
  // would keep the intervals it read when it opened.
  useSettingsSync();
  const fetchDistros = useDistroStore((s) => s.fetchDistros);
  const distroIntervalMs = distroListIntervalMs(
    useSettingsStore((s) => s.settings.pollingIntervals.distros),
    useSettingsStore((s) => s.settings.pollingEnabled),
  );

  // This window does not render App, so keep its distro list fresh itself.
  // The tick only runs while polling is on and the window is visible (a hidden
  // window still gets `distro-state-changed` events, and the card-selection handler
  // refreshes the list before applying a distro anyway).
  useEffect(() => {
    const refresh = () => void fetchDistros(true);
    refresh();
    const timer =
      distroIntervalMs === null
        ? null
        : window.setInterval(() => {
            if (document.visibilityState === "visible") refresh();
          }, distroIntervalMs);
    window.addEventListener("focus", refresh);
    // `visibilitychange` fires on both hide and show; only the show direction
    // needs an immediate list refresh.
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    const unlisten = listen("distro-state-changed", refresh);
    return () => {
      if (timer !== null) window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      void unlisten.then((fn) => fn());
    };
  }, [fetchDistros, distroIntervalMs]);

  useEffect(() => {
    let disposed = false;
    let selectionSeq = 0;

    const applyInitial = (distro: string | null | undefined) => {
      if (!disposed && distro) {
        useDockerStore.getState().selectDistro(distro);
      }
    };

    const selectForCard = async (target: string) => {
      if (disposed) return;

      // Every request — including one for the distro already shown — takes a
      // new sequence number so it can cancel older pending selections.
      const seq = ++selectionSeq;

      // Already showing this distro: the main window only wants to raise us.
      if (useDockerStore.getState().distro === target) return;

      // Refresh the list first so the selection is applied against current
      // state (covers a distro started moments ago in the main window).
      try {
        await useDistroStore.getState().fetchDistros(true);
      } catch {
        // Select anyway; DockerPage shows the distro state it has.
      }
      if (disposed || seq !== selectionSeq) return;
      if (useDockerStore.getState().distro === target) return;
      useDockerStore.getState().selectDistro(target);
    };

    // Subscribe before asking for the initial target so a click that lands
    // while the webview is still loading cannot be missed.
    let receivedSelection = false;
    const unlisten = listen<string>("docker-select-distro", (event) => {
      const target = event.payload;
      if (!target) return;
      receivedSelection = true;
      void selectForCard(target);
    });
    void dockerService
      .windowTarget()
      .then((target) => {
        // A selection event that arrived first is newer than the initial target.
        if (!receivedSelection) applyInitial(target);
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      void unlisten.then((fn) => fn());
    };
  }, []);

  return (
    <ErrorBoundary>
      <div className="flex h-screen flex-col bg-theme-bg-primary text-theme-text-primary">
        <DockerPage />
      </div>
    </ErrorBoundary>
  );
}