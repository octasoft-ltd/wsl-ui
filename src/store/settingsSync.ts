/**
 * Keeps the settings store reloadable from other stores without a static
 * import cycle (distroStore → settingsStore → distroStore).
 */

type SettingsReloader = () => Promise<void>;

let reloader: SettingsReloader | null = null;

/** Called by settingsStore once it exists. */
export function registerSettingsReloader(fn: SettingsReloader): void {
  reloader = fn;
}

/** Ask the settings store to reload settings from the backend. */
export async function reloadSettings(): Promise<void> {
  await reloader?.();
}
