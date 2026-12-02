import { describe, expect, it } from "vitest";
import {
  computeProcessCpuUsage,
  updateCpuPeaks,
  type ProcessCpuReading,
} from "./process_cpu_usage";

const START = 1_751_500_000_000;
const NO_PIDS = new Set<number>();

function reading(
  pid: number,
  type: string,
  cumulativeSeconds: number | undefined,
  creationTime = START - 60_000,
): ProcessCpuReading {
  return { pid, type, creationTime, cumulativeSeconds };
}

function sample(
  first: ProcessCpuReading[],
  second: ProcessCpuReading[],
  elapsedMs: number,
  pids: { uiPids?: Set<number>; previewPids?: Set<number> } = {},
) {
  const { baseline } = computeProcessCpuUsage({
    readings: first,
    baseline: null,
    now: START,
    uiPids: pids.uiPids ?? NO_PIDS,
    previewPids: pids.previewPids ?? NO_PIDS,
  });
  return computeProcessCpuUsage({
    readings: second,
    baseline,
    now: START + elapsedMs,
    uiPids: pids.uiPids ?? NO_PIDS,
    previewPids: pids.previewPids ?? NO_PIDS,
  }).usage;
}

describe("computeProcessCpuUsage", () => {
  it("returns no usage on the first heartbeat", () => {
    const { usage, baseline } = computeProcessCpuUsage({
      readings: [reading(1, "browser", 5)],
      baseline: null,
      now: START,
      uiPids: NO_PIDS,
      previewPids: NO_PIDS,
    });
    expect(usage).toBeNull();
    expect(baseline.secondsByProcess.size).toBe(1);
  });

  it("averages CPU time over the interval, in percent of one core", () => {
    // 3s of CPU in a 30s interval is 10% of one core.
    const usage = sample(
      [reading(1, "browser", 10)],
      [reading(1, "browser", 13)],
      30_000,
    );
    expect(usage?.byType).toEqual({ browser: 10 });
  });

  it("sums processes of the same type and can exceed one core", () => {
    const usage = sample(
      [reading(1, "utility", 0), reading(2, "utility", 0)],
      [reading(1, "utility", 24), reading(2, "utility", 21)],
      30_000,
    );
    expect(usage?.byType).toEqual({ utility: 150 });
  });

  it("splits renderer CPU into Dyad's UI and app previews", () => {
    const usage = sample(
      [reading(10, "tab", 0), reading(11, "tab", 0), reading(12, "tab", 0)],
      [reading(10, "tab", 6), reading(11, "tab", 3), reading(12, "tab", 1.5)],
      30_000,
      { uiPids: new Set([10]), previewPids: new Set([11]) },
    );
    // pid 12 is a renderer in neither group, such as a preview popup.
    expect(usage?.byType).toEqual({ tab: 35 });
    expect(usage?.uiRenderer).toBe(20);
    expect(usage?.previewRenderer).toBe(10);
  });

  it("leaves the split unset when no renderer was matched", () => {
    const usage = sample(
      [reading(10, "tab", 0)],
      [reading(10, "tab", 3)],
      30_000,
    );
    expect(usage?.uiRenderer).toBeNull();
    expect(usage?.previewRenderer).toBeNull();
  });

  it("counts a process started during the interval in full", () => {
    // A renderer that restarted 10s ago and has used 2s of CPU since.
    const usage = sample(
      [reading(1, "browser", 0)],
      [reading(1, "browser", 0), reading(20, "tab", 2, START + 20_000)],
      30_000,
    );
    expect(usage?.byType.tab).toBeCloseTo(6.7, 1);
  });

  it("treats a reused pid as a new process", () => {
    // Same pid, later creation time: the old process's 50s must not be
    // subtracted from the new one's 3s.
    const usage = sample(
      [reading(7, "tab", 50, START - 60_000)],
      [reading(7, "tab", 3, START + 1_000)],
      30_000,
    );
    expect(usage?.byType.tab).toBe(10);
  });

  it("skips processes without cumulative CPU time", () => {
    const usage = sample(
      [reading(1, "browser", 1), reading(2, "gpu", undefined)],
      [reading(1, "browser", 4), reading(2, "gpu", undefined)],
      30_000,
    );
    expect(usage?.byType).toEqual({ browser: 10 });
  });

  it("skips a process that predates the baseline but is missing from it", () => {
    const usage = sample(
      [reading(1, "browser", 1)],
      [reading(1, "browser", 4), reading(3, "gpu", 100, START - 5_000)],
      30_000,
    );
    expect(usage?.byType).toEqual({ browser: 10 });
  });

  it("returns no usage when no time has passed", () => {
    const usage = sample(
      [reading(1, "browser", 1)],
      [reading(1, "browser", 2)],
      0,
    );
    expect(usage).toBeNull();
  });
});

describe("updateCpuPeaks", () => {
  it("keeps the highest value per key with the time it was reached", () => {
    const peaks = {};
    updateCpuPeaks(
      peaks,
      { byType: { browser: 5, tab: 40 }, uiRenderer: 30, previewRenderer: 10 },
      1000,
    );
    updateCpuPeaks(
      peaks,
      { byType: { browser: 2, tab: 60 }, uiRenderer: 15, previewRenderer: 45 },
      2000,
    );
    expect(peaks).toEqual({
      browser: { percent: 5, timestamp: 1000 },
      tab: { percent: 60, timestamp: 2000 },
      ui_renderer: { percent: 30, timestamp: 1000 },
      preview_renderer: { percent: 45, timestamp: 2000 },
    });
  });

  it("does not record the renderer split when it is unknown", () => {
    const peaks = updateCpuPeaks(
      {},
      { byType: { tab: 20 }, uiRenderer: null, previewRenderer: null },
      1000,
    );
    expect(peaks).toEqual({ tab: { percent: 20, timestamp: 1000 } });
  });
});
