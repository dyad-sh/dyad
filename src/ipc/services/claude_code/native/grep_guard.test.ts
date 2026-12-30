// @vitest-environment node
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { matchedFiles, nativeGrepArgs, splitGlobs } from "./grep_guard";

describe("native Grep check", () => {
  it("splits globs the way Claude Code does", () => {
    expect(splitGlobs("*.ts *.js")).toEqual(["*.ts", "*.js"]);
    expect(splitGlobs("*.ts,!*.js")).toEqual(["*.ts", "!*.js"]);
    expect(splitGlobs("{*.ts,.env}")).toEqual(["{*.ts,.env}"]);
    expect(splitGlobs("{*.ts,.env},*.md")).toEqual(["{*.ts,.env}", "*.md"]);
    expect(splitGlobs(undefined)).toEqual([]);
  });

  it("passes the options that decide which files match", () => {
    const args = nativeGrepArgs(
      {
        pattern: "-KEY",
        "-i": true,
        multiline: true,
        type: "js",
        glob: "*.ts",
        output_mode: "content",
        "-C": 2,
      },
      "/app",
    );
    expect(args).toEqual(
      expect.arrayContaining([
        "--hidden",
        "-i",
        "-U",
        "--multiline-dotall",
        "--type",
        "js",
        "--glob",
        "*.ts",
      ]),
    );
    // A pattern that starts with "-" is still the pattern.
    expect(args[args.indexOf("-e") + 1]).toBe("-KEY");
    expect(args.slice(-2)).toEqual(["--", "/app"]);
    expect(args).not.toContain("-C");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps the files it listed when some could not be read",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "dyad-grep-guard-"));
      await writeFile(path.join(dir, ".env"), "KEY=1\n");
      await mkdir(path.join(dir, "locked"));
      await writeFile(path.join(dir, "locked", "a.txt"), "KEY=2\n");
      await chmod(path.join(dir, "locked"), 0o000);
      try {
        const rg = path.join(
          process.cwd(),
          "node_modules",
          "@vscode",
          "ripgrep",
          "bin",
          "rg",
        );
        const run = (pattern: string) =>
          matchedFiles(rg, dir, nativeGrepArgs({ pattern }, dir), () => true);
        expect(await run("KEY")).toEqual({
          files: [path.join(dir, ".env")],
        });
        // Nothing listed: Dyad cannot tell what went wrong.
        expect(await run("NOTHING")).toHaveProperty("unchecked");
      } finally {
        await chmod(path.join(dir, "locked"), 0o755);
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("reports a search it could not run as unchecked", async () => {
    expect(
      await matchedFiles("/no/such/rg", process.cwd(), [], () => true),
    ).toHaveProperty("unchecked");
  });
});
