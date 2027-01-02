/**
 * Opt-in Windows/WebView2 idle comparison, outside the default spec glob.
 * Uses mock WSL and the normal app, tray, logging and polling code.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { desktopPolls, type Scenario } from "../../../../scripts/desktop-polls";
import {
  clearMockErrors, preflightSelectors, resetMockState, safeRefresh, setMockError,
  waitForAppReady, waitForPreflightBanner,
} from "../utils";

type DistroState = { isTimeoutError: boolean; errorId: number };
type SampleWindow = Window & {
  __distroStore?: { subscribe(listener: (state: DistroState, previous: DistroState) => void): () => void };
  __idleTimeout?: { observed: boolean; unsubscribe: () => void };
};

async function measure(binary: string, seconds: number) {
  const { stdout } = await promisify(execFile)("pwsh", [
    "-NoProfile", "-NonInteractive", "-File", "scripts/measure-desktop.ps1",
    "-Binary", binary, "-Seconds", String(seconds),
  ], { encoding: "utf8", windowsHide: true, timeout: (seconds + 90) * 1000 });
  return JSON.parse(stdout);
}

async function probe() {
  await browser.execute(async () => {
    // @ts-expect-error - Tauri global API in the desktop app
    if (await window.__TAURI__.core.invoke("is_mock_mode_cmd") !== true) throw new Error("Requires mocked WSL");
  });
}

async function setupScenario(scenario: Scenario) {
  await resetMockState();
  await browser.execute(async (testCase) => {
    // @ts-expect-error - Tauri global API in the desktop app
    const invoke = window.__TAURI__.core.invoke;
    if (await invoke("is_mock_mode_cmd") !== true) throw new Error("Requires mocked WSL");
    if (testCase === "one" || testCase === "none") {
      for (const name of ["Ubuntu-22.04", "Arch", ...(testCase === "none" ? ["Ubuntu"] : [])]) {
        await invoke("stop_distribution", { name });
      }
    }
  }, scenario);
  if (scenario === "unavailable") await setMockError("preflight", "timeout");
  await safeRefresh();
  if (scenario !== "unavailable") {
    await waitForAppReady();
    const running = await browser.execute(() => {
      // @ts-expect-error - Store exposed for desktop testing
      return window.__distroStore.getState().distributions.filter((d: { state: string }) => d.state === "Running").length;
    });
    expect(running).toBe(scenario === "none" ? 0 : scenario === "one" ? 1 : 3);
  } else {
    await waitForPreflightBanner(10000);
  }
  // A Windows background test worker cannot take foreground focus reliably.
  // Drive the native focus event path without taking over the user's keyboard.
  await browser.execute(async () => {
    // @ts-expect-error - Tauri global API in the desktop app
    await window.__TAURI__.window.getCurrentWindow().emit("tauri://focus");
  });
  if (scenario === "timeout") await setMockError("list", "timeout", 3000);
  if (scenario === "tray") {
    await browser.execute(async () => {
      // @ts-expect-error - Tauri global API in the desktop app
      await window.__TAURI__.core.invoke("hide_window");
      // @ts-expect-error - Also send blur if the runner did not own native focus.
      await window.__TAURI__.window.getCurrentWindow().emit("tauri://blur");
    });
  }
  await browser.pause(3000);
}

describe("Desktop resource baseline", () => {
  it("records visible, hidden, and unavailable WSL cases", async function () {
    const binary = process.env.WSL_UI_E2E_BINARY;
    if (!binary || process.env.WSL_MOCK !== "1") {
      throw new Error("Run the benchmark with the mock WDIO configuration");
    }
    const rows = [];
    const seconds = Number(process.env.SAMPLE_SECONDS ?? 65);
    if (!Number.isInteger(seconds) || seconds < 5 || seconds > 600) throw new Error("Invalid SAMPLE_SECONDS");
    this.timeout(6 * (seconds + 120) * 1000);
    const { timeOrigin, initialPaint } = await browser.execute(() => ({
      timeOrigin: performance.timeOrigin,
      initialPaint: performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? null,
    }));
    mkdirSync("test-results", { recursive: true });
    for (const scenario of ["several", "one", "none", "tray", "timeout", "unavailable"] as const) {
      try {
        await setupScenario(scenario);
        await browser.execute((scenario) => {
          performance.setResourceTimingBufferSize(8192);
          performance.clearResourceTimings();
          if (scenario !== "timeout") return;
          // Record a new failure even if a subsequent poll clears the error.
          const app = window as SampleWindow;
          if (!app.__distroStore) throw new Error("Distribution store is unavailable for timeout observation");
          app.__idleTimeout = {
            observed: false,
            unsubscribe: app.__distroStore.subscribe((state, previous) => {
              if (state.isTimeoutError && state.errorId !== previous.errorId) {
                app.__idleTimeout!.observed = true;
              }
            }),
          };
        }, scenario);
        await probe();
        const start = Date.now();
        const { processStartMs, ...counters } = await measure(binary, seconds);
        await probe();
        const startupMs = initialPaint == null ? null : Math.round(timeOrigin + initialPaint - processStartMs);
        const { requests, ...state } = await browser.execute(async (preflightBanner) => {
          // @ts-expect-error - Tauri global API in the desktop app
          const win = window.__TAURI__.window.getCurrentWindow();
          return {
            focused: await win.isFocused(), visible: await win.isVisible(),
            preflightFailed: !!document.querySelector(preflightBanner),
            timeoutObserved: (window as SampleWindow).__idleTimeout?.observed ?? false,
            requests: performance.getEntriesByType("resource").map((entry) => new URL(entry.name).pathname),
          };
        }, preflightSelectors.preflightBanner);
        expect(state.visible).toBe(scenario !== "tray");
        rows.push({
          scenario, ...counters, ...state, observationSeconds: (Date.now() - start) / 1000,
          ...desktopPolls(scenario, seconds, requests, state),
        });
        writeFileSync("test-results/desktop-baseline.json", JSON.stringify({
          binary: relative(process.cwd(), binary), initialPaint, startupMs, rows,
        }, null, 2));
      } finally {
        if (scenario === "timeout") {
          await browser.execute(() => {
            const app = window as SampleWindow;
            app.__idleTimeout?.unsubscribe();
            delete app.__idleTimeout;
          });
        }
        if (scenario === "tray") {
          await browser.execute(async () => {
            // @ts-expect-error - Tauri global API in the desktop app
            await window.__TAURI__.window.getCurrentWindow().show();
          });
        }
        await clearMockErrors();
      }
    }
    await safeRefresh();
    await waitForAppReady();
  });
});
