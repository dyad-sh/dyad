/**
 * Playwright test fixtures for e2e tests.
 * Provides Electron app launching and PageObject initialization.
 */

import { test as base, type Page, type TestInfo } from "@playwright/test";
import * as eph from "electron-playwright-helpers";
import { ElectronApplication, _electron as electron } from "playwright";
import os from "os";
import path from "path";
import { execSync } from "child_process";

import { showDebugLogs } from "./constants";
import { PageObject } from "./page-objects";
import { FAKE_LLM_BASE_PORT } from "./test-ports";

export interface ElectronConfig {
  preLaunchHook?: ({
    userDataDir,
    fakeLlmPort,
  }: {
    userDataDir: string;
    fakeLlmPort: number;
  }) => Promise<void>;
  postLaunchHook?: () => Promise<void>;
  showSetupScreen?: boolean;
  showPnpmMinimumReleaseAgeWarning?: boolean;
  launchArgs?: string[];
  testTimeout?: number;
}

export async function waitForDyadWindow(electronApp: ElectronApplication) {
  const page = await electronApp.firstWindow();
  // Electron can expose the initial empty window before loading the app.
  // The bridge is also available after the router replaces the entry URL.
  await page.waitForFunction(
    () =>
      location.protocol === "file:" &&
      document.readyState !== "loading" &&
      typeof (window as any).electron?.ipcRenderer?.invoke === "function",
  );
  return page;
}

export async function launchElectronApp({
  userDataDir,
  fakeLlmPort,
  parallelIndex,
  showSetupScreen = false,
  launchArgs = [],
}: {
  userDataDir: string;
  fakeLlmPort: number;
  parallelIndex: number;
  showSetupScreen?: boolean;
  launchArgs?: string[];
}): Promise<ElectronApplication> {
  const appInfo = eph.parseElectronApp(eph.findLatestBuild());
  process.env.FAKE_LLM_PORT = String(fakeLlmPort);
  process.env.DYAD_E2E_PORT_BLOCK_INDEX = String(parallelIndex);
  process.env.OLLAMA_HOST = `http://localhost:${fakeLlmPort}/ollama`;
  process.env.LM_STUDIO_BASE_URL_FOR_TESTING = `http://localhost:${fakeLlmPort}/lmstudio`;
  process.env.DYAD_ENGINE_URL = `http://localhost:${fakeLlmPort}/engine/v1`;
  process.env.DYAD_GATEWAY_URL = `http://localhost:${fakeLlmPort}/gateway/v1`;
  process.env.DYAD_DEFAULT_APPROVE_BUILDS_URL = `http://localhost:${fakeLlmPort}/api/default-approve-builds.txt`;
  process.env.DYAD_TEST_PNPM_VERSION ??= "11.1.2";
  process.env.E2E_TEST_BUILD = "true";
  if (showSetupScreen) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = "sk-test";

  // The token exists only for trusted Node-side fixture setup such as a
  // preLaunchHook. Never let Electron or generated-app child processes inherit
  // it, so scrub it for the launch and restore it afterwards.
  const sfwGitHubToken = process.env.SFW_GITHUB_TOKEN;
  delete process.env.SFW_GITHUB_TOKEN;
  try {
    const electronApp = await electron.launch({
      args: [
        appInfo.main,
        "--enable-logging",
        `--user-data-dir=${userDataDir}`,
        ...launchArgs,
      ],
      executablePath: appInfo.executable,
    });
    (electronApp as any).$dyadUserDataDir = userDataDir;
    (electronApp as any).$fakeLlmPort = fakeLlmPort;
    try {
      await waitForDyadWindow(electronApp);
    } catch (error) {
      await terminateElectronApp(electronApp);
      throw error;
    }
    return electronApp;
  } finally {
    if (sfwGitHubToken === undefined) {
      delete process.env.SFW_GITHUB_TOKEN;
    } else {
      process.env.SFW_GITHUB_TOKEN = sfwGitHubToken;
    }
  }
}

export async function launchDyadWithProfile({
  userDataDir,
  fakeLlmPort,
  testInfo,
}: {
  userDataDir: string;
  fakeLlmPort: number;
  testInfo: TestInfo;
}): Promise<{ electronApp: ElectronApplication; po: PageObject }> {
  // Each launch starts from the supported pnpm default rather than inheriting
  // a previous scenario's version. Matches the electronApp fixture's sequence.
  delete process.env.DYAD_TEST_PNPM_VERSION;
  const electronApp = await launchElectronApp({
    userDataDir,
    fakeLlmPort,
    parallelIndex: testInfo.parallelIndex,
  });
  const page = await electronApp.firstWindow();
  const po = new PageObject(electronApp, page, {
    userDataDir,
    fakeLlmPort,
    testInfo,
  });
  await page.evaluate(async () => {
    await (window as any).electron.ipcRenderer.invoke("set-user-settings", {
      enablePnpmMinimumReleaseAgeWarning: false,
      hidePnpmMinimumReleaseAgeWarning: true,
    });
  });
  return { electronApp, po };
}

// Close through Playwright first so it tears down its Electron protocol
// connections as well as the OS process. Some Electron states can still leave
// close() pending, so retain a bounded process-group kill as a fallback.
export async function terminateElectronApp(electronApp: ElectronApplication) {
  let childProcess;
  try {
    childProcess = electronApp.process();
  } catch {
    // A restart test may already have closed this Playwright channel. Teardown
    // is idempotent even after Playwright disposes its process handle.
    return;
  }
  const pid = childProcess.pid;
  console.log(
    `[cleanup:start] Terminating Electron app${pid ? ` ${pid}` : ""}`,
  );

  if (!pid || childProcess.exitCode !== null || childProcess.signalCode) {
    console.log("[cleanup:end] Electron app already exited");
    return;
  }

  let processExited = false;
  const waitForProcessExit = new Promise<void>((resolve) => {
    const done = () => {
      processExited = true;
      resolve();
    };
    childProcess.once("exit", done);
    childProcess.once("close", done);
  });

  let playwrightCloseSucceeded = false;
  const playwrightClose = electronApp
    .close()
    .then(() => {
      playwrightCloseSucceeded = true;
    })
    .catch((error) => {
      console.warn("Playwright Electron close error:", error);
    });

  await Promise.race([
    Promise.all([playwrightClose, waitForProcessExit]),
    new Promise<void>((resolve) => {
      setTimeout(resolve, 5_000);
    }),
  ]);

  if (playwrightCloseSucceeded && processExited) {
    console.log("[cleanup:end] Electron app closed through Playwright");
    return;
  }

  console.warn(
    `[cleanup:timeout] Playwright close did not finish; killing process group ${pid}`,
  );
  try {
    // Playwright launches Electron as a process-group leader and uses the same
    // negative-PID kill internally. Killing the whole group also terminates
    // preview servers that can otherwise keep the launch process alive.
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    console.warn(`Process-group kill error for Electron PID ${pid}:`, error);
    childProcess.kill("SIGKILL");
  }

  await Promise.race([
    Promise.all([playwrightClose, waitForProcessExit]),
    new Promise<void>((resolve) => {
      setTimeout(resolve, 5_000);
    }),
  ]);

  console.log("[cleanup:end] Electron app terminated");
}

// From https://github.com/microsoft/playwright/issues/8208#issuecomment-1435475930
//
// Note how we mark the fixture as { auto: true }.
// This way it is always instantiated, even if the test does not use it explicitly.
export const test = base.extend<{
  electronConfig: ElectronConfig;
  attachScreenshotsToReport: void;
  electronApp: ElectronApplication;
  po: PageObject;
}>({
  electronConfig: [
    async ({}, use) => {
      // Default configuration - tests can override this fixture
      await use({});
    },
    { auto: true },
  ],
  po: [
    async ({ electronApp, electronConfig }, use, testInfo) => {
      const page = await electronApp.firstWindow();

      const po = new PageObject(electronApp, page, {
        userDataDir: (electronApp as any).$dyadUserDataDir,
        fakeLlmPort: (electronApp as any).$fakeLlmPort,
        testInfo,
      });
      if (electronConfig.showPnpmMinimumReleaseAgeWarning) {
        await page.evaluate(async () => {
          await (window as any).electron.ipcRenderer.invoke(
            "set-user-settings",
            {
              enablePnpmMinimumReleaseAgeWarning: true,
              hidePnpmMinimumReleaseAgeWarning: false,
            },
          );
        });
      } else {
        await page.evaluate(async () => {
          await (window as any).electron.ipcRenderer.invoke(
            "set-user-settings",
            {
              enablePnpmMinimumReleaseAgeWarning: false,
              hidePnpmMinimumReleaseAgeWarning: true,
            },
          );
        });
      }
      await use(po);
    },
    { auto: true },
  ],
  attachScreenshotsToReport: [
    async ({ electronApp }, use, testInfo) => {
      await use();

      // After the test we can check whether the test passed or failed.
      if (testInfo.status !== testInfo.expectedStatus) {
        const page = electronApp.windows()[0];
        if (!page) {
          console.error("Unable to take failure screenshot: no window is open");
          return;
        }
        try {
          const screenshot = await page.screenshot({ timeout: 5_000 });
          await testInfo.attach("screenshot", {
            body: screenshot,
            contentType: "image/png",
          });
        } catch (error) {
          console.error("Error taking screenshot on failure", error);
        }
      }
    },
    { auto: true },
  ],
  electronApp: [
    async ({ electronConfig }, use, testInfo) => {
      if (electronConfig.testTimeout !== undefined) {
        testInfo.setTimeout(electronConfig.testTimeout);
      }
      // Calculate worker-specific port for fake LLM server
      // Each parallel worker gets its own server to avoid test interference
      const fakeLlmPort = FAKE_LLM_BASE_PORT + testInfo.parallelIndex;

      const baseTmpDir = os.tmpdir();
      const userDataDir = path.join(
        baseTmpDir,
        `dyad-e2e-tests-worker-${testInfo.parallelIndex}-${Date.now()}`,
      );
      // Each launch starts from the supported default unless its own hook
      // selects another version. Do not inherit a previous scenario's value.
      delete process.env.DYAD_TEST_PNPM_VERSION;
      if (electronConfig.preLaunchHook) {
        await electronConfig.preLaunchHook({ userDataDir, fakeLlmPort });
      }
      // launchElectronApp scrubs SFW_GITHUB_TOKEN for the launch and restores it
      // afterwards, so the trusted fixture setup above still sees it.
      const electronApp = await launchElectronApp({
        userDataDir,
        fakeLlmPort,
        parallelIndex: testInfo.parallelIndex,
        showSetupScreen: electronConfig.showSetupScreen,
        launchArgs: electronConfig.launchArgs,
      });

      console.log("electronApp launched!");
      if (showDebugLogs) {
        // Listen to main process output immediately
        electronApp.process().stdout?.on("data", (data) => {
          console.log(`MAIN_PROCESS_STDOUT: ${data.toString()}`);
        });
        electronApp.process().stderr?.on("data", (data) => {
          console.error(`MAIN_PROCESS_STDERR: ${data.toString()}`);
        });
      }
      electronApp.on("close", () => {
        console.log(`Electron app closed listener:`);
      });

      function logWindow(page: Page) {
        const filename = page.url()?.split("/").pop();
        console.log(`Window opened: ${filename}`);

        // capture errors
        page.on("pageerror", (error) => {
          console.error(error);
        });
        // capture console messages
        page.on("console", (msg) => {
          console.log(msg.text());
        });
      }

      // launchElectronApp already waited for the first window's preload.
      electronApp.on("window", logWindow);
      electronApp.windows().forEach(logWindow);
      await use(electronApp);
      if (electronConfig.postLaunchHook) {
        await electronConfig.postLaunchHook();
      }
      // Why are we doing a force kill on Windows?
      //
      // Otherwise, Playwright will just hang on the test cleanup
      // because the electron app does NOT ever fully quit due to
      // Windows' strict resource locking (e.g. file locking).
      if (os.platform() === "win32") {
        try {
          const appInfo = eph.parseElectronApp(eph.findLatestBuild());
          const executableName = path.basename(appInfo.executable);
          console.log(`[cleanup:start] Killing ${executableName}`);
          console.time("taskkill");
          execSync(`taskkill /f /t /im ${executableName}`);
          console.timeEnd("taskkill");
          console.log(`[cleanup:end] Killed ${executableName}`);
        } catch (error) {
          console.warn(
            "Failed to kill dyad.exe: (continuing with test cleanup)",
            error,
          );
        }
      } else {
        await terminateElectronApp(electronApp);
      }
    },
    { auto: true },
  ],
});

/**
 * Creates a test with custom Electron configuration.
 */
export function testWithConfig(config: ElectronConfig) {
  return test.extend({
    electronConfig: async ({}, use) => {
      await use(config);
    },
  });
}

/**
 * Creates a test with custom Electron configuration, but skips on Windows.
 */
export function testWithConfigSkipIfWindows(config: ElectronConfig) {
  if (os.platform() === "win32") {
    return test.skip;
  }
  return test.extend({
    electronConfig: async ({}, use) => {
      await use(config);
    },
  });
}

/**
 * Wrapper that skips tests on Windows platform.
 */
export const testSkipIfWindows = os.platform() === "win32" ? test.skip : test;
