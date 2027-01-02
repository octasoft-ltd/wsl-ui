/**
 * Exercise the real Windows close request and on-disk settings with mock WSL.
 * A WebView refresh alone would keep Rust's cached preferences alive.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { actions, standardSetup } from "../base";
import {
  clearMockErrors,
  selectors,
  setMockError,
  switchToMainWindow,
  waitForAppReady,
  waitForDistroState,
  waitForSettingsSaved,
} from "../utils";

const toggle = (name: string) =>
  $(selectors.distroCardByName(name)).$('[data-testid="keep-alive-toggle"]');

async function testSettingsFile(): Promise<string> {
  const root = process.env.WSL_UI_E2E_PROFILE_ROOT;
  if (!root || process.env.WSL_MOCK !== "1") throw new Error("A disposable WDIO profile is required");
  const logPath = await browser.execute(async () => {
    // @ts-expect-error - Tauri API in the desktop test application
    const { invoke } = window.__TAURI__.core;
    if (!await invoke("is_mock_mode_cmd")) throw new Error("Mock WSL required");
    return await invoke("get_log_path") as string;
  });
  const file = join(root, "AppData", "Local", "wsl-ui", "settings.json");
  // Check both the driver's live profile and the resolved file before writing.
  if (join(logPath, "..", "settings.json") !== file || realpathSync(file) !== file) {
    throw new Error("Settings file is outside the disposable desktop profile");
  }
  return file;
}

async function restartApp() {
  await browser.reloadSession();
  // A replacement session can attach before the main WebView navigates.
  await switchToMainWindow();
  await waitForAppReady();
  await testSettingsFile();
}

// CloseMainWindow sends the same WM_CLOSE as the title bar. Never target a
// window by its title alone or grant the WebView extra permissions for tests.
function closeMainWindow(expectExit: boolean) {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $binary = $env:WSL_UI_E2E_BINARY
    $apps = @(Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($binary)) |
      Where-Object { $_.Path -eq $binary -and $_.MainWindowHandle })
    if ($apps.Count -ne 1 -or !$apps[0].CloseMainWindow()) { throw 'No unique desktop test window' }
    if ($env:EXPECT_EXIT -eq 'yes' -and !$apps[0].WaitForExit(10000)) { throw 'App did not exit' }
    $apps[0].Id
  `], {
    env: { ...process.env, EXPECT_EXIT: expectExit ? "yes" : "no" },
    encoding: "utf8", windowsHide: true, timeout: 15000,
  }).trim();
}

async function tryRename() {
  await actions.openRenameDialog("Debian");
  await $(selectors.renameNameInput).setValue("Debian-QA");
  for (const selector of [selectors.renameUpdateTerminal, selectors.renameUpdateShortcut]) {
    if (await $(selector).isSelected()) await $(selector).click();
  }
  await $(selectors.renameConfirmButton).click();
}

describe("@smoke Desktop lifecycle", function () {
  let file: string;
  let original: string;

  before(async function () {
    if (process.platform !== "win32") return this.skip();
    await standardSetup();
    file = await testSettingsFile();
    original = readFileSync(file, "utf8");
  });

  afterEach(async () => {
    chmodSync(file, 0o600);
    writeFileSync(file, original);
    await restartApp();
  });

  it("minimizes, restores and quits with a hidden popup, then remembers the switch on launch", async () => {
    const chooseCloseAction = async (action: string) => {
      await actions.goToSettings();
      await $('[data-testid="settings-tab-app"]').click();
      await $('input[name="closeAction"][value="' + action + '"]').click();
      await waitForSettingsSaved();
      await actions.goBackFromSettings();
    };
    await toggle("Debian").click();
    await expect(toggle("Debian")).toHaveAttribute("aria-busy", "false");
    await expect(toggle("Debian")).toHaveAttribute("aria-checked", "true");
    await chooseCloseAction("minimize");
    await actions.openQuickActionsMenu("Ubuntu");
    await actions.closeQuickActionsMenu();

    const pid = closeMainWindow(false);
    await browser.waitUntil(() => browser.execute(async () => {
      // @ts-expect-error - Tauri API in the desktop test application
      const win = window.__TAURI__.window.getCurrentWindow();
      return !await win.isVisible() || await win.isMinimized();
    }), { timeoutMsg: "The app did not minimize" });
    await browser.execute(async () => {
      // @ts-expect-error - Tauri API in the desktop test application
      const win = window.__TAURI__.window.getCurrentWindow();
      await win.show();
      await win.setFocus();
    });

    await chooseCloseAction("quit");
    expect(closeMainWindow(true)).toBe(pid);
    await restartApp();
    await waitForDistroState("Debian", "OFFLINE");
    await expect(toggle("Debian")).toHaveAttribute("aria-checked", "true");
    await expect(toggle("Alpine")).toHaveAttribute("aria-checked", "false");
    await actions.goToSettings();
    await $('[data-testid="settings-tab-app"]').click();
    await expect($('input[name="closeAction"][value="quit"]')).toBeSelected();
    await actions.goBackFromSettings();
    closeMainWindow(true);
  });

  it("discards an unverified choice when the user opens Settings during a timeout", async () => {
    const saved = JSON.parse(original);
    await setMockError("list_running", "timeout", 3000);
    try {
      await toggle("Ubuntu").click();
      await expect(toggle("Ubuntu")).toHaveAttribute("aria-busy", "true");
      await actions.goToSettings();
      await browser.waitUntil(() => browser.execute(() => {
        // @ts-expect-error - Store exposed to the desktop runner
        return window.__settingsStore.getState().keepAlivePending.length === 0;
      }), { timeoutMsg: "The pending Keep running request did not settle" });
    } finally {
      await clearMockErrors();
    }
    await actions.goBackFromSettings();
    await expect(toggle("Ubuntu")).toHaveAttribute("aria-checked", "false");
    const after = JSON.parse(readFileSync(file, "utf8"));
    expect(after.keepAliveDistroIds).toEqual(saved.keepAliveDistroIds);
    expect(after.keepAliveDistros).toEqual(saved.keepAliveDistros);
  });

  it("preserves legacy choices after a failed write and migrates them on retry", async () => {
    const legacy = JSON.stringify({
      ...JSON.parse(original), keepAliveDistros: ["Debian", "Alpine"], keepAliveDistroIds: [],
    });
    writeFileSync(file, legacy);
    chmodSync(file, 0o444);
    await restartApp();
    await expect(toggle("Debian")).toHaveAttribute("aria-checked", "true");
    await toggle("Ubuntu").click();
    await expect($(selectors.notificationMessage)).toHaveText(expect.stringContaining("Failed to write settings"));
    await expect(toggle("Ubuntu")).toHaveAttribute("aria-checked", "false");
    await $(selectors.notificationDismissButton).click();
    // The banner collapses before unmounting, moving the Quick Actions target.
    await expect($(selectors.notificationBanner)).not.toExist();

    await tryRename();
    await expect($(selectors.renameError)).toHaveText(expect.stringContaining("Failed to write settings"));
    expect(readFileSync(file, "utf8")).toBe(legacy);
    await expect(toggle("Debian")).toHaveAttribute("aria-checked", "true");
    await expect($(selectors.distroCardByName("Debian-QA"))).not.toExist();

    chmodSync(file, 0o600);
    await $(selectors.renameConfirmButton).click();
    await expect($(selectors.renameDialog)).not.toExist();
    await expect(toggle("Debian-QA")).toHaveAttribute("aria-checked", "true");
    await expect(toggle("Alpine")).toHaveAttribute("aria-checked", "true");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved.keepAliveDistros).toEqual(["Alpine"]);
    expect(saved.keepAliveDistroIds).toHaveLength(1);
  });

  it("leaves damaged settings intact and blocks rename and delete until recovery", async () => {
    const damaged = '{"keepAliveDistros":["Debian"';
    writeFileSync(file, damaged);
    await restartApp();
    // The fallback defaults show the first-run prompt. Declining attempts a save.
    await $('[data-testid="telemetry-decline-button"]').click();
    await expect($('[data-testid="telemetry-opt-in-dialog"]')).not.toExist();
    expect(readFileSync(file, "utf8")).toBe(damaged);

    await tryRename();
    await expect($(selectors.renameError)).toHaveText(expect.stringContaining("Repair or restore"));
    await $(selectors.renameCancelButton).click();
    await $(selectors.distroCardByName("Debian")).$(selectors.deleteButton).click();
    await $(selectors.dialogConfirmButton).click();
    await expect($(selectors.errorMessage)).toHaveText(expect.stringContaining("Repair or restore"));
    await expect($(selectors.distroCardByName("Debian"))).toBeDisplayed();
    expect(readFileSync(file, "utf8")).toBe(damaged);
  });
});
