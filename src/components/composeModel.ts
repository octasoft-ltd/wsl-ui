/**
 * Structured editing of a Compose file without destroying the file.
 *
 * The stack editor used to be one textarea, so any "helpful" action had to rewrite
 * the whole document — the same failure the daemon.json form fixed. This module reads
 * through plain JS values but writes through `yaml`'s Document (CST) API, so:
 *
 *   - comments, key order and scalar quoting outside the section being edited survive.
 *     The file is re-emitted from the parsed nodes, not copied verbatim, so an inline
 *     list elsewhere may be re-spaced (`[a, b]` comes back as `[ a, b ]`); a write that
 *     is decided against returns the text exactly as it came in, so a refusal never
 *     reformats anything either;
 *   - only the node the user actually touched is replaced (a comment written *inside*
 *     one service's ports list is the one thing that goes with it);
 *   - keys the form does not model (`build`, `deploy`, `depends_on`, `healthcheck`,
 *     …) are reported to the UI as YAML-only instead of being dropped on save.
 *
 * The second guarantee needs the first to be more than a slogan. Rewriting one mount
 * rewrites the whole `ports`/`volumes`/`networks` list, so an entry whose extra settings
 * the row cannot show (`volume.subpath`, `bind.propagation`, a network `aliases` list, an
 * inherited environment variable) must stop the write, not be flattened through it: the
 * file would still pass `docker compose config` and then mount, publish or connect
 * something different. Those sections are reported as `conflicts`, which disables the
 * control and points at the YAML view.
 *
 * Every mutation re-parses from the text and returns new text. The document never lives
 * in React state, so the textarea and the form are two views of one source of truth and
 * no stale parse can be written back — which is the shape of the bug that let the engine
 * panel save one distribution's file onto another.
 */
import { Document, isMap, isScalar, isSeq, parseDocument } from "yaml";

export interface PortRow {
  hostIp: string;
  host: string;
  container: string;
  protocol: string;
}

export interface VolumeRow {
  source: string;
  target: string;
  readOnly: boolean;
}

export interface EnvRow {
  key: string;
  value: string;
  /**
   * `- API_TOKEN` and `API_TOKEN:` take the value from the environment instead of
   * setting it. Collapsing that into an empty string would make the container run with
   * the variable set to "" rather than inherited, so the distinction is kept.
   */
  inherited: boolean;
}

export type EnvStyle = "map" | "list";
/** `command: redis-server -A` is a shell string; `command: [sh, -c, …]` is an argv list. */
export type CommandStyle = "string" | "list";

export interface ComposeServiceView {
  name: string;
  image: string;
  restart: string;
  command: string;
  commandArgs: string[];
  commandStyle: CommandStyle;
  networks: string[];
  ports: PortRow[];
  volumes: VolumeRow[];
  environment: EnvRow[];
  /** Which spelling the file uses for `environment`, so saving keeps it. */
  envStyle: EnvStyle;
  /** Keys on this service the form cannot edit; they are preserved, only listed. */
  unmodelled: string[];
  /**
   * Modelled keys whose value the form cannot show and write back unchanged —
   * `image: !override [...]`, a mount with `volume.subpath`, a network with `aliases`.
   * The control is disabled for these rather than offering to replace a setting the user
   * can see nowhere.
   */
  conflicts: string[];
}

export interface ComposeModel {
  /** "invalidYaml" | "notAMapping": the form stands down, the editor takes over. */
  error: string | null;
  projectName: string;
  services: ComposeServiceView[];
  volumeNames: string[];
  networkNames: string[];
  unmodelled: string[];
  /** True when the file has nothing in it yet. */
  empty: boolean;
}

const MODELLED_SERVICE_KEYS = new Set([
  "image",
  "restart",
  "command",
  "ports",
  "volumes",
  "environment",
  "networks",
]);
const MODELLED_TOP_KEYS = new Set(["name", "services", "volumes", "networks"]);
/** Trailing tokens docker compose accepts in the short volume syntax. */
const VOLUME_MODES = new Set(["ro", "rw", "bind", "rbind", "lo", "z", "Z"]);
/** Of those, the two the mount row can show. The rest change behaviour silently. */
const SHOWN_VOLUME_MODES = new Set(["ro", "rw"]);
/** Long-form mount keys the row represents. `bind.propagation` and friends are not. */
const SHOWN_VOLUME_KEYS = new Set(["type", "source", "target", "read_only"]);
const SHOWN_PORT_KEYS = new Set(["target", "published", "protocol", "host_ip"]);
/** Mount types the short syntax can express without changing what docker does. */
const SHORT_FORM_TYPES = new Set(["bind", "volume"]);

/** Sources the short syntax reads as a bind mount rather than a named volume. */
function looksLikeBindPath(source: string): boolean {
  return (
    source.startsWith("/") ||
    source.startsWith("./") ||
    source.startsWith("../") ||
    source.startsWith("~") ||
    /^[a-zA-Z]:[\\/]/.test(source)
  );
}

type Json = Record<string, unknown>;

function asString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function keysOf(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.keys(value as Json);
}

function isScalarValue(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

function isScalarList(value: unknown): boolean {
  return Array.isArray(value) && value.every(isScalarValue);
}

function isPlainMap(value: unknown): value is Json {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Can the mount row hold this entry without losing a setting? */
export function isVolumeEntrySupported(item: unknown): boolean {
  if (typeof item === "number") return true;
  if (typeof item === "string") {
    const parts = item.trim().split(":");
    if (parts.length <= 2) return parts.length === 1 || parts.every((p) => p.trim() !== "");
    // Three or more: the extra position is either a mode we show, or a drive letter.
    if (parts.length === 3) return SHOWN_VOLUME_MODES.has(parts[2]);
    if (parts.length === 4 && /^[a-zA-Z]$/.test(parts[0])) return SHOWN_VOLUME_MODES.has(parts[3]);
    return false;
  }
  if (isPlainMap(item)) {
    if (!("target" in item)) return false;
    if (!Object.keys(item).every((key) => SHOWN_VOLUME_KEYS.has(key))) return false;
    // `type` is the one key the row cannot carry, so a long mapping is only editable when
    // the short form it becomes means the same thing. tmpfs and named pipes have no short
    // form, and a bind source that does not look like a path (`source: data`) would come
    // back as a named volume — those stay with the YAML editor.
    if ("type" in item) {
      const type = String(item.type ?? "").trim().toLowerCase();
      if (!SHORT_FORM_TYPES.has(type)) return false;
      const source = typeof item.source === "string" ? item.source.trim() : "";
      if (type === "bind" && (!source || !looksLikeBindPath(source))) return false;
      if (type === "volume" && source && looksLikeBindPath(source)) return false;
    }
    return true;
  }
  return false;
}

/** Can the port row hold this entry? `mode: ingress` and a port `name` cannot be shown. */
export function isPortEntrySupported(item: unknown): boolean {
  if (typeof item === "number") return true;
  if (typeof item === "string") {
    const raw = item.trim();
    if (!raw) return false;
    const slash = raw.lastIndexOf("/");
    if (slash !== -1 && !["tcp", "udp"].includes(raw.slice(slash + 1))) return false;
    return raw.split(":").length <= 3;
  }
  if (isPlainMap(item)) {
    return "target" in item && Object.keys(item).every((key) => SHOWN_PORT_KEYS.has(key));
  }
  return false;
}

/**
 * A service network may carry `aliases`, `ipv4_address`, `priority`, `mac_address`. Joining
 * one of those would silently rewire the container, so only a bare name is editable.
 */
export function isNetworkEntrySupported(item: unknown): boolean {
  if (typeof item === "string") return item.trim() !== "";
  if (isPlainMap(item)) {
    const keys = Object.keys(item);
    return keys.length === 1 && isEmptyValue(item[keys[0]]);
  }
  return false;
}

/**
 * The whole section, in whichever spelling the file uses. In the map form the values are a
 * network's *options*, not entries, so they cannot be run through the item checker — doing
 * that reported the ordinary `frontend:` as uneditable and locked the control.
 */
export function isServiceNetworksSupported(section: unknown): boolean {
  if (section === undefined || section === null) return true;
  if (Array.isArray(section)) return section.every(isNetworkEntrySupported);
  if (isPlainMap(section)) return Object.values(section).every(isEmptyValue);
  return false;
}

/** `frontend:` and `frontend: {}` both mean "join this network, no options". */
function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  return isPlainMap(value) && Object.keys(value).length === 0;
}

/** A variable whose value is a list or a mapping is not an environment variable. */
function isEnvEntrySupported(item: unknown): boolean {
  return typeof item === "string" || typeof item === "number";
}

function isEnvValueSupported(value: unknown): boolean {
  return value === null || value === undefined || isScalarValue(value);
}

/**
 * Is the whole section safe to rewrite from rows? An unsupported entry anywhere in it
 * blocks the write: the row list has no place for that setting, and dropping it would
 * change what the stack does while still saving cleanly.
 */
function sectionEditable(value: unknown, supported: (item: unknown) => boolean): boolean {
  if (value === undefined || value === null) return true;
  if (Array.isArray(value)) return value.every(supported);
  if (isPlainMap(value)) return Object.values(value).every(supported);
  return false;
}

/**
 * Parse a Compose file for the form. On a file the form may not safely write back the
 * model carries an `error` instead of a partial read: editing a half-parsed document
 * through a form rewrites the file from only what was understood.
 */
export function parseCompose(text: string): ComposeModel {
  const blank: ComposeModel = {
    error: null,
    projectName: "",
    services: [],
    volumeNames: [],
    networkNames: [],
    unmodelled: [],
    empty: true,
  };
  if (!text.trim()) return blank;
  let data: unknown;
  try {
    const doc = parseDocument(text, { uniqueKeys: false });
    if (doc.errors.length) return { ...blank, error: "invalidYaml", empty: false };
    data = doc.toJS();
  } catch {
    return { ...blank, error: "invalidYaml", empty: false };
  }
  if (data === null || data === undefined) return { ...blank, empty: false };
  if (typeof data !== "object" || Array.isArray(data)) {
    return { ...blank, error: "notAMapping", empty: false };
  }
  const root = data as Json;
  const services = (root.services ?? {}) as Json;
  return {
    error: null,
    projectName: asString(root.name),
    services: keysOf(root.services).map((name) => parseService(name, services[name])),
    volumeNames: keysOf(root.volumes),
    networkNames: keysOf(root.networks),
    unmodelled: keysOf(root).filter((key) => !MODELLED_TOP_KEYS.has(key)),
    empty: false,
  };
}

function parseService(name: string, entry: unknown): ComposeServiceView {
  // `web: nginx` is not a service definition. Show the card locked rather than
  // rewriting a value the form has nowhere to display.
  if (!isPlainMap(entry)) {
    return {
      name,
      ...emptyFields("map"),
      unmodelled: [],
      conflicts: ["service"],
    };
  }
  const service = entry;
  const rawNetworks = service.networks;
  const networks = Array.isArray(rawNetworks)
    ? rawNetworks.map((item) =>
        item && typeof item === "object" ? Object.keys(item)[0] ?? "" : asString(item),
      )
    : keysOf(rawNetworks);
  const environment = service.environment;
  const envStyle: EnvStyle = Array.isArray(environment) ? "list" : "map";
  const envRows: EnvRow[] = Array.isArray(environment)
    ? (environment as unknown[]).map((item) => {
        const raw = asString(item);
        const index = raw.indexOf("=");
        return index === -1
          ? { key: raw, value: "", inherited: true }
          : { key: raw.slice(0, index), value: raw.slice(index + 1), inherited: false };
      })
    : keysOf(environment).map((key) => {
        const raw = (environment as Json)[key];
        const inherited = raw === null || raw === undefined;
        return { key, value: inherited ? "" : asString(raw), inherited };
      });
  const commandStyle: CommandStyle = Array.isArray(service.command) ? "list" : "string";
  const commandArgs = Array.isArray(service.command) ? service.command.map(asString) : [];
  const command =
    commandStyle === "list" ? commandArgs.join(" ") : asString(service.command);

  const conflicts: string[] = [];
  // A modelled key in a shape the input cannot represent stays in the file and is
  // reported, rather than being shown as empty and overwritten with something else.
  for (const key of ["image", "restart"] as const) {
    if (key in service && !isScalarValue(service[key])) conflicts.push(key);
  }
  if ("command" in service && !(isScalarValue(service.command) || isScalarList(service.command))) {
    conflicts.push("command");
  }
  if ("ports" in service && !sectionEditable(service.ports, isPortEntrySupported)) {
    conflicts.push("ports");
  }
  if ("volumes" in service && !sectionEditable(service.volumes, isVolumeEntrySupported)) {
    conflicts.push("volumes");
  }
  if ("environment" in service && !sectionEditable(service.environment, envEntry(envStyle))) {
    conflicts.push("environment");
  }
  if ("networks" in service && !isServiceNetworksSupported(service.networks)) {
    conflicts.push("networks");
  }
  return {
    name,
    image: asString(service.image),
    restart: asString(service.restart),
    command,
    commandArgs,
    commandStyle,
    networks: networks.filter(Boolean),
    ports: asRows(service.ports, parsePort),
    volumes: asRows(service.volumes, parseVolume),
    environment: envRows.filter((row) => row.key !== ""),
    envStyle,
    unmodelled: keysOf(service).filter((key) => !MODELLED_SERVICE_KEYS.has(key)),
    conflicts,
  };
}

/** A map section carries values, a list section carries `KEY=VALUE` strings. */
function envEntry(style: EnvStyle): (item: unknown) => boolean {
  return style === "list" ? isEnvEntrySupported : isEnvValueSupported;
}

function emptyFields(envStyle: EnvStyle) {
  return {
    image: "",
    restart: "",
    command: "",
    commandArgs: [] as string[],
    commandStyle: "string" as CommandStyle,
    networks: [] as string[],
    ports: [] as PortRow[],
    volumes: [] as VolumeRow[],
    environment: [] as EnvRow[],
    envStyle,
    conflicts: [] as string[],
  };
}

function asRows<T>(value: unknown, parse: (item: unknown) => T | null): T[] {
  if (!Array.isArray(value)) return [];
  return value.map(parse).filter((row): row is T => row !== null);
}

/** `5432`, `5432:5432`, `127.0.0.1:5432:5432/udp`, or the long mapping form. */
export function parsePort(item: unknown): PortRow | null {
  if (item && typeof item === "object") {
    const map = item as Json;
    const container = asString(map.target);
    if (!container) return null;
    return {
      hostIp: asString(map.host_ip),
      host: asString(map.published),
      container,
      protocol: asString(map.protocol) || "tcp",
    };
  }
  const raw = asString(item).trim();
  if (!raw) return null;
  let rest = raw;
  let protocol = "tcp";
  const slash = rest.lastIndexOf("/");
  if (slash !== -1) {
    protocol = rest.slice(slash + 1);
    rest = rest.slice(0, slash);
  }
  const parts = rest.split(":");
  if (parts.length === 1) return { hostIp: "", host: "", container: parts[0], protocol };
  if (parts.length === 2) return { hostIp: "", host: parts[0], container: parts[1], protocol };
  return {
    hostIp: parts.slice(0, -2).join(":"),
    host: parts[parts.length - 2],
    container: parts[parts.length - 1],
    protocol,
  };
}

export function formatPort(row: PortRow): string {
  const protocol = row.protocol && row.protocol !== "tcp" ? `/${row.protocol}` : "";
  const hostIp = row.hostIp.trim();
  const host = row.host.trim();
  const container = row.container.trim();
  // `127.0.0.1::80` means "that address, a random host port". Dropping the empty position
  // writes `127.0.0.1:80`, which docker reads as host port 80 → container port 80 on an
  // address it then refuses.
  if (hostIp && !host) return `${hostIp}::${container}${protocol}`;
  return `${[hostIp, host, container].filter((part) => part !== "").join(":")}${protocol}`;
}

/** `data:/var/lib/db:ro`, `./local:/in/container`, and the long mapping form. */
export function parseVolume(item: unknown): VolumeRow | null {
  if (item && typeof item === "object") {
    const map = item as Json;
    const target = asString(map.target);
    if (!target) return null;
    return { source: asString(map.source), target, readOnly: map.read_only === true };
  }
  const raw = asString(item).trim();
  if (!raw) return null;
  const parts = raw.split(":");
  const last = parts[parts.length - 1];
  const hasMode = parts.length > 1 && VOLUME_MODES.has(last);
  const body = hasMode ? parts.slice(0, -1) : parts;
  const readOnly = hasMode && last === "ro";
  if (body.length === 1) return { source: "", target: body[0], readOnly };
  // A Windows path carries a drive letter: `C:\data:/data` must not read `C` as a source.
  const isDrive = body.length > 2 && /^[a-zA-Z]$/.test(body[0]);
  return isDrive
    ? { source: `${body[0]}:${body[1]}`, target: body.slice(2).join(":"), readOnly }
    : { source: body[0], target: body.slice(1).join(":"), readOnly };
}

export function formatVolume(row: VolumeRow): string {
  const target = row.target.trim();
  const source = row.source.trim();
  // An anonymous volume is just the container path; `:/data` is an empty source, which
  // docker rejects and which would block the whole service from saving.
  const body = source ? `${source}:${target}` : target;
  return `${body}${row.readOnly ? ":ro" : ""}`;
}

/**
 * Parse the current text, mutate one node, return the text. A file that no longer
 * parses is returned untouched — the form is disabled on invalid input, so arriving
 * here means the text changed underneath us and guessing would lose more than waiting.
 */
function edit(text: string, apply: (doc: Document) => boolean | void): string {
  let doc: Document;
  try {
    doc = parseDocument(text, { uniqueKeys: false });
    if (doc.errors.length) return text;
  } catch {
    return text;
  }
  if (!doc.contents) doc.contents = doc.createNode({});
  try {
    // `false` means the write was refused: hand back the text exactly as it came in,
    // because re-emitting a parsed document is not byte-identical even when nothing
    // changed (an inline list elsewhere prints as `[ a, b ]`).
    if (apply(doc) === false) return text;
  } catch {
    // A file whose shape defeats the navigators above (a mapping written as a list,
    // say) is returned untouched. Losing the edit is recoverable; losing the file is not.
    return text;
  }
  return String(doc);
}

/** Block style, so what the form writes still reads like a hand-written compose file. */
function block(doc: Document, value: unknown): unknown {
  const node = doc.createNode(value) as { flow?: boolean };
  node.flow = false;
  return node;
}

/**
 * Removing the last entry of a mapping leaves an empty node behind, which yaml writes as
 * `networks: {}`. The file should read as if the section was never there.
 */
function pruneEmptyMap(doc: Document, key: string): void {
  const node = doc.get(key, true);
  if (!isMap(node) || node.items.length) return;
  // A section the user left empty on purpose, with a note in it, stays.
  if (node.comment || node.commentBefore) return;
  doc.delete(key);
}

type Path = (string | number)[];

function at(doc: Document, path: Path): unknown {
  return path.length ? doc.getIn(path) : doc.contents;
}

/**
 * A section the file declares by name only — `networks:` with nothing under it — parses
 * as a null scalar, and yaml throws when asked to add a key to it. Writing creates the
 * mapping; a path that holds something else (a list, a string) is left alone rather
 * than overwritten.
 */
function writeIn(doc: Document, path: Path, value: unknown): void {
  const parent = path.slice(0, -1);
  const holder = at(doc, parent);
  if (isMap(holder)) {
    doc.setIn(path, value);
    return;
  }
  if (holder === undefined || holder === null || (isScalar(holder) && holder.value === null)) {
    if (!parent.length) doc.contents = doc.createNode({});
    else doc.setIn(parent, doc.createNode({}));
    doc.setIn(path, value);
  }
}

function deleteAtPath(doc: Document, path: Path): void {
  const holder = at(doc, path.slice(0, -1));
  if (isMap(holder) || isSeq(holder)) doc.deleteIn(path);
}

/** The section as it is in the file right now, in plain values. */
function sectionOf(doc: Document, service: string, key: string): unknown {
  const data = doc.toJS() as Json | null;
  const services = (data?.services ?? {}) as Json;
  const entry = (services?.[service] ?? {}) as Json;
  return entry?.[key];
}

/**
 * Rewrite a list-shaped section, refusing if the current entries carry settings the row
 * cannot show. The UI disables the control for those cases; this is the same rule applied
 * where the data is, so no caller can lose information by accident.
 */
function rewriteSection(
  doc: Document,
  service: string,
  key: string,
  supported: (section: unknown) => boolean,
  value: unknown,
): boolean {
  const path = ["services", service, key];
  if (!supported(sectionOf(doc, service, key))) return false;
  if (value === null) deleteAtPath(doc, path);
  else writeIn(doc, path, block(doc, value));
  return true;
}

/** Empty values delete the key: `image:` with no value is not valid for compose. */
export function setServiceField(
  text: string,
  service: string,
  field: "image" | "restart" | "command",
  value: string,
): string {
  return edit(text, (doc) => {
    if (field === "command") {
      // Writing a string over an argv list changes exec form into shell form: the
      // arguments stop being arguments. That command is edited as a list, or in YAML.
      const current = sectionOf(doc, service, "command");
      if (Array.isArray(current)) return false;
    }
    if (value.trim()) writeIn(doc, ["services", service, field], value);
    else deleteAtPath(doc, ["services", service, field]);
  });
}

/** Exec-form command: one argument per entry, boundaries kept. */
/**
 * Write the argv list exactly as given. Trimming or dropping entries here would eat what the
 * user is typing: `sleep ` becomes `sleep` the moment the space is struck, so the rest of the
 * word lands in the same argument and the saved command is `sleep7200`. Empty strings are
 * valid argv entries (`sh -c ""`), so the editor tracks which rows are committed versus
 * still being drafted and only this function removes the section when there are no
 * arguments left. Repeated arguments (`--header a --header b`) are legal and must survive.
 */
export function setServiceCommandArgs(text: string, service: string, args: string[]): string {
  return edit(text, (doc) => {
    const current = sectionOf(doc, service, "command");
    if (current !== undefined && current !== null && !Array.isArray(current)) return false;
    return rewriteSection(
      doc,
      service,
      "command",
      (section) => sectionEditable(section, isScalarValue),
      args.length ? args : null,
    );
  });
}

export function setServicePorts(text: string, service: string, rows: PortRow[]): string {
  return edit(text, (doc) => {
    const useful = rows
      .map((row) => ({ ...row, container: row.container.trim() }))
      .filter((row) => row.container !== "");
    return rewriteSection(
      doc,
      service,
      "ports",
      (section) => sectionEditable(section, isPortEntrySupported),
      useful.length ? useful.map(formatPort) : null,
    );
  });
}

export function setServiceVolumes(text: string, service: string, rows: VolumeRow[]): string {
  return edit(text, (doc) => {
    const useful = rows
      .map((row) => ({ ...row, target: row.target.trim(), source: row.source.trim() }))
      .filter((row) => row.target !== "");
    return rewriteSection(
      doc,
      service,
      "volumes",
      (section) => sectionEditable(section, isVolumeEntrySupported),
      useful.length ? useful.map(formatVolume) : null,
    );
  });
}

/**
 * `environment` keeps the spelling the file already used: a `FOO: bar` map stays a map,
 * a `- FOO=bar` list stays a list. Switching style rewrites every line of a section the
 * user may not have edited.
 */
export function setServiceEnvironment(
  text: string,
  service: string,
  rows: EnvRow[],
  style: EnvStyle,
): string {
  return edit(text, (doc) => {
    const filled = rows
      .map((row) => ({ ...row, key: row.key.trim() }))
      .filter((row) => row.key !== "");
    const path = ["services", service, "environment"];
    const current = sectionOf(doc, service, "environment");
    if (!sectionEditable(current, envEntry(style))) return false;
    if (!filled.length) {
      deleteAtPath(doc, path);
      return;
    }
    if (style === "list") {
      writeIn(
        doc,
        path,
        block(
          doc,
          filled.map((row) => (row.inherited ? row.key : `${row.key}=${row.value}`)),
        ),
      );
    } else {
      // A null value is how compose spells "inherit this from the environment".
      writeIn(
        doc,
        path,
        block(
          doc,
          Object.fromEntries(filled.map((row) => [row.key, row.inherited ? null : row.value])),
        ),
      );
    }
    return true;
  });
}

export function setServiceNetworks(text: string, service: string, names: string[]): string {
  return edit(text, (doc) => {
    const useful = names.map((name) => name.trim()).filter((name) => name !== "");
    return rewriteSection(
      doc,
      service,
      "networks",
      isServiceNetworksSupported,
      useful.length ? useful : null,
    );
  });
}

/** Already in the file? `addService` must not quietly re-point an existing service. */
export function hasService(text: string, name: string): boolean {
  return parseCompose(text).services.some((service) => service.name === name);
}

/**
 * Add a service. Refuses an existing name (which would overwrite that service's image)
 * and an empty one (which would invent an image the user never chose); on an empty file
 * this creates the whole `services:` tree.
 */
export function addService(text: string, name: string, image: string): string {
  const serviceName = name.trim();
  const imageName = image.trim();
  if (!isValidServiceName(serviceName) || !imageName || hasService(text, serviceName)) return text;
  return edit(text, (doc) => {
    writeIn(doc, ["services", serviceName, "image"], imageName);
  });
}

export function removeService(text: string, name: string): string {
  return edit(text, (doc) => {
    deleteAtPath(doc, ["services", name]);
    pruneEmptyMap(doc, "services");
  });
}

export function setProjectName(text: string, name: string): string {
  return edit(text, (doc) => {
    if (name.trim()) doc.set("name", name);
    else doc.delete("name");
  });
}

/** Declare a top-level volume or network so the dropdowns can offer it. */
export function setProjectResource(
  text: string,
  kind: "volume" | "network",
  name: string,
  present: boolean,
): string {
  return edit(text, (doc) => {
    const key = kind === "volume" ? "volumes" : "networks";
    if (present) writeIn(doc, [key, name], null);
    else deleteAtPath(doc, [key, name]);
    pruneEmptyMap(doc, key);
  });
}

/** docker compose service names: alnum first, then letters, digits, `_ . -`. */
export function isValidServiceName(value: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value);
}

export const emptyPortRow = (): PortRow => ({
  hostIp: "127.0.0.1",
  host: "",
  container: "",
  protocol: "tcp",
});
export const emptyVolumeRow = (): VolumeRow => ({ source: "", target: "", readOnly: false });
export const emptyEnvRow = (): EnvRow => ({ key: "", value: "", inherited: false });
