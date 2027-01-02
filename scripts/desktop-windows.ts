interface Size {
  width: number;
  height: number;
}

/** Tauri reports physical pixels. The viewport includes both monitor DPI and WebView2 text scaling. */
export function physicalViewportSize(physical: Size, viewport: Size, target: Size): Size {
  return {
    width: Math.round(target.width * physical.width / viewport.width),
    height: Math.round(target.height * physical.height / viewport.height),
  };
}

interface DesktopDriver {
  getTitle(): Promise<string>;
  getWindowHandle(): Promise<string>;
  getWindowHandles(): Promise<string[]>;
  switchToWindow(handle: string): Promise<unknown>;
}

/** One pass. EdgeDriver can report a handle before the WebView navigates. */
export async function selectWebView(driver: DesktopDriver, title: string): Promise<boolean> {
  // The selected WebView and the focused native window can differ. Even a
  // switch to the current handle can focus main and dismiss an open menu.
  if (await driver.getTitle() === title) return true;
  const current = await driver.getWindowHandle();
  for (const handle of await driver.getWindowHandles()) {
    if (handle === current) continue;
    await driver.switchToWindow(handle);
    if (await driver.getTitle() === title) return true;
  }
  return false;
}
