import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect } from "@playwright/test";
import type { PageObject } from "./helpers/page-objects";
import { Timeout, testSkipIfWindows } from "./helpers/test_helper";

/**
 * End-to-end coverage for risk-based worktree validation.
 *
 * Merging an isolated chat's work validates the combined commit in a
 * disposable checkout: a real install, a real type-check, then the app's
 * build. The build is waived only for linear TypeScript source edits under
 * `src/` on an unchanged target, once install and type-check pass and the
 * type-check's program contains every edited file. Everything else keeps the
 * build. The integration test stubs `validateWorkspace`, so only this spec
 * runs the real checks the plan selects.
 */

const TEST_TIMEOUT = 10 * 60_000;
const INTEGRATION_TIMEOUT = 5 * 60_000;
const LIGHTWEIGHT_BUILD_SKIP =
  "Only TypeScript source changed on an unchanged target, and the type-check covering it passed.";

interface Check {
  name: "install" | "type-check" | "build" | "test";
  outcome: "passed" | "failed" | "missing" | "skipped";
  summary: string;
}

interface WorkspaceStatus {
  kind: "original" | "isolated";
  targetBranch: string | null;
  writableTurnRunning: boolean;
  integration: {
    phase: string;
    validation: Check[] | null;
  } | null;
}

async function setUpIsolatedApp(po: PageObject): Promise<string> {
  await po.setUpDyadPro({ localAgent: true, autoApprove: true });
  await po.navigation.goToSettingsTab();
  const isolation = po.page.getByRole("switch", { name: "Worktree isolation" });
  await isolation.click();
  await expect(isolation).toBeChecked();
  await po.navigation.goToAppsTab();
  // This fixture has AI_RULES.md, so importing it sends no prompt of its own.
  await po.importApp("minimal-with-ai-rules");
  await po.chatActions.selectLocalAgentMode();
  const appPath = await po.appManagement.getCurrentAppPath();

  // Each preview writes Dyad's pnpm config (allowBuilds defaults,
  // minimumReleaseAge) before installing, and a worktree's preview starts as
  // soon as the worktree exists, so its first turn commits that file too. A
  // non-source file keeps full checks, so a freshly imported app's first
  // merge always runs the build. Commit the file the app's own preview wrote,
  // as any app has it once a merge has landed it, so each scenario starts
  // from that steady state.
  const pnpmConfig = path.join(appPath, "pnpm-workspace.yaml");
  await expect
    .poll(() => fs.existsSync(pnpmConfig), { timeout: Timeout.EXTRA_LONG })
    .toBe(true);
  await po.appManagement.configureGitUser();
  git(appPath, ["add", "pnpm-workspace.yaml"]);
  git(appPath, ["commit", "-m", "Commit Dyad's pnpm config"]);
  return appPath;
}

async function currentChatId(po: PageObject): Promise<number> {
  let chatId = 0;
  await expect(() => {
    chatId = Number(new URL(po.page.url()).searchParams.get("id"));
    expect(chatId).toBeGreaterThan(0);
  }).toPass({ timeout: Timeout.MEDIUM });
  return chatId;
}

function getWorkspaceStatus(
  po: PageObject,
  chatId: number,
): Promise<WorkspaceStatus> {
  return po.page.evaluate(
    (chatId) =>
      (window as any).electron.ipcRenderer.invoke("workspace:get-chat-status", {
        chatId,
      }),
    chatId,
  );
}

function git(appPath: string, args: string[]): string {
  return execFileSync("git", args, { cwd: appPath, encoding: "utf8" });
}

function readOnBranch(
  appPath: string,
  branch: string,
  file: string,
): string | null {
  try {
    return git(appPath, ["show", `${branch}:${file}`]);
  } catch {
    return null;
  }
}

/**
 * Waits until the chat's integration settles in `phase` and returns the
 * checks of the attempt that got it there. A merge also has to have put
 * `file` on the target branch with `content`, so a previous attempt's
 * "merged" is not mistaken for this one's.
 */
async function waitForIntegration(
  po: PageObject,
  {
    chatId,
    appPath,
    phase,
    file,
    content,
  }: {
    chatId: number;
    appPath: string;
    phase: "merged" | "failed";
    file?: string;
    content?: string;
  },
): Promise<Check[]> {
  let status: WorkspaceStatus | undefined;
  await expect
    .poll(
      async () => {
        status = await getWorkspaceStatus(po, chatId);
        const current = status.integration?.phase ?? "none";
        if (current !== phase || !status.integration?.validation) {
          return current;
        }
        if (
          file &&
          readOnBranch(appPath, status.targetBranch ?? "main", file) !== content
        ) {
          return `${current} (${file} not on ${status.targetBranch} yet)`;
        }
        return current;
      },
      { timeout: INTEGRATION_TIMEOUT, intervals: [1_000] },
    )
    .toBe(phase);
  expect(status?.kind).toBe("isolated");
  return status!.integration!.validation!;
}

function outcomes(checks: Check[]): Record<string, string> {
  return Object.fromEntries(checks.map((check) => [check.name, check.outcome]));
}

function buildCheck(checks: Check[]): Check | undefined {
  return checks.find((check) => check.name === "build");
}

/**
 * This launch's main-process log lines. Test builds keep the log under the
 * test's own userData, so earlier tests and retries on the runner are not in
 * it. Include the archive electron-log rotates `main.log` into, in case this
 * test's own output crossed the size limit.
 */
async function readValidationLog(po: PageObject): Promise<string[]> {
  const logsDir = await po.electronApp.evaluate(({ app }) =>
    app.getPath("logs"),
  );
  const text = ["main.old.log", "main.log"]
    .map((name) => path.join(logsDir, name))
    .filter((file) => fs.existsSync(file))
    .map((file) => fs.readFileSync(file, "utf8"))
    .join("\n");
  return text.split(/\r?\n/);
}

function validationSummaries(lines: string[]): string[] {
  return lines.filter((line) => /Workspace \d+ validation outcome=/.test(line));
}

/** Whether the attempt's phase timings include a build phase. */
function ranBuild(summary: string): boolean {
  return /; build: \d+ ms/.test(summary);
}

testSkipIfWindows(
  "worktree merge skips the build only for TypeScript source edits on an unchanged target",
  async ({ po }, testInfo) => {
    testInfo.setTimeout(TEST_TIMEOUT);
    const appPath = await setUpIsolatedApp(po);
    const chatId = await currentChatId(po);

    // 1. A TypeScript-only edit on the target the worktree started from.
    await po.sendPrompt("tc=local-agent/risk-validation-source-edit");
    const sourceChecks = await waitForIntegration(po, {
      chatId,
      appPath,
      phase: "merged",
      file: "src/greeting.ts",
      content: 'export const greeting = "hello";\n',
    });
    expect(outcomes(sourceChecks)).toEqual({
      install: "passed",
      "type-check": "passed",
      build: "skipped",
      // The fixture app has no test script.
      test: "missing",
    });
    expect(buildCheck(sourceChecks)?.summary).toBe(LIGHTWEIGHT_BUILD_SKIP);
    await expect(po.page.getByTestId("chat-workspace-indicator")).toContainText(
      "Merged into main",
    );

    // 2. A non-TypeScript file under src/ keeps the build.
    await po.sendPrompt("tc=local-agent/risk-validation-style-edit");
    const styleChecks = await waitForIntegration(po, {
      chatId,
      appPath,
      phase: "merged",
      file: "src/greeting.css",
      content: ".greeting {\n  color: teal;\n}\n",
    });
    expect(outcomes(styleChecks)).toEqual({
      install: "passed",
      "type-check": "passed",
      build: "passed",
      test: "missing",
    });
    expect(buildCheck(styleChecks)?.summary).toMatch(
      /^pnpm run build succeeded\.$/,
    );

    // 3. After the previous merge was recorded in the worktree (a merge
    // commit with the target's tree), another TypeScript-only edit is again
    // on an unchanged target.
    await po.sendPrompt("tc=local-agent/risk-validation-source-edit-again");
    const againChecks = await waitForIntegration(po, {
      chatId,
      appPath,
      phase: "merged",
      file: "src/greeting.ts",
      content: 'export const greeting = "hello again";\n',
    });
    expect(outcomes(againChecks)).toEqual({
      install: "passed",
      "type-check": "passed",
      build: "skipped",
      test: "missing",
    });
    expect(buildCheck(againChecks)?.summary).toBe(LIGHTWEIGHT_BUILD_SKIP);

    // Each attempt ran from scratch (no cached verdict), and only the
    // non-TypeScript one entered the build phase.
    const summaries = validationSummaries(await readValidationLog(po));
    expect(summaries).toHaveLength(3);
    for (const summary of summaries) {
      expect(summary).toContain("outcome=passed");
      expect(summary).toContain("cache=miss");
    }
    expect(summaries.map(ranBuild)).toEqual([false, true, false]);
  },
);

testSkipIfWindows(
  "worktree merge runs the build once another chat has advanced the target",
  async ({ po }, testInfo) => {
    testInfo.setTimeout(TEST_TIMEOUT);
    const appPath = await setUpIsolatedApp(po);

    // Chat A holds its writable turn open, so both worktrees start from the
    // same target commit.
    const chatA = await currentChatId(po);
    await po.sendPrompt("tc=local-agent/workspace-isolation-slow-feature", {
      skipWaitForCompletion: true,
    });
    await expect
      .poll(
        async () => {
          const status = await getWorkspaceStatus(po, chatA);
          return status.kind === "isolated" && status.writableTurnRunning;
        },
        { timeout: Timeout.MEDIUM },
      )
      .toBe(true);

    await po.chatActions.clickNewChat();
    await po.chatActions.selectLocalAgentMode();
    const chatB = await currentChatId(po);
    expect(chatB).not.toBe(chatA);
    await po.sendPrompt("tc=local-agent/workspace-isolation-fast-feature");

    const checksB = await waitForIntegration(po, {
      chatId: chatB,
      appPath,
      phase: "merged",
      file: "src/feature-b.ts",
      content: 'export const shared = "B";\n',
    });
    const checksA = await waitForIntegration(po, {
      chatId: chatA,
      appPath,
      phase: "merged",
      file: "src/feature-a.ts",
      content: 'export const shared = "A";\n',
    });

    // The first squash on the target landed on the commit both worktrees
    // started from; the second had to merge it first.
    const target = git(appPath, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    const landedChats = [
      ...git(appPath, ["log", "--format=%B", target]).matchAll(
        /^Dyad-Chat: (\d+)$/gm,
      ),
    ]
      .map((match) => Number(match[1]))
      .reverse();
    expect([...landedChats].sort()).toEqual([chatA, chatB].sort());
    const checksByChat = new Map([
      [chatA, checksA],
      [chatB, checksB],
    ]);
    const [first, second] = landedChats.map((id) => checksByChat.get(id)!);

    expect(outcomes(first)).toMatchObject({
      "type-check": "passed",
      build: "skipped",
    });
    expect(buildCheck(first)?.summary).toBe(LIGHTWEIGHT_BUILD_SKIP);
    expect(outcomes(second)).toMatchObject({
      "type-check": "passed",
      build: "passed",
    });
  },
);

testSkipIfWindows(
  "worktree merge still builds when the type-check's program leaves out the edited file",
  async ({ po }, testInfo) => {
    testInfo.setTimeout(TEST_TIMEOUT);
    const appPath = await setUpIsolatedApp(po);
    const chatId = await currentChatId(po);

    // A solution-style tsconfig.json (`files: []` plus `references`) with no
    // tsconfig.app.json: `tsc --project tsconfig.json` checks no files at all.
    git(appPath, ["mv", "tsconfig.app.json", "tsconfig.web.json"]);
    const tsconfigPath = path.join(appPath, "tsconfig.json");
    fs.writeFileSync(
      tsconfigPath,
      fs
        .readFileSync(tsconfigPath, "utf8")
        .replace("./tsconfig.app.json", "./tsconfig.web.json"),
    );
    git(appPath, ["commit", "-am", "Use a solution-style tsconfig"]);

    await po.sendPrompt("tc=local-agent/risk-validation-source-edit");
    const checks = await waitForIntegration(po, {
      chatId,
      appPath,
      phase: "merged",
      file: "src/greeting.ts",
      content: 'export const greeting = "hello";\n',
    });
    // The type-check passes without checking src/greeting.ts, so the plan's
    // build waiver must not apply.
    expect(outcomes(checks)).toEqual({
      install: "passed",
      "type-check": "passed",
      build: "passed",
      test: "missing",
    });
    const log = await readValidationLog(po);
    expect(
      log.some((line) =>
        line.includes(
          "The type-check left out src/greeting.ts, so the build runs",
        ),
      ),
    ).toBe(true);
    const summaries = validationSummaries(log);
    expect(summaries).toHaveLength(1);
    expect(ranBuild(summaries[0])).toBe(true);
  },
);

testSkipIfWindows(
  "worktree merge runs the build and blocks when a TypeScript edit adds a type error",
  async ({ po }, testInfo) => {
    testInfo.setTimeout(TEST_TIMEOUT);
    const appPath = await setUpIsolatedApp(po);
    const chatId = await currentChatId(po);

    await po.sendPrompt("tc=local-agent/risk-validation-type-error");
    const checks = await waitForIntegration(po, {
      chatId,
      appPath,
      phase: "failed",
    });
    // A failed type-check never waives the build, even on a TypeScript-only edit.
    expect(outcomes(checks)).toEqual({
      install: "passed",
      "type-check": "failed",
      build: "passed",
      test: "missing",
    });
    expect(checks.find((check) => check.name === "type-check")?.summary).toBe(
      "1 new TypeScript error.",
    );
    const target = git(appPath, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    expect(readOnBranch(appPath, target, "src/broken.ts")).toBeNull();

    // The chat shows why the merge was blocked and offers a retry.
    const integrationStatus = po.page.getByTestId(
      "workspace-integration-status",
    );
    await expect(integrationStatus).toContainText("Merge blocked");
    await integrationStatus.hover();
    await expect(po.page.getByRole("tooltip")).toContainText(
      "type-check: 1 new TypeScript error.",
    );
    await expect(po.page.getByTestId("workspace-retry-merge")).toBeVisible();
  },
);
