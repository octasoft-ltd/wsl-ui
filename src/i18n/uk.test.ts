import { describe, expect, it, vi } from "vitest";
import i18n, { loadLanguage, namespaces, resolveLanguage, supportedLanguages } from "./index";

vi.unmock("./index");
vi.unmock("react-i18next");

function signature(value: unknown): unknown {
  if (typeof value === "string") {
    expect(value.trim()).not.toBe("");
    expect(value).not.toContain("[EN]");
    return value.match(/\{\{[^}]+\}\}|<\/?\d+>/g)?.sort() ?? [];
  }
  if (!value || typeof value !== "object") throw new Error("Missing translation");
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, signature(v)]));
}

describe("Ukrainian localization", () => {
  it("offers Ukrainian and detects the Windows locale", () => {
    expect(supportedLanguages).toContainEqual({ code: "uk", name: "Ukrainian", nativeName: "Українська" });
    expect(resolveLanguage("uk-UA")).toBe("uk");
    expect(resolveLanguage("uk")).toBe("uk");
    expect(resolveLanguage("uk-CN")).toBe("uk");
    expect(resolveLanguage("UK-UA")).toBe("uk");
    expect(resolveLanguage("zh-Hant-SG")).toBe("zh-TW");
    expect(resolveLanguage("zh-Hans-HK")).toBe("zh-CN");
  });

  it("loads all namespaces with the same placeholders as English", async () => {
    await loadLanguage("uk");
    for (const ns of namespaces) {
      const translations = i18n.getResourceBundle("uk", ns);
      expect(translations, ns).toBeDefined();
      expect(signature(translations), ns).toMatchObject(signature(i18n.getResourceBundle("en", ns)) as object);
    }
    expect(i18n.t("common:button.cancel", { lng: "uk" })).toBe("Скасувати");
  });

  it.each([
    [1, "1 дистрибутив", "Доступна 1 версія"],
    [2, "2 дистрибутиви", "Доступні 2 версії"],
    [5, "5 дистрибутивів", "Доступно 5 версій"],
    [11, "11 дистрибутивів", "Доступно 11 версій"],
    [21, "21 дистрибутив", "Доступна 21 версія"],
  ] as const)("uses Ukrainian plural forms for %d", async (count, distros, versions) => {
    await loadLanguage("uk");
    expect(i18n.t("actions:scope.count", { lng: "uk", count })).toBe(distros);
    expect(i18n.t("install:catalogVersionCount", { lng: "uk", count })).toBe(versions);
  });
});
