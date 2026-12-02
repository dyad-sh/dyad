import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { chats, chatWorkspaces, messages } from "@/db/schema";
import {
  setupHybridChatHarness,
  type HybridChatHarness,
} from "@/testing/hybrid_chat_harness";
import { h } from "@/testing/hybrid.setup";

function git(appDir: string, args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args],
    { cwd: appDir, stdio: "pipe" },
  )
    .toString()
    .trim();
}

/**
 * Lands a hand-made isolated turn on the app's branch the way integration
 * does: the turn's checkpoint stays off the branch, and one squash with the
 * worktree's files and trailers goes on top of the branch.
 */
async function landIsolatedTurn(
  harness: HybridChatHarness,
  { prompt, file }: { prompt: string; file: string },
) {
  const { appDir, chatId } = harness;
  const branch = git(appDir, ["branch", "--show-current"]);
  const workspaceBranch = `dyad/chat-${chatId}`;
  const base = git(appDir, ["rev-parse", "HEAD"]);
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
      sourceCommitHash: base,
    })
    .returning();
  fs.mkdirSync(path.dirname(path.join(appDir, file)), { recursive: true });
  fs.writeFileSync(path.join(appDir, file), `// ${prompt}\n`);
  git(appDir, ["add", "-A"]);
  git(appDir, [
    "commit",
    "-m",
    `${prompt}\n\nDyad-Chat: ${chatId}\nDyad-Turn: ${assistant.id}\nDyad-Workspace: ${workspaceBranch}`,
  ]);
  const checkpoint = git(appDir, ["rev-parse", "HEAD"]);
  const squash = git(appDir, [
    "commit-tree",
    `${checkpoint}^{tree}`,
    "-p",
    base,
    "-m",
    `${prompt}\n\nSquashed 1 commit from ${workspaceBranch} into one after the combined code passed its checks.\n\nDyad-Chat: ${chatId}\nDyad-Workspace: ${workspaceBranch}\nDyad-Turn: ${assistant.id}`,
  ]);
  // The branch gets the squash, never the checkpoint itself.
  git(appDir, ["reset", "--hard", squash]);
  await harness.db
    .update(messages)
    .set({ commitHash: checkpoint })
    .where(eq(messages.id, assistant.id));
  return { userId: user.id, branch, base, squash };
}

function commitInApp(appDir: string, file: string, message: string) {
  fs.writeFileSync(path.join(appDir, file), `// ${message}\n`);
  git(appDir, ["add", "-A"]);
  git(appDir, ["commit", "-m", message]);
}

// Restore and fork controls stay disabled until the version-preview
// connection is ready.
async function openRestoreDialog() {
  const button = await waitFor(() => {
    const candidate = screen.getByRole("button", {
      name: "Restore to this point",
    });
    expect(candidate.hasAttribute("disabled")).toBe(false);
    return candidate;
  });
  fireEvent.click(button);
  return within(await screen.findByRole("alertdialog"));
}

it("explains why restoring code is unavailable for an unmerged worktree turn, and still allows a chat-only fork", async () => {
  const harness = await setupHybridChatHarness({
    electronMock: h,
    settings: { isTestMode: true },
  });
  try {
    const { chatId, appDir } = harness;
    const worktreePath = path.join(
      harness.userDataDir,
      "chat-workspaces",
      `app-${harness.appId}`,
      `chat-${chatId}`,
    );
    await fs.promises.mkdir(worktreePath, { recursive: true });
    const branch = git(appDir, ["branch", "--show-current"]);
    const base = git(appDir, ["rev-parse", "HEAD"]);
    await harness.db.insert(chatWorkspaces).values({
      appId: harness.appId,
      chatId,
      path: worktreePath,
      branch: `dyad/chat-${chatId}`,
      targetBranch: branch,
      status: "active",
      lastIntegratedCommit: base,
    });
    const [, assistant] = await harness.db
      .insert(messages)
      .values([
        { chatId, role: "user", content: "Change the button" },
        {
          chatId,
          role: "assistant",
          content: "Changed the button.",
          sourceCommitHash: base,
        },
      ])
      .returning();
    // The turn's checkpoint, which no squash has landed yet.
    const checkpoint = git(appDir, [
      "commit-tree",
      "HEAD^{tree}",
      "-p",
      base,
      "-m",
      `Change the button\n\nDyad-Chat: ${chatId}\nDyad-Turn: ${assistant.id}\nDyad-Workspace: dyad/chat-${chatId}`,
    ]);
    await harness.db
      .update(messages)
      .set({ commitHash: checkpoint })
      .where(eq(messages.id, assistant.id));
    harness.mount();

    const dialog = await openRestoreDialog();
    const reason = await dialog.findByTestId("restore-code-unavailable-reason");
    expect(reason.textContent).toBe(
      `This response's changes haven't been merged into \`${branch}\`, so restoring the app to before them isn't available. Fork chat only still works.`,
    );
    expect(
      dialog
        .getByTestId("confirm-restore-to-message-button")
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(
      dialog.getByTestId("fork-chat-button").hasAttribute("disabled"),
    ).toBe(false);
  } finally {
    cleanup();
    await harness.dispose();
  }
}, 60_000);

it("shows what restoring a merged worktree turn rolls back, rechecks it on confirm, and restores the whole app", async () => {
  const harness = await setupHybridChatHarness({
    electronMock: h,
    settings: { isTestMode: true },
  });
  try {
    const { appDir, chatId } = harness;
    const footer = await landIsolatedTurn(harness, {
      prompt: "Add a footer",
      file: "src/footer.ts",
    });
    commitInApp(appDir, "src/search.ts", "Another chat adds search");
    harness.mount();

    const dialog = await openRestoreDialog();
    const impact = await dialog.findByTestId("restore-code-impact");
    expect(
      within(impact).getByTestId("restore-code-later-commits").textContent,
    ).toBe(
      `This also rolls back 1 later commit on ${footer.branch}, including changes from other chats.`,
    );
    const confirm = dialog.getByTestId("confirm-restore-to-message-button");
    await waitFor(() => expect(confirm.hasAttribute("disabled")).toBe(false));

    // The branch moves while the dialog is open: confirming shows the new
    // impact instead of restoring.
    commitInApp(appDir, "src/sidebar.ts", "Another chat adds a sidebar");
    const movedTip = git(appDir, ["rev-parse", "HEAD"]);
    fireEvent.click(confirm);
    await dialog.findByTestId("restore-impact-changed");
    await waitFor(() =>
      expect(dialog.getByTestId("restore-code-later-commits").textContent).toBe(
        `This also rolls back 2 later commits on ${footer.branch}, including changes from other chats.`,
      ),
    );
    expect(git(appDir, ["rev-parse", "HEAD"])).toBe(movedTip);

    // Confirming the refreshed impact restores the whole app to just before
    // the footer landed, with one revert on top, and forks the chat.
    await waitFor(() =>
      expect(
        dialog
          .getByTestId("confirm-restore-to-message-button")
          .hasAttribute("disabled"),
      ).toBe(false),
    );
    fireEvent.click(dialog.getByTestId("confirm-restore-to-message-button"));
    await waitFor(
      async () => {
        const forks = await harness.db.query.chats.findMany({
          where: eq(chats.appId, harness.appId),
        });
        expect(forks.length).toBe(2);
      },
      { timeout: 30_000 },
    );
    const revert = git(appDir, ["rev-parse", footer.branch]);
    expect(git(appDir, ["rev-parse", `${revert}^`])).toBe(movedTip);
    expect(git(appDir, ["rev-parse", `${revert}^{tree}`])).toBe(
      git(appDir, ["rev-parse", `${footer.base}^{tree}`]),
    );
    for (const file of ["src/footer.ts", "src/search.ts", "src/sidebar.ts"]) {
      expect(fs.existsSync(path.join(appDir, file))).toBe(false);
    }
    const fork = (
      await harness.db.query.chats.findMany({
        where: eq(chats.appId, harness.appId),
      })
    ).find((chat) => chat.id !== chatId)!;
    expect(fork).toMatchObject({ initialCommitHash: revert });
    expect(fork.restoreOperationId).toEqual(expect.any(String));
    // The original chat keeps its messages.
    expect(
      await harness.db.query.messages.findMany({
        where: eq(messages.chatId, chatId),
      }),
    ).toHaveLength(2);
  } finally {
    cleanup();
    await harness.dispose();
  }
}, 60_000);
