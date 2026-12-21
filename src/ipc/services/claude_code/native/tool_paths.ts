import os from "node:os";
import path from "node:path";

/**
 * A path from a Claude Code tool's input, spelled the way the tool will use
 * it. Claude Code expands some paths before Dyad's hook sees them (Read's)
 * but not others (Grep's `path`), so Dyad expands them itself:
 * - `~` and `~/...` are in the home folder.
 * - On Windows, Git Bash paths such as `/c/Users/...` and
 *   `/cygdrive/c/Users/...` are `C:\Users\...`.
 * Other paths are returned trimmed.
 */
export function expandToolPath(
  value: string,
  {
    home = os.homedir(),
    platform = process.platform,
  }: { home?: string; platform?: NodeJS.Platform } = {},
): string {
  const trimmed = value.trim();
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
