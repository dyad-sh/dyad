import { afterEach, expect, it, vi } from "vitest";
import { startWorkspaceValidationTiming } from "./workspace_validation_timing";

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock("electron-log", () => ({ default: { scope: () => log } }));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("identifies slow validation work without logging check output or summaries", () => {
  vi.useFakeTimers();
  const timing = startWorkspaceValidationTiming(7);
  timing.setPhase("resource wait");
  vi.advanceTimersByTime(100);
  timing.setPhase("install", "pnpm");
  vi.advanceTimersByTime(30_000);
  expect(log.warn).toHaveBeenCalledWith(
    expect.stringContaining('in "install"'),
  );
  timing.timedOut();
  timing.setPhase("cleanup");
  vi.advanceTimersByTime(500);
  timing.recordChecks([
    {
      name: "install",
      outcome: "failed",
      summary: "private path",
      output: "secret",
    },
  ]);
  timing.stop("failed");
  const summary = log.info.mock.calls.at(-1)?.[0];
  expect(summary).toContain("Workspace 7 validation outcome=failed");
  expect(summary).toContain(
    "cache=miss packageManager=pnpm install=failed timedOut=install",
  );
  expect(summary).toContain("total: 30600 ms; slowest: install");
  expect(summary).toContain(
    "resource wait: 100 ms; install: 30000 ms; cleanup: 500 ms",
  );
  expect(JSON.stringify(log.info.mock.calls)).not.toMatch(/private|secret/);
  expect(vi.getTimerCount()).toBe(0);
});

it("distinguishes a cached verdict from work performed on this attempt", () => {
  const timing = startWorkspaceValidationTiming(8);
  timing.recordChecks(
    [{ name: "build", outcome: "passed", summary: "Built" }],
    true,
  );
  timing.stop("passed");
  expect(log.info).toHaveBeenLastCalledWith(
    expect.stringMatching(/cache=hit build=passed .*slowest: cache lookup/),
  );
});
