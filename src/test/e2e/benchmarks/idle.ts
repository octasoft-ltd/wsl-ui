/**
 * Opt-in Windows/WebView2 idle comparison, outside the default spec glob.
 * Uses mock WSL and the normal app, tray, logging and polling code.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  clearMockErrors, resetMockState, safeRefresh, setMockError,
  waitForAppReady,
} from "../utils";

type Scenario = "several" | "one" | "none" | "tray" | "timeout" | "unavailable";

async function measure(log: string, seconds: number) {
  // The desktop logger rotates at 40 kB. Reading just the end of the file
  // loses the busiest periods, especially when several distros are running.
  let previous = readFileSync(log, "utf8");
  let entries = "";
  const collect = () => {
    const current = readFileSync(log, "utf8");
    entries += current.startsWith(previous) ? current.slice(previous.length) : current;
    previous = current;
  };
  const timer = setInterval(collect, 100);
  try {
    const { stdout } = await promisify(execFile)("pwsh", [
      "-NoProfile", "-NonInteractive", "-File", "scripts/measure-desktop.ps1",
      "-Binary", "src-tauri/target/debug/wsl-ui.exe", "-Seconds", String(seconds),
    ], { encoding: "utf8", windowsHide: true, timeout: (seconds + 90) * 1000 });
    collect();
    return { counters: JSON.parse(stdout), entries };
  } finally {
    clearInterval(timer);
  }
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
    await $("main").waitForDisplayed({ timeout: 10000 });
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
    if (!process.env.LOCALAPPDATA || process.env.WSL_MOCK !== "1") {
      throw new Error("Use the isolated Windows profile described in the measurement guide");
    }
    const profile = process.env.LOCALAPPDATA;
    const log = join(profile, "wsl-ui/logs/wsl-ui.log");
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
      await setupScenario(scenario);
      const start = Date.now();
      await browser.execute(() => {
        const w = window as Window & { pendingChecks?: number };
        w.pendingChecks = 0;
        // @ts-expect-error - Store exposed for desktop testing
        window.__configPendingStore.subscribe((state: { isChecking: boolean }, prev: { isChecking: boolean }) => {
          if (state.isChecking && !prev.isChecking) w.pendingChecks = (w.pendingChecks ?? 0) + 1;
        });
      });
      const { counters: { processStartMs, ...counters }, entries } = await measure(log, seconds);
      const startupMs = initialPaint == null ? null : Math.round(timeOrigin + initialPaint - processStartMs);
      const state = await browser.execute(async () => {
        // @ts-expect-error - Tauri global API in the desktop app
        const win = window.__TAURI__.window.getCurrentWindow();
        return {
          configChecks: (window as Window & { pendingChecks?: number }).pendingChecks,
          focused: await win.isFocused(), visible: await win.isVisible(),
        };
      });
      expect(state.visible).toBe(scenario !== "tray");
      rows.push({
        scenario, ...counters, ...state, logSeconds: (Date.now() - start) / 1000,
        list: entries.split("[wslService] Listing distributions").length - 1,
        resources: entries.split("[wslService] Getting resource stats").length - 1,
        health: entries.split("[wslService] Getting WSL health").length - 1,
        preflightSkips: entries.split("WSL preflight not ready").length - 1,
      });
      writeFileSync("test-results/desktop-baseline.json", JSON.stringify({ initialPaint, startupMs, rows }, null, 2));
      if (scenario === "tray") {
        await browser.execute(async () => {
          // @ts-expect-error - Tauri global API in the desktop app
          await window.__TAURI__.window.getCurrentWindow().show();
        });
      }
      await clearMockErrors();
    }
    await safeRefresh();
    await waitForAppReady();
  });
});
