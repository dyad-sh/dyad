import { describe, it, expect } from "vitest";
import { summarizeDevServerMemory } from "@/utils/dev_server_memory";
import { parsePsProcessTable } from "@/utils/process_memory_diagnostics";

describe("summarizeDevServerMemory", () => {
  // Two dev servers: pid 100 (npm -> node -> esbuild) and pid 200 (npm ->
  // node), plus an unrelated process the trees must not pick up.
  const entries = parsePsProcessTable(
    [
      "  PID  PPID   RSS COMM",
      "  100     1 10240 npm",
      "  101   100 204800 node",
      "  102   101 51200 esbuild",
      "  200     1 10240 npm",
      "  201   200 102400 node",
      "  300     1 999999 chrome",
    ].join("\n"),
  );

  it("sums each dev server's whole process tree", () => {
    expect(summarizeDevServerMemory([100, 200], entries, 1234)).toEqual({
      sampledAt: 1234,
      count: 2,
      totalMB: 370,
      maxMB: 260,
      maxProcessCount: 3,
    });
  });

  it("skips a root that has already exited", () => {
    expect(summarizeDevServerMemory([100, 999], entries, 1234)).toEqual({
      sampledAt: 1234,
      count: 1,
      totalMB: 260,
      maxMB: 260,
      maxProcessCount: 3,
    });
  });

  it("reports zeros with no dev servers", () => {
    expect(summarizeDevServerMemory([], entries, 1234)).toEqual({
      sampledAt: 1234,
      count: 0,
      totalMB: 0,
      maxMB: 0,
      maxProcessCount: 0,
    });
  });
});

describe("summarizeDevServerMemory with a vanished root", () => {
  it("does not count an orphaned child as a live dev server", () => {
    // The root exited but its child survived and still names it as
    // parent; the tree walk alone would find that child.
    const entries = parsePsProcessTable(
      ["  101   100 204800 node", "  300     1 999999 chrome"].join("\n"),
    );
    expect(summarizeDevServerMemory([100], entries, 1).count).toBe(0);
  });
});
