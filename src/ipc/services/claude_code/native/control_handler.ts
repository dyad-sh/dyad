import { z } from "zod";
import { isDyadError } from "@/errors/dyad_error";
import { readSettings } from "@/main/settings";
import type { AgentContext } from "@/pro/main/ipc/handlers/local_agent/tools/types";
import {
  rememberUserInputSubscriber,
  userInputRegistry,
} from "@/user_input/main";
import type { CliControlRequest } from "../runtime";
import type { NativeMutationTracker } from "./mutation_tracker";
import {
  nativeToolRefusal,
  type NativeWorkspaceContext,
} from "./workspace_rules";
import { readsAttachment } from "./attachments";
import { nativeToolConsent } from "./consent_rules";
import type { NativeShellLocks } from "./shell_locks";
import {
  NATIVE_FILE_EDIT_TOOLS,
  NATIVE_SHELL_TOOLS,
  mayChangeFilesUntracked,
} from "./tool_policy";

/** Hook callback ids Dyad registers in `initialize`. */
export const NATIVE_HOOK_IDS = {
  PreToolUse: ["dyad-pre-tool"],
  PostToolUse: ["dyad-post-tool"],
  /** A failed tool, such as Bash exiting non-zero, may still have changed
   * files. */
  PostToolUseFailure: ["dyad-post-tool-failure"],
} as const;

const CanUseToolSchema = z.object({
  subtype: z.literal("can_use_tool"),
  tool_name: z.string(),
  input: z.record(z.string(), z.unknown()).default({}),
  tool_use_id: z.string().optional(),
  decision_reason: z.string().optional(),
  blocked_path: z.string().optional(),
});

const HookCallbackSchema = z.object({
  subtype: z.literal("hook_callback"),
  callback_id: z.string(),
  tool_use_id: z.string().optional(),
  input: z
    .object({
      hook_event_name: z.string().optional(),
      tool_name: z.string().optional(),
      tool_input: z.record(z.string(), z.unknown()).optional(),
    })
    .passthrough()
    .default({}),
});

const MAX_PREVIEW_CHARS = 4_000;

function preview(toolName: string, input: Record<string, unknown>): string {
  const command = typeof input.command === "string" ? input.command : "";
  const file =
    typeof input.file_path === "string"
      ? input.file_path
      : typeof input.notebook_path === "string"
        ? input.notebook_path
        : "";
  const body = command || file || JSON.stringify(input, null, 2);
  const description =
    typeof input.description === "string" ? `\n\n${input.description}` : "";
  return `${toolName}: ${body}${description}`.slice(0, MAX_PREVIEW_CHARS);
}

/**
 * Answers the CLI's control requests for a native turn.
 *
 * - `can_use_tool`: anything auto mode wants a human to approve is shown on
 *   Dyad's approval card. "Always" is not offered: Dyad cannot show or revoke
 *   a saved approval for a Claude Code tool in Settings.
 * - `hook_callback`: Dyad's PreToolUse workspace rules (`workspace_rules.ts`)
 *   and saved tool approvals (`consent_rules.ts`), and PostToolUse change
 *   tracking.
 *
 * A saved "ask" makes the hook answer `ask`; the CLI then sends the call as
 * a `can_use_tool` request, which has no time limit, and Dyad shows its
 * own approval card for the Dyad tool, where "Always" is saved as usual.
 *
 * Bash holds `run_shell`'s coordination claims while it runs
 * (`shell_locks.ts`), but never while a person is deciding.
 */
export function createNativeControlHandler({
  ctx,
  workspace,
  mutations,
  shellLocks,
}: {
  ctx: AgentContext;
  workspace: NativeWorkspaceContext;
  mutations: NativeMutationTracker;
  shellLocks?: NativeShellLocks;
}) {
  const consentNeeded = new Map<string, string>();
  const storedConsents = () => readSettings().agentToolConsents ?? {};
  /** Take the shell claims for a command; returns why it cannot run. */
  const holdShell = async (
    toolName: string,
    toolUseId: string | undefined,
    signal: AbortSignal,
  ): Promise<string | undefined> => {
    if (!shellLocks || !toolUseId || !NATIVE_SHELL_TOOLS.has(toolName))
      return undefined;
    try {
      await shellLocks.hold(toolUseId, signal);
      return undefined;
    } catch (error) {
      if (signal.aborted) throw error;
      return isDyadError(error)
        ? error.message
        : "Dyad could not start this command right now. Try again.";
    }
  };
  return async (
    request: CliControlRequest,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    if (request.subtype === "can_use_tool") {
      const parsed = CanUseToolSchema.parse(request);
      // Nothing waits on a command while a person decides about it.
      if (parsed.tool_use_id) shellLocks?.pause(parsed.tool_use_id);
      const allowAfterClaims = async () => {
        // The path or the app may have changed while the user decided.
        const stale = await nativeToolRefusal(
          workspace,
          parsed.tool_name,
          parsed.input,
        );
        if (stale) return { behavior: "deny", message: stale };
        const refused = await holdShell(
          parsed.tool_name,
          parsed.tool_use_id,
          signal,
        );
        return refused
          ? { behavior: "deny", message: refused }
          : { behavior: "allow", updatedInput: parsed.input };
      };
      const dyadTool = parsed.tool_use_id
        ? consentNeeded.get(parsed.tool_use_id)
        : undefined;
      if (dyadTool) {
        consentNeeded.delete(parsed.tool_use_id!);
        // The setting may have changed while the call waited.
        const decision = nativeToolConsent(parsed.tool_name, storedConsents());
        const approved =
          decision.kind === "allow" ||
          (decision.kind === "ask" &&
            (await ctx.requireConsent({
              toolName: dyadTool,
              toolDescription: `Claude Code wants to use its ${parsed.tool_name} tool, which follows your setting for ${dyadTool}.`,
              inputPreview: preview(parsed.tool_name, parsed.input),
              abortSignal: signal,
            })));
        return approved
          ? allowAfterClaims()
          : {
              behavior: "deny",
              message:
                decision.kind === "deny"
                  ? decision.reason
                  : "The user declined this action in Dyad.",
            };
      }
      rememberUserInputSubscriber(ctx.event.sender);
      const requestId = userInputRegistry.request({
        kind: "agent-consent",
        allowAlways: false,
        chatId: ctx.chatId,
        toolName: `Claude Code: ${parsed.tool_name}`,
        toolDescription:
          parsed.decision_reason ??
          "Claude Code's auto mode asked for approval before running this.",
        inputPreview: preview(parsed.tool_name, parsed.input),
        classifier: "none",
      });
      const response = await userInputRegistry.park(requestId, signal);
      const approved =
        response?.kind === "agent-consent" && response.decision !== "decline";
      return approved
        ? allowAfterClaims()
        : {
            behavior: "deny",
            message: "The user declined this action in Dyad.",
          };
    }
    if (request.subtype === "hook_callback") {
      const parsed = HookCallbackSchema.parse(request);
      const toolName = parsed.input.tool_name ?? "";
      const input = parsed.input.tool_input ?? {};
      if (parsed.callback_id === NATIVE_HOOK_IDS.PreToolUse[0]) {
        // The saved approval comes first, as for Dyad's own tools: a read
        // rule's answer can carry file contents (a redacted .env). After an
        // approval card, the rules run again before the tool does.
        const consent = nativeToolConsent(toolName, storedConsents());
        if (consent.kind === "deny")
          return {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: consent.reason,
            },
          };
        if (consent.kind === "ask") {
          // Edits and commands Dyad would refuse are refused before the
          // approval card. Their refusals never contain file contents.
          if (
            NATIVE_FILE_EDIT_TOOLS.has(toolName) ||
            NATIVE_SHELL_TOOLS.has(toolName)
          ) {
            const reason = await nativeToolRefusal(workspace, toolName, input);
            if (reason)
              return {
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: "deny",
                  permissionDecisionReason: reason,
                },
              };
          }
          // Without an id the call still asks, on the generic approval card.
          if (parsed.tool_use_id)
            consentNeeded.set(parsed.tool_use_id, consent.dyadTool);
          return {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "ask",
              permissionDecisionReason: `The user's Dyad settings ask before ${consent.dyadTool}.`,
            },
          };
        }
        const reason = await nativeToolRefusal(workspace, toolName, input);
        if (reason)
          return {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: reason,
            },
          };
        const refused = await holdShell(toolName, parsed.tool_use_id, signal);
        if (refused)
          return {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: refused,
            },
          };
        return {};
      }
      if (parsed.callback_id === NATIVE_HOOK_IDS.PostToolUse[0]) {
        // The command is done; checking Git and deploying need no claims, and
        // a deploy takes its own.
        if (parsed.tool_use_id) shellLocks?.release(parsed.tool_use_id);
        if (readsAttachment(ctx.appPath, toolName, input))
          ctx.onAttachmentAccess?.();
        // Git decides what changed; deploy results go back to Claude.
        const note = await mutations.afterTool(toolName, input, { signal });
        return note
          ? {
              hookSpecificOutput: {
                hookEventName: "PostToolUse",
                additionalContext: note,
              },
            }
          : {};
      }
      if (parsed.callback_id === NATIVE_HOOK_IDS.PostToolUseFailure[0]) {
        if (parsed.tool_use_id) shellLocks?.release(parsed.tool_use_id);
        // A failed edit changed nothing; a failed command may have.
        if (!mayChangeFilesUntracked(toolName)) return {};
        const note = await mutations.afterTool(toolName, input, {
          failed: true,
          signal,
        });
        return note
          ? {
              hookSpecificOutput: {
                hookEventName: "PostToolUseFailure",
                additionalContext: note,
              },
            }
          : {};
      }
      return {};
    }
    throw new Error(`Unsupported control request: ${request.subtype}`);
  };
}
