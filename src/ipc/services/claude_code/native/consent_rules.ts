import type { AgentToolConsent } from "@/lib/schemas";

/**
 * Dyad's saved tool approvals (Settings › Agent tools) applied to Claude
 * Code's own tools in a native turn. Each Claude Code tool follows the Dyad
 * tool that does the same job, so "never run shell" also stops Bash, and
 * "ask before editing files" also covers Edit.
 *
 * Only the user's own choices apply. A Dyad tool's default reflects how Dyad
 * runs it (Dyad's web search asks because it spends Dyad credits), and
 * Claude Code's auto mode already decides what needs a human otherwise.
 */
export const NATIVE_TOOL_CONSENT_SOURCE: Readonly<Record<string, string>> = {
  Bash: "run_shell",
  PowerShell: "run_shell",
  Write: "write_file",
  NotebookEdit: "write_file",
  Edit: "search_replace",
  MultiEdit: "search_replace",
  WebSearch: "web_search",
  WebFetch: "web_fetch",
  Read: "read_file",
  Grep: "grep",
  Glob: "list_files",
  LS: "list_files",
  Task: "spawn_agent",
  Agent: "spawn_agent",
};

export type NativeConsentDecision =
  | { kind: "allow" }
  | { kind: "deny"; reason: string }
  | { kind: "ask"; dyadTool: string };

/** What the user's saved Dyad approval says about a Claude Code tool call. */
export function nativeToolConsent(
  toolName: string,
  storedConsents: Readonly<Record<string, AgentToolConsent | undefined>>,
): NativeConsentDecision {
  const dyadTool = NATIVE_TOOL_CONSENT_SOURCE[toolName];
  const consent = dyadTool ? storedConsents[dyadTool] : undefined;
  if (!dyadTool || !consent || consent === "always") return { kind: "allow" };
  if (consent === "never")
    return {
      kind: "deny",
      reason: `The user turned off ${dyadTool} in Dyad's settings, which also covers Claude Code's ${toolName} tool. Do not try to do the same thing another way; tell the user what you would have run and why.`,
    };
  return { kind: "ask", dyadTool };
}
