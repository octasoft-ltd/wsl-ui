import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { listen } from "@tauri-apps/api/event";
import { useSettingsSync } from "./useSettingsSync";
import { useSettingsStore } from "../store/settingsStore";
import { DEFAULT_SETTINGS } from "../types/settings";
import type { AppSettings } from "../types/settings";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => undefined),
  emit: vi.fn(async () => undefined),
}));

type Handler = (event: { payload: unknown }) => void;

function captureHandler(): Handler[] {
  const handlers: Handler[] = [];
  vi.mocked(listen).mockImplementation((async (_event, handler) => {
    handlers.push(handler as Handler);
    return () => undefined;
  }) as typeof listen);
  return handlers;
}

describe("useSettingsSync", () => {
  beforeEach(() => {
    useSettingsStore.setState({ settings: DEFAULT_SETTINGS, hasLoaded: true });
    vi.mocked(listen).mockReset();
  });

  it("follows a refresh interval saved in the settings window", async () => {
    const handlers = captureHandler();
    renderHook(() => useSettingsSync());
    await waitFor(() => expect(handlers).toHaveLength(1));

    handlers[0]({
      payload: {
        ...DEFAULT_SETTINGS,
        pollingIntervals: { ...DEFAULT_SETTINGS.pollingIntervals, docker: 120000 },
      },
    });

    expect(useSettingsStore.getState().settings.pollingIntervals.docker).toBe(120000);
  });

  it("keeps defaults for keys a payload from an older build does not carry", async () => {
    const handlers = captureHandler();
    renderHook(() => useSettingsSync());
    await waitFor(() => expect(handlers).toHaveLength(1));

    handlers[0]({
      payload: {
        ideCommand: "cursor",
        pollingIntervals: { distros: 1000, resources: 1000, health: 1000 },
      } as unknown as Partial<AppSettings>,
    });

    const settings = useSettingsStore.getState().settings;
    expect(settings.ideCommand).toBe("cursor");
    expect(settings.pollingIntervals.distros).toBe(1000);
    expect(settings.pollingIntervals.docker).toBe(DEFAULT_SETTINGS.pollingIntervals.docker);
    expect(settings.executablePaths.wsl).toBe(DEFAULT_SETTINGS.executablePaths.wsl);
  });

  it("ignores a payload that is not a settings object", async () => {
    const handlers = captureHandler();
    renderHook(() => useSettingsSync());
    await waitFor(() => expect(handlers).toHaveLength(1));

    handlers[0]({ payload: null });
    handlers[0]({ payload: "settings-changed" });

    expect(useSettingsStore.getState().settings).toEqual(DEFAULT_SETTINGS);
  });
});
