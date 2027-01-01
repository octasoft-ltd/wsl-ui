import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createDesktopProfile } from "../../scripts/desktop-profile";

describe("desktop test profile", () => {
  const cache = resolve(".cache");
  let directory: string;
  beforeEach(() => {
    mkdirSync(cache, { recursive: true });
    directory = mkdtempSync(join(cache, "profile-test-"));
  });
  afterEach(() => {
    if (directory && dirname(directory) === cache) rmSync(directory, { recursive: true, force: true });
  });

  it("isolates mock settings, WebView and home paths per run without changing the launcher", () => {
    const before = { ...process.env };
    const first = createDesktopProfile(directory);
    const second = createDesktopProfile(directory);
    const env = first.env;
    expect(env.WSL_MOCK).toBe("1");
    expect(env.USERPROFILE).toBeTruthy();
    expect(dirname(env.USERPROFILE)).toBe(directory);
    expect(env.HOME).toBe(env.USERPROFILE);
    expect(env.LOCALAPPDATA).toBe(join(env.USERPROFILE, "AppData", "Local"));
    expect(env.APPDATA).toBe(join(env.USERPROFILE, "AppData", "Roaming"));
    expect(env.WEBVIEW2_USER_DATA_FOLDER).toBe(join(env.USERPROFILE, "webview"));
    for (const folder of [env.LOCALAPPDATA, env.APPDATA, env.WEBVIEW2_USER_DATA_FOLDER]) {
      expect(statSync(folder).isDirectory()).toBe(true);
    }
    expect(env).not.toHaveProperty("PATH");
    expect(env.LOCALAPPDATA).not.toBe(second.env.LOCALAPPDATA);
    expect(Object.keys(env).every(key => process.env[key] === before[key])).toBe(true);
    first.dispose();
    expect(existsSync(env.USERPROFILE)).toBe(false);
    expect(existsSync(second.env.USERPROFILE)).toBe(true);
    second.dispose();
  });

  it("refuses to reuse an existing profile and retains a fresh explicit benchmark profile", () => {
    const retained = join(directory, "retained");
    const profile = createDesktopProfile(directory, retained);
    expect(profile.env.USERPROFILE).toBe(retained);
    const settings = join(profile.env.LOCALAPPDATA, "settings.json");
    writeFileSync(settings, "sentinel");
    profile.dispose();
    expect(() => createDesktopProfile(directory, retained)).toThrow();
    expect(readFileSync(settings, "utf8")).toBe("sentinel");
  });

  it("leaves a directory outside the disposable profile intact through a junction", () => {
    const target = join(directory, "other-profile");
    mkdirSync(target);
    const settings = join(target, "settings.json");
    writeFileSync(settings, "sentinel");
    const profile = createDesktopProfile(directory);
    symlinkSync(target, join(profile.env.APPDATA, "link"), "junction");
    profile.dispose();
    expect(readFileSync(settings, "utf8")).toBe("sentinel");
    expect(existsSync(profile.env.USERPROFILE)).toBe(false);
  });

  it("rejects a root replaced with a junction to a different profile", () => {
    const profile = createDesktopProfile(directory);
    const other = createDesktopProfile(directory);
    renameSync(profile.env.USERPROFILE, join(directory, "original"));
    symlinkSync(other.env.USERPROFILE, profile.env.USERPROFILE, "junction");
    expect(() => profile.dispose()).toThrow(/redirected/);
    expect(existsSync(other.env.APPDATA)).toBe(true);
  });
});
