import { useEffect, useRef } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { applyLanguage, resolveLanguage, type SupportedLanguage } from "../i18n";
import { useSettingsStore } from "../store/settingsStore";
import { debug } from "../utils/logger";

function broadcastLanguage(language: SupportedLanguage): void {
  try {
    const pending = emit("language-changed", language);
    if (pending && typeof pending.catch === "function") {
      pending.catch(() => undefined);
    }
  } catch {
    // The event API is unavailable (e.g. unit tests); the local window still
    // applies the language.
  }
}

interface LocaleSyncOptions {
  /** Load the settings here when this window never rendered App (Docker window). */
  ensureSettings?: boolean;
}

/**
 * Keeps i18next in sync with the persisted locale setting in this window and
 * follows language changes made in any other WSL UI window.
 */
export function useLocaleSync(options?: LocaleSyncOptions): void {
  const hasLoaded = useSettingsStore((s) => s.hasLoaded);
  const locale = useSettingsStore((s) => s.settings.locale);
  const applied = useRef<string | null>(null);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const ensureSettings = options?.ensureSettings ?? false;

  // Serialise every language application and remember the requested language
  // immediately, so a quick A -> B -> A sequence cannot leave the window on B.
  const queueApply = (target: string | null | undefined, onApplied?: (language: string) => void) => {
    if (!target || target === applied.current) return false;
    applied.current = target;
    chain.current = chain.current
      .then(async () => {
        const actual = await applyLanguage(target);
        onApplied?.(actual);
      })
      .catch(() => {
        // Allow a later request for the same language to retry.
        if (applied.current === target) applied.current = null;
      });
    return true;
  };

  useEffect(() => {
    if (!ensureSettings) return;
    const store = useSettingsStore.getState();
    if (!store.hasLoaded) {
      void store.loadSettings();
    }
  }, [ensureSettings]);

  // Apply the language cached by another window immediately, so the first
  // frame does not flash the browser default language.
  useEffect(() => {
    queueApply(localStorage.getItem("wsl-ui-language"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Apply the persisted locale setting and broadcast it to other windows.
  useEffect(() => {
    if (!hasLoaded) return;
    const target =
      locale && locale !== "auto" ? resolveLanguage(locale) : resolveLanguage(navigator.language);
    if (queueApply(target, (language) => broadcastLanguage(language as SupportedLanguage))) {
      debug(`[locale] applied ${target} (setting=${locale ?? "auto"})`);
    }
  }, [hasLoaded, locale]);

  // Follow language changes made in another window.
  useEffect(() => {
    const unlisten = listen<string>("language-changed", (event) => {
      queueApply(event.payload);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}