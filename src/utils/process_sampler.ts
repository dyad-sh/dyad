import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import log from "electron-log";
import { buildWindowsCommandInvocation } from "../ipc/utils/windows_command";
import {
  summarizeDevServerMemory,
  type DevServerMemorySample,
} from "./dev_server_memory";
import {
  addScriptsFromPsArgs,
  buildProcessCensus,
  parseLinuxProcess,
  parsePsCensusTable,
  parseWindowsCensusTable,
  type CensusEntry,
  type CensusRoots,
  type DyadProcessCensus,
  type LinuxProcUnits,
  type OtherProgramsSample,
  type TrackedProcess,
  withoutProcessTree,
} from "./process_census";

const logger = log.scope("process_sampler");

// Every process's full command line; a browser's can be several KB each.
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const PROC_READ_BATCH_SIZE = 32;
// `ps` returns at once; PowerShell needs a few seconds just to start.
const PS_TIMEOUT_MS = 3_000;
// With every core busy, a 2-core machine took about 12 s, mostly waiting
// for CPU; waiting longer does not use more. Nothing waits on a periodic
// snapshot, so it only gives up when PowerShell is stuck.
const POWERSHELL_TIMEOUT_MS = 60_000;
// A session export waits for its snapshot, so it gives up sooner and uses
// the last periodic one instead.
const EXPORT_POWERSHELL_TIMEOUT_MS = 15_000;
const MIN_EXPORT_INTERVAL_MS = 30_000;

// A full process-table snapshot costs a shell-out (and on Windows a
// PowerShell start-up), so it is taken every few minutes rather than on
// every 30s heartbeat. The cadence does not change under load: the extra
// work would land exactly when the machine can least afford it. The one
// exception is a busy period: an extra snapshot when the machine's CPU
// turns high, and another once it drops, so the busy period lies between
// two snapshots and is measured on its own.
export const PROCESS_SAMPLE_INTERVAL_MS = 5 * 60_000;
export const HIGH_SYSTEM_CPU_PERCENT = 80;
const HIGH_CPU_MIN_GAP_MS = 60_000;

export interface ProcessSampleInput {
  roots: CensusRoots;
  // Every process Electron reports, the main process included.
  electronPids: number[];
  mainPid: number;
  now: number;
  // Whole-machine CPU from the heartbeat; null while it is warming up.
  systemCpuPercent: number | null;
  snapshot?: () => Promise<CensusEntry[]>;
}

// =============================================================================
// Collector
// =============================================================================

// Output, and the pid of the process that produced it.
function execCapture(
  file: string,
  args: string[],
  timeoutMs: number,
  verbatimArguments?: boolean,
): Promise<{ stdout: string; pid: number | undefined }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        windowsHide: true,
        windowsVerbatimArguments: verbatimArguments,
      },
      (error, stdout) => {
        if (error) {
          reject(error);
        } else {
          resolve({ stdout, pid: child.pid });
        }
      },
    );
  });
}

export async function snapshotProcessTable({
  powershellTimeoutMs = POWERSHELL_TIMEOUT_MS,
}: { powershellTimeoutMs?: number } = {}): Promise<CensusEntry[]> {
  if (process.platform === "win32") {
    const systemRoot =
      process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
    const powershell = path.join(
      systemRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    // execFile hands the whole command to PowerShell as one argument, so
    // it holds no double quotes. Fields are joined with tabs ([char]9)
    // because Name and CommandLine can contain spaces. Output is UTF-8 so
    // names outside the console code page survive. The start time is in
    // milliseconds, 0 when Windows does not give one.
    const invocation = buildWindowsCommandInvocation(powershell, [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}; Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,PrivatePageCount,KernelModeTime,UserModeTime,CreationDate,Name,CommandLine | ForEach-Object { $_.ProcessId, $_.ParentProcessId, $_.PrivatePageCount, $_.KernelModeTime, $_.UserModeTime, [long]($_.CreationDate.Ticks / 10000), $_.Name, $_.CommandLine -join [char]9 }",
    ]);
    const { stdout, pid } = await execCapture(
      invocation.command,
      invocation.args,
      powershellTimeoutMs,
      invocation.useVerbatimArguments,
    );
    return withoutProcessTree(parseWindowsCensusTable(stdout), pid);
  }
  if (process.platform === "linux") return snapshotLinuxProcesses();
  const { stdout, pid } = await execCapture(
    "ps",
    ["-axo", "pid=,ppid=,rss=,time=,comm="],
    PS_TIMEOUT_MS,
  );
  const entries = withoutProcessTree(parsePsCensusTable(stdout), pid);
  // Runtimes' scripts come from a second listing, since `comm` and `args`
  // can both hold spaces. Without it, only the scripts are missing.
  try {
    addScriptsFromPsArgs(
      entries,
      (await execCapture("ps", ["-axo", "pid=,args="], PS_TIMEOUT_MS)).stdout,
    );
  } catch (error) {
    logger.debug("Could not read process command lines:", error);
  }
  return entries;
}

// Clock ticks per second and page size, the units of /proc/<pid>/stat.
// Nearly always 100 and 4 KB; getconf is asked once in case they differ.
let linuxUnits: Promise<LinuxProcUnits> | null = null;

async function getconf(name: string, fallback: number): Promise<number> {
  try {
    const value = Number(
      (await execCapture("getconf", [name], PS_TIMEOUT_MS)).stdout.trim(),
    );
    return value > 0 ? value : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Linux reads /proc directly rather than running `ps`: it gives CPU time in
 * clock ticks rather than whole seconds, and each process's arguments
 * whole, so a program path with spaces is named correctly.
 */
async function snapshotLinuxProcesses(): Promise<CensusEntry[]> {
  linuxUnits ??= Promise.all([
    getconf("CLK_TCK", 100),
    getconf("PAGESIZE", 4096),
  ]).then(([ticksPerSecond, pageSize]) => ({
    ticksPerSecond,
    pageSizeKb: pageSize / 1024,
  }));
  const units = await linuxUnits;
  const pids = (await fs.readdir("/proc")).filter((name) => /^\d+$/.test(name));
  const entries: CensusEntry[] = [];
  // A batch at a time, so only a few files are open at once.
  for (let i = 0; i < pids.length; i += PROC_READ_BATCH_SIZE) {
    const batch = await Promise.all(
      pids
        .slice(i, i + PROC_READ_BATCH_SIZE)
        .map((pid) => readLinuxProcess(Number(pid), units)),
    );
    for (const entry of batch) if (entry) entries.push(entry);
  }
  return entries;
}

async function readLinuxProcess(
  pid: number,
  units: LinuxProcUnits,
): Promise<CensusEntry | null> {
  try {
    const [stat, cmdline] = await Promise.all([
      fs.readFile(`/proc/${pid}/stat`, "utf8"),
      fs.readFile(`/proc/${pid}/cmdline`, "utf8"),
    ]);
    return parseLinuxProcess(pid, stat, cmdline, units);
  } catch {
    // It exited while being read, or is hidden from this user.
    return null;
  }
}

// =============================================================================
// Periodic sampling
// =============================================================================

interface Snapshot {
  entries: CensusEntry[];
  sampledAt: number;
}

// The last periodic snapshot: the CPU baseline for the next one, and for
// an on-demand census taken when a session is exported.
let previousSnapshot: Snapshot | null = null;
let latestCensus: DyadProcessCensus | null = null;
let latestOtherPrograms: OtherProgramsSample | null = null;
// Dev-server and MCP-server processes seen so far, for spotting the ones
// still running after Dyad stopped them.
let tracked = new Map<number, TrackedProcess>();
// When each root not yet seen by a snapshot was first reported.
let unseenRootsSince = new Map<number, number>();

// Dev-server memory is keyed by the set of root pids it measured, so a
// sample for dev servers that have since stopped or restarted is never
// reported as if it described the current ones.
let latestDevServers: DevServerMemorySample | null = null;
let latestDevServersKey: string | null = null;
// The root pid sets of the most recent heartbeat, and of the last
// snapshot started. A changed set starts a snapshot at once; after a
// failure the interval applies, so a broken shell-out cannot respawn on
// every heartbeat.
let requestedDevServersKey: string | null = null;
let attemptedRootsKey: string | null = null;
let sampleInFlight = false;
let lastSampleStartedAt = 0;
// Whether CPU was high when the last snapshot started. While it is, the
// next heartbeat with normal CPU takes a snapshot to close the busy period.
let highCpuSampled = false;
// The roots of the census in latestCensus.
let latestCensusRootsKey: string | null = null;

function pidSetKey(pids: number[]): string {
  return [...pids].sort((a, b) => a - b).join(",");
}

function rootsKey(roots: CensusRoots): string {
  return `${pidSetKey(roots.devServers.map(({ pid }) => pid))}|${pidSetKey(
    roots.mcpServers.map(({ pid }) => pid),
  )}`;
}

// Roots are known from the heartbeat before any snapshot sees them, so one
// stopped between two snapshots can still be found running later.
function trackRoots(roots: CensusRoots, now: number): void {
  for (const { appId, pid } of roots.devServers) {
    if (!tracked.has(pid)) {
      unseenRootsSince.set(pid, now);
      tracked.set(pid, {
        kind: "dev-server",
        label: `app ${appId}`,
        name: null,
      });
    }
  }
  for (const { name, pid } of roots.mcpServers) {
    if (!tracked.has(pid)) {
      unseenRootsSince.set(pid, now);
      tracked.set(pid, { kind: "mcp-server", label: name, name: null });
    }
  }
}

export interface ProcessSample {
  devServers: DevServerMemorySample | null;
  census: DyadProcessCensus | null;
}

/**
 * The latest process census and dev-server memory, starting a new snapshot
 * in the background when one is due. Never blocks the heartbeat: the
 * shell-out runs asynchronously and lands in a later heartbeat.
 *
 * A snapshot is due on the first call, when the set of dev-server or
 * MCP-server roots changes, every PROCESS_SAMPLE_INTERVAL_MS, when the
 * machine's CPU turns high, and when it drops again.
 */
export function getProcessSample(input: ProcessSampleInput): ProcessSample {
  const { roots, now, systemCpuPercent } = input;
  const devServersKey = pidSetKey(roots.devServers.map(({ pid }) => pid));
  requestedDevServersKey = devServersKey;
  trackRoots(roots, now);

  if (roots.devServers.length === 0) {
    // No dev server: the answer is known without a snapshot.
    latestDevServers = {
      sampledAt: now,
      count: 0,
      totalMB: 0,
      maxMB: 0,
      maxProcessCount: 0,
    };
    latestDevServersKey = devServersKey;
  }

  const highCpu =
    systemCpuPercent !== null && systemCpuPercent >= HIGH_SYSTEM_CPU_PERCENT;
  const key = rootsKey(roots);
  // CPU turned high, or dropped after a snapshot taken while it was high.
  const busyPeriodEdge = highCpu !== highCpuSampled;
  const due =
    key !== attemptedRootsKey ||
    now - lastSampleStartedAt >= PROCESS_SAMPLE_INTERVAL_MS ||
    (busyPeriodEdge && now - lastSampleStartedAt >= HIGH_CPU_MIN_GAP_MS);
  if (!sampleInFlight && due) {
    highCpuSampled = highCpu;
    startSample(input, devServersKey, key);
  }

  return {
    devServers: latestDevServersKey === devServersKey ? latestDevServers : null,
    census: latestCensus,
  };
}

function startSample(
  input: ProcessSampleInput,
  devServersKey: string,
  key: string,
): void {
  const { roots, now, snapshot = snapshotProcessTable } = input;
  sampleInFlight = true;
  attemptedRootsKey = key;
  lastSampleStartedAt = now;
  void snapshot()
    .then((entries) => {
      const sampledAt = Date.now();
      const result = buildProcessCensus({
        current: entries,
        sampledAt,
        previous: previousSnapshot,
        mainPid: input.mainPid,
        electronPids: input.electronPids,
        roots,
        tracked,
      });
      previousSnapshot = { entries, sampledAt };
      latestCensus = result.census;
      latestCensusRootsKey = key;
      latestOtherPrograms = result.otherPrograms;
      // A root this snapshot did not find has exited and is forgotten,
      // unless it was first reported after the snapshot started.
      for (const [pid, owner] of tracked) {
        const since = unseenRootsSince.get(pid);
        if (
          owner.name === null &&
          !result.tracked.has(pid) &&
          since !== undefined &&
          since > now
        ) {
          result.tracked.set(pid, owner);
        }
      }
      tracked = result.tracked;
      for (const pid of unseenRootsSince.keys()) {
        if (tracked.get(pid)?.name !== null) unseenRootsSince.delete(pid);
      }
      if (requestedDevServersKey === devServersKey) {
        latestDevServers = summarizeDevServerMemory(
          roots.devServers.map(({ pid }) => pid),
          entries,
          now,
        );
        latestDevServersKey = devServersKey;
        logger.debug("Dev server memory:", latestDevServers);
      } else {
        logger.debug("Discarding dev server memory sample for stale pids");
      }
    })
    .catch((error) => {
      logger.warn("Failed to sample processes:", error);
    })
    .finally(() => {
      sampleInFlight = false;
    });
}

/**
 * A census taken now, for a session export: CPU is averaged since the last
 * periodic snapshot, so it describes the minutes just before the report.
 * Leaves the periodic baseline alone. When that snapshot is only seconds
 * old, its own census is returned instead, since CPU averaged over a few
 * seconds says little. Null if the snapshot fails.
 */
export async function collectProcessCensusNow(
  input: Omit<ProcessSampleInput, "now" | "systemCpuPercent">,
): Promise<{
  census: DyadProcessCensus;
  otherPrograms: OtherProgramsSample;
} | null> {
  const {
    snapshot = () =>
      snapshotProcessTable({
        powershellTimeoutMs: EXPORT_POWERSHELL_TIMEOUT_MS,
      }),
  } = input;
  // The periodic census, if it is for the current dev servers and MCP
  // servers.
  const periodic = () =>
    latestCensus &&
    latestOtherPrograms &&
    latestCensusRootsKey === rootsKey(input.roots)
      ? { census: latestCensus, otherPrograms: latestOtherPrograms }
      : null;
  if (
    previousSnapshot &&
    Date.now() - previousSnapshot.sampledAt < MIN_EXPORT_INTERVAL_MS &&
    !sampleInFlight
  ) {
    const recent = periodic();
    if (recent) return recent;
  }
  // Fixed before the snapshot runs, so a periodic one finishing meanwhile
  // cannot shorten the interval to a few seconds.
  const baseline = previousSnapshot;
  const baselineTracked = new Map(tracked);
  try {
    const entries = await snapshot();
    const { census, otherPrograms } = buildProcessCensus({
      current: entries,
      sampledAt: Date.now(),
      previous: baseline,
      mainPid: input.mainPid,
      electronPids: input.electronPids,
      roots: input.roots,
      tracked: baselineTracked,
    });
    return { census, otherPrograms };
  } catch (error) {
    logger.warn("Failed to take a process census:", error);
    // The periodic one is older but better than nothing; grouped under
    // other servers, it would mislead.
    return periodic();
  }
}

export function resetProcessSamplerForTesting(): void {
  previousSnapshot = null;
  latestCensus = null;
  latestOtherPrograms = null;
  tracked = new Map();
  unseenRootsSince = new Map();
  latestDevServers = null;
  latestDevServersKey = null;
  requestedDevServersKey = null;
  attemptedRootsKey = null;
  sampleInFlight = false;
  lastSampleStartedAt = 0;
  highCpuSampled = false;
  latestCensusRootsKey = null;
}
