import { test, Timeout } from "./helpers/test_helper";
import { expect } from "@playwright/test";

test("concurrent chat", async ({ po }) => {
  await po.setUp();
  await po.sendPrompt("tc=chat1 [sleep=long]", {
    skipWaitForCompletion: true,
  });
  // A prompt from Home creates the app (template copy, git init and commit)
  // before it opens the chat, which can outlast the default 5s on Windows CI.
  await expect
    .poll(() => new URL(po.page.url()).searchParams.get("id"), {
      timeout: Timeout.MEDIUM,
    })
    .not.toBeNull();
  const chat1Id = new URL(po.page.url()).searchParams.get("id");
  expect(chat1Id).not.toBeNull();

  await po.chatActions.clickNewChat();
  await po.sendPrompt("tc=chat2");
  await po.snapshotMessages();

  // The background turn may complete before the foreground chat settles, but
  // both chat tabs must remain independently selectable.
  const chat1Tab = po.page
    .getByTestId(`chat-tab-${chat1Id}`)
    .locator("button")
    .first();
  await expect(chat1Tab).toBeVisible();
  await chat1Tab.click();
  await po.chatActions.waitForChatCompletion({ timeout: Timeout.EXTRA_LONG });
  await po.snapshotMessages();
});
