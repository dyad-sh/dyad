/**
 * CPU use per Electron process, from the cumulative CPU time that
 * app.getAppMetrics() reports. Diffing cumulative time between heartbeats,
 * rather than reading percentCPUUsage, keeps the figures independent of
 * anything else that calls getAppMetrics(): percentCPUUsage covers only the
 * time since the previous call, whoever made it.
 */

export interface ProcessCpuReading {
  pid: number;
  // Electron process type, lower case: "browser", "tab", "gpu", "utility", ...
  type: string;
  // Milliseconds since the epoch. With pid, tells a reused pid apart.
  creationTime: number;
  // Seconds of CPU time since the process started. Undefined when the
  // platform does not report it.
  cumulativeSeconds: number | undefined;
}

export interface ProcessCpuBaseline {
  takenAt: number;
  secondsByProcess: Map<string, number>;
}

export interface ProcessCpuUsage {
  // Percent of one core, averaged since the previous heartbeat and summed
  // per process type. Can exceed 100 on a multi-core machine.
  byType: Record<string, number>;
  // The "tab" figure above, split by what each renderer hosts. Null when no
  // renderer was matched to either group, as during a reload.
  uiRenderer: number | null;
  previewRenderer: number | null;
}

function processKey(reading: ProcessCpuReading): string {
  return `${reading.pid}:${reading.creationTime}`;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * CPU use of each process type since the baseline, plus the baseline for
 * the next heartbeat. Usage is null on the first call and whenever no time
 * has passed.
 *
 * A process started since the baseline counts in full, since all of its CPU
 * time falls inside the interval; a renderer that keeps crashing and
 * restarting stays visible this way. A process that exited during the
 * interval is missing from the readings, so its last stretch of CPU time is
 * not counted.
 */
export function computeProcessCpuUsage(input: {
  readings: ProcessCpuReading[];
  baseline: ProcessCpuBaseline | null;
  now: number;
  uiPids: Set<number>;
  previewPids: Set<number>;
}): { usage: ProcessCpuUsage | null; baseline: ProcessCpuBaseline } {
  const { readings, baseline, now, uiPids, previewPids } = input;
  const secondsByProcess = new Map<string, number>();
  for (const reading of readings) {
    if (reading.cumulativeSeconds !== undefined) {
      secondsByProcess.set(processKey(reading), reading.cumulativeSeconds);
    }
  }
  const nextBaseline = { takenAt: now, secondsByProcess };

  const elapsedSeconds = baseline ? (now - baseline.takenAt) / 1000 : 0;
  if (!baseline || elapsedSeconds <= 0) {
    return { usage: null, baseline: nextBaseline };
  }

  const byType: Record<string, number> = {};
  let uiRenderer = 0;
  let previewRenderer = 0;
  let matchedRenderer = false;
  for (const reading of readings) {
    if (reading.cumulativeSeconds === undefined) {
      continue;
    }
    const previous = baseline.secondsByProcess.get(processKey(reading));
    let usedSeconds: number;
    if (previous !== undefined) {
      usedSeconds = reading.cumulativeSeconds - previous;
    } else if (reading.creationTime >= baseline.takenAt) {
      usedSeconds = reading.cumulativeSeconds;
    } else {
      // Older than the baseline yet absent from it: its CPU time inside
      // the interval is unknown.
      continue;
    }
    const percent = (Math.max(0, usedSeconds) / elapsedSeconds) * 100;
    byType[reading.type] = (byType[reading.type] ?? 0) + percent;
    if (reading.type !== "tab") {
      continue;
    }
    if (uiPids.has(reading.pid)) {
      matchedRenderer = true;
      uiRenderer += percent;
    } else if (previewPids.has(reading.pid)) {
      matchedRenderer = true;
      previewRenderer += percent;
    }
  }
  for (const key of Object.keys(byType)) {
    byType[key] = round1(byType[key]);
  }
  return {
    usage: {
      byType,
      uiRenderer: matchedRenderer ? round1(uiRenderer) : null,
      previewRenderer: matchedRenderer ? round1(previewRenderer) : null,
    },
    baseline: nextBaseline,
  };
}

export interface CpuPeak {
  percent: number;
  timestamp: number;
}

/**
 * Raises the session CPU peaks with this heartbeat's usage. Keys are the
 * Electron process types, plus ui_renderer and preview_renderer for the
 * split of "tab". Returns the same object, updated in place.
 */
export function updateCpuPeaks(
  peaks: Record<string, CpuPeak>,
  usage: ProcessCpuUsage,
  now: number,
): Record<string, CpuPeak> {
  const values: Record<string, number> = { ...usage.byType };
  if (usage.uiRenderer !== null) {
    values.ui_renderer = usage.uiRenderer;
  }
  if (usage.previewRenderer !== null) {
    values.preview_renderer = usage.previewRenderer;
  }
  for (const [key, percent] of Object.entries(values)) {
    if (percent > (peaks[key]?.percent ?? 0)) {
      peaks[key] = { percent, timestamp: now };
    }
  }
  return peaks;
}
