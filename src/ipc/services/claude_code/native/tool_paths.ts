import os from "node:os";
import path from "node:path";

/**
 * Windows drops one dot from the end of each folder name, and every dot and
 * space from the end of the path, so ripgrep reads `.env` when given
 * `.env.`, and the current folder when given `...`. Paths that start with
 * `\\?\` are opened exactly as written.
 */
function withoutTrailingDots(value: string): string {
  if (value.startsWith("\\\\?\\")) return value;
  const parts = value.split(/([\\/])/);
  const kept = parts
    .map((part, index) => {
      if (part === "." || part === "..") return part;
      return index === parts.length - 1
        ? part.replace(/[. ]+$/, "")
        : part.replace(/([^.])\.$/, "$1");
    })
    .join("");
  // Callers take an empty path to mean "no path" and would not check it.
  return kept || ".";
}

/**
 * A path from a Claude Code tool's input, spelled the way the tool will use
 * it. Claude Code expands some paths before Dyad's hook sees them (Read's)
 * but not others (Grep's `path`), so Dyad expands them itself:
 * - `~` and `~/...` are in the home folder.
 * - On Windows, Git Bash paths such as `/c/Users/...` and
 *   `/cygdrive/c/Users/...` are `C:\Users\...`.
 * - On Windows, `.env.` opens `.env` (see `withoutTrailingDots`).
 * Other paths are returned trimmed.
 */
export function expandToolPath(
  value: string,
  {
    home = os.homedir(),
    platform = process.platform,
  }: { home?: string; platform?: NodeJS.Platform } = {},
): string {
  const trimmed =
    platform === "win32" ? withoutTrailingDots(value.trim()) : value.trim();
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  if (trimmed === "~") return home;
  if (
    trimmed.startsWith("~/") ||
    (platform === "win32" && trimmed.startsWith("~\\"))
  )
    return join(home, trimmed.slice(2));
  if (platform === "win32") {
    const drive = /^\/(?:cygdrive\/)?([a-zA-Z])(?:[/\\](.*))?$/.exec(trimmed);
    if (drive)
      return path.win32.join(`${drive[1].toUpperCase()}:\\`, drive[2] ?? "");
  }
  return trimmed;
}
