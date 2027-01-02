import { describe, it, expect, beforeEach, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { mergeSettings, useSettingsStore } from "./settingsStore";
import { useDistroStore } from "./distroStore";
import { useNotificationStore } from "./notificationStore";
import { DEFAULT_SETTINGS } from "../types/settings";
import { DEFAULT_POLLING_INTERVALS } from "../types/polling";
import type { AppSettings } from "../types/settings";

// Note: @tauri-apps/api/core is mocked in test/setup.ts
vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn(() => Promise.resolve()) }));

// Mock preflightStore to prevent side effects from our cross-store hooks
vi.mock("./preflightStore", () => ({
  usePreflightStore: {
    getState: () => ({
      checkPreflight: vi.fn().mockResolvedValue(undefined),
    }),
  },
}));

describe("settingsStore", () => {
  beforeEach(() => {
    // Reset store state to defaults
    useSettingsStore.setState({
      settings: DEFAULT_SETTINGS,
      isLoading: false,
      hasLoaded: false,
      keepAlivePending: [],
      error: null,
    });
    vi.clearAllMocks();
    vi.mocked(invoke).mockReset();
  });

  describe("initial state", () => {
    it("should have default settings initially", () => {
      const state = useSettingsStore.getState();
      expect(state.settings).toEqual(DEFAULT_SETTINGS);
      expect(state.isLoading).toBe(false);
      expect(state.error).toBeNull();
    });

    it("should have expected default values", () => {
      const state = useSettingsStore.getState();
      expect(state.settings.ideCommand).toBe("code");
      expect(state.settings.terminalCommand).toBe("auto");
    });
  });

  describe("Keep running", () => {
    const ubuntu = { name: "Ubuntu", id: "ubuntu-id" };
    const debian = { name: "Debian", id: "debian-id" };
    const switchOn = () => useSettingsStore.getState().setKeepAliveDistro(ubuntu.name, ubuntu.id, true);

    beforeEach(() => {
      useNotificationStore.getState().clearAll();
      useDistroStore.setState({ distributions: [] });
      const refresh = vi.spyOn(useDistroStore.getState(), "fetchDistros").mockResolvedValue(undefined);
      return () => refresh.mockRestore();
    });

    it("sends the card ID and applies only its own choice when responses arrive out of order", async () => {
      useSettingsStore.setState({
        settings: { ...DEFAULT_SETTINGS, keepAliveDistros: ["uBuntu", "Alpine"], keepAliveDistroIds: ["other"] },
      });
      let finish!: () => void;
      vi.mocked(invoke).mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }))
        .mockResolvedValueOnce(undefined);
      const slow = switchOn();
      await useSettingsStore.getState().setKeepAliveDistro(debian.name, debian.id, true);
      const pending = useSettingsStore.getState().keepAlivePending;
      finish();
      await slow;
      expect(invoke).toHaveBeenCalledWith("set_keep_alive_distro", { ...ubuntu, enabled: true });
      expect(pending).toEqual([ubuntu]);
      expect(useSettingsStore.getState().settings).toMatchObject({
        keepAliveDistros: ["Alpine"], keepAliveDistroIds: ["other", debian.id, ubuntu.id],
      });
      expect(useSettingsStore.getState().keepAlivePending).toEqual([]);
    });

    it("disables both forms of this choice without clearing a different registration", async () => {
      useSettingsStore.setState({
        settings: {
          ...DEFAULT_SETTINGS, keepAliveDistros: ["Ubuntu", "Debian"], keepAliveDistroIds: ["UBUNTU-ID", "other"],
        },
      });
      vi.mocked(invoke).mockResolvedValueOnce(undefined);
      await useSettingsStore.getState().setKeepAliveDistro(ubuntu.name, ubuntu.id, false);
      expect(useSettingsStore.getState().settings).toMatchObject({
        keepAliveDistros: ["Debian"], keepAliveDistroIds: ["other"],
      });
    });

    it("preserves both sets of choices across a pending general settings save", async () => {
      let finishSave!: () => void;
      vi.mocked(invoke).mockReturnValueOnce(new Promise<void>((resolve) => { finishSave = resolve; }));
      const save = useSettingsStore.getState().updateSetting("ideCommand", "cursor");
      const choices = { keepAliveDistros: ["Alpine"], keepAliveDistroIds: [ubuntu.id] };
      useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, ...choices } });
      finishSave();
      await save;
      expect(useSettingsStore.getState().settings).toMatchObject({ ...choices, ideCommand: "cursor" });
    });

    it.each([undefined, "stale-id"])("refreshes stale inventory and reports a rejected %s ID once", async (id) => {
      vi.mocked(invoke).mockRejectedValueOnce("Registration changed").mockResolvedValueOnce(DEFAULT_SETTINGS);
      await useSettingsStore.getState().setKeepAliveDistro(ubuntu.name, id, true);
      expect(invoke).toHaveBeenCalledWith("set_keep_alive_distro", { name: "Ubuntu", id: id ?? null, enabled: true });
      expect(useDistroStore.getState().fetchDistros).toHaveBeenCalledExactlyOnceWith(true);
      expect(useSettingsStore.getState().settings.keepAliveDistroIds).toEqual([]);
      expect(useSettingsStore.getState().keepAlivePending).toEqual([]);
      expect(useNotificationStore.getState().notifications).toMatchObject([
        { type: "error", message: "Registration changed" },
      ]);
    });

    it("protects a pending switch during a settings load and rollback", async () => {
      let rejectEnable!: (error: string) => void;
      vi.mocked(invoke)
        .mockReturnValueOnce(new Promise((_, reject) => { rejectEnable = reject; }))
        .mockResolvedValueOnce({
          ...DEFAULT_SETTINGS, keepAliveDistros: ["ubuntu", "Debian"], keepAliveDistroIds: ["UBUNTU-ID", "other"],
        })
        .mockResolvedValueOnce(DEFAULT_SETTINGS);
      const enable = switchOn();
      await useSettingsStore.getState().loadSettings();
      const during = useSettingsStore.getState().settings;
      rejectEnable("Session failed");
      await enable;
      const expected = { keepAliveDistros: ["Debian"], keepAliveDistroIds: ["other"] };
      expect(during).toMatchObject(expected);
      expect(useSettingsStore.getState().settings).toMatchObject(expected);
    });

    it("reads back only the failed switch when the backend could not roll it back", async () => {
      useSettingsStore.setState({
        settings: {
          ...DEFAULT_SETTINGS, ideCommand: "cursor", keepAliveDistros: ["Debian", "ubuntu"], keepAliveDistroIds: ["other"],
        },
      });
      vi.mocked(invoke)
        .mockRejectedValueOnce("Could not roll back")
        .mockResolvedValueOnce({ ...DEFAULT_SETTINGS, keepAliveDistroIds: ["UBUNTU-ID"] });
      await switchOn();
      expect(useSettingsStore.getState().settings).toMatchObject({
        keepAliveDistros: ["Debian"], keepAliveDistroIds: ["other", "UBUNTU-ID"], ideCommand: "cursor",
      });
      expect(useSettingsStore.getState().error).toBe("Could not roll back");
    });

    it("keeps the last known switch and original error if the recovery read fails", async () => {
      useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, keepAliveDistroIds: [ubuntu.id] } });
      vi.mocked(invoke).mockRejectedValueOnce("Cannot disable").mockRejectedValueOnce("Read failed");
      await useSettingsStore.getState().setKeepAliveDistro(ubuntu.name, ubuntu.id, false);
      expect(useSettingsStore.getState().settings.keepAliveDistroIds).toEqual([ubuntu.id]);
      expect(useSettingsStore.getState().keepAlivePending).toEqual([]);
      expect(useSettingsStore.getState().error).toBe("Cannot disable");
    });

    it("does not let an older settings response undo a completed toggle or restore a stale name", async () => {
      let resolveLoad!: (settings: AppSettings) => void;
      vi.mocked(invoke)
        .mockReturnValueOnce(new Promise<AppSettings>((resolve) => { resolveLoad = resolve; }))
        .mockResolvedValueOnce(undefined);
      const load = useSettingsStore.getState().loadSettings();
      await switchOn();
      resolveLoad({ ...DEFAULT_SETTINGS, keepAliveDistros: ["Ubuntu", "Debian"], keepAliveDistroIds: ["other"] });
      await load;
      expect(useSettingsStore.getState().settings).toMatchObject({
        keepAliveDistros: ["Debian"], keepAliveDistroIds: ["other", ubuntu.id],
      });
    });
  });

  describe("Keep running inventory recovery", () => {
    const distro = { name: "Ubuntu", id: "old", state: "Stopped", version: 2, isDefault: true } as const;
    beforeEach(() => {
      useDistroStore.setState({ distributions: [distro], error: null, isTimeoutError: false });
      useNotificationStore.getState().clearAll();
      useSettingsStore.setState({
        settings: {
          ...DEFAULT_SETTINGS, keepAliveDistros: ["UBUNTU", "Debian"], keepAliveDistroIds: ["OLD", "other"],
        },
      });
    });

    it("updates the current registration after the backend rejects a stale card", async () => {
      vi.mocked(invoke).mockImplementation(async (command) => {
        switch (command) {
          case "set_keep_alive_distro": throw new Error("Registration changed");
          case "get_settings": return { ...DEFAULT_SETTINGS, keepAliveDistroIds: ["replacement"] };
          case "list_distributions": return [{ ...distro, id: "replacement" }];
          case "get_distribution_disk_size": return 0;
          case "get_all_distro_metadata": return {};
          case "refresh_tray_menu": return;
          default: throw new Error(`Unexpected command ${command}`);
        }
      });
      await useSettingsStore.getState().setKeepAliveDistro(distro.name, distro.id, false);
      expect(useDistroStore.getState().distributions[0].id).toBe("replacement");
      expect(useSettingsStore.getState().settings).toMatchObject({
        keepAliveDistros: ["Debian"], keepAliveDistroIds: ["other", "replacement"],
      });
      expect(useNotificationStore.getState().notifications).toHaveLength(1);
    });

    it("shows a shared timeout once with the inventory recovery guidance", async () => {
      vi.mocked(invoke).mockRejectedValue("WSL timed out");
      await useSettingsStore.getState().setKeepAliveDistro(distro.name, distro.id, false);
      expect(useDistroStore.getState()).toMatchObject({ error: "WSL timed out", isTimeoutError: true });
      expect(useNotificationStore.getState().notifications).toHaveLength(0);
    });

    it("removes a deleted registration and legacy name even if reloading settings fails", async () => {
      vi.mocked(invoke).mockImplementation(async (command) => {
        switch (command) {
          case "delete_distribution": return;
          case "list_distributions": return [];
          case "refresh_tray_menu": return;
          case "get_settings": throw new Error("Settings unavailable");
          default: throw new Error(`Unexpected command ${command}`);
        }
      });
      await useDistroStore.getState().deleteDistro(distro.name, distro.id);
      expect(invoke).toHaveBeenCalledWith("delete_distribution", { name: distro.name, id: distro.id });
      expect(useDistroStore.getState().distributions).toEqual([]);
      expect(useSettingsStore.getState().settings).toMatchObject({
        keepAliveDistros: ["Debian"], keepAliveDistroIds: ["other"],
      });
      expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === "get_settings")).toHaveLength(1);
    });

    it.each([undefined, "stale"])("sends the original ID %s and preserves a replacement on rejected delete", async (id) => {
      const original = useSettingsStore.getState().settings;
      vi.mocked(invoke).mockImplementation(async (command) => {
        switch (command) {
          case "delete_distribution": throw new Error("Refresh the registration");
          case "list_distributions": return [distro];
          case "refresh_tray_menu": return;
          case "get_distribution_disk_size": return 0;
          case "get_all_distro_metadata": return {};
          case "get_settings": throw new Error("Settings unavailable");
          default: throw new Error(`Unexpected command ${command}`);
        }
      });
      await useDistroStore.getState().deleteDistro(distro.name, id);
      expect(invoke).toHaveBeenCalledWith("delete_distribution", { name: distro.name, id: id ?? null });
      expect(useDistroStore.getState().distributions[0].id).toBe(distro.id);
      expect(useDistroStore.getState().error).toBe("Refresh the registration");
      expect(useSettingsStore.getState().settings).toEqual(original);
    });
  });

  describe("loadSettings", () => {
    it("sets loading state while fetching", async () => {
      vi.mocked(invoke).mockResolvedValue(DEFAULT_SETTINGS);

      const loadPromise = useSettingsStore.getState().loadSettings();

      expect(useSettingsStore.getState().isLoading).toBe(true);

      await loadPromise;

      expect(useSettingsStore.getState().isLoading).toBe(false);
    });

    it("stores loaded settings", async () => {
      const customSettings: AppSettings = {
        ...DEFAULT_SETTINGS,
        ideCommand: "cursor",
        terminalCommand: "wt",
        usePreReleaseUpdates: true,
      };
      vi.mocked(invoke).mockResolvedValue(customSettings);

      await useSettingsStore.getState().loadSettings();

      expect(useSettingsStore.getState().settings).toEqual(customSettings);
    });

    // GH #138: backend ships defaultInstallBasePath: null on a fresh install;
    // it must not override the "" default and reach the controlled input
    it("coerces null defaultInstallBasePath to empty string", async () => {
      vi.mocked(invoke).mockResolvedValue({
        ...DEFAULT_SETTINGS,
        defaultInstallBasePath: null,
      });

      await useSettingsStore.getState().loadSettings();

      expect(useSettingsStore.getState().settings.defaultInstallBasePath).toBe("");
    });

    it("calls invoke with correct command", async () => {
      vi.mocked(invoke).mockResolvedValue(DEFAULT_SETTINGS);

      await useSettingsStore.getState().loadSettings();

      expect(invoke).toHaveBeenCalledWith("get_settings");
    });

    it("falls back to defaults on load failure", async () => {
      vi.mocked(invoke).mockRejectedValue(new Error("Load failed"));

      await useSettingsStore.getState().loadSettings();

      // Should fall back to defaults, not set error
      expect(useSettingsStore.getState().settings).toEqual(DEFAULT_SETTINGS);
      expect(useSettingsStore.getState().isLoading).toBe(false);
    });
  });

  describe("saveSettings", () => {
    it("sets saving state while saving", async () => {
      vi.mocked(invoke).mockResolvedValue(undefined);

      const newSettings: AppSettings = {
        ...DEFAULT_SETTINGS,
        ideCommand: "cursor",
        terminalCommand: "wt",
        usePreReleaseUpdates: false,
      };

      const savePromise = useSettingsStore.getState().saveSettings(newSettings);

      expect(useSettingsStore.getState().isSaving).toBe(true);

      await savePromise;

      expect(useSettingsStore.getState().isSaving).toBe(false);
    });

    it("updates settings after successful save", async () => {
      vi.mocked(invoke).mockResolvedValue(undefined);

      const newSettings: AppSettings = {
        ...DEFAULT_SETTINGS,
        ideCommand: "cursor",
        terminalCommand: "wt",
        usePreReleaseUpdates: true,
      };

      await useSettingsStore.getState().saveSettings(newSettings);

      expect(useSettingsStore.getState().settings).toEqual(newSettings);
    });

    it("calls invoke with correct command and settings", async () => {
      vi.mocked(invoke).mockResolvedValue(undefined);

      const newSettings: AppSettings = {
        ...DEFAULT_SETTINGS,
        ideCommand: "cursor",
        terminalCommand: "wt",
        usePreReleaseUpdates: false,
      };

      await useSettingsStore.getState().saveSettings(newSettings);

      expect(invoke).toHaveBeenCalledWith("save_settings", {
        settings: newSettings,
      });
    });

    it("sets error on save failure", async () => {
      vi.mocked(invoke).mockRejectedValue(new Error("Save failed"));

      await useSettingsStore.getState().saveSettings(DEFAULT_SETTINGS);

      expect(useSettingsStore.getState().error).toBe("Save failed");
      expect(useSettingsStore.getState().isSaving).toBe(false);
    });

    it("handles non-Error rejection", async () => {
      vi.mocked(invoke).mockRejectedValue("String error");

      await useSettingsStore.getState().saveSettings(DEFAULT_SETTINGS);

      expect(useSettingsStore.getState().error).toBe("Failed to save settings");
    });
  });

  describe("updateSetting", () => {
    it("updates a single setting", async () => {
      vi.mocked(invoke).mockResolvedValue(undefined);

      await useSettingsStore.getState().updateSetting("ideCommand", "cursor");

      expect(useSettingsStore.getState().settings.ideCommand).toBe("cursor");
      // Other settings should remain unchanged
      expect(useSettingsStore.getState().settings.terminalCommand).toBe("auto");
    });

    it("calls saveSettings with merged settings", async () => {
      vi.mocked(invoke).mockResolvedValue(undefined);

      await useSettingsStore
        .getState()
        .updateSetting("terminalCommand", "powershell");

      expect(invoke).toHaveBeenCalledWith("save_settings", {
        settings: {
          ...DEFAULT_SETTINGS,
          terminalCommand: "powershell",
        },
      });
    });

    it("preserves other settings when updating one", async () => {
      vi.mocked(invoke).mockResolvedValue(undefined);

      // First set custom settings
      useSettingsStore.setState({
        settings: {
          ...DEFAULT_SETTINGS,
          ideCommand: "cursor",
          terminalCommand: "wt",
          usePreReleaseUpdates: true,
        },
      });

      // Update only one setting
      await useSettingsStore.getState().updateSetting("ideCommand", "code");

      // Other settings should be preserved
      expect(useSettingsStore.getState().settings.terminalCommand).toBe("wt");
      expect(useSettingsStore.getState().settings.usePreReleaseUpdates).toBe(true);
    });
  });

  describe("cross-window sync", () => {
    beforeEach(() => {
      vi.mocked(emit).mockClear();
    });

    it("broadcasts a saved change so an open Docker window follows it", async () => {
      // The Docker window is a second webview with its own store; without this it polls on
      // whatever the interval was when it opened.
      vi.mocked(invoke).mockResolvedValue(undefined);

      await useSettingsStore
        .getState()
        .updateSetting("pollingIntervals", { ...DEFAULT_SETTINGS.pollingIntervals, docker: 60000 });

      expect(emit).toHaveBeenCalledWith(
        "settings-changed",
        expect.objectContaining({
          pollingIntervals: expect.objectContaining({ docker: 60000 }),
        }),
      );
    });

    it("does not broadcast a save that failed", async () => {
      vi.mocked(invoke).mockRejectedValue(new Error("disk full"));

      await useSettingsStore.getState().saveSettings(DEFAULT_SETTINGS);

      expect(useSettingsStore.getState().error).toBe("disk full");
      expect(emit).not.toHaveBeenCalled();
    });
  });

  describe("mergeSettings", () => {
    it("fills in intervals an older settings file cannot know about", () => {
      // A file written before the Docker interval existed must not lose the option, and
      // must not reset the values the user did set.
      const merged = mergeSettings({
        pollingIntervals: { distros: 15000, resources: 5000, health: 20000 } as unknown as AppSettings["pollingIntervals"],
      });

      expect(merged.pollingIntervals.docker).toBe(DEFAULT_POLLING_INTERVALS.docker);
      expect(merged.pollingIntervals.distros).toBe(15000);
      expect(merged.pollingIntervals.health).toBe(20000);
    });

    it("survives a missing payload", () => {
      expect(mergeSettings(null).pollingIntervals).toEqual(DEFAULT_POLLING_INTERVALS);
    });
  });
});



