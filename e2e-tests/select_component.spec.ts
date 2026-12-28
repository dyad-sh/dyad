import { expect } from "@playwright/test";
import { testSkipIfWindows, Timeout } from "./helpers/test_helper";

testSkipIfWindows("select component", async ({ po }) => {
  await po.setUp();
  await po.sendPrompt("tc=basic");
  await po.previewPanel.ensurePreviewPanelOpen();
  await po.previewPanel.clickPreviewPickElement();

  await po.previewPanel
    .getPreviewIframeElement()
    .contentFrame()
    .getByRole("heading", { name: "Welcome to Your Blank App" })
    .click();

  await po.previewPanel.snapshotPreview();
  await po.previewPanel.snapshotSelectedComponentsDisplay();

  await po.sendPrompt("[dump] make it smaller");
  await po.previewPanel.snapshotPreview();
  await expect(
    po.previewPanel.getSelectedComponentsDisplay(),
  ).not.toBeVisible();
  await expect(po.previewPanel.getPreviewPickElementButton()).toBeEnabled();
  await expect(po.previewPanel.getPreviewPickElementButton()).toHaveAttribute(
    "aria-pressed",
    "false",
  );

  await po.snapshotServerDump("all-messages");

  // Send one more prompt to make sure it's a normal message.
  await po.sendPrompt("[dump] tc=basic");
  await po.snapshotServerDump("last-message");
});

testSkipIfWindows(
  "Pro users can pick and unpick static text for chat",
  async ({ po }) => {
    await po.setUpDyadPro({ autoApprove: true });
    await po.sendPrompt("tc=basic");
    await po.previewPanel.ensurePreviewPanelOpen();
    await po.previewPanel.clickPreviewPickElement();

    const heading = po.previewPanel
      .getPreviewIframeElement()
      .contentFrame()
      .getByRole("heading", { name: "Welcome to Your Blank App" });
    const selection = po.previewPanel.getSelectedComponentsDisplay();
    await heading.click();
    await expect(selection).toContainText("src/pages/Index.tsx");
    await expect(heading).toHaveJSProperty("isContentEditable", false);
    await expect(
      po.page.getByRole("button", { name: "Margin", exact: true }),
    ).toHaveCount(0);

    await heading.click();
    await expect(selection).toHaveCount(0);
  },
);

testSkipIfWindows("select multiple components", async ({ po }) => {
  await po.setUp();
  await po.sendPrompt("tc=basic");
  await po.previewPanel.ensurePreviewPanelOpen();
  await po.previewPanel.clickPreviewPickElement();

  await po.previewPanel
    .getPreviewIframeElement()
    .contentFrame()
    .getByRole("heading", { name: "Welcome to Your Blank App" })
    .click();

  await po.previewPanel
    .getPreviewIframeElement()
    .contentFrame()
    .getByText("Made with Dyad")
    .click();

  await po.previewPanel.snapshotPreview();
  await po.previewPanel.snapshotSelectedComponentsDisplay();

  await po.sendPrompt("[dump] make both smaller");
  await po.previewPanel.snapshotPreview();
  await expect(
    po.previewPanel.getSelectedComponentsDisplay(),
  ).not.toBeVisible();
  await expect(po.previewPanel.getPreviewPickElementButton()).toBeEnabled();
  await expect(po.previewPanel.getPreviewPickElementButton()).toHaveAttribute(
    "aria-pressed",
    "false",
  );

  await po.snapshotServerDump("last-message");
});

testSkipIfWindows("deselect component", async ({ po }) => {
  await po.setUp();
  await po.sendPrompt("tc=basic");
  await po.previewPanel.ensurePreviewPanelOpen();
  await po.previewPanel.clickPreviewPickElement();

  await po.previewPanel
    .getPreviewIframeElement()
    .contentFrame()
    .getByRole("heading", { name: "Welcome to Your Blank App" })
    .click();

  await po.previewPanel.snapshotPreview();
  await po.previewPanel.snapshotSelectedComponentsDisplay();

  // Deselect the component and make sure the state has reverted
  await po.previewPanel.clickDeselectComponent();

  await po.previewPanel.snapshotPreview();
  await expect(
    po.previewPanel.getSelectedComponentsDisplay(),
  ).not.toBeVisible();

  // Send one more prompt to make sure it's a normal message.
  await po.sendPrompt("[dump] tc=basic");
  await po.snapshotServerDump("last-message");
});

testSkipIfWindows(
  "deselect individual component from multiple",
  async ({ po }) => {
    await po.setUp();
    await po.sendPrompt("tc=basic");
    await po.previewPanel.ensurePreviewPanelOpen();
    await po.previewPanel.clickPreviewPickElement();

    await po.previewPanel
      .getPreviewIframeElement()
      .contentFrame()
      .getByRole("heading", { name: "Welcome to Your Blank App" })
      .click();

    await po.previewPanel
      .getPreviewIframeElement()
      .contentFrame()
      .getByText("Made with Dyad")
      .click();

    await po.previewPanel.snapshotSelectedComponentsDisplay();

    await po.previewPanel.clickDeselectComponent({ index: 0 });

    await po.previewPanel.snapshotPreview();
    await po.previewPanel.snapshotSelectedComponentsDisplay();

    await expect(po.previewPanel.getSelectedComponentsDisplay()).toBeVisible();
  },
);

testSkipIfWindows("upgrade app to select component", async ({ po }) => {
  await po.setUp();
  await po.importApp("select-component");
  await po.appManagement.getTitleBarAppNameButton().click();
  await po.appManagement.clickAppUpgradeButton({
    upgradeId: "component-tagger",
  });
  await po.appManagement.expectAppUpgradeButtonIsNotVisible({
    upgradeId: "component-tagger",
  });
  await po.snapshotAppFiles({ name: "app-upgraded" });
  await po.appManagement.clickOpenInChatButton();
  // The upgrade commit should be reflected in the current version. Runtime
  // file commits can advance the exact version number.
  const versionButton = po.page.getByRole("button", {
    name: /^Version \d+$/,
  });
  await expect
    .poll(
      async () => {
        const label = await versionButton.textContent();
        return Number(label?.match(/^Version (\d+)$/)?.[1] ?? 0);
      },
      { timeout: Timeout.MEDIUM },
    )
    .toBeGreaterThanOrEqual(2);
  await po.clickRestart();

  await po.previewPanel.clickPreviewPickElement();

  await po.previewPanel
    .getPreviewIframeElement()
    .contentFrame()
    .getByRole("heading", { name: "Launch Your Next Project" })
    .click();

  await po.sendPrompt("[dump] make it smaller");
  await po.snapshotServerDump("last-message");
});

testSkipIfWindows("select component next.js", async ({ po }) => {
  await po.setUp({ autoApprove: true });

  await po.navigation.goToTemplatesAndSelectTemplate("Next.js Template");
  await po.chatActions.selectChatMode("build");
  // Next.js apps take longer to build on the first prompt, use LONG timeout
  await po.sendPrompt("tc=basic", { timeout: Timeout.LONG });
  await po.previewPanel.ensurePreviewPanelOpen();

  // Wait for the preview iframe to be visible before interacting
  // Next.js apps take longer to compile and start the dev server
  await po.previewPanel.expectPreviewIframeIsVisible();

  // Wait for the heading to be visible in the iframe before interacting
  // This ensures the Next.js page has fully loaded
  const heading = po.previewPanel
    .getPreviewIframeElement()
    .contentFrame()
    .getByRole("heading", { name: "Blank page" });
  await expect(heading).toBeVisible({ timeout: Timeout.EXTRA_LONG });

  // Click pick element button to enter component selection mode
  await po.previewPanel.clickPreviewPickElement();

  // Click the heading to select it as a component
  await heading.click();

  // Wait for the selected component display to appear after clicking the component
  // Use toPass() for retry logic since component selection may take time to register
  await expect(async () => {
    await expect(po.previewPanel.getSelectedComponentsDisplay()).toBeVisible();
  }).toPass({ timeout: Timeout.MEDIUM });

  await po.previewPanel.snapshotPreview();
  await po.previewPanel.snapshotSelectedComponentsDisplay();

  await po.sendPrompt("[dump] make it smaller");
  await po.previewPanel.snapshotPreview();

  await po.snapshotServerDump("all-messages");
});
