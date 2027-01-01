/**
 * Keeps the settings store reloadable from other stores without a static
 * import cycle (distroStore → settingsStore → distroStore).
 */

export type RegistrationChange =
  | { kind: "rename"; name: string; id: string }
  | { kind: "delete" | "verify"; name: string; id?: string };

type SettingsReloader = (change?: RegistrationChange) => Promise<void>;

let reloader: SettingsReloader | null = null;

/** Called by settingsStore once it exists. */
export function registerSettingsReloader(fn: SettingsReloader): void {
  reloader = fn;
}

/** Ask the settings store to reload settings from the backend. */
export async function reloadSettings(change?: RegistrationChange): Promise<void> {
  await reloader?.(change);
}
