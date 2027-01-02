import { expect, it, vi } from "vitest";
import { physicalViewportSize, selectWebView } from "../../scripts/desktop-windows";

it.each([
  [1, 1],
  [1, 1.5],
  [1.25, 1.5],
])("accounts for %sx display scaling and %sx WebView text scaling", (dpi, text) => {
  const scale = dpi * text;
  const physical = { width: 1028, height: 720 };
  const viewport = { width: physical.width / scale, height: physical.height / scale };
  expect(physicalViewportSize(physical, viewport, { width: 1280, height: 720 }))
    .toEqual({ width: 1280 * scale, height: 720 * scale });
});

function desktop() {
  let active = "main";
  const titles = new Map([["main", "WSL UI"], ["menu", "WSL UI Popup"]]);
  return {
    titles,
    getTitle: async () => titles.get(active) ?? "",
    getWindowHandle: async () => active,
    getWindowHandles: async () => [...titles.keys()],
    switchToWindow: vi.fn(async (handle: string) => { active = handle; }),
  };
}

it("switches directly to the open menu without activating the main window first", async () => {
  const driver = desktop();
  expect(await selectWebView(driver, "WSL UI Popup")).toBe(true);
  expect(driver.switchToWindow.mock.calls).toEqual([["menu"]]);
  expect(await selectWebView(driver, "WSL UI")).toBe(true);
  expect(driver.switchToWindow.mock.calls).toEqual([["menu"], ["main"]]);
});

it("leaves the focused popup alone while the main WebView is already selected", async () => {
  const driver = desktop();
  expect(await selectWebView(driver, "WSL UI")).toBe(true);
  expect(driver.switchToWindow).not.toHaveBeenCalled();
});

it("can retry while the only WebView is still navigating", async () => {
  const driver = desktop();
  driver.titles.delete("menu");
  driver.titles.set("main", "");
  expect(await selectWebView(driver, "WSL UI")).toBe(false);
  driver.titles.set("main", "WSL UI");
  expect(await selectWebView(driver, "WSL UI")).toBe(true);
});
