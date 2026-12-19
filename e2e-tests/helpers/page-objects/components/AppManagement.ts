/**
 * Page object for app management functionality.
 * Handles app selection, importing, renaming, and app-related operations.
 */

import { Page, expect } from "@playwright/test";
import * as eph from "electron-playwright-helpers";
import { ElectronApplication } from "playwright";
import path from "path";
import { execSync, execFileSync } from "child_process";
import { existsSync, readFileSync } from "node:fs";
import { Timeout } from "../../constants";
import { hoverAppsIconUntil } from "./Navigation";

export class AppManagement {
  constructor(
    public page: Page,
    private electronApp: ElectronApplication,
    private userDataDir: string,
  ) {}

  getTitleBarAppNameButton() {
    return this.page.getByTestId("title-bar-app-name-button");
  }

  getAppListItem({ appName }: { appName: string }) {
    return this.page.getByTestId(`app-list-item-${appName}`);
  }

  async showAppList() {
    const appListContainer = this.page.getByTestId("app-list-container");
    if (await appListContainer.isVisible().catch(() => false)) {
      return;
    }

    const telemetryLaterButton = this.page.getByTestId(
      "telemetry-later-button",
    );
    if (await telemetryLaterButton.isVisible().catch(() => false)) {
      await telemetryLaterButton.click({ timeout: Timeout.MEDIUM });
    }

    // On an app's page the Apps panel lists that app's chats, with a button
    // back to the full list.
    const viewAllAppsButton = this.page.getByTestId("view-all-apps-button");
    await this.page.getByRole("link", { name: "Apps" }).hover();
    await hoverAppsIconUntil(
      this.page,
      async () =>
        (await appListContainer.isVisible()) ||
        (await viewAllAppsButton.isVisible()),
      Timeout.MEDIUM,
    );
    if (
      !(await appListContainer.isVisible()) &&
      (await viewAllAppsButton.isVisible())
    ) {
      await viewAllAppsButton.click({ timeout: Timeout.SHORT });
    }
    await expect(appListContainer).toBeVisible({
      timeout: Timeout.MEDIUM,
    });
  }

  async isCurrentAppNameNone() {
    await expect(async () => {
      await expect(this.getTitleBarAppNameButton()).toHaveAttribute(
        "data-app-name",
        "",
      );
    }).toPass();
  }

  async getCurrentAppName() {
    // Make sure to wait for the app to be set to avoid a race condition.
    await expect(async () => {
      await expect(this.getTitleBarAppNameButton()).not.toHaveAttribute(
        "data-app-name",
        "",
      );
    }).toPass();
    return (
      (await this.getTitleBarAppNameButton().getAttribute("data-app-name")) ??
      undefined
    );
  }

  async getCurrentAppPath() {
    // Prefer data-app-path: after a template path-swap, the on-disk folder is
    // a slugified name that differs from the display name.
    await expect(async () => {
      await expect(this.getTitleBarAppNameButton()).not.toHaveAttribute(
        "data-app-path",
        "",
      );
    }).toPass();
    const appPath =
      await this.getTitleBarAppNameButton().getAttribute("data-app-path");
    if (!appPath) {
      throw new Error("No current app path found");
    }
    return path.isAbsolute(appPath)
      ? appPath
      : path.join(this.userDataDir, "dyad-apps", appPath);
  }

  getAppPath({ appName }: { appName: string }) {
    return path.join(this.userDataDir, "dyad-apps", appName);
  }

  async clickAppListItem({ appName }: { appName: string }) {
    await expect(async () => {
      await this.showAppList();
      const appListItem = this.getAppListItem({ appName });
      await expect(appListItem).toBeVisible({ timeout: Timeout.SHORT });
      await appListItem.click({ timeout: 1_000 });
    }).toPass({ timeout: Timeout.MEDIUM });
  }

  async clickOpenInChatButton() {
    await this.page.getByRole("button", { name: "Open in Chat" }).click();
  }

  locateAppUpgradeButton({ upgradeId }: { upgradeId: string }) {
    return this.page.getByTestId(`app-upgrade-${upgradeId}`);
  }

  async clickAppUpgradeButton({ upgradeId }: { upgradeId: string }) {
    await this.locateAppUpgradeButton({ upgradeId }).click();
  }

  async expectAppUpgradeButtonIsNotVisible({
    upgradeId,
  }: {
    upgradeId: string;
  }) {
    await expect(this.locateAppUpgradeButton({ upgradeId })).toBeHidden({
      timeout: Timeout.MEDIUM,
    });
  }

  async expectNoAppUpgrades() {
    await expect(this.page.getByTestId("no-app-upgrades-needed")).toBeVisible({
      timeout: Timeout.LONG,
    });
  }

  async clickAppDetailsRenameAppButton() {
    await this.page.getByTestId("app-details-rename-app-button").click();
  }

  async clickAppDetailsMoreOptions() {
    await this.page.getByTestId("app-details-more-options-button").click();
  }

  async clickAppDetailsCopyAppButton() {
    await this.page.getByRole("button", { name: "Copy app" }).click();
  }

  async clickConnectSupabaseButton() {
    await this.page.getByTestId("connect-supabase-button").click();
  }

  async startDatabaseIntegrationSetup(_provider: "supabase" | "neon") {
    // The in-chat integration card is now read-only outside the Agent v2
    // pending-integration flow (which the markdown-driven test fixtures don't
    // trigger). Navigate to the app details page where the connectors live so
    // the rest of the setup flow (clickConnect*Button, selectNeonProject, etc.)
    // can continue against the same UI as before.
    await this.getTitleBarAppNameButton().click();
  }

  async clickConnectNeonButton() {
    await this.page.getByTestId("connect-neon-button").click();
  }

  async selectNeonProject(projectName: string) {
    const projectSelect = this.page.getByTestId("neon-project-select");
    await expect(projectSelect).toBeVisible({ timeout: Timeout.MEDIUM });
    await projectSelect.click();
    await this.page
      .getByRole("option", {
        name: new RegExp(
          `^${projectName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
          "i",
        ),
      })
      .click();
    await expect(this.page.getByTestId("neon-branch-select")).toBeVisible({
      timeout: Timeout.MEDIUM,
    });
  }

  async selectNeonBranch(branchName: string) {
    const branchSelect = this.page.getByTestId("neon-branch-select");
    await expect(branchSelect).toBeVisible({ timeout: Timeout.MEDIUM });
    await branchSelect.click();
    await this.page
      .getByRole("option", {
        name: new RegExp(
          `^${branchName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
          "i",
        ),
      })
      .click();
  }

  // Imported apps default to needs_app_blueprint=0; flip it so tests can
  // exercise the blueprint approval flow against an imported fixture.
  async enableAppBlueprintForCurrentApp() {
    await this.setNeedsAppBlueprintForCurrentApp(true);
  }

  async setNeedsAppBlueprintForCurrentApp(value: boolean) {
    const appName = await this.getCurrentAppName();
    if (!appName) throw new Error("No current app to update blueprint state");
    await this.page.evaluate(
      async ({ appName, value }) => {
        await (window as any).electron.ipcRenderer.invoke(
          "test:set-needs-app-blueprint",
          { appName, value },
        );
      },
      { appName, value },
    );
  }

  async getCurrentAppProcessId(): Promise<number | null> {
    const appName = await this.getCurrentAppName();
    if (!appName) throw new Error("No current app to inspect");
    return this.page.evaluate(async (appName) => {
      return (await (window as any).electron.ipcRenderer.invoke(
        "test:get-app-process-id",
        { appName },
      )) as number | null;
    }, appName);
  }

  async importApp(appDir: string) {
    await this.page.getByRole("button", { name: "Import App" }).click();
    await eph.stubDialog(this.electronApp, "showOpenDialog", {
      filePaths: [
        path.join(
          __dirname,
          "..",
          "..",
          "..",
          "fixtures",
          "import-app",
          appDir,
        ),
      ],
    });
    await this.page.getByRole("button", { name: "Select Folder" }).click();
    await this.page.getByRole("button", { name: "Import" }).click();
    // Import opens the new app's chat once the main process answers. Return
    // only when that navigation has landed: a caller that navigates in the
    // meantime (goToChatTab's Apps click) races the pending route change and
    // can end up on home with the app pane closed.
    await expect(this.page.getByTestId("chat-input-container")).toBeVisible({
      timeout: Timeout.MEDIUM,
    });
  }

  async configureGitUser({
    email = "test@example.com",
    name = "Test User",
    disableGpgSign = true,
  }: {
    email?: string;
    name?: string;
    disableGpgSign?: boolean;
  } = {}) {
    const appPath = await this.getCurrentAppPath();
    if (!appPath) {
      throw new Error("App path not found");
    }

    execFileSync("git", ["config", "user.email", email], { cwd: appPath });
    execFileSync("git", ["config", "user.name", name], { cwd: appPath });
    if (disableGpgSign) {
      execSync("git config commit.gpgsign false", { cwd: appPath });
    }
  }

  async ensurePnpmInstall() {
    const appPath = await this.getCurrentAppPath();
    if (!appPath) {
      throw new Error("No app selected");
    }

    const maxDurationMs = 180_000; // 3 minutes
    const retryIntervalMs = 15_000;
    const startTime = Date.now();
    let lastOutput = "";
    const packageJson = JSON.parse(
      readFileSync(path.join(appPath, "package.json"), "utf8"),
    );
    const expectedDependencies = Object.keys({
      ...packageJson.dependencies,
      ...packageJson.devDependencies,
    });

    while (Date.now() - startTime < maxDurationMs) {
      try {
        console.log(`Checking installed dependencies in ${appPath}...`);
        const missingDependencies = expectedDependencies.filter(
          (dependency) =>
            !existsSync(
              path.join(appPath, "node_modules", dependency, "package.json"),
            ),
        );
        lastOutput = missingDependencies.length
          ? `MISSING: ${missingDependencies.join(", ")}`
          : "All dependencies installed";
        console.log(`Dependency check output: ${lastOutput}`);
        if (lastOutput.includes("All dependencies installed")) {
          return;
        }
      } catch (error: any) {
        // Capture any error output to include in the final error if we time out
        const stdOut = error?.stdout ? error.stdout.toString() : "";
        const stdErr = error?.stderr ? error.stderr.toString() : "";
        lastOutput = [stdOut, stdErr, error?.message]
          .filter(Boolean)
          .join("\n");
        console.error("Dependency check command failed:", lastOutput);
      }

      const elapsed = Date.now() - startTime;
      const remaining = Math.max(0, maxDurationMs - elapsed);
      const waitMs = Math.min(retryIntervalMs, remaining);
      if (waitMs <= 0) break;
      console.log(`Waiting ${waitMs}ms before retry...`);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }

    throw new Error(
      `Dependencies not fully installed in ${appPath} after 3 minutes. Last output: ${lastOutput}`,
    );
  }

  async ensureCodeExplorerReady() {
    const appPath = await this.getCurrentAppPath();
    if (!appPath) {
      throw new Error("No app selected");
    }

    const maxDurationMs = 180_000;
    const retryIntervalMs = 5_000;
    const startTime = Date.now();
    let lastOutput = "";

    while (Date.now() - startTime < maxDurationMs) {
      try {
        const stdout = execFileSync(
          process.execPath,
          [
            "-e",
            [
              'const fs = require("fs");',
              'const path = require("path");',
              "const appPath = process.cwd();",
              'require.resolve("typescript", { paths: [appPath] });',
              'const hasTsconfig = fs.existsSync(path.join(appPath, "tsconfig.app.json")) || fs.existsSync(path.join(appPath, "tsconfig.json"));',
              'if (!hasTsconfig) throw new Error("No tsconfig.app.json or tsconfig.json found");',
              'console.log("Code explorer ready");',
            ].join(""),
          ],
          {
            cwd: appPath,
            stdio: "pipe",
            encoding: "utf8",
          },
        );
        lastOutput = (stdout || "").toString().trim();
        if (lastOutput.includes("Code explorer ready")) {
          return;
        }
      } catch (error: any) {
        const stdOut = error?.stdout ? error.stdout.toString() : "";
        const stdErr = error?.stderr ? error.stderr.toString() : "";
        lastOutput = [stdOut, stdErr, error?.message]
          .filter(Boolean)
          .join("\n");
      }

      const elapsed = Date.now() - startTime;
      const remaining = Math.max(0, maxDurationMs - elapsed);
      const waitMs = Math.min(retryIntervalMs, remaining);
      if (waitMs <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }

    throw new Error(
      `Code explorer was not ready in ${appPath} after 3 minutes. Last output: ${lastOutput}`,
    );
  }
}
