import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePolling } from "./usePolling";
import { useConfigPendingStore } from "../store/configPendingStore";
import { useDistroStore } from "../store/distroStore";
import { useHealthStore } from "../store/healthStore";
import { usePollingStore } from "../store/pollingStore";
import { usePreflightStore } from "../store/preflightStore";
import { useSettingsStore } from "../store/settingsStore";
import { wslService } from "../services/wslService";

const native = vi.hoisted(() => ({
  onFocusChanged: vi.fn(),
  isFocused: vi.fn(),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => native }));

let focus: (event: { payload: boolean }) => void;
const advance = async (ms = 0) => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
};

// Let React commit the initial asynchronous native focus query before
// advancing the clock used to check the poll deadlines.
async function mountPolling() {
  renderHook(usePolling);
  await advance();
}

function enablePolling(enabled: boolean) {
  useSettingsStore.setState(({ settings }) => ({ settings: { ...settings, pollingEnabled: enabled } }));
}

describe("desktop polling lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    native.onFocusChanged.mockImplementation(async handler => {
      focus = handler;
      return vi.fn();
    });
    native.isFocused.mockResolvedValue(true);
    usePreflightStore.setState({ isReady: true });
    useDistroStore.setState({ compactingDistro: null, isLoading: false, fetchDistros: vi.fn().mockResolvedValue(undefined) });
    useHealthStore.setState({ fetchVersion: vi.fn(), fetchHealth: vi.fn().mockResolvedValue(true) });
    useConfigPendingStore.setState({ status: null, lastCheckAt: null, error: null, isChecking: false });
    vi.spyOn(wslService, "checkWslConfigPending").mockResolvedValue({ pendingRestart: false });
    enablePolling(true);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("schedules nothing until WSL is ready and stops when preflight fails", async () => {
    usePreflightStore.setState({ isReady: false });
    await mountPolling();
    await advance(65_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(wslService.checkWslConfigPending).not.toHaveBeenCalled();
    act(() => usePreflightStore.setState({ isReady: true }));
    await advance(500);
    expect(useDistroStore.getState().fetchDistros).toHaveBeenCalled();
    expect(wslService.checkWslConfigPending).toHaveBeenCalledTimes(1);
    act(() => usePreflightStore.setState({ isReady: false }));
    await advance(65_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(wslService.checkWslConfigPending).toHaveBeenCalledTimes(1);
  });

  it("pauses all checks in the tray, even when compaction finishes there", async () => {
    await mountPolling();
    await advance(500);
    act(() => useDistroStore.setState({ compactingDistro: "Ubuntu" }));
    act(() => focus({ payload: false }));
    act(() => useDistroStore.setState({ compactingDistro: null }));
    expect(usePollingStore.getState().isPaused).toBe(true);
    const fetch = vi.mocked(useDistroStore.getState().fetchDistros);
    fetch.mockClear();
    await advance(65_000);
    expect(fetch).not.toHaveBeenCalled();
    expect(wslService.checkWslConfigPending).toHaveBeenCalledTimes(1);
    act(() => focus({ payload: true }));
    await advance(500);
    expect(usePollingStore.getState().isPaused).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(wslService.checkWslConfigPending).toHaveBeenCalledTimes(2);
  });

  it("does not run a new VM query for every brief popup focus change", async () => {
    await mountPolling();
    await advance(1500);
    act(() => focus({ payload: false }));
    await advance(2000);
    act(() => focus({ payload: true }));
    await advance(500);
    expect(wslService.checkWslConfigPending).toHaveBeenCalledTimes(1);
    await advance(56_000);
    expect(wslService.checkWslConfigPending).toHaveBeenCalledTimes(2);
  });

  it("honors disabled polling at startup and when settings change", async () => {
    enablePolling(false);
    await mountPolling();
    await advance(65_000);
    expect(useDistroStore.getState().fetchDistros).not.toHaveBeenCalled();
    expect(wslService.checkWslConfigPending).not.toHaveBeenCalled();
    act(() => enablePolling(true));
    await advance(500);
    expect(wslService.checkWslConfigPending).toHaveBeenCalledTimes(1);
    act(() => enablePolling(false));
    await advance(65_000);
    expect(wslService.checkWslConfigPending).toHaveBeenCalledTimes(1);
  });

  it("does not poll an initially unfocused window", async () => {
    native.isFocused.mockResolvedValue(false);
    await mountPolling();
    await advance(65_000);
    expect(wslService.checkWslConfigPending).not.toHaveBeenCalled();
    expect(useDistroStore.getState().fetchDistros).not.toHaveBeenCalled();
  });

  it("does not duplicate the preflight distribution load", async () => {
    useDistroStore.setState({ isLoading: true });
    await mountPolling();
    await advance(500);
    expect(useDistroStore.getState().fetchDistros).not.toHaveBeenCalled();
    act(() => useDistroStore.setState({ isLoading: false }));
    await advance(10_000);
    expect(useDistroStore.getState().fetchDistros).toHaveBeenCalledTimes(1);
  });

  it("unsubscribes even if registration resolves after unmount", async () => {
    const removeListener = vi.fn();
    native.onFocusChanged.mockResolvedValue(removeListener);
    const { unmount } = renderHook(usePolling);
    unmount();
    await advance(500);
    expect(removeListener).toHaveBeenCalledTimes(1);
    expect(useDistroStore.getState().fetchDistros).not.toHaveBeenCalled();
  });
});
