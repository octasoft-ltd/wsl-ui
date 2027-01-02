/**
 * Structured model for `/etc/docker/daemon.json`.
 *
 * The engine panel used to offer this file only as a textarea plus preset buttons
 * that re-serialised the whole document, so applying "镜像加速" to a working config
 * replaced the user's real mirror list with a placeholder, and a file that was not
 * valid JSON made the button do nothing at all — the complaint being that one click
 * deletes the configuration and you have to write it again.
 *
 * This module keeps the *whole* document, not just the fields the form knows about:
 * `parse` splits known keys from unknown ones, `serialize` merges them back, and the
 * unknown keys (plus unmodelled `log-opts` entries) survive untouched in both
 * directions. Everything here is pure and total — no engine, no React.
 */

export const KNOWN_TOP_LEVEL = [
  "registry-mirrors",
  "insecure-registries",
  "dns",
  "log-driver",
  "log-opts",
  "live-restore",
  "data-root",
] as const;

export interface DaemonFields {
  registryMirrors: string[];
  insecureRegistries: string[];
  dns: string[];
  logDriver: string;
  logMaxSize: string;
  logMaxFile: string;
  /** `unset` means the key is absent, which is not the same as `off`. */
  liveRestore: "unset" | "on" | "off";
  dataRoot: string;
}

export interface DaemonModel {
  fields: DaemonFields;
  /** Keys the form does not model, preserved verbatim and in their original order. */
  other: Record<string, unknown>;
  /** Entries inside `log-opts` that the form does not model. */
  logOptsOther: Record<string, unknown>;
  /** Top-level keys present in the file that the form knows about. */
  knownPresent: string[];
  /**
   * Keys the form knows about but could not model — `"dns": 5`, a string `log-opts`.
   * These stay in `other` and must never be deleted or overwritten on save: the form
   * is only allowed to change what it understands.
   */
  preserved: string[];
  /** A parse failure message: the file is not editable as a form. */
  error: string | null;
  /** Nothing in the file at all (empty, or `{}`). */
  empty: boolean;
}

export function emptyFields(): DaemonFields {
  return {
    registryMirrors: [],
    insecureRegistries: [],
    dns: [],
    logDriver: "",
    logMaxSize: "",
    logMaxFile: "",
    liveRestore: "unset",
    dataRoot: "",
  };
}

export function emptyModel(): DaemonModel {
  return {
    fields: emptyFields(),
    other: {},
    logOptsOther: {},
    knownPresent: [],
    preserved: [],
    error: null,
    empty: true,
  };
}

export function parseDaemonConfig(text: string): DaemonModel {
  const trimmed = text.trim();
  if (!trimmed) return emptyModel();
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return { ...emptyModel(), error: "invalidJson" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ...emptyModel(), error: "notAnObject" };
  }
  const source = value as Record<string, unknown>;
  const fields = emptyFields();
  const other: Record<string, unknown> = {};
  const knownPresent: string[] = [];
  const preserved: string[] = [];

  for (const [key, raw] of Object.entries(source)) {
    if (!KNOWN_TOP_LEVEL.includes(key as (typeof KNOWN_TOP_LEVEL)[number])) {
      other[key] = raw;
      continue;
    }
    if (modelKey(key, raw, fields)) {
      knownPresent.push(key);
    } else {
      // Known key, unmodellable value: keep it out of the form and out of harm's way.
      other[key] = raw;
      preserved.push(key);
    }
  }

  const logOpts = source["log-opts"];
  const logOptsOther: Record<string, unknown> =
    logOpts && typeof logOpts === "object" && !Array.isArray(logOpts)
      ? Object.fromEntries(
          Object.entries(logOpts as Record<string, unknown>).filter(
            ([name]) => name !== "max-size" && name !== "max-file",
          ),
        )
      : {};

  return {
    fields,
    other,
    logOptsOther,
    knownPresent,
    preserved,
    error: null,
    empty: Object.keys(source).length === 0,
  };
}

/**
 * Copy one known key into the field model, reporting whether the value's type is
 * something the form can represent. Anything else is preserved verbatim in `other`,
 * so an unusual but legal daemon.json cannot be damaged by editing the form.
 */
function modelKey(key: string, raw: unknown, fields: DaemonFields): boolean {
  switch (key) {
    case "registry-mirrors": {
      const list = stringList(raw);
      if (!list) return false;
      fields.registryMirrors = list;
      return true;
    }
    case "insecure-registries": {
      const list = stringList(raw);
      if (!list) return false;
      fields.insecureRegistries = list;
      return true;
    }
    case "dns": {
      const list = stringList(raw);
      if (!list) return false;
      fields.dns = list;
      return true;
    }
    case "log-driver":
      if (typeof raw !== "string") return false;
      fields.logDriver = raw;
      return true;
    case "log-opts": {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
      const opts = raw as Record<string, unknown>;
      const maxSize = opts["max-size"];
      const maxFile = opts["max-file"];
      if (maxSize !== undefined && typeof maxSize !== "string") return false;
      if (maxFile !== undefined && typeof maxFile !== "string") return false;
      fields.logMaxSize = typeof maxSize === "string" ? maxSize : "";
      fields.logMaxFile = typeof maxFile === "string" ? maxFile : "";
      return true;
    }
    case "live-restore":
      if (typeof raw !== "boolean") return false;
      fields.liveRestore = raw ? "on" : "off";
      return true;
    case "data-root":
      if (typeof raw !== "string") return false;
      fields.dataRoot = raw;
      return true;
    default:
      return false;
  }
}

/**
 * A list of strings, or the single-string form the daemon also accepts. `null` means
 * "not a list the form can hold"; an empty list is modelled as no entries.
 */
function stringList(raw: unknown): string[] | null {
  if (Array.isArray(raw)) {
    return raw.every((item) => typeof item === "string") ? (raw as string[]) : null;
  }
  if (typeof raw === "string") return raw.trim() ? [raw] : [];
  return null;
}

/**
 * Rebuild the document. Unmodelled keys are written back first, in their original
 * order; a known field that is empty disappears rather than sending `null` to the
 * daemon, and one that was never touched is left exactly as it was.
 */
export function serializeDaemonConfig(model: DaemonModel): string {
  const out: Record<string, unknown> = { ...model.other };
  const preserved = new Set(model.preserved);
  // Clear the form's own slots, but never a value the form refused to model.
  for (const key of KNOWN_TOP_LEVEL) if (!preserved.has(key)) delete out[key];

  const setList = (key: string, list: string[]) => {
    if (preserved.has(key)) return;
    if (list.length) out[key] = list;
  };
  const f = model.fields;
  setList("registry-mirrors", f.registryMirrors);
  setList("insecure-registries", f.insecureRegistries);
  setList("dns", f.dns);

  if (!preserved.has("log-driver") && f.logDriver) out["log-driver"] = f.logDriver;

  if (!preserved.has("log-opts")) {
    const logOpts: Record<string, unknown> = { ...model.logOptsOther };
    if (f.logMaxSize) logOpts["max-size"] = f.logMaxSize;
    if (f.logMaxFile) logOpts["max-file"] = f.logMaxFile;
    if (Object.keys(logOpts).length) out["log-opts"] = logOpts;
  }

  if (!preserved.has("live-restore") && f.liveRestore !== "unset") {
    out["live-restore"] = f.liveRestore === "on";
  }
  if (!preserved.has("data-root") && f.dataRoot) out["data-root"] = f.dataRoot;

  return `${JSON.stringify(out, null, 2)}\n`;
}
