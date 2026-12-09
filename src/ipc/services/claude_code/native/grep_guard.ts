import { spawn } from "node:child_process";

/**
 * Runs the search a Claude Code Grep call would run, listing only the files
 * it matches, so Dyad can check them before Claude sees any line.
 *
 * The arguments mirror what Claude Code passes to ripgrep: hidden files
 * included, symlinks not followed, version-control folders skipped, then the
 * call's own case, multiline, type and glob options. Output and context
 * options do not change which files match, so they are left out.
 */
export function nativeGrepArgs(
  input: Record<string, unknown>,
  target: string,
): string[] {
  const args = [
    "--no-config",
    "--hidden",
    "--no-follow",
    ...[".git", ".svn", ".hg", ".bzr", ".jj", ".sl"].flatMap((name) => [
      "--glob",
      `!${name}`,
    ]),
    "--files-with-matches",
    "--null",
  ];
  if (input.multiline === true) args.push("-U", "--multiline-dotall");
  if (input["-i"] === true) args.push("-i");
  args.push("-e", typeof input.pattern === "string" ? input.pattern : "");
  if (typeof input.type === "string" && input.type)
    args.push("--type", input.type);
  for (const glob of splitGlobs(input.glob)) args.push("--glob", glob);
  args.push("--", target);
  return args;
}

/** Claude Code splits its glob on spaces and commas, keeping `{a,b}` whole. */
export function splitGlobs(glob: unknown): string[] {
  if (typeof glob !== "string") return [];
  return glob
    .split(/\s+/)
    .filter(Boolean)
    .flatMap((part) =>
      part.includes("{") && part.includes("}")
        ? [part]
        : part.split(",").filter(Boolean),
    );
}

export type GrepFilesResult = { files: string[] } | { unchecked: string };

/**
 * The files the search matches for which `keep` returns true. Reports
 * "unchecked" when ripgrep fails or runs out of time: then Dyad cannot tell
 * what the search would show.
 */
export function matchedFiles(
  rgPath: string,
  cwd: string,
  args: string[],
  keep: (file: string) => boolean,
  timeoutMs = 15_000,
): Promise<GrepFilesResult> {
  return new Promise((resolve) => {
    const files: string[] = [];
    let pending = "";
    let stderr = "";
    let timedOut = false;
    const rg = spawn(rgPath, args, { cwd, windowsHide: true });
    const timer = setTimeout(() => {
      timedOut = true;
      rg.kill();
    }, timeoutMs);
    rg.stdout.on("data", (chunk: Buffer) => {
      const names = (pending + chunk.toString("utf8")).split("\0");
      pending = names.pop() ?? "";
      for (const name of names) if (keep(name)) files.push(name);
    });
    rg.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 2_000) stderr += chunk.toString("utf8");
    });
    rg.once("error", (error) => {
      clearTimeout(timer);
      resolve({ unchecked: error.message });
    });
    rg.once("close", (code) => {
      clearTimeout(timer);
      if (pending && keep(pending)) files.push(pending);
      if (timedOut) resolve({ unchecked: "the check ran out of time" });
      // 0: matches, 1: no matches, 2: an error such as an invalid pattern.
      else if (code === 0 || code === 1) resolve({ files });
      else
        resolve({
          unchecked: stderr.trim().split("\n")[0] || `ripgrep exited ${code}`,
        });
    });
  });
}
