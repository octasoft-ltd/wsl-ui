import type { Reporters } from "@wdio/types";
import * as path from "path";
import * as fs from "fs";
import { fileURLToPath } from "url";
import { spawn, spawnSync, type ChildProcess } from "child_process";
import video from "wdio-video-reporter";
import { Key, SevereServiceError } from "webdriverio";
import { assertDriverPortFree, getWebViewRuntimeVersion } from "./scripts/webview-runtime";
import { createDesktopProfile } from "./scripts/desktop-profile";
import { switchToMainWindow, waitForAppReady } from "./src/test/e2e/utils";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Verbose mode - set VERBOSE=1 to see full debug output
const isVerbose = process.env.VERBOSE === "1";

// Video recording mode - set RECORD_VIDEO=1 to enable video recording
const recordVideo = process.env.RECORD_VIDEO === "1";

// Store tauri-driver process reference
let tauriDriver: ChildProcess | null = null;
let profile: ReturnType<typeof createDesktopProfile> | undefined;
const driverPort = 4444;
const nativePort = 4445;

/**
 * Kill a process and all its children on Windows
 */
function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    // Use taskkill with /T flag to kill the process tree
    spawnSync("taskkill", ["/F", "/T", "/PID", pid.toString()], {
      stdio: "ignore",
    });
  } else {
    // On Unix, try to kill the process group
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Fallback to regular kill
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Process may already be dead
      }
    }
  }
}

/**
 * Get the installed WebView2 runtime version from the Windows registry.
 * Returns the full version string (e.g., "145.0.3800.70") or null if not found.
 */
function getInstalledWebViewVersion(): string | null {
  if (process.platform !== "win32") return null;

  return getWebViewRuntimeVersion((key) => {
    const result = spawnSync("reg", ["query", key, "/v", "pv"], {
      encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"],
    });
    return result.status === 0 ? result.stdout : null;
  });
}

/**
 * Get the version of the local msedgedriver.exe.
 * Returns the full version string or null if not found/runnable.
 */
function getEdgeDriverVersion(driverPath: string): string | null {
  if (!fs.existsSync(driverPath)) return null;

  const result = spawnSync(driverPath, ["--version"], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  if (result.status !== 0) return null;

  // Output is like "Microsoft Edge WebDriver 143.0.3774.0 (...)"
  const match = result.stdout.match(/(\d+\.\d+\.\d+\.\d+)/);
  return match ? match[1] : null;
}

/**
 * Ensure msedgedriver.exe matches the installed WebView2 runtime version.
 * Downloads the correct version automatically if there's a mismatch.
 */
async function ensureEdgeDriver(): Promise<void> {
  if (process.platform !== "win32") return;

  const driverPath = path.join(__dirname, "msedgedriver.exe");
  const edgeVersion = getInstalledWebViewVersion();

  if (!edgeVersion) {
    console.warn(
      "Could not detect WebView2 runtime version. Skipping driver version check."
    );
    return;
  }

  const driverVersion = getEdgeDriverVersion(driverPath);
  const edgeMajor = edgeVersion.split(".")[0];
  const driverMajor = driverVersion?.split(".")[0];

  if (driverVersion && edgeMajor === driverMajor) {
    if (isVerbose) {
      console.log(
        `Edge driver version ${driverVersion} matches WebView2 ${edgeVersion}`
      );
    }
    return;
  }

  console.log(
    driverVersion
      ? `Edge driver ${driverVersion} does not match WebView2 ${edgeVersion} — updating...`
      : `Edge driver not found — downloading for WebView2 ${edgeVersion}...`
  );

  // Windows PowerShell can inherit the PowerShell 7 Archive module. Its
  // ExtractToDirectory overload is missing in .NET Framework, and the old
  // command sometimes reported success without writing the driver.
  const staging = fs.mkdtempSync(path.join(__dirname, "msedgedriver-"));
  const zipPath = path.join(staging, "driver.zip");
  const extractedExe = path.join(staging, "msedgedriver.exe");
  const url = `https://msedgedriver.microsoft.com/${edgeVersion}/edgedriver_win64.zip`;
  try {
    const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
      $ErrorActionPreference = 'Stop'
      $ProgressPreference = 'SilentlyContinue'
      $env:PSModulePath = "$PSHOME\\Modules"
      Invoke-WebRequest -UseBasicParsing -Uri $env:EDGE_DRIVER_URL -OutFile $env:EDGE_DRIVER_ZIP
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      $archive = [IO.Compression.ZipFile]::OpenRead($env:EDGE_DRIVER_ZIP)
      try {
        $entry = $archive.GetEntry('msedgedriver.exe')
        if (!$entry) { throw 'Missing msedgedriver.exe in downloaded archive' }
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $env:EDGE_DRIVER_EXE)
      } finally {
        $archive.Dispose()
      }
      $signature = Get-AuthenticodeSignature -LiteralPath $env:EDGE_DRIVER_EXE
      if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notlike 'CN=Microsoft Corporation,*') {
        throw 'Expected a Microsoft-signed Edge WebDriver'
      }
    `], {
      env: { ...process.env, EDGE_DRIVER_URL: url, EDGE_DRIVER_ZIP: zipPath, EDGE_DRIVER_EXE: extractedExe },
      encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 120000,
    });
    if (result.error || result.status !== 0 || !fs.existsSync(extractedExe)) {
      throw new Error(`Could not install Edge WebDriver from ${url}: ${result.error?.message || result.stderr || "missing executable"}`);
    }
    const newVersion = getEdgeDriverVersion(extractedExe);
    if (newVersion !== edgeVersion) {
      throw new Error(`Expected Edge WebDriver ${edgeVersion}, received ${newVersion}`);
    }
    fs.copyFileSync(extractedExe, driverPath);
    console.log(`Edge WebDriver updated to ${newVersion}`);
  } finally {
    fs.rmSync(zipPath, { force: true });
    fs.rmSync(extractedExe, { force: true });
    fs.rmdirSync(staging);
  }
}

/**
 * Find the Tauri application binary based on the current platform
 */
function findTauriBinary(): string {
  if (process.env.WSL_UI_E2E_BINARY) {
    const binaryPath = path.resolve(process.env.WSL_UI_E2E_BINARY);
    if (!fs.statSync(binaryPath).isFile()) throw new Error("WSL_UI_E2E_BINARY must point to an executable");
    return binaryPath;
  }
  const targetDir = path.join(__dirname, "src-tauri", "target");
  // The binary name comes from Cargo.toml, not the product name
  const binaryName = "wsl-ui";
  const productName = "WSL UI";

  // Check for debug build first, then release (debug is more up-to-date during development)
  const buildTypes = ["debug", "release"];

  for (const buildType of buildTypes) {
    let binaryPath: string;

    if (process.platform === "win32") {
      binaryPath = path.join(targetDir, buildType, `${binaryName}.exe`);
    } else if (process.platform === "darwin") {
      binaryPath = path.join(
        targetDir,
        buildType,
        "bundle",
        "macos",
        `${productName}.app`,
        "Contents",
        "MacOS",
        productName
      );
    } else {
      // Linux
      binaryPath = path.join(targetDir, buildType, binaryName);
    }

    if (fs.existsSync(binaryPath)) {
      return binaryPath;
    }
  }

  throw new Error(
    `Could not find Tauri binary. Please build the app first with 'npm run tauri build' or 'npm run tauri build -- --debug'`
  );
}

const application = findTauriBinary();

export const config: WebdriverIO.Config = {
  //
  // ====================
  // Runner Configuration
  // ====================
  runner: "local",
  tsConfigPath: "./tsconfig.e2e.json",

  //
  // ==================
  // Specify Test Files
  // ==================
  specs: ["./src/test/e2e/specs/**/*.spec.ts"],
  // Limit smoke runs to the workers containing @smoke cases. Each worker
  // starts a native app, even when Mocha filters out all of its tests.
  suites: {
    smoke: [
      "./src/test/e2e/specs/desktop-lifecycle.spec.ts",
      "./src/test/e2e/specs/distro-list.spec.ts",
      "./src/test/e2e/specs/distro-actions.spec.ts",
      "./src/test/e2e/specs/quick-actions.spec.ts",
      "./src/test/e2e/specs/settings.spec.ts",
    ],
  },
  // Exclude screenshot and demo specs from normal test runs (run explicitly via npm scripts)
  // Use INCLUDE_ALL_SPECS=1 to override exclusions (used by demo/screenshot scripts)
  exclude: process.env.INCLUDE_ALL_SPECS === "1" ? [] : [
    "./src/test/e2e/specs/screenshots.spec.ts",
    "./src/test/e2e/specs/demo.spec.ts",
  ],

  //
  // ============
  // Capabilities
  // ============
  maxInstances: 1,
  capabilities: [
    {
      // Use tauri-driver which implements WebDriver protocol
      "tauri:options": {
        application,
      },
      // Ensure sequential test execution
      "wdio:maxInstances": 1,
    },
  ],

  //
  // ===================
  // Test Configurations
  // ===================
  logLevel: isVerbose ? "info" : "error",
  bail: 0,
  waitforTimeout: 10000,
  connectionRetryTimeout: 120000,
  connectionRetryCount: 3,

  // Use tauri-driver as the WebDriver server
  port: driverPort,
  hostname: "127.0.0.1",

  //
  // Framework
  // =========
  framework: "mocha",
  reporters: [
    // Always include spec reporter - without it, tests hang due to output buffering issues
    "spec",
    [
      "junit",
      {
        outputDir: "./test-results",
        outputFileFormat: function (options: { cid: string }) {
          return `e2e-results-${options.cid}.xml`;
        },
      },
    ],
    // Video reporter - only enabled when RECORD_VIDEO=1
    ...(recordVideo
      ? [
          [
            video,
            {
              saveAllVideos: true,
              // Slow down video playback (1 = normal, 2 = half speed)
              videoSlowdownMultiplier: parseInt(process.env.VIDEO_SPEED || "1"),
              outputDir: "./docs/videos",
              videoRenderTimeout: 60000,
              // Preserve original resolution (default downscales to 1200px)
              videoScale: "-1:-1",
              // Use mp4 for better quality/compatibility
              videoFormat: "mp4",
              // Store temp screenshots in test-results (easier to gitignore/clean)
              rawPath: "./test-results/.video-screenshots",
            },
          ] satisfies Reporters.ReporterEntry,
        ]
      : []),
  ],
  mochaOpts: {
    ui: "bdd",
    // Extended timeout for demo video recording (5 minutes)
    timeout: process.env.RECORD_VIDEO === "1" ? 300000 : 60000,
  },

  //
  // =====
  // Hooks
  // =====
  /**
   * Gets executed once before all workers get launched.
   */
  onPrepare: async function (options) {
    // WebdriverIO logs ordinary hook errors and continues launching workers.
    // Stop here so they cannot connect to a different session on a busy port.
    try {
      await assertDriverPortFree(driverPort);
      await assertDriverPortFree(nativePort);
      await ensureEdgeDriver();
      profile = createDesktopProfile(path.join(__dirname, ".cache"), process.env.WSL_UI_E2E_PROFILE);
      // WDIO forks its workers after onPrepare. Keep their profile and binary
      // identical to the driver's without changing the launcher's environment.
      Object.assign(options.runnerEnv ??= {}, profile.env, {
        WSL_UI_E2E_BINARY: application,
        WSL_UI_E2E_PROFILE_ROOT: profile.env.USERPROFILE,
      });
    } catch (error) {
      throw new SevereServiceError(error instanceof Error ? error.message : String(error));
    }

    if (isVerbose) {
      console.log("Starting tauri-driver...");
    }

    // Path to msedgedriver in project directory
    const msedgedriverPath = path.join(__dirname, "msedgedriver.exe");

    // Spawn tauri-driver with native driver path
    const args = ["--port", String(driverPort), "--native-port", String(nativePort)];
    if (fs.existsSync(msedgedriverPath)) args.push("--native-driver", msedgedriverPath);

    const driver = spawn("tauri-driver", args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...profile.env },
    });
    tauriDriver = driver;
    await new Promise<void>((resolve, reject) => {
      driver.once("spawn", resolve);
      driver.once("error", (error) => reject(new SevereServiceError(error.message)));
    });

    // Always consume tauri-driver output to prevent pipe buffer from filling up and causing hangs
    // Only log to console in verbose mode
    tauriDriver.stdout?.on("data", (data) => {
      if (isVerbose) {
        console.log(`[tauri-driver] ${data}`);
      }
    });

    tauriDriver.stderr?.on("data", (data) => {
      if (isVerbose) {
        console.error(`[tauri-driver] ${data}`);
      }
    });

    // Wait for tauri-driver to be ready
    await new Promise((resolve) => setTimeout(resolve, 2000));
    if (driver.exitCode !== null || driver.signalCode !== null) {
      throw new SevereServiceError(`tauri-driver stopped during startup (${driver.exitCode ?? driver.signalCode})`);
    }
    if (isVerbose) {
      console.log("tauri-driver started");
    }
  },

  /**
   * Gets executed after all workers have shut down.
   */
  onComplete: async function () {
    if (isVerbose) {
      console.log("Stopping tauri-driver...");
    }
    if (tauriDriver?.pid && tauriDriver.exitCode === null && tauriDriver.signalCode === null) {
      killProcessTree(tauriDriver.pid);
      tauriDriver = null;
    }
    profile?.dispose();
    profile = undefined;

    // Rename demo video to consistent filename
    if (recordVideo) {
      const videoDir = path.join(__dirname, "docs", "videos");
      const finalName = "wsl-ui-demo.mp4";

      // Wait for video rendering to complete (retry with delays)
      const maxRetries = 30;
      const retryDelay = 1000; // 1 second

      for (let attempt = 0; attempt < maxRetries; attempt++) {
        try {
          if (!fs.existsSync(videoDir)) {
            await new Promise(resolve => setTimeout(resolve, retryDelay));
            continue;
          }

          const files = fs.readdirSync(videoDir);
          // Find all wsl-ui video files and get the most recent one
          const videoFiles = files
            .filter(f => f.startsWith("wsl-ui") && f.endsWith(".mp4") && f !== finalName)
            .map(f => ({
              name: f,
              mtime: fs.statSync(path.join(videoDir, f)).mtime.getTime()
            }))
            .sort((a, b) => b.mtime - a.mtime);

          if (videoFiles.length === 0) {
            await new Promise(resolve => setTimeout(resolve, retryDelay));
            continue;
          }

          const latestVideo = videoFiles[0].name;
          const oldPath = path.join(videoDir, latestVideo);
          const newPath = path.join(videoDir, finalName);

          // Remove existing demo file if it exists
          if (fs.existsSync(newPath)) {
            fs.unlinkSync(newPath);
          }

          // Try to rename - will fail if file is locked
          fs.renameSync(oldPath, newPath);
          console.log(`\nDemo video saved: docs/videos/${finalName}\n`);

          // Clean up any other old wsl-ui video files
          for (let i = 1; i < videoFiles.length; i++) {
            const oldFile = path.join(videoDir, videoFiles[i].name);
            try {
              if (fs.existsSync(oldFile)) {
                fs.unlinkSync(oldFile);
              }
            } catch {
              // Ignore cleanup errors
            }
          }

          break; // Success - exit retry loop
        } catch (err) {
          if (attempt < maxRetries - 1) {
            console.log(`Waiting for video to finish rendering... (${attempt + 1}/${maxRetries})`);
            await new Promise(resolve => setTimeout(resolve, retryDelay));
          } else {
            console.error("Could not rename video file:", err);
          }
        }
      }
    }
  },

  /**
   * Gets executed before test execution begins.
   */
  before: async function () {
    // WebView2's native elementClear can leave React's controlled value unchanged.
    // Replace editable values through real keyboard input, including number inputs
    // whose change handler may restore a default immediately after deletion.
    const selectEditableValue = async (element: WebdriverIO.Element): Promise<boolean> => {
      const tag = await element.getTagName();
      const type = tag === "input" ? (await element.getAttribute("type")) || "text" : "";
      if (tag !== "textarea" && !(tag === "input" &&
        ["text", "search", "url", "tel", "email", "password", "number"].includes(type))) {
        return false;
      }
      await element.click();
      await browser.keys([Key.Ctrl, "a"]);
      return true;
    };

    browser.overwriteCommand("clearValue", async function (originalCommand) {
      if (!(await selectEditableValue(this))) return originalCommand();
      await browser.keys(Key.Backspace);
    }, { attachToElement: true });

    browser.overwriteCommand("setValue", async function (originalCommand, value, options) {
      if (!(await selectEditableValue(this))) return originalCommand(value, options);
      if (String(value) === "") {
        await browser.keys(Key.Backspace);
      } else {
        await this.addValue(value, options);
      }
    }, { attachToElement: true });

    // A WebDriver session may start before the main document or stores exist.
    await switchToMainWindow();
    await waitForAppReady();
  },

  /**
   * Hook that gets executed after the test
   */
  afterTest: async function (
    test: { title: string; parent: string },
    _context: unknown,
    result: { passed: boolean }
  ) {
    // Take screenshot on failure
    if (!result.passed) {
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
      // Test titles can contain path separators (e.g. GB/TB) and other characters
      // that Windows rejects in filenames. Keep the screenshot in this directory.
      const screenshotName = `${test.parent}-${test.title}-${timestamp}`
        .replace(/[<>:"/\\|?*\u0000-\u001f\s]+/g, "_");
      const screenshotDir = path.join(__dirname, "test-results", "screenshots");

      if (!fs.existsSync(screenshotDir)) {
        fs.mkdirSync(screenshotDir, { recursive: true });
      }

      await browser.saveScreenshot(path.join(screenshotDir, `${screenshotName}.png`));
    }
  },
};




