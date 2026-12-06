import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  PROCESS_SAMPLE_INTERVAL_MS,
  collectProcessCensusNow,
  getProcessSample,
  resetProcessSamplerForTesting,
  type ProcessSampleInput,
} from "@/utils/process_sampler";
import type { CensusEntry } from "@/utils/process_census";

const MAIN = 10;

const entriesFor = (pids: number[], cpuSeconds = 0): CensusEntry[] => [
  { pid: MAIN, ppid: 1, rssKb: 1024, cpuSeconds: 0, command: "dyad" },
  ...pids.map((pid) => ({
    pid,
    ppid: MAIN,
    rssKb: 1024 * 100,
    cpuSeconds,
    command: "node",
  })),
];

// Lets the sampler's then/finally chain settle after a snapshot resolves.
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function deferredSnapshot() {
  let resolve!: (entries: CensusEntry[]) => void;
  const promise = new Promise<CensusEntry[]>((r) => {
    resolve = r;
  });
  return { snapshot: () => promise, resolve };
}

function sample(
  devServerPids: number[],
  now: number,
  snapshot: ProcessSampleInput["snapshot"],
  systemCpuPercent: number | null = 10,
) {
  return getProcessSample({
    roots: {
      devServers: devServerPids.map((pid) => ({ appId: pid, pid })),
      mcpServers: [],
    },
    electronPids: [MAIN],
    mainPid: MAIN,
    now,
    systemCpuPercent,
    snapshot,
  });
}

describe("getProcessSample", () => {
  beforeEach(() => {
    resetProcessSamplerForTesting();
  });

  it("answers dev-server zeros at once but still takes a census", async () => {
    const snapshot = vi.fn(async () => entriesFor([]));
    expect(sample([], 1000, snapshot).devServers).toEqual({
      sampledAt: 1000,
      count: 0,
      totalMB: 0,
      maxMB: 0,
      maxProcessCount: 0,
    });
    expect(snapshot).toHaveBeenCalledTimes(1);
    await flush();
    expect(sample([], 2000, snapshot).census).not.toBeNull();
  });

  it("samples as soon as the pid set changes, not on the interval", async () => {
    const first = deferredSnapshot();
    expect(sample([100], 1000, first.snapshot).devServers).toBeNull();
    first.resolve(entriesFor([100]));
    await flush();
    expect(sample([100], 2000, first.snapshot).devServers).toMatchObject({
      count: 1,
      totalMB: 100,
    });

    // A second dev server starts: a fresh sample runs immediately, and the
    // old one is not reported for the new set in the meantime.
    const second = deferredSnapshot();
    expect(sample([100, 200], 3000, second.snapshot).devServers).toBeNull();
    second.resolve(entriesFor([100, 200]));
    await flush();
    expect(sample([100, 200], 4000, second.snapshot).devServers).toMatchObject({
      sampledAt: 3000,
      count: 2,
      totalMB: 200,
    });
  });

  it("discards dev-server memory that finishes after the pid set moved on", async () => {
    const stale = deferredSnapshot();
    sample([100], 1000, stale.snapshot);
    // The app stopped while the snapshot was running.
    sample([], 2000, stale.snapshot);
    stale.resolve(entriesFor([100]));
    await flush();
    expect(sample([], 3000, stale.snapshot).devServers).toMatchObject({
      count: 0,
    });
  });

  it("resamples an unchanged pid set only after the interval", async () => {
    const snapshot = vi.fn(async () => entriesFor([100]));
    sample([100], 0, snapshot);
    await flush();
    sample([100], 30_000, snapshot);
    expect(snapshot).toHaveBeenCalledTimes(1);
    sample([100], PROCESS_SAMPLE_INTERVAL_MS, snapshot);
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it("waits for the interval before retrying a failed snapshot", async () => {
    // A broken shell-out (PowerShell blocked, timeout) must not respawn on
    // every heartbeat.
    const snapshot = vi.fn(async () => {
      throw new Error("powershell unavailable");
    });
    expect(sample([100], 0, snapshot).devServers).toBeNull();
    await flush();
    sample([100], 30_000, snapshot);
    sample([100], 60_000, snapshot);
    expect(snapshot).toHaveBeenCalledTimes(1);
    sample([100], PROCESS_SAMPLE_INTERVAL_MS, snapshot);
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  it("takes a snapshot when CPU turns high and another when it drops", async () => {
    const snapshot = vi.fn(async () => entriesFor([]));
    sample([], 0, snapshot);
    await flush();
    // High, but too soon after the last snapshot.
    sample([], 30_000, snapshot, 95);
    expect(snapshot).toHaveBeenCalledTimes(1);
    sample([], 60_000, snapshot, 95);
    expect(snapshot).toHaveBeenCalledTimes(2);
    await flush();
    // Still high: no more until the interval.
    sample([], 90_000, snapshot, 95);
    expect(snapshot).toHaveBeenCalledTimes(2);
    // CPU drops, but too soon after the last snapshot: the next heartbeat
    // with normal CPU closes the busy period.
    sample([], 100_000, snapshot, 20);
    expect(snapshot).toHaveBeenCalledTimes(2);
    sample([], 120_000, snapshot, 20);
    expect(snapshot).toHaveBeenCalledTimes(3);
    await flush();
    // Normal CPU: nothing more until the interval.
    sample([], 180_000, snapshot, 20);
    expect(snapshot).toHaveBeenCalledTimes(3);
    // High again: a new busy period.
    sample([], 240_000, snapshot, 90);
    expect(snapshot).toHaveBeenCalledTimes(4);
  });

  it("reuses a recent census for an export only for the same servers", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(0);
      sample([100], 0, async () => entriesFor([100], 0));
      await flush();
      vi.setSystemTime(5_000);
      const snapshot = vi.fn(async () => entriesFor([100, 200], 1));
      // A second dev server started since the last snapshot.
      await collectProcessCensusNow({
        roots: {
          devServers: [
            { appId: 1, pid: 100 },
            { appId: 2, pid: 200 },
          ],
          mcpServers: [],
        },
        electronPids: [MAIN],
        mainPid: MAIN,
        snapshot,
      });
      expect(snapshot).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgets a root that exited before any snapshot found it", async () => {
    // The dev server is gone by the time the snapshot runs.
    sample([100], 0, async () => entriesFor([]));
    await flush();
    // Later, an unrelated program gets the same pid.
    sample([], PROCESS_SAMPLE_INTERVAL_MS, async () => [
      ...entriesFor([]),
      { pid: 100, ppid: 1, rssKb: 1024, cpuSeconds: 5, command: "Teams" },
    ]);
    await flush();
    const { census } = sample([], PROCESS_SAMPLE_INTERVAL_MS + 1, vi.fn());
    expect(census?.leftovers).toEqual([]);
  });

  it("keeps a root first reported while a snapshot was running", async () => {
    const running = deferredSnapshot();
    sample([], 0, running.snapshot);
    // The dev server starts mid-snapshot, and Dyad stops it before the
    // next one; its process keeps running.
    sample([100], 1000, running.snapshot);
    running.resolve(entriesFor([]));
    await flush();
    sample([], PROCESS_SAMPLE_INTERVAL_MS, async () => entriesFor([100]));
    await flush();
    const { census } = sample([], PROCESS_SAMPLE_INTERVAL_MS + 1, vi.fn());
    expect(census?.leftovers).toEqual([
      expect.objectContaining({ kind: "dev-server", pid: 100 }),
    ]);
  });

  it("measures CPU between two snapshots", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(0);
      sample([100], 0, async () => entriesFor([100], 10));
      await flush();
      vi.setSystemTime(PROCESS_SAMPLE_INTERVAL_MS);
      // 150 CPU-seconds over 300 s is half a core.
      sample([100], PROCESS_SAMPLE_INTERVAL_MS, async () =>
        entriesFor([100], 160),
      );
      await flush();
      const { census } = sample([100], PROCESS_SAMPLE_INTERVAL_MS + 1, vi.fn());
      expect(census?.intervalSeconds).toBe(300);
      expect(census?.devServers[0].cpuPercent).toBe(50);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("collectProcessCensusNow", () => {
  beforeEach(() => {
    resetProcessSamplerForTesting();
  });

  it("measures since the last periodic snapshot and leaves it in place", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(0);
      sample([100], 0, async () => entriesFor([100], 0));
      await flush();
      vi.setSystemTime(100_000);
      const input = {
        roots: { devServers: [{ appId: 1, pid: 100 }], mcpServers: [] },
        electronPids: [MAIN],
        mainPid: MAIN,
      };
      const now = await collectProcessCensusNow({
        ...input,
        snapshot: async () => entriesFor([100], 20),
      });
      expect(now?.census.devServers[0].cpuPercent).toBe(20);
      // Measured against the periodic snapshot again, not the export one.
      const again = await collectProcessCensusNow({
        ...input,
        snapshot: async () => entriesFor([100], 40),
      });
      expect(again?.census.devServers[0].cpuPercent).toBe(40);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns the periodic census when it is only seconds old", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(0);
      sample([100], 0, async () => entriesFor([100], 0));
      await flush();
      const periodic = sample([100], 1, vi.fn()).census;
      vi.setSystemTime(5_000);
      const snapshot = vi.fn(async () => entriesFor([100], 5));
      const now = await collectProcessCensusNow({
        roots: { devServers: [{ appId: 1, pid: 100 }], mcpServers: [] },
        electronPids: [MAIN],
        mainPid: MAIN,
        snapshot,
      });
      expect(snapshot).not.toHaveBeenCalled();
      expect(now?.census).toBe(periodic);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps its baseline when a periodic snapshot finishes meanwhile", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(0);
      sample([100], 0, async () => entriesFor([100], 0));
      await flush();
      // A periodic snapshot is running when the export starts.
      vi.setSystemTime(PROCESS_SAMPLE_INTERVAL_MS);
      const periodic = deferredSnapshot();
      sample([100], PROCESS_SAMPLE_INTERVAL_MS, periodic.snapshot);
      const result = await collectProcessCensusNow({
        roots: { devServers: [{ appId: 1, pid: 100 }], mcpServers: [] },
        electronPids: [MAIN],
        mainPid: MAIN,
        snapshot: async () => {
          // The periodic one lands first, seconds before the export's.
          periodic.resolve(entriesFor([100], 150));
          await flush();
          vi.setSystemTime(PROCESS_SAMPLE_INTERVAL_MS + 5_000);
          return entriesFor([100], 155);
        },
      });
      // Measured over the 305 s since the first snapshot, not the last 5 s.
      expect(result?.census.intervalSeconds).toBe(305);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves out a server first reported while its snapshot runs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(0);
      sample([100], 0, async () => entriesFor([100]));
      await flush();
      vi.setSystemTime(100_000);
      const result = await collectProcessCensusNow({
        roots: { devServers: [{ appId: 1, pid: 100 }], mcpServers: [] },
        electronPids: [MAIN],
        mainPid: MAIN,
        snapshot: async () => {
          // A heartbeat reports a new dev server mid-snapshot.
          sample([100, 200], 100_000, deferredSnapshot().snapshot);
          return entriesFor([100, 200]);
        },
      });
      expect(result?.census.leftovers).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to the periodic census only for the same servers", async () => {
    sample([100], 0, async () => entriesFor([100]));
    await flush();
    const failing = async () => {
      throw new Error("powershell timed out");
    };
    const input = { electronPids: [MAIN], mainPid: MAIN, snapshot: failing };
    await expect(
      collectProcessCensusNow({
        ...input,
        roots: { devServers: [{ appId: 1, pid: 100 }], mcpServers: [] },
      }),
    ).resolves.not.toBeNull();
    // Another dev server started since: the old grouping would mislead.
    await expect(
      collectProcessCensusNow({
        ...input,
        roots: {
          devServers: [
            { appId: 1, pid: 100 },
            { appId: 2, pid: 200 },
          ],
          mcpServers: [],
        },
      }),
    ).resolves.toBeNull();
  });

  it("is null when the snapshot fails and none was taken before", async () => {
    await expect(
      collectProcessCensusNow({
        roots: { devServers: [], mcpServers: [] },
        electronPids: [],
        mainPid: MAIN,
        snapshot: async () => {
          throw new Error("ps missing");
        },
      }),
    ).resolves.toBeNull();
  });
});
