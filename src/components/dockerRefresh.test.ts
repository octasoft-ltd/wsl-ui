import { describe, expect, it } from "vitest";
import {
  MAX_DOCKER_REFRESH_MS,
  diskRefreshIntervalMs,
  distroListIntervalMs,
  dockerRefreshIntervalMs,
} from "./dockerRefresh";
import { DEFAULT_POLLING_INTERVALS } from "../types/polling";

const idle = {
  baseMs: DEFAULT_POLLING_INTERVALS.docker,
  pollingEnabled: true,
  engineKnown: true,
  engineAvailable: true,
  hasRunningContainers: false,
};

describe("dockerRefreshIntervalMs", () => {
  it("reproduces the numbers the page had hard-coded, at the default setting", () => {
    // The default interval is the old idle value, so the behaviour nobody complained
    // about must not change when the setting is introduced.
    expect(dockerRefreshIntervalMs(idle)).toBe(30_000);
    expect(dockerRefreshIntervalMs({ ...idle, hasRunningContainers: true })).toBe(10_000);
    expect(dockerRefreshIntervalMs({ ...idle, engineAvailable: false })).toBe(120_000);
  });

  it("follows the configured interval instead of ignoring it", () => {
    expect(dockerRefreshIntervalMs({ ...idle, baseMs: 60_000 })).toBe(60_000);
    expect(dockerRefreshIntervalMs({ ...idle, baseMs: 60_000, hasRunningContainers: true })).toBe(
      20_000,
    );
    expect(dockerRefreshIntervalMs({ ...idle, baseMs: 5_000 })).toBe(5_000);
  });

  it("does not poll when automatic refresh is off", () => {
    // Focus, becoming visible and the window's own actions still refresh it: what the
    // switch turns off is polling, not all updating.
    expect(dockerRefreshIntervalMs({ ...idle, pollingEnabled: false })).toBeNull();
    expect(dockerRefreshIntervalMs({ ...idle, pollingEnabled: false, baseMs: 5_000 })).toBeNull();
  });

  it("keeps the normal cadence before the engine has answered", () => {
    // A first snapshot that is still in flight is not "engine unavailable"; slowing down
    // there would freeze the page on whatever it showed when the window opened.
    expect(dockerRefreshIntervalMs({ ...idle, engineKnown: false, engineAvailable: false })).toBe(
      30_000,
    );
  });

  it("retries quickly when a stopped daemon may be started from a terminal", () => {
    expect(
      dockerRefreshIntervalMs({
        ...idle,
        engineAvailable: false,
        engineErrorKind: "daemonUnavailable",
      }),
    ).toBe(5_000);
    expect(
      dockerRefreshIntervalMs({
        ...idle,
        baseMs: 60_000,
        engineAvailable: false,
        engineErrorKind: "daemonUnavailable",
      }),
    ).toBe(10_000);
    // A missing installation or a permission problem cannot fix itself on that
    // timescale, so it keeps the slow checks.
    expect(
      dockerRefreshIntervalMs({
        ...idle,
        engineAvailable: false,
        engineErrorKind: "notInstalled",
      }),
    ).toBe(120_000);
  });

  it("becomes a slow safety poll while Docker events are connected", () => {
    // Events deliver changes immediately; the timer only reconciles anything a
    // lost stream event could have missed, never slower than 30 seconds.
    expect(dockerRefreshIntervalMs({ ...idle, eventsConnected: true })).toBe(120_000);
    expect(
      dockerRefreshIntervalMs({ ...idle, baseMs: 60_000, eventsConnected: true }),
    ).toBe(240_000);
    expect(
      dockerRefreshIntervalMs({
        ...idle,
        eventsConnected: true,
        hasRunningContainers: true,
      }),
    ).toBe(120_000);
    expect(dockerRefreshIntervalMs({ ...idle, baseMs: 1_000, eventsConnected: true })).toBe(
      30_000,
    );
  });

  it("stays inside a sane range however the setting is combined", () => {
    expect(dockerRefreshIntervalMs({ ...idle, baseMs: 300_000, engineAvailable: false })).toBe(
      MAX_DOCKER_REFRESH_MS,
    );
    expect(dockerRefreshIntervalMs({ ...idle, baseMs: Number.NaN })).toBe(30_000);
    expect(dockerRefreshIntervalMs({ ...idle, baseMs: 0 })).toBe(30_000);
    expect(dockerRefreshIntervalMs({ ...idle, baseMs: 1_000, hasRunningContainers: true })).toBe(
      5_000,
    );
  });
});

describe("diskRefreshIntervalMs", () => {
  it("is slower than the snapshot, because df reads every layer", () => {
    expect(diskRefreshIntervalMs(30_000)).toBe(60_000);
    expect(diskRefreshIntervalMs(120_000)).toBe(240_000);
    expect(diskRefreshIntervalMs(300_000)).toBe(MAX_DOCKER_REFRESH_MS);
    expect(diskRefreshIntervalMs(5_000)).toBe(10_000);
  });
});

describe("distroListIntervalMs", () => {
  it("uses the distros interval and stops when polling is off", () => {
    expect(distroListIntervalMs(DEFAULT_POLLING_INTERVALS.distros, true)).toBe(10_000);
    expect(distroListIntervalMs(60_000, true)).toBe(60_000);
    expect(distroListIntervalMs(10_000, false)).toBeNull();
  });
});
