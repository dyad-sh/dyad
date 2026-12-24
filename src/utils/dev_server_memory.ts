import {
  collectProcessTree,
  type PsProcessEntry,
} from "./process_memory_diagnostics";

const KB_PER_MB = 1024;

/**
 * Memory of the dev servers Dyad launched, each measured as the whole
 * process tree under the spawned root (npm, node, vite, esbuild, ...).
 * On Windows the metric is private commit (Win32_Process.PrivatePageCount);
 * on macOS and Linux it is RSS, the closest analog ps offers.
 */
export interface DevServerMemorySample {
  sampledAt: number;
  // Dev servers with a live root pid at sample time.
  count: number;
  totalMB: number;
  // The largest single dev server, and how many processes it had grown to.
  maxMB: number;
  maxProcessCount: number;
}

export function summarizeDevServerMemory(
  rootPids: number[],
  entries: PsProcessEntry[],
  sampledAt: number,
): DevServerMemorySample {
  let count = 0;
  let totalKb = 0;
  let maxKb = 0;
  let maxProcessCount = 0;
  for (const pid of rootPids) {
    // A root missing from the snapshot exited between the pid list and
    // the snapshot, so it is not a running dev server any more. Checked
    // explicitly: the tree walk still finds the children of a vanished
    // root through their parent pid.
    if (!entries.some((entry) => entry.pid === pid)) {
      continue;
    }
    const tree = collectProcessTree(pid, entries);
    count++;
    const treeKb = tree.reduce((sum, entry) => sum + entry.rssKb, 0);
    totalKb += treeKb;
    if (treeKb > maxKb) {
      maxKb = treeKb;
      maxProcessCount = tree.length;
    }
  }
  return {
    sampledAt,
    count,
    totalMB: Math.round(totalKb / KB_PER_MB),
    maxMB: Math.round(maxKb / KB_PER_MB),
    maxProcessCount,
  };
}
