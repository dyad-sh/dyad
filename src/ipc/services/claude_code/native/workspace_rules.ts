import path from "node:path";
import { lstat, readFile, readlink, realpath, stat } from "node:fs/promises";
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
import { getRgExecutablePath } from "@/ipc/utils/ripgrep_utils";
import { matchedFiles, nativeGrepArgs, splitGlobs } from "./grep_guard";
import { expandToolPath } from "./tool_paths";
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
 * dotenv redaction), so one policy covers both kinds of turn. File tools read
 * only the app and referenced apps, as Dyad's read tools do, plus the few
 * files Claude Code itself points to. Rules apply to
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
  /** Claude Code's own config folder, with the user's skills and plugins and
   * each session's saved tool output. */
  claudeConfigDir?: string;
  /** The Claude Code session this turn runs. */
  claudeSessionId?: () => string | undefined;
  /** The worktree's root, editable while Dyad repairs a merge in it. */
  repairRepositoryPath?: string;
  /** Whether Dyad's run_tests tool is offered (the app has testing on). */
  runTestsAvailable?: boolean;
  /** Looks up where the other apps are now: the user can rename or move one
   * during the turn. */
  currentAppPaths?: () => Promise<
    Pick<NativeWorkspaceContext, "referencedApps" | "otherAppPaths">
  >;
}

const MAX_REDACTED_DOTENV_CHARS = 8_000;
/** Redaction runs on the main process, and one Grep can match many files. */
const MAX_DOTENV_BYTES = 1024 * 1024;

/** Path functions for `platform` (tests simulate other platforms). */
function pathsFor(platform: NodeJS.Platform) {
  if (platform === process.platform) return path;
  return platform === "win32" ? path.win32 : path.posix;
}

/** Paths are case-insensitive on macOS and Windows by default. On macOS,
 * `exactCase` keeps case, for volumes formatted case-sensitive. */
function comparable(
  p: string,
  platform = process.platform,
  exactCase = false,
): string {
  const resolved = pathsFor(platform).resolve(p);
  return platform === "win32" || (platform === "darwin" && !exactCase)
    ? resolved.toLowerCase()
    : resolved;
}

/** Whether `child` is `parent` or inside it. */
export function isInside(
  child: string,
  parent: string,
  platform = process.platform,
  { exactCase = false }: { exactCase?: boolean } = {},
): boolean {
  const paths = pathsFor(platform);
  const relative = paths.relative(
    comparable(parent, platform, exactCase),
    comparable(child, platform, exactCase),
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
    if (typeof value === "string" && value.trim()) return expandToolPath(value);
  }
  // Grep and Glob search the app folder when no path is given.
  return NATIVE_FILE_READ_TOOLS.has(toolName) ? "." : undefined;
}

/**
 * A Bash command that adds a package, which must go through Dyad. The package
 * is on the same line (or after a `\` line break), past any flags and
 * redirects: `npm install 2>&1 | tail` only installs what is already listed.
 */
const PACKAGE_INSTALL = (() => {
  const gap = String.raw`(?:[^\S\r\n]|\\\r?\n)+`;
  const flag = String.raw`-{1,2}[\w-]+(?:=\S+)?`;
  const redirect = String.raw`\d*[<>]+(?:&\d|[^\S\r\n]*[^\s;&|<>]+)`;
  const name = String.raw`(?!-|#|\d*[<>])[^\s;&|)]+`;
  return new RegExp(
    String.raw`(?:^|[;&|(]\s*|\s)(?:npm|pnpm|yarn|bun)\s+(?:install|i|add)\b(?:${gap}(?:${flag}|${redirect}))*${gap}${name}`,
  );
})();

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
    if (info.size > MAX_DOTENV_BYTES)
      return "(This file is over 1 MB, too large for Dyad to show.)";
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
  const current = await withCurrentAppPaths(workspace);
  // Check the path as written and as the file system resolves it, as
  // Dyad's own tools do: a symlink inside the app must not reach another
  // app, a referenced app, Git metadata or a .env file.
  const resolved = await resolvedWorkspace(current);
  const globFrom =
    toolName === "Glob" && typeof input.pattern === "string"
      ? globBase(expandToolPath(input.pattern))
      : undefined;
  const searches = globFrom
    ? [
        target,
        path.isAbsolute(globFrom) ? globFrom : path.join(target, globFrom),
      ]
    : [target];
  for (const searched of searches) {
    const written = path.resolve(current.appPath, searched);
    const file = await asAppPath(written, current.appPath, resolved.appPath);
    // The CLI works in the app folder's real path, so a relative path
    // really starts there, even when the app folder is a link.
    const real = await realTarget(
      path.isAbsolute(searched)
        ? file
        : path.resolve(resolved.appPath, searched),
    );
    // The user's skills folder is often a link to their dotfiles: a path
    // there stays readable wherever it leads.
    const linked = !edits && (await inUserSkills(current, file));
    // A redacted .env file shows part of its contents, so both paths must be
    // allowed first: a .env link could lead to a file Claude may not read.
    const refused =
      (await pathRefusal(current, file, edits)) ??
      (await pathRefusal(resolved, real, edits, linked || undefined)) ??
      (toolName === "Read"
        ? ((await readDotenvRefusal(current, file)) ??
          (await readDotenvRefusal(resolved, real)))
        : undefined) ??
      (toolName === "Grep"
        ? // Ripgrep matches globs against the path it searches: the one Claude
          // wrote, with a relative path starting where the CLI works.
          await grepRefusal(resolved, real, input, {
            file: path.isAbsolute(searched)
              ? written
              : path.resolve(resolved.appPath, searched),
            roots: dotenvRoots(current),
          })
        : undefined);
    if (refused) return refused;
  }
  return undefined;
}

/** Where a Glob pattern that leaves its search folder starts: the part
 * before its first wildcard, for an absolute pattern or one with `..`. When
 * `..` follows a wildcard, the search could reach anywhere. */
export function globBase(pattern: string): string | undefined {
  const parts = pattern.split(/[\\/]/);
  const climbs = parts.lastIndexOf("..");
  if (!path.isAbsolute(pattern) && climbs < 0) return undefined;
  const wildcard = parts.findIndex((part) => /[*?[\]{}]/.test(part));
  if (wildcard >= 0 && wildcard < climbs)
    return path.parse(path.resolve()).root;
  const fixed = (wildcard < 0 ? parts : parts.slice(0, wildcard)).join(
    path.sep,
  );
  // A bare drive such as `D:` means that drive's current folder, not its root.
  return /^[A-Za-z]:$/.test(fixed) ? fixed + path.sep : fixed || path.sep;
}

/** `file` spelled under `appPath` when it is under the app folder's real
 * path. Claude Code works in the real path, so it may write paths that way
 * when the app folder is reached through a symlink. */
async function asAppPath(
  file: string,
  appPath: string,
  realAppPath: string,
): Promise<string> {
  if ((await isOwnedBy(file, appPath)) || !(await isOwnedBy(file, realAppPath)))
    return file;
  // The volume may ignore case, so cut the prefix by length.
  return path.join(
    appPath,
    path.resolve(file).slice(path.resolve(realAppPath).length),
  );
}

/** `workspace` with the other apps where they are now. A moved app's old
 * folder stays protected too, in case something else is put there. */
async function withCurrentAppPaths(
  workspace: NativeWorkspaceContext,
): Promise<NativeWorkspaceContext> {
  if (!workspace.currentAppPaths) return workspace;
  const now = await workspace.currentAppPaths();
  return {
    ...workspace,
    referencedApps: now.referencedApps,
    otherAppPaths: [
      ...new Set([...workspace.otherAppPaths, ...now.otherAppPaths]),
    ],
  };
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
    claudeConfigDir:
      workspace.claudeConfigDir && (await real(workspace.claudeConfigDir)),
    repairRepositoryPath:
      workspace.repairRepositoryPath &&
      (await real(workspace.repairRepositoryPath)),
  };
}

const volumeIgnoresCase = new Map<string, Promise<boolean>>();

/** Whether macOS ignores case for `folder`: the path with one name's letters
 * case-swapped reaches the same folder. Uses the nearest name with letters on
 * the folder's own volume; with none, case counts. Assumed when the folder
 * cannot be read. */
function ignoresCase(folder: string): Promise<boolean> {
  let known = volumeIgnoresCase.get(folder);
  if (!known) {
    known = (async () => {
      const own = await stat(folder).catch(() => undefined);
      if (!own) return true;
      let ancestor = folder;
      while (path.dirname(ancestor) !== ancestor) {
        const name = path.basename(ancestor);
        const swapped = [...name]
          .map((c) =>
            c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase(),
          )
          .join("");
        if (swapped !== name) {
          const other = await stat(
            path.join(
              path.dirname(ancestor),
              swapped,
              path.relative(ancestor, folder),
            ),
          ).catch(() => undefined);
          return own.dev === other?.dev && own.ino === other?.ino;
        }
        ancestor = path.dirname(ancestor);
        const parent = await stat(ancestor).catch(() => undefined);
        if (parent?.dev !== own.dev) return false;
      }
      return false;
    })();
    volumeIgnoresCase.set(folder, known);
  }
  return known;
}

/** Whether `file` is in `folder`. On a case-sensitive Mac volume, another
 * app's folder can differ from this one only in case, so case counts there.
 * Checks that refuse access always ignore case on macOS. */
async function isOwnedBy(
  file: string,
  folder: string | undefined,
): Promise<boolean> {
  if (folder === undefined) return false;
  const exactCase =
    process.platform === "darwin" && !(await ignoresCase(folder));
  return isInside(file, folder, process.platform, { exactCase });
}

/** The referenced app whose folder holds `file`, compared with each
 * volume's own case rule: two referenced apps may differ only in case. */
async function owningReferencedApp(
  workspace: Pick<NativeWorkspaceContext, "referencedApps">,
  file: string,
): Promise<[string, string] | undefined> {
  for (const entry of workspace.referencedApps)
    if (await isOwnedBy(file, entry[1])) return entry;
  return undefined;
}

async function pathRefusal(
  workspace: NativeWorkspaceContext,
  file: string,
  edits: boolean,
  /** Known to be readable outside the app, wherever its links lead. */
  readableOutside?: boolean,
): Promise<string | undefined> {
  const referenced = await owningReferencedApp(workspace, file);
  if (referenced && !(await isOwnedBy(file, workspace.appPath))) {
    const [name, appPath] = referenced;
    if (edits)
      return `"${name}" is a referenced app, which is read-only. Only edit files in the current app.`;
    return refusal(() =>
      assertDyadInternalAccessAllowed({
        targetAppPath: appPath,
        fullFilePath: file,
        appName: name,
      }),
    );
  }

  const inside = (folder: string | undefined) =>
    folder !== undefined && isInside(file, folder);
  const own =
    (await isOwnedBy(file, workspace.appPath)) ||
    (await isOwnedBy(file, workspace.repairRepositoryPath));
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

  if (
    !edits &&
    !own &&
    !(readableOutside ?? (await readableOutsideApp(workspace, file)))
  )
    return `Dyad's file tools read only the app's folder, ${workspace.appPath}, and the apps referenced with @. This path is outside them.`;

  // Git metadata can hold credentials and hooks wherever it is: a chat
  // worktree's lives in the app's own repository, outside the worktree.
  if (isGitMetadataPath(file))
    return "Cannot access Git metadata through file tools.";
  return undefined;
}

/** The folders whose .env files Dyad keeps out of the conversation. */
function dotenvRoots(workspace: NativeWorkspaceContext): string[] {
  return [
    workspace.appPath,
    workspace.repairRepositoryPath,
    workspace.originalAppPath,
    workspace.chatWorkspacesRoot,
    workspace.appsRoot,
    ...workspace.otherAppPaths,
    ...workspace.referencedApps.values(),
  ].filter((folder): folder is string => folder !== undefined);
}

/** Files outside the app that a turn still needs: the app's attachments
 * (kept in its own folder when the chat works in a worktree), the user's
 * Claude Code skills and plugins, and the output this session saved to a
 * file. */
async function readableOutsideApp(
  workspace: NativeWorkspaceContext,
  file: string,
): Promise<boolean> {
  if (await inUserSkills(workspace, file)) return true;
  const media =
    workspace.originalAppPath && getDyadMediaDir(workspace.originalAppPath);
  if (await isOwnedBy(file, media)) return true;
  const config = workspace.claudeConfigDir;
  const sessionId = workspace.claudeSessionId?.();
  if (!config || !sessionId) return false;
  // projects/<project>/<session id>/...
  const projects = path.join(config, "projects");
  if (!(await isOwnedBy(file, projects))) return false;
  return path.relative(projects, file).split(path.sep)[1] === sessionId;
}

/** Whether `file` is in the user's Claude Code skills or plugins. */
async function inUserSkills(
  workspace: NativeWorkspaceContext,
  file: string,
): Promise<boolean> {
  const config = workspace.claudeConfigDir;
  if (!config) return false;
  return (
    (await isOwnedBy(file, path.join(config, "skills"))) ||
    (await isOwnedBy(file, path.join(config, "plugins")))
  );
}

/** The app whose `.dyad/media` folder holds `file`. */
// Case-insensitive, as Windows and macOS paths are.
const MEDIA_FILE = /^(.*)[\\/]\.dyad[\\/]media[\\/]/i;

/** Looked up once per tool call: each app's list of uploaded .env files,
 * and the apps whose `.dyad/media` folder is a link. */
interface UploadLookups {
  lists: Map<string, Promise<Set<string>>>;
  linked?: Promise<LinkedMediaFolder[]>;
}

interface LinkedMediaFolder {
  app: string;
  media: string;
  /** Where the link leads. */
  real: string;
}

/**
 * Uploaded files are stored under a hash, so an uploaded .env file is known
 * only from its app's attachment list. Any Dyad app's uploads count.
 */
async function isStoredDotenvUpload(
  workspace: NativeWorkspaceContext,
  file: string,
  lookups: UploadLookups = { lists: new Map() },
): Promise<boolean> {
  const media = MEDIA_FILE.exec(file);
  // Several apps' media folders may link to the same folder.
  const candidates = media
    ? [{ app: media[1], stored: file }]
    : (await linkedMediaFolders(workspace, lookups))
        .filter(({ real }) => isInside(file, real))
        .map(({ app, media, real }) => ({
          app,
          stored: path.join(media, path.relative(real, file)),
        }));
  for (const { app, stored } of candidates)
    if (
      dotenvRoots(workspace).some((root) => isInside(app, root)) &&
      (await storedDotenvUploads(app, lookups.lists)).has(comparable(stored))
    )
      return true;
  return false;
}

/** The stored paths of an app's uploaded .env files. */
function storedDotenvUploads(
  app: string,
  lists: Map<string, Promise<Set<string>>>,
): Promise<Set<string>> {
  const key = comparable(app);
  let list = lists.get(key);
  if (!list) {
    list = listStoredAttachments(app)
      .catch(() => [])
      .then(
        (attachments) =>
          new Set(
            attachments
              .filter(isDotenvAttachment)
              .map((attachment) => comparable(attachment.filePath)),
          ),
      );
    lists.set(key, list);
  }
  return list;
}

/** The apps whose `.dyad/media` folder is a link, with where it leads. */
function linkedMediaFolders(
  workspace: NativeWorkspaceContext,
  lookups: UploadLookups,
): Promise<LinkedMediaFolder[]> {
  const apps = new Set(
    [
      workspace.appPath,
      workspace.repairRepositoryPath,
      workspace.originalAppPath,
      ...workspace.otherAppPaths,
      ...workspace.referencedApps.values(),
    ].filter((app): app is string => app !== undefined),
  );
  lookups.linked ??= Promise.all(
    [...apps].map(async (app) => {
      const media = getDyadMediaDir(app);
      const real = await realpath(media).catch(() => undefined);
      return real && !isInside(real, media) ? [{ app, media, real }] : [];
    }),
  ).then((found) => found.flat());
  return lookups.linked;
}

/** .env files in any Dyad app, or in a chat's copy of one, are redacted. */
async function readDotenvRefusal(
  workspace: NativeWorkspaceContext,
  file: string,
): Promise<string | undefined> {
  if (!dotenvRoots(workspace).some((folder) => isInside(file, folder)))
    return undefined;
  if (!isDotenvFilePath(file) && !(await isStoredDotenvUpload(workspace, file)))
    return undefined;
  const redacted = await redactedDotenv(file);
  return redacted === undefined
    ? "Dyad keeps .env values out of the conversation. Ask the user for a value you need."
    : `Dyad keeps .env values out of the conversation, so it did not read this file directly. Its contents with values redacted:\n\n${redacted}`;
}

/** A path inside a `.dyad` folder. */
const DYAD_FOLDER = /(^|[\\/])\.dyad([\\/]|$)/;

/**
 * Refuses a Grep that would show lines from a protected .env file, Git
 * metadata or a referenced app's internal files. Dyad runs the same ripgrep search first,
 * listing only the matching files, so ripgrep itself decides which files the
 * pattern, globs and file type reach.
 */
async function grepRefusal(
  workspace: NativeWorkspaceContext,
  target: string,
  input: Record<string, unknown>,
  written: { file: string; roots: string[] },
): Promise<string | undefined> {
  const roots = [...dotenvRoots(workspace), ...written.roots];
  // Ripgrep follows a symlink Claude names outright, file or folder. The
  // check searches the path Claude wrote, since globs match against it, and
  // each match is checked at that path and at its real one, so a .env file
  // reached through a link is still caught.
  const names = (file: string) =>
    isInside(file, target)
      ? [file, path.join(written.file, path.relative(target, file))]
      : [file];
  // Claude Code skips .git folders unless the call's own glob brings them
  // back, since a later glob wins.
  if (
    !roots.some(
      (root) =>
        isInside(target, root) ||
        isInside(root, target) ||
        isInside(written.file, root),
    ) &&
    splitGlobs(input.glob).length === 0
  )
    return undefined;
  // Ripgrep does not follow links below the path it was given, so only
  // that path can differ from the real one.
  const realFile = (name: string) => {
    const listed = path.resolve(workspace.appPath, name);
    return isInside(listed, written.file)
      ? path.join(target, path.relative(written.file, listed))
      : listed;
  };
  // Uploads are stored under .dyad, unless that folder is a link.
  const lookups: UploadLookups = { lists: new Map() };
  const linkedMedia = (await linkedMediaFolders(workspace, lookups)).map(
    (folder) => folder.real,
  );
  const result = await matchedFiles(
    getRgExecutablePath(),
    workspace.appPath,
    nativeGrepArgs(input, written.file),
    (name) =>
      name === written.file ||
      [name, realFile(name)].some(
        (file) =>
          isDotenvFilePath(file) ||
          DYAD_FOLDER.test(file) ||
          isGitMetadataPath(file) ||
          linkedMedia.some((folder) => isInside(file, folder)),
      ),
  );
  if ("unchecked" in result)
    return `Dyad could not check which files this search matches (${result.unchecked}), so it did not run it. Search a narrower path, or add "!**/.env*" and "!.git" to the end of the glob.`;

  const root = (await stat(target).catch(() => undefined))?.isDirectory()
    ? target
    : path.dirname(target);
  const dotenv: string[] = [];
  for (const name of result.files) {
    const file = realFile(name);
    if (isGitMetadataPath(path.relative(root, file)))
      return 'Cannot access Git metadata through file tools. This search matches files in a .git folder; add "!.git" to the end of the glob.';
    const referenced = await owningReferencedApp(workspace, file);
    if (referenced && !(await isOwnedBy(file, workspace.appPath))) {
      const internal = refusal(() =>
        assertDyadInternalAccessAllowed({
          targetAppPath: referenced[1],
          fullFilePath: file,
          appName: referenced[0],
        }),
      );
      if (internal) return internal;
    }
    if (!names(file).some((name) => roots.some((root) => isInside(name, root))))
      continue;
    if (
      names(file).some(isDotenvFilePath) ||
      (await isStoredDotenvUpload(workspace, file, lookups))
    )
      dotenv.push(file);
  }
  if (!dotenv.length) return undefined;
  const shown = await Promise.all(
    dotenv.slice(0, 20).map(async (file) => {
      const redacted = (await redactedDotenv(file)) ?? "";
      return `${path.relative(root, file) || path.basename(file)}:\n${redacted.trimEnd()}`;
    }),
  );
  return `Dyad keeps .env values out of the conversation, so it did not run this search: it matches .env files. Their contents with values redacted:\n\n${shown.join("\n\n")}\n\nTo search the other files, add "!**/.env*" to the glob.`;
}
