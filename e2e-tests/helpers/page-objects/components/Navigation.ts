/**
 * Page object for navigation between tabs and pages.
 * Handles tab navigation and back button.
 */

import { Page, expect } from "@playwright/test";
import { Timeout } from "../../constants";

/**
 * Waits for `isOpen` after the pointer has been put on the sidebar's Apps
 * icon, hovering the icon again if the panel does not open.
 *
 * The sidebar starts collapsed and shows its Apps panel only while it believes
 * the pointer hovers the rail, which it learns from `mouseenter`. If it loses
 * that hover state while the pointer sits still (seen on loaded CI runners
 * right after clicking Apps), no new `mouseenter` fires and the panel stays
 * shut. Hovering the same spot again changes nothing, so a retry first leaves
 * the rail for longer than the sidebar's 300 ms collapse delay, which resets
 * its hover state.
 */
export async function hoverAppsIconUntil(
  page: Page,
  isOpen: () => Promise<boolean>,
  timeout: number,
): Promise<void> {
  const appsLink = page.getByRole("link", { name: "Apps" });
  let attempt = 0;
  await expect(async () => {
    if (attempt++ > 0 && !(await isOpen())) {
      const { width, height } = await page.evaluate(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
      }));
      await page.mouse.move(width / 2, height / 2);
      await page.waitForTimeout(500);
      await appsLink.hover({ timeout: Timeout.SHORT });
    }
    await expect.poll(isOpen, { timeout: Timeout.SHORT }).toBe(true);
  }).toPass({ timeout });
}

export class Navigation {
  constructor(public page: Page) {}

  async goToSettingsTab() {
    await this.page.getByRole("link", { name: "Settings" }).click();
  }

  async goToLibraryTab() {
    await this.page.getByRole("link", { name: "Library" }).click();
  }

  async goToAppsTab() {
    const appsLink = this.page.getByRole("link", { name: "Apps" });
    await expect(appsLink).toBeVisible({ timeout: 60000 });
    await appsLink.click();
    await expect(
      this.page.getByRole("heading", { name: "What do you want to build?" }),
    ).toBeVisible({ timeout: Timeout.MEDIUM });
  }

  async goToChatTab() {
    if (await this.chatInputVisible()) return;
    await this.openAppsPane();
    if (await this.appListVisible()) {
      await this.openFirstAppViaList();
    } else {
      await this.openFirstChatOrCreateNew();
    }
    await this.waitForChatInput();
  }

  private async chatInputVisible() {
    return this.page.getByTestId("chat-input-container").isVisible();
  }

  private async openAppsPane() {
    const appsLink = this.page.getByRole("link", { name: "Apps" });
    await expect(appsLink).toBeVisible({ timeout: 60000 });
    await appsLink.click();

    const appList = this.page.getByTestId("app-list-container");
    const chatList = this.page.getByTestId("chat-list-container");
    await hoverAppsIconUntil(
      this.page,
      async () => (await chatList.isVisible()) || (await appList.isVisible()),
      60000,
    );
  }

  private async appListVisible() {
    return this.page.getByTestId("app-list-container").isVisible();
  }

  private async openFirstAppViaList() {
    const appListItem = this.page.locator('[data-testid^="app-list-item-"]');
    await expect(appListItem.first()).toBeVisible({ timeout: 60000 });
    await appListItem.first().click();

    const openInChatButton = this.page.getByRole("button", {
      name: "Open in Chat",
    });
    await expect(openInChatButton).toBeVisible({ timeout: 60000 });
    await expect(openInChatButton).toBeEnabled({ timeout: 60000 });
    await openInChatButton.click();
  }

  private async openFirstChatOrCreateNew() {
    const chatList = this.page.getByTestId("chat-list-container");
    await expect(chatList).toBeVisible({ timeout: 60000 });

    const existingChat = this.page.locator('[data-testid^="chat-list-item-"]');
    const emptyChatList = this.page.getByText("No chats found", {
      exact: true,
    });
    await expect(async () => {
      expect(
        (await existingChat.count()) > 0 || (await emptyChatList.isVisible()),
      ).toBe(true);
    }).toPass({ timeout: 60000 });

    if ((await existingChat.count()) > 0) {
      await existingChat.first().click();
      return;
    }

    await this.page.getByTestId("new-chat-button").click();
  }

  private async waitForChatInput() {
    await expect(this.page.getByTestId("chat-input-container")).toBeVisible({
      timeout: 60000,
    });
  }

  async goToTemplatesTab() {
    await this.page.getByRole("link", { name: "Templates" }).click();
  }

  async goToPluginsTab() {
    await this.page.getByRole("link", { name: "Plugins" }).click();
  }

  async clickBackButton() {
    await this.page.getByRole("button", { name: "Back" }).click();
  }

  async selectTemplate(templateName: string) {
    await this.page.getByRole("img", { name: templateName }).click();
  }

  async goToTemplatesAndSelectTemplate(templateName: "Next.js Template") {
    await this.goToTemplatesTab();
    await this.selectTemplate(templateName);
    await this.goToAppsTab();
  }
}
