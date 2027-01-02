import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** One profile per WDIO launch, shared by the driver, app and test workers. */
export function createDesktopProfile(directory: string, retain?: string) {
  mkdirSync(directory, { recursive: true });
  const base = realpathSync(directory);
  const root = retain ? resolve(retain) : mkdtempSync(join(base, "desktop-"));
  // Never point the app at an existing profile, even on an explicit request.
  if (retain) mkdirSync(root);

  const env = {
    WSL_MOCK: "1",
    USERPROFILE: root,
    HOME: root,
    LOCALAPPDATA: join(root, "AppData", "Local"),
    APPDATA: join(root, "AppData", "Roaming"),
    WEBVIEW2_USER_DATA_FOLDER: join(root, "webview"),
  };
  function dispose() {
    if (retain) return;
    // Only delete our own generated directory. rm removes nested junctions
    // as links. Reject a replaced root and retry transient WebView file locks.
    if (dirname(root) !== base || realpathSync(root) !== root) {
      throw new Error("Refusing to remove a redirected desktop test profile");
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  try {
    for (const path of [env.LOCALAPPDATA, env.APPDATA, env.WEBVIEW2_USER_DATA_FOLDER]) {
      mkdirSync(path, { recursive: true });
    }
  } catch (error) {
    dispose();
    throw error;
  }
  return { env, dispose };
}
