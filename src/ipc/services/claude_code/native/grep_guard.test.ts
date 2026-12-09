// @vitest-environment node
import { describe, expect, it } from "vitest";
import { matchedFiles, nativeGrepArgs, splitGlobs } from "./grep_guard";

describe("native Grep check", () => {
  it("splits globs the way Claude Code does", () => {
    expect(splitGlobs("*.ts *.js")).toEqual(["*.ts", "*.js"]);
    expect(splitGlobs("*.ts,!*.js")).toEqual(["*.ts", "!*.js"]);
    expect(splitGlobs("{*.ts,.env}")).toEqual(["{*.ts,.env}"]);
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
      expect.arrayContaining(["--hidden", "-i", "-U", "--multiline-dotall"]),
    );
    // A pattern that starts with "-" is still the pattern.
    expect(args[args.indexOf("-e") + 1]).toBe("-KEY");
    expect(args.slice(-2)).toEqual(["--", "/app"]);
    expect(args).not.toContain("-C");
  });

  it("reports a search it could not run as unchecked", async () => {
    expect(
      await matchedFiles("/no/such/rg", process.cwd(), [], () => true),
    ).toHaveProperty("unchecked");
  });
});
