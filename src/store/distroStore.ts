import { create } from "zustand";
import { useMountStore } from "./mountStore";
import type { Distribution, WslStatus } from "../types/distribution";
import type { RdpDetectionResult } from "../types/rdp";
import { wslService } from "../services/wslService";
import { actionsService } from "../services/actionsService";
import { runStartupAction } from "./startupActions";
import { useNotificationStore } from "./notificationStore";
import { parseError, logError, formatError } from "../utils/errors";
import { logger, info, warn } from "../utils/logger";
import { reloadSettings, type RegistrationChange } from "./settingsSync";
import i18n from "../i18n";

/** Reload once after an operation that can migrate or remove a legacy choice. */
async function reloadSettingsAfterNameChange(change?: RegistrationChange) {
  try {
    await reloadSettings(change);
  } catch (error) {
    warn(`[distroStore] Failed to reload settings: ${error}`);
  }
}

/** Result of opening remote desktop */
export type RdpOpenResult = {
  success: boolean;
  type?: RdpDetectionResult["type"];
  error?: string;
};

interface DistroStore {
  distributions: Distribution[];
  isLoading: boolean;
  error: string | null;
  errorId: number;
  isTimeoutError: boolean;
  actionInProgress: string | null;
  compactingDistro: string | null;

  // Actions
  fetchDistros: (silent?: boolean, force?: boolean) => Promise<void>;
  startDistro: (name: string, id?: string) => Promise<void>;
  /** Stop a distro. Resolves true on success, false if the stop failed (error is set on the store). */
  stopDistro: (name: string) => Promise<boolean>;
  deleteDistro: (name: string, id: string | undefined) => Promise<void>;
  /** Shut down all WSL. Resolves true on success, false if the shutdown failed (error is set on the store). */
  shutdownAll: () => Promise<boolean>;
  forceKillWsl: () => Promise<void>;
  setDefault: (name: string) => Promise<void>;
  openTerminal: (name: string, id?: string) => Promise<void>;
  openRemoteDesktop: (name: string, id?: string) => Promise<RdpOpenResult>;
  openSystemTerminal: () => Promise<void>;
  openFileExplorer: (name: string) => Promise<void>;
  openIDE: (name: string) => Promise<void>;
  restartDistro: (name: string, id?: string) => Promise<void>;
  exportDistro: (name: string) => Promise<string | null>;
  importDistro: (name: string, installLocation: string) => Promise<string | null>;
  renameDistro: (
    id: string,
    newName: string,
    updateTerminalProfile: boolean,
    updateShortcut: boolean
  ) => Promise<string | null>;
  setActionInProgress: (action: string | null) => void;
  setCompactingDistro: (name: string | null) => void;
  clearError: (expectedErrorId?: number) => void;
  clearDistributions: () => void;

  // Computed
  getStatus: () => WslStatus;
}

// Request ID counter to track and invalidate stale requests
let currentFetchId = 0;

// Refresh diskSize values older than this. Disk usage drifts over time
// (compaction, writes inside the distro) but doesn't need polling at the
// 10s list cadence — a periodic refresh keeps the UI honest without
// spamming WSL.
export const DISK_SIZE_REFRESH_INTERVAL_MS = 5 * 60 * 1000;

// Helper to detect timeout errors from backend
const isTimeoutErrorMessage = (error: string): boolean => {
  return error.toLowerCase().includes("timed out") ||
         error.toLowerCase().includes("timeout") ||
         error.toLowerCase().includes("taking too long");
};

export const useDistroStore = create<DistroStore>((set, get) => ({
  distributions: [],
  isLoading: true, // Start as loading until first fetch completes
  error: null,
  errorId: 0,
  isTimeoutError: false,
  actionInProgress: null,
  compactingDistro: null,

  fetchDistros: async (silent?: boolean, force?: boolean) => {
    // Increment fetch ID to invalidate any pending background requests
    const fetchId = ++currentFetchId;

    if (!silent) set({ isLoading: true, error: null });
    try {
      const newDistributions = await wslService.listDistributions();

      // Check if this fetch is still valid (not superseded by a newer fetch)
      if (fetchId !== currentFetchId) {
        logger.debug("Ignoring stale fetch", "Store", fetchId, "current is", currentFetchId);
        // Still reset isLoading if this was a non-silent fetch to prevent stuck state
        if (!silent) {
          set({ isLoading: false });
        }
        return;
      }

      // A newly registered distro can reuse an old name. Neither cached
      // details nor the old registration's Keep running choice transfer.
      const existingDistros = get().distributions;
      const sameRegistration = (a: Distribution, b: Distribution) =>
        a.name === b.name && a.id === b.id;
      const distributions = newDistributions.map((newDistro) => {
        const existing = existingDistros.find((d) => sameRegistration(d, newDistro));
        if (existing) {
          return {
            ...newDistro,
            diskSize: existing.diskSize,
            diskSizeLastFetched: existing.diskSizeLastFetched,
            osInfo: existing.osInfo,
            metadata: existing.metadata,
          };
        }
        return newDistro;
      });

      // Always clear isLoading on success (even for silent fetches to clear initial loading state).
      // Also clear error/isTimeoutError: the polling backoff reads them after each
      // silent fetch, and a stale error from one transient timeout otherwise latches
      // the backoff at max interval for the whole session (GH #115)
      set({ distributions, isLoading: false, error: null, isTimeoutError: false });

      // Fetch disk sizes and OS info in background (don't block the UI).
      // Only fetch details that are not already cached to avoid flooding WSL
      // with commands on every 10-second poll cycle.
      // diskSize is refreshed if older than DISK_SIZE_REFRESH_INTERVAL_MS so
      // the displayed value stays accurate as the VHDX grows or is compacted.
      // When force=true (manual refresh button), bypass the staleness check
      // and refetch diskSize for all distros immediately.
      const now = Date.now();
      const distrosMissingDiskSize = distributions.filter((d) => {
        if (force) return true;
        if (d.diskSize === undefined) return true;
        if (d.diskSizeLastFetched === undefined) return true;
        return now - d.diskSizeLastFetched >= DISK_SIZE_REFRESH_INTERVAL_MS;
      });
      const distrosMissingOsInfo = distributions.filter(
        (d) => d.state === "Running" && !d.osInfo
      );

      if (distrosMissingDiskSize.length > 0 || distrosMissingOsInfo.length > 0) {
        logger.info(
          "Fetching missing details:",
          "Store",
          distrosMissingDiskSize.length,
          "disk sizes,",
          distrosMissingOsInfo.length,
          "OS infos"
        );
      }

      // Fetch disk sizes only for distributions that don't have one yet
      const diskSizePromises = distrosMissingDiskSize.map(async (distro) => {
        try {
          const diskSize = await wslService.getDistributionDiskSize(distro.name);

          // Only update if this fetch is still current and result is non-negative.
          // Negative values are error sentinels that shouldn't happen with real WSL
          // (Rust returns u64), so we don't cache them to allow a retry later.
          // Zero IS stored — it means "VHDX not found" and caching it prevents an
          // infinite refetch loop for distros with non-standard install paths.
          if (fetchId === currentFetchId && diskSize >= 0) {
            const fetchedAt = Date.now();
            set((state) => {
              const distroExists = state.distributions.some((d) => d.name === distro.name);
              if (!distroExists) {
                return state; // No change
              }

              return {
                distributions: state.distributions.map((d) =>
                  d.name === distro.name
                    ? { ...d, diskSize, diskSizeLastFetched: fetchedAt }
                    : d
                ),
              };
            });
          }
        } catch (err) {
          logger.error("Failed to get disk size for", "Store", distro.name, ":", err);
        }
      });

      // Fetch OS info only for running distros that don't have it yet.
      // OS info (e.g. "Ubuntu 22.04 LTS") never changes for a distro, so
      // there is no need to re-fetch it on every poll cycle.
      const osInfoPromises = distrosMissingOsInfo.map(async (distro) => {
          try {
            const osInfo = await wslService.getDistributionOsInfo(distro.name, distro.id);

            // Only update if:
            // 1. This fetch is still current
            // 2. The distro still exists in the current state
            if (fetchId === currentFetchId) {
              set((state) => {
                // Double-check the distro still exists
                const distroExists = state.distributions.some((d) => d.name === distro.name);
                if (!distroExists) {
                  return state; // No change
                }

                return {
                  distributions: state.distributions.map((d) =>
                    d.name === distro.name ? { ...d, osInfo } : d
                  ),
                };
              });
            }
          } catch (err) {
            logger.error("Failed to get OS info for", "Store", distro.name, ":", err);
          }
        });

      // Fetch metadata for all distros (single call, not per-distro)
      // Metadata is keyed by distro ID (GUID)
      const metadataPromise = (async () => {
        try {
          const allMetadata = await wslService.getAllDistroMetadata();

          // Only update if this fetch is still current
          if (fetchId === currentFetchId) {
            set((state) => ({
              distributions: state.distributions.map((d) => ({
                ...d,
                // Match metadata by distro ID (GUID)
                metadata: d.id ? allMetadata[d.id] : undefined,
              })),
            }));
          }
        } catch (err) {
          logger.error("Failed to get distro metadata:", "Store", err);
        }
      })();

      // Wait for all background requests to complete (but don't block the main fetch)
      Promise.all([...diskSizePromises, ...osInfoPromises, metadataPromise]).catch(() => {
        // Errors are already handled individually, this is just to prevent unhandled rejections
      });
    } catch (error) {
      // Only set error if this fetch is still current
      if (fetchId === currentFetchId) {
        const appError = parseError(error);
        logError(appError, "distroStore.fetchDistros");
        const errorMessage = formatError(appError);
        // Always clear isLoading on error (even for silent fetches to clear initial loading state)
        set({
          error: errorMessage, errorId: get().errorId + 1,
          isTimeoutError: isTimeoutErrorMessage(errorMessage),
          isLoading: false,
        });
      }
    }
  },

  startDistro: async (name: string, id?: string) => {
    set({ actionInProgress: `Starting ${name}...` });
    try {
      await wslService.startDistribution(name, id);
      await get().fetchDistros();

      // Execute startup actions (custom actions with runOnStartup enabled)
      try {
        const startupActions = await actionsService.getStartupActionsForDistro(name);
        if (startupActions.length > 0) {
          info(`[distroStore] Running ${startupActions.length} startup action(s) for ${name}`);
          set({ actionInProgress: `Running startup actions for ${name}...` });

          for (const action of startupActions) {
            await runStartupAction(action, name, id);
          }
        }
      } catch (startupError) {
        // Log but don't fail the start operation if startup actions fail
        warn(`[distroStore] Failed to run startup actions for ${name}: ${startupError}`);
      }
    } catch (error) {
      const appError = parseError(error);
      logError(appError, "distroStore.startDistro");
      const errorMessage = formatError(appError);
      set({
        error: errorMessage, errorId: get().errorId + 1,
        isTimeoutError: isTimeoutErrorMessage(errorMessage),
      });
    } finally {
      set({ actionInProgress: null });
    }
  },

  stopDistro: async (name: string) => {
    set({ actionInProgress: `Stopping ${name}...` });
    try {
      await wslService.stopDistribution(name);
      await get().fetchDistros();
      return true;
    } catch (error) {
      const appError = parseError(error);
      logError(appError, "distroStore.stopDistro");
      const errorMessage = formatError(appError);
      set({
        error: errorMessage, errorId: get().errorId + 1,
        isTimeoutError: isTimeoutErrorMessage(errorMessage),
      });
      return false;
    } finally {
      set({ actionInProgress: null });
    }
  },

  deleteDistro: async (name, id) => {
    // Only the registration from the confirmed card may be unregistered.
    const deletion = { kind: "delete", name, id } as const;
    set({ actionInProgress: `Deleting ${name}...` });
    try {
      await wslService.deleteDistribution(name, id);
      // Note: Backend now automatically deletes metadata when distribution is deleted
      await get().fetchDistros();
      await reloadSettingsAfterNameChange(deletion);
    } catch (error) {
      const appError = parseError(error);
      logError(appError, "distroStore.deleteDistro");
      // WSL can have completed unregistration before settings cleanup failed.
      await get().fetchDistros(true);
      const stillPresent = get().distributions.some((d) =>
        d.name.toLowerCase() === name.toLowerCase() || (!!id && d.id?.toLowerCase() === id.toLowerCase())
      );
      await reloadSettingsAfterNameChange(id && !stillPresent ? deletion : { kind: "verify", name, id });
      const message = formatError(appError);
      set({ error: message, errorId: get().errorId + 1, isTimeoutError: isTimeoutErrorMessage(message) });
    } finally {
      set({ actionInProgress: null });
    }
  },

  shutdownAll: async () => {
    set({ actionInProgress: "Shutting down WSL...", isTimeoutError: false });
    try {
      await wslService.shutdownAll();
      useMountStore.setState({ mountedDisks: [], trackedMounts: [] });
      await get().fetchDistros();
      return true;
    } catch (error) {
      const appError = parseError(error);
      logError(appError, "distroStore.shutdownAll");
      const errorMessage = formatError(appError);
      set({
        error: errorMessage, errorId: get().errorId + 1,
        isTimeoutError: isTimeoutErrorMessage(errorMessage),
      });
      return false;
    } finally {
      set({ actionInProgress: null });
    }
  },

  forceKillWsl: async () => {
    set({ actionInProgress: "Force shutting down WSL...", isTimeoutError: false, error: null });
    try {
      await wslService.forceKillWsl();
      useMountStore.setState({ mountedDisks: [], trackedMounts: [] });
      // Give WSL service time to fully shut down before fetching
      await new Promise((resolve) => setTimeout(resolve, 2000));
      // Fetch silently - don't propagate errors that might show duplicate timeout messages
      // After a force shutdown, WSL may need more time to stabilize
      try {
        await get().fetchDistros(true);
      } catch {
        // Ignore fetch errors after force shutdown - polling will catch up
        logger.info("Fetch after force shutdown failed, polling will retry", "Store");
      }
      // Ensure clean state after successful force shutdown
      set({ error: null, isTimeoutError: false });
    } catch (error) {
      const appError = parseError(error);
      logError(appError, "distroStore.forceKillWsl");
      set({ error: formatError(appError), errorId: get().errorId + 1 });
    } finally {
      set({ actionInProgress: null });
    }
  },

  setDefault: async (name: string) => {
    set({ actionInProgress: `Setting ${name} as default...` });
    try {
      await wslService.setDefaultDistribution(name);
      await get().fetchDistros();
    } catch (error) {
      const appError = parseError(error);
      logError(appError, "distroStore.setDefault");
      set({ error: formatError(appError), errorId: get().errorId + 1 });
    } finally {
      set({ actionInProgress: null });
    }
  },

  openTerminal: async (name: string, id?: string) => {
    set({ actionInProgress: `Opening terminal for ${name}...` });
    try {
      await wslService.openTerminal(name, id);
      // Opening terminal on a stopped distro starts it, so refresh silently after a delay
      setTimeout(() => {
        get().fetchDistros(true);
      }, 1000);
    } catch (error) {
      const appError = parseError(error);
      logError(appError, "distroStore.openTerminal");
      set({ error: formatError(appError), errorId: get().errorId + 1 });
    } finally {
      set({ actionInProgress: null });
    }
  },

  openRemoteDesktop: async (name: string, id?: string): Promise<RdpOpenResult> => {
    const distro = get().distributions.find(d => d.name === name);
    const wasRunning = distro?.state === "Running";

    set({ actionInProgress: `Connecting to ${name}...` });

    try {
      // 1. Start distro if needed
      if (!wasRunning) {
        set({ actionInProgress: `Starting ${name}...` });
        await wslService.startDistribution(name, id);
        // Wait for distro to be ready
        await new Promise(resolve => setTimeout(resolve, 2000));
      }

      // 2. Detect RDP availability
      set({ actionInProgress: "Detecting desktop environment..." });
      const detection = await wslService.detectRdp(name, id);

      // 3. Handle detection results
      if (detection.type === "port_conflict") {
        // Port is in use by another distro
        const port = detection.port ?? 3390;
        useNotificationStore.getState().addNotification({
          type: "error",
          title: "RDP Port Conflict",
          message: `Port ${port} is already in use by another WSL distro. Configure a unique port in /etc/xrdp/xrdp.ini for each distro.`,
        });
        return {
          success: false,
          type: "port_conflict",
          error: `Port ${port} is already in use by another distro`,
        };
      }

      if (detection.type === "none") {
        return {
          success: false,
          type: "none",
          error: "No desktop environment detected. You'll need to set up xrdp first.",
        };
      }

      // 4. Check WSL config timeouts
      const configStatus = await wslService.checkWslConfigTimeouts();

      // 5. Open terminal for keep-alive if timeouts not configured
      if (!configStatus.timeoutsConfigured) {
        const message = [
          "This terminal keeps your WSL distro running during the RDP session.",
          "To avoid this, see: https://wsl-ui.octasoft.co.uk/docs/troubleshooting#issue-9-rdp-session-disconnects-immediately"
        ].join("\n");
        await wslService.openTerminalWithMessage(name, id, message);
        // Brief delay to let terminal launch before RDP, so RDP gets focus
        await new Promise(resolve => setTimeout(resolve, 500));
      }

      // 6. Launch RDP (opens last so it gets focus)
      set({ actionInProgress: "Opening Remote Desktop..." });
      await wslService.openRdp(detection.port ?? 3389);

      // Refresh distro list
      setTimeout(() => {
        get().fetchDistros(true);
      }, 1000);

      return { success: true, type: detection.type };
    } catch (error) {
      const appError = parseError(error);
      logError(appError, "distroStore.openRemoteDesktop");
      set({ error: formatError(appError), errorId: get().errorId + 1 });
      return {
        success: false,
        error: formatError(appError),
      };
    } finally {
      set({ actionInProgress: null });
    }
  },

  openSystemTerminal: async () => {
    set({ actionInProgress: "Opening system terminal..." });
    try {
      await wslService.openSystemTerminal();
    } catch (error) {
      const appError = parseError(error);
      logError(appError, "distroStore.openSystemTerminal");
      set({ error: formatError(appError), errorId: get().errorId + 1 });
    } finally {
      set({ actionInProgress: null });
    }
  },

  openFileExplorer: async (name: string) => {
    set({ actionInProgress: `Opening file explorer for ${name}...` });
    try {
      await wslService.openFileExplorer(name);
      // Opening file explorer on a stopped distro starts it, so refresh silently after a delay
      setTimeout(() => {
        get().fetchDistros(true);
      }, 1000);
    } catch (error) {
      const appError = parseError(error);
      logError(appError, "distroStore.openFileExplorer");
      set({ error: formatError(appError), errorId: get().errorId + 1 });
    } finally {
      set({ actionInProgress: null });
    }
  },

  openIDE: async (name: string) => {
    set({ actionInProgress: `Opening IDE for ${name}...` });
    try {
      await wslService.openIDE(name);
      // Opening IDE on a stopped distro starts it, so refresh silently after a delay
      setTimeout(() => {
        get().fetchDistros(true);
      }, 1000);
    } catch (error) {
      const appError = parseError(error);
      logError(appError, "distroStore.openIDE");
      set({ error: formatError(appError), errorId: get().errorId + 1 });
    } finally {
      set({ actionInProgress: null });
    }
  },

  restartDistro: async (name: string, id?: string) => {
    set({ actionInProgress: `Restarting ${name}...` });
    try {
      await wslService.restartDistribution(name, id);
      await get().fetchDistros();

      // Execute startup actions (custom actions with runOnStartup enabled)
      try {
        const startupActions = await actionsService.getStartupActionsForDistro(name);
        if (startupActions.length > 0) {
          info(`[distroStore] Running ${startupActions.length} startup action(s) for ${name}`);
          set({ actionInProgress: `Running startup actions for ${name}...` });

          for (const action of startupActions) {
            await runStartupAction(action, name, id);
          }
        }
      } catch (startupError) {
        // Log but don't fail the restart operation if startup actions fail
        warn(`[distroStore] Failed to run startup actions for ${name}: ${startupError}`);
      }
    } catch (error) {
      const appError = parseError(error);
      logError(appError, "distroStore.restartDistro");
      const errorMessage = formatError(appError);
      set({
        error: errorMessage, errorId: get().errorId + 1,
        isTimeoutError: isTimeoutErrorMessage(errorMessage),
      });
    } finally {
      set({ actionInProgress: null });
    }
  },

  exportDistro: async (name: string) => {
    set({ actionInProgress: `Exporting ${name}...` });
    try {
      const path = await wslService.exportDistribution(name);
      return path;
    } catch (error) {
      const appError = parseError(error);
      logError(appError, "distroStore.exportDistro");
      set({ error: formatError(appError), errorId: get().errorId + 1 });
      return null;
    } finally {
      set({ actionInProgress: null });
    }
  },

  importDistro: async (name: string, installLocation: string) => {
    set({ actionInProgress: `Importing ${name}...` });
    try {
      const result = await wslService.importDistribution(name, installLocation);
      if (result) {
        await get().fetchDistros();
      }
      return result;
    } catch (error) {
      const appError = parseError(error);
      logError(appError, "distroStore.importDistro");
      set({ error: formatError(appError), errorId: get().errorId + 1 });
      return null;
    } finally {
      set({ actionInProgress: null });
    }
  },

  renameDistro: async (
    id: string,
    newName: string,
    updateTerminalProfile: boolean,
    updateShortcut: boolean
  ) => {
    const original = get().distributions.find((d) => d.id === id);
    set({ actionInProgress: i18n.t("dialogs:rename.renaming") });
    try {
      const oldName = await wslService.renameDistribution(
        id,
        newName,
        updateTerminalProfile,
        updateShortcut
      );
      await reloadSettingsAfterNameChange({ kind: "rename", name: oldName, id });
      await get().fetchDistros();
      return oldName;
    } catch (error) {
      const appError = parseError(error);
      logError(appError, "distroStore.renameDistro");
      // A legacy choice can be pinned to its registration before the registry
      // rename fails. Verify it before publishing the original error.
      await reloadSettingsAfterNameChange(original ? { kind: "verify", name: original.name, id } : undefined);
      const message = formatError(appError);
      set({ error: message, errorId: get().errorId + 1, isTimeoutError: isTimeoutErrorMessage(message) });
      return null;
    } finally {
      set({ actionInProgress: null });
    }
  },

  setActionInProgress: (action: string | null) => {
    set({ actionInProgress: action });
  },

  setCompactingDistro: (name: string | null) => {
    set({ compactingDistro: name });
  },

  clearError: (expectedErrorId) => {
    // A dismissal animation must not clear a newer failure, even with identical text.
    if (expectedErrorId !== undefined && expectedErrorId !== get().errorId) return;
    set({ error: null, isTimeoutError: false });
  },

  clearDistributions: () => {
    set({ distributions: [], isLoading: false });
  },

  getStatus: () => {
    const { distributions } = get();
    const defaultDistro = distributions.find((d) => d.isDefault);
    const runningCount = distributions.filter((d) => d.state === "Running").length;

    return {
      defaultDistro: defaultDistro?.name ?? null,
      runningCount,
      totalCount: distributions.length,
    };
  },
}));

// Expose store for e2e testing (allows direct store access from browser.execute)
if (typeof window !== "undefined") {
  (window as unknown as { __distroStore: typeof useDistroStore }).__distroStore =
    useDistroStore;
}

