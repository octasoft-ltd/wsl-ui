import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useDistroStore } from "../store/distroStore";
import { useNotificationStore } from "../store/notificationStore";
import { useSettingsStore } from "../store/settingsStore";
import { DEFAULT_SETTINGS, type AppSettings } from "../types/settings";
import { RenameDialog } from "./RenameDialog";

const debian = { id: "debian-id", name: "Debian", state: "Stopped", version: 2, isDefault: false } as const;
const renamed = { ...debian, name: "Work" };
const settings = { ...DEFAULT_SETTINGS, ideCommand: "cursor", keepAliveDistros: ["debian", "Ubuntu"] };

function submitRename() {
  const onClose = vi.fn();
  render(<RenameDialog isOpen distroId={debian.id} currentName={debian.name} onClose={onClose} />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Work" } });
  fireEvent.click(screen.getByTestId("rename-confirm-button"));
  return onClose;
}

describe("RenameDialog", () => {
  beforeEach(() => {
    useNotificationStore.getState().clearAll();
    useDistroStore.setState({ distributions: [debian], isLoading: false, error: null });
    useSettingsStore.setState({ settings, hasLoaded: true, keepAlivePending: [] });
    vi.mocked(invoke).mockReset().mockImplementation(async (command) => {
      switch (command) {
        case "rename_distribution": return debian.name;
        case "list_distributions": return [renamed];
        case "get_settings": return { ...settings, keepAliveDistros: ["Ubuntu"], keepAliveDistroIds: [debian.id] };
        case "get_distribution_disk_size": return 0;
        case "get_all_distro_metadata": return {};
        case "refresh_tray_menu": return;
        default: throw new Error(`Unexpected command ${command}`);
      }
    });
  });

  it("moves Keep running to the new name even if a previous settings read finishes last", async () => {
    let finishRead!: (settings: AppSettings) => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise<AppSettings>((resolve) => { finishRead = resolve; }));
    const stale = useSettingsStore.getState().loadSettings();
    const onClose = submitRename();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    finishRead(settings);
    await stale;
    expect(useDistroStore.getState().distributions[0].name).toBe("Work");
    expect(useSettingsStore.getState().settings).toMatchObject({
      keepAliveDistros: ["Ubuntu"], keepAliveDistroIds: [debian.id],
    });
    expect(useNotificationStore.getState().notifications[0]).toMatchObject({
      type: "success", message: "Debian renamed to Work",
    });
  });

  it("retains the renamed choice and other preferences if the post-rename read fails", async () => {
    useSettingsStore.setState({ settings: { ...settings, keepAliveDistroIds: ["DEBIAN-ID", "other"] } });
    const normalInvoke = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation((command, args) => {
      if (command === "get_settings") return Promise.reject("Settings busy");
      return normalInvoke(command, args);
    });
    const onClose = submitRename();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(useSettingsStore.getState().settings).toMatchObject({
      ideCommand: "cursor", keepAliveDistros: ["Ubuntu"], keepAliveDistroIds: ["DEBIAN-ID", "other"],
    });
  });

  it("uses the saved choices if the dashboard had stale settings before rename", async () => {
    useSettingsStore.setState({ settings: { ...settings, keepAliveDistros: ["Ubuntu"] } });
    const onClose = submitRename();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(useSettingsStore.getState().settings.keepAliveDistroIds).toEqual([debian.id]);
  });

  it("keeps the dialog open on store failure and allows a retry", async () => {
    vi.mocked(invoke).mockRejectedValueOnce("Registry update failed").mockResolvedValueOnce(settings);
    const onClose = submitRename();
    expect(await screen.findByTestId("rename-error")).toHaveTextContent("Registry update failed");
    expect(screen.getByRole("textbox")).toHaveValue("Work");
    expect(onClose).not.toHaveBeenCalled();
    expect(useNotificationStore.getState().notifications).toHaveLength(0);
    expect(useSettingsStore.getState().settings).toEqual(settings);
    fireEvent.click(screen.getByTestId("rename-confirm-button"));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(useSettingsStore.getState().settings.keepAliveDistroIds).toContain(debian.id);
  });

  it("keeps a pending rename open through backdrop and Escape until it finishes", async () => {
    let finish!: (oldName: string) => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise<string>((resolve) => { finish = resolve; }));
    const onClose = submitRename();
    const progress = useDistroStore.getState().actionInProgress;
    fireEvent.click(screen.getByRole("dialog").previousElementSibling!);
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    fireEvent.click(screen.getByTestId("rename-cancel-button"));
    const closedEarly = onClose.mock.calls.length;
    await act(async () => { finish(debian.name); });
    expect(closedEarly).toBe(0);
    expect(progress).toBe("Renaming...");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("preserves the dashboard error if the owner disappears before rename fails", async () => {
    let fail!: (error: string) => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    const { unmount } = render(
      <RenameDialog isOpen distroId={debian.id} currentName={debian.name} onClose={vi.fn()} />,
    );
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Work" } });
    fireEvent.click(screen.getByTestId("rename-confirm-button"));
    unmount();
    await act(async () => { fail("Registry update failed"); });
    expect(useDistroStore.getState().error).toBe("Registry update failed");
    expect(useDistroStore.getState().actionInProgress).toBeNull();
  });

  it("reads back a legacy choice pinned before rename failed without undoing other preferences", async () => {
    useSettingsStore.setState({ settings: { ...settings, keepAliveDistroIds: ["other"] } });
    vi.mocked(invoke).mockRejectedValueOnce("Registry update failed").mockResolvedValueOnce({
      ...DEFAULT_SETTINGS, keepAliveDistroIds: [debian.id],
    });
    const onClose = submitRename();
    expect(await screen.findByTestId("rename-error")).toHaveTextContent("Registry update failed");
    expect(onClose).not.toHaveBeenCalled();
    expect(useDistroStore.getState().error).toBeNull();
    expect(useSettingsStore.getState().settings).toMatchObject({
      ideCommand: "cursor", keepAliveDistros: ["Ubuntu"], keepAliveDistroIds: ["other", debian.id],
    });
  });
});
