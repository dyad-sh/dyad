/**
 * Single source of truth for what a native Claude Code turn may use.
 *
 * Every Dyad tool is classified (exhaustiveness is enforced by a test against
 * TOOL_DEFINITIONS). Claude Code's own built-in tools are allowlisted: a tool
 * reaches users only after Dyad has checked that it works inside a Dyad turn
 * and keeps Dyad's guarantees. The user's own skills, plugins, MCP servers,
 * hooks and slash commands are not built-in tools and still load.
 *
 * A real-CLI test (`live_native.test.ts`) fails when the installed CLI offers
 * a built-in tool in neither list, so a new Claude Code tool becomes a
 * decision instead of reaching users unreviewed.
 */

/**
 * Built-in tools a native turn offers (`--tools`). Names an installed CLI
 * does not have are ignored by it, so one list spans CLI versions.
 */
export const NATIVE_TOOL_ALLOWLIST = [
  // Files and search. Dyad's workspace rules check their paths.
  "Read",
  "Write",
  "Edit",
  "NotebookEdit",
  "Glob",
  "Grep",
  // The shell. On Windows Claude Code runs it through Git Bash.
  "Bash",
  // Subagents (named Task or Agent depending on the CLI version). They run
  // in the foreground, so they report back within the turn.
  "Task",
  "Agent",
  // The user's own skills, and loading deferred MCP tool schemas.
  "Skill",
  "ToolSearch",
  "WebSearch",
] as const;

/**
 * Built-in tools a native turn does not offer, with what each does or why it
 * conflicts with a Dyad turn. Nothing reads this at run time: the allowlist
 * alone decides what a turn offers. It records which tools have been
 * reviewed, so the real-CLI test can spot a new one. To allow a tool, check
 * it in a real Dyad turn and move it to NATIVE_TOOL_ALLOWLIST.
 */
export const NATIVE_TOOLS_KEPT_OFF: Readonly<Record<string, string>> = {
  EnterWorktree: "moves Claude out of the app folder Dyad tracks",
  ExitWorktree: "moves Claude out of the app folder Dyad tracks",
  EnterPlanMode: "Dyad has its own Plan mode",
  ExitPlanMode: "Dyad has its own Plan mode",
  AskUserQuestion: "Dyad has its own planning questionnaire",
  TodoWrite: "Dyad has its own todo panel",
  TaskCreate: "Dyad has its own todo panel",
  TaskGet: "Dyad has its own todo panel",
  TaskUpdate: "Dyad has its own todo panel",
  TaskList: "Dyad has its own todo panel",
  TaskStop: "stops background tasks, which native turns do not run",
  CronCreate: "acts after the turn ends, when Dyad has stopped the CLI",
  CronDelete: "acts after the turn ends, when Dyad has stopped the CLI",
  CronList: "acts after the turn ends, when Dyad has stopped the CLI",
  ScheduleWakeup: "acts after the turn ends, when Dyad has stopped the CLI",
  Monitor: "watches in the background after the turn ends",
  RemoteTrigger: "runs work off this computer",
  PushNotification: "notifies outside Dyad",
  TeamCreate: "runs agent teams outside the turn",
  TeamDelete: "runs agent teams outside the turn",
  SendMessage: "messages other Claude Code sessions",
  ListAgents: "lists other Claude Code sessions",
  Workflow: "starts many agents at once outside Dyad's view",
  McpTaskCheck: "checks background MCP tasks, which native turns do not run",
  ReportFindings: "reports to Claude Code's own review screen",
  DesignSync: "syncs with a design tool outside the app",
  SendFeedback: "drafts a report for Claude Code's /feedback screen",
  SavePlugin: "uploads a Claude Code plugin to the user's claude.ai account",
  WebFetch: "Dyad's web_fetch covers it",
  MultiEdit: "Edit covers it",
  LS: "Glob covers it",
  PowerShell: "Bash covers the shell on Windows too",
  LSP: "code intelligence through the user's own language-server plugins",
};

const ALLOWED = new Set<string>(NATIVE_TOOL_ALLOWLIST);

/** File tools whose `file_path` input identifies the file they change. */
export const NATIVE_FILE_EDIT_TOOLS = new Set([
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
]);

/** File tools that read or search a path given in their input (`file_path`
 * or `path`). Grep and Glob search the working folder when no path is given. */
export const NATIVE_FILE_READ_TOOLS = new Set(["Read", "Grep", "Glob", "LS"]);

/** Tools that run arbitrary commands and may change any file. */
export const NATIVE_SHELL_TOOLS = new Set(["Bash", "PowerShell"]);

/**
 * A shell command, or a tool from an MCP server or Dyad plugin the user set up
 * (not Dyad's own tools): any may change files without saying which, so Git
 * decides. Plugins share Dyad's MCP server, as `mcp__dyad__<plugin>__<tool>`.
 */
export function mayChangeFilesUntracked(toolName: string): boolean {
  if (NATIVE_SHELL_TOOLS.has(toolName)) return true;
  if (!toolName.startsWith("mcp__")) return false;
  const dyadTool = /^mcp__dyad__(.+)$/.exec(toolName)?.[1];
  return !dyadTool || !Object.hasOwn(DYAD_TOOL_NATIVE_POLICY, dyadTool);
}

/**
 * How each Dyad tool behaves in a native turn:
 * - `native`: Claude Code's own tools replace it; it is not offered.
 * - `mcp`: still offered through Dyad's MCP server (Claude Code lacks it).
 */
export const DYAD_TOOL_NATIVE_POLICY = {
  // File operations and search → Read/Write/Edit/Glob/Grep/Bash.
  write_file: "native",
  search_replace: "native",
  copy_file: "native",
  delete_file: "native",
  rename_file: "native",
  read_file: "native",
  list_files: "native",
  grep: "native",
  code_search: "native",
  // Git inspection → Bash git. Dyad still commits at the end of the turn.
  git_status: "native",
  git_diff: "native",
  git_log: "native",
  git_show_commit: "native",
  git_show_file: "native",
  git_restore_file: "native",
  // Shell and type checks → Bash.
  run_shell: "native",
  // Child agents → Claude Code's own subagents (Task).
  explore_code: "native",
  spawn_agent: "native",
  list_agents: "native",
  wait_agents: "native",
  cancel_agent: "native",
  send_message: "native",
  followup_task: "native",
  // Code mode is not used in native turns: Dyad plugins are bridged as plain
  // tools, and Claude Code defers large tool lists with ToolSearch.
  execute_sandbox_script: "native",
  search_mcp_tools: "native",
  get_mcp_tool_schema: "native",
  // Web search → WebSearch.
  web_search: "native",
  // Everything below is Dyad-specific and stays on Dyad's MCP server.
  web_fetch: "mcp",
  web_crawl: "mcp",
  // Dyad's type check also updates the Problems panel.
  run_type_checks: "mcp",
  update_todos: "mcp",
  add_dependency: "mcp",
  execute_sql: "mcp",
  explore_chat_history: "mcp",
  search_chats: "mcp",
  read_chat: "mcp",
  get_supabase_project_info: "mcp",
  get_neon_project_info: "mcp",
  get_database_table_schema: "mcp",
  set_chat_summary: "mcp",
  add_integration: "mcp",
  enable_nitro: "mcp",
  read_logs: "mcp",
  generate_image: "mcp",
  run_pre_commit: "mcp",
  run_build: "mcp",
  run_tests: "mcp",
  generate_test_assertions: "mcp",
  restart_app: "mcp",
  reinstall_and_restart_app: "mcp",
  read_guide: "mcp",
  suggest_plugin: "mcp",
  planning_questionnaire: "mcp",
  write_plan: "mcp",
  exit_plan: "mcp",
  write_app_blueprint: "mcp",
} as const satisfies Record<string, "native" | "mcp">;

export type DyadToolNativePolicy = keyof typeof DYAD_TOOL_NATIVE_POLICY;

/** Dyad tools offered in native turns that call Dyad's AI service, so they
 * spend the user's Dyad credits rather than their Claude subscription. Kept
 * in step with each tool's `usesEngineEndpoint` by a test. */
export const DYAD_CREDIT_TOOLS = new Set([
  "web_fetch",
  "web_crawl",
  "explore_chat_history",
  "generate_image",
]);

/** Dyad MCP tools whose effects depend on the current files, so pending
 * file side effects (e.g. Supabase function deploys) must be scheduled before
 * they run. */
export const WORKSPACE_DEPENDENT_DYAD_TOOLS = new Set([
  "execute_sql",
  "run_build",
  "run_tests",
  "run_pre_commit",
  "restart_app",
  "reinstall_and_restart_app",
  "add_dependency",
  "add_integration",
  "enable_nitro",
]);

/**
 * Whether a Dyad tool (or a third-party MCP tool registered alongside them)
 * stays on Dyad's MCP server in a native turn. Unknown names are the app's
 * Dyad plugin tools, which always stay on the bridge so the app's plugin
 * configuration and per-tool approvals apply.
 */
export function keepsDyadMcpTool(name: string): boolean {
  const policy = (DYAD_TOOL_NATIVE_POLICY as Record<string, string>)[name];
  return policy === undefined || policy === "mcp";
}

/** Built-ins every native turn needs. A shell tool must also be present. */
const REQUIRED_NATIVE_TOOLS = ["Read", "Write", "Edit"];

/** A protocol control the CLI may always offer; it is not a capability. */
const ALWAYS_OFFERED = new Set(["EndConversation"]);

/** Whether a built-in tool name has been reviewed (allowed or kept off). */
export function isReviewedNativeTool(name: string): boolean {
  return (
    ALLOWED.has(name) ||
    ALWAYS_OFFERED.has(name) ||
    name in NATIVE_TOOLS_KEPT_OFF
  );
}

/**
 * Validate the CLI's reported inventory for a native turn. MCP tools (Dyad's
 * and the user's own) are fine; any other tool must be on the allowlist.
 */
export function validateNativeInventory(
  tools: unknown,
  mcpServers: unknown,
  dyadToolNames: readonly string[],
): string | undefined {
  if (!Array.isArray(tools) || tools.some((t) => typeof t !== "string"))
    return "Claude Code reported an invalid tool inventory";
  const names = tools as string[];
  const unexpected = names.filter(
    (name) =>
      !name.startsWith("mcp__") &&
      !ALLOWED.has(name) &&
      !ALWAYS_OFFERED.has(name),
  );
  if (unexpected.length)
    return `Claude Code offered tools Dyad has not allowed: ${unexpected.join(", ")}`;
  const missing = REQUIRED_NATIVE_TOOLS.filter((name) => !names.includes(name));
  if (!names.some((name) => NATIVE_SHELL_TOOLS.has(name))) missing.push("Bash");
  if (missing.length)
    return `Claude Code is missing required tools: ${missing.join(", ")}`;
  const missingDyad = dyadToolNames.filter((name) => !names.includes(name));
  if (missingDyad.length)
    return `Claude Code did not load Dyad's tools: ${missingDyad.join(", ")}`;
  const dyad = Array.isArray(mcpServers)
    ? mcpServers.find(
        (server) =>
          server && typeof server === "object" && server.name === "dyad",
      )
    : undefined;
  if (!dyad || dyad.status !== "connected")
    return "Claude Code could not connect to Dyad's tool server";
  return undefined;
}
