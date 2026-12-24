import { describe, expect, it } from "vitest";

/**
 * Locale parity for the Docker namespace.
 *
 * Every user-visible Docker string lives in `src/i18n/locales/<locale>/docker.json`
 * and the app ships 15 of them. History shows the failure mode: a key is added to
 * `en`, the code starts asking for it, and 14 locales silently fall back to
 * English (`fallbackLng: "en"`), producing a mixed-language UI at exactly the
 * moments the message matters. This test turns "remember 15 files" into a failure.
 *
 * Scope is deliberately `docker.json` only. Other namespaces have drift of their
 * own (see docs/plans/2026-12-24-docker-management-design.md §9); widen this list
 * as each one is cleaned up rather than shipping a red suite.
 */
const NAMESPACES = ["docker"];

type Json = Record<string, unknown>;

const files = import.meta.glob<{ default: Json }>("./locales/*/*.json", { eager: true });

/** Flatten to leaf paths, and remember the `{{placeholder}}` names of each leaf. */
function flatten(value: unknown, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value as Json)) {
      for (const [path, placeholders] of flatten(child, prefix ? `${prefix}.${key}` : key)) {
        out.set(path, placeholders);
      }
    }
    return out;
  }
  const text = String(value ?? "");
  const placeholders = [...text.matchAll(/\{\{\s*([\w.]+)/g)].map((match) => match[1]).sort();
  out.set(prefix, `${text}\u0000${placeholders.join(",")}`);
  return out;
}

const parts = new Map<string, Map<string, string>>();
for (const [path, module] of Object.entries(files)) {
  const segments = path.split("/");
  const locale = segments[segments.length - 2];
  const namespace = segments[segments.length - 1].replace(/\.json$/, "");
  if (!NAMESPACES.includes(namespace) || !locale) continue;
  parts.set(`${namespace}/${locale}`, flatten(module.default));
}

const namespacesOf = (locale: string) =>
  NAMESPACES.map((namespace) => `${namespace}/${locale}`).filter((key) => parts.has(key));

describe.each(NAMESPACES)("%s.json locale parity", (namespace) => {
  const baselineKey = `${namespace}/en`;
  const baseline = parts.get(baselineKey);

  it("has an English baseline", () => {
    expect(baseline, `${baselineKey} not found`).toBeDefined();
    expect((baseline as Map<string, string>).size).toBeGreaterThan(50);
  });

  const locales = [...parts.keys()]
    .map((key) => key.split("/")[1])
    .filter((locale) => locale !== "en")
    .sort();

  it("covers every shipped locale", () => {
    expect(locales.length).toBeGreaterThanOrEqual(14);
  });

  for (const locale of locales) {
    it(`${locale} has the same keys and placeholders as en`, () => {
      const keys = parts.get(`${namespace}/${locale}`) as Map<string, string>;
      const expected = baseline as Map<string, string>;

      const missing = [...expected.keys()].filter((key) => !keys.has(key)).sort();
      const extra = [...keys.keys()].filter((key) => !expected.has(key)).sort();
      expect({ missing, extra }, `${locale} key set`).toEqual({ missing: [], extra: [] });

      const shapeMismatch = [...expected.keys()]
        .filter((key) => keys.get(key)?.split("\u0000")[1] !== expected.get(key)?.split("\u0000")[1])
        .sort();
      expect(shapeMismatch, `${locale} placeholders`).toEqual([]);

      const empty = [...keys.entries()]
        .filter(([, value]) => value.split("\u0000")[0].trim() === "")
        .map(([key]) => key)
        .sort();
      expect(empty, `${locale} empty strings`).toEqual([]);
    });
  }
}
);

// Guard the helper itself: the suite must not silently skip a namespace.
it("finds each namespace for at least the English locale", () => {
  for (const namespace of NAMESPACES) {
    expect(namespacesOf("en")).toContain(`${namespace}/en`);
  }
});

/**
 * Keys the code actually asks for must exist in `en`.
 *
 * The locale-vs-locale comparison above is blind to anything missing from the
 * baseline, which is exactly how `create.privilegedHint` shipped: referenced in
 * the dialog, absent from all 15 files, and rendered as the literal key under the
 * one checkbox that needs an explanation.
 */
describe("docker keys used in code exist in en", () => {
  const sources = import.meta.glob("../**/*.{ts,tsx}", {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>;

  const isDockerOnly = (text: string) =>
    (text.match(/useTranslation\(\s*["']docker["']\s*\)/g) ?? []).length > 0 &&
    !/useTranslation\(\s*["'](?!docker)["']/.test(text);

  const used = new Map<string, string>();
  for (const [path, text] of Object.entries(sources)) {
    if (path.endsWith(".test.ts") || path.endsWith(".test.tsx")) continue;
    const dockerFile = isDockerOnly(text);
    for (const match of text.matchAll(/\btDocker\(\s*"([a-zA-Z][\w.]*)"/g)) {
      used.set(match[1], path);
    }
    if (dockerFile) {
      for (const match of text.matchAll(/\bt\(\s*"docker:([a-zA-Z][\w.]*)"/g)) {
        used.set(match[1], path);
      }
      for (const match of text.matchAll(/\bt\(\s*"([a-zA-Z][\w.]*)"/g)) {
        used.set(match[1], path);
      }
    }
  }

  const baseline = parts.get("docker/en") as Map<string, string>;

  it("finds the calls it is meant to check", () => {
    // A broken regex would make the rest of this suite vacuously true.
    expect(used.size).toBeGreaterThan(150);
  });

  it("every literal key resolves in en/docker.json", () => {
    const missing = [...used.entries()]
      .filter(([key]) => !baseline.has(key))
      .map(([key, where]) => `${key} (${where.split("/").pop()})`)
      .sort();
    expect(missing).toEqual([]);
  });
});
