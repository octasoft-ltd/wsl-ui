/**
 * How often the Docker window refreshes, derived from the app's polling settings.
 *
 * The Docker window used to carry its own hard-coded numbers (10s / 30s / 120s), so
 * Settings → Polling had no effect on it: someone who slowed the app down to save
 * battery still paid a WSL shell every few seconds, and someone who asked for a faster
 * refresh saw nothing change. The cadence still adapts to what is on screen — that part
 * is useful — but it adapts *around* the configured interval instead of ignoring it.
 *
 * Kept separate from `pollingStore`/`usePolling` because those belong to the main window:
 * the Docker window is a second webview with its own store, showing one distribution, and
 * it stops everything when its window is hidden.
 */

import { DEFAULT_POLLING_INTERVALS } from "../types/polling";

/** Below this, refreshing would be a spawn storm rather than a status view. */
export const MIN_DOCKER_REFRESH_MS = 5_000;
/** The slowest the Docker window will ever tick, however large the multiplier. */
export const MAX_DOCKER_REFRESH_MS = 10 * 60_000;

export interface DockerRefreshInputs {
  /** `settings.pollingIntervals.docker` */
  baseMs: number;
  /** The global "automatic refresh" switch in Settings → Polling. */
  pollingEnabled: boolean;
  /** The snapshot has answered at least once, so `engineAvailable` means something. */
  engineKnown: boolean;
  engineAvailable: boolean;
  hasRunningContainers: boolean;
  /**
   * True while the `docker events` stream is connected. Changes then arrive
   * immediately, so the timer is only a slow safety reconciliation.
   */
  eventsConnected?: boolean;
  /**
   * When the engine is unavailable, a stopped daemon is likely to be started
   * from a terminal by the user; retry quickly. A missing installation or a
   * permission problem cannot fix itself on that timescale.
   */
  engineErrorKind?: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function normalize(baseMs: number): number {
  // A settings file from before this option existed (or a nonsense value) falls back to the
  // documented default, not to the fastest interval the select offers.
  return Number.isFinite(baseMs) && baseMs > 0 ? baseMs : DEFAULT_POLLING_INTERVALS.docker;
}

/**
 * The interval between silent snapshot refreshes, or `null` for "do not schedule any".
 *
 * - with the switch off there is no polling anywhere in the app, and the window still
 *   refreshes on focus, on becoming visible and after every action it takes itself;
 * - containers running is what people watch, so it ticks three times as fast;
 * - no engine to read is the slow case on purpose: each tick is a WSL shell spawn, and a
 *   distribution where Docker is not installed gives the same answer every time.
 */
export function dockerRefreshIntervalMs(input: DockerRefreshInputs): number | null {
  const base = normalize(input.baseMs);
  if (!input.pollingEnabled) return null;
  if (input.engineKnown && !input.engineAvailable) {
    if (input.engineErrorKind === "daemonUnavailable") {
      // The user can start dockerd from a terminal at any moment; detect it
      // quickly instead of waiting for the no-engine backoff.
      return clamp(Math.round(base / 6), MIN_DOCKER_REFRESH_MS, 30_000);
    }
    return clamp(base * 4, MIN_DOCKER_REFRESH_MS, MAX_DOCKER_REFRESH_MS);
  }
  if (input.eventsConnected) {
    // Events drive the visible changes; this is only a slow safety poll in
    // case the stream misses something (daemon restart, a dropped connection
    // the browser could not observe). Never slower than 30 s.
    return clamp(base * 4, 30_000, MAX_DOCKER_REFRESH_MS);
  }
  if (input.hasRunningContainers) {
    return clamp(Math.round(base / 3), MIN_DOCKER_REFRESH_MS, MAX_DOCKER_REFRESH_MS);
  }
  return clamp(base, MIN_DOCKER_REFRESH_MS, MAX_DOCKER_REFRESH_MS);
}

/**
 * `docker system df` walks every layer, so the disk panel refreshes at half the rate of
 * the snapshot rather than on the same tick.
 */
export function diskRefreshIntervalMs(baseMs: number): number {
  return clamp(normalize(baseMs) * 2, MIN_DOCKER_REFRESH_MS, MAX_DOCKER_REFRESH_MS);
}

/**
 * The distro list the Docker window keeps for its own header (running or not decides
 * whether anything can be polled at all).
 */
export function distroListIntervalMs(baseMs: number, pollingEnabled: boolean): number | null {
  if (!pollingEnabled) return null;
  return clamp(normalize(baseMs), 2_000, MAX_DOCKER_REFRESH_MS);
}
