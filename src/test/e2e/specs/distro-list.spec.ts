/**
 * E2E Tests for Distribution List
 *
 * Tests the main distribution listing functionality including:
 * - Loading and displaying distributions
 * - State indicators (running/stopped)
 * - Data accuracy (verifies UI matches mock data)
 */

import { physicalViewportSize } from "../../../../scripts/desktop-windows";
import { setupHooks, isElementDisplayed } from "../base";
import {
  mockDistributions,
  selectors,
  switchToMainWindow,
  getDistroCardCount,
  verifyDistroCardState,
} from "../utils";

async function dashboardSize() {
  return browser.execute(async () => {
    // @ts-expect-error - Tauri global API is enabled in the desktop test app.
    const { width, height } = await window.__TAURI__.window.getCurrentWindow().innerSize();
    return {
      physical: { width: Number(width), height: Number(height) },
      // Preserve fractional CSS pixels when WebView2 applies Windows text scaling.
      css: {
        width: window.visualViewport?.width ?? window.innerWidth,
        height: window.visualViewport?.height ?? window.innerHeight,
      },
    };
  });
}

async function resizeDashboard({ physical, css }: Awaited<ReturnType<typeof dashboardSize>>) {
  await browser.execute(async ({ width, height }) => {
    // @ts-expect-error - Tauri global API is enabled in the desktop test app.
    const { window: api, dpi } = window.__TAURI__;
    await api.getCurrentWindow().setSize(new dpi.PhysicalSize(width, height));
  }, physical);
  await browser.waitUntil(async () => {
    const current = await dashboardSize();
    return current.physical.width === physical.width && current.physical.height === physical.height &&
      Math.round(current.css.width) === Math.round(css.width) && Math.round(current.css.height) === Math.round(css.height);
  }, { timeoutMsg: `Dashboard did not resize to ${css.width} × ${css.height} CSS pixels` });
}

async function withDashboardWidth(width: number, check: () => Promise<void>) {
  const previous = await dashboardSize();
  const css = { width, height: 720 };
  try {
    await resizeDashboard({ physical: physicalViewportSize(previous.physical, previous.css, css), css });
    await check();
  } finally {
    await resizeDashboard(previous);
  }
}

describe("Distribution List", () => {
  setupHooks.standard();

  describe("Initial Load", () => {
    // Resize the native window so WebView2 applies the same media queries as a user resize.
    for (const [width, columns] of [[1280, 3], [1024, 3], [800, 2]]) {
      it(`@smoke fits two complete rows at ${width} × 720`, async () => {
        await withDashboardWidth(width, async () => {
          await $('[data-testid="wsl-ip-value"]').waitForDisplayed();
          const layout = await browser.execute(async (selector, columns) => {
            await document.fonts.ready;
            const main = document.querySelector("main")!;
            const footer = document.querySelector("footer")!;
            const cards = Array.from(main.querySelectorAll<HTMLElement>(selector)).slice(0, columns * 2);
            const bottom = Math.min(main.getBoundingClientRect().bottom, footer.getBoundingClientRect().top);
            const ip = document.querySelector('[data-testid="wsl-ip-display"]')!.getBoundingClientRect();
            const versions = document.querySelector('[data-testid="version-filter-group"]')!.getBoundingClientRect();
            return {
              scroll: main.scrollTop,
              rows: cards.map(card => card.offsetTop),
              separate: versions.right <= ip.left || versions.top >= ip.bottom,
              clipped: cards.filter(card => card.getBoundingClientRect().bottom > bottom ||
                card.scrollWidth > card.clientWidth).map(card => card.querySelector("h3")!.textContent),
            };
          }, selectors.distroCard, columns);
          expect(layout.scroll).toBe(0);
          const first = layout.rows[0], second = layout.rows[columns];
          expect(second).toBeGreaterThan(first);
          expect(layout.rows).toEqual([...Array(columns).fill(first), ...Array(columns).fill(second)]);
          expect(layout.separate).toBe(true);
          expect(layout.clipped).toEqual([]);
        });
      });
    }

    it("@smoke shows a 64-character name without pushing the second row under the footer", async () => {
      const name = "DebianBookwormDevelopmentEnvironmentForProductionDataEngineering";
      const previous = await browser.execute(async (name) => {
        // @ts-expect-error - Tauri global API is enabled in the desktop test app.
        if (!await window.__TAURI__.core.invoke("is_mock_mode_cmd")) throw new Error("Mock WSL required");
        // @ts-expect-error - The desktop app exposes the store for E2E tests.
        const store = window.__distroStore.getState();
        const debian = store.distributions.find((d: { name: string }) => d.name === "Debian");
        return store.renameDistro(debian.id, name, false, false);
      }, name);
      expect(previous).toBe("Debian");

      await withDashboardWidth(1280, async () => {
        const card = $(selectors.distroCardByName(name));
        const title = card.$("h3 button");
        await title.waitForDisplayed();
        await card.waitForStable();
        const toggle = card.$('[role="switch"]');
        const enabled = await toggle.getAttribute("aria-checked");
        if (enabled === null) throw new Error("Keep running switch is missing aria-checked");
        const layout = await title.execute(element => {
          const card = element.closest('[data-testid^="distro-card-"]')!;
          const widget = card.querySelector('[data-testid="keep-alive-control"]')!;
          const footer = document.querySelector("footer")!;
          const six = Array.from(document.querySelectorAll('[data-testid^="distro-card-"]')).slice(0, 6);
          return {
            clipped: element.scrollWidth > element.clientWidth && getComputedStyle(element).textOverflow === "ellipsis",
            separate: element.getBoundingClientRect().right <= widget.getBoundingClientRect().left,
            stacked: widget.firstElementChild!.getBoundingClientRect().bottom <=
              widget.querySelector('[role="switch"]')!.getBoundingClientRect().top,
            bottom: Math.max(...six.map(c => c.getBoundingClientRect().bottom)),
            footer: footer.getBoundingClientRect().top,
          };
        });
        expect(layout.clipped).toBe(true);
        expect(layout.separate).toBe(true);
        expect(layout.stacked).toBe(true);
        expect(layout.bottom).toBeLessThanOrEqual(layout.footer);

        const height = await card.getSize("height");
        await title.execute(element => element.focus());
        const tip = card.$('[role="tooltip"]:not([hidden])');
        await expect(tip).toHaveText(name);
        await expect(tip).toBeDisplayedInViewport();
        expect(await card.getSize("height")).toBe(height);
        await browser.keys("Escape");
        await expect(tip).not.toExist();
        await expect(toggle).toHaveAttribute("aria-checked", enabled);
      });
    });

    it("@smoke shows Keep running help without moving the card or toggling the switch", async () => {
      const card = $(selectors.distroCardByName("Debian"));
      const help = card.$('[data-testid="keep-alive-help"]');
      const toggle = card.$('[data-testid="keep-alive-toggle"]');
      const tip = $('[role="tooltip"]:not([hidden])');
      const enabled = await toggle.getAttribute("aria-checked");
      if (enabled === null) throw new Error("Keep running switch is missing aria-checked");
      const height = await card.getSize("height");
      await help.click();
      await expect(tip).toHaveText(expect.stringContaining("hidden WSL session"));
      await expect(tip).toBeDisplayedInViewport();
      expect(await card.getSize("height")).toBe(height);
      await browser.keys("Escape");
      await expect(tip).not.toExist();
      await expect(toggle).toHaveAttribute("aria-checked", enabled);
      await expect(card.$(selectors.startButton)).toBeDisplayed();
    });

    it("@smoke keeps the entire hint visible when the last card is near the lower edge", async () => {
      const selector = selectors.distroCardByName("Ubuntu-legacy") + ' [data-testid="keep-alive-help"]';
      await browser.execute((selector) => {
        const main = document.querySelector("main")!;
        const help = document.querySelector(selector)!;
        main.scrollTop += help.getBoundingClientRect().bottom - main.getBoundingClientRect().bottom + 16;
      }, selector);
      await $(selector).click();
      const tip = $('[role="tooltip"]:not([hidden])');
      await tip.waitForDisplayed();
      const fits = await browser.execute(() => {
        const box = document.querySelector('[role="tooltip"]:not([hidden])')!.getBoundingClientRect();
        const main = document.querySelector("main")!.getBoundingClientRect();
        return box.top >= main.top && box.bottom <= main.bottom && box.left >= main.left && box.right <= main.right;
      });
      await browser.keys("Escape");
      expect(fits).toBe(true);
    });

    it("waits for a WebView that reports a handle before its title", async () => {
      const main = await browser.getWindowHandle();
      await browser.execute(() => {
        // Reproduce EdgeDriver exposing an untitled window during navigation.
        const title = document.title;
        document.title = "";
        window.setTimeout(() => { document.title = title; }, 350);
      });

      await switchToMainWindow();
      expect(await browser.getWindowHandle()).toBe(main);
      expect(await browser.getTitle()).toBe("WSL UI");
    });

    it("settles the online indicators after a state change", async () => {
      // The status bar keeps the loading message visible briefly.
      await $('[role="status"] .bg-theme-status-running').waitForDisplayed();
      const result = await browser.execute(() => {
        const running = document.querySelectorAll(".status-indicator.running");
        const operational = document.querySelector('[role="status"] .bg-theme-status-running');
        return {
          count: running.length,
          steadyCards: Array.from(running).every((element) =>
            getComputedStyle(element, "::after").animationIterationCount !== "infinite"),
          steadyStatus: !!operational && getComputedStyle(operational).animationIterationCount !== "infinite",
        };
      });
      expect(result.count).toBeGreaterThan(0);
      expect(result.steadyCards).toBe(true);
      expect(result.steadyStatus).toBe(true);
    });

    it("keeps the desktop responsive during repeated tray refreshes", async () => {
      const completed = await browser.execute(async () => {
        // @ts-expect-error - Tauri API in the desktop test application
        const invoke = window.__TAURI__.core.invoke;
        if (!await invoke("is_mock_mode_cmd")) throw new Error("Mock WSL required");
        const distributions = await invoke("list_distributions");
        const tasks = Array.from({ length: 20 }, (_, i) =>
          invoke("refresh_tray_menu", i % 2 === 0 ? {} : { distributions }));
        await Promise.all(tasks);
        await invoke("refresh_tray_menu", { distributions: [] });
        await invoke("refresh_tray_menu", { distributions });
        return true;
      });
      expect(completed).toBe(true);
    });

    it("should display all mock distributions", async () => {
      const cardCount = await getDistroCardCount();
      expect(cardCount).toBe(mockDistributions.length);
    });

    it("should display distribution names correctly", async () => {
      for (const distro of mockDistributions) {
        const card = await $(selectors.distroCardByName(distro.name));
        await expect(card).toBeDisplayed();
      }
    });

    it("should show Ubuntu with Online state", async () => {
      const ubuntuCard = await $(selectors.distroCardByName("Ubuntu"));
      await expect(ubuntuCard).toBeDisplayed();

      const badge = await ubuntuCard.$(selectors.stateBadge);
      await badge.waitForDisplayed({ timeout: 3000 });
      const badgeText = await badge.getText();
      expect(badgeText).toBe("ONLINE");
    });

    it("should show Debian with Offline state", async () => {
      const debianCard = await $(selectors.distroCardByName("Debian"));
      await expect(debianCard).toBeDisplayed();

      const badge = await debianCard.$(selectors.stateBadge);
      await badge.waitForDisplayed({ timeout: 3000 });
      const badgeText = await badge.getText();
      expect(badgeText).toBe("OFFLINE");
    });
  });

  describe("Data Accuracy - Mock Data Verification", () => {
    it("should display all distributions with correct states matching mock data", async () => {
      // Verify each distribution's state matches the mock data
      for (const distro of mockDistributions) {
        const expectedState = distro.state === "Running" ? "ONLINE" : "OFFLINE";
        await verifyDistroCardState(distro.name, expectedState);
      }
    });

    it("should show correct WSL version badges", async () => {
      // All mock distributions are WSL 2
      for (const distro of mockDistributions) {
        const card = await $(selectors.distroCardByName(distro.name));
        const versionBadge = await card.$(selectors.wslVersionBadge);
        await expect(versionBadge).toBeDisplayed();

        const versionText = await versionBadge.getText();
        expect(versionText).toContain(String(distro.version));
      }
    });

    it("should show default indicator only on default distribution", async () => {
      // Ubuntu is the default distribution in mock data
      const defaultDistro = mockDistributions.find(d => d.isDefault);
      expect(defaultDistro).toBeDefined();

      if (defaultDistro) {
        const card = await $(selectors.distroCardByName(defaultDistro.name));
        // Default distribution should have a visual indicator (shown as "Primary" badge)
        const cardText = await card.getText();
        expect(cardText.toLowerCase()).toContain("primary");
      }

      // Verify non-default distros don't have primary indicator
      const nonDefaultDistros = mockDistributions.filter(d => !d.isDefault);
      for (const distro of nonDefaultDistros) {
        const card = await $(selectors.distroCardByName(distro.name));
        const cardText = await card.getText();
        // The word "primary" should not appear as a badge
        const hasPrimaryLabel = cardText.toLowerCase().includes("primary");
        expect(hasPrimaryLabel).toBe(false);
      }
    });

    it("should display correct running count in status bar", async () => {
      const runningDistros = mockDistributions.filter(d => d.state === "Running");

      if (await isElementDisplayed(selectors.statusBar)) {
        const statusBar = await $(selectors.statusBar);
        const statusText = await statusBar.getText();
        // Status bar should show running count
        expect(statusText).toContain(String(runningDistros.length));
      }
    });
  });

  describe("State Indicators", () => {
    it("should show stop button for running distributions", async () => {
      const ubuntuCard = await $(selectors.distroCardByName("Ubuntu"));
      const stopButton = await ubuntuCard.$(selectors.stopButton);
      await expect(stopButton).toBeDisplayed();
    });

    it("should show start button for stopped distributions", async () => {
      const debianCard = await $(selectors.distroCardByName("Debian"));
      const startButton = await debianCard.$(selectors.startButton);
      await expect(startButton).toBeDisplayed();
    });
  });

  describe("Header Controls", () => {
    it("should have a refresh button", async () => {
      const refreshButton = await $(selectors.refreshButton);
      await expect(refreshButton).toBeDisplayed();
    });

    it("should have a new distro button", async () => {
      const newButton = await $(selectors.newDistroButton);
      await expect(newButton).toBeDisplayed();
    });

    it("should have a settings button", async () => {
      const settingsButton = await $(selectors.settingsButton);
      await expect(settingsButton).toBeDisplayed();
    });

    it("should refresh the list when clicking refresh", async () => {
      const refreshButton = await $(selectors.refreshButton);
      await refreshButton.click();

      // Wait for distributions to be displayed after refresh
      await browser.waitUntil(
        async () => {
          const count = await getDistroCardCount();
          return count > 0;
        },
        { timeout: 5000, timeoutMsg: "Distributions did not appear after refresh" }
      );

      // Verify distributions are still displayed
      const cardCount = await getDistroCardCount();
      expect(cardCount).toBe(mockDistributions.length);
    });
  });
});




