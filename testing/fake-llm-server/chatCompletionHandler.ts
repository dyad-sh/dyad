import { Request, Response } from "express";
import fs from "fs";
import path from "path";
import { CANNED_MESSAGE, createStreamChunk } from "./index";
import {
  handleLocalAgentFixture,
  extractLocalAgentFixture,
} from "./localAgentHandler";
import {
  buildExploreCodeNestedToolArgs,
  buildExploreCodeSubmitReportArgs,
  isExploreCodeSubagentPrompt,
} from "./exploreCodeFixtures";
import { fakeLlmLog } from "./log";
import { resolveDumpDir, resolveFixturesDir } from "./paths";
import {
  matchConsentClassifierPayload,
  SLOW_CONSENT_TOOL,
} from "./consentClassifier";
import {
  matchAssertionCodePayload,
  matchAssertionsAgentTurn,
  matchAssertionsResumedTurn,
  matchAssertionsVerifyTurn,
} from "./testAssertionsFixtures";

import { respondToInvalidApiKey } from "./apiKeyValidation";

let globalCounter = 0;

async function waitForDelayOrDisconnect(
  res: Response,
  delayMs: number,
): Promise<boolean> {
  let disconnected = false;
  await new Promise<void>((resolve) => {
    const onClose = () => {
      disconnected = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      res.removeListener("close", onClose);
      resolve();
    }, delayMs);
    res.once("close", onClose);
  });
  return disconnected;
}

function hasExploreCodeToolResult(
  messages: any[],
  getTextContent: (msg: any) => string,
): boolean {
  return messages.some((message: any) => {
    if (message?.role !== "tool") {
      return false;
    }
    const text = getTextContent(message);
    return (
      text.includes("Found ") ||
      text.includes("Code exploration:") ||
      text.includes("src/App.tsx")
    );
  });
}

function isMergeConflictResolutionPrompt(content: string): boolean {
  return (
    content.includes("Resolve the Git conflict(s) in ") ||
    content.includes(
      "Please resolve the Git merge conflicts in the following file",
    )
  );
}

/**
 * Dyad resumes a chat with this prompt when combining its isolated workspace
 * with the target branch hits conflicts (see workspace_repair_prompt.ts).
 */
function isWorkspaceIntegrationRepairPrompt(content: string): boolean {
  return content.startsWith(
    "[Dyad] Combine this chat's work with the latest changes",
  );
}

/** Local-agent fixture that resolves a repair prompt's conflicts, if any. */
export function workspaceIntegrationRepairFixture(
  content: string,
): string | null {
  if (!isWorkspaceIntegrationRepairPrompt(content)) return null;
  return content.includes("\n- ../../shared.txt\n")
    ? "workspace-integration-repair-monorepo"
    : "workspace-integration-repair";
}

function hasTool(req: Request, toolName: string): boolean {
  return (
    Array.isArray(req.body.tools) &&
    req.body.tools.some(
      (tool: any) =>
        tool?.type === "function" && tool.function?.name === toolName,
    )
  );
}

function isToolResultMessage(message: any): boolean {
  return (
    message?.role === "tool" ||
    (Array.isArray(message?.content) &&
      message.content.some(
        (part: any) =>
          part?.type === "tool-result" || part?.type === "tool_result",
      ))
  );
}

function sendToolCallJson(
  res: Response,
  toolName: string,
  args: Record<string, unknown>,
) {
  res.json({
    id: `chatcmpl-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: "fake-model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: `call_${Date.now()}`,
              type: "function",
              function: {
                name: toolName,
                arguments: JSON.stringify(args),
              },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
  });
}

/**
 * Stream a tool call as SSE, a few characters at a time.
 *
 * The disconnect watch is on `res`, not `req`: the argument chunks are
 * deliberately spread over time, so a client that gives up (the user stopping a
 * stream, a test aborting) would otherwise leave this loop writing to a
 * destroyed response for the rest of its run. It must NOT be on `req` — since
 * Node 16 an `IncomingMessage` emits `close` as soon as the request itself is
 * complete, which for a POST whose body express has already parsed is before
 * the first chunk goes out. Watching that fired on every call, and the loop
 * bailed after one chunk without ever ending the response: every fixture that
 * answers with a streamed tool call hung until the client timed out.
 */
async function streamToolCall(
  res: Response,
  toolName: string,
  args: Record<string, unknown>,
) {
  let closed = res.destroyed;
  const onClose = () => {
    closed = true;
  };
  res.on("close", onClose);
  const finish = () => res.off("close", onClose);

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  const now = Date.now();
  const mkChunk = (delta: any, finish: string | null = null) =>
    `data: ${JSON.stringify({
      id: `chatcmpl-${now}`,
      object: "chat.completion.chunk",
      created: Math.floor(now / 1000),
      model: "fake-model",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;

  res.write(mkChunk({ role: "assistant" }));
  res.write(
    mkChunk({
      tool_calls: [
        {
          index: 0,
          id: `call_${now}`,
          type: "function",
          function: { name: toolName, arguments: "" },
        },
      ],
    }),
  );

  const argsText = JSON.stringify(args);
  const batchSize = 20;
  for (let index = 0; index < argsText.length; index += batchSize) {
    res.write(
      mkChunk({
        tool_calls: [
          {
            index: 0,
            function: { arguments: argsText.slice(index, index + batchSize) },
          },
        ],
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (closed) {
      finish();
      return;
    }
  }

  finish();
  if (closed) return;
  res.write(mkChunk({}, "tool_calls"));
  res.write("data: [DONE]\n\n");
  res.end();
}

export const createChatCompletionHandler =
  (prefix: string) => async (req: Request, res: Response) => {
    const { stream = false, messages = [] } = req.body;
    fakeLlmLog("* Received messages", messages);

    if (respondToInvalidApiKey(req, res, prefix)) return;

    const lastMessage = messages[messages.length - 1];

    // Check for local-agent fixture requests (tc=local-agent/*)
    // We need to check ALL user messages, not just the last one, because
    // outer loop follow-up requests inject a todo reminder as the last user message.
    // The fixture trigger (tc=local-agent/...) will be in an earlier user message.
    const userMessages = messages.filter((m: any) => m.role === "user");

    // Helper to extract text content from a message (handles both string and array content)
    const getTextContent = (msg: any): string => {
      if (typeof msg.content === "string") {
        return msg.content;
      } else if (Array.isArray(msg.content)) {
        const textPart = msg.content.find((p: any) => p.type === "text");
        return textPart ? textPart.text : "";
      }
      return "";
    };

    // Get the last user message's text content for other checks
    const lastUserMessage = userMessages[userMessages.length - 1];
    const userTextContent = lastUserMessage
      ? getTextContent(lastUserMessage)
      : "";
    const lastMessageText = lastMessage ? getTextContent(lastMessage) : "";

    // Check if the last user message contains "[429]" to simulate rate limiting.
    if (userTextContent === "[429]") {
      return res.status(429).json({
        error: {
          message: "Too many requests. Please try again later.",
          type: "rate_limit_error",
          param: null,
          code: "rate_limit_exceeded",
        },
      });
    }

    // First, check if the LAST user message is a fixture trigger
    let localAgentFixture = extractLocalAgentFixture(userTextContent);

    // If the last user message is synthetic (e.g., todo reminder or retry
    // continuation instruction), search earlier user messages for the original
    // fixture trigger.
    if (
      !localAgentFixture &&
      (isToolResultMessage(lastUserMessage) ||
        userTextContent.includes("incomplete todo(s)") ||
        userTextContent.includes("previous response stream was interrupted") ||
        userTextContent.includes("did not finish completely"))
    ) {
      for (const msg of userMessages) {
        const textContent = getTextContent(msg);
        const fixture = extractLocalAgentFixture(textContent);
        if (fixture) {
          localAgentFixture = fixture;
          break; // Use the first (original) fixture trigger found
        }
      }
    }

    if (
      !localAgentFixture &&
      isMergeConflictResolutionPrompt(userTextContent) &&
      hasTool(req, "write_file")
    ) {
      localAgentFixture = "merge-conflict";
    }

    if (
      !localAgentFixture &&
      hasTool(req, "write_file") &&
      (isWorkspaceIntegrationRepairPrompt(userTextContent) ||
        isToolResultMessage(lastUserMessage))
    ) {
      const repairMessage = userMessages.findLast((message: unknown) =>
        isWorkspaceIntegrationRepairPrompt(getTextContent(message)),
      );
      if (repairMessage) {
        localAgentFixture = workspaceIntegrationRepairFixture(
          getTextContent(repairMessage),
        );
      }
    }

    fakeLlmLog(
      `[local-agent] Checking message: "${userTextContent.slice(0, 50)}", fixture: ${localAgentFixture}`,
    );
    if (localAgentFixture) {
      return handleLocalAgentFixture(req, res, localAgentFixture);
    }

    // Route plan acceptance message to exit-plan fixture
    if (userTextContent.includes("I accept this plan")) {
      return handleLocalAgentFixture(req, res, "exit-plan");
    }

    let messageContent = CANNED_MESSAGE;

    // Route plan comment messages to generate dump for testing
    if (userTextContent.includes("I have the following comments on the plan")) {
      messageContent =
        "I'll update the plan based on your comments.\n\n" + generateDump(req);
    }

    // Handle compaction summary requests (from generateText() in compaction_handler)
    if (
      userTextContent.startsWith("Please summarize the following conversation:")
    ) {
      messageContent =
        "## Key Decisions Made\n- Completed initial task as requested\n\n## Current Task State\nConversation was compacted to save context space.";
    }
    // See testAssertionsFixtures.ts: propose the plan for the just-finished
    // recording through the agent's generate_test_assertions tool.
    const assertionsToolCall = matchAssertionsAgentTurn(
      userTextContent,
      messages.map(getTextContent),
    );
    if (assertionsToolCall) {
      if (stream) {
        await streamToolCall(
          res,
          assertionsToolCall.name,
          assertionsToolCall.args,
        );
        return;
      }
      sendToolCallJson(res, assertionsToolCall.name, assertionsToolCall.args);
      return;
    }
    if (isExploreCodeSubagentPrompt(userTextContent)) {
      const toolName = hasExploreCodeToolResult(messages, getTextContent)
        ? "submit_report"
        : "explore_code";
      const input =
        toolName === "submit_report"
          ? buildExploreCodeSubmitReportArgs()
          : buildExploreCodeNestedToolArgs();
      if (stream) {
        await streamToolCall(res, toolName, input);
        return;
      }
      sendToolCallJson(res, toolName, input);
      return;
    }

    // Check for upload image to codebase using lastUserMessage (which already handles both string and array content)
    if (userTextContent.includes("[[UPLOAD_IMAGE_TO_CODEBASE]]")) {
      // Extract the attachment path from the user message (format: "path: /path/to/app/.dyad/media/...")
      const pathMatch = userTextContent.match(/\(path: ([^\s)]+)\)/);
      const attachmentPath = pathMatch?.[1] ?? ".dyad/media/unknown.png";
      messageContent = `Uploading image to codebase
<dyad-copy from="${attachmentPath}" to="new/image/file.png" description="Uploaded image to codebase"></dyad-copy>
`;
      messageContent += "\n\n" + generateDump(req);
    }

    const isSubagentReviewerRequest =
      userTextContent.includes("Review this exact diff.") &&
      userTextContent.includes("Return JSON only, with this exact shape:");
    if (isSubagentReviewerRequest) {
      messageContent = JSON.stringify({
        status: "no_findings",
        findings: [],
        summary: "No actionable defects found in the reviewed change.",
      });
    }

    const responseDelayMs = isSubagentReviewerRequest
      ? 1_500
      : userTextContent.includes("[sleep=long]")
        ? 30_000
        : userTextContent.includes("[sleep=medium]")
          ? 10_000
          : 0;
    if (
      responseDelayMs > 0 &&
      (await waitForDelayOrDisconnect(res, responseDelayMs))
    ) {
      return;
    }

    // Handle merge conflict resolution prompts (both old and new formats)
    if (
      lastMessage &&
      typeof lastMessage.content === "string" &&
      isMergeConflictResolutionPrompt(lastMessage.content)
    ) {
      // Extract conflict file path from different prompt formats
      let conflictPath = "conflict.txt";
      if (lastMessage.content.includes("Resolve the Git conflict(s) in ")) {
        conflictPath =
          lastMessage.content
            .split("Resolve the Git conflict(s) in ")[1]
            ?.split("\n")[0]
            ?.replace(/\.$/, "")
            .trim() || "conflict.txt";
      } else {
        // New format: "Please resolve the Git merge conflicts in the following file(s):\n\n- conflict.txt"
        const fileListMatch = lastMessage.content.match(/^- (.+)$/m);
        if (fileListMatch) {
          conflictPath = fileListMatch[1].trim();
        }
      }
      messageContent = `Resolved conflicts in ${conflictPath}.
<dyad-write path="${conflictPath}" description="Resolve merge conflicts.">
Line 1
Line 2 Modified Feature
Line 3
</dyad-write>
`;
    }

    // TS auto-fix prefixes
    if (
      lastMessage &&
      typeof lastMessage.content === "string" &&
      lastMessage.content.startsWith(
        "Fix these 2 TypeScript compile-time error",
      )
    ) {
      // Fix errors in create-ts-errors.md and introduce a new error
      messageContent = `
<dyad-write path="src/bad-file.ts" description="Fix 2 errors and introduce a new error.">
// Import doesn't exist
// import NonExistentClass from 'non-existent-class';


const x = new Object();
x.nonExistentMethod2();
</dyad-write>

      `;
    }
    if (
      lastMessage &&
      typeof lastMessage.content === "string" &&
      lastMessage.content.startsWith(
        "Fix these 1 TypeScript compile-time error",
      )
    ) {
      // Fix errors in create-ts-errors.md and introduce a new error
      messageContent = `
<dyad-write path="src/bad-file.ts" description="Fix remaining error.">
// Import doesn't exist
// import NonExistentClass from 'non-existent-class';


const x = new Object();
x.toString(); // replaced with existing method
</dyad-write>

      `;
    }

    if (
      lastMessage &&
      typeof lastMessage.content === "string" &&
      lastMessage.content.includes("TypeScript compile-time error")
    ) {
      messageContent += "\n\n" + generateDump(req);
    }
    if (
      lastMessage &&
      typeof lastMessage.content === "string" &&
      lastMessage.content.startsWith("Fix error: Error Line 6 error")
    ) {
      messageContent = `
      Fixing the error...
      <dyad-write path="src/pages/Index.tsx">
      

import { MadeWithDyad } from "@/components/made-with-dyad";

const Index = () => {
  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-100">
      <div className="text-center">
        <h1 className="text-4xl font-bold mb-4">No more errors!</h1>
      </div>
      <MadeWithDyad />
    </div>
  );
};

export default Index;

      </dyad-write>
      `;
    }
    if (
      lastMessage &&
      typeof lastMessage.content === "string" &&
      lastMessage.content.startsWith(
        "There was an issue with the following `dyad-search-replace` tags.",
      )
    ) {
      if (lastMessage.content.includes("Make sure you use `dyad-read`")) {
        // Fix errors in create-ts-errors.md and introduce a new error
        messageContent =
          `
<dyad-read path="src/pages/Index.tsx"></dyad-read>

<dyad-search-replace path="src/pages/Index.tsx">
<<<<<<< SEARCH
        // STILL Intentionally DO NOT MATCH ANYTHING TO TRIGGER FALLBACK
        <h1 className="text-4xl font-bold mb-4">Welcome to Your Blank App</h1>
=======
        <h1 className="text-4xl font-bold mb-4">Welcome to the UPDATED App</h1>
>>>>>>> REPLACE
</dyad-search-replace>
` +
          "\n\n" +
          generateDump(req);
      } else {
        // Fix errors in create-ts-errors.md and introduce a new error
        messageContent =
          `
<dyad-write path="src/pages/Index.tsx" description="Rewrite file.">
// FILE IS REPLACED WITH FALLBACK WRITE.
</dyad-write>` +
          "\n\n" +
          generateDump(req);
      }
    }

    fakeLlmLog("LASTMESSAGE", lastMessage);
    // Check if the last message is "[dump]" to write messages to file and return path
    if (
      lastMessage &&
      (Array.isArray(lastMessage.content)
        ? lastMessage.content.some(
            (part: { type: string; text: string }) =>
              part.type === "text" && part.text.includes("[dump]"),
          )
        : lastMessage.content.includes("[dump]"))
    ) {
      messageContent = generateDump(req);
    }

    if (
      lastMessage &&
      typeof lastMessage.content === "string" &&
      lastMessage.content.startsWith("/security-review")
    ) {
      messageContent = fs
        .readFileSync(
          path.join(resolveFixturesDir(), "security-review", "findings.md"),
          "utf-8",
        )
        .replace(/\r\n/g, "\n");
      messageContent += "\n\n" + generateDump(req);
    }

    if (userTextContent.startsWith("[increment]")) {
      globalCounter++;
      messageContent = `counter=${globalCounter}`;
    }

    // Check if the last message starts with "tc=" to load test case file
    if (
      userTextContent.startsWith("tc=") &&
      !userTextContent.startsWith("tc=local-agent/")
    ) {
      const testCaseName = userTextContent.slice(3).split("[")[0].trim(); // Remove "tc=" prefix
      fakeLlmLog(`* Loading test case: ${testCaseName}`);
      const testFilePath = path.join(
        resolveFixturesDir(),
        prefix,
        `${testCaseName}.md`,
      );

      try {
        if (fs.existsSync(testFilePath)) {
          messageContent = fs
            .readFileSync(testFilePath, "utf-8")
            .replace(/\r\n/g, "\n");
          fakeLlmLog(`* Loaded test case: `);
        } else {
          console.error(`* Test case file not found: ${testFilePath}`);
          messageContent = `Error: Test case file not found: ${testCaseName}.md`;
        }
      } catch (error) {
        console.error(`* Error reading test case file: ${error}`);
        messageContent = `Error: Could not read test case file: ${testCaseName}.md`;
      }
    }

    // Continuation requests: the partial assistant output is in a preceding assistant
    // message, then a user message asks to continue ("did not finish completely").
    // Check any message for the marker. See chat_stream_handlers continuation prompt.
    if (
      messages.some((m: any) =>
        getTextContent(m).includes("[[STRING_TO_BE_FINISHED]]"),
      )
    ) {
      messageContent = `[[STRING_IS_FINISHED]]";</dyad-write>\nFinished writing file.`;
      messageContent += "\n\n" + generateDump(req);
    }
    // See testAssertionsFixtures.ts: code synthesis for assertions the user
    // edited before approving the card.
    const assertionsMatch = matchAssertionCodePayload(lastMessageText);
    if (assertionsMatch) {
      messageContent = assertionsMatch;
    }
    // ...and the "run the spec you just generated" hand-off, answered without
    // spawning a real Playwright run. Normally it comes back as the parked
    // tool's result inside the same turn, so it's found by scanning every
    // message; the fallback path sends it as a user message instead.
    const assertionsResumedMatch = matchAssertionsResumedTurn(
      messages.map(getTextContent),
    );
    if (assertionsResumedMatch) {
      messageContent = assertionsResumedMatch;
    }
    const assertionsVerifyMatch = matchAssertionsVerifyTurn(userTextContent);
    if (assertionsVerifyMatch) {
      messageContent = assertionsVerifyMatch;
    }
    // See consentClassifier.ts: fake decisions for the MCP auto-consent
    // classifier, shared with the responses fake route.
    const consentMatch = matchConsentClassifierPayload(lastMessageText);
    if (consentMatch) {
      messageContent = consentMatch.content;
      if (consentMatch.toolName === SLOW_CONSENT_TOOL) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            req.off("close", onClose);
            resolve();
          }, 4000);
          const onClose = () => {
            clearTimeout(timer);
            resolve();
          };
          req.on("close", onClose);
        });
        if (req.destroyed) return;
      }
    }
    const isToolCall = !!(
      lastMessage && lastMessageText.includes("[call_tool=calculator_add]")
    );
    // Emit two parallel tool calls (slow first, fast second) so their results
    // land out of order. See mcp_out_of_order.spec.ts.
    const isParallelOutOfOrderToolCall = !!(
      lastMessage && lastMessageText.includes("[call_tools_out_of_order]")
    );
    let message = {
      role: "assistant",
      content: messageContent,
    } as any;

    // Non-streaming response
    if (!stream) {
      if (isToolCall) {
        const toolCallId = `call_${Date.now()}`;
        return res.json({
          id: `chatcmpl-${Date.now()}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: "fake-model",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                tool_calls: [
                  {
                    id: toolCallId,
                    type: "function",
                    function: {
                      name: "calculator_add",
                      arguments: JSON.stringify({ a: 1, b: 2 }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        });
      }
      return res.json({
        id: `chatcmpl-${Date.now()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "fake-model",
        choices: [
          {
            index: 0,
            message,
            finish_reason: "stop",
          },
        ],
      });
    }

    // Streaming response
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");

    // Large, fast updates to ONE assistant row, through the real SSE/IPC path.
    // Keep streaming long enough to exercise user scroll-away and reattachment.
    if (userTextContent.includes("[scroll-bursts]")) {
      res.write(createStreamChunk("", "assistant"));
      for (let burst = 0; burst < 80; burst++) {
        if (res.destroyed) return;
        const text = Array.from(
          { length: 12 },
          (_, line) => `Burst ${burst}, line ${line}: streaming paragraph.\n\n`,
        ).join("");
        res.write(createStreamChunk(text));
        if (await waitForDelayOrDisconnect(res, 120)) return;
      }
      res.write(createStreamChunk("Stream finished.", "assistant", true));
      res.end();
      return;
    }

    // Two parallel tool calls in a single assistant message (slow + fast).
    // The AI SDK runs the executes concurrently, so the fast tool's result
    // streams back before the slow tool's.
    if (isParallelOutOfOrderToolCall) {
      const now = Date.now();
      const mkChunk = (delta: any, finish: null | string = null) => {
        const chunk = {
          id: `chatcmpl-${now}`,
          object: "chat.completion.chunk",
          created: Math.floor(now / 1000),
          model: "fake-model",
          choices: [{ index: 0, delta, finish_reason: finish }],
        };
        return `data: ${JSON.stringify(chunk)}\n\n`;
      };

      res.write(mkChunk({ role: "assistant" }));
      res.write(
        mkChunk({
          tool_calls: [
            {
              index: 0,
              id: `call_${now}_slow`,
              type: "function",
              function: {
                name: "testing-mcp-server__slow_add",
                arguments: JSON.stringify({ a: 10, b: 20 }),
              },
            },
            {
              index: 1,
              id: `call_${now}_fast`,
              type: "function",
              function: {
                name: "testing-mcp-server__calculator_add",
                arguments: JSON.stringify({ a: 1, b: 2 }),
              },
            },
          ],
        }),
      );
      res.write(mkChunk({}, "tool_calls"));
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    // Tool call streaming (OpenAI-style)
    if (isToolCall) {
      const now = Date.now();
      const mkChunk = (delta: any, finish: null | string = null) => {
        const chunk = {
          id: `chatcmpl-${now}`,
          object: "chat.completion.chunk",
          created: Math.floor(now / 1000),
          model: "fake-model",
          choices: [
            {
              index: 0,
              delta,
              finish_reason: finish,
            },
          ],
        };
        return `data: ${JSON.stringify(chunk)}\n\n`;
      };

      // 1) Send role
      res.write(mkChunk({ role: "assistant" }));

      // 2) Send tool_calls init with id + name + empty args
      const toolCallId = `call_${now}`;
      res.write(
        mkChunk({
          tool_calls: [
            {
              index: 0,
              id: toolCallId,
              type: "function",
              function: {
                name: "testing-mcp-server__calculator_add",
                arguments: "",
              },
            },
          ],
        }),
      );

      // 3) Stream arguments gradually
      const args = JSON.stringify({ a: 1, b: 2 });
      let i = 0;
      const argBatchSize = 6;
      const argInterval = setInterval(() => {
        if (i < args.length) {
          const part = args.slice(i, i + argBatchSize);
          i += argBatchSize;
          res.write(
            mkChunk({
              tool_calls: [{ index: 0, function: { arguments: part } }],
            }),
          );
        } else {
          // 4) Finalize with finish_reason tool_calls and [DONE]
          res.write(mkChunk({}, "tool_calls"));
          res.write("data: [DONE]\n\n");
          clearInterval(argInterval);
          res.end();
        }
      }, 10);
      return;
    }

    // Check for high token usage marker to simulate near context limit
    // A native tool turn ends with a tool-result message, so preserve synthetic
    // usage requested by the most recent user message across the follow-up
    // completion. Legacy single-completion fixtures still match the same path.
    const highTokensMatch = [...messages]
      .reverse()
      .filter((message: any) => message?.role === "user")
      .map((message: any) => message?.content)
      .find(
        (content: unknown) =>
          typeof content === "string" &&
          !content.startsWith("Summarize the following chat:") &&
          /\[high-tokens=(\d+)\]/.test(content),
      )
      ?.match(/\[high-tokens=(\d+)\]/);
    const highTokensValue = highTokensMatch
      ? parseInt(highTokensMatch[1], 10)
      : null;

    // Split the message into characters to simulate streaming
    const messageChars = messageContent.split("");

    // Stream each character with a delay
    let index = 0;
    const batchSize = 32;

    // Send role first
    res.write(createStreamChunk("", "assistant"));

    const interval = setInterval(() => {
      if (index < messageChars.length) {
        // Get the next batch of characters (up to batchSize)
        const batch = messageChars.slice(index, index + batchSize).join("");
        res.write(createStreamChunk(batch));
        index += batchSize;
      } else {
        // Send the final chunk with optional usage info for high token simulation
        const usage = highTokensValue
          ? {
              prompt_tokens: highTokensValue - 100,
              completion_tokens: 100,
              total_tokens: highTokensValue,
            }
          : undefined;
        res.write(createStreamChunk("", "assistant", true, usage));
        clearInterval(interval);
        res.end();
      }
    }, 10);
  };

export function generateDump(req: Request) {
  const timestamp = Date.now();
  // The vitest chat-flow harness points FAKE_LLM_DUMP_DIR at a unique temp dir
  // so concurrent test files never share the dump folder. The standalone CLI
  // (Playwright) falls back to the historical ./generated location.
  const generatedDir = resolveDumpDir();

  // Create generated directory if it doesn't exist
  if (!fs.existsSync(generatedDir)) {
    fs.mkdirSync(generatedDir, { recursive: true });
  }

  // Include a random suffix so parallel processes writing in the same
  // millisecond cannot collide on the dump filename.
  const dumpFilePath = path.join(
    generatedDir,
    `${timestamp}-${Math.random().toString(36).slice(2, 8)}.json`,
  );

  try {
    fs.writeFileSync(
      dumpFilePath,
      JSON.stringify(
        {
          body: req.body,
          headers: { authorization: req.headers["authorization"] },
        },
        null,
        2,
      ).replace(/\r\n/g, "\n"),
      "utf-8",
    );
    console.log(`* Dumped messages to: ${dumpFilePath}`);
    return `[[dyad-dump-path=${dumpFilePath}]]`;
  } catch (error) {
    console.error(`* Error writing dump file: ${error}`);
    return `Error: Could not write dump file: ${error}`;
  }
}
