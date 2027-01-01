# Windows desktop resource measurements

These measurements for [#210](https://github.com/octasoft-ltd/wsl-ui/issues/210) exercise WSL UI, including its native tray and WebView2 processes. WSL responses are simulated. No live distributions, networks or virtual machines are required.

## Results on 31 December 2026

Windows 11 Pro build 26300, Ryzen 9 9950X3D (32 logical processors), 64 GB RAM, WebView2 159.0.4402.78, WSL 3.0.5 installed, Node 26.15.1, PowerShell 7.6.11. Both x64 debug builds used the packaged frontend, default polling intervals and a fresh WebView profile. Seven processes were present at the end of each sample.

The first value is from `b1786ad` and the second includes the changes through `b0c0243` and the Ukrainian bundle. Each row is one paired observation, rounded. Treat it as a comparison on this host. Expect variation in absolute values with GPU drivers, memory pressure, debug logging, desktop focus and WebView caching.

| Scenario | CPU, % of one core | Context switches/s | Working set, MiB | Private, MiB |
| --- | ---: | ---: | ---: | ---: |
| Visible, 3 running | 26.59 → 1.39 | 2,436 → 128 | 463 → 459 | 298 → 401 |
| Visible, 1 running | 25.78 → 0.98 | 2,446 → 131 | 464 → 454 | 283 → 340 |
| Visible, all stopped | 0.88 → 1.25 | 95 → 118 | 463 → 453 | 308 → 297 |
| Hidden in tray, 3 running | 28.03 → 0.82 | 2,197 → 107 | 463 → 465 | 279 → 411 |
| List requests time out | 33.03 → 1.47 | 2,626 → 270 | 474 → 481 | 330 → 496 |
| Preflight unavailable | 0.36 → 0.47 | 48 → 17 | 470 → 473 | 332 → 360 |

First contentful paint was 488 → 484 ms after the first WebView navigation. The second run also recorded 808 ms from process creation to paint. There is no process-start comparison for the first run. This measures the first frame with content, which can precede the distribution list.

The large change was in CPU with active cards. The online ring now pulses twice per transition. The operational and timeout indicators stay lit without continuous animation. In an intermediate run with the timeout indicator still pulsing, the timeout case used 14.43% of a core. In that same run, three running distributions used 1.77% and the tray used 0.09%. The private-byte figures varied substantially and went up in several cases. This experiment does not establish a memory improvement.

### Observed polling

The December runs used debug logs and configuration-store transitions. Counts span the entire sampler call, including PowerShell startup, CIM and counter setup. Each log interval was 73–79 seconds, rounded. The resource column counts top-level requests, each of which can perform multiple operations.

| Scenario | List | Resources | Health | Config | Skipped preflight polls |
| --- | ---: | ---: | ---: | ---: | ---: |
| 3 running | 8 → 7 | 15 → 15 | 8 → 7 | 1 → 1 | 0 → 0 |
| 1 running | 8 → 7 | 15 → 15 | 8 → 7 | 1 → 1 | 0 → 0 |
| All stopped | 8 → 7 | 0 → 0 | 8 → 7 | 1 → 1 | 0 → 0 |
| Tray | 0 → 0 | 0 → 0 | 0 → 0 | 1 → 0 | 0 → 0 |
| Timeouts | 3 → 3 | 9 → 10 | 7 → 8 | 1 → 1 | 0 → 0 |
| Unavailable | 0 → 0 | 0 → 0 | 0 → 0 | 1 → 0 | 29 → 0 |

The tray and failed preflight now suspend recurring configuration checks. Preflight also suppresses scheduling the unsuccessful polling attempts. The regular desktop tests exercise simultaneous tray refresh requests, verify that status animations settle and wait for the warning to clear on the next successful poll.

## Reproduction

Use an interactive Windows desktop with the normal Tauri build prerequisites, a matching WebView2 driver, PowerShell 7, Node 26 and `tauri-driver`. Quit any other copy of WSL UI first. Run from the project root in a fresh PowerShell session.

WDIO creates a fresh profile under `.cache` for each run. Its driver, app and workers use mock WSL and share isolated home, AppData and WebView2 directories. WDIO removes this profile after the run. To keep it for inspection, set `$env:WSL_UI_E2E_PROFILE` to a **new** directory name under an existing parent before running the test. Existing directories are rejected. Choose a fresh name each time.

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
npm ci --ignore-scripts
npm run tauri:build:debug
$env:WSL_UI_E2E_BINARY = (Resolve-Path 'src-tauri/target/debug/wsl-ui.exe').Path
$env:SAMPLE_SECONDS = '65'
npm run test:e2e -- --spec src/test/e2e/benchmarks/idle.ts
Copy-Item test-results/desktop-baseline.json test-results/desktop-debug.json

npm run tauri:build -- --no-bundle
$env:WSL_UI_E2E_BINARY = (Resolve-Path 'src-tauri/target/release/wsl-ui.exe').Path
npm run test:e2e -- --spec src/test/e2e/benchmarks/idle.ts
Copy-Item test-results/desktop-baseline.json test-results/desktop-release.json
```

For a target-specific build, use its actual path, such as `src-tauri/target/x86_64-pc-windows-msvc/release/wsl-ui.exe`. Both the driver and the sampler use `WSL_UI_E2E_BINARY`. Without an override WDIO prefers the debug binary. Close the PowerShell session when finished to clear these variables. To check the earlier `b1786ad` build, point the current runner at a separately built copy. Expect the tray and unavailable polling checks to catch the old behavior.

Save the JSON before each rerun. A failed run may leave a partial file. Check that the run passed and that the JSON names the expected binary and includes all six rows. Keep the window visible except when the script hides it. The script resets the mock state and reloads between cases, waits for the expected distribution count and gives the UI three seconds to settle. It simulates a three-second list timeout or a failed preflight in the final two cases.

- The app handles Tauri focus and blur events emitted by the runner because Windows can deny a background worker foreground access. The tray case calls the real hide command and checks native visibility. The JSON records actual native focus separately. A focus event in this test does not imply Windows granted keyboard focus.
- The external sampler takes snapshots of the app and all descendants approximately every five seconds for at least 65 seconds (66–71 seconds here). CPU is the sum of kernel and user time deltas for processes common to consecutive snapshots divided by elapsed wall time. Short-lived processes can be missed.
- Memory figures average the per-snapshot sum of working set and private bytes. Shared pages can be counted more than once in summed working sets. Private bytes include nonresident allocations.
- Context switches come from raw Windows thread counters for matching thread IDs in the process tree at both endpoints. They describe scheduling activity. Hardware wake-ups require a separate power trace. Missing or localized counters may yield `null`.
- The current harness counts WebView2 resource timing entries for Tauri IPC requests after the initial load. It checks for a mock-mode probe at both ends of every sample so missing timing data fails the test. The counts work at any log level. Skipped preflight attempts never reach IPC, so the historical skipped-polls column is absent from the new JSON.
- The default 65-second sample must capture all four poll types with running distributions. The timeout case also requires a new list timeout in the application store during sampling (`timeoutObserved`). The unavailable case waits for the preflight warning and verifies it remains present at the end (`preflightFailed`). Shorter runs (minimum five seconds) can smoke-test instrumentation and active resource requests but may finish before the first timeout or the one-minute configuration timer.

## Regression checks

- Require zero periodic list, resource, health and config calls while hidden or unavailable after the settling period. Require zero resource calls while every distro is stopped. Check normal refresh after returning to the app and recovery after timeouts.
- On this setup, repeat a run when active idle CPU exceeds 2% of one logical core or hidden CPU exceeds 1%. These thresholds round up the two post-change observations. Reproduce a breach in two of three fresh profiles before investigating. Check for a recurring animation or hidden poll before changing the threshold.
- Compare the same hardware, build type and scenario order. Use the observed 453–481 MiB working-set range as a local reference. For private bytes and startup, collect multiple fresh profiles and inspect sustained growth before setting a limit. A single memory reading is insufficient to diagnose a leak.
- Before extrapolating to production, repeat with a release build, a dedicated Windows user, live WSL workloads and a process-filtered Windows Performance Recorder trace. Track Store hangs and fatal exits separately in [#202](https://github.com/octasoft-ltd/wsl-ui/issues/202).
