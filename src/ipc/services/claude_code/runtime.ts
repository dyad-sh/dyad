import { spawn, execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { homedir, tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { access, mkdtemp, readFile, rm, stat, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import {
  claudeUsageGeneration,
  recordClaudeUsageLimits,
  setClaudeUsageAccount,
} from "./usage_limits";
import treeKill from "tree-kill";
import { shellEnvironment } from "@/pro/main/ipc/handlers/local_agent/tools/shell_process";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import { safeGithubOpsErrorMessage } from "@/ipc/services/github_ops_safe_error";
import { killProcessTreeSync } from "@/ipc/utils/kill_process_tree_sync";
import {
  ClaudeCodeModelsSchema,
  type ClaudeCodeModel,
} from "@/shared/claude_code_models";
import { isClaudeVersionAtLeast } from "@/shared/claude_code_cli";
import { findCheckoutRootSync, resolveGitDirSync } from "@/ipc/utils/git_dir";

const execFileAsync = promisify(execFile);
const running = new Set<ChildProcess>();
const MAX_CLI_DIAGNOSTIC_LENGTH = 4_000;

export function safeClaudeDiagnostic(raw: string): string | undefined {
  // The shared redactor treats "OAuth token: another..." as a secret assignment
  // and /login as a private path. Sanitize around only these fixed CLI phrases
  // so a later path on the same line cannot consume the guidance before it.
  const bounded = raw.slice(0, MAX_CLI_DIAGNOSTIC_LENGTH);
  const fixedGuidance =
    /OAuth token: another Claude Code process is refreshing it or exited mid-refresh\.|(?<![\w/\\.-])\/login(?![\w/\\-]|\.[\w])/g;
  const sanitizePart = (part: string) => {
    const leading = part.match(/^\s*/)?.[0] ?? "";
    const trailing = part.match(/\s*$/)?.[0] ?? "";
    const core = part.trim();
    if (!core) return part;
    return leading + safeGithubOpsErrorMessage(new Error(core), "") + trailing;
  };
  let restored = "";
  let offset = 0;
  for (const match of bounded.matchAll(fixedGuidance)) {
    restored += sanitizePart(bounded.slice(offset, match.index)) + match[0];
    offset = match.index + match[0].length;
  }
  restored += sanitizePart(bounded.slice(offset));
  restored = restored.trim();
  if (!restored) return undefined;
  const maxLength = MAX_CLI_DIAGNOSTIC_LENGTH - "Claude Code: ".length;
  return restored.length <= maxLength
    ? restored
    : `${restored.slice(0, maxLength - 14)}… [truncated]`;
}

/** The user's own Claude Code preferences that may be set in their shell:
 * opt-outs, a second config directory and the Git Bash location on Windows.
 * Dropping them would silently re-enable telemetry or auto-update, or make
 * the CLI miss its config, inside Dyad. */
const CLAUDE_USER_PREFERENCE_VARS = [
  "DISABLE_TELEMETRY",
  "DISABLE_ERROR_REPORTING",
  "DISABLE_AUTOUPDATER",
  "DO_NOT_TRACK",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_GIT_BASH_PATH",
];

// No provider keys, proxy overrides, credential helpers or inherited Claude
// switches. Authentication stays inside the official CLI and OS keychain.
export function claudeEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    [
      "HOME",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
      "PATH",
      "SystemRoot",
      "WINDIR",
      "TEMP",
      "TMP",
      "TMPDIR",
      "LANG",
      "LC_ALL",
      "USER",
      "LOGNAME",
      ...CLAUDE_USER_PREFERENCE_VARS,
    ]
      .flatMap(
        (key): Array<[string, string | undefined]> =>
          source[key] === undefined ? [] : [[key, source[key]]],
      )
      .concat(
        Object.entries(source).filter(([key]) =>
          key.toUpperCase().startsWith("CLAUDE_CODE_DISABLE_"),
        ),
      ),
  );
}

/** Repository-local Git config that can launch a process on a read-only
 * command (`git status` runs `core.fsmonitor`). Applied as `GIT_CONFIG_*`
 * entries, which override every config file, so every Git call Claude makes
 * from Bash is covered, not just the ones a hook can recognize. */
const NATIVE_GIT_CONFIG_OVERRIDES: ReadonlyArray<[string, string]> = [
  ["core.fsmonitor", "false"],
];

/**
 * Environment for a native turn's CLI, which Bash commands inherit. It
 * follows `run_shell`'s policy: the user's shell configuration stays
 * (proxies, CA certificates, SSH agent, toolchain managers, Windows shell
 * variables), while Dyad secrets, provider keys and startup injection are
 * removed. Claude credentials and the parent's Claude Code session markers
 * are removed too, so the CLI always uses its own signed-in account.
 */
export function nativeClaudeEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const keepClaude = new Set(CLAUDE_USER_PREFERENCE_VARS);
  const env = Object.fromEntries(
    Object.entries(shellEnvironment(source)).filter(([key]) => {
      const normalized = key.toUpperCase();
      if (normalized.startsWith("ANTHROPIC_")) return false;
      if (keepClaude.has(normalized)) return true;
      if (normalized.startsWith("CLAUDE_CODE_DISABLE_")) return true;
      return normalized !== "CLAUDECODE" && !normalized.startsWith("CLAUDE_");
    }),
  );
  const existing = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
  let count = Number.isFinite(existing) && existing > 0 ? existing : 0;
  for (const [key, value] of NATIVE_GIT_CONFIG_OVERRIDES) {
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count}`] = value;
    count++;
  }
  env.GIT_CONFIG_COUNT = String(count);
  // A native turn ends when Claude's reply does, and Dyad then stops the CLI.
  // Background subagents and Bash tasks would be killed before reporting
  // back, so Claude Code runs them in the foreground instead.
  env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
  return env;
}

export async function findClaudeExecutable(): Promise<string> {
  const binary = process.platform === "win32" ? "claude.exe" : "claude";
  const candidates = [
    path.join(homedir(), ".local", "bin", binary),
    ...(process.env.PATH ?? "")
      .split(path.delimiter)
      .filter(Boolean)
      .map((dir) => path.join(dir, binary)),
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* try next native binary */
    }
  }
  throw new DyadError(
    "Install the official Claude Code native CLI, then run claude auth login in your terminal.",
    DyadErrorKind.Precondition,
  );
}

/** Built-in tools a native turn cannot work without. A rule on Edit covers
 * every file-editing tool and a rule on Read every file-reading one. */
const NATIVE_REQUIRED_RULE_TOOLS = new Set(["Read", "Write", "Edit", "Bash"]);

/** An environment variable, matched case-insensitively on Windows. */
function envValue(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== "win32") return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/** Claude Code's own config folder: settings, skills, plugins and saved
 * sessions. */
export function claudeConfigDir(
  env: NodeJS.ProcessEnv = nativeClaudeEnvironment(),
  platform = process.platform,
): string {
  return (
    envValue(env, "CLAUDE_CONFIG_DIR", platform) ||
    path.join(homedir(), ".claude")
  );
}

/** Claude Code settings files that apply to every project: the user's own
 * and the machine's managed settings. A native turn never loads an app's
 * project settings. */
function claudeUserSettingsFiles(
  env: NodeJS.ProcessEnv,
  platform = process.platform,
): string[] {
  const configDir = claudeConfigDir(env, platform);
  const managed =
    platform === "darwin"
      ? ["/Library/Application Support/ClaudeCode/managed-settings.json"]
      : platform === "win32"
        ? [
            path.join(
              envValue(env, "PROGRAMFILES", platform) ?? "C:\\Program Files",
              "ClaudeCode",
              "managed-settings.json",
            ),
            path.join(
              envValue(env, "PROGRAMDATA", platform) ?? "C:\\ProgramData",
              "ClaudeCode",
              "managed-settings.json",
            ),
          ]
        : ["/etc/claude-code/managed-settings.json"];
  return [path.join(configDir, "settings.json"), ...managed];
}

/** The tool a whole-tool permission rule names (`Bash`, `Edit(*)`), or
 * undefined for a narrower rule such as `Bash(rm:*)`. */
export function wholeToolRule(rule: string): string | undefined {
  const match = /^\s*([A-Za-z]+)\s*(?:\(\s*(\*{0,2})\s*\))?\s*$/.exec(rule);
  return match?.[1];
}

/**
 * Built-in tools a native turn needs that the user's own Claude Code settings
 * deny outright. Claude Code then leaves them out of the turn, so Dyad runs
 * it with its own tools instead of starting a turn that cannot work.
 */
export async function nativeToolsDeniedByClaudeSettings(
  // The same environment the CLI gets, so CLAUDE_CONFIG_DIR matches.
  env: NodeJS.ProcessEnv = nativeClaudeEnvironment(),
  platform = process.platform,
): Promise<string[]> {
  const denied = new Set<string>();
  for (const file of claudeUserSettingsFiles(env, platform)) {
    let settings: unknown;
    try {
      settings = JSON.parse(await readFile(file, "utf8"));
    } catch {
      continue;
    }
    const rules = (settings as { permissions?: { deny?: unknown } })
      ?.permissions?.deny;
    if (!Array.isArray(rules)) continue;
    for (const rule of rules) {
      const tool = typeof rule === "string" ? wholeToolRule(rule) : undefined;
      if (tool && NATIVE_REQUIRED_RULE_TOOLS.has(tool)) denied.add(tool);
    }
  }
  return [...denied];
}

/** How long the CLI waits for a Dyad hook: a PostToolUse hook may deploy
 * Supabase functions, which can take minutes. */
export const NATIVE_HOOK_TIMEOUT_SECONDS = 600;
/** Generous, since a cold start can be slow on Windows or with antivirus. */
const HOOK_CONFIRMATION_TIMEOUT_MS = 60_000;

/** Oldest CLI verified with native tools and session continuity
 * (`--permission-prompt-tool stdio` with SDK hooks, `--system-prompt-snapshot`).
 * Agent turns on an older CLI fall back to Dyad's tools with a warning. */
export const NATIVE_HARNESS_MIN_VERSION = "2.1.325";

function compareVersions(a: string, b: string): number | undefined {
  const parse = (v: string) =>
    /^(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number);
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return undefined;
  for (let i = 0; i < 3; i++)
    if (left[i] !== right[i]) return left[i] - right[i];
  return 0;
}

export function isNativeHarnessVersionSupported(
  version: string | null | undefined,
): boolean {
  const order = version
    ? compareVersions(version, NATIVE_HARNESS_MIN_VERSION)
    : undefined;
  return order !== undefined && order >= 0;
}

export function isClaudeVersionSupported(version: string): boolean {
  return isClaudeVersionAtLeast(version, "2.1.259");
}

let statusCache:
  | { value: Awaited<ReturnType<typeof probeClaudeStatus>>; expires: number }
  | undefined;
let statusFlight:
  | Promise<Awaited<ReturnType<typeof probeClaudeStatus>>>
  | undefined;
export function claudeStatus(options?: { force?: boolean }) {
  if (options?.force) statusCache = undefined;
  if (statusFlight) return statusFlight;
  if (statusCache && statusCache.expires > Date.now())
    return Promise.resolve(statusCache.value);
  statusFlight = probeClaudeStatus()
    .then((value) => {
      statusCache = {
        value,
        expires: Date.now() + (value.connected ? 30_000 : 5_000),
      };
      return value;
    })
    .finally(() => {
      statusFlight = undefined;
    });
  return statusFlight;
}
async function probeClaudeStatus() {
  let installed = false;
  let version: string | null = null;
  let compatible = false;
  try {
    const executable = await findClaudeExecutable();
    installed = true;
    const options = {
      env: claudeEnvironment(),
      timeout: 10_000,
      maxBuffer: 64_000,
      windowsHide: true,
    };
    const { stdout: versionText } = await execFileAsync(
      executable,
      ["--version"],
      options,
    );
    version = versionText.match(/\d+\.\d+\.\d+/)?.[0] ?? "unknown";
    compatible = isClaudeVersionSupported(version);
    const { stdout } = await execFileAsync(
      executable,
      ["auth", "status"],
      options,
    );
    const auth = z
      .object({
        loggedIn: z.boolean(),
        authMethod: z.string().optional(),
        subscriptionType: z.string().nullable().optional(),
        email: z.string().nullable().optional(),
        orgId: z.string().nullable().optional(),
      })
      .parse(JSON.parse(stdout));
    // Only a Claude subscription for now: any other sign-in is billed per
    // token, and Dyad does not show that yet.
    const connected = auth.loggedIn && auth.authMethod === "claude.ai";
    setClaudeUsageAccount(
      connected ? JSON.stringify([auth.email, auth.orgId]) : null,
    );
    return {
      installed: true,
      connected,
      compatible,
      version,
      detail: !compatible
        ? "Claude Code 2.1.259 or later is required. Update the official CLI. Dyad validates the restricted tool inventory on every turn."
        : connected
          ? "Signed in through the official Claude Code CLI."
          : auth.loggedIn
            ? "Claude Code is signed in, but not with a Claude subscription, which Dyad needs for now. Run claude auth login in your terminal and sign in with your Claude subscription. If this message stays, remove the API key or cloud provider from your Claude Code settings."
            : "Run claude auth login in your terminal to use your subscription.",
    };
  } catch {
    setClaudeUsageAccount(null);
    return {
      installed,
      connected: false,
      compatible,
      version,
      detail: installed
        ? "Claude Code is installed, but its status could not be checked. Run claude auth status in your terminal and reconnect with claude auth login if needed."
        : "Install Claude Code from code.claude.com, then run claude auth login in your terminal. Dyad never collects subscription credentials.",
    };
  }
}

/** Read the same initialization catalog used by the SDK's supportedModels().
 * No user message is sent, so discovery never starts an inference turn. */
let modelsFlight: Promise<ClaudeCodeModel[]> | undefined;
export function listClaudeModels(): Promise<ClaudeCodeModel[]> {
  modelsFlight ??= probeClaudeModels().finally(() => {
    modelsFlight = undefined;
  });
  return modelsFlight;
}
async function probeClaudeModels(): Promise<ClaudeCodeModel[]> {
  return probeClaudeInitialize({
    args: [
      "-p",
      "--restricted",
      "--disable-slash-commands",
      "--no-chrome",
      "--strict-mcp-config",
      "--mcp-config",
      JSON.stringify({ mcpServers: {} }),
      "--settings",
      JSON.stringify({
        disableAllHooks: true,
        enabledPlugins: {},
        autoMemoryEnabled: false,
      }),
      "--tools",
      "",
      "--no-session-persistence",
    ],
    env: claudeEnvironment(),
    failure:
      "Could not load Claude Code models. Refresh the connection and try again.",
    // Parse explicitly: never return the rest of the initialization response.
    parse: (response) => ClaudeCodeModelsSchema.parse(response?.models),
  });
}

const ClaudeCommandsSchema = z
  .array(
    z.object({
      name: z.string().min(1).max(200),
      description: z.string().max(2_000).catch(""),
      argumentHint: z.string().max(500).catch(""),
    }),
  )
  .max(1_000);
export type ClaudeCodeCommand = z.infer<typeof ClaudeCommandsSchema>[number];

/** The slash commands a native turn offers: Claude Code's built-ins plus the
 * user's own commands, skills and plugins (never the app folder's). Read
 * from the initialization response, so no inference turn starts. */
let commandsFlight: Promise<ClaudeCodeCommand[]> | undefined;
let commandsCache: { at: number; commands: ClaudeCodeCommand[] } | undefined;
const COMMANDS_CACHE_MS = 60_000;
export function listClaudeCommands(): Promise<ClaudeCodeCommand[]> {
  if (commandsCache && Date.now() - commandsCache.at < COMMANDS_CACHE_MS)
    return Promise.resolve(commandsCache.commands);
  commandsFlight ??= probeClaudeCommands()
    .then((commands) => {
      commandsCache = { at: Date.now(), commands };
      return commands;
    })
    .finally(() => {
      commandsFlight = undefined;
    });
  return commandsFlight;
}
async function probeClaudeCommands(): Promise<ClaudeCodeCommand[]> {
  return probeClaudeInitialize({
    args: [
      "-p",
      "--no-chrome",
      "--strict-mcp-config",
      "--mcp-config",
      JSON.stringify({ mcpServers: {} }),
      // The same sources as a native turn, so the same commands load. A
      // probe never runs the user's hooks.
      "--setting-sources",
      "user",
      "--settings",
      JSON.stringify({ disableAllHooks: true, autoMemoryEnabled: false }),
      "--tools",
      "",
      "--no-session-persistence",
    ],
    env: nativeClaudeEnvironment(),
    failure: "Could not load Claude Code commands.",
    parse: (response) => ClaudeCommandsSchema.parse(response?.commands),
  });
}

/**
 * Start a disposable CLI, send only `initialize`, and parse its response.
 * No user message is sent, so no inference turn starts.
 */
async function probeClaudeInitialize<T>({
  args,
  env,
  failure: failureMessage,
  parse,
}: {
  args: string[];
  env: NodeJS.ProcessEnv;
  failure: string;
  parse: (response: Record<string, any> | undefined) => T;
}): Promise<T> {
  const executable = await findClaudeExecutable();
  const cwd = await mkdtemp(path.join(tmpdir(), "dyad-claude-probe-"));
  try {
    return await new Promise<T>((resolve, reject) => {
      const requestId = randomUUID();
      const child = spawn(
        executable,
        [
          ...args,
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--verbose",
        ],
        {
          cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          detached: process.platform !== "win32",
        },
      );
      running.add(child);
      const decoder = new StringDecoder("utf8");
      let buffer = "";
      let bytes = 0;
      let parsed: { value: T } | undefined;
      let failure: DyadError | undefined;
      let closed = false;
      const fail = () => {
        failure ??= new DyadError(failureMessage, DyadErrorKind.External);
        if (!closed) stopClaudeProcess(child);
      };
      const timeout = setTimeout(fail, 10_000);
      const consume = (line: string) => {
        if (!line.trim() || parsed || failure) return;
        try {
          const event = JSON.parse(line);
          if (
            event.type !== "control_response" ||
            event.response?.request_id !== requestId
          )
            return;
          if (event.response.subtype !== "success") {
            fail();
            return;
          }
          parsed = { value: parse(event.response.response) };
          // The disposable probe has no conversation or pending tools to finish.
          if (!closed) stopClaudeProcess(child);
        } catch {
          fail();
        }
      };
      child.stdout.on("data", (data: Buffer) => {
        if (parsed || failure) return;
        bytes += data.length;
        if (bytes > 1024 * 1024) {
          fail();
          return;
        }
        buffer += decoder.write(data);
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          consume(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
        }
      });
      // Do not expose CLI diagnostics or account information to logs/telemetry.
      child.stderr.resume();
      child.stdin.on("error", () => {
        if (!parsed) fail();
      });
      child.once("error", fail);
      child.once("close", () => {
        closed = true;
        clearTimeout(timeout);
        running.delete(child);
        consume(buffer + decoder.end());
        if (parsed && !failure) resolve(parsed.value);
        else {
          fail();
          reject(failure);
        }
      });
      child.stdin.write(
        JSON.stringify({
          type: "control_request",
          request_id: requestId,
          request: { subtype: "initialize" },
        }) + "\n",
      );
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export type CliEvent = Record<string, any>;

/** A control request the CLI sends to the host (`can_use_tool`,
 * `hook_callback`, …). The handler's return value becomes the success
 * response; a thrown error becomes an error response. */
export interface CliControlRequest {
  subtype: string;
  [key: string]: unknown;
}

/** Options that turn a Claude Code turn into a native-tools turn. */
export interface NativeTurnOptions {
  /** Claude Code's built-in tools offered in this turn (`--tools`). Names
   * the installed CLI does not have are ignored by it. */
  allowedTools: string[];
  permissionMode: "auto" | "default";
  /** Dyad context appended to Claude Code's own system prompt. */
  appendSystemPromptPath: string;
  /** Hook callback ids registered through `initialize`, by hook event. */
  hooks: Record<string, string[]>;
  /** Seconds the CLI waits for each Dyad hook answer. */
  hookTimeoutSeconds?: number;
  /** How long Dyad waits for the CLI to confirm its hooks. */
  hookConfirmationTimeoutMs?: number;
  /** Extra readable folders (referenced apps). Dyad's PreToolUse guard still
   * blocks file-tool edits inside other Dyad apps. */
  addDirs?: string[];
  /** Runs Windows stop cleanup while no Dyad Git operation is running in
   * the turn's repository, so only a killed command's lock is removed. */
  withRepositoryClaim?: <T>(run: () => Promise<T>) => Promise<T>;
}

export interface BackendTurn {
  cwd: string;
  prompt: string;
  content?: Array<Record<string, unknown>>;
  model: string;
  sessionId: string;
  resume: boolean;
  /** Render the system prompt on every request instead of freezing it for
   * the session, so one session can serve turns with different prompts. */
  freshSystemPrompt?: boolean;

  signal: AbortSignal;
  mcpConfigPath: string;
  /** Exact host-owned tool inventory. No native operational tools. */
  dyadTools?: string[];
  systemPromptPath?: string;
  maxTurns?: number;
  native?: NativeTurnOptions;
  onEvent(event: CliEvent): Promise<void | "interrupt">;
  /** Answers control requests from the CLI. Runs concurrently with event
   * handling, so a long human decision cannot stall the event stream. */
  onControlRequest?(
    request: CliControlRequest,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>>;
  /** Test seam: run a different executable (e.g. node + fake CLI script). */
  command?: { executable: string; args: string[] };
}

/** How long a native turn's CLI may keep running after its `result` before
 * Dyad stops its process group. Background Bash tasks keep the CLI alive. */
export const NATIVE_RESULT_EXIT_GRACE_MS = 1_500;

/** How long a stopped native turn's CLI gets on Windows to end its own
 * commands and exit before Dyad kills it. */
const WINDOWS_INTERRUPT_GRACE_MS = 3_000;

/** Aborted when Dyad quits on Windows; stops every native turn. */
const nativeShutdown = new AbortController();
const runningNative = new Set<ChildProcess>();

export function claudeArguments(
  turn: Omit<BackendTurn, "onEvent" | "signal">,
): string[] {
  const session = [turn.resume ? "--resume" : "--session-id", turn.sessionId];
  const stream = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
  ];
  const snapshot = turn.freshSystemPrompt
    ? ["--system-prompt-snapshot", "off"]
    : [];
  if (turn.native) {
    // The user's own Claude Code setup loads (settings, skills, plugins, hooks
    // and MCP servers), but never the app folder's project or local settings:
    // an imported repo could otherwise add hooks that run commands, loosen
    // permissions or redirect the CLI's API endpoint, with no trust prompt in
    // -p mode. Auto-memory stays off, as in Dyad-tools turns, so nothing
    // outlives Dyad's undo or leaks between chats. Dyad adds its MCP server
    // and hooks.
    return [
      "-p",
      "--no-chrome",
      "--mcp-config",
      turn.mcpConfigPath,
      // Variadic: a flag must follow it.
      "--tools",
      turn.native.allowedTools.join(","),
      "--permission-mode",
      turn.native.permissionMode,
      "--permission-prompt-tool",
      "stdio",
      "--setting-sources",
      "user",
      "--settings",
      JSON.stringify({ autoMemoryEnabled: false }),
      "--append-system-prompt-file",
      turn.native.appendSystemPromptPath,
      ...(turn.native.addDirs ?? []).flatMap((dir) => ["--add-dir", dir]),
      ...snapshot,
      ...(turn.maxTurns ? ["--max-turns", String(turn.maxTurns)] : []),
      "--model",
      turn.model,
      ...session,
      ...stream,
      "--forward-subagent-text",
    ];
  }
  return [
    "-p",
    "--restricted",
    "--disable-slash-commands",
    "--no-chrome",
    "--strict-mcp-config",
    "--mcp-config",
    turn.mcpConfigPath,
    "--settings",
    JSON.stringify({
      disableAllHooks: true,
      enabledPlugins: {},
      autoMemoryEnabled: false,
    }),
    "--tools",
    "",
    "--permission-mode",
    "manual",
    ...(turn.dyadTools?.length
      ? ["--allowedTools", turn.dyadTools.join(",")]
      : []),
    ...(turn.systemPromptPath
      ? ["--system-prompt-file", turn.systemPromptPath]
      : []),
    ...snapshot,
    ...(turn.maxTurns ? ["--max-turns", String(turn.maxTurns)] : []),
    "--model",
    turn.model,
    ...session,
    ...stream,
  ];
}

/**
 * The CLI's hard wall-clock limit per MCP tool call (progress notifications do
 * not extend it). Dyad tools park on human input — questionnaires have no
 * deadline at all — so this must outlast every user-input registry deadline;
 * otherwise the CLI abandons the call while Dyad is still waiting. The CLI
 * clamps the value to this signed 32-bit maximum (~24.8 days), which is the
 * longest wait it allows.
 */
export const CLAUDE_MCP_TOOL_TIMEOUT_MS = 2_147_483_647;

/** CLI owns inference. Its adapter emits provider-executed events to Dyad;
 * the SDK must never execute those tool calls again. */
export async function runClaudeTurn(request: BackendTurn): Promise<void> {
  const turn = request.native
    ? {
        ...request,
        signal: AbortSignal.any([request.signal, nativeShutdown.signal]),
      }
    : request;
  turn.signal.throwIfAborted();
  const usageGeneration = claudeUsageGeneration();
  const executable = turn.command?.executable ?? (await findClaudeExecutable());
  const args = [...(turn.command?.args ?? []), ...claudeArguments(turn)];
  await new Promise<void>((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(executable, args, {
      cwd: turn.cwd,
      env: {
        ...(turn.native ? nativeClaudeEnvironment() : claudeEnvironment()),
        MCP_TOOL_TIMEOUT: String(CLAUDE_MCP_TOOL_TIMEOUT_MS),
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    running.add(child);
    if (turn.native) runningNative.add(child);
    let buffer = "";
    const decoder = new StringDecoder("utf8");
    let failure: Error | undefined;
    let events = Promise.resolve();
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let interruptTimer: ReturnType<typeof setTimeout> | undefined;
    let interruptedWithResult = false;
    let resultReceived = false;
    let resultStopTimer: ReturnType<typeof setTimeout> | undefined;
    let hitTurnLimit = false;
    let cliError: string | undefined;
    let stderr = "";
    // Control requests run beside the ordered event chain: a permission
    // prompt can wait on a human while the CLI keeps streaming other events.
    const controlRequests = new Map<string, AbortController>();
    let cliExited = false;
    /** Handlers still running; the turn settles only after they finish. */
    const handlerRuns = new Set<Promise<void>>();
    const writeLine = (value: unknown): boolean => {
      if (child.stdin.destroyed || child.stdin.writableEnded) return false;
      child.stdin.write(JSON.stringify(value) + "\n");
      return true;
    };
    const sendInterrupt = () =>
      writeLine({
        type: "control_request",
        request_id: randomUUID(),
        request: { subtype: "interrupt" },
      });
    const initializeId = turn.native ? randomUUID() : undefined;
    let confirmationTimer: ReturnType<typeof setTimeout> | undefined;
    let promptSent = false;
    const sendPrompt = () => {
      promptSent = true;
      writeLine({
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "text", text: turn.prompt },
            ...(turn.content ?? []),
          ],
        },
      });
    };
    const answerControlRequest = (event: CliEvent) => {
      const requestId = String(event.request_id ?? "");
      const request = event.request as CliControlRequest | undefined;
      // After the CLI exits, nobody is left to answer.
      if (cliExited) return;
      if (!requestId || !request || typeof request.subtype !== "string") return;
      const controller = new AbortController();
      controlRequests.set(requestId, controller);
      const respond = (response: Record<string, unknown>) =>
        writeLine({ type: "control_response", response });
      const handler = turn.onControlRequest;
      const run = (async () => {
        try {
          if (!handler)
            throw new Error(`Unsupported control request: ${request.subtype}`);
          const result = await handler(
            request,
            AbortSignal.any([controller.signal, turn.signal]),
          );
          if (controller.signal.aborted) return;
          // A stopped CLI can still be running; it must not start a tool.
          turn.signal.throwIfAborted();
          respond({
            subtype: "success",
            request_id: requestId,
            response: result,
          });
        } catch (error) {
          if (controller.signal.aborted) return;
          respond({
            subtype: "error",
            request_id: requestId,
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          controlRequests.delete(requestId);
        }
      })();
      handlerRuns.add(run);
      void run.finally(() => handlerRuns.delete(run));
    };
    // Set on "exit", which can come well before "close".
    let processExited = false;
    const signalProcess = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== "win32" && child.pid)
          process.kill(-child.pid, signal);
        // Windows may already have given an exited CLI's pid to another
        // process, so never kill it after "exit".
        else if (child.pid && !processExited)
          treeKill(child.pid, signal, () => {});
      } catch {
        /* already exited */
      }
    };
    // When a tool Dyad had to stop could last have been running, for the
    // Windows lock cleanup. After a normal result none is.
    let stoppedAt: number | undefined;
    // Git Bash starts programs through a process that exits at once, so on
    // Windows killing the CLI's process tree misses scripts and `npm run`.
    // The CLI can end them itself when asked to.
    let interruptSent = false;
    const interruptBeforeKill = (): boolean => {
      if (
        process.platform !== "win32" ||
        !turn.native ||
        !promptSent ||
        resultReceived ||
        interruptSent ||
        interruptTimer
      )
        return false;
      interruptSent = sendInterrupt();
      return interruptSent;
    };
    const abort = () => {
      // On Windows nothing is left that Dyad can stop.
      if (processExited && process.platform === "win32") return;
      if (!resultReceived || interruptedWithResult) stoppedAt = Date.now();
      if (interruptBeforeKill()) {
        killTimer ??= setTimeout(() => {
          // Lets abort() schedule a second kill in case the first one fails.
          killTimer = undefined;
          abort();
        }, WINDOWS_INTERRUPT_GRACE_MS);
        return;
      }
      signalProcess("SIGINT");
      killTimer ??= setTimeout(() => signalProcess("SIGKILL"), 5000);
    };
    const consume = (line: string) => {
      if (!line.trim()) return;
      events = events
        .then(async () => {
          if (failure) return;
          const parsed: CliEvent = JSON.parse(line);
          if (parsed.type === "control_request") {
            answerControlRequest(parsed);
            return;
          }
          if (parsed.type === "control_cancel_request") {
            controlRequests
              .get(String(parsed.request_id ?? ""))
              ?.abort(new Error("Claude Code cancelled the request"));
            return;
          }
          // Responses to Dyad's own control requests (initialize, interrupt).
          if (parsed.type === "control_response") {
            const response = parsed.response;
            if (!initializeId || response?.request_id !== initializeId) return;
            // Dyad's checks run only as these hooks, so the turn must not
            // start without them.
            if (
              response.subtype !== "success" ||
              response.response?.hooks_applied !== true
            ) {
              const detail = safeClaudeDiagnostic(
                typeof response.error === "string" ? response.error : "",
              );
              throw new DyadError(
                `Claude Code did not accept Dyad's checks for file edits and commands, so the turn did not start. Update Claude Code and try again.${detail ? ` (${detail})` : ""}`,
                DyadErrorKind.Precondition,
              );
            }
            clearTimeout(confirmationTimer);
            if (!turn.signal.aborted) sendPrompt();
            return;
          }
          recordClaudeUsageLimits(parsed, usageGeneration);
          if (
            parsed.type === "assistant" &&
            parsed.message?.model === "<synthetic>" &&
            Array.isArray(parsed.message.content)
          ) {
            const text = parsed.message.content
              ?.filter(
                (part: { type?: string; text?: unknown }) =>
                  part.type === "text" && typeof part.text === "string",
              )
              .map((part: { text: string }) => part.text)
              .join("\n");
            if (text) cliError = text.slice(0, MAX_CLI_DIAGNOSTIC_LENGTH);
          }
          if (
            parsed.type === "result" &&
            parsed.is_error &&
            typeof parsed.result === "string" &&
            !cliError
          )
            cliError = parsed.result.slice(0, MAX_CLI_DIAGNOSTIC_LENGTH);
          const action = await turn.onEvent(parsed);
          if (parsed.type === "result") {
            resultReceived = true;
            // The interrupted command has ended by now.
            if (interruptSent) stoppedAt = Date.now();
            hitTurnLimit = parsed.subtype === "error_max_turns";
            interruptedWithResult = interruptTimer !== undefined;
            if (interruptTimer) clearTimeout(interruptTimer);
            child.stdin.end();
            // A background Bash task keeps the CLI alive after its result.
            // The turn is over: stop the whole process group, which also
            // ends anything Claude started in the background.
            if (turn.native)
              resultStopTimer ??= setTimeout(
                abort,
                NATIVE_RESULT_EXIT_GRACE_MS,
              );
          } else if (action === "interrupt" && !interruptTimer) {
            // Protocol interruption lets the CLI flush authoritative modelUsage.
            // Operational tool admission is already closed by the adapter.
            sendInterrupt();
            interruptTimer = setTimeout(abort, 10_000);
          }
        })
        .catch((error) => {
          failure =
            error instanceof Error ? error : new Error("Invalid CLI stream");
          abort();
        });
    };
    child.stdout.on("data", (data: Buffer) => {
      if (failure) return; // keep draining discarded bytes after a protocol error
      child.stdout.pause();
      buffer += decoder.write(data);
      if (Buffer.byteLength(buffer, "utf8") > 8 * 1024 * 1024) {
        failure = new DyadError(
          "Claude Code stream frame exceeded limit",
          DyadErrorKind.External,
        );
        abort();
        buffer = "";
        child.stdout.resume();
        return;
      }
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        consume(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
      void events.finally(() => child.stdout.resume());
    });
    // Keep only a bounded diagnostic for the user; never log raw CLI output.
    child.stderr.on("data", (data: Buffer) => {
      if (stderr.length < MAX_CLI_DIAGNOSTIC_LENGTH)
        stderr += data
          .toString("utf8")
          .slice(0, MAX_CLI_DIAGNOSTIC_LENGTH - stderr.length);
    });
    child.stdin.on("error", () => {
      /* process-close path reports failure */
    });
    child.once("error", (error) => {
      failure = error;
    });
    // A process the CLI started can keep its output open after the CLI
    // exits, which delays "close" until it ends. Stop the group now.
    let outputTimer: ReturnType<typeof setTimeout> | undefined;
    child.once("exit", () => {
      processExited = true;
      if (turn.native && process.platform !== "win32" && child.pid)
        void stopProcessGroup(child.pid);
      // Dyad cannot reach a process outside the group (or any process on
      // Windows once the CLI is gone). After a grace period to read what the
      // CLI wrote, stop waiting for it to close the output. Output Dyad has
      // not read yet, held back while slow event handlers run, is read first.
      const closeOutput = () => {
        if (child.stdout.isPaused() || child.stdout.readableLength > 0) {
          outputTimer = setTimeout(closeOutput, 100);
          return;
        }
        child.stdout.destroy();
        child.stderr?.destroy();
      };
      outputTimer = setTimeout(closeOutput, CLI_OUTPUT_CLOSE_GRACE_MS);
    });
    child.once("close", (code) => {
      running.delete(child);
      runningNative.delete(child);
      turn.signal.removeEventListener("abort", abort);
      if (killTimer) clearTimeout(killTimer);
      if (interruptTimer) clearTimeout(interruptTimer);
      if (outputTimer) clearTimeout(outputTimer);
      if (resultStopTimer) clearTimeout(resultStopTimer);
      clearTimeout(confirmationTimer);
      cliExited = true;
      for (const controller of controlRequests.values())
        controller.abort(new Error("Claude Code exited"));
      consume(buffer + decoder.end());
      void events.then(async () => {
        // A hook may still be deploying or recording a card; finish it first.
        await Promise.allSettled(handlerRuns);
        // The CLI can exit before Dyad stops it, leaving background work
        // in its process group. Nothing Claude started may keep changing
        // the app while Dyad reconciles and commits the turn.
        if (turn.native && process.platform !== "win32" && child.pid)
          await stopProcessGroup(child.pid);
        // Stopping a Git command on Windows can leave its index lock behind
        // and block every later commit.
        if (
          turn.native &&
          process.platform === "win32" &&
          stoppedAt !== undefined
        )
          await (turn.native.withRepositoryClaim ?? ((run) => run()))(() =>
            removeStaleGitIndexLock(turn.cwd, stoppedAt!, startedAt),
          ).catch(() => false);
        if (failure) return reject(failure);
        // The CLI exits with code 1 when it stops at --max-turns. That is a
        // pause the caller reports from the result event, not a failure.
        if (
          code === 0 ||
          turn.signal.aborted ||
          interruptedWithResult ||
          // Native turns stop the CLI themselves once the result arrives.
          (turn.native && resultReceived) ||
          hitTurnLimit
        )
          return resolve();
        const diagnostic = safeClaudeDiagnostic(cliError ?? stderr);
        return reject(
          new DyadError(
            diagnostic
              ? `Claude Code: ${diagnostic}`
              : `Claude Code exited (${code ?? "signal"}). Check official CLI authentication or usage limits.`,
            // CLI diagnostics may contain private account or prompt data even
            // after redaction, so never forward them to exception telemetry.
            diagnostic ? DyadErrorKind.Precondition : DyadErrorKind.External,
          ),
        );
      });
    });
    turn.signal.addEventListener("abort", abort, { once: true });
    if (turn.signal.aborted) abort();
    if (turn.native && initializeId) {
      // Register Dyad's hooks before the first message so they cover
      // every tool call. The user's own hooks still run alongside them.
      // The message is sent once the CLI confirms them.
      writeLine({
        type: "control_request",
        request_id: initializeId,
        request: {
          subtype: "initialize",
          hooks: Object.fromEntries(
            Object.entries(turn.native.hooks).map(([event, ids]) => [
              event,
              [
                {
                  matcher: "",
                  hookCallbackIds: ids,
                  timeout:
                    turn.native!.hookTimeoutSeconds ??
                    NATIVE_HOOK_TIMEOUT_SECONDS,
                  // By default a failed hook lets the action go ahead. A
                  // Dyad rule that could not be checked must not.
                  onFailure: "block",
                },
              ],
            ]),
          ),
        },
      });
      confirmationTimer = setTimeout(() => {
        if (turn.signal.aborted) return;
        failure ??= new DyadError(
          "Claude Code did not confirm Dyad's checks for file edits and commands, so the turn did not start. Try again, or update Claude Code if this keeps happening.",
          DyadErrorKind.Precondition,
        );
        abort();
      }, turn.native.hookConfirmationTimeoutMs ?? HOOK_CONFIRMATION_TIMEOUT_MS);
    } else sendPrompt();
  });
}

/**
 * Remove the repository's `index.lock` if it was created during the turn
 * (between `startedAt` and `stoppedAt`), i.e. by a Git command in a process
 * tree Dyad killed. Other locks belong to other Git commands and are left
 * alone. The lock is
 * in the real Git directory: a chat worktree's `.git` is a file pointing
 * into the app's repository, and a nested app's is in a parent folder.
 */
export async function removeStaleGitIndexLock(
  cwd: string,
  stoppedAt: number,
  startedAt = 0,
): Promise<boolean> {
  const lock = path.join(
    resolveGitDirSync(findCheckoutRootSync(cwd) ?? cwd),
    "index.lock",
  );
  try {
    const info = await stat(lock);
    if (
      !info.isFile() ||
      info.mtimeMs > stoppedAt ||
      // Older than the turn: another Git command, not one Dyad killed.
      info.mtimeMs < startedAt
    )
      return false;
    await unlink(lock);
    return true;
  } catch {
    return false;
  }
}

/** How long a native turn's leftover background processes get to exit after
 * SIGTERM before they are killed. */
const PROCESS_GROUP_STOP_GRACE_MS = 1_500;
const CLI_OUTPUT_CLOSE_GRACE_MS = 5_000;

/**
 * Stop every process left in a POSIX process group whose leader has exited,
 * and wait until the group is gone. SIGTERM first, then SIGKILL for anything
 * that ignores it.
 */
export async function stopProcessGroup(pid: number): Promise<void> {
  const alive = () => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  if (!alive()) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    /* already gone */
  }
  const deadline = Date.now() + PROCESS_GROUP_STOP_GRACE_MS;
  while (alive() && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 50));
  if (!alive()) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    /* already gone */
  }
  const killDeadline = Date.now() + 2_000;
  while (alive() && Date.now() < killDeadline)
    await new Promise((resolve) => setTimeout(resolve, 50));
}

function stopClaudeProcess(child: ChildProcess): void {
  try {
    if (process.platform !== "win32" && child.pid)
      process.kill(-child.pid, "SIGKILL");
    else if (child.pid) killProcessTreeSync(child.pid);
  } catch {
    /* already exited */
  }
}

/**
 * On Windows, stop native turns and wait for their CLIs to exit, so each CLI
 * can end its own commands: killing it when Dyad quits would leave scripts and
 * `npm run` running. The caller limits the wait. Elsewhere
 * `stopClaudeProcesses` reaches the whole process group.
 */
export async function stopNativeClaudeTurnsForShutdown(): Promise<void> {
  if (process.platform !== "win32") return;
  nativeShutdown.abort();
  await Promise.all(
    [...runningNative].map(
      (child) =>
        new Promise<void>((resolve) => {
          if (!child.pid || child.exitCode !== null || child.signalCode)
            return resolve();
          child.once("exit", () => resolve());
        }),
    ),
  );
}

export function stopClaudeProcesses(): void {
  for (const child of running) stopClaudeProcess(child);
}
