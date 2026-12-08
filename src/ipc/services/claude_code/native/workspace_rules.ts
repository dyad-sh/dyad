import path from "node:path";
import {
  lstat,
  readdir,
  readFile,
  readlink,
  realpath,
  stat,
} from "node:fs/promises";
import { isDyadError } from "@/errors/dyad_error";
import { assertNoActiveRecording } from "@/ipc/services/recording_registry";
import { assertAppBlueprintApproved } from "@/pro/main/ipc/handlers/local_agent/tools/tool_invocation";
import { assertDyadInternalAccessAllowed } from "@/pro/main/ipc/handlers/local_agent/tools/resolve_app_context";
import {
  isDotenvAttachment,
  isDotenvFilePath,
  redactDotenvValues,
} from "@/utils/dotenv_redaction";
import { isGitMetadataPath } from "@/ipc/utils/path_utils";
import {
  getDyadMediaDir,
  listStoredAttachments,
} from "@/ipc/utils/media_path_utils";
import {
  NATIVE_FILE_EDIT_TOOLS,
  NATIVE_FILE_READ_TOOLS,
  NATIVE_SHELL_TOOLS,
} from "./tool_policy";

/**
 * Dyad's workspace rules for Claude Code's own tools.
 *
 * Every rule calls the same check Dyad's own tools use (Git metadata and
 * referenced-app `.dyad/` blocking, the app blueprint gate, recordings,
 * dotenv redaction), so one policy covers both kinds of turn. Rules apply to
 * the tools Dyad can read the target of; arbitrary shell commands cannot be
 * parsed reliably, so Bash gets only the checks that do not depend on its
 * command text, plus a redirect for package installs.
 */

/** What Dyad needs to know about the turn to apply its rules. */
export interface NativeWorkspaceContext {
  appId: number;
  appPath: string;
  chatId: number;
  /** Whether this turn uses the app-blueprint approval flow. */
  enableAppBlueprint: boolean;
  /** Apps mentioned with `@app:` (read-only), by name. */
  referencedApps: ReadonlyMap<string, string>;
  /** Every other Dyad app's folder, including apps imported in place. */
  otherAppPaths: readonly string[];
  /** The Dyad apps folder. */
  appsRoot?: string;
  /** The app's own folder when this turn works in a chat worktree. */
  originalAppPath?: string;
  /** Where Dyad keeps every chat's worktree. */
  chatWorkspacesRoot?: string;
  /** The worktree's root, editable while Dyad repairs a merge in it. */
  repairRepositoryPath?: string;
  /** Whether Dyad's run_tests tool is offered (the app has testing on). */
  runTestsAvailable?: boolean;
}

const MAX_REDACTED_DOTENV_CHARS = 8_000;

/** Paths are case-insensitive on macOS and Windows by default. */
/** Path functions for `platform` (tests simulate other platforms). */
function pathsFor(platform: NodeJS.Platform) {
  if (platform === process.platform) return path;
  return platform === "win32" ? path.win32 : path.posix;
}

function comparable(p: string, platform = process.platform): string {
  const resolved = pathsFor(platform).resolve(p);
  return platform === "darwin" || platform === "win32"
    ? resolved.toLowerCase()
    : resolved;
}

/** Whether `child` is `parent` or inside it. */
export function isInside(
  child: string,
  parent: string,
  platform = process.platform,
): boolean {
  const paths = pathsFor(platform);
  const relative = paths.relative(
    comparable(parent, platform),
    comparable(child, platform),
  );
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${paths.sep}`) &&
      !paths.isAbsolute(relative))
  );
}

/** The path a file tool acts on, if Dyad can tell. */
export function nativeToolPath(
  toolName: string,
  input: Record<string, unknown>,
): string | undefined {
  for (const key of ["file_path", "notebook_path", "path"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  // Grep and Glob search the app folder when no path is given.
  return NATIVE_FILE_READ_TOOLS.has(toolName) ? "." : undefined;
}

/** A Bash command that adds a package, which must go through Dyad. */
const PACKAGE_INSTALL =
  /(?:^|[;&|(]\s*|\s)(?:npm|pnpm|yarn|bun)\s+(?:install|i|add)\b(?:\s+-{1,2}[\w-]+(?:=\S+)?)*\s+(?!-)[^\s;&|]+/;

export function isPackageInstallCommand(command: string): boolean {
  return PACKAGE_INSTALL.test(command);
}

/** A Bash command that runs the app's Playwright tests directly. */
const PLAYWRIGHT_TEST =
  /(?:^|[;&|(]\s*|\s)(?:(?:npx|bunx|pnpm\s+(?:exec|dlx)|yarn|npm\s+exec(?:\s+--)?)\s+)?playwright\s+test\b/;

export function isPlaywrightTestCommand(command: string): boolean {
  return PLAYWRIGHT_TEST.test(command);
}

/** Run one of Dyad's assert-style checks; return its message if it refused. */
function refusal(check: () => void): string | undefined {
  try {
    check();
    return undefined;
  } catch (error) {
    if (isDyadError(error)) return error.message;
    throw error;
  }
}

async function redactedDotenv(file: string): Promise<string | undefined> {
  try {
    const info = await stat(file);
    if (!info.isFile()) return undefined;
    const content = await readFile(file, "utf8");
    return redactDotenvValues(content).slice(0, MAX_REDACTED_DOTENV_CHARS);
  } catch {
    return undefined;
  }
}

/**
 * Decide whether a Claude Code tool call may run. Returns the reason to show
 * Claude when Dyad refuses it, or `undefined` to let it run.
 */
export async function nativeToolRefusal(
  workspace: NativeWorkspaceContext,
  toolName: string,
  input: Record<string, unknown>,
): Promise<string | undefined> {
  const edits = NATIVE_FILE_EDIT_TOOLS.has(toolName);
  const shell = NATIVE_SHELL_TOOLS.has(toolName);
  const reads = NATIVE_FILE_READ_TOOLS.has(toolName);

  if (edits || shell) {
    const recording = refusal(() =>
      assertNoActiveRecording(workspace.appId, "change this app's files"),
    );
    if (recording) return recording;
    const blueprint = refusal(() =>
      assertAppBlueprintApproved({
        toolName,
        chatId: workspace.chatId,
        enabled: workspace.enableAppBlueprint,
      }),
    );
    if (blueprint) return blueprint;
  }

  if (shell) {
    const command = typeof input.command === "string" ? input.command : "";
    if (isPackageInstallCommand(command))
      return "Add packages with mcp__dyad__add_dependency instead of a package manager command. Dyad installs them with supply-chain checks and refreshes the preview.";
    if (workspace.runTestsAvailable && isPlaywrightTestCommand(command))
      return "Run the app's end-to-end tests with mcp__dyad__run_tests instead of Playwright directly. Dyad isolates test data (Supabase test users, Neon cleanup) and shows the results in the Tests panel.";
    return undefined;
  }

  const target = nativeToolPath(toolName, input);
  if (!target || (!edits && !reads)) return undefined;
  const file = path.resolve(workspace.appPath, target);
  // Check the path as written and as the file system resolves it, as
  // Dyad's own tools do: a symlink inside the app must not reach another
  // app, a referenced app, Git metadata or a .env file.
  return (
    (await pathRefusal(workspace, toolName, file, edits, input)) ??
    (await pathRefusal(
      await resolvedWorkspace(workspace),
      toolName,
      await realTarget(file),
      edits,
      input,
    ))
  );
}

/** The real path of `file`, or of its nearest existing ancestor followed by
 * the segments that do not exist yet. */
export async function realTarget(file: string): Promise<string> {
  const missing: string[] = [];
  let existing = file;
  for (let hops = 0; ; ) {
    try {
      return path.join(await realpath(existing), ...missing);
    } catch {
      // A symlink to something that does not exist yet still decides where
      // a write lands: follow it.
      const link = await lstat(existing).catch(() => undefined);
      if (link?.isSymbolicLink() && hops++ < 40) {
        existing = path.resolve(
          path.dirname(existing),
          await readlink(existing),
        );
        continue;
      }
      const parent = path.dirname(existing);
      if (parent === existing) return file;
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

async function resolvedWorkspace(
  workspace: NativeWorkspaceContext,
): Promise<NativeWorkspaceContext> {
  const real = (p: string) => realTarget(p);
  return {
    ...workspace,
    appPath: await real(workspace.appPath),
    referencedApps: new Map(
      await Promise.all(
        [...workspace.referencedApps].map(
          async ([name, app]) => [name, await real(app)] as const,
        ),
      ),
    ),
    otherAppPaths: await Promise.all(workspace.otherAppPaths.map(real)),
    appsRoot: workspace.appsRoot && (await real(workspace.appsRoot)),
    originalAppPath:
      workspace.originalAppPath && (await real(workspace.originalAppPath)),
    chatWorkspacesRoot:
      workspace.chatWorkspacesRoot &&
      (await real(workspace.chatWorkspacesRoot)),
    repairRepositoryPath:
      workspace.repairRepositoryPath &&
      (await real(workspace.repairRepositoryPath)),
  };
}

async function pathRefusal(
  workspace: NativeWorkspaceContext,
  toolName: string,
  file: string,
  edits: boolean,
  input: Record<string, unknown>,
): Promise<string | undefined> {
  const referenced = [...workspace.referencedApps.entries()].find(([, app]) =>
    isInside(file, app),
  );
  if (referenced && !isInside(file, workspace.appPath)) {
    const [name, appPath] = referenced;
    if (edits)
      return `"${name}" is a referenced app, which is read-only. Only edit files in the current app.`;
    return (
      refusal(() =>
        assertDyadInternalAccessAllowed({
          targetAppPath: appPath,
          fullFilePath: file,
          appName: name,
        }),
      ) ?? (await dotenvRefusal(toolName, file, input))
    );
  }

  const inside = (folder: string | undefined) =>
    folder !== undefined && isInside(file, folder);
  const own =
    inside(workspace.appPath) || inside(workspace.repairRepositoryPath);
  if (edits && !own) {
    if (inside(workspace.originalAppPath))
      return `This chat works in its own copy of the app at ${workspace.appPath}; Dyad merges it into the app's folder when the work is done. Edit the file there instead.`;
    if (inside(workspace.chatWorkspacesRoot))
      return "This folder is another chat's copy of a Dyad app. Only edit files in the current app.";
    if (
      workspace.otherAppPaths.some((app) => isInside(file, app)) ||
      inside(workspace.appsRoot)
    )
      return "This file belongs to a different Dyad app. Only edit files in the current app.";
    return `This file is outside the app. Only edit files in the app's folder, ${workspace.appPath}.`;
  }

  // Git metadata can hold credentials and hooks wherever it is: a chat
  // worktree's lives in the app's own repository, outside the worktree.
  if (isGitMetadataPath(file))
    return "Cannot access Git metadata through file tools.";

  // The app's .env files, and the copies in chat worktrees, are redacted.
  if (
    !edits &&
    (own ||
      inside(workspace.originalAppPath) ||
      inside(workspace.chatWorkspacesRoot))
  ) {
    return dotenvRefusal(toolName, file, input, {
      storedDotenv: await storedDotenvAttachments(workspace, file),
    });
  }
  // A search of a parent folder still reaches those .env files.
  if (toolName === "Grep") {
    const reached = [
      workspace.appPath,
      workspace.repairRepositoryPath,
      workspace.originalAppPath,
      workspace.chatWorkspacesRoot,
      ...workspace.referencedApps.values(),
    ].filter(
      (folder): folder is string =>
        folder !== undefined && isInside(folder, file),
    );
    if (reached.length)
      return dotenvRefusal(toolName, file, input, { walkRoots: reached });
  }
  return undefined;
}

/**
 * Uploaded files are stored under a hash, so an uploaded .env file is known
 * only from the attachment list. Returns those inside the target's folder.
 */
async function storedDotenvAttachments(
  workspace: NativeWorkspaceContext,
  file: string,
): Promise<Set<string> | undefined> {
  const found = new Set<string>();
  for (const app of [workspace.appPath, workspace.originalAppPath]) {
    if (!app || !isInside(file, getDyadMediaDir(app))) continue;
    const attachments = await listStoredAttachments(app).catch(() => []);
    for (const attachment of attachments)
      if (isDotenvAttachment(attachment))
        found.add(comparable(attachment.filePath));
  }
  return found.size ? found : undefined;
}

/** Keeps .env values out of Read and Grep results. */
async function dotenvRefusal(
  toolName: string,
  file: string,
  input: Record<string, unknown>,
  options: DotenvSearchOptions = {},
): Promise<string | undefined> {
  const isDotenv = dotenvCheck(options.storedDotenv);
  if (toolName === "Read" && isDotenv(file)) {
    const redacted = await redactedDotenv(file);
    return redacted === undefined
      ? "Dyad keeps .env values out of the conversation. Ask the user for a value you need."
      : `Dyad keeps .env values out of the conversation, so it did not read this file directly. Its contents with values redacted:\n\n${redacted}`;
  }
  if (toolName !== "Grep") return undefined;
  const found = await dotenvGrepMatches(file, input, options);
  if (!found) return undefined;
  if (found === "unchecked")
    return 'Dyad keeps .env values out of the conversation and could not check every folder this search covers for .env files. Search a narrower path, or add glob "!**/.env*".';
  return `Dyad keeps .env values out of the conversation, so it did not run this search: it matches .env files. Their contents with values redacted:\n\n${found.join("\n\n")}\n\nTo search the other files, repeat the search with glob "!**/.env*".`;
}

const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", ".dyad"]);
const MAX_SEARCHED_ENTRIES = 20_000;

interface DotenvSearchOptions {
  maxEntries?: number;
  /** Uploaded .env files, stored under a hash name. */
  storedDotenv?: ReadonlySet<string>;
  /** The folders to check when the search covers more than them. */
  walkRoots?: readonly string[];
}

function dotenvCheck(stored: ReadonlySet<string> | undefined) {
  return (file: string) =>
    isDotenvFilePath(file) || (stored?.has(comparable(file)) ?? false);
}

/** Pattern syntax ripgrep supports but JavaScript reads differently or not at
 * all (POSIX classes, Unicode classes without the u flag, inline flags,
 * \A and \z anchors). */
const RIPGREP_ONLY_SYNTAX = /\[\[:|\\[pP]\{|\(\?[a-zA-Z-]|\\[Az]/;

/**
 * The .env files a Claude Code Grep would show lines from, each with its
 * values redacted; "unchecked" when Dyad could not look at every folder the
 * search covers; or `undefined` when the search shows no .env line. Claude
 * Code's Grep searches hidden files, so a search of the app folder reaches
 * its .env files.
 */
export async function dotenvGrepMatches(
  target: string,
  input: Record<string, unknown>,
  {
    maxEntries = MAX_SEARCHED_ENTRIES,
    storedDotenv,
    walkRoots,
  }: DotenvSearchOptions = {},
): Promise<string[] | "unchecked" | undefined> {
  const isDotenv = dotenvCheck(storedDotenv);
  // A file type (--type) never selects dotenv files.
  if (typeof input.type === "string" && input.type) return undefined;
  const glob = typeof input.glob === "string" ? input.glob.trim() : "";
  const info = await stat(target).catch(() => undefined);
  const root = info?.isDirectory() ? target : path.dirname(target);
  const globMatches = (file: string, pattern: string) =>
    path.matchesGlob(path.relative(root, file), pattern) ||
    path.matchesGlob(path.basename(file), pattern);
  const selected = (file: string) =>
    !glob ||
    (glob.startsWith("!")
      ? !globMatches(file, glob.slice(1))
      : globMatches(file, glob));

  const files: string[] = [];
  if (info?.isFile()) {
    if (isDotenv(target)) files.push(target);
  } else if (info?.isDirectory()) {
    let seen = 0;
    const walk = async (dir: string): Promise<boolean> => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(
        () => [],
      );
      for (const entry of entries) {
        if (++seen > maxEntries) return false;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!SKIPPED_DIRECTORIES.has(entry.name) && !(await walk(full)))
            return false;
        } else if (entry.isFile() && isDotenv(full)) {
          files.push(full);
        }
      }
      return true;
    };
    for (const folder of walkRoots ?? [target])
      if (!(await walk(folder))) return "unchecked";
  }

  const pattern = typeof input.pattern === "string" ? input.pattern : "";
  let matches: (line: string) => boolean = () => true;
  // A multiline search can match across lines, which a line-by-line check
  // cannot see: assume it matches.
  if (input.multiline !== true && !RIPGREP_ONLY_SYNTAX.test(pattern)) {
    try {
      const regex = new RegExp(pattern, input["-i"] === true ? "i" : "");
      matches = (line) => regex.test(line);
    } catch {
      // Not a JavaScript regex: assume it could match.
    }
  }
  const found: string[] = [];
  for (const file of files.filter(selected)) {
    const content = await readFile(file, "utf8").catch(() => "");
    if (!content.split(/\r?\n/).some((line) => line.trim() && matches(line)))
      continue;
    // The whole file is redacted at once: a quoted value can span lines.
    const redacted = redactDotenvValues(content).slice(
      0,
      MAX_REDACTED_DOTENV_CHARS,
    );
    found.push(
      `${path.relative(root, file) || path.basename(file)}:\n${redacted.trimEnd()}`,
    );
  }
  return found.length ? found.slice(0, 20) : undefined;
}
