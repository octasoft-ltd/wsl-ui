import { create } from "zustand";
import type { WslConfigPendingStatus } from "../types/rdp";
import { wslService } from "../services/wslService";
import { useNotificationStore } from "./notificationStore";
import { logger } from "../utils/logger";

// Polling interval for config pending check (60 seconds - longer poll as requested)
const POLL_INTERVAL = 60000;

// Title used to identify our notification
const NOTIFICATION_TITLE = "WSL Config Pending Restart";

interface ConfigPendingStore {
  // State
  status: WslConfigPendingStatus | null;
  lastCheckAt: number | null;
  isChecking: boolean;
  error: string | null;

  // Actions
  checkPending: () => Promise<void>;
  startPolling: () => void;
  stopPolling: () => void;
  clearStatus: () => void;
}

// Timer for polling (outside Zustand to avoid re-renders)
let pollTimer: number | null = null;

export const useConfigPendingStore = create<ConfigPendingStore>((set, get) => ({
  status: null,
  lastCheckAt: null,
  isChecking: false,
  error: null,

  checkPending: async () => {
    const { isChecking } = get();
    if (isChecking) return;

    set({ isChecking: true, error: null, lastCheckAt: Date.now() });

    try {
      const status = await wslService.checkWslConfigPending();

      set({ status, isChecking: false });

      // Handle notification based on status
      const notificationStore = useNotificationStore.getState();
      const notifications = notificationStore.notifications;
      const existingNotification = notifications.find(
        (n) => n.title === NOTIFICATION_TITLE
      );

      if (status.pendingRestart) {
        // Only show notification if one doesn't already exist
        // This allows it to reappear if user dismisses it, but won't duplicate
        if (!existingNotification) {
          notificationStore.addNotification({
            type: "warning",
            title: NOTIFICATION_TITLE,
            message:
              "Your .wslconfig has changes that require WSL restart to take effect. Run 'wsl --shutdown' to apply.",
            autoDismiss: 0,
          });
          logger.info("WSL config has pending changes requiring restart", "ConfigPendingStore");
        }
      } else {
        // No longer pending - remove notification if one exists
        if (existingNotification) {
          notificationStore.removeNotification(existingNotification.id);
          logger.info("WSL config changes have been applied", "ConfigPendingStore");
        }
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error("Failed to check config pending status:", "ConfigPendingStore", error);
      set({ error: errorMessage, isChecking: false });
    }
  },

  startPolling: () => {
    get().stopPolling();
    // Opening a popup can briefly blur the main window. Preserve the next
    // deadline so returning to it does not launch another PowerShell process.
    const tick = () => {
      const { lastCheckAt, checkPending } = get();
      const elapsed = lastCheckAt === null ? POLL_INTERVAL : Date.now() - lastCheckAt;
      const due = elapsed < 0 || elapsed >= POLL_INTERVAL;
      pollTimer = window.setTimeout(tick, due ? POLL_INTERVAL : POLL_INTERVAL - elapsed);
      if (due) void checkPending();
    };
    tick();
  },

  stopPolling: () => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
      logger.info("Stopped config pending polling", "ConfigPendingStore");
    }
  },

  clearStatus: () => {
    set({ status: null, error: null, lastCheckAt: null });

    // Remove any pending notification
    const notificationStore = useNotificationStore.getState();
    const notifications = notificationStore.notifications;
    const pendingNotification = notifications.find(
      (n) => n.title === NOTIFICATION_TITLE
    );
    if (pendingNotification) {
      notificationStore.removeNotification(pendingNotification.id);
    }
  },
}));

// Expose store for e2e testing
if (typeof window !== "undefined") {
  (window as unknown as { __configPendingStore: typeof useConfigPendingStore }).__configPendingStore =
    useConfigPendingStore;
}
