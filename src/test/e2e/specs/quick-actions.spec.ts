/**
 * E2E Tests for Quick Actions Menu
 *
 * Tests the quick actions menu functionality:
 * - Opening the menu
 * - Available actions (terminal, IDE, explorer, etc.)
 * - Action execution and verification
 */

import {
  selectors,
  focusMainWindow,
  waitForQuickActionsClosed,
  waitForActionComplete,
  waitForDistroState,
  waitForDialog,
  waitForDialogToDisappear,
  verifyDistroCardState,
  mockDistributions,
  switchToMainWindow,
} from "../utils";
import { setupHooks, actions } from "../base";

describe("Quick Actions Menu", () => {
  setupHooks.standard();

  // The popup is a persistent native window. Close it before the next
  // test reloads the main WebView and discards the old focus listeners.
  afterEach(async () => {
    if (await browser.getTitle() === "WSL UI Popup") {
      await actions.closeQuickActionsMenu();
    }
  });

  /**
   * Helper to close menu by clicking outside.
   * This is specific to this test file for verifying click-outside behavior.
   * Note: actions.closeQuickActionsMenu uses Escape key instead.
   */
  async function closeMenuByClickingOutside(): Promise<void> {
    await focusMainWindow();
    const main = await $("main");
    await main.click();

    const quickActionsButton = await $(selectors.distroCardByName("Ubuntu")).$(selectors.quickActionsButton);
    await browser.waitUntil(
      async () => (await quickActionsButton.getAttribute("aria-expanded")) === "false",
      { timeout: 3000, timeoutMsg: "Menu did not close" }
    );
  }

  describe("Menu Toggle", () => {
    it("should have quick actions button on distro cards", async () => {
      const ubuntuCard = await $(selectors.distroCardByName("Ubuntu"));
      const quickActionsButton = await ubuntuCard.$(selectors.quickActionsButton);
      await expect(quickActionsButton).toBeDisplayed();
    });

    it("should open quick actions menu when clicked", async () => {
      await actions.openQuickActionsMenu("Ubuntu");
      const menu = await $(selectors.quickActionsMenu);
      await expect(menu).toBeDisplayed();
    });

    it("dispatches Rename once after the first menu loses native focus", async () => {
      type Trace = { shown: string[]; closed: string[]; actions: string[][] };
      type TestWindow = Window & { __menuTrace?: Trace };
      await browser.execute(async () => {
        // @ts-expect-error - Tauri global API is enabled in the desktop app.
        const { event, window: windows } = window.__TAURI__;
        const main = windows.getCurrentWindow();
        const trace: Trace = { shown: [], closed: [], actions: [] };
        (window as TestWindow).__menuTrace = trace;
        type MenuEvent = { payload: { sessionId: string; actionId: string } };
        await event.listen("popup-content-ready", ({ payload }: MenuEvent) => trace.shown.push(payload.sessionId));
        await event.listen("popup-close", ({ payload }: MenuEvent) => trace.closed.push(payload.sessionId));
        await event.listen("popup-action-selected", ({ payload }: MenuEvent) => {
          trace.actions.push([payload.sessionId, payload.actionId]);
        });
        // Return focus to the main window exactly once as the first menu opens.
        await main.once("tauri://blur", () => main.setFocus());
      });

      await actions.openRenameDialog("Debian");
      const trace = await browser.execute(() => (window as TestWindow).__menuTrace);
      if (!trace) throw new Error("Lost the main WebView during menu activation");
      expect(trace.shown).toHaveLength(2);
      expect(trace.shown[0]).not.toBe(trace.shown[1]);
      expect(trace.closed).toEqual([trace.shown[0]]);
      expect(trace.actions).toEqual([[trace.shown[1], "manage:rename"]]);
      await expect($(selectors.renameDialog)).toBeDisplayed();
    });

    it("should close menu when clicking outside", async () => {
      await actions.openQuickActionsMenu("Ubuntu");
      const menu = await $(selectors.quickActionsMenu);
      await expect(menu).toBeDisplayed();

      // Click outside to close (testing specific click-outside behavior)
      await closeMenuByClickingOutside();

      const quickActionsButton = await $(selectors.distroCardByName("Ubuntu")).$(selectors.quickActionsButton);
      expect(await quickActionsButton.getAttribute("aria-expanded")).toBe("false");
    });
  });

  describe("Accessibility scaling", () => {
    it("@smoke keeps status icons visible in a narrow WebView", async () => {
      await actions.openManageSubmenu("Ubuntu");
      const fits = await browser.execute(() => {
        const root = document.getElementById("popup-root")!;
        const previous = root.style.width;
        try {
          // The 260px popup has about 173 CSS pixels at 150% text scaling.
          root.style.width = "173px";
          const indicators = root.querySelectorAll('[data-testid^="requires-"]');
          const bounds = root.getBoundingClientRect();
          return indicators.length > 0 && root.scrollWidth <= root.clientWidth &&
            Array.from(indicators).every((icon) => {
              const rect = icon.getBoundingClientRect();
              return rect.width > 0 && rect.left >= bounds.left && rect.right <= bounds.right;
            });
        } finally {
          root.style.width = previous;
        }
      });
      expect(fits).toBe(true);
    });

    it("@smoke scrolls the last disk usage line above the dialog edge with large text", async () => {
      await actions.openQuickActionsMenu("Ubuntu");
      await $(selectors.quickAction("custom-disk-usage")).click();
      await switchToMainWindow();
      await $('[role="dialog"] pre').waitForDisplayed({ timeout: 5000 });
      const visible = await browser.execute(async () => {
        const root = document.documentElement;
        const pre = document.querySelector<HTMLElement>('[role="dialog"] pre')!;
        const body = pre.parentElement!;
        const frame = body.parentElement!;
        const originalSize = root.style.fontSize;
        const originalOutput = pre.textContent;
        try {
          // Keep the mock deterministic on both 720p and larger displays.
          root.style.fontSize = Math.max(24, window.innerHeight / 30) + "px";
          pre.textContent = "/dev/sda  100G  35G  65G  35%  /mnt/data\n".repeat(80) + "last line";
          await Promise.all(frame.getAnimations().map((animation) => animation.finished));
          body.scrollTop = body.scrollHeight;
          return body.scrollTop > 0 && pre.getBoundingClientRect().bottom <= frame.getBoundingClientRect().bottom;
        } finally {
          root.style.fontSize = originalSize;
          pre.textContent = originalOutput;
        }
      });
      expect(visible).toBe(true);
    });
  });

  describe("Available Actions", () => {
    beforeEach(async () => {
      await actions.openQuickActionsMenu("Ubuntu");
    });

    it("should have Open File Explorer action", async () => {
      const action = await $(selectors.explorerAction);
      await expect(action).toBeDisplayed();
    });

    it("should have Open in IDE action", async () => {
      const action = await $(selectors.ideAction);
      await expect(action).toBeDisplayed();
    });

    it("should have Restart action", async () => {
      const action = await $(selectors.restartAction);
      await expect(action).toBeDisplayed();
    });

    it("should have Export action", async () => {
      const action = await $(selectors.exportAction);
      await expect(action).toBeDisplayed();
    });

    it("should have Clone action", async () => {
      const action = await $(selectors.cloneAction);
      await expect(action).toBeDisplayed();
    });

    it("should have Set as Default action", async () => {
      const action = await $(selectors.setDefaultAction);
      await expect(action).toBeDisplayed();
    });
  });

  describe("Clone Dialog", () => {
    it("should open clone dialog when Clone action is clicked", async () => {
      // Use stopped distro to avoid stop confirmation
      await actions.openQuickActionsMenu("Debian");

      const cloneAction = await $(selectors.cloneAction);
      await expect(cloneAction).toBeDisplayed();
      await cloneAction.click();

      // Clone dialog should open
      const dialog = await waitForDialog(selectors.cloneDialog, 5000);
      await expect(dialog).toBeDisplayed();

      // Verify clone dialog has expected elements
      const nameInput = await $(selectors.cloneNameInput);
      await expect(nameInput).toBeDisplayed();

      // Verify it has a suggested name based on source
      const suggestedName = await nameInput.getValue();
      expect(suggestedName).toContain("Debian");

      // Cancel to clean up
      const cancelButton = await $(selectors.cloneCancelButton);
      await cancelButton.click();
      await waitForDialogToDisappear(selectors.cloneDialog, 3000);
    });

    it("should show stop dialog when cloning running distribution", async () => {
      // Ubuntu is running
      await verifyDistroCardState("Ubuntu", "ONLINE");

      await actions.openQuickActionsMenu("Ubuntu");

      const cloneAction = await $(selectors.cloneAction);
      await cloneAction.click();

      // Should show stop confirmation dialog first
      const stopDialog = await waitForDialog(selectors.stopAndActionDialog, 5000);
      const dialogText = await stopDialog.getText();
      expect(dialogText.toLowerCase()).toContain("stop");

      // Cancel
      const cancelButton = await $(selectors.stopDialogCancelButton);
      await cancelButton.click();
      await waitForDialogToDisappear(selectors.stopAndActionDialog, 3000);
    });
  });

  describe("Set Default", () => {
    it("should have Set Default action available", async () => {
      // Debian is not default initially
      await actions.openQuickActionsMenu("Debian");

      const defaultAction = await $(selectors.setDefaultAction);
      await expect(defaultAction).toBeDisplayed();

      // Verify text says "Set as Default" (not disabled)
      const text = await defaultAction.getText();
      expect(text).toContain("Set as Default");
    });

    it("should change default distribution when Set Default is clicked", async () => {
      // Ubuntu is default initially
      const defaultDistro = mockDistributions.find(d => d.isDefault);
      expect(defaultDistro?.name).toBe("Ubuntu");

      // Set Debian as default
      await actions.openQuickActionsMenu("Debian");

      const defaultAction = await $(selectors.setDefaultAction);
      await defaultAction.click();
      await switchToMainWindow();

      // Wait for Debian to show as primary
      await browser.waitUntil(
        async () => {
          const debianCard = await $(selectors.distroCardByName("Debian"));
          const text = await debianCard.getText();
          return text.toLowerCase().includes("primary");
        },
        { timeout: 5000, timeoutMsg: "Debian did not become primary" }
      );

      // Verify Debian now shows as primary (default)
      const debianCardAfter = await $(selectors.distroCardByName("Debian"));
      const debianText = await debianCardAfter.getText();
      expect(debianText.toLowerCase()).toContain("primary");

      // Verify Ubuntu no longer shows as primary
      const ubuntuCard = await $(selectors.distroCardByName("Ubuntu"));
      const ubuntuText = await ubuntuCard.getText();
      expect(ubuntuText.toLowerCase()).not.toContain("primary");
    });
  });

  describe("Restart Action", () => {
    it("should restart a running distribution", async () => {
      // Ubuntu is running
      await verifyDistroCardState("Ubuntu", "ONLINE");

      await actions.openQuickActionsMenu("Ubuntu");

      const restartAction = await $(selectors.restartAction);
      await restartAction.click();

      // The card was already ONLINE before the command. Wait for the
      // popup action to be handled and the new list to be fetched.
      await waitForQuickActionsClosed("Ubuntu");
      await waitForActionComplete();
      await waitForDistroState("Ubuntu", "ONLINE", 15000);
    });
  });

  describe("Action Execution Verification", () => {
    it("should close menu after action is executed", async () => {
      await actions.openQuickActionsMenu("Debian");

      // Menu should be open
      const menu = await $(selectors.quickActionsMenu);
      await expect(menu).toBeDisplayed();

      // Click an action that doesn't open a dialog (Set Default)
      const defaultAction = await $(selectors.setDefaultAction);
      await defaultAction.click();
      await switchToMainWindow();

      const quickActionsButton = await $(selectors.distroCardByName("Debian")).$(selectors.quickActionsButton);
      await browser.waitUntil(
        async () => (await quickActionsButton.getAttribute("aria-expanded")) === "false",
        { timeout: 5000, timeoutMsg: "Menu did not close after action" }
      );

      expect(await quickActionsButton.getAttribute("aria-expanded")).toBe("false");
      await expect($(selectors.distroCardByName("Debian")).$('[data-testid="primary-badge"]')).toBeDisplayed();
    });

    it("should disable actions during operation", async () => {
      const ubuntuCard = await $(selectors.distroCardByName("Ubuntu"));
      const quickActionsButton = await ubuntuCard.$(selectors.quickActionsButton);

      // Start an operation (stop)
      const stopButton = await ubuntuCard.$(selectors.stopButton);
      await stopButton.click();

      // Quick actions button should be disabled during operation
      const isDisabled = await quickActionsButton.getAttribute("disabled");
      expect(isDisabled).not.toBeNull();

      // Wait for operation to complete
      await waitForDistroState("Ubuntu", "OFFLINE", 10000);
    });
  });

  describe("Distribution Info Dialog", () => {
    /**
     * Helper to open info dialog for a distro.
     * This is specific to this test file for info dialog tests.
     */
    async function openInfoDialog(distroName: string): Promise<void> {
      await actions.openQuickActionsMenu(distroName);

      const infoAction = await $(selectors.infoAction);
      await infoAction.click();

      await waitForDialog(selectors.distroInfoDialog, 5000);
    }

    it("should have Distribution Info action in quick actions menu", async () => {
      await actions.openQuickActionsMenu("Ubuntu");

      const infoAction = await $(selectors.infoAction);
      await expect(infoAction).toBeDisplayed();

      const text = await infoAction.getText();
      expect(text).toContain("Distribution Info");
    });

    it("should open info dialog when Distribution Info action is clicked", async () => {
      await openInfoDialog("Ubuntu");

      const infoDialog = await $(selectors.distroInfoDialog);
      await expect(infoDialog).toBeDisplayed();
    });

    it("should display distribution name in info dialog", async () => {
      await openInfoDialog("Ubuntu");

      const infoDialog = await $(selectors.distroInfoDialog);
      await expect(infoDialog).toBeDisplayed();

      // Check name is displayed
      const nameRow = await $(selectors.infoName);
      const nameText = await nameRow.getText();
      expect(nameText).toContain("Ubuntu");
    });

    it("should display distribution ID (GUID) in info dialog", async () => {
      await openInfoDialog("Ubuntu");

      // Check ID is displayed (mock returns GUIDs like {mock-guid-XXXX-...})
      const idRow = await $(selectors.infoId);
      const idText = await idRow.getText();
      expect(idText).toMatch(/\{.*\}/); // Contains a GUID-like format
    });

    it("should display WSL version in info dialog", async () => {
      await openInfoDialog("Ubuntu");

      const versionRow = await $(selectors.infoVersion);
      const versionText = await versionRow.getText();
      expect(versionText).toMatch(/WSL [12]/);
    });

    it("should display install location in info dialog", async () => {
      await openInfoDialog("Ubuntu");

      // Mock location is like C:\Users\MockUser\AppData\Local\Packages\Ubuntu
      const locationRow = await $(selectors.infoLocation);
      const locationText = await locationRow.getText();
      expect(locationText).toContain("Ubuntu");
    });

    it("should display disk size in info dialog", async () => {
      await openInfoDialog("Ubuntu");

      // Mock disk size for Ubuntu is 8GB
      const diskRow = await $(selectors.infoDiskSize);
      const diskText = await diskRow.getText();
      expect(diskText).toMatch(/GB|MB/); // Contains a size unit
    });

    it("should display install source in info dialog", async () => {
      await openInfoDialog("Ubuntu");

      // Ubuntu's mock source is "store" which displays as "Microsoft Store"
      const sourceRow = await $(selectors.infoSource);
      const sourceText = await sourceRow.getText();
      expect(sourceText.length).toBeGreaterThan(0);
    });

    it("should close info dialog when close button is clicked", async () => {
      await openInfoDialog("Ubuntu");

      const infoDialog = await $(selectors.distroInfoDialog);
      await expect(infoDialog).toBeDisplayed();

      // Click close button
      const closeButton = await $(selectors.infoCloseButton);
      await closeButton.click();
      await waitForDialogToDisappear(selectors.distroInfoDialog, 3000);

      // Dialog should be closed
      const dialogAfter = await $(selectors.distroInfoDialog);
      let isDisplayed = false;
      try {
        isDisplayed = await dialogAfter.isDisplayed();
      } catch {
        isDisplayed = false;
      }
      expect(isDisplayed).toBe(false);
    });

    it("should close info dialog when Escape key is pressed", async () => {
      await openInfoDialog("Ubuntu");

      const infoDialog = await $(selectors.distroInfoDialog);
      await expect(infoDialog).toBeDisplayed();

      // Press Escape
      await browser.keys("Escape");
      await waitForDialogToDisappear(selectors.distroInfoDialog, 3000);

      // Dialog should be closed
      const dialogAfter = await $(selectors.distroInfoDialog);
      let isDisplayed = false;
      try {
        isDisplayed = await dialogAfter.isDisplayed();
      } catch {
        isDisplayed = false;
      }
      expect(isDisplayed).toBe(false);
    });
  });
});
