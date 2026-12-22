// @vitest-environment node
//
// Node chat-flow integration test (plain `.test.ts` suffix because the harness
// owns its Electron mock; see rules/hybrid-testing.md).
import { handleSwitchBranch, handleDeleteBranch } from "../git_branch_handlers";
import type { IpcMainInvokeEvent } from "electron";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { once, EventEmitter } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import {
  appRuntimeService,
  executeApp,
} from "@/ipc/services/app_runtime_service";
import { probePort } from "@/ipc/utils/probe_port";
import {
  prepareReviewWorkspace,
  ReviewWorkspaceUnavailableError,
} from "@/pro/main/ipc/handlers/local_agent/subagents/subagent_manager";
import { cleanIdleWorkspaces } from "@/ipc/services/workspace_cleanup_service";
import {
  runningApps,
  recordServedUrl,
  setCurrentlySelectedAppId,
} from "@/ipc/utils/process_manager";
import { QueryClient, QueryObserver } from "@tanstack/react-query";

const h = vi.hoisted(() => {
  process.env.NODE_ENV = "development";
  return { ipcHandlers: new Map() };
});

vi.mock("electron", async () => {
  const { createElectronMock } = await import("@/testing/electron_mock");
  return createElectronMock(h);
});

// Real validation installs dependencies and runs the app's build; the
// integration flow under test only needs a deterministic verdict.
const validation = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@/ipc/services/workspace_validation", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/ipc/services/workspace_validation")
    >();
  const passed = () => ({
    passed: true,
    checks: [
      { name: "install", outcome: "passed", summary: "Installed." },
      { name: "type-check", outcome: "passed", summary: "No errors." },
      { name: "build", outcome: "passed", summary: "Built." },
      {
        name: "test",
        outcome: "missing",
        summary: 'package.json has no "test" script.',
      },
    ],
  });
  return {
    ...actual,
    validateWorkspace: vi.fn(async () => {
      validation.calls++;
      return passed();
    }),
    // Checks a version rebuilt for Restore code & fork chat.
    validateCommit: vi.fn(async () => passed()),
  };
});

import { and, asc, desc, eq } from "drizzle-orm";
import { chatStreamDefinition } from "@/chat_stream/definition";
import { planHandoffDefinition } from "@/plan_handoff/definition";
import { remoteMachineHost } from "@/ipc/services/distributed_machine_actor_host";
import {
  apps,
  chats,
  chatWorkspaces,
  messages,
  versions as versionsTable,
} from "@/db/schema";
import { undoIsolatedChatTurns } from "@/ipc/services/workspace_turn_undo";
import { chatWorkspaceRegistry } from "@/ipc/services/chat_workspace_registry";
import { appOperationCoordinator } from "@/ipc/services/app_operation_coordinator";
import {
  chatWorkspaceService,
  removeMarkerIfFolderGone,
} from "@/ipc/services/chat_workspace_service";
import {
  getWorkspaceAppPath,
  getWorkspaceForChat,
  isWorkspaceIntegrated,
  type ChatWorkspaceRow,
} from "@/ipc/services/chat_workspace_store";
import { workspaceIntegrationQueue } from "@/ipc/services/workspace_integration_queue";
import {
  commitDyadSetupWhenFree,
  readDyadSetupBaseline,
} from "@/ipc/services/app_folder_setup_commit";
import { waitForChatActorIdle } from "@/ipc/services/chat_actor_service";
import { generateImageTool } from "@/pro/main/ipc/handlers/local_agent/tools/generate_image";
import {
  validateCommit,
  validateWorkspace,
} from "@/ipc/services/workspace_validation";
import { ensureDyadGitignored } from "@/ipc/handlers/gitignoreUtils";
import { workspaceRuntimeId } from "../../../../shared/workspace_runtime_id";
import { resolvePackageManager } from "@/ipc/services/isolated_package_install";
import * as socketFirewall from "@/ipc/utils/socket_firewall";
import * as fileOperations from "@/pro/main/ipc/handlers/local_agent/processors/file_operations";
import {
  setupChatFlowHarness,
  type ChatFlowHarness,
} from "@/testing/chat_flow_harness";
import { createFakeIpcEvent } from "@/testing/electron_mock";
import {
  registerVersionHandlers,
  RESTORE_PAUSED_MERGE_REASON,
  versionPreviewHandlerService,
} from "@/ipc/handlers/version_handlers";
import { registerChatHandlers } from "@/ipc/handlers/chat_handlers";
import { registerWorkspaceHandlers } from "@/ipc/handlers/workspace_handlers";
import { registerProposalHandlers } from "@/ipc/handlers/proposal_handlers";
import * as gitWorktreeUtils from "@/ipc/utils/git_worktree_utils";
import * as gitOverlayWorkspace from "@/ipc/services/git_overlay_workspace";
import * as chatJournalCleanup from "@/ipc/services/chat_journal_cleanup";
import * as workspaceSupabaseSync from "@/ipc/services/workspace_supabase_sync";
import type {
  ChatWorkspaceStatus,
  RestoreToMessageEligibility,
  RestoreToMessageParams,
  Version,
} from "@/ipc/types";
import type { RestoreRecovery } from "@/version_preview/state";
import { WORKSPACE_REPAIR_HISTORY_REASON } from "@/shared/workspace_repair_turn";
import { listSpecFiles } from "@/ipc/handlers/tests_handlers";
import { queryKeys } from "@/lib/queryKeys";
import { queryInvalidationBus } from "@/window_infrastructure/main/query_invalidation_bus";
import { windowRegistry } from "@/window_infrastructure/main/window_registry";
import { RendererQueryInvalidationConsumer } from "@/window_infrastructure/renderer_query_invalidation";
import {
  QueryInvalidationBatchSchema,
  WindowSessionIdSchema,
} from "@/window_infrastructure/types";

describe("worktree isolation (integration)", () => {
  let harness: ChatFlowHarness;
  // The fixture repository's branch depends on the machine's git default.
  let targetBranch: string;
  // Chats isolated by the first two scenarios; later scenarios build on them.
  let featureChatId: number;
  let conflictChatId: number;
  let buildChatId: number;

  beforeAll(async () => {
    harness = await setupChatFlowHarness({
      electronMock: h,
      engine: true,
      chatMode: "local-agent",
      autoApprove: true,
      settings: {
        isTestMode: true,
        enableDyadPro: true,
        enableWorktreeIsolation: true,
        providerSettings: {
          auto: { apiKey: { value: "testdyadkey" } },
        },
      },
    });
    // Conflict resolution resumes the chat through its main-owned actor,
    // which the node harness does not register on its own.
    // Deleting a chat also settles its plan handoff actor.
    const registerOnce = (register: () => void) => {
      try {
        register();
      } catch (error) {
        if (!/is already registered/.test(String(error))) throw error;
      }
    };
    registerOnce(() => remoteMachineHost.register(chatStreamDefinition));
    registerOnce(() => remoteMachineHost.register(planHandoffDefinition));
    registerVersionHandlers();
    registerChatHandlers();
    registerWorkspaceHandlers();
    registerProposalHandlers();
    await chatWorkspaceService.recover();
    targetBranch = git(["branch", "--show-current"]);
  }, 60_000);

  afterAll(async () => {
    workspaceIntegrationQueue.stop();
    for (const id of [chatStreamDefinition.id, planHandoffDefinition.id]) {
      await remoteMachineHost.disposeMachine(id).catch(() => undefined);
    }
    await harness?.dispose();
  });

  /** The app's versions, newest first, as the version pane lists them. */
  async function listVersions(): Promise<Version[]> {
    const handler = h.ipcHandlers.get("list-versions");
    if (!handler) throw new Error("list-versions is not registered");
    // Typed handlers answer in an IPC envelope.
    const envelope = (await handler(createFakeIpcEvent([]), {
      appId: harness.appId,
    })) as { ok: boolean; value: Version[] };
    expect(envelope.ok).toBe(true);
    return envelope.value;
  }

  async function workspaceStatus(chatId: number): Promise<ChatWorkspaceStatus> {
    const handler = h.ipcHandlers.get("workspace:get-chat-status");
    const envelope = await handler(createFakeIpcEvent([]), { chatId });
    expect(envelope.ok).toBe(true);
    return envelope.value;
  }

  function git(args: string[], cwd = harness.appDir): string {
    return execFileSync("git", args, { cwd }).toString().trim();
  }

  /** Canonical paths of the worktrees `repository` has registered. */
  function listedWorktrees(repository: string): string[] {
    return git(["worktree", "list", "--porcelain"], repository)
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree "))
      .map((line) => {
        const listed = line.slice("worktree ".length);
        try {
          return fs.realpathSync.native(listed);
        } catch {
          return path.normalize(listed);
        }
      });
  }

  function isAncestor(
    ancestor: string,
    descendant: string,
    cwd = harness.appDir,
  ): boolean {
    try {
      execFileSync(
        "git",
        ["merge-base", "--is-ancestor", ancestor, descendant],
        {
          cwd,
        },
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The target's newest commit is one squash of the chat's worktree: a single
   * parent, the worktree's exact files, trailers naming the chat, worktree,
   * and turns, and recorded in the worktree's own history.
   */
  function expectSquashOf(
    chatId: number,
    { parent }: { parent?: string } = {},
  ) {
    const workspace = getWorkspaceForChat(chatId)!;
    const workspacePath = getWorkspaceAppPath(workspace);
    const squash = git(["rev-parse", targetBranch]);
    expect(git(["log", "-1", "--format=%P", squash]).split(" ")).toHaveLength(
      1,
    );
    if (parent) expect(git(["rev-parse", `${squash}^`])).toBe(parent);
    const message = git(["log", "-1", "--format=%B", squash]);
    expect(message).toContain(`Dyad-Chat: ${chatId}`);
    expect(message).toContain(`Dyad-Workspace: ${workspace.branch}`);
    expect(git(["rev-parse", `${squash}^{tree}`])).toBe(
      git(["rev-parse", "HEAD^{tree}"], workspacePath),
    );
    expect(isAncestor(squash, "HEAD", workspacePath)).toBe(true);
    // A successful fast-forward is what marks the work integrated.
    expect(workspace.lastIntegratedCommit).toBe(
      git(["rev-parse", "HEAD"], workspacePath),
    );
    return { squash, message };
  }

  /** Whether a squash on the target says it includes this turn. */
  function targetHasTurn(messageId: number): boolean {
    return git([
      "log",
      "--format=%(trailers:key=Dyad-Turn,valueonly)",
      targetBranch,
    ])
      .split("\n")
      .map((line) => line.trim())
      .includes(String(messageId));
  }

  async function createChat(): Promise<number> {
    const [chat] = await harness.db
      .insert(chats)
      .values({ appId: harness.appId, chatMode: "local-agent" })
      .returning({ id: chats.id });
    return chat.id;
  }

  async function lastAssistant(chatId: number) {
    const rows = await harness.db.query.messages.findMany({
      where: and(eq(messages.chatId, chatId), eq(messages.role, "assistant")),
      orderBy: [asc(messages.id)],
    });
    return rows.at(-1)!;
  }

  /** No writable turn running and no integration step pending. */
  async function waitForQuietApp() {
    await vi.waitFor(
      () => {
        expect(chatWorkspaceRegistry.getWritableChatIds(harness.appId)).toEqual(
          [],
        );
        expect(workspaceIntegrationQueue.isAppBusy(harness.appId)).toBe(false);
      },
      { timeout: 30_000, interval: 50 },
    );
  }

  async function startSlowWriter(fixture: string, existingChatId?: number) {
    await waitForQuietApp();
    const chatId = existingChatId ?? (await createChat());
    const turn = harness.streamChat(`tc=local-agent/${fixture}`, { chatId });
    // Wait until its writable turn is running.
    await vi.waitFor(
      () =>
        expect(
          chatWorkspaceRegistry.getWritableChatIds(harness.appId),
        ).toContain(chatId),
      { timeout: 15_000, interval: 25 },
    );
    return { chatId, turn };
  }

  /**
   * Holds a chat's checkpoint commit until released, so a scenario decides
   * which of two isolated writers lands first instead of racing them.
   */
  function holdCheckpoint(chatId: number) {
    const commitAllChanges = fileOperations.commitAllChanges;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const state = { waiting: false };
    const spy = vi
      .spyOn(fileOperations, "commitAllChanges")
      .mockImplementation(async (...args) => {
        if (args[0].chatId === chatId) {
          state.waiting = true;
          await gate;
        }
        return commitAllChanges(...args);
      });
    return {
      isWaiting: () => state.waiting,
      release: () => release(),
      restore: () => {
        release();
        spy.mockRestore();
      },
    };
  }

  async function waitForMerged(chatId: number, timeout = 30_000) {
    await vi.waitFor(
      () =>
        expect(getWorkspaceForChat(chatId)?.integrationStatus).toBe("merged"),
      { timeout, interval: 50 },
    );
  }

  /** Deletes a helper chat's worktree so later scenarios see only theirs. */
  async function discardWorkspace(chatId: number) {
    await waitForQuietApp();
    if (getWorkspaceForChat(chatId)) {
      await chatWorkspaceService.deleteChatWorkspace(chatId);
    }
  }

  /**
   * Lands a hand-made turn in the chat's worktree: the files are committed
   * there, then the turn settles as finished (optionally at its step limit).
   */
  async function landTurn(
    chatId: number,
    files: Record<string, string>,
    {
      stepLimitReached = false,
      uncommitted = {},
    }: {
      stepLimitReached?: boolean;
      /** Left uncommitted after the commit (an install rewriting a lockfile). */
      uncommitted?: Record<string, string>;
    } = {},
  ) {
    const turn = await chatWorkspaceService.prepareTurnWorkspace({
      appId: harness.appId,
      chatId,
      originalAppPath: harness.appDir,
      writable: true,
      allowIsolation: true,
      signal: new AbortController().signal,
    });
    try {
      for (const [relativePath, content] of Object.entries(files)) {
        const target = path.join(turn.appPath, relativePath);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      }
      if (Object.keys(files).length > 0) {
        git(["add", "-A"], turn.appPath);
        git(
          [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            "Hand-made turn",
          ],
          turn.appPath,
        );
      }
      for (const [relativePath, content] of Object.entries(uncommitted)) {
        fs.writeFileSync(path.join(turn.appPath, relativePath), content);
      }
      turn.outcome.completed = true;
      turn.outcome.stepLimitReached = stepLimitReached;
    } finally {
      await turn.settle();
    }
  }

  /**
   * Runs hand-made turns of a chat in its worktree under one reservation:
   * each has a prompt and a response whose checkpoint carries the turn's
   * trailers like a Local Agent turn's, so together they land as one squash.
   */
  async function landPromptedTurns(
    chatId: number,
    turns: { prompt: string; files: Record<string, string> }[],
    {
      waitMerged = true,
      unattributed,
    }: {
      waitMerged?: boolean;
      /** Committed after the turns with no trailers (a hand edit). */
      unattributed?: Record<string, string>;
    } = {},
  ) {
    const turn = await chatWorkspaceService.prepareTurnWorkspace({
      appId: harness.appId,
      chatId,
      originalAppPath: harness.appDir,
      writable: true,
      allowIsolation: true,
      signal: new AbortController().signal,
    });
    const landed: { userId: number; assistantId: number; commit: string }[] =
      [];
    try {
      const { branch } = getWorkspaceForChat(chatId)!;
      for (const { prompt, files } of turns) {
        const [user] = await harness.db
          .insert(messages)
          .values({ chatId, role: "user", content: prompt })
          .returning();
        const [assistant] = await harness.db
          .insert(messages)
          .values({
            chatId,
            role: "assistant",
            content: `Done: ${prompt}`,
            sourceCommitHash: git(["rev-parse", "HEAD"], turn.appPath),
          })
          .returning();
        for (const [relativePath, content] of Object.entries(files)) {
          const target = path.join(turn.appPath, relativePath);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, content);
        }
        git(["add", "-A"], turn.appPath);
        git(
          [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            `${prompt}\n\nDyad-Chat: ${chatId}\nDyad-Turn: ${assistant.id}\nDyad-Workspace: ${branch}`,
          ],
          turn.appPath,
        );
        const commit = git(["rev-parse", "HEAD"], turn.appPath);
        await harness.db
          .update(messages)
          .set({ commitHash: commit })
          .where(eq(messages.id, assistant.id));
        landed.push({ userId: user.id, assistantId: assistant.id, commit });
      }
      for (const [relativePath, content] of Object.entries(
        unattributed ?? {},
      )) {
        commitInWorkspace(turn.appPath, relativePath, content);
      }
      turn.outcome.completed = true;
    } finally {
      await turn.settle();
    }
    if (waitMerged) await waitForMerged(chatId);
    return landed;
  }

  async function messagesOf(chatId: number) {
    return harness.db.query.messages.findMany({
      where: eq(messages.chatId, chatId),
      orderBy: [asc(messages.id)],
    });
  }

  async function restoreEligibility(
    chatId: number,
    messageId: number,
    targetBranchName?: string,
  ): Promise<RestoreToMessageEligibility> {
    const handler = h.ipcHandlers.get(
      "version:get-restore-to-message-eligibility",
    );
    const envelope = await handler(createFakeIpcEvent([]), {
      appId: harness.appId,
      chatId,
      messageId,
      ...(targetBranchName ? { targetBranchName } : {}),
    });
    expect(envelope.ok).toBe(true);
    return envelope.value;
  }

  /** A restored fork's worktree, which is made in the background. */
  async function waitForForkWorktree(chatId: number): Promise<string> {
    await vi.waitFor(
      () => {
        expect(getWorkspaceForChat(chatId)?.status).toBe("active");
        expect(
          chatWorkspaceRegistry.getWritableChatIds(harness.appId),
        ).not.toContain(chatId);
      },
      { timeout: 30_000, interval: 25 },
    );
    return getWorkspaceAppPath(getWorkspaceForChat(chatId)!);
  }

  /** Confirms the impact the dialog would show, then restores the code. */
  async function restoreCode(
    chatId: number,
    messageId: number,
    overrides: Partial<RestoreToMessageParams> = {},
  ) {
    const target = await restoreEligibility(
      chatId,
      messageId,
      overrides.targetBranchName,
    );
    if (target.kind !== "isolated") {
      throw new Error(
        `Expected an isolated restore: ${JSON.stringify(target)}`,
      );
    }
    const operationId = `restore-${chatId}-${messageId}-${Math.random()}`;
    const progress: RestoreRecovery[] = [];
    const result = await versionPreviewHandlerService.restoreToMessage(
      {
        appId: harness.appId,
        chatId,
        messageId,
        restoreCodebase: true,
        expectedIsolatedTarget: target.key,
        operationId,
        ...overrides,
      },
      undefined,
      (checkpoint) => progress.push(checkpoint),
    );
    return { target, result, operationId, progress };
  }

  function commitInApp(files: Record<string, string>, message: string) {
    for (const [relativePath, content] of Object.entries(files)) {
      const target = path.join(harness.appDir, relativePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    git(["add", "-A"]);
    git([
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      message,
    ]);
  }

  it("isolates an app's first chat even when no other chat is writing", async () => {
    // The harness app has only its initial commit, like a newly created app,
    // and its first chat is the one created with it.
    const chatId = harness.chatId;
    const initialCommit = git(["rev-parse", targetBranch]);
    const turn = await harness.streamChat("tc=local-agent/write-index", {
      chatId,
    });
    expect(turn.event("chat:response:error")).toBeUndefined();

    const workspace = getWorkspaceForChat(chatId)!;
    expect(workspace).toMatchObject({
      branch: `dyad/chat-${chatId}`,
      targetBranch,
      status: "active",
    });
    // The status warning uses the same current choice as installs.
    expect((await workspaceStatus(chatId)).packageManager).toBe(
      (
        await resolvePackageManager(
          getWorkspaceAppPath(workspace),
          workspace.path,
        )
      ).packageManager,
    );
    const reply = await lastAssistant(chatId);
    expect(reply.sourceCommitHash).toBe(initialCommit);
    expect(
      git(
        ["log", "-1", "--format=%B", reply.commitHash!],
        getWorkspaceAppPath(workspace),
      ),
    ).toContain(`Dyad-Chat: ${chatId}`);

    // Its work reaches the app's branch as one squash on the initial commit;
    // the turn's own checkpoint stays on the worktree branch.
    await waitForMerged(chatId);
    const { squash, message } = expectSquashOf(chatId, {
      parent: initialCommit,
    });
    expect(message).toContain(`Dyad-Turn: ${reply.id}`);
    expect(git(["log", "-1", "--format=%s", squash])).toBe(
      git(
        ["log", "-1", "--format=%s", reply.commitHash!],
        getWorkspaceAppPath(workspace),
      ),
    );
    expect(isAncestor(reply.commitHash!, targetBranch)).toBe(false);
    expect(isAncestor(reply.commitHash!, workspace.branch)).toBe(true);
    expect(git(["status", "--porcelain"])).toBe("");
  }, 60_000);

  it("brings an idle workspace onto a template applied to the app's folder", async () => {
    await waitForQuietApp();
    const chatId = harness.chatId;
    const workspace = getWorkspaceForChat(chatId)!;
    const workspacePath = getWorkspaceAppPath(workspace);
    // Approving a blueprint applies its template in the app's folder.
    commitInApp(
      { "src/template-marker.ts": "export const template = true;\n" },
      "Apply portal-mini-store template",
    );
    const main = git(["rev-parse", targetBranch]);

    // Uncommitted work in the workspace is never overwritten.
    fs.writeFileSync(path.join(workspacePath, "notes.txt"), "keep me");
    expect(await chatWorkspaceService.synchronizeIdleWorkspace(chatId)).toBe(
      null,
    );
    expect(
      fs.existsSync(path.join(workspacePath, "src/template-marker.ts")),
    ).toBe(false);
    fs.rmSync(path.join(workspacePath, "notes.txt"));

    // The sync runs after the template's app claims are released, so it is
    // admitted on the app itself: a deletion in progress refuses it before
    // it touches the worktree.
    const deletion = appOperationCoordinator.beginAppDeletion(harness.appId);
    try {
      expect(await chatWorkspaceService.synchronizeIdleWorkspace(chatId)).toBe(
        null,
      );
    } finally {
      deletion.release();
    }
    expect(
      fs.existsSync(path.join(workspacePath, "src/template-marker.ts")),
    ).toBe(false);

    // The returned runtime is what the blueprint card restarts.
    expect(await chatWorkspaceService.synchronizeIdleWorkspace(chatId)).toBe(
      workspaceRuntimeId(workspace.id),
    );
    expect(isAncestor(main, "HEAD", workspacePath)).toBe(true);
    expect(git(["rev-parse", "HEAD^{tree}"], workspacePath)).toBe(
      git(["rev-parse", `${main}^{tree}`]),
    );
    expect(
      fs.existsSync(path.join(workspacePath, "src/template-marker.ts")),
    ).toBe(true);
    // Nothing more to bring in.
    expect(await chatWorkspaceService.synchronizeIdleWorkspace(chatId)).toBe(
      null,
    );

    // Deleting a merged worktree removes its folder and merged branch; the
    // chat and its history stay.
    await chatWorkspaceService.deleteChatWorkspace(chatId);
    expect(getWorkspaceForChat(chatId)).toBeUndefined();
    expect(fs.existsSync(workspace.path)).toBe(false);
    expect(git(["branch", "--list", workspace.branch])).toBe("");
    expect(
      (await harness.db.query.chats.findFirst({ where: eq(chats.id, chatId) }))
        ?.id,
    ).toBe(chatId);
  }, 60_000);

  it("initializes the integration checkpoint before the first turn commits", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const initialCommit = git(["rev-parse", targetBranch]);
    const turn = await chatWorkspaceService.prepareTurnWorkspace({
      appId: harness.appId,
      chatId,
      originalAppPath: harness.appDir,
      writable: true,
      allowIsolation: true,
      signal: new AbortController().signal,
    });
    try {
      const workspace = getWorkspaceForChat(chatId)!;
      expect(workspace.lastIntegratedCommit).toBe(initialCommit);
      expect(await isWorkspaceIntegrated(workspace)).toBe(true);

      fs.writeFileSync(path.join(turn.appPath, "checkpoint.txt"), "New work\n");
      git(["add", "checkpoint.txt"], turn.appPath);
      git(
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-m",
          "First workspace change",
        ],
        turn.appPath,
      );
      expect(await isWorkspaceIntegrated(getWorkspaceForChat(chatId)!)).toBe(
        false,
      );
      turn.outcome.completed = true;
    } finally {
      await turn.settle();
    }
    await waitForMerged(chatId);
    expect(await isWorkspaceIntegrated(getWorkspaceForChat(chatId)!)).toBe(
      true,
    );
    expect(harness.readAppFile("checkpoint.txt")).toBe("New work\n");
    await discardWorkspace(chatId);
  }, 60_000);

  it("isolates every writer and merges each one's work after validation", async () => {
    validation.calls = 0;
    const slowChatId = await createChat();
    const slowCheckpoint = holdCheckpoint(slowChatId);
    try {
      const slow = await startSlowWriter(
        "workspace-isolation-slow-feature",
        slowChatId,
      );
      const isolatedChatId = await createChat();
      featureChatId = isolatedChatId;
      const initialCommit = git(["rev-parse", targetBranch]);

      const prompt = "tc=local-agent/workspace-isolation-fast-feature";
      const isolatedTurn = await harness.streamChat(prompt, {
        chatId: isolatedChatId,
      });
      expect(isolatedTurn.event("chat:response:error")).toBeUndefined();

      // Each writer got its own branch and folder from committed state.
      const workspace = getWorkspaceForChat(isolatedChatId);
      expect(workspace).toMatchObject({
        branch: `dyad/chat-${isolatedChatId}`,
        targetBranch,
        status: "active",
      });
      expect(getWorkspaceForChat(slow.chatId)).toMatchObject({
        branch: `dyad/chat-${slow.chatId}`,
        targetBranch,
        status: "active",
      });
      const workspacePath = getWorkspaceAppPath(workspace!);
      expect(fs.existsSync(path.join(workspacePath, "src/feature-b.ts"))).toBe(
        true,
      );

      // The turn's checkpoint is on the workspace branch and durably linked.
      const isolatedReply = await lastAssistant(isolatedChatId);
      expect(isolatedReply.commitHash).toBeTruthy();
      expect(isolatedReply.sourceCommitHash).toBe(initialCommit);
      const commitMessage = git(
        ["log", "-1", "--format=%B", isolatedReply.commitHash!],
        workspacePath,
      );
      expect(commitMessage).toContain(`Dyad-Chat: ${isolatedChatId}`);
      expect(commitMessage).toContain(`Dyad-Turn: ${isolatedReply.id}`);
      expect(commitMessage).not.toContain(prompt);

      // No turn holds the app's folder, so this chat's work lands while the
      // other agent is still running.
      await waitForMerged(isolatedChatId);
      expect(chatWorkspaceRegistry.getWritableChatIds(harness.appId)).toContain(
        slow.chatId,
      );
      expect(harness.appFileExists("src/feature-b.ts")).toBe(true);
      expect(harness.appFileExists("src/feature-a.ts")).toBe(false);
      // One squash of this chat's work, and the checks that ran on it.
      const { squash: isolatedSquash } = expectSquashOf(isolatedChatId);
      const merged = getWorkspaceForChat(isolatedChatId)!;
      expect(merged.validationJson).toContainEqual(
        expect.objectContaining({ name: "test", outcome: "missing" }),
      );

      slowCheckpoint.release();
      expect((await slow.turn).event("chat:response:error")).toBeUndefined();
      await waitForMerged(slow.chatId);
      expect(harness.appFileExists("src/feature-a.ts")).toBe(true);
      expect(harness.appFileExists("src/feature-b.ts")).toBe(true);
      expect(git(["status", "--porcelain"])).toBe("");

      // Each chat's work is one squash on main, in the order it landed; the
      // chats' own checkpoints stay on their worktree branches.
      expectSquashOf(slow.chatId, { parent: isolatedSquash });
      const slowReply = await lastAssistant(slow.chatId);
      expect(targetHasTurn(slowReply.id)).toBe(true);
      expect(targetHasTurn(isolatedReply.id)).toBe(true);
      expect(isAncestor(slowReply.commitHash!, targetBranch)).toBe(false);
      expect(
        isAncestor(
          isolatedReply.commitHash!,
          getWorkspaceForChat(isolatedChatId)!.branch,
        ),
      ).toBe(true);

      // The app's versions are main's commits, newest first, each naming the
      // worktree (and chat) that added it and the turns it holds.
      const versions = await listVersions();
      expect(versions[0]).toMatchObject({
        workspace: {
          branch: getWorkspaceForChat(slow.chatId)!.branch,
          chatId: slow.chatId,
        },
      });
      expect(versions[0].turnMessageIds).toContain(slowReply.id);
      expect(versions[1]).toMatchObject({
        oid: isolatedSquash,
        workspace: {
          branch: getWorkspaceForChat(isolatedChatId)!.branch,
          chatId: isolatedChatId,
        },
      });
      expect(versions[1].turnMessageIds).toContain(isolatedReply.id);
      // The app's initial commit was not made in a worktree.
      expect(versions.at(-1)!.workspace).toBeNull();
      // One validation per attempt; waiting must not re-run an attempt.
      expect(validation.calls).toBeGreaterThanOrEqual(2);
      expect(validation.calls).toBeLessThanOrEqual(3);
      // The workspace is retained for the chat's next turn.
      expect(fs.existsSync(workspacePath)).toBe(true);
    } finally {
      slowCheckpoint.restore();
    }
    await discardWorkspace(slowChatId);
  }, 90_000);

  it("resumes the originating chat to resolve conflicts before merging", async () => {
    const isolatedChatId = await createChat();
    conflictChatId = isolatedChatId;
    // This chat's work lands after the other chat's change to the same lines.
    const checkpoint = holdCheckpoint(isolatedChatId);
    let slowChatId: number | undefined;
    try {
      const slow = await startSlowWriter("workspace-isolation-slow-shared");
      slowChatId = slow.chatId;
      const isolatedTurn = harness.streamChat(
        "tc=local-agent/workspace-isolation-fast-shared",
        { chatId: isolatedChatId },
      );
      await vi.waitFor(() => expect(checkpoint.isWaiting()).toBe(true), {
        timeout: 20_000,
      });
      expect(getWorkspaceForChat(isolatedChatId)?.status).toBe("active");
      expect((await slow.turn).event("chat:response:error")).toBeUndefined();
      await waitForMerged(slow.chatId);
      expect(harness.readAppFile("src/shared.ts")).toBe(
        'export const shared = "A";\n',
      );

      checkpoint.release();
      expect((await isolatedTurn).event("chat:response:error")).toBeUndefined();
      await waitForMerged(isolatedChatId, 60_000);
    } finally {
      checkpoint.restore();
    }
    // The resolution from the resumed chat landed, keeping both intents.
    expect(validateWorkspace).toHaveBeenLastCalledWith(
      expect.objectContaining({
        appPath: getWorkspaceAppPath(getWorkspaceForChat(isolatedChatId)!),
        plan: { mode: "full" },
      }),
    );
    expect(harness.readAppFile("src/shared.ts")).toBe(
      'export const shared = "A and B";\n',
    );

    // Dyad resumed the originating chat with context from both tasks.
    const userPrompts = await harness.db.query.messages.findMany({
      where: and(
        eq(messages.chatId, isolatedChatId),
        eq(messages.role, "user"),
      ),
      orderBy: [asc(messages.id)],
    });
    const repairMessage = userPrompts.at(-1)!;
    const repairPrompt = repairMessage.content;
    expect(repairPrompt).toMatch(/^\[Dyad\] Combine this chat's work/);
    expect(repairPrompt).toContain("- src/shared.ts");
    expect(repairPrompt).toContain(
      "tc=local-agent/workspace-isolation-fast-shared",
    );
    // The other chat's request, found through its durable commit link.
    expect(repairPrompt).toContain("workspace-isolation-slow-shared");
    const target = {
      appId: harness.appId,
      chatId: isolatedChatId,
      messageId: repairMessage.id,
    };
    const workspacePath = getWorkspaceAppPath(
      getWorkspaceForChat(isolatedChatId)!,
    );
    const repairHead = git(["rev-parse", "HEAD"], workspacePath);
    const reply = await lastAssistant(isolatedChatId);
    await expect(
      undoIsolatedChatTurns({
        chatId: isolatedChatId,
        fromUserMessageId: repairMessage.id,
      }),
    ).rejects.toThrow(/no separate version/);
    await expect(
      versionPreviewHandlerService.restoreToMessage(target),
    ).rejects.toThrow(/no separate version/);
    expect(await restoreEligibility(isolatedChatId, repairMessage.id)).toEqual({
      kind: "unavailable",
      reason: WORKSPACE_REPAIR_HISTORY_REASON,
    });
    const fork = await versionPreviewHandlerService.restoreToMessage({
      ...target,
      restoreCodebase: false,
    });
    expect(fork.createdChatId).toEqual(expect.any(Number));
    expect((await lastAssistant(isolatedChatId)).id).toBe(reply.id);
    expect(git(["rev-parse", "HEAD"], workspacePath)).toBe(repairHead);

    // The resolution was completed as a merge in the worktree; main gets the
    // combined result as one squash on top of the other chat's work.
    expectSquashOf(isolatedChatId);
    expect(
      git(
        ["log", "--merges", "--format=%s", "HEAD"],
        getWorkspaceAppPath(getWorkspaceForChat(isolatedChatId)!),
      ),
    ).toContain(`Combine ${targetBranch} into`);
    await discardWorkspace(slowChatId!);
  }, 120_000);

  it("synchronizes a fully merged workspace before the chat's next turn", async () => {
    await waitForQuietApp();
    const workspace = getWorkspaceForChat(featureChatId)!;
    const workspacePath = getWorkspaceAppPath(workspace);
    const main = git(["rev-parse", targetBranch]);
    // Other chats' work landed on the target since this workspace merged.
    expect(isAncestor(main, "HEAD", workspacePath)).toBe(false);

    await harness.streamChat("tc=local-agent/basic-response", {
      chatId: featureChatId,
    });
    // Merged in before the turn started (no rebase), so the turn's checkpoint
    // baseline already includes the other work.
    const head = git(["rev-parse", "HEAD"], workspacePath);
    expect(isAncestor(main, head, workspacePath)).toBe(true);
    expect(git(["rev-parse", "HEAD^{tree}"], workspacePath)).toBe(
      git(["rev-parse", `${main}^{tree}`]),
    );
    expect((await lastAssistant(featureChatId)).sourceCommitHash).toBe(head);
    // Bringing in other work is not this chat's work: nothing to merge.
    expect(getWorkspaceForChat(featureChatId)?.lastIntegratedCommit).toBe(head);
    expect(fs.existsSync(path.join(workspacePath, "src/shared.ts"))).toBe(true);
  }, 60_000);

  it("refuses an undo that would discard other chats' merged work", async () => {
    await waitForQuietApp();
    const workspacePath = getWorkspaceAppPath(
      getWorkspaceForChat(conflictChatId)!,
    );
    const head = git(["rev-parse", "HEAD"], workspacePath);
    const [firstUserMessage] = await harness.db.query.messages.findMany({
      where: and(
        eq(messages.chatId, conflictChatId),
        eq(messages.role, "user"),
      ),
      orderBy: [asc(messages.id)],
    });
    // The chat's own change was combined with chat A's on the same lines.
    await expect(
      undoIsolatedChatTurns({
        chatId: conflictChatId,
        fromUserMessageId: firstUserMessage.id,
      }),
    ).rejects.toThrow(/can't be undone automatically/);
    expect(git(["rev-parse", "HEAD"], workspacePath)).toBe(head);
    expect(git(["status", "--porcelain"], workspacePath)).toBe("");
    expect(
      await harness.db.query.messages.findFirst({
        where: eq(messages.id, firstUserMessage.id),
      }),
    ).toBeTruthy();
  }, 60_000);

  it("refuses an undo while the worktree has edits no interrupted turn made", async () => {
    await waitForQuietApp();
    const workspacePath = getWorkspaceAppPath(
      getWorkspaceForChat(featureChatId)!,
    );
    const head = git(["rev-parse", "HEAD"], workspacePath);
    const lastPrompt = await harness.db.query.messages.findFirst({
      where: and(eq(messages.chatId, featureChatId), eq(messages.role, "user")),
      orderBy: desc(messages.id),
    });
    // Made in the worktree outside Dyad, after the chat's last turn finished.
    const notes = path.join(workspacePath, "notes.txt");
    fs.writeFileSync(notes, "my own notes\n");
    try {
      await expect(
        undoIsolatedChatTurns({
          chatId: featureChatId,
          fromUserMessageId: lastPrompt!.id,
        }),
      ).rejects.toThrow(/uncommitted changes/);
      expect(fs.readFileSync(notes, "utf8")).toBe("my own notes\n");
      expect(git(["rev-parse", "HEAD"], workspacePath)).toBe(head);
      expect(
        await harness.db.query.messages.findFirst({
          where: eq(messages.id, lastPrompt!.id),
        }),
      ).toBeTruthy();
    } finally {
      fs.rmSync(notes, { force: true });
    }
  }, 60_000);

  it("undoes only the chat's own commits and merges the undo", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await harness.streamChat("tc=local-agent/dyad-write-angle", { chatId });
    await waitForMerged(chatId);
    const workspacePath = getWorkspaceAppPath(getWorkspaceForChat(chatId)!);
    const [firstUserMessage] = await harness.db.query.messages.findMany({
      where: and(eq(messages.chatId, chatId), eq(messages.role, "user")),
      orderBy: [asc(messages.id)],
    });
    // The worktree preview's install rewrote a lockfile: not the chat's
    // work, so the undo keeps it instead of refusing or reverting it.
    fs.writeFileSync(
      path.join(workspacePath, "package-lock.json"),
      '{"lockfileVersion":3}\n',
    );
    const { undoCommit } = await undoIsolatedChatTurns({
      chatId,
      fromUserMessageId: firstUserMessage.id,
    });
    expect(undoCommit).toBeTruthy();
    expect(fs.existsSync(path.join(workspacePath, "src/foo/bar.tsx"))).toBe(
      false,
    );
    expect(
      fs.readFileSync(path.join(workspacePath, "package-lock.json"), "utf8"),
    ).toBe('{"lockfileVersion":3}\n');
    expect(git(["status", "--porcelain"], workspacePath)).toBe("");
    // The undone turns' messages are gone; other chats are untouched.
    expect(
      await harness.db.query.messages.findMany({
        where: eq(messages.chatId, chatId),
      }),
    ).toEqual([]);

    await vi.waitFor(
      () => {
        expect(getWorkspaceForChat(chatId)?.integrationStatus).toBe("merged");
        expect(harness.appFileExists("src/foo/bar.tsx")).toBe(false);
      },
      { timeout: 30_000, interval: 50 },
    );
    // Work merged from other chats survives the undo.
    expect(harness.appFileExists("src/feature-a.ts")).toBe(true);
    expect(harness.readAppFile("src/shared.ts")).toBe(
      'export const shared = "A and B";\n',
    );
    await discardWorkspace(chatId);
  }, 60_000);

  it("blocks undo and retry after the target advances past the turn's squash, even after sync", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const turn = await chatWorkspaceService.prepareTurnWorkspace({
      appId: harness.appId,
      chatId,
      originalAppPath: harness.appDir,
      writable: true,
      allowIsolation: true,
      signal: new AbortController().signal,
    });
    const [prompt] = await harness.db
      .insert(messages)
      .values({
        chatId,
        role: "user",
        content: "Add A",
      })
      .returning();
    const input = { chatId, fromUserMessageId: prompt.id };
    const reason = async () => {
      const handler = h.ipcHandlers.get("workspace:get-undo-block-reason");
      const reply = await handler(createFakeIpcEvent([]), input);
      expect(reply.ok).toBe(true);
      return reply.value;
    };
    try {
      const sourceCommitHash = git(["rev-parse", "HEAD"], turn.appPath);
      commitInWorkspace(turn.appPath, "undo-a.ts", "export const a = 1;\n");
      await harness.db.insert(messages).values({
        chatId,
        role: "assistant",
        content: "Added A",
        sourceCommitHash,
        commitHash: git(["rev-parse", "HEAD"], turn.appPath),
      });
      commitInApp(
        { "unrelated-to-a.txt": "new" },
        "Another commit before A lands",
      );
      expect(await reason()).toBeNull();
      turn.outcome.completed = true;
    } finally {
      await turn.settle();
    }
    await waitForMerged(chatId);
    expect(await reason()).toBeNull();

    const { squash } = expectSquashOf(chatId);
    commitInApp(
      { "uses-a.ts": 'import { a } from "./undo-a";\n' },
      "Depend on A",
    );
    const targetTip = git(["rev-parse", targetBranch]);
    const blocked = `Newer changes have landed on ${targetBranch} since this response was merged, and Undo only reverts the latest change there. To roll this response back anyway, use "Restore to this point" on its prompt.`;
    expect(await reason()).toBe(blocked);
    await expect(undoIsolatedChatTurns(input)).rejects.toThrow(blocked);

    await chatWorkspaceService.synchronizeIdleWorkspace(chatId);
    expect(isAncestor(targetTip, "HEAD", turn.appPath)).toBe(true);
    // The target still contains A's squash, even while Version History shows A.
    git(["checkout", "--detach", squash]);
    try {
      expect(await reason()).toBe(blocked);
      await expect(
        undoIsolatedChatTurns({ ...input, requestIntegration: false }),
      ).rejects.toThrow(blocked);
    } finally {
      git(["checkout", targetBranch]);
    }
    expect(git(["rev-parse", targetBranch])).toBe(targetTip);
    expect(fs.existsSync(path.join(turn.appPath, "undo-a.ts"))).toBe(true);
    expect((await lastAssistant(chatId)).content).toBe("Added A");
    await discardWorkspace(chatId);
  }, 60_000);

  it("blocks undo of a forked response once newer changes land after its original squash", async () => {
    await waitForQuietApp();
    const sourceChatId = await createChat();
    const [landed] = await landPromptedTurns(sourceChatId, [
      {
        prompt: "Add F",
        files: { "src/forked-f.ts": "export const f = 1;\n" },
      },
    ]);
    const original = (await messagesOf(sourceChatId)).find(
      (message) => message.id === landed.assistantId,
    )!;
    // A fork copies the messages with new ids and keeps their checkpoints.
    const forkId = await createChat();
    const [forkPrompt] = await harness.db
      .insert(messages)
      .values({ chatId: forkId, role: "user", content: "Add F" })
      .returning();
    await harness.db.insert(messages).values({
      chatId: forkId,
      role: "assistant",
      content: original.content,
      sourceCommitHash: original.sourceCommitHash,
      commitHash: original.commitHash,
    });
    await landTurn(forkId, {});
    await waitForQuietApp();
    const input = { chatId: forkId, fromUserMessageId: forkPrompt.id };
    const reason = async () => {
      const handler = h.ipcHandlers.get("workspace:get-undo-block-reason");
      const reply = await handler(createFakeIpcEvent([]), input);
      expect(reply.ok).toBe(true);
      return reply.value;
    };
    // The source chat's squash of that turn is still the target's tip.
    expect(await reason()).toBeNull();

    commitInApp(
      { "uses-f.ts": 'import { f } from "./src/forked-f";\n' },
      "Depend on F",
    );
    const targetTip = git(["rev-parse", targetBranch]);
    const blocked = `Newer changes have landed on ${targetBranch} since this response was merged, and Undo only reverts the latest change there. To roll this response back anyway, use "Restore to this point" on its prompt.`;
    expect(await reason()).toBe(blocked);
    await expect(undoIsolatedChatTurns(input)).rejects.toThrow(blocked);
    expect(git(["rev-parse", targetBranch])).toBe(targetTip);
    expect((await lastAssistant(forkId)).content).toBe(original.content);
    await discardWorkspace(forkId);
    await discardWorkspace(sourceChatId);
  }, 60_000);

  it("says the chat's own merged Undo is what blocks undoing the response before it", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const [first] = await landPromptedTurns(chatId, [
      { prompt: "Add one", files: { "undo-again-one.txt": "1\n" } },
    ]);
    const [second] = await landPromptedTurns(chatId, [
      { prompt: "Add two", files: { "undo-again-two.txt": "2\n" } },
    ]);
    const beforeUndo = git(["rev-parse", targetBranch]);
    await undoIsolatedChatTurns({ chatId, fromUserMessageId: second.userId });
    await vi.waitFor(
      () => {
        expect(git(["rev-parse", targetBranch])).not.toBe(beforeUndo);
        expect(getWorkspaceForChat(chatId)?.integrationStatus).toBe("merged");
      },
      { timeout: 30_000, interval: 50 },
    );
    expect(harness.appFileExists("undo-again-two.txt")).toBe(false);

    const handler = h.ipcHandlers.get("workspace:get-undo-block-reason");
    const reply = await handler(createFakeIpcEvent([]), {
      chatId,
      fromUserMessageId: first.userId,
    });
    expect(reply.ok).toBe(true);
    expect(reply.value).toBe(
      `A newer change from this chat (such as its last Undo) has landed on ${targetBranch} since this response was merged, and Undo only reverts the latest change there. To roll this response back anyway, use "Restore to this point" on its prompt.`,
    );
    await discardWorkspace(chatId);
  }, 60_000);

  it("keeps recently used worktrees regardless of the maintenance timestamp", async () => {
    await waitForQuietApp();
    const featureWorkspace = getWorkspaceForChat(featureChatId)!;
    const conflictWorkspace = getWorkspaceForChat(conflictChatId)!;
    const conflictPath = getWorkspaceAppPath(conflictWorkspace);
    // Only lastActiveAt determines the inactivity deadline.
    harness.db
      .update(chatWorkspaces)
      .set({ updatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) })
      .run();
    await chatWorkspaceService.recover();
    await cleanIdleWorkspaces();
    expect(getWorkspaceForChat(featureChatId)?.status).toBe("active");
    expect(getWorkspaceForChat(conflictChatId)?.status).toBe("active");
    expect(fs.existsSync(getWorkspaceAppPath(featureWorkspace))).toBe(true);

    // Never under a running turn.
    const turn = await chatWorkspaceService.prepareTurnWorkspace({
      appId: harness.appId,
      chatId: featureChatId,
      originalAppPath: harness.appDir,
      writable: true,
      allowIsolation: true,
      signal: new AbortController().signal,
    });
    try {
      await expect(
        chatWorkspaceService.deleteChatWorkspace(featureChatId),
      ).rejects.toThrow(/in use/);
      expect(getWorkspaceForChat(featureChatId)?.status).toBe("active");
    } finally {
      await turn.settle();
    }

    // Unmerged work can be deleted too: its commits stay on the branch and
    // uncommitted changes go with the folder.
    fs.writeFileSync(path.join(conflictPath, "unmerged.txt"), "kept on branch");
    git(["add", "unmerged.txt"], conflictPath);
    git(
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "Unmerged work",
      ],
      conflictPath,
    );
    const unmergedCommit = git(["rev-parse", "HEAD"], conflictPath);
    fs.writeFileSync(path.join(conflictPath, "notes.txt"), "uncommitted");
    await chatWorkspaceService.deleteChatWorkspace(conflictChatId);
    expect(getWorkspaceForChat(conflictChatId)).toBeUndefined();
    expect(fs.existsSync(conflictWorkspace.path)).toBe(false);
    expect(git(["rev-parse", conflictWorkspace.branch])).toBe(unmergedCommit);
    expect(isAncestor(unmergedCommit, targetBranch)).toBe(false);
    await expect(
      chatWorkspaceService.deleteChatWorkspace(conflictChatId),
    ).rejects.toThrow(/no worktree/);

    // Removing the workspace doesn't turn its repair into a restorable version.
    const main = git(["rev-parse", targetBranch]);
    const conflictPrompts = await harness.db.query.messages.findMany({
      where: and(
        eq(messages.chatId, conflictChatId),
        eq(messages.role, "user"),
      ),
      orderBy: [asc(messages.id)],
    });
    const repairMessageId = conflictPrompts.at(-1)!.id;
    await expect(
      versionPreviewHandlerService.restoreToMessage({
        appId: harness.appId,
        chatId: conflictChatId,
        messageId: repairMessageId,
        restoreCodebase: true,
      }),
    ).rejects.toThrow(/no separate version/);
    await expect(
      versionPreviewHandlerService.revertVersion({
        appId: harness.appId,
        previousVersionId: main,
        currentChatMessageId: {
          chatId: conflictChatId,
          messageId: repairMessageId,
        },
      }),
    ).rejects.toThrow(/no separate version/);
    expect(git(["rev-parse", targetBranch])).toBe(main);

    // A deletion that fails part way keeps the worktree usable, with the
    // files it already deleted back in place.
    const featureAppPath = getWorkspaceAppPath(featureWorkspace);
    const removeSpy = vi
      .spyOn(gitWorktreeUtils, "removeLinkedWorktree")
      .mockImplementationOnce(async () => {
        fs.rmSync(path.join(featureAppPath, "package.json"));
        throw new Error("EBUSY: resource busy or locked");
      });
    try {
      await expect(
        chatWorkspaceService.deleteChatWorkspace(featureChatId),
      ).rejects.toThrow(/EBUSY/);
    } finally {
      removeSpy.mockRestore();
    }
    expect(getWorkspaceForChat(featureChatId)?.status).toBe("active");
    expect(fs.existsSync(featureAppPath)).toBe(true);
    expect(fs.existsSync(path.join(featureAppPath, "package.json"))).toBe(true);
    expect(git(["status", "--porcelain"], featureAppPath)).toBe("");
  }, 60_000);

  it("recovers integration state from Git after a restart", async () => {
    await waitForQuietApp();
    const chatId = [featureChatId, conflictChatId].find(
      (id) => getWorkspaceForChat(id) !== undefined,
    )!;
    const workspace = getWorkspaceForChat(chatId)!;
    // The fast-forward landed but the process died before saving "merged".
    harness.db
      .update(chatWorkspaces)
      .set({ integrationStatus: "integrating", integrationDetail: null })
      .where(eq(chatWorkspaces.id, workspace.id))
      .run();
    await chatWorkspaceService.recover();
    expect(getWorkspaceForChat(chatId)?.integrationStatus).toBe("merged");

    // A repair turn cannot survive a restart: ask the user to continue.
    harness.db
      .update(chatWorkspaces)
      .set({ integrationStatus: "resolving-conflicts" })
      .where(eq(chatWorkspaces.id, workspace.id))
      .run();
    await chatWorkspaceService.recover();
    expect(getWorkspaceForChat(chatId)).toMatchObject({
      integrationStatus: "paused",
    });
    expect(getWorkspaceForChat(chatId)?.integrationDetail).toMatch(/restarted/);
  }, 60_000);
  it("commits Dyad's own setup in the app's folder, and only it, then brings idle worktrees onto it", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const setupFile = path.join(harness.appDir, "dyad-setup.config.ts");
    const userEdit = path.join(harness.appDir, "user-notes.txt");
    // Found by message: another chat's merge may land meanwhile.
    const setupCommits = () =>
      git([
        "rev-list",
        "--fixed-strings",
        "--grep=Set up something",
        targetBranch,
      ])
        .split("\n")
        .filter(Boolean);
    try {
      await landPromptedTurns(chatId, [
        {
          prompt: "Add a page",
          files: { "src/setup-page.ts": "export {};\n" },
        },
      ]);
      const workspacePath = getWorkspaceAppPath(getWorkspaceForChat(chatId)!);
      // A provider setup wrote its files in the app's folder (as Neon's Nitro
      // setup does), next to an edit of the user's own.
      const paths = ["dyad-setup.config.ts", "not-written.ts"];
      const baseline = await readDyadSetupBaseline({
        appId: harness.appId,
        appPath: harness.appDir,
        paths,
      });
      fs.writeFileSync(setupFile, "export default {};\n");
      fs.writeFileSync(userEdit, "mine\n");
      const before = git(["rev-parse", targetBranch]);
      await commitDyadSetupWhenFree({
        appId: harness.appId,
        paths,
        message: "Set up something",
        baseline,
      });
      const [setupCommit, ...older] = setupCommits();
      expect(older).toEqual([]);
      expect(isAncestor(before, setupCommit)).toBe(true);
      const committed = git(["show", "--name-only", "--format=", setupCommit]);
      expect(committed).toContain("dyad-setup.config.ts");
      expect(committed).not.toContain("user-notes.txt");
      expect(git(["status", "--porcelain"])).toContain("user-notes.txt");
      // The chat's idle, merged worktree has the setup now.
      expect(
        fs.existsSync(path.join(workspacePath, "dyad-setup.config.ts")),
      ).toBe(true);
      expect(getWorkspaceForChat(chatId)?.integrationStatus).toBe("merged");

      // Nothing new to commit: no empty commit.
      await commitDyadSetupWhenFree({
        appId: harness.appId,
        paths: ["dyad-setup.config.ts"],
        message: "Set up something",
        baseline: await readDyadSetupBaseline({
          appId: harness.appId,
          appPath: harness.appDir,
          paths: ["dyad-setup.config.ts"],
        }),
      });
      expect(setupCommits()).toEqual([setupCommit]);
    } finally {
      fs.rmSync(userEdit, { force: true });
      // Left uncommitted only when the test failed before the commit.
      if (!git(["ls-files", "dyad-setup.config.ts"])) {
        fs.rmSync(setupFile, { force: true });
      }
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("keeps a merged chat merged across a restart when only a preview install rewrote its lockfile", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    // Every file this test writes is in the worktree, which goes with it.
    try {
      await landPromptedTurns(chatId, [
        { prompt: "Add dayjs", files: { "dayjs-note.txt": "dayjs\n" } },
      ]);
      const workspacePath = getWorkspaceAppPath(getWorkspaceForChat(chatId)!);
      // The worktree preview's install rewrote the lockfile after the merge.
      fs.writeFileSync(
        path.join(workspacePath, "package-lock.json"),
        '{"lockfileVersion":3,"packages":{"node_modules/dayjs":{}}}\n',
      );
      await chatWorkspaceService.recover();
      expect(getWorkspaceForChat(chatId)).toMatchObject({
        integrationStatus: "merged",
      });

      // Any other uncommitted edit is still work to review.
      fs.writeFileSync(path.join(workspacePath, "hand-edit.txt"), "mine\n");
      await chatWorkspaceService.recover();
      expect(getWorkspaceForChat(chatId)).toMatchObject({
        integrationStatus: "paused",
        integrationDetail:
          "This workspace has uncommitted changes. Review them in this chat before merging.",
      });
    } finally {
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("recovers a squash that landed on the target before a restart", async () => {
    await waitForQuietApp();
    const workspace = getWorkspaceForChat(featureChatId)!;
    const workspacePath = getWorkspaceAppPath(workspace);
    const before = git(["rev-parse", targetBranch]);
    const author = [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
    ];
    // Validated work was squashed onto the target and fast-forwarded, then
    // Dyad stopped before recording it in the worktree or saving "merged".
    fs.writeFileSync(
      path.join(workspacePath, "src/recovered.ts"),
      "export const recovered = true;\n",
    );
    git(["add", "-A"], workspacePath);
    git([...author, "commit", "-m", "Recovered work"], workspacePath);
    const head = git(["rev-parse", "HEAD"], workspacePath);
    const squash = git([
      ...author,
      "commit-tree",
      `${head}^{tree}`,
      "-p",
      before,
      "-m",
      "Squashed work",
    ]);
    git(["merge", "--ff-only", squash]);
    harness.db
      .update(chatWorkspaces)
      .set({
        integrationStatus: "integrating",
        integrationTargetCommit: before,
      })
      .where(eq(chatWorkspaces.id, workspace.id))
      .run();

    await chatWorkspaceService.recover();
    const recovered = getWorkspaceForChat(featureChatId)!;
    expect(recovered.integrationStatus).toBe("merged");
    // The landed squash is now in the worktree history, and that head is the
    // integrated one, so nothing is merged twice.
    expect(isAncestor(squash, "HEAD", workspacePath)).toBe(true);
    expect(recovered.lastIntegratedCommit).toBe(
      git(["rev-parse", "HEAD"], workspacePath),
    );
    expect(git(["rev-parse", targetBranch])).toBe(squash);
  }, 60_000);

  it("reconnects a workspace after the app folder moves and follows a renamed target", async () => {
    await waitForQuietApp();
    const chatId = [featureChatId, conflictChatId].find(
      (id) => getWorkspaceForChat(id) !== undefined,
    )!;
    const workspace = getWorkspaceForChat(chatId)!;
    const workspacePath = getWorkspaceAppPath(workspace);
    const originalDir = harness.appDir;
    const movedDir = `${originalDir}-moved`;
    const renamedBranch = `${targetBranch}-renamed`;
    const setAppPath = (appPath: string) =>
      harness.db
        .update(apps)
        .set({ path: appPath })
        .where(eq(apps.id, harness.appId))
        .run();
    // Renaming or relocating an app copies its folder and deletes the old one.
    fs.cpSync(originalDir, movedDir, { recursive: true });
    fs.rmSync(originalDir, { recursive: true, force: true });
    setAppPath(movedDir);
    try {
      expect(() => git(["status"], workspacePath)).toThrow();
      // Nothing reconnected the workspace, so the chat's next turn does.
      const turn = await harness.streamChat("tc=local-agent/basic-response", {
        chatId,
      });
      expect(turn.event("chat:response:error")).toBeUndefined();
      expect(git(["status", "--porcelain"], workspacePath)).toBe("");
      // Git for Windows prints canonical long, forward-slash paths, so
      // compare the folders they name, not the strings.
      expect(listedWorktrees(movedDir)).toContain(
        fs.realpathSync.native(workspace.path),
      );

      // Renaming the target is not switching away from it.
      git(["branch", "-m", targetBranch, renamedBranch], movedDir);
      chatWorkspaceService.onBranchRenamed({
        appId: harness.appId,
        oldBranch: targetBranch,
        newBranch: renamedBranch,
      });
      expect(getWorkspaceForChat(chatId)?.targetBranch).toBe(renamedBranch);
    } finally {
      await waitForQuietApp();
      if (git(["branch", "--list", renamedBranch], movedDir)) {
        git(["branch", "-m", renamedBranch, targetBranch], movedDir);
        chatWorkspaceService.onBranchRenamed({
          appId: harness.appId,
          oldBranch: renamedBranch,
          newBranch: targetBranch,
        });
      }
      fs.cpSync(movedDir, originalDir, { recursive: true });
      fs.rmSync(movedDir, { recursive: true, force: true });
      setAppPath(originalDir);
      await chatWorkspaceService.reconnectAfterAppMove(harness.appId);
    }
    expect(git(["status", "--porcelain"], workspacePath)).toBe("");
  }, 60_000);

  it("refuses an approval at once while the app shows an earlier version", async () => {
    await waitForQuietApp();
    const [chat] = await harness.db
      .insert(chats)
      .values({ appId: harness.appId, chatMode: "build" })
      .returning({ id: chats.id });
    const [proposal] = await harness.db
      .insert(messages)
      .values({
        chatId: chat.id,
        role: "assistant",
        content:
          '<dyad-write path="src/approved.txt" description="Add a file">approved</dyad-write>',
      })
      .returning({ id: messages.id });
    // A new worktree needs a branch to start from; only the user can
    // return the app to one.
    git(["checkout", "-q", "--detach"]);
    try {
      const reply = await h.ipcHandlers.get("approve-proposal")(
        createFakeIpcEvent([]),
        { chatId: chat.id, messageId: proposal.id },
      );
      expect(reply.ok).toBe(false);
      expect(reply.error.message).toContain("Return to a branch");
      expect(getWorkspaceForChat(chat.id)).toBeUndefined();
      expect(harness.appFileExists("src/approved.txt")).toBe(false);
    } finally {
      git(["checkout", "-q", targetBranch]);
    }
  }, 30_000);

  it("applies a Build-mode response in the chat's own workspace", async () => {
    await waitForQuietApp();
    const [buildChat] = await harness.db
      .insert(chats)
      .values({ appId: harness.appId, chatMode: "build" })
      .returning({ id: chats.id });
    buildChatId = buildChat.id;
    const initialCommit = git(["rev-parse", targetBranch]);

    const turn = await harness.streamChat("tc=write-index-2", {
      chatId: buildChat.id,
    });
    expect(turn.event("chat:response:error")).toBeUndefined();
    const workspace = getWorkspaceForChat(buildChat.id)!;
    expect(workspace.status).toBe("active");
    const workspacePath = getWorkspaceAppPath(workspace);
    // Written where the response was generated: the chat's workspace.
    expect(
      fs.readFileSync(path.join(workspacePath, "src/pages/Index.tsx"), "utf8"),
    ).toContain("Testing:write-index(2)!");
    const reply = await lastAssistant(buildChat.id);
    expect(reply.sourceCommitHash).toBe(initialCommit);
    expect(
      git(["log", "-1", "--format=%B", reply.commitHash!], workspacePath),
    ).toContain(`Dyad-Chat: ${buildChat.id}`);

    await waitForMerged(buildChat.id);
    expect(harness.readAppFile("src/pages/Index.tsx")).toContain(
      "Testing:write-index(2)!",
    );

    // Changing the same lines again merges cleanly: the worktree records its
    // squash, so the next merge with main starts from it rather than from the
    // commit both changes were made against.
    const second = await harness.streamChat("tc=write-index", {
      chatId: buildChat.id,
    });
    expect(second.event("chat:response:error")).toBeUndefined();
    await waitForMerged(buildChat.id);
    expect(getWorkspaceForChat(buildChat.id)?.repairAttempts).toBe(0);
    expect(harness.readAppFile("src/pages/Index.tsx")).toContain(
      "Testing:write-index!",
    );
    expectSquashOf(buildChat.id);

    // And back again: every later round starts from the latest squash.
    const third = await harness.streamChat("tc=write-index-2", {
      chatId: buildChat.id,
    });
    expect(third.event("chat:response:error")).toBeUndefined();
    await waitForMerged(buildChat.id);
    expect(getWorkspaceForChat(buildChat.id)?.repairAttempts).toBe(0);
    expect(harness.readAppFile("src/pages/Index.tsx")).toContain(
      "Testing:write-index(2)!",
    );
    expectSquashOf(buildChat.id);
  }, 90_000);
  it("applies an approved proposal to the code it was written against", async () => {
    await waitForQuietApp();
    const workspacePath = getWorkspaceAppPath(
      getWorkspaceForChat(buildChatId)!,
    );
    const head = git(["rev-parse", "HEAD"], workspacePath);
    // Another chat's work lands after this chat's proposal was written.
    fs.writeFileSync(
      path.join(harness.appDir, "src/landed.ts"),
      "export const landed = true;\n",
    );
    git(["add", "-A"]);
    git([
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Land other work",
    ]);
    const prepare = (synchronize?: boolean) =>
      chatWorkspaceService.prepareTurnWorkspace({
        appId: harness.appId,
        chatId: buildChatId,
        originalAppPath: harness.appDir,
        writable: true,
        allowIsolation: true,
        synchronize,
        signal: new AbortController().signal,
      });

    // Merging first would let the proposal's full-file writes overwrite the
    // landed work; integration merges it afterwards instead.
    const approval = await prepare(false);
    try {
      expect(approval.kind).toBe("isolated");
      expect(git(["rev-parse", "HEAD"], workspacePath)).toBe(head);
    } finally {
      await approval.settle();
    }
    // A new turn starts from the latest target.
    const turn = await prepare();
    try {
      expect(fs.existsSync(path.join(workspacePath, "src/landed.ts"))).toBe(
        true,
      );
    } finally {
      await turn.settle();
    }
  }, 60_000);
  it("leaves the merge state alone when an approval fails", async () => {
    await waitForQuietApp();
    const workspace = getWorkspaceForChat(buildChatId)!;
    const workspacePath = getWorkspaceAppPath(workspace);
    const head = git(["rev-parse", "HEAD"], workspacePath);
    const phase = workspace.integrationStatus;
    // Settles a writable reservation that left an unmerged commit behind
    // without completing, then puts the worktree back.
    const settleIncomplete = async (failedApproval: boolean) => {
      const handle = await chatWorkspaceService.prepareTurnWorkspace({
        appId: harness.appId,
        chatId: buildChatId,
        originalAppPath: harness.appDir,
        writable: true,
        allowIsolation: true,
        synchronize: false,
        signal: new AbortController().signal,
      });
      try {
        if (failedApproval) handle.outcome.leaveIntegrationOnFailure = true;
        fs.writeFileSync(path.join(workspacePath, "src/partial.ts"), "x\n");
        git(["add", "-A"], workspacePath);
        git(
          [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            "Partial",
          ],
          workspacePath,
        );
      } finally {
        await handle.settle();
      }
      const settled = getWorkspaceForChat(buildChatId)!;
      git(["reset", "-q", "--hard", head], workspacePath);
      return settled;
    };
    try {
      expect(await settleIncomplete(true)).toMatchObject({
        integrationStatus: phase,
      });
      // The same leftovers from an interrupted turn wait for the next one.
      expect(await settleIncomplete(false)).toMatchObject({
        integrationStatus: "paused",
        integrationDetail: expect.stringContaining("interrupted"),
      });
    } finally {
      harness.db
        .update(chatWorkspaces)
        .set({ integrationStatus: phase, integrationDetail: null })
        .where(eq(chatWorkspaces.id, workspace.id))
        .run();
    }
  }, 60_000);
  it("refuses to approve into a merge that started while approval waited", async () => {
    await waitForQuietApp();
    const workspacePath = getWorkspaceAppPath(
      getWorkspaceForChat(buildChatId)!,
    );
    const author = [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
    ];
    const base = git(["rev-parse", "HEAD"], workspacePath);
    git(["branch", "conflicting-target", base], workspacePath);
    fs.writeFileSync(path.join(workspacePath, "src/race.ts"), "ours\n");
    git(["add", "-A"], workspacePath);
    git([...author, "commit", "-m", "Ours"], workspacePath);
    git(["checkout", "-q", "conflicting-target"], workspacePath);
    fs.writeFileSync(path.join(workspacePath, "src/race.ts"), "theirs\n");
    git(["add", "-A"], workspacePath);
    git([...author, "commit", "-m", "Theirs"], workspacePath);
    git(["checkout", "-q", "-"], workspacePath);
    expect(() =>
      git([...author, "merge", "conflicting-target"], workspacePath),
    ).toThrow();
    try {
      await expect(
        chatWorkspaceService.prepareTurnWorkspace({
          appId: harness.appId,
          chatId: buildChatId,
          originalAppPath: harness.appDir,
          writable: true,
          allowIsolation: true,
          synchronize: false,
          refuseWhileMerging:
            "This chat's code is in the middle of combining its work.",
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(/middle of combining/);
      // The refusal released the workspace.
      expect(chatWorkspaceRegistry.getWritableChatIds(harness.appId)).toEqual(
        [],
      );
    } finally {
      git(["merge", "--abort"], workspacePath);
      git(["reset", "-q", "--hard", base], workspacePath);
      git(["branch", "-D", "conflicting-target"], workspacePath);
    }
  }, 60_000);

  it("carries a turn's database restore point to its squash", async () => {
    await waitForQuietApp();
    const workspace = getWorkspaceForChat(buildChatId)!;
    const workspacePath = getWorkspaceAppPath(workspace);
    const author = [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
    ];
    const turn = await chatWorkspaceService.prepareTurnWorkspace({
      appId: harness.appId,
      chatId: buildChatId,
      originalAppPath: harness.appDir,
      writable: true,
      allowIsolation: true,
      signal: new AbortController().signal,
    });
    try {
      fs.writeFileSync(
        path.join(workspacePath, "src/stamped.ts"),
        "export const stamped = true;\n",
      );
      git(["add", "-A"], workspacePath);
      git([...author, "commit", "-m", "Stamped work"], workspacePath);
      // A Neon app records the database time on the turn's own commit.
      harness.db
        .insert(versionsTable)
        .values({
          appId: harness.appId,
          commitHash: git(["rev-parse", "HEAD"], workspacePath),
          neonDbTimestamp: "2026-11-08T12:00:00Z",
        })
        .run();
      turn.outcome.completed = true;
    } finally {
      await turn.settle();
    }
    await waitForMerged(buildChatId);
    const squash = git(["rev-parse", targetBranch]);
    expect(
      harness.db
        .select()
        .from(versionsTable)
        .where(
          and(
            eq(versionsTable.appId, harness.appId),
            eq(versionsTable.commitHash, squash),
          ),
        )
        .get()?.neonDbTimestamp,
    ).toBe("2026-11-08T12:00:00Z");
  }, 60_000);

  it("keeps a chat's working plan in the app folder across isolated turns", async () => {
    await waitForQuietApp();
    const workspacePath = getWorkspaceAppPath(
      getWorkspaceForChat(buildChatId)!,
    );
    const planFile = `chat-${buildChatId}-plan.md`;
    const originalPlan = path.join(harness.appDir, ".dyad", "plans", planFile);
    const workspacePlan = path.join(workspacePath, ".dyad", "plans", planFile);
    fs.mkdirSync(path.dirname(originalPlan), { recursive: true });
    fs.writeFileSync(originalPlan, "- [ ] step one\n");
    const prepare = () =>
      chatWorkspaceService.prepareTurnWorkspace({
        appId: harness.appId,
        chatId: buildChatId,
        originalAppPath: harness.appDir,
        writable: true,
        allowIsolation: true,
        signal: new AbortController().signal,
      });

    // /implement-plan has the agent mark progress with ordinary file tools,
    // which resolve paths inside the workspace.
    let turn = await prepare();
    try {
      expect(fs.readFileSync(workspacePlan, "utf8")).toBe("- [ ] step one\n");
      fs.writeFileSync(workspacePlan, "- [x] step one\n");
      // Mirrored metadata is never uncommitted work.
      expect(git(["status", "--porcelain"], workspacePath)).toBe("");
    } finally {
      await turn.settle();
    }
    expect(fs.readFileSync(originalPlan, "utf8")).toBe("- [x] step one\n");

    // A turn that leaves the plan alone never overwrites a newer edit.
    turn = await prepare();
    try {
      fs.writeFileSync(originalPlan, "- [x] step one\n- [ ] step two\n");
    } finally {
      await turn.settle();
    }
    expect(fs.readFileSync(originalPlan, "utf8")).toBe(
      "- [x] step one\n- [ ] step two\n",
    );

    // Nor does a turn that changed its copy after the app's copy changed
    // too (`write_plan` writes the app's copy during the turn).
    turn = await prepare();
    try {
      fs.writeFileSync(workspacePlan, "- [x] step one\n- [x] step two\n");
      fs.writeFileSync(originalPlan, "# Rewritten plan\n");
    } finally {
      await turn.settle();
    }
    expect(fs.readFileSync(originalPlan, "utf8")).toBe("# Rewritten plan\n");
  }, 60_000);

  it("creates and integrates a held workspace checkpoint after another writer lands", async () => {
    const isolatedChatId = await createChat();
    const checkpoint = holdCheckpoint(isolatedChatId);
    let otherChatId: number | undefined;
    try {
      const other = await startSlowWriter("workspace-isolation-slow-shared");
      otherChatId = other.chatId;
      const isolatedTurn = harness.streamChat("tc=local-agent/write-index", {
        chatId: isolatedChatId,
      });
      await vi.waitFor(() => expect(checkpoint.isWaiting()).toBe(true), {
        timeout: 20_000,
      });
      const workspace = getWorkspaceForChat(isolatedChatId)!;
      expect(workspace.status).toBe("active");
      expect((await other.turn).event("chat:response:error")).toBeUndefined();
      const otherReply = await lastAssistant(other.chatId);
      expect(otherReply.commitHash).toBeTruthy();
      await waitForMerged(other.chatId);
      expect((await lastAssistant(isolatedChatId)).commitHash).toBeNull();

      checkpoint.release();
      expect((await isolatedTurn).event("chat:response:error")).toBeUndefined();
      const isolatedReply = await lastAssistant(isolatedChatId);
      expect(isolatedReply.commitHash).toBeTruthy();
      await waitForMerged(isolatedChatId);
      expect(targetHasTurn(otherReply.id)).toBe(true);
      expect(targetHasTurn(isolatedReply.id)).toBe(true);
      expectSquashOf(isolatedChatId);
      expect(
        git(["status", "--porcelain"], getWorkspaceAppPath(workspace)),
      ).toBe("");
      expect(git(["status", "--porcelain"])).toBe("");
    } finally {
      checkpoint.restore();
    }
    await discardWorkspace(otherChatId!);
  }, 90_000);

  it("waits for a chat working in the app's folder before fast-forwarding", async () => {
    await waitForQuietApp();
    // A turn admitted in the app's folder before isolation was enabled
    // keeps writing there, so the final fast-forward waits for it.
    const sharedChatId = await createChat();
    const shared = await chatWorkspaceService.prepareTurnWorkspace({
      appId: harness.appId,
      chatId: sharedChatId,
      originalAppPath: harness.appDir,
      writable: true,
      allowIsolation: false,
      signal: new AbortController().signal,
    });
    const isolatedChatId = await createChat();
    const validationsBefore = validation.calls;
    try {
      expect(shared.kind).toBe("original");
      const turn = await harness.streamChat("tc=local-agent/dyad-write-angle", {
        chatId: isolatedChatId,
      });
      expect(turn.event("chat:response:error")).toBeUndefined();
      await vi.waitFor(
        () =>
          expect(
            getWorkspaceForChat(isolatedChatId)?.integrationDetail,
          ).toMatch(/main folder to finish/),
        { timeout: 30_000, interval: 50 },
      );
      const reply = await lastAssistant(isolatedChatId);
      expect(targetHasTurn(reply.id)).toBe(false);
    } finally {
      await shared.settle();
    }
    await waitForMerged(isolatedChatId);
    expect(targetHasTurn((await lastAssistant(isolatedChatId)).id)).toBe(true);
    expectSquashOf(isolatedChatId);
    // Waiting restarted the attempt, but the validated files had not changed.
    expect(validation.calls - validationsBefore).toBe(1);
    await discardWorkspace(isolatedChatId);
  }, 60_000);

  it("derives the package-manager warning from the current workspace configuration", async () => {
    await waitForQuietApp();
    const originalManifest = harness.readAppFile("package.json");
    const manifest = JSON.parse(originalManifest);
    commitInApp(
      {
        "package.json": `${JSON.stringify({ ...manifest, packageManager: "npm@10.9.0" }, null, 2)}\n`,
      },
      "Use npm",
    );
    try {
      const chatId = await createChat();
      const turn = await harness.streamChat("tc=local-agent/basic-response", {
        chatId,
      });
      expect(turn.event("chat:response:error")).toBeUndefined();
      // Each npm worktree gets a full node_modules; the chat warns about it.
      expect((await workspaceStatus(chatId)).packageManager).toBe("npm");

      const workspace = getWorkspaceForChat(chatId)!;
      const packageJsonPath = path.join(
        getWorkspaceAppPath(workspace),
        "package.json",
      );
      const pnpmSupport = vi
        .spyOn(socketFirewall, "getPnpmMinimumReleaseAgeSupport")
        .mockResolvedValue({
          available: true,
          minimumReleaseAgeSupported: true,
        });
      try {
        fs.writeFileSync(
          packageJsonPath,
          JSON.stringify({ ...manifest, packageManager: "pnpm@10.9.0" }),
        );
        expect((await workspaceStatus(chatId)).packageManager).toBe("pnpm");

        // The warning follows the workspace, even though the app still uses npm.
        expect(
          JSON.parse(harness.readAppFile("package.json")).packageManager,
        ).toBe("npm@10.9.0");
        pnpmSupport.mockResolvedValue({
          available: false,
          minimumReleaseAgeSupported: false,
        });
        expect((await workspaceStatus(chatId)).packageManager).toBe("npm");
      } finally {
        pnpmSupport.mockRestore();
        await discardWorkspace(chatId);
      }
    } finally {
      // Later scenarios (pnpm lockfiles, pnpm-workspace.yaml) need the
      // fixture's own package manager back.
      await waitForQuietApp();
      commitInApp(
        { "package.json": originalManifest },
        "Restore the fixture's package manager",
      );
    }
  }, 60_000);

  it("refuses restoring a merged chat's checkpoint after its worktree is deleted", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, { "src/restored.ts": "export const r = 1;\n" });
    await waitForMerged(chatId);
    // This turn starts from a worktree commit that is on no app branch.
    const turn = await harness.streamChat("tc=local-agent/basic-response", {
      chatId,
    });
    expect(turn.event("chat:response:error")).toBeUndefined();
    await waitForMerged(chatId);
    await waitForQuietApp();
    const branch = getWorkspaceForChat(chatId)!.branch;
    const worktreeTip = git(["rev-parse", branch]);
    await chatWorkspaceService.deleteChatWorkspace(chatId);
    // Its work is merged, so the branch went with the worktree.
    expect(git(["branch", "--list", branch])).toBe("");

    const prompts = await harness.db.query.messages.findMany({
      where: and(eq(messages.chatId, chatId), eq(messages.role, "user")),
      orderBy: [asc(messages.id)],
    });
    const main = git(["rev-parse", targetBranch]);
    const restoreLastPrompt = () =>
      versionPreviewHandlerService.restoreToMessage({
        appId: harness.appId,
        chatId,
        messageId: prompts.at(-1)!.id,
        restoreCodebase: true,
      });
    const restore = await restoreLastPrompt();
    expect(restore.repositoryOutcome).toBe("unchanged");
    expect(restore.notification?.message).toMatch(
      /only exists in a chat's worktree/,
    );
    expect(git(["rev-parse", targetBranch])).toBe(main);

    // An ordinary branch that also reaches the checkpoint (one a user cut
    // from the worktree) does not put it in the app branch's history.
    git(["branch", "kept-from-worktree", worktreeTip]);
    try {
      const restoreWithSideBranch = await restoreLastPrompt();
      expect(restoreWithSideBranch.repositoryOutcome).toBe("unchanged");
      expect(restoreWithSideBranch.notification?.message).toMatch(
        /only exists in a chat's worktree/,
      );
      expect(git(["rev-parse", targetBranch])).toBe(main);
    } finally {
      git(["branch", "-D", "kept-from-worktree"]);
    }
  }, 60_000);

  it("removes a chat's worktree when the chat is deleted", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const turn = await harness.streamChat("tc=local-agent/basic-response", {
      chatId,
    });
    expect(turn.event("chat:response:error")).toBeUndefined();
    const workspace = getWorkspaceForChat(chatId)!;
    expect(fs.existsSync(workspace.path)).toBe(true);

    const deleteChat = h.ipcHandlers.get("delete-chat")!;
    // A delete that fails leaves the chat with its worktree, uncommitted
    // edits included.
    fs.writeFileSync(path.join(workspace.path, "draft.txt"), "keep me\n");
    const deleteSpy = vi
      .spyOn(chatJournalCleanup, "deleteChatJournals")
      .mockRejectedValueOnce(new Error("EBUSY: resource busy or locked"));
    try {
      const failed = (await deleteChat(createFakeIpcEvent([]), chatId)) as {
        ok: boolean;
      };
      expect(failed.ok).toBe(false);
    } finally {
      deleteSpy.mockRestore();
    }
    expect(getWorkspaceForChat(chatId)?.status).toBe("active");
    expect(
      fs.readFileSync(path.join(workspace.path, "draft.txt"), "utf8"),
    ).toBe("keep me\n");
    fs.rmSync(path.join(workspace.path, "draft.txt"));

    const result = (await deleteChat(createFakeIpcEvent([]), chatId)) as {
      ok: boolean;
    };
    expect(result.ok).toBe(true);
    // The worktree is removed in the background, after the delete returns.
    // Its row cascades with the chat's and its folder goes before its branch,
    // so wait for the branch too: on Windows each Git call is slow enough
    // to observe the folder gone and the branch not yet deleted.
    await vi.waitFor(
      () => {
        expect(getWorkspaceForChat(chatId)).toBeUndefined();
        expect(fs.existsSync(workspace.path)).toBe(false);
        // Nothing of its own was unmerged, so its branch goes too.
        expect(git(["branch", "--list", workspace.branch])).toBe("");
      },
      { timeout: 30_000, interval: 50 },
    );
  }, 60_000);

  it("merges a turn that stopped at its step limit", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(
      chatId,
      { "src/step-limit.ts": "export const partial = true;\n" },
      { stepLimitReached: true },
    );
    await waitForMerged(chatId);
    expect(harness.appFileExists("src/step-limit.ts")).toBe(true);
    await discardWorkspace(chatId);
  }, 60_000);

  it("merges past unrelated uncommitted changes in the app's folder, not over them", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const targetCommit = git(["rev-parse", "HEAD"]);
    // Dyad itself leaves changes like this in the app's folder.
    fs.appendFileSync(
      path.join(harness.appDir, "index.html"),
      "<!-- local -->\n",
    );
    try {
      await landTurn(chatId, { "src/unrelated.ts": "chat\n" });
      await waitForMerged(chatId);
      expect(validateWorkspace).toHaveBeenCalledWith(
        expect.objectContaining({
          appPath: getWorkspaceAppPath(getWorkspaceForChat(chatId)!),
          baselineCommit: targetCommit,
        }),
      );
      expect(harness.readAppFile("src/unrelated.ts")).toBe("chat\n");
      expect(harness.readAppFile("index.html")).toContain("<!-- local -->");
    } finally {
      git(["checkout", "--", "index.html"]);
    }

    // A local change to a file the chat also changed is never overwritten.
    fs.writeFileSync(path.join(harness.appDir, "src/unrelated.ts"), "local\n");
    await landTurn(chatId, { "src/unrelated.ts": "chat again\n" });
    await vi.waitFor(
      () =>
        expect(getWorkspaceForChat(chatId)?.integrationDetail).toMatch(
          /files this chat also changed/,
        ),
      { timeout: 30_000, interval: 50 },
    );
    expect(harness.readAppFile("src/unrelated.ts")).toBe("local\n");
    git(["checkout", "--", "src/unrelated.ts"]);
    const callsBeforeResume = vi.mocked(validateWorkspace).mock.calls.length;
    workspaceIntegrationQueue.resumePending();
    await waitForMerged(chatId);
    expect(harness.readAppFile("src/unrelated.ts")).toBe("chat again\n");
    // The waiting attempt was queued again, but the same files had passed:
    // they are not checked again, and the checks that passed stay shown.
    expect(vi.mocked(validateWorkspace).mock.calls.length).toBe(
      callsBeforeResume,
    );
    expect(getWorkspaceForChat(chatId)?.validationJson).toContainEqual(
      expect.objectContaining({ name: "test", outcome: "missing" }),
    );
    await discardWorkspace(chatId);
  }, 60_000);

  it("rechecks the same combined files when the target commit changes", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const firstTarget = git(["rev-parse", "HEAD"]);
    const sharedChange = {
      "src/shared-change.ts": "export const shared = 1;\n",
    };
    let nextTarget = "";
    const validate = vi.mocked(validateWorkspace);
    validate.mockImplementationOnce(async () => {
      commitInApp(sharedChange, "Apply the shared change to the target");
      nextTarget = git(["rev-parse", "HEAD"]);
      return { passed: true, checks: [] };
    });
    const previousCalls = validate.mock.calls.length;
    await landTurn(chatId, {
      ...sharedChange,
      "src/chat-only.ts": "export {};\n",
    });
    await waitForMerged(chatId);

    expect(
      validate.mock.calls
        .slice(previousCalls)
        .map(([input]) => [input.baselineCommit, input.plan?.mode]),
    ).toEqual([
      [firstTarget, "type-check"],
      [nextTarget, "full"],
    ]);
    await discardWorkspace(chatId);
  }, 60_000);

  it("requires full checks if a merge replaces a lightweight pass with the same files", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const validate = vi.mocked(validateWorkspace);
    const previousCalls = validate.mock.calls.length;
    validate.mockImplementationOnce(async ({ appPath }) => {
      // Simulate a merge completing between validation and publication. The
      // files and target didn't change, but the pending history now has a merge.
      const merged = git(
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit-tree",
          "HEAD^{tree}",
          "-p",
          "HEAD",
          "-p",
          "HEAD^",
          "-m",
          "Merged",
        ],
        appPath,
      );
      git(["update-ref", "HEAD", merged], appPath);
      return { passed: true, checks: [] };
    });
    await landTurn(chatId, { "src/same-tree.ts": "export {};\n" });
    await waitForMerged(chatId);
    expect(
      validate.mock.calls
        .slice(previousCalls)
        .map(([input]) => input.plan?.mode),
    ).toEqual(["type-check", "full"]);
    await discardWorkspace(chatId);
  }, 60_000);

  it("does not rerun checks that failed on the same files until Retry", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const validate = vi.mocked(validateWorkspace);
    validate.mockResolvedValueOnce({
      passed: false,
      checks: [
        { name: "install", outcome: "passed", summary: "Installed." },
        {
          name: "type-check",
          outcome: "failed",
          summary: "1 type error.",
        },
      ],
    });
    await landTurn(chatId, { "src/broken.ts": "export const broken = 1;\n" });
    await vi.waitFor(
      () =>
        expect(getWorkspaceForChat(chatId)?.integrationStatus).toBe("failed"),
      { timeout: 30_000, interval: 50 },
    );
    const callsAfterFailure = validate.mock.calls.length;

    // A later turn that changes nothing asks again; the same files fail the
    // same way without installing and building again.
    const workspace = getWorkspaceForChat(chatId)!;
    harness.db
      .update(chatWorkspaces)
      .set({ integrationDetail: "before" })
      .where(eq(chatWorkspaces.id, workspace.id))
      .run();
    await landTurn(chatId, {});
    await vi.waitFor(
      () =>
        expect(getWorkspaceForChat(chatId)).toMatchObject({
          integrationStatus: "failed",
          integrationDetail: expect.stringMatching(/type-check/),
        }),
      { timeout: 30_000, interval: 50 },
    );
    expect(validate.mock.calls.length).toBe(callsAfterFailure);

    // Retry checks again (and now passes).
    await chatWorkspaceService.retryIntegration(chatId);
    await waitForMerged(chatId);
    expect(validate.mock.calls.length).toBe(callsAfterFailure + 1);
    await discardWorkspace(chatId);
  }, 60_000);

  it("checks again after a check timed out instead of remembering it", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const validate = vi.mocked(validateWorkspace);
    validate.mockResolvedValueOnce({
      passed: false,
      transientFailure: true,
      checks: [
        { name: "install", outcome: "passed", summary: "Installed." },
        {
          name: "build",
          outcome: "failed",
          summary: "npm run build timed out.",
        },
      ],
    });
    await landTurn(chatId, { "src/slow.ts": "export const slow = 1;\n" });
    await vi.waitFor(
      () =>
        expect(getWorkspaceForChat(chatId)?.integrationStatus).toBe("failed"),
      { timeout: 30_000, interval: 50 },
    );
    const callsAfterTimeout = validate.mock.calls.length;

    // The next request for the same files validates again (and passes).
    await landTurn(chatId, {});
    await waitForMerged(chatId);
    expect(validate.mock.calls.length).toBe(callsAfterTimeout + 1);
    await discardWorkspace(chatId);
  }, 60_000);

  it("brings current settings and transcript backups into a kept worktree", async () => {
    await waitForQuietApp();
    const chatId = buildChatId;
    const workspacePath = getWorkspaceAppPath(getWorkspaceForChat(chatId)!);
    // The Configure panel rewrote the app's environment after the worktree
    // was created, and an earlier compaction kept its transcript backup.
    const later = new Date(Date.now() + 60_000);
    fs.writeFileSync(path.join(harness.appDir, ".env.local"), "KEY=current\n");
    fs.utimesSync(path.join(harness.appDir, ".env.local"), later, later);
    const backup = path.join(
      ".dyad",
      "chats",
      String(chatId),
      "compaction-x.md",
    );
    fs.mkdirSync(path.dirname(path.join(harness.appDir, backup)), {
      recursive: true,
    });
    fs.writeFileSync(path.join(harness.appDir, backup), "transcript\n");

    await landTurn(chatId, {});
    expect(
      fs.readFileSync(path.join(workspacePath, ".env.local"), "utf8"),
    ).toBe("KEY=current\n");
    expect(fs.readFileSync(path.join(workspacePath, backup), "utf8")).toBe(
      "transcript\n",
    );
    // Neither is work to merge.
    expect(git(["status", "--porcelain"], workspacePath)).toBe("");
  }, 60_000);

  it("validates again before landing files that changed while integrating", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, { "src/validated.ts": "first\n" });
    await waitForMerged(chatId);
    const workspace = getWorkspaceForChat(chatId)!;
    const workspacePath = getWorkspaceAppPath(workspace);
    // A turn committed after validation while the attempt was saved as
    // "integrating" (for example across a restart).
    fs.writeFileSync(path.join(workspacePath, "src/validated.ts"), "second\n");
    git(["add", "-A"], workspacePath);
    git(
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "Later",
      ],
      workspacePath,
    );
    harness.db
      .update(chatWorkspaces)
      .set({
        integrationStatus: "integrating",
        integrationTargetCommit: git(["rev-parse", targetBranch]),
      })
      .where(eq(chatWorkspaces.id, workspace.id))
      .run();
    const callsBefore = vi.mocked(validateWorkspace).mock.calls.length;
    workspaceIntegrationQueue.resumePending();
    await waitForMerged(chatId);
    expect(vi.mocked(validateWorkspace).mock.calls.length).toBe(
      callsBefore + 1,
    );
    expect(harness.readAppFile("src/validated.ts")).toBe("second\n");
    // The previous squash is already recorded in the workspace checkpoint.
    expect(validateWorkspace).toHaveBeenLastCalledWith(
      expect.objectContaining({
        appPath: workspacePath,
        plan: { mode: "type-check", sourceFiles: ["src/validated.ts"] },
      }),
    );
    await discardWorkspace(chatId);
  }, 60_000);

  it("leaves a worktree's .gitignore alone and still ignores .dyad there", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, {});
    const workspacePath = getWorkspaceAppPath(getWorkspaceForChat(chatId)!);
    const before = fs.readFileSync(
      path.join(workspacePath, ".gitignore"),
      "utf8",
    );
    expect(before).not.toContain(".dyad");
    await ensureDyadGitignored(workspacePath);
    fs.mkdirSync(path.join(workspacePath, ".dyad"), { recursive: true });
    fs.writeFileSync(path.join(workspacePath, ".dyad", "note.md"), "x\n");
    expect(
      fs.readFileSync(path.join(workspacePath, ".gitignore"), "utf8"),
    ).toBe(before);
    expect(git(["status", "--porcelain"], workspacePath)).toBe("");
    await discardWorkspace(chatId);
  }, 60_000);

  it("merges a conflict a turn resolved after the attempt had already failed", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const author = [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
    ];
    await landTurn(chatId, { "src/resolved.ts": "base\n" });
    await waitForMerged(chatId);
    const workspace = getWorkspaceForChat(chatId)!;
    const workspacePath = getWorkspaceAppPath(workspace);
    // Both sides changed the line; the attempt failed with the merge left
    // in progress (for example a lock error while completing it).
    commitInApp({ "src/resolved.ts": "main\n" }, "Main change");
    fs.writeFileSync(path.join(workspacePath, "src/resolved.ts"), "chat\n");
    git(["add", "-A"], workspacePath);
    git([...author, "commit", "-m", "Chat change"], workspacePath);
    expect(() =>
      git([...author, "merge", targetBranch], workspacePath),
    ).toThrow();
    harness.db
      .update(chatWorkspaces)
      .set({ integrationStatus: "failed", integrationDetail: "Lock error" })
      .where(eq(chatWorkspaces.id, workspace.id))
      .run();

    // The user's next turn resolves it.
    const turn = await chatWorkspaceService.prepareTurnWorkspace({
      appId: harness.appId,
      chatId,
      originalAppPath: harness.appDir,
      writable: true,
      allowIsolation: true,
      signal: new AbortController().signal,
    });
    try {
      fs.writeFileSync(path.join(workspacePath, "src/resolved.ts"), "both\n");
      git(["add", "-A"], workspacePath);
      turn.outcome.completed = true;
    } finally {
      await turn.settle();
    }
    await waitForMerged(chatId);
    expect(harness.readAppFile("src/resolved.ts")).toBe("both\n");
    await discardWorkspace(chatId);
  }, 60_000);

  it("commits lockfile changes an install left behind instead of waiting", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const lockfile = harness.readAppFile("pnpm-lock.yaml");
    await landTurn(
      chatId,
      { "src/deps.ts": "export const deps = true;\n" },
      {
        uncommitted: {
          "pnpm-lock.yaml": `${lockfile}\n# normalized by install\n`,
        },
      },
    );
    await waitForMerged(chatId);
    expect(harness.readAppFile("src/deps.ts")).toContain("deps");
    expect(validateWorkspace).toHaveBeenLastCalledWith(
      expect.objectContaining({
        appPath: getWorkspaceAppPath(getWorkspaceForChat(chatId)!),
        plan: { mode: "full" },
      }),
    );
    expect(harness.readAppFile("pnpm-lock.yaml")).toContain(
      "# normalized by install",
    );
    // The version is named after the turn, not the dependency-file commit.
    expect(git(["log", "-1", "--format=%s"])).toBe("Hand-made turn");
    await discardWorkspace(chatId);
  }, 60_000);

  it("replaces a lockfile the app folder's install rewrote when the chat changes it", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const lockfile = harness.readAppFile("pnpm-lock.yaml");
    // The main preview's install rewrote it; nothing commits it there.
    const rewritten = `${lockfile}\n# rewritten by the main preview\n`;
    fs.writeFileSync(path.join(harness.appDir, "pnpm-lock.yaml"), rewritten);
    const stashesBefore = git(["stash", "list"]);
    await landTurn(chatId, {
      "src/dep.ts": "export const dep = true;\n",
      "pnpm-lock.yaml": `${lockfile}\n# the chat added a dependency\n`,
    });
    await waitForMerged(chatId);
    expect(harness.readAppFile("pnpm-lock.yaml")).toContain(
      "# the chat added a dependency",
    );
    expect(git(["status", "--porcelain"])).toBe("");
    // Dyad can't prove an install wrote it, so it is set aside, not lost.
    expect(git(["stash", "list"])).not.toBe(stashesBefore);
    expect(git(["stash", "list"]).split("\n")[0]).toContain(
      `merge chat #${chatId}`,
    );
    expect(git(["show", "stash@{0}:pnpm-lock.yaml"])).toBe(rewritten.trim());
    // ...and the chat says where it went.
    expect(getWorkspaceForChat(chatId)?.integrationDetail).toMatch(
      /pnpm-lock\.yaml.*git stash pop/,
    );
    git(["stash", "drop", "stash@{0}"]);
    await discardWorkspace(chatId);
  }, 60_000);

  it("replaces a lockfile that already has the merge's content without keeping a copy", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const lockfile = harness.readAppFile("pnpm-lock.yaml");
    // The main preview's install produced exactly what the chat committed.
    const same = `${lockfile}\n# both installs agree\n`;
    fs.writeFileSync(path.join(harness.appDir, "pnpm-lock.yaml"), same);
    const stashesBefore = git(["stash", "list"]);
    await landTurn(chatId, {
      "src/same.ts": "export const same = true;\n",
      "pnpm-lock.yaml": same,
    });
    await waitForMerged(chatId);
    expect(harness.readAppFile("pnpm-lock.yaml")).toBe(same);
    expect(git(["status", "--porcelain"])).toBe("");
    expect(git(["stash", "list"])).toBe(stashesBefore);
    await discardWorkspace(chatId);
  }, 60_000);

  it("keeps a lockfile the user changed with package.json in the app's folder", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const lockfile = harness.readAppFile("pnpm-lock.yaml");
    const manifest = harness.readAppFile("package.json");
    // The user installed a dependency by hand: both files are edited.
    const userLockfile = `${lockfile}\n# the user added a dependency\n`;
    fs.writeFileSync(path.join(harness.appDir, "pnpm-lock.yaml"), userLockfile);
    fs.writeFileSync(
      path.join(harness.appDir, "package.json"),
      manifest.replace(/\}\s*$/, ',\n  "x-user-edit": true\n}\n'),
    );
    try {
      await landTurn(chatId, {
        "pnpm-lock.yaml": `${lockfile}\n# the chat added a dependency\n`,
      });
      await vi.waitFor(
        () =>
          expect(getWorkspaceForChat(chatId)?.integrationDetail).toMatch(
            /files this chat also changed/,
          ),
        { timeout: 30_000, interval: 50 },
      );
      expect(harness.readAppFile("pnpm-lock.yaml")).toBe(userLockfile);
    } finally {
      git(["checkout", "--", "pnpm-lock.yaml", "package.json"]);
    }
    workspaceIntegrationQueue.resumePending();
    await waitForMerged(chatId);
    await discardWorkspace(chatId);
  }, 60_000);

  it("commits a pnpm-workspace.yaml the preview's install wrote", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(
      chatId,
      { "src/builds.ts": "export const builds = true;\n" },
      {
        uncommitted: {
          "pnpm-workspace.yaml": "onlyBuiltDependencies:\n  - esbuild\n",
        },
      },
    );
    await waitForMerged(chatId);
    expect(harness.readAppFile("src/builds.ts")).toContain("builds");
    expect(harness.readAppFile("pnpm-workspace.yaml")).toContain("esbuild");
    await discardWorkspace(chatId);
  }, 60_000);

  it("redeploys a worktree's edge functions from the main folder once merged or deleted", async () => {
    await waitForQuietApp();
    const setSupabaseProject = (supabaseProjectId: string | null) =>
      harness.db
        .update(apps)
        .set({ supabaseProjectId })
        .where(eq(apps.id, harness.appId))
        .run();
    const resync = vi
      .spyOn(workspaceSupabaseSync, "resyncSupabaseFunctionsFromApp")
      .mockImplementation(() => undefined);
    setSupabaseProject("test-project");
    try {
      // The turn deployed its own version; the merged one replaces it.
      const mergedChatId = await createChat();
      await landTurn(mergedChatId, {
        "supabase/functions/hello/index.ts": "export {};\n",
      });
      await waitForMerged(mergedChatId);
      expect(resync).toHaveBeenCalledWith({
        appId: harness.appId,
        changes: { functionNames: ["hello"], sharedModulePaths: [] },
        reason: "merged",
      });
      // Its worktree has nothing unmerged left to undo.
      await discardWorkspace(mergedChatId);
      expect(resync).toHaveBeenCalledTimes(1);

      // A stopped turn's function edit never merges; deleting the worktree
      // puts the main folder's functions back.
      const stoppedChatId = await createChat();
      const turn = await chatWorkspaceService.prepareTurnWorkspace({
        appId: harness.appId,
        chatId: stoppedChatId,
        originalAppPath: harness.appDir,
        writable: true,
        allowIsolation: true,
        signal: new AbortController().signal,
      });
      try {
        const target = path.join(
          turn.appPath,
          "supabase/functions/bye/index.ts",
        );
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, "export {};\n");
      } finally {
        await turn.settle();
      }
      await discardWorkspace(stoppedChatId);
      expect(resync).toHaveBeenLastCalledWith({
        appId: harness.appId,
        changes: { functionNames: ["bye"], sharedModulePaths: [] },
        reason: "worktree-deleted",
      });
    } finally {
      resync.mockRestore();
      setSupabaseProject(null);
    }
  }, 60_000);

  it("resyncs a function a chat deleted and restored before anything merged", async () => {
    await waitForQuietApp();
    commitInApp(
      { "supabase/functions/keep/index.ts": "export {};\n" },
      "Add the keep function",
    );
    const setSupabaseProject = (supabaseProjectId: string | null) =>
      harness.db
        .update(apps)
        .set({ supabaseProjectId })
        .where(eq(apps.id, harness.appId))
        .run();
    const resync = vi
      .spyOn(workspaceSupabaseSync, "resyncSupabaseFunctionsFromApp")
      .mockImplementation(() => undefined);
    setSupabaseProject("test-project");
    const commit = (cwd: string, message: string) => {
      git(["add", "-A"], cwd);
      git(
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-m",
          message,
        ],
        cwd,
      );
    };
    try {
      const chatId = await createChat();
      const turn = await chatWorkspaceService.prepareTurnWorkspace({
        appId: harness.appId,
        chatId,
        originalAppPath: harness.appDir,
        writable: true,
        allowIsolation: true,
        signal: new AbortController().signal,
      });
      try {
        // `delete_file` removed the deployed function right away; a later
        // commit (an Undo) put the file back, so the tree matches the target.
        const fn = path.join(turn.appPath, "supabase/functions/keep/index.ts");
        fs.rmSync(fn);
        commit(turn.appPath, "Delete the keep function");
        fs.mkdirSync(path.dirname(fn), { recursive: true });
        fs.writeFileSync(fn, "export {};\n");
        commit(turn.appPath, "Restore the keep function");
        turn.outcome.completed = true;
      } finally {
        await turn.settle();
      }
      await vi.waitFor(
        () =>
          expect(resync).toHaveBeenCalledWith({
            appId: harness.appId,
            changes: { functionNames: ["keep"], sharedModulePaths: [] },
            reason: "merged",
          }),
        { timeout: 30_000, interval: 50 },
      );
      const workspace = getWorkspaceForChat(chatId)!;
      expect(workspace.lastIntegratedCommit).toBe(
        git(["rev-parse", "HEAD"], workspace.path),
      );
      await discardWorkspace(chatId);
    } finally {
      resync.mockRestore();
      setSupabaseProject(null);
    }
  }, 60_000);

  it("keeps a worktree's ownership marker while its folder cannot be inspected", async () => {
    const folder = path.join(
      path.dirname(harness.appDir),
      `marker-probe-${Date.now()}`,
    );
    const marker = `${folder}.owner.json`;
    fs.writeFileSync(marker, "{}");
    const denied = Object.assign(new Error("EACCES: permission denied"), {
      code: "EACCES",
    });
    const lstat = vi.spyOn(fs.promises, "lstat").mockRejectedValueOnce(denied);
    try {
      await removeMarkerIfFolderGone(folder);
    } finally {
      lstat.mockRestore();
    }
    expect(fs.existsSync(marker)).toBe(true);
    // A folder that is definitely gone drops it.
    await removeMarkerIfFolderGone(folder);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("finishes a resumed or retried removal like a first one", async () => {
    await waitForQuietApp();
    const setStatus = (chatId: number, status: "removing" | "unavailable") =>
      harness.db
        .update(chatWorkspaces)
        .set({ status })
        .where(eq(chatWorkspaces.chatId, chatId))
        .run();
    const hasBranch = (branch: string) =>
      git(["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`]) !==
      "";

    // A removal interrupted by a restart still deletes a merged branch.
    const resumedChatId = await createChat();
    await landTurn(resumedChatId, { "resumed.txt": "merged\n" });
    await waitForMerged(resumedChatId);
    const resumed = getWorkspaceForChat(resumedChatId)!;
    setStatus(resumedChatId, "removing");
    await chatWorkspaceService.recover();
    expect(getWorkspaceForChat(resumedChatId)).toBeUndefined();
    expect(fs.existsSync(resumed.path)).toBe(false);
    expect(hasBranch(resumed.branch)).toBe(false);

    // Retrying a removal that failed part way still resyncs the functions
    // the worktree's unmerged edits deployed.
    const resync = vi
      .spyOn(workspaceSupabaseSync, "resyncSupabaseFunctionsFromApp")
      .mockImplementation(() => undefined);
    harness.db
      .update(apps)
      .set({ supabaseProjectId: "test-project" })
      .where(eq(apps.id, harness.appId))
      .run();
    try {
      const retriedChatId = await createChat();
      await landTurn(retriedChatId, { "retried.txt": "merged\n" });
      await waitForMerged(retriedChatId);
      const retried = getWorkspaceForChat(retriedChatId)!;
      const edit = path.join(
        getWorkspaceAppPath(retried),
        "supabase/functions/retried/index.ts",
      );
      fs.mkdirSync(path.dirname(edit), { recursive: true });
      fs.writeFileSync(edit, "export {};\n");
      setStatus(retriedChatId, "unavailable");
      resync.mockClear();
      await chatWorkspaceService.deleteChatWorkspace(retriedChatId);
      expect(getWorkspaceForChat(retriedChatId)).toBeUndefined();
      expect(hasBranch(retried.branch)).toBe(false);
      expect(resync).toHaveBeenCalledWith({
        appId: harness.appId,
        changes: { functionNames: ["retried"], sharedModulePaths: [] },
        reason: "worktree-deleted",
      });
    } finally {
      resync.mockRestore();
      harness.db
        .update(apps)
        .set({ supabaseProjectId: null })
        .where(eq(apps.id, harness.appId))
        .run();
    }
  }, 60_000);

  it("refreshes a cached test list after a worktree spec reaches the main folder", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const spec = "e2e-tests/from-worktree.spec.ts";
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const queryKey = queryKeys.tests.list({ appId: harness.appId });
    const otherAppKey = queryKeys.tests.list({ appId: harness.appId + 1 });
    queryClient.setQueryData(queryKey, { specs: [] });
    queryClient.setQueryData(otherAppKey, { specs: [] });
    const discoverSpecs = vi.fn(async () => ({
      specs: await listSpecFiles(harness.appDir),
    }));
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: discoverSpecs,
    });
    const unsubscribe = observer.subscribe(() => {});
    const sessionId = WindowSessionIdSchema.parse(
      "10000000-0000-4000-8000-000000000099",
    );
    const consumer = new RendererQueryInvalidationConsumer(
      queryClient,
      sessionId,
    );
    const endpoint = {
      id: 98765,
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => {
        if (channel === "window:query-invalidations") {
          consumer.consume(QueryInvalidationBatchSchema.parse(payload));
        }
      },
    };
    // Ignore earlier app activity: this window already cached the list before
    // the chat's background merge. No stream-finished event will refresh it.
    queryInvalidationBus.flush();
    consumer.recover(queryInvalidationBus.currentEpoch(), [], []);
    windowRegistry.register(endpoint, sessionId);
    try {
      expect(discoverSpecs).not.toHaveBeenCalled();
      await landTurn(chatId, {
        [spec]: 'test("merged test", async () => {});\n',
      });
      await waitForMerged(chatId);
      queryInvalidationBus.flush();
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().data?.specs).toContain(spec);
      });
      expect(discoverSpecs).toHaveBeenCalledOnce();
      expect(queryClient.getQueryState(otherAppKey)?.isInvalidated).toBe(false);
    } finally {
      windowRegistry.unregister(endpoint.id);
      unsubscribe();
      queryClient.clear();
      await discardWorkspace(chatId);
    }
  }, 60_000);

  function prepareWritable(chatId: number) {
    return chatWorkspaceService.prepareTurnWorkspace({
      appId: harness.appId,
      chatId,
      originalAppPath: harness.appDir,
      writable: true,
      allowIsolation: true,
      signal: new AbortController().signal,
    });
  }

  function commitInWorkspace(folder: string, name: string, content: string) {
    fs.writeFileSync(path.join(folder, name), content);
    git(["add", name], folder);
    git(
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "Workspace change",
      ],
      folder,
    );
  }

  it("recovers a commit missed after a merged turn and integrates it only once", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, { "recover.txt": "first" });
    await waitForMerged(chatId);
    const workspace = getWorkspaceForChat(chatId)!;
    commitInWorkspace(workspace.path, "recover.txt", "second");
    await chatWorkspaceService.recover();
    await waitForMerged(chatId);
    expect(harness.readAppFile("recover.txt")).toBe("second");
    const landed = git(["rev-parse", targetBranch]);
    await chatWorkspaceService.recover();
    await waitForQuietApp();
    expect(git(["rev-parse", targetBranch])).toBe(landed);
    fs.writeFileSync(path.join(workspace.path, "recover.txt"), "unfinished");
    await chatWorkspaceService.recover();
    expect(getWorkspaceForChat(chatId)?.integrationStatus).toBe("paused");
    expect(harness.readAppFile("recover.txt")).toBe("second");
    expect(
      fs.readFileSync(path.join(workspace.path, "recover.txt"), "utf8"),
    ).toBe("unfinished");
    await discardWorkspace(chatId);
  }, 60_000);

  it("preserves a damaged checkout and lets the user retry deletion after restart", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const turn = await prepareWritable(chatId);
    await turn.settle();
    const workspace = getWorkspaceForChat(chatId)!;
    commitInWorkspace(workspace.path, "unmerged.txt", "keep this commit");
    const tip = git(["rev-parse", "HEAD"], workspace.path);
    const note = path.join(workspace.path, "notes.txt");
    fs.writeFileSync(note, "uncommitted notes");
    const removal = vi
      .spyOn(gitWorktreeUtils, "removeLinkedWorktree")
      .mockImplementationOnce(async () => {
        fs.unlinkSync(path.join(workspace.path, ".git"));
        throw new Error("simulated partial removal");
      });
    try {
      await expect(
        chatWorkspaceService.deleteChatWorkspace(chatId),
      ).rejects.toThrow("partial removal");
    } finally {
      removal.mockRestore();
    }
    await chatWorkspaceService.recover();
    expect(getWorkspaceForChat(chatId)?.status).toBe("unavailable");
    expect((await workspaceStatus(chatId)).integration).toMatchObject({
      phase: "failed",
      canRetry: false,
    });
    await expect(prepareWritable(chatId)).rejects.toThrow(/Delete worktree/);
    // Undo and Retry point at the same recovery instead of saying the chat
    // has no worktree, and the footer keeps them disabled with that reason.
    await expect(
      undoIsolatedChatTurns({ chatId, fromUserMessageId: 1 }),
    ).rejects.toThrow(/Delete worktree/);
    const blockReason = await h.ipcHandlers.get(
      "workspace:get-undo-block-reason",
    )(createFakeIpcEvent([]), { chatId, fromUserMessageId: 1 });
    expect(blockReason.ok).toBe(true);
    expect(blockReason.value).toMatch(/Delete worktree/);
    expect(fs.readFileSync(note, "utf8")).toBe("uncommitted notes");
    await chatWorkspaceService.deleteChatWorkspace(chatId);
    expect(getWorkspaceForChat(chatId)).toBeUndefined();
    expect(git(["rev-parse", workspace.branch])).toBe(tip);
  }, 60_000);

  it("detects a missed commit on the next writable turn and keeps an interrupted turn paused across restart", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const first = await prepareWritable(chatId);
    await first.settle();
    const workspace = getWorkspaceForChat(chatId)!;
    commitInWorkspace(workspace.path, "pending.txt", "missed commit");

    const next = await prepareWritable(chatId);
    expect(getWorkspaceForChat(chatId)?.integrationStatus).toBe("queued");
    commitInWorkspace(next.appPath, "pending.txt", "interrupted commit");
    await next.settle();
    await chatWorkspaceService.recover();
    expect(getWorkspaceForChat(chatId)?.integrationStatus).toBe("paused");
    expect(fs.existsSync(path.join(harness.appDir, "pending.txt"))).toBe(false);

    await chatWorkspaceService.retryIntegration(chatId);
    await waitForMerged(chatId);
    expect(harness.readAppFile("pending.txt")).toBe("interrupted commit");
    await discardWorkspace(chatId);
  }, 60_000);

  it.each(["local-agent", "build"] as const)(
    "automatically repairs a repository-root conflict for a nested app in %s mode",
    async (chatMode) => {
      await waitForQuietApp();
      commitInApp(
        {
          "shared.txt": "base\n",
          "apps/web/shared.txt": "app file\n",
          "apps/web/package.json": '{"name":"web","private":true}\n',
        },
        "Create nested app",
      );
      const appPath = path.join(harness.appDir, "apps", "web");
      const [app] = await harness.db
        .insert(apps)
        .values({ name: `web-${chatMode}`, path: appPath })
        .returning();
      const [chat] = await harness.db
        .insert(chats)
        .values({ appId: app.id, chatMode })
        .returning();
      const prepare = (repairWorkspaceId?: number) =>
        chatWorkspaceService.prepareTurnWorkspace({
          appId: app.id,
          chatId: chat.id,
          originalAppPath: appPath,
          allowIsolation: true,
          writable: true,
          signal: new AbortController().signal,
          repairWorkspaceId,
        });
      const turn = await prepare();
      try {
        expect(turn.repairRepositoryPath).toBeUndefined();
        commitInWorkspace(turn.appPath, "../../shared.txt", "chat\n");
        commitInApp(
          { "shared.txt": "target\n" },
          "Change shared file on target",
        );
        turn.outcome.completed = true;
      } finally {
        await turn.settle();
      }
      await waitForMerged(chat.id);
      expect(harness.readAppFile("shared.txt")).toBe("chat and target\n");
      expect(harness.readAppFile("apps/web/shared.txt")).toBe("app file\n");
      await expect(prepare(turn.workspaceId!)).rejects.toThrow(
        /no longer in progress/,
      );
      await chatWorkspaceService.deleteChatWorkspace(chat.id);
      await expect(prepare(turn.workspaceId!)).rejects.toThrow(
        /no longer active/,
      );
    },
    60_000,
  );

  it("pauses an accepted repair cancelled before workspace acquisition", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    commitInApp({ "repair-stop.txt": "base" }, "Initial repair fixture");
    const turn = await prepareWritable(chatId);
    commitInWorkspace(turn.appPath, "repair-stop.txt", "chat");
    commitInApp({ "repair-stop.txt": "app" }, "Conflicting change");
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const prepare = vi
      .spyOn(chatWorkspaceService, "prepareTurnWorkspace")
      .mockImplementationOnce(async (input) => {
        started();
        return new Promise<never>((_, reject) => {
          input.signal.throwIfAborted();
          input.signal.addEventListener(
            "abort",
            () => reject(input.signal.reason),
            { once: true },
          );
        });
      });
    try {
      turn.outcome.completed = true;
      await turn.settle();
      await entered;
      expect(getWorkspaceForChat(chatId)?.integrationStatus).toBe(
        "resolving-conflicts",
      );
      await waitForChatActorIdle(chatId, { cancelActive: true });
      await vi.waitFor(() =>
        expect(getWorkspaceForChat(chatId)?.integrationStatus).toBe("paused"),
      );
      expect((await workspaceStatus(chatId)).integration?.canRetry).toBe(true);
      expect(
        git(["diff", "--name-only", "--diff-filter=U"], turn.appPath),
      ).toBe("repair-stop.txt");
      expect(harness.readAppFile("repair-stop.txt")).toBe("app");
    } finally {
      prepare.mockRestore();
    }
    await discardWorkspace(chatId);
  }, 60_000);

  it("refuses to resume an integration from a different checked-out branch", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const turn = await prepareWritable(chatId);
    await turn.settle();
    const workspace = getWorkspaceForChat(chatId)!;
    const originalTarget = git(["rev-parse", targetBranch]);
    git(["switch", "-c", "unrelated-work"], workspace.path);
    commitInWorkspace(workspace.path, "unrelated.txt", "another branch");
    harness.db
      .update(chatWorkspaces)
      .set({ integrationStatus: "integrating" })
      .where(eq(chatWorkspaces.id, workspace.id))
      .run();

    await chatWorkspaceService.recover();
    expect(getWorkspaceForChat(chatId)).toMatchObject({
      integrationStatus: "failed",
      integrationDetail: expect.stringContaining(workspace.branch),
    });
    await chatWorkspaceService.retryIntegration(chatId);
    await vi.waitFor(() =>
      expect(getWorkspaceForChat(chatId)?.integrationStatus).toBe("failed"),
    );
    expect(git(["rev-parse", targetBranch])).toBe(originalTarget);
    expect(git(["branch", "--show-current"], workspace.path)).toBe(
      "unrelated-work",
    );
    await discardWorkspace(chatId);
  }, 60_000);

  it("saves generated images in the app before settlement and respects a subsequent deletion", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const execute = generateImageTool.execute;
    let generated: string | undefined;
    let workspaceBytes: Buffer | undefined;
    let appBytes: Buffer | undefined;
    const spy = vi
      .spyOn(generateImageTool, "execute")
      .mockImplementation(async (args, ctx) => {
        const result = await execute(args, ctx);
        const media = path.join(".dyad", "media");
        generated = fs
          .readdirSync(path.join(ctx.appPath, media))
          .find((name) => name.startsWith("generated-"));
        if (generated) {
          workspaceBytes = fs.readFileSync(
            path.join(ctx.appPath, media, generated),
          );
          const durable = path.join(harness.appDir, media, generated);
          if (fs.existsSync(durable)) {
            appBytes = fs.readFileSync(durable);
            fs.unlinkSync(durable);
          }
        }
        return result;
      });
    try {
      const turn = await harness.streamChat("tc=local-agent/generate-image", {
        chatId,
      });
      expect(turn.event("chat:response:error")).toBeUndefined();
      expect(appBytes?.length).toBeGreaterThan(0);
      expect(appBytes).toEqual(workspaceBytes);
      expect(
        fs.existsSync(path.join(harness.appDir, ".dyad", "media", generated!)),
      ).toBe(false);
    } finally {
      spy.mockRestore();
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("copies back only media the turn created", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const mediaDir = path.join(harness.appDir, ".dyad", "media");
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.writeFileSync(path.join(mediaDir, "kept.png"), "kept");
    const turn = await chatWorkspaceService.prepareTurnWorkspace({
      appId: harness.appId,
      chatId,
      originalAppPath: harness.appDir,
      writable: true,
      allowIsolation: true,
      signal: new AbortController().signal,
    });
    try {
      expect(
        fs.existsSync(path.join(turn.appPath, ".dyad", "media", "kept.png")),
      ).toBe(true);
      // The user deletes it from the media library while the turn runs.
      fs.rmSync(path.join(mediaDir, "kept.png"));
      fs.writeFileSync(
        path.join(turn.appPath, ".dyad", "media", "generated.png"),
        "new",
      );
      turn.outcome.completed = true;
    } finally {
      await turn.settle();
    }
    expect(fs.existsSync(path.join(mediaDir, "kept.png"))).toBe(false);
    expect(fs.existsSync(path.join(mediaDir, "generated.png"))).toBe(true);
    await discardWorkspace(chatId);
  }, 60_000);

  it("mirrors a zip attachment's unpacked files into the worktree", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const mediaDir = path.join(harness.appDir, ".dyad", "media");
    const unpacked = `${"a".repeat(64)}-unpacked`;
    const entry = path.join(mediaDir, unpacked, "src", "main.ts");
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, "export {};\n");
    const outside = path.join(path.dirname(harness.appDir), "outside.txt");
    fs.writeFileSync(outside, "not part of the archive");
    fs.symlinkSync(outside, path.join(mediaDir, unpacked, "link.txt"));
    // A staging copy is never mirrored.
    const staging = `${unpacked}.extracting-1`;
    fs.mkdirSync(path.join(mediaDir, staging));
    try {
      const turn = await prepareWritable(chatId);
      const mirrored = path.join(turn.appPath, ".dyad", "media");
      const mirroredEntry = path.join(mirrored, unpacked, "src", "main.ts");
      try {
        expect(fs.readFileSync(mirroredEntry, "utf8")).toBe("export {};\n");
        expect(fs.existsSync(path.join(mirrored, unpacked, "link.txt"))).toBe(
          false,
        );
        expect(fs.existsSync(path.join(mirrored, staging))).toBe(false);
        turn.outcome.completed = true;
      } finally {
        await turn.settle();
      }

      // The kept worktree's copy was cut short (it mirrored a damaged copy
      // the app has since re-extracted): the next turn repairs it.
      fs.writeFileSync(mirroredEntry, "exp");
      const next = await prepareWritable(chatId);
      try {
        expect(fs.readFileSync(mirroredEntry, "utf8")).toBe("export {};\n");
        expect(
          fs.readdirSync(mirrored).filter((name) => name.startsWith(unpacked)),
        ).toEqual([unpacked]);
        next.outcome.completed = true;
      } finally {
        await next.settle();
      }
    } finally {
      fs.rmSync(path.join(mediaDir, unpacked), { recursive: true });
      fs.rmSync(path.join(mediaDir, staging), { recursive: true });
      fs.rmSync(outside);
      await discardWorkspace(chatId);
    }
  }, 60_000);

  /**
   * A worktree of the user's own whose folder is briefly unreachable (an
   * unmounted drive). `git worktree prune` would drop its registration.
   */
  function addUnreachableUserWorktree() {
    const folder = path.join(
      path.dirname(harness.appDir),
      `user-worktree-${Date.now()}`,
    );
    git(["worktree", "add", "-q", "--detach", folder]);
    const aside = `${folder}-unmounted`;
    fs.renameSync(folder, aside);
    return {
      folder,
      /** Asserts the registration survived. */
      remount() {
        fs.renameSync(aside, folder);
        expect(listedWorktrees(harness.appDir)).toContain(
          fs.realpathSync.native(folder),
        );
        // Its .git file still points at a registration.
        git(["status", "--short"], folder);
      },
      /** Removes it, whether or not the test got as far as `remount`. */
      cleanUp() {
        if (fs.existsSync(aside)) fs.renameSync(aside, folder);
        try {
          git(["worktree", "remove", "--force", folder]);
        } catch {
          // Already unregistered (the failure under test): drop the folder.
          fs.rmSync(folder, { recursive: true, force: true });
        }
      },
    };
  }

  const isListed = (folder: string) =>
    listedWorktrees(harness.appDir).some(
      (listed) => path.basename(listed) === path.basename(folder),
    );

  // Each call is new activity: the sweep skips rescanning a stopped checkout
  // it kept until its activity changes, so steps that change its contents
  // re-age it before sweeping again.
  let ageOffset = 0;
  function ageWorkspace(chatId: number, age = 60 * 60 * 1000) {
    harness.db
      .update(chatWorkspaces)
      .set({ lastActiveAt: new Date(Date.now() - age - ++ageOffset) })
      .where(eq(chatWorkspaces.chatId, chatId))
      .run();
  }

  /** Ignores `patterns` in the app repository for the rest of `run`. */
  async function withExcluded<T>(
    patterns: string[],
    run: () => Promise<T>,
  ): Promise<T> {
    const exclude = path.join(harness.appDir, ".git", "info", "exclude");
    const original = fs.existsSync(exclude)
      ? fs.readFileSync(exclude, "utf8")
      : null;
    fs.appendFileSync(exclude, `\n${patterns.join("\n")}\n`);
    try {
      return await run();
    } finally {
      if (original === null) fs.rmSync(exclude, { force: true });
      else fs.writeFileSync(exclude, original);
    }
  }

  async function startWorkspacePreview(workspace: ChatWorkspaceRow) {
    const runtimeAppId = workspaceRuntimeId(workspace.id);
    const child = spawn(
      process.execPath,
      [
        "-e",
        "const server = require('node:http').createServer(); server.listen(0, '127.0.0.1', () => console.log(server.address().port))",
      ],
      { cwd: workspace.path },
    );
    const [port] = await once(child.stdout!, "data");
    runningApps.set(runtimeAppId, {
      originalUrl: `http://127.0.0.1:${String(port).trim()}`,
      mode: "host",
      process: child,
      processId: 1,
      lastViewedAt: Date.now(),
    });
    return child;
  }

  it("kills a custom preview launched through the host shell and records its stderr port", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, {});
    const workspace = getWorkspaceForChat(chatId)!;
    const appId = workspaceRuntimeId(workspace.id);
    try {
      await executeApp({
        appId,
        appPath: getWorkspaceAppPath(workspace),
        output: { enqueue: vi.fn(), send: vi.fn(), flush: vi.fn() },
        isNeon: false,
        installCommand: "node --version",
        startCommand: `node -e "const s=require('node:net').createServer(); s.listen(0,'127.0.0.1',()=>console.error('http://127.0.0.1:'+s.address().port))"`,
      });
      await vi.waitFor(
        () => {
          expect(getWorkspaceForChat(chatId)?.previewHistory).toEqual({
            pending: 1,
            ports: [expect.any(Number)],
          });
        },
        { timeout: 10_000 },
      );
      const [port] = getWorkspaceForChat(chatId)!.previewHistory!.ports;
      expect(await probePort(port)).toBeNull();
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(await probePort(port, { failClosed: true })).toBe(port);
      expect(runningApps.has(appId)).toBe(false);
      expect(getWorkspaceForChat(chatId)).toMatchObject({
        status: "dormant",
        previewHistory: { ports: [], pending: 0 },
      });
    } finally {
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("does not clear an unknown custom server when the install prints a help URL", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, {});
    const workspace = getWorkspaceForChat(chatId)!;
    const appId = workspaceRuntimeId(workspace.id);
    // The shell has exited, but an unannounced server remains reachable.
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const diagnostic = await probePort(0);
    try {
      expect(diagnostic).toBeTruthy();
      await executeApp({
        appId,
        appPath: getWorkspaceAppPath(workspace),
        output: { enqueue: vi.fn(), send: vi.fn(), flush: vi.fn() },
        isNeon: false,
        installCommand:
          "node -e \"console.error('Help at http://127.0.0.1:" +
          diagnostic +
          "/docs')\"",
        startCommand: "node --version",
      });
      await vi.waitFor(() => expect(runningApps.has(appId)).toBe(false), {
        timeout: 10_000,
      });
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(await probePort(port)).toBeNull();
      expect(getWorkspaceForChat(chatId)).toMatchObject({
        status: "active",
        previewHistory: { ports: [diagnostic], pending: 1 },
      });
      expect(fs.existsSync(workspace.path)).toBe(true);
    } finally {
      server.close();
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("keeps a tracked edit saved while idle cleanup compares mirrored media", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, {});
    const workspace = getWorkspaceForChat(chatId)!;
    const manifest = path.join(workspace.path, "package.json");
    const relative = path.join(".dyad", "media", "race.txt");
    const original = path.join(harness.appDir, relative);
    const createStream = fs.createReadStream;
    const stream = vi
      .spyOn(fs, "createReadStream")
      .mockImplementation((file, options) => {
        if (file === original) fs.writeFileSync(manifest, "external edit");
        return createStream(file, options);
      });
    try {
      for (const root of [harness.appDir, workspace.path]) {
        const file = path.join(root, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "same contents");
      }
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(fs.readFileSync(manifest, "utf8")).toBe("external edit");
      expect(getWorkspaceForChat(chatId)?.status).toBe("active");
    } finally {
      stream.mockRestore();
      fs.rmSync(original, { force: true });
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("keeps a mirrored file an editor changes after it was hashed", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, {});
    const workspace = getWorkspaceForChat(chatId)!;
    const relative = path.join(".dyad", "media", "rewritten.txt");
    const original = path.join(harness.appDir, relative);
    const local = path.join(workspace.path, relative);
    const createStream = fs.createReadStream;
    // Only the mirror recheck can see this: the hash already matched and
    // `.dyad/` stays one ignored entry in Git's status.
    const stream = vi
      .spyOn(fs, "createReadStream")
      .mockImplementation((file, options) => {
        const opened = createStream(file, options);
        if (file === local)
          opened.once("end", () =>
            fs.writeFileSync(local, "edited after hashing"),
          );
        return opened;
      });
    try {
      for (const file of [original, local]) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "same contents");
      }
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(stream.mock.calls.some(([file]) => file === local)).toBe(true);
      expect(fs.readFileSync(local, "utf8")).toBe("edited after hashing");
      expect(getWorkspaceForChat(chatId)?.status).toBe("active");
    } finally {
      stream.mockRestore();
      fs.rmSync(original, { force: true });
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("warns before deleting a dormant chat whose branch moved outside Dyad", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, {});
    const workspace = getWorkspaceForChat(chatId)!;
    try {
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(await workspaceStatus(chatId)).toMatchObject({
        dormant: true,
        hasUnmergedWork: false,
      });
      // Another Git client commits on the branch the dormant chat kept.
      const outside = git([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit-tree",
        `${workspace.lastIntegratedCommit}^{tree}`,
        "-p",
        workspace.lastIntegratedCommit,
        "-m",
        "Committed outside Dyad",
      ]);
      git(["update-ref", `refs/heads/${workspace.branch}`, outside]);
      expect(await workspaceStatus(chatId)).toMatchObject({
        dormant: true,
        hasUnmergedWork: true,
      });
    } finally {
      // Put the tip back so deletion removes the branch like any other.
      git([
        "update-ref",
        `refs/heads/${workspace.branch}`,
        workspace.lastIntegratedCommit,
      ]);
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("keeps the only copy of a Dyad attachment until it is mirrored back to the app", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, {});
    const workspace = getWorkspaceForChat(chatId)!;
    const relative = path.join(".dyad", "media", "pending-copy.txt");
    const local = path.join(workspace.path, relative);
    const original = path.join(harness.appDir, relative);
    try {
      fs.mkdirSync(path.dirname(local), { recursive: true });
      fs.mkdirSync(path.dirname(original), { recursive: true });
      fs.writeFileSync(local, "latest");
      fs.writeFileSync(original, "oldest");
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(fs.readFileSync(local, "utf8")).toBe("latest");
      fs.copyFileSync(local, original);
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(getWorkspaceForChat(chatId)?.status).toBe("dormant");
      expect(fs.readFileSync(original, "utf8")).toBe("latest");
    } finally {
      fs.rmSync(original, { force: true });
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("idle cleanup shuts down the preview but preserves ignored local data", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, {});
    const workspace = getWorkspaceForChat(chatId)!;
    const runtimeId = workspaceRuntimeId(workspace.id);
    const child = await startWorkspacePreview(workspace);
    try {
      await withExcluded([".cache/", "build/", "dist/", "out/"], async () => {
        for (const directory of [".cache", "build", "dist", "out"]) {
          const folder = path.join(workspace.path, directory);
          const file = path.join(folder, "local.sqlite");
          fs.mkdirSync(folder, { recursive: true });
          fs.writeFileSync(file, "only copy");
          ageWorkspace(chatId);
          await cleanIdleWorkspaces();
          expect(runningApps.has(runtimeId)).toBe(false);
          expect(child.exitCode !== null || child.signalCode !== null).toBe(
            true,
          );
          expect(getWorkspaceForChat(chatId)?.status).toBe("active");
          expect(fs.readFileSync(file, "utf8")).toBe("only copy");
          fs.unlinkSync(file);
          fs.rmdirSync(folder);
        }
      });
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(getWorkspaceForChat(chatId)?.status).toBe("dormant");
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      runningApps.delete(runtimeId);
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("stops the workspace server before explicit worktree deletion", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, {});
    const workspace = getWorkspaceForChat(chatId)!;
    const runtimeId = workspaceRuntimeId(workspace.id);
    const child = await startWorkspacePreview(workspace);
    try {
      await chatWorkspaceService.deleteChatWorkspace(chatId);
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      expect(runningApps.has(runtimeId)).toBe(false);
      expect(fs.existsSync(workspace.path)).toBe(false);
      expect(getWorkspaceForChat(chatId)).toBeUndefined();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      runningApps.delete(runtimeId);
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("keeps legacy custom-command checkouts with unknown ports across recovery but still stops their previews", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, {});
    const workspace = getWorkspaceForChat(chatId)!;
    const app = harness.db
      .select({
        installCommand: apps.installCommand,
        startCommand: apps.startCommand,
      })
      .from(apps)
      .where(eq(apps.id, workspace.appId))
      .get()!;
    try {
      harness.db
        .update(apps)
        .set({ installCommand: "npm install", startCommand: "npm run dev" })
        .where(eq(apps.id, workspace.appId))
        .run();
      harness.db
        .update(chatWorkspaces)
        .set({ previewHistory: null })
        .where(eq(chatWorkspaces.id, workspace.id))
        .run();
      await chatWorkspaceService.recover();
      const child = await startWorkspacePreview(workspace);
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      await chatWorkspaceService.recover();
      await cleanIdleWorkspaces();
      expect(getWorkspaceForChat(chatId)).toMatchObject({
        status: "active",
        previewHistory: { incomplete: true, ports: [expect.any(Number)] },
      });
      expect(fs.existsSync(workspace.path)).toBe(true);
    } finally {
      harness.db
        .update(apps)
        .set(app)
        .where(eq(apps.id, workspace.appId))
        .run();
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("idle cleanup checks ports announced during stop and after recovery", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, {});
    const workspace = getWorkspaceForChat(chatId)!;
    const runtimeId = workspaceRuntimeId(workspace.id);
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const controller = new AbortController();
    // Announce the surviving listener only after the stop has started.
    controller.signal.addEventListener("abort", () =>
      recordServedUrl(runtimeId, "http://127.0.0.1:" + port),
    );
    const child = await startWorkspacePreview(workspace);
    const running = runningApps.get(runtimeId)!;
    running.proxyAbortController = controller;
    const initialPort = Number(new URL(running.originalUrl!).port);
    try {
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(controller.signal.aborted).toBe(true);
      expect(runningApps.has(runtimeId)).toBe(false);
      expect(getWorkspaceForChat(chatId)).toMatchObject({
        status: "active",
        previewHistory: { ports: [initialPort, port] },
      });
      await chatWorkspaceService.recover();
      await cleanIdleWorkspaces();
      expect(fs.existsSync(workspace.path)).toBe(true);
      // No user activity is required to retry once the listener goes away.
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await cleanIdleWorkspaces();
      expect(getWorkspaceForChat(chatId)).toMatchObject({
        status: "dormant",
        previewHistory: { ports: [] },
      });
      expect(fs.existsSync(workspace.path)).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      if (server.listening) server.close();
      runningApps.delete(runtimeId);
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("keeps an exited wrapper registered when Stop cannot confirm shutdown", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, {});
    const workspace = getWorkspaceForChat(chatId)!;
    const runtimeId = workspaceRuntimeId(workspace.id);
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const exited = spawn(process.execPath, ["-e", "process.exit(0)"]);
    await once(exited, "close");
    // Model the interval between exit and close when a descendant still
    // owns the pipes. Never signal a made-up pid.
    const child = Object.assign(new EventEmitter(), {
      pid: exited.pid,
      exitCode: exited.exitCode,
      signalCode: exited.signalCode,
      stdout: { destroyed: false },
      stderr: { destroyed: false },
    }) as unknown as ChildProcess;
    const running = {
      mode: "host" as const,
      process: child,
      processId: 1,
      lastViewedAt: 0,
      originalUrl: "http://localhost:" + port,
    };
    runningApps.set(runtimeId, running);
    try {
      await expect(appRuntimeService.stop(runtimeId)).rejects.toThrow(
        "port " + port,
      );
      expect(runningApps.get(runtimeId)).toBe(running);
      expect(getWorkspaceForChat(chatId)?.previewHistory?.ports).toContain(
        port,
      );
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(runningApps.get(runtimeId)).toBe(running);
      await expect(
        chatWorkspaceService.deleteChatWorkspace(chatId),
      ).rejects.toThrow(/still running/);
      expect(getWorkspaceForChat(chatId)).toMatchObject({
        status: "active",
        previewHistory: { ports: [port] },
      });
      expect(fs.existsSync(workspace.path)).toBe(true);
    } finally {
      server.close();
      runningApps.delete(runtimeId);
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("reserves a restored workspace through review and refuses deletion during acquisition", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, {});
    const workspace = getWorkspaceForChat(chatId)!;
    try {
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(getWorkspaceForChat(chatId)?.status).toBe("dormant");
      const review = await prepareReviewWorkspace(chatId);
      try {
        expect(review?.current().id).toBe(workspace.id);
        expect(
          getWorkspaceForChat(chatId)!.lastActiveAt!.getTime(),
        ).toBeGreaterThan(Date.now() - 60_000);
        ageWorkspace(chatId);
        await cleanIdleWorkspaces();
        expect(fs.existsSync(workspace.path)).toBe(true);
        await expect(
          chatWorkspaceService.deleteChatWorkspace(chatId),
        ).rejects.toThrow(/in use/);
      } finally {
        review?.release();
      }
      await cleanIdleWorkspaces();
      expect(getWorkspaceForChat(chatId)?.status).toBe("dormant");
      const restore =
        chatWorkspaceService.restoreDormantWorkspace.bind(chatWorkspaceService);
      const gate = vi
        .spyOn(chatWorkspaceService, "restoreDormantWorkspace")
        .mockImplementationOnce(async (id) => {
          await chatWorkspaceService.deleteChatWorkspace(chatId);
          return restore(id);
        });
      try {
        await expect(prepareReviewWorkspace(chatId)).rejects.toBeInstanceOf(
          ReviewWorkspaceUnavailableError,
        );
        expect(getWorkspaceForChat(chatId)).toBeUndefined();
      } finally {
        gate.mockRestore();
      }
    } finally {
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("refreshes activity even when Undo is refused after restoring a dormant checkout", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const [turn] = await landPromptedTurns(chatId, [
      { prompt: "Add undo fixture", files: { "undo-activity.txt": "keep me" } },
    ]);
    try {
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(getWorkspaceForChat(chatId)?.status).toBe("dormant");
      commitInApp({ "later-change.txt": "newer" }, "Newer change");
      await expect(
        undoIsolatedChatTurns({ chatId, fromUserMessageId: turn.userId }),
      ).rejects.toThrow(/Newer changes/);
      expect(
        chatWorkspaceRegistry.isWorkspaceInUse(getWorkspaceForChat(chatId)!.id),
      ).toBe(false);
      await cleanIdleWorkspaces();
      expect(getWorkspaceForChat(chatId)?.status).toBe("active");
    } finally {
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it.each([false, true])(
    "keeps a newly advanced branch during explicit deletion (dormant=%s)",
    async (dormant) => {
      await waitForQuietApp();
      const chatId = await createChat();
      await landTurn(chatId, {});
      const workspace = getWorkspaceForChat(chatId)!;
      if (dormant) {
        ageWorkspace(chatId);
        await cleanIdleWorkspaces();
        expect(getWorkspaceForChat(chatId)?.status).toBe("dormant");
      }
      const newTip = git([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit-tree",
        "HEAD^{tree}",
        "-p",
        workspace.lastIntegratedCommit,
        "-m",
        "New local work",
      ]);
      const remove = gitWorktreeUtils.removeLinkedWorktree;
      const deletion = vi
        .spyOn(gitWorktreeUtils, "removeLinkedWorktree")
        .mockImplementationOnce(async (options) => {
          await remove(options);
          git(["branch", "-f", workspace.branch, newTip]);
        });
      try {
        await chatWorkspaceService.deleteChatWorkspace(chatId);
        expect(getWorkspaceForChat(chatId)).toBeUndefined();
        expect(git(["rev-parse", workspace.branch])).toBe(newTip);
      } finally {
        deletion.mockRestore();
        await discardWorkspace(chatId);
      }
    },
    60_000,
  );

  it("brings setup committed during dormancy into the next manual preview", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, {});
    const workspace = getWorkspaceForChat(chatId)!;
    const paths = ["idle-setup.config.ts"];
    const appId = harness.appId;
    try {
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      const baseline = await readDyadSetupBaseline({
        appId,
        appPath: harness.appDir,
        paths,
      });
      fs.writeFileSync(
        path.join(harness.appDir, paths[0]),
        "export default {};\n",
      );
      await commitDyadSetupWhenFree({
        appId,
        paths,
        message: "Set up tests during dormancy",
        baseline,
      });
      expect(getWorkspaceForChat(chatId)).toMatchObject({
        status: "dormant",
        setupSyncPending: true,
      });
      expect(fs.existsSync(workspace.path)).toBe(false);
      await chatWorkspaceService.recover();
      const prepared = await h.ipcHandlers.get("workspace:prepare-preview")(
        createFakeIpcEvent([]),
        { runtimeAppId: workspaceRuntimeId(workspace.id) },
      );
      expect(prepared.ok).toBe(true);
      expect(
        fs.readFileSync(
          path.join(getWorkspaceAppPath(workspace), paths[0]),
          "utf8",
        ),
      ).toBe("export default {};\n");
      expect(getWorkspaceForChat(chatId)).toMatchObject({
        status: "active",
        setupSyncPending: false,
      });
    } finally {
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("protects a dormant chat branch from app switches and deletion", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, {});
    const workspace = getWorkspaceForChat(chatId)!;
    try {
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(getWorkspaceForChat(chatId)?.status).toBe("dormant");
      for (const action of [handleSwitchBranch, handleDeleteBranch]) {
        await expect(
          action(createFakeIpcEvent([]) as unknown as IpcMainInvokeEvent, {
            appId: harness.appId,
            branch: workspace.branch,
          }),
        ).rejects.toThrow(/belongs to a chat worktree/);
      }
      expect(git(["branch", "--show-current"])).toBe(targetBranch);
      await chatWorkspaceService.restoreDormantWorkspace(workspace.id);
      expect(getWorkspaceForChat(chatId)?.status).toBe("active");
    } finally {
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("idle cleanup stops a real preview, preserves history and restores on read, preview and Undo", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const [turn] = await landPromptedTurns(chatId, [
      { prompt: "Add idle test file", files: { "idle-test.txt": "keep me" } },
    ]);
    const workspace = getWorkspaceForChat(chatId)!;
    const runtimeAppId = workspaceRuntimeId(workspace.id);
    const child = await startWorkspacePreview(workspace);
    try {
      ageWorkspace(chatId, 59 * 60 * 1000);
      await cleanIdleWorkspaces();
      expect(runningApps.has(runtimeAppId)).toBe(true);
      ageWorkspace(chatId);
      setCurrentlySelectedAppId(runtimeAppId);
      await cleanIdleWorkspaces();
      expect(runningApps.has(runtimeAppId)).toBe(true);
      setCurrentlySelectedAppId(null);
      await cleanIdleWorkspaces();
      expect(runningApps.has(runtimeAppId)).toBe(false);
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      expect(fs.existsSync(workspace.path)).toBe(false);
      expect(isListed(workspace.path)).toBe(false);
      expect(git(["rev-parse", workspace.branch])).toBe(
        workspace.lastIntegratedCommit,
      );
      expect(await workspaceStatus(chatId)).toMatchObject({
        kind: "isolated",
        dormant: true,
        runtimeAppId,
      });
      const undoTarget = { chatId, fromUserMessageId: turn.userId };
      const reason = await h.ipcHandlers.get("workspace:get-undo-block-reason")(
        createFakeIpcEvent([]),
        undoTarget,
      );
      expect(reason).toMatchObject({ ok: true, value: null });
      expect(fs.existsSync(workspace.path)).toBe(false);

      const reader = await chatWorkspaceService.prepareTurnWorkspace({
        appId: harness.appId,
        chatId,
        originalAppPath: harness.appDir,
        writable: false,
        allowIsolation: false,
        signal: new AbortController().signal,
      });
      try {
        await cleanIdleWorkspaces();
        expect(reader.appPath).toBe(getWorkspaceAppPath(workspace));
        expect(
          fs.readFileSync(path.join(reader.appPath, "idle-test.txt"), "utf8"),
        ).toBe("keep me");
      } finally {
        await reader.settle();
      }
      await cleanIdleWorkspaces();
      expect(getWorkspaceForChat(chatId)?.status).toBe("active");
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(getWorkspaceForChat(chatId)?.status).toBe("dormant");
      const prepared = await h.ipcHandlers.get("workspace:prepare-preview")(
        createFakeIpcEvent([]),
        { runtimeAppId },
      );
      expect(prepared.ok).toBe(true);
      await cleanIdleWorkspaces();
      expect(getWorkspaceForChat(chatId)?.status).toBe("active");
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(getWorkspaceForChat(chatId)?.status).toBe("dormant");
      await undoIsolatedChatTurns(undoTarget);
      await waitForMerged(chatId);
      expect(harness.appFileExists("idle-test.txt")).toBe(false);
      expect(
        getWorkspaceForChat(chatId)!.lastActiveAt!.getTime(),
      ).toBeGreaterThan(Date.now() - 60_000);
    } finally {
      setCurrentlySelectedAppId(null);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      runningApps.delete(runtimeAppId);
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("idle cleanup defers during repairs and only stops the preview when paused", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, {});
    const workspace = getWorkspaceForChat(chatId)!;
    const id = workspaceRuntimeId(workspace.id);
    const setPhase = (integrationStatus: "resolving-conflicts" | "paused") => {
      harness.db
        .update(chatWorkspaces)
        .set({ integrationStatus })
        .where(eq(chatWorkspaces.id, workspace.id))
        .run();
    };
    const abort = new AbortController();
    const child = await startWorkspacePreview(workspace);
    runningApps.get(id)!.proxyAbortController = abort;
    ageWorkspace(chatId);
    try {
      setPhase("resolving-conflicts");
      await cleanIdleWorkspaces();
      expect(abort.signal.aborted).toBe(false);
      setPhase("paused");
      await cleanIdleWorkspaces();
      expect(abort.signal.aborted).toBe(true);
      expect(runningApps.has(id)).toBe(false);
      expect(fs.existsSync(workspace.path)).toBe(true);
      expect(getWorkspaceForChat(chatId)).toMatchObject({
        status: "active",
        integrationStatus: "paused",
      });
    } finally {
      setPhase("paused");
      if (child.exitCode === null && child.signalCode === null) child.kill();
      runningApps.delete(id);
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("idle cleanup protects writers, ignored local data, changes and unmerged commits", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    const writer = await prepareWritable(chatId);
    const workspace = getWorkspaceForChat(chatId)!;
    try {
      ageWorkspace(chatId);
      try {
        await cleanIdleWorkspaces();
        expect(fs.existsSync(workspace.path)).toBe(true);
        writer.outcome.completed = true;
      } finally {
        await writer.settle();
      }
      await cleanIdleWorkspaces();
      expect(fs.existsSync(workspace.path)).toBe(true);
      ageWorkspace(chatId);
      // A clean git status alone is not sufficient for deletion.
      await withExcluded(["/private.local", "/.env.local"], async () => {
        const local = path.join(workspace.path, "private.local");
        fs.writeFileSync(local, "untracked");
        expect(git(["status", "--porcelain"], workspace.path)).toBe("");
        await cleanIdleWorkspaces();
        expect(fs.readFileSync(local, "utf8")).toBe("untracked");
        fs.unlinkSync(local);
        // An environment file with no original is the only copy.
        const env = path.join(workspace.path, ".env.local");
        fs.writeFileSync(env, "SECRET=only-here");
        ageWorkspace(chatId);
        await cleanIdleWorkspaces();
        expect(fs.readFileSync(env, "utf8")).toBe("SECRET=only-here");
        fs.unlinkSync(env);
      });
      // Edits behind index flags are invisible to git status.
      const manifest = path.join(workspace.path, "package.json");
      const manifestContent = fs.readFileSync(manifest, "utf8");
      for (const flag of ["--skip-worktree", "--assume-unchanged"]) {
        git(["update-index", flag, "package.json"], workspace.path);
        fs.writeFileSync(manifest, `${manifestContent}\n`);
        expect(git(["status", "--porcelain"], workspace.path)).toBe("");
        ageWorkspace(chatId);
        await cleanIdleWorkspaces();
        expect(fs.readFileSync(manifest, "utf8")).toBe(`${manifestContent}\n`);
        fs.writeFileSync(manifest, manifestContent);
        git(
          ["update-index", flag.replace("--", "--no-"), "package.json"],
          workspace.path,
        );
      }
      const lockfile = path.join(workspace.path, "pnpm-workspace.yaml");
      fs.writeFileSync(lockfile, "packages: []");
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(fs.existsSync(lockfile)).toBe(true);
      fs.unlinkSync(lockfile);
      commitInWorkspace(workspace.path, "unmerged.txt", "only here");
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(fs.existsSync(workspace.path)).toBe(true);
    } finally {
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("idle cleanup keeps a checkout with an initialized submodule", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, {});
    const workspace = getWorkspaceForChat(chatId)!;
    try {
      // A submodule checked out at the integrated commit, with an ignored
      // file of its own. Superproject status lists nothing inside it.
      const lib = path.join(workspace.path, "lib");
      fs.mkdirSync(lib);
      git(["init", "-q"], lib);
      commitInWorkspace(lib, "index.js", "module.exports = 1;\n");
      fs.appendFileSync(path.join(lib, ".git", "info", "exclude"), "\n.env*\n");
      const env = path.join(lib, ".env.local");
      fs.writeFileSync(env, "SECRET=only-here");
      git(
        [
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${git(["rev-parse", "HEAD"], lib)},lib`,
        ],
        workspace.path,
      );
      git(
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-m",
          "Add submodule",
        ],
        workspace.path,
      );
      harness.db
        .update(chatWorkspaces)
        .set({
          lastIntegratedCommit: git(["rev-parse", "HEAD"], workspace.path),
        })
        .where(eq(chatWorkspaces.id, workspace.id))
        .run();
      expect(
        git(
          [
            "status",
            "--porcelain",
            "--ignore-submodules=none",
            "--ignored=matching",
          ],
          workspace.path,
        ),
      ).not.toContain("lib");
      ageWorkspace(chatId);
      await cleanIdleWorkspaces();
      expect(getWorkspaceForChat(chatId)?.status).toBe("active");
      expect(fs.readFileSync(env, "utf8")).toBe("SECRET=only-here");
    } finally {
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("idle cleanup recovers a partial removal and wakes a dormant workspace on a writable turn", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    await landTurn(chatId, {});
    const workspace = getWorkspaceForChat(chatId)!;
    try {
      // Model quitting after the row was written and a tracked file removed.
      harness.db
        .update(chatWorkspaces)
        .set({ status: "dormant", lastActiveAt: null })
        .where(eq(chatWorkspaces.id, workspace.id))
        .run();
      const manifest = path.join(workspace.path, "package.json");
      fs.unlinkSync(manifest);
      await chatWorkspaceService.recover();
      await cleanIdleWorkspaces();
      expect(getWorkspaceForChat(chatId)?.status).toBe("active");
      expect(fs.existsSync(manifest)).toBe(true);

      // An idle install and dev-server output are reclaimed with the
      // checkout.
      await withExcluded(
        ["node_modules/", ".next/", "*.tsbuildinfo"],
        async () => {
          for (const [folder, file] of [
            ["node_modules", "dependency"],
            [".next", "build-manifest.json"],
          ]) {
            fs.mkdirSync(path.join(workspace.path, folder), {
              recursive: true,
            });
            fs.writeFileSync(path.join(workspace.path, folder, file), "built");
          }
          fs.writeFileSync(
            path.join(workspace.path, "tsconfig.tsbuildinfo"),
            "{}",
          );
          ageWorkspace(chatId);
          await cleanIdleWorkspaces();
          await chatWorkspaceService.recover();
        },
      );
      expect(getWorkspaceForChat(chatId)?.status).toBe("dormant");
      expect(fs.existsSync(workspace.path)).toBe(false);
      const next = await prepareWritable(chatId);
      try {
        expect(next.workspaceId).toBe(workspace.id);
        expect(git(["branch", "--show-current"], next.appPath)).toBe(
          workspace.branch,
        );
        expect(fs.existsSync(manifest)).toBe(true);
        expect(fs.existsSync(path.join(workspace.path, "node_modules"))).toBe(
          false,
        );
      } finally {
        await next.settle();
      }
    } finally {
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("recreates a worktree deleted by hand without unregistering the user's", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    let userWorktree: ReturnType<typeof addUnreachableUserWorktree> | undefined;
    try {
      await (await prepareWritable(chatId)).settle();
      const workspace = getWorkspaceForChat(chatId)!;
      userWorktree = addUnreachableUserWorktree();
      fs.rmSync(workspace.path, { recursive: true, force: true });

      await (await prepareWritable(chatId)).settle();

      expect(fs.existsSync(getWorkspaceAppPath(workspace))).toBe(true);
      expect(isListed(workspace.path)).toBe(true);
      userWorktree.remount();
    } finally {
      userWorktree?.cleanUp();
      await discardWorkspace(chatId);
    }
  }, 60_000);

  it("keeps a deleted app's worktree marker until its folder is gone", async () => {
    await waitForQuietApp();
    const chatId = await createChat();
    let workspace: ChatWorkspaceRow | undefined;
    let userWorktree: ReturnType<typeof addUnreachableUserWorktree> | undefined;
    try {
      await (await prepareWritable(chatId)).settle();
      workspace = getWorkspaceForChat(chatId)!;
      const marker = `${workspace.path}.owner.json`;
      expect(fs.existsSync(marker)).toBe(true);
      userWorktree = addUnreachableUserWorktree();

      // A file is still held open (Windows), so the folder survives.
      const removal = vi
        .spyOn(gitOverlayWorkspace, "removeWorkspaceDirectory")
        .mockRejectedValueOnce(
          Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" }),
        );
      try {
        await chatWorkspaceService.cleanUpAfterAppDeletion([workspace]);
      } finally {
        removal.mockRestore();
      }
      // The startup orphan sweep finds the folder only through its marker.
      expect(fs.existsSync(workspace.path)).toBe(true);
      expect(fs.existsSync(marker)).toBe(true);
      expect(isListed(workspace.path)).toBe(true);

      await chatWorkspaceService.cleanUpAfterAppDeletion([workspace]);
      expect(fs.existsSync(workspace.path)).toBe(false);
      expect(fs.existsSync(marker)).toBe(false);
      // Only the deleted folder's registration is withdrawn.
      expect(isListed(workspace.path)).toBe(false);
      userWorktree.remount();
    } finally {
      userWorktree?.cleanUp();
      if (workspace && fs.existsSync(workspace.path)) {
        await chatWorkspaceService.cleanUpAfterAppDeletion([workspace]);
      }
      harness.db
        .delete(chatWorkspaces)
        .where(eq(chatWorkspaces.chatId, chatId))
        .run();
    }
  }, 60_000);

  describe("Restore code & fork chat", () => {
    it("restores the whole app to before a turn that landed on its own, then forks from the restore", async () => {
      await waitForQuietApp();
      const chatId = await createChat();
      await landPromptedTurns(chatId, [
        {
          prompt: "Add a title",
          files: { "src/restore-title.ts": "export const title = 1;\n" },
        },
      ]);
      const [footer] = await landPromptedTurns(chatId, [
        {
          prompt: "Add a footer",
          files: { "src/restore-footer.ts": "export const footer = 1;\n" },
        },
      ]);
      const { squash } = expectSquashOf(chatId);
      const parent = git(["rev-parse", `${squash}^`]);
      commitInApp(
        { "src/restore-search.ts": "export const search = 1;\n" },
        "Another chat adds search",
      );
      const tipBefore = git(["rev-parse", targetBranch]);

      const { target, result, operationId, progress } = await restoreCode(
        chatId,
        footer.userId,
      );
      expect(target).toEqual({
        kind: "isolated",
        key: { branch: targetBranch, tip: tipBefore, squash, target: parent },
        keptTurnCount: 0,
        droppedTurnCount: 1,
        laterCommitCount: 1,
        laterOtherCommitCount: 1,
        rebuilt: false,
        database: null,
        keptPrompts: [],
      });
      expect(result.repositoryOutcome).toBe("target-applied");
      // One revert on top of everything, so every earlier version survives.
      const revert = git(["rev-parse", targetBranch]);
      expect(git(["rev-parse", `${revert}^`])).toBe(tipBefore);
      expect(git(["rev-parse", `${revert}^{tree}`])).toBe(
        git(["rev-parse", `${parent}^{tree}`]),
      );
      expect(git(["log", "-1", "--format=%s", revert])).toBe(
        `Restore ${targetBranch} to before a chat's message`,
      );
      expect(harness.appFileExists("src/restore-title.ts")).toBe(true);
      expect(harness.appFileExists("src/restore-footer.ts")).toBe(false);
      expect(harness.appFileExists("src/restore-search.ts")).toBe(false);
      expect(git(["status", "--porcelain"])).toBe("");
      // Where the branch ended up is recorded, with the fork still to make,
      // before any provider or chat work.
      const fork = {
        operationId,
        chatId,
        messageId: footer.userId,
        isolatedBranch: targetBranch,
      };
      const firstRecord = progress.findIndex(
        (checkpoint) =>
          checkpoint.nextStep === "chat-mutation" &&
          "completedHead" in checkpoint,
      );
      expect(progress[firstRecord]).toMatchObject({
        completedHead: revert,
        fork,
      });
      expect(progress.at(-1)).toMatchObject({ nextStep: "completed", fork });

      // The fork has the messages before the footer prompt and starts from
      // the restore's commit; the original keeps its whole history.
      const forkId = result.createdChatId!;
      expect(
        await harness.db.query.chats.findFirst({
          where: eq(chats.id, forkId),
        }),
      ).toMatchObject({
        initialCommitHash: revert,
        restoreOperationId: operationId,
      });
      expect((await messagesOf(forkId)).map((m) => m.content)).toEqual([
        "Add a title",
        "Done: Add a title",
      ]);
      expect(await messagesOf(chatId)).toHaveLength(4);
      // The fork gets its own worktree right away, at the restore's commit.
      expect(
        git(["rev-parse", "HEAD"], await waitForForkWorktree(forkId)),
      ).toBe(revert);
      // A restore resumed after its fork was made finds that fork.
      await expect(
        versionPreviewHandlerService.finishRestoreFork({
          appId: harness.appId,
          fork,
          completedHead: revert,
        }),
      ).resolves.toBe(forkId);
      // One resumed before its fork was made makes it, exactly once, with
      // its worktree.
      const resumedFork = { ...fork, operationId: `${operationId}-resumed` };
      const resumedId = await versionPreviewHandlerService.finishRestoreFork({
        appId: harness.appId,
        fork: resumedFork,
        completedHead: revert,
      });
      expect(resumedId).not.toBe(forkId);
      await expect(
        versionPreviewHandlerService.finishRestoreFork({
          appId: harness.appId,
          fork: resumedFork,
          completedHead: revert,
        }),
      ).resolves.toBe(resumedId);
      expect(
        await harness.db.query.chats.findFirst({
          where: eq(chats.id, resumedId),
        }),
      ).toMatchObject({ initialCommitHash: revert });
      expect((await messagesOf(resumedId)).map((m) => m.content)).toEqual([
        "Add a title",
        "Done: Add a title",
      ]);
      expect(
        git(["rev-parse", "HEAD"], await waitForForkWorktree(resumedId)),
      ).toBe(revert);
      // One whose earlier run made the fork but stopped before starting its
      // worktree gives that fork its worktree.
      const strandedOperation = `${operationId}-stranded`;
      const [stranded] = await harness.db
        .insert(chats)
        .values({
          appId: harness.appId,
          initialCommitHash: revert,
          restoreOperationId: strandedOperation,
        })
        .returning();
      await expect(
        versionPreviewHandlerService.finishRestoreFork({
          appId: harness.appId,
          fork: { ...fork, operationId: strandedOperation },
          completedHead: revert,
        }),
      ).resolves.toBe(stranded.id);
      expect(
        git(["rev-parse", "HEAD"], await waitForForkWorktree(stranded.id)),
      ).toBe(revert);

      // Restoring again changes no file: no commit, and the fork starts at
      // the tip.
      const again = await restoreCode(chatId, footer.userId);
      expect(again.target).toMatchObject({ laterCommitCount: 2 });
      expect(git(["rev-parse", targetBranch])).toBe(revert);
      const identicalForkId = again.result.createdChatId!;
      expect(
        await harness.db.query.chats.findFirst({
          where: eq(chats.id, identicalForkId),
        }),
      ).toMatchObject({ initialCommitHash: revert });
      await waitForForkWorktree(identicalForkId);

      // The branch moves on before the fork is used: its worktree (and so
      // its preview) still shows the restored version.
      commitInApp(
        { "src/restore-later.ts": "export const later = 1;\n" },
        "Later work on the branch",
      );
      const forkPath = getWorkspaceAppPath(getWorkspaceForChat(forkId)!);
      expect(git(["rev-parse", "HEAD"], forkPath)).toBe(revert);
      expect(fs.existsSync(path.join(forkPath, "src/restore-later.ts"))).toBe(
        false,
      );
      expect(await workspaceStatus(forkId)).toMatchObject({
        kind: "isolated",
        runtimeAppId: workspaceRuntimeId(getWorkspaceForChat(forkId)!.id),
      });
      // From its first turn on, it synchronizes with the branch like any
      // worktree.
      const forkTurn = await chatWorkspaceService.prepareTurnWorkspace({
        appId: harness.appId,
        chatId: forkId,
        originalAppPath: harness.appDir,
        writable: true,
        allowIsolation: true,
        signal: new AbortController().signal,
      });
      try {
        expect(
          fs.existsSync(path.join(forkTurn.appPath, "src/restore-later.ts")),
        ).toBe(true);
        forkTurn.outcome.completed = true;
      } finally {
        await forkTurn.settle();
      }
      for (const id of [
        forkId,
        resumedId,
        stranded.id,
        identicalForkId,
        chatId,
      ]) {
        await discardWorkspace(id);
      }
    }, 60_000);

    it("keeps the earlier turns merged with the restored one and rolls back the later ones", async () => {
      await waitForQuietApp();
      const chatId = await createChat();
      const logo = git(["rev-parse", targetBranch]);
      const [title, , footer] = await landPromptedTurns(chatId, [
        {
          prompt: "Add a title",
          files: { "src/split-title.ts": "export const title = 1;\n" },
        },
        {
          prompt: "Add a button",
          files: { "src/split-button.ts": "export const button = 1;\n" },
        },
        {
          prompt: "Add a footer",
          files: { "src/split-footer.ts": "export const footer = 1;\n" },
        },
        {
          prompt: "Style the footer",
          files: { "src/split-footer.ts": "export const footer = 2;\n" },
        },
      ]);
      const { squash, message } = expectSquashOf(chatId, { parent: logo });
      expect(message.match(/^Dyad-Turn: /gm)).toHaveLength(4);
      commitInApp(
        { "src/split-search.ts": "export const search = 1;\n" },
        "Another chat adds search",
      );
      const main = git(["rev-parse", targetBranch]);

      // A copy made with Fork chat only finds the same landing through its
      // copied checkpoints.
      const lastPrompt = (await messagesOf(chatId))
        .filter((m) => m.role === "user")
        .at(-1)!;
      const copied = await versionPreviewHandlerService.restoreToMessage({
        appId: harness.appId,
        chatId,
        messageId: lastPrompt.id,
        restoreCodebase: false,
      });
      const copiedFooterPrompt = (await messagesOf(copied.createdChatId!)).find(
        (m) => m.content === "Add a footer",
      )!;
      const original = await restoreEligibility(chatId, footer.userId);
      expect(
        await restoreEligibility(copied.createdChatId!, copiedFooterPrompt.id),
      ).toEqual(original);
      expect(original).toMatchObject({
        kind: "isolated",
        keptTurnCount: 2,
        keptPrompts: ["Add a title", "Add a button"],
        droppedTurnCount: 2,
        laterCommitCount: 1,
        rebuilt: true,
      });

      // The rebuilt version is checked first; a failed check restores
      // nothing and forks nothing.
      const chatCount = async () =>
        (await harness.db.query.chats.findMany({ columns: { id: true } }))
          .length;
      const chatsBefore = await chatCount();
      vi.mocked(validateCommit).mockResolvedValueOnce({
        passed: false,
        checks: [
          { name: "install", outcome: "passed", summary: "Installed." },
          { name: "build", outcome: "failed", summary: "Build failed." },
        ],
      });
      await expect(restoreCode(chatId, footer.userId)).rejects.toThrow(
        /didn't pass its checks.*build: Build failed/,
      );
      expect(git(["rev-parse", targetBranch])).toBe(main);
      expect(await chatCount()).toBe(chatsBefore);
      expect(git(["for-each-ref", "refs/dyad/restore-candidates/"])).toBe("");

      const checksBefore = vi.mocked(validateCommit).mock.calls.length;
      const onFooter = await restoreCode(chatId, footer.userId);
      expect(vi.mocked(validateCommit).mock.calls.length).toBe(
        checksBefore + 1,
      );
      expect(vi.mocked(validateCommit).mock.calls.at(-1)?.[0]).toMatchObject({
        baselineCommit: logo,
      });
      // The logo version plus the title and button; the footer (and its
      // styling, merged with it) and the later search are rolled back.
      expect(harness.appFileExists("src/split-title.ts")).toBe(true);
      expect(harness.appFileExists("src/split-button.ts")).toBe(true);
      expect(harness.appFileExists("src/split-footer.ts")).toBe(false);
      expect(harness.appFileExists("src/split-search.ts")).toBe(false);
      expect(git(["rev-parse", `${targetBranch}^`])).toBe(main);
      expect(git(["status", "--porcelain"])).toBe("");
      expect(git(["for-each-ref", "refs/dyad/restore-candidates/"])).toBe("");
      // No database to restore here; the rebuilt version has no snapshot.
      expect(onFooter.target).toMatchObject({ database: null });
      expect(
        (await messagesOf(onFooter.result.createdChatId!)).map(
          (m) => m.content,
        ),
      ).toEqual([
        "Add a title",
        "Done: Add a title",
        "Add a button",
        "Done: Add a button",
      ]);

      // Restoring on the first turn of the squash restores its parent.
      const onTitle = await restoreCode(chatId, title.userId);
      expect(onTitle.target).toMatchObject({
        keptTurnCount: 0,
        droppedTurnCount: 4,
        rebuilt: false,
        key: { squash, target: logo },
      });
      expect(git(["rev-parse", `${targetBranch}^{tree}`])).toBe(
        git(["rev-parse", `${logo}^{tree}`]),
      );
      expect(await messagesOf(onTitle.result.createdChatId!)).toEqual([]);
      // The original chat still has every message.
      expect(await messagesOf(chatId)).toHaveLength(8);

      // After its worktree is deleted, the surviving history still proves
      // where each turn landed.
      await discardWorkspace(chatId);
      expect(getWorkspaceForChat(chatId)).toBeUndefined();
      expect(await restoreEligibility(chatId, footer.userId)).toMatchObject({
        kind: "isolated",
        key: { squash },
        keptTurnCount: 2,
        rebuilt: true,
      });
      expect(await restoreEligibility(chatId, title.userId)).toMatchObject({
        kind: "isolated",
        key: { squash, target: logo },
      });
    }, 60_000);

    it("explains a restore that isn't available and refuses it without changing anything", async () => {
      await waitForQuietApp();
      const chatId = await createChat();
      vi.mocked(validateWorkspace).mockResolvedValueOnce({
        passed: false,
        checks: [
          { name: "type-check", outcome: "failed", summary: "1 type error." },
        ],
      });
      const [pending] = await landPromptedTurns(
        chatId,
        [
          {
            prompt: "Add a pending change",
            files: { "src/pending.ts": "export const pending = 1;\n" },
          },
        ],
        { waitMerged: false },
      );
      await vi.waitFor(
        () =>
          expect(getWorkspaceForChat(chatId)?.integrationStatus).toBe("failed"),
        { timeout: 30_000, interval: 50 },
      );
      const reason = `This response's changes haven't been merged into \`${targetBranch}\`, so restoring the app to before them isn't available. Fork chat only still works.`;
      expect(await restoreEligibility(chatId, pending.userId)).toEqual({
        kind: "unavailable",
        reason,
      });
      const main = git(["rev-parse", targetBranch]);
      const chatsBefore = (
        await harness.db.query.chats.findMany({ columns: { id: true } })
      ).length;
      await expect(
        versionPreviewHandlerService.restoreToMessage({
          appId: harness.appId,
          chatId,
          messageId: pending.userId,
          restoreCodebase: true,
        }),
      ).rejects.toThrow(reason);
      expect(git(["rev-parse", targetBranch])).toBe(main);
      expect(
        (await harness.db.query.chats.findMany({ columns: { id: true } }))
          .length,
      ).toBe(chatsBefore);
      // Forking the chat alone still works.
      const fork = await versionPreviewHandlerService.restoreToMessage({
        appId: harness.appId,
        chatId,
        messageId: pending.userId,
        restoreCodebase: false,
      });
      expect(fork.createdChatId).toEqual(expect.any(Number));
      await discardWorkspace(chatId);
    }, 60_000);

    it("refuses a stale confirmation, protects the app folder's edits, and restores only on the verified branch", async () => {
      await waitForQuietApp();
      const chatId = await createChat();
      const [banner] = await landPromptedTurns(chatId, [
        {
          prompt: "Add a banner",
          files: { "src/guard-banner.ts": "export const banner = 1;\n" },
        },
      ]);
      const { squash } = expectSquashOf(chatId);
      const confirmed = await restoreEligibility(chatId, banner.userId);
      if (confirmed.kind !== "isolated") throw new Error("not isolated");

      // The branch moves while the dialog is open (another chat's work
      // lands): the confirmed impact is stale.
      commitInApp(
        { "src/guard-moved.ts": "export const moved = 1;\n" },
        "Another chat lands",
      );
      const moved = git(["rev-parse", targetBranch]);
      const restore = (overrides: Partial<RestoreToMessageParams>) =>
        versionPreviewHandlerService.restoreToMessage({
          appId: harness.appId,
          chatId,
          messageId: banner.userId,
          restoreCodebase: true,
          ...overrides,
        });
      for (const expectedIsolatedTarget of [confirmed.key, undefined]) {
        await expect(restore({ expectedIsolatedTarget })).rejects.toThrow(
          /changed since you confirmed/,
        );
      }
      expect(git(["rev-parse", targetBranch])).toBe(moved);

      // Uncommitted files in the app's folder are the user's: an isolated
      // restore never commits or overwrites them.
      const current = await restoreEligibility(chatId, banner.userId);
      if (current.kind !== "isolated") throw new Error("not isolated");
      const edited = path.join(harness.appDir, "src/guard-banner.ts");
      fs.writeFileSync(edited, "edited by hand\n");
      try {
        expect(await restoreEligibility(chatId, banner.userId)).toEqual({
          kind: "unavailable",
          reason: expect.stringMatching(/uncommitted changes.*guard-banner/),
        });
        await expect(
          restore({ expectedIsolatedTarget: current.key }),
        ).rejects.toThrow(/uncommitted changes/);
        expect(fs.readFileSync(edited, "utf8")).toBe("edited by hand\n");
        expect(git(["rev-parse", targetBranch])).toBe(moved);
      } finally {
        git(["checkout", "--", "src/guard-banner.ts"]);
      }

      // A different checked-out branch never receives the revert.
      git(["checkout", "-b", "restore-elsewhere"]);
      try {
        expect(await restoreEligibility(chatId, banner.userId)).toEqual({
          kind: "unavailable",
          reason: expect.stringMatching(/merges into .* but the app is on/),
        });
      } finally {
        git(["checkout", targetBranch]);
        git(["branch", "-D", "restore-elsewhere"]);
      }

      // A detached Version History preview restores on the branch it
      // returns to.
      git(["checkout", "--detach", squash]);
      try {
        expect(await restoreEligibility(chatId, banner.userId)).toEqual({
          kind: "unavailable",
          reason: expect.stringMatching(/isn't on a branch/),
        });
        const { result } = await restoreCode(chatId, banner.userId, {
          targetBranchName: targetBranch,
        });
        expect(result.repositoryOutcome).toBe("target-applied");
        expect(git(["branch", "--show-current"])).toBe(targetBranch);
        expect(git(["rev-parse", `${targetBranch}^`])).toBe(moved);
        expect(harness.appFileExists("src/guard-banner.ts")).toBe(false);
        expect(harness.appFileExists("src/guard-moved.ts")).toBe(false);
      } finally {
        if (!git(["branch", "--show-current"])) {
          git(["checkout", targetBranch]);
        }
      }
      await discardWorkspace(chatId);
    }, 60_000);

    it("rechecks a merge validated against the old tip against the restored branch", async () => {
      await waitForQuietApp();
      const chatId = await createChat();
      const [card] = await landPromptedTurns(chatId, [
        {
          prompt: "Add a card",
          files: { "src/queued-card.ts": "export const card = 1;\n" },
        },
      ]);
      // Another chat's work passes its checks against the current tip, but
      // the restore moves the tip before it lands.
      const validate = vi.mocked(validateWorkspace);
      let releaseCheck!: () => void;
      const checkGate = new Promise<void>((resolve) => {
        releaseCheck = resolve;
      });
      let checking = false;
      validate.mockImplementationOnce(async () => {
        checking = true;
        await checkGate;
        return {
          passed: true,
          checks: [{ name: "build", outcome: "passed", summary: "Built." }],
        };
      });
      const otherChatId = await createChat();
      try {
        await landPromptedTurns(
          otherChatId,
          [
            {
              prompt: "Add a sidebar",
              files: {
                "src/queued-sidebar.ts": "export const sidebar = 1;\n",
              },
            },
          ],
          { waitMerged: false },
        );
        await vi.waitFor(() => expect(checking).toBe(true), {
          timeout: 30_000,
          interval: 25,
        });
        const checksBefore = validate.mock.calls.length;
        const { result } = await restoreCode(chatId, card.userId);
        expect(result.repositoryOutcome).toBe("target-applied");
        const restored = git(["rev-parse", targetBranch]);
        releaseCheck();
        await waitForMerged(otherChatId);
        // It merged on top of the restore, after checking the combined code
        // again.
        expect(git(["rev-parse", `${targetBranch}^`])).toBe(restored);
        expect(validate.mock.calls.length).toBeGreaterThan(checksBefore);
        expect(harness.appFileExists("src/queued-sidebar.ts")).toBe(true);
        expect(harness.appFileExists("src/queued-card.ts")).toBe(false);
      } finally {
        releaseCheck();
      }
      await discardWorkspace(otherChatId);
      await discardWorkspace(chatId);
    }, 60_000);

    it("pauses the restored chat's own newer response that was still merging instead of landing it on the restore", async () => {
      await waitForQuietApp();
      const chatId = await createChat();
      await landPromptedTurns(chatId, [
        {
          prompt: "Create one.txt",
          files: { "restore-merging-one.txt": "1\n" },
        },
      ]);
      const [two] = await landPromptedTurns(chatId, [
        {
          prompt: "Create two.txt",
          files: { "restore-merging-two.txt": "2\n" },
        },
      ]);
      const validate = vi.mocked(validateWorkspace);
      let releaseCheck!: () => void;
      const checkGate = new Promise<void>((resolve) => {
        releaseCheck = resolve;
      });
      let checking = false;
      validate.mockImplementationOnce(async () => {
        checking = true;
        await checkGate;
        return {
          passed: true,
          checks: [{ name: "build", outcome: "passed", summary: "Built." }],
        };
      });
      try {
        // The third response finished and is being validated.
        await landPromptedTurns(
          chatId,
          [
            {
              prompt: "Create three.txt",
              files: { "restore-merging-three.txt": "3\n" },
            },
          ],
          { waitMerged: false },
        );
        await vi.waitFor(() => expect(checking).toBe(true), {
          timeout: 30_000,
          interval: 25,
        });
        const { result } = await restoreCode(chatId, two.userId);
        expect(result.repositoryOutcome).toBe("target-applied");
        expect(result.notification?.message).toContain(
          "Newer responses from this chat that were still merging were paused",
        );
        const restored = git(["rev-parse", targetBranch]);
        expect(getWorkspaceForChat(chatId)).toMatchObject({
          integrationStatus: "paused",
          integrationDetail: RESTORE_PAUSED_MERGE_REASON,
        });
        releaseCheck();
        await waitForQuietApp();
        // Nothing landed on top of the restore.
        expect(git(["rev-parse", targetBranch])).toBe(restored);
        expect(getWorkspaceForChat(chatId)?.integrationStatus).toBe("paused");
        expect(harness.appFileExists("restore-merging-one.txt")).toBe(true);
        expect(harness.appFileExists("restore-merging-two.txt")).toBe(false);
        expect(harness.appFileExists("restore-merging-three.txt")).toBe(false);

        // Retry merge lands it on purpose, on top of the restore.
        await chatWorkspaceService.retryIntegration(chatId);
        await waitForMerged(chatId);
        expect(git(["rev-parse", `${targetBranch}^`])).toBe(restored);
        expect(harness.appFileExists("restore-merging-three.txt")).toBe(true);
        expect(harness.appFileExists("restore-merging-two.txt")).toBe(false);
      } finally {
        releaseCheck();
      }
      await discardWorkspace(chatId);
    }, 60_000);

    it("restores onto a renamed target branch, and refuses a split it can't explain", async () => {
      await waitForQuietApp();
      const chatId = await createChat();
      const logo = git(["rev-parse", targetBranch]);
      // A hand edit after the last turn lands in the same squash: merging
      // the turns alone no longer reproduces it.
      const [title, button] = await landPromptedTurns(
        chatId,
        [
          {
            prompt: "Add a title",
            files: { "src/blend-title.ts": "export const title = 1;\n" },
          },
          {
            prompt: "Add a button",
            files: { "src/blend-button.ts": "export const button = 1;\n" },
          },
        ],
        { unattributed: { "blend-extra.txt": "edited by hand\n" } },
      );
      const { squash } = expectSquashOf(chatId, { parent: logo });
      expect(await restoreEligibility(chatId, button.userId)).toEqual({
        kind: "unavailable",
        reason: `This response was merged into \`${targetBranch}\` together with earlier responses of this chat, and Dyad can't separate their changes reliably, so restoring the code isn't available. Fork chat only still works.`,
      });

      // Renaming the target is not switching away from it: the restore
      // follows the new name, and only that branch receives the revert.
      const renamed = `${targetBranch}-renamed`;
      git(["branch", "-m", targetBranch, renamed]);
      chatWorkspaceService.onBranchRenamed({
        appId: harness.appId,
        oldBranch: targetBranch,
        newBranch: renamed,
      });
      try {
        const { target, result } = await restoreCode(chatId, title.userId);
        expect(target).toMatchObject({
          key: { branch: renamed, squash, target: logo },
          droppedTurnCount: 2,
        });
        expect(result.repositoryOutcome).toBe("target-applied");
        expect(git(["rev-parse", `${renamed}^`])).toBe(squash);
        expect(git(["rev-parse", `${renamed}^{tree}`])).toBe(
          git(["rev-parse", `${logo}^{tree}`]),
        );
        expect(harness.appFileExists("blend-extra.txt")).toBe(false);
      } finally {
        await waitForQuietApp();
        git(["branch", "-m", renamed, targetBranch]);
        chatWorkspaceService.onBranchRenamed({
          appId: harness.appId,
          oldBranch: renamed,
          newBranch: targetBranch,
        });
      }
      await discardWorkspace(chatId);
    }, 60_000);
  });
});
