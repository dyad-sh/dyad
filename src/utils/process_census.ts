import path from "node:path";
import {
  collectProcessTree,
  type PsProcessEntry,
} from "./process_memory_diagnostics";

/**
 * CPU and memory of the processes Electron's own metrics do not cover:
 * the dev servers and MCP servers Dyad starts, its other helpers (git,
 * shells, installs), processes it stopped that kept running, and the
 * busiest programs Dyad has nothing to do with.
 *
 * CPU comes from comparing two process-table snapshots, so it is the
 * average over the time between them, in percent of one core.
 */

const BYTES_PER_KB = 1024;
const KB_PER_MB = 1024;
// Win32_Process reports CPU time in 100-nanosecond units.
const WINDOWS_TICKS_PER_SECOND = 10_000_000;
const TOP_OTHER_PROGRAM_COUNT = 5;
// Programs below this (percent of one core) are left out of the list, so an
// idle machine names no programs at all.
const MIN_OTHER_PROGRAM_CPU_PERCENT = 5;

const TOP_SCRIPT_COUNT = 3;

/** A process-table row that also carries total CPU time since it started. */
export interface CensusEntry extends PsProcessEntry {
  cpuSeconds: number;
  // For a script runtime such as node or python: the file name of the
  // script it runs. Never a folder, and never inline code.
  script?: string;
}

/** CPU and memory of one script under a runtime such as node. */
export interface ScriptUsage {
  script: string;
  processCount: number;
  cpuPercent: number | null;
  memoryMB: number;
}

export interface CensusRoots {
  devServers: { appId: number; pid: number }[];
  mcpServers: { name: string; pid: number }[];
}

/** A dev server or MCP server Dyad started, as its root process saw it. */
export interface TrackedProcess {
  kind: "dev-server" | "mcp-server";
  label: string;
  // Null for a root only known from its pid; matched by pid alone.
  name: string | null;
}

export interface ProcessGroupUsage {
  processCount: number;
  // Null when no process in the group was in the earlier snapshot.
  cpuPercent: number | null;
  memoryMB: number;
}

export interface DyadProcessCensus {
  sampledAt: number;
  // Null for the first snapshot, which has nothing to compare against.
  intervalSeconds: number | null;
  devServers: ({ appId: number; pid: number } & ProcessGroupUsage)[];
  mcpServers: ({ name: string; pid: number } & ProcessGroupUsage)[];
  // Dyad's other child processes, grouped by program name. Runtimes such
  // as node also list their busiest scripts.
  helpers: ({ name: string; scripts?: ScriptUsage[] } & ProcessGroupUsage)[];
  // Processes from dev servers or MCP servers Dyad already stopped.
  leftovers: {
    kind: TrackedProcess["kind"];
    label: string;
    pid: number;
    name: string;
    cpuPercent: number | null;
    memoryMB: number;
  }[];
  // Every other program on the machine together.
  otherProgramsCpuPercent: number | null;
}

/**
 * The busiest programs Dyad did not start, at most five and only those
 * using a meaningful share of a core. All processes with the same name
 * count as one program, since browsers and editors run many. Names stay
 * out of telemetry.
 */
export interface OtherProgramsSample {
  sampledAt: number;
  intervalSeconds: number | null;
  topByCpu: {
    name: string;
    processCount: number;
    cpuPercent: number;
    memoryMB: number;
    // For runtimes such as node: which scripts the load came from.
    scripts?: ScriptUsage[];
  }[];
}

export interface ProcessCensusResult {
  census: DyadProcessCensus;
  otherPrograms: OtherProgramsSample;
  // What to remember for spotting leftovers in later snapshots.
  tracked: Map<number, TrackedProcess>;
}

// =============================================================================
// Parsers
// =============================================================================

/**
 * Parses ps `time` output: `[DD-][HH:]MM:SS[.ss]`. Linux prints whole
 * seconds (`00:01:05`, `1-02:03:04`), macOS hundredths (`1:05.32`).
 */
export function parsePsCpuTime(value: string): number | null {
  const match = value.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  return (
    Number(days ?? 0) * 86_400 +
    Number(hours ?? 0) * 3_600 +
    Number(minutes) * 60 +
    Number(seconds)
  );
}

// Runtimes whose processes are told apart by the script they run.
const SCRIPT_RUNTIMES = /^(node|nodejs|deno|bun|ruby|python[\d.]*w?)(\.exe)?$/i;
// Flags whose value is the next argument, not the script.
const FLAGS_WITH_VALUE = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--env-file",
  "-W",
  "-X",
]);
// Inline code: there is no script, and the code itself must never be sent.
// Short flags can be combined (`node -pe`, `python -uc`, `ruby -ne`).
const INLINE_CODE_FLAG = /^(-[A-Za-z]*[cep]|--eval|--print)$|^--(eval|print)=/;
// `bun run x`, `deno run x`: the subcommand is not the script.
const RUNTIME_SUBCOMMANDS = new Set(["run", "x", "exec"]);
const MAX_SCRIPT_NAME_LENGTH = 80;
// Only plain file-name characters, so a URL, a token or code never passes.
const SAFE_SCRIPT_NAME = /^[\w.-]+$/;

/**
 * The file name of the script a runtime process runs, from its arguments
 * (without the executable). Undefined for other programs, for inline code,
 * and whenever the argument does not look like a file: it may be the value
 * of a flag this function does not know.
 */
export function scriptOf(program: string, args: string[]): string | undefined {
  if (!SCRIPT_RUNTIMES.test(program)) return undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (INLINE_CODE_FLAG.test(arg)) return undefined;
    if (arg === "-m") {
      // python -m <module>
      return safeScriptName(args[i + 1], { bareNameOk: true });
    }
    if (FLAGS_WITH_VALUE.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith("-") || RUNTIME_SUBCOMMANDS.has(arg)) continue;
    // `bun run dev` names a package.json script, which has no extension.
    const afterSubcommand = i > 0 && RUNTIME_SUBCOMMANDS.has(args[i - 1]);
    return safeScriptName(arg, { bareNameOk: afterSubcommand });
  }
  return undefined;
}

// A script is a path or a name with an extension. A bare name is taken only
// after `-m` or a subcommand such as `run`. URLs never count.
function safeScriptName(
  arg: string | undefined,
  { bareNameOk }: { bareNameOk: boolean },
): string | undefined {
  if (!arg || arg.includes("://")) return undefined;
  const name = programName(arg);
  if (!SAFE_SCRIPT_NAME.test(name) || name.length > MAX_SCRIPT_NAME_LENGTH) {
    return undefined;
  }
  const looksLikeFile = /[\\/]/.test(arg) || /\.\w+$/.test(name);
  return looksLikeFile || bareNameOk ? name : undefined;
}

/** Splits a command line into arguments, honoring double quotes. */
export function splitCommandLine(line: string): string[] {
  const args: string[] = [];
  for (const match of line.matchAll(/"([^"]*)"|(\S+)/g)) {
    args.push(match[1] ?? match[2]);
  }
  return args;
}

/**
 * Adds the script to each runtime process, from `ps -axo pid=,args=`
 * output. macOS needs this second listing because `comm` and `args` can
 * both hold spaces, so they cannot share one.
 */
export function addScriptsFromPsArgs(
  entries: CensusEntry[],
  output: string,
): void {
  const argsByPid = new Map<number, string>();
  for (const line of output.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.+?)\s*$/);
    if (match) argsByPid.set(Number(match[1]), match[2]);
  }
  for (const entry of entries) {
    if (!SCRIPT_RUNTIMES.test(entry.command)) continue;
    const args = argsByPid.get(entry.pid);
    if (!args) continue;
    const tokens = splitCommandLine(args);
    // Skip past the executable, whose path may itself have been split.
    const executableEnd = tokens.findIndex(
      (token) => programName(token) === entry.command,
    );
    const script = scriptOf(entry.command, tokens.slice(executableEnd + 1));
    if (script) entry.script = script;
  }
}

/**
 * Parses `ps -axo pid=,ppid=,rss=,time=,<comm|args>=` output. macOS
 * `comm` is the executable path and may hold spaces. On Linux `comm` is
 * the main thread's name, which Node sets to "MainThread", so Linux asks
 * for `args` instead: the executable at its start names the program, and
 * the rest gives a runtime's script.
 */
export function parsePsCensusTable(
  output: string,
  options: { commandIsArgs?: boolean } = {},
): CensusEntry[] {
  const entries: CensusEntry[] = [];
  for (const line of output.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/);
    if (!match) continue;
    const cpuSeconds = parsePsCpuTime(match[4]);
    if (cpuSeconds === null) continue;
    let command = programName(match[5]);
    let script: string | undefined;
    // Kernel threads are listed as "[name]", which is kept whole.
    if (options.commandIsArgs && !match[5].startsWith("[")) {
      const [executable = "", ...args] = splitCommandLine(match[5]);
      command = programName(executable);
      script = scriptOf(command, args);
    }
    entries.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      rssKb: Number(match[3]),
      cpuSeconds,
      command,
      ...(script && { script }),
    });
  }
  return entries;
}

/**
 * Parses the Win32_Process query's tab-separated lines: pid, parent pid,
 * private bytes, kernel time, user time (100 ns units), name, and command
 * line. Name and command line can hold spaces, hence the tabs.
 */
export function parseWindowsCensusTable(output: string): CensusEntry[] {
  const entries: CensusEntry[] = [];
  // PowerShell may start UTF-8 output with a byte-order mark.
  for (const line of output.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const [pid, ppid, privateBytes, kernel, user, name, commandLine = ""] =
      line.split("\t");
    if (!name || ![pid, ppid, privateBytes, kernel, user].every(isDigits)) {
      continue;
    }
    const command = programName(name.trim());
    const script = scriptOf(command, splitCommandLine(commandLine).slice(1));
    entries.push({
      pid: Number(pid),
      ppid: Number(ppid),
      // rssKb holds private commit on Windows, as elsewhere in this folder.
      rssKb: Math.round(Number(privateBytes) / BYTES_PER_KB),
      cpuSeconds: (Number(kernel) + Number(user)) / WINDOWS_TICKS_PER_SECOND,
      command,
      ...(script && { script }),
    });
  }
  return entries;
}

function isDigits(value: string | undefined): boolean {
  return value !== undefined && /^\d+$/.test(value.trim());
}

// Executable paths can include the user's home folder; the program name is
// all the census needs.
function programName(command: string): string {
  if (command.startsWith("[")) return command;
  return path.posix.basename(command.replaceAll("\\", "/")) || command;
}

// =============================================================================
// Census
// =============================================================================

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function toMB(kb: number): number {
  return Math.round(kb / KB_PER_MB);
}

/**
 * Builds the census from the current snapshot and the one before it.
 *
 * Processes are attributed in this order: Electron's own processes (left
 * out, the heartbeat measures them itself), live dev-server and MCP-server trees,
 * leftovers of stopped ones, Dyad's other descendants, then everything
 * else as other programs.
 */
export function buildProcessCensus(input: {
  current: CensusEntry[];
  sampledAt: number;
  previous: { entries: CensusEntry[]; sampledAt: number } | null;
  mainPid: number;
  electronPids: number[];
  roots: CensusRoots;
  tracked: Map<number, TrackedProcess>;
}): ProcessCensusResult {
  const { current, sampledAt, previous, mainPid, roots, tracked } = input;
  const intervalSeconds =
    previous && sampledAt > previous.sampledAt
      ? (sampledAt - previous.sampledAt) / 1000
      : null;

  const previousByPid = new Map(
    (previous?.entries ?? []).map((entry) => [entry.pid, entry]),
  );
  const cpuOf = (entry: CensusEntry): number | null => {
    if (intervalSeconds === null) return null;
    const before = previousByPid.get(entry.pid);
    // A process missing from the last snapshot started since then, so all
    // its CPU time counts. So does one whose pid was reused: its name
    // changed, or its CPU time went down.
    const sameProcess =
      before !== undefined &&
      before.command === entry.command &&
      before.cpuSeconds <= entry.cpuSeconds;
    const used = entry.cpuSeconds - (sameProcess ? before.cpuSeconds : 0);
    return (used / intervalSeconds) * 100;
  };
  const usageOf = (entries: CensusEntry[]): ProcessGroupUsage => {
    let cpu: number | null = null;
    let kb = 0;
    for (const entry of entries) {
      const entryCpu = cpuOf(entry);
      if (entryCpu !== null) cpu = (cpu ?? 0) + entryCpu;
      kb += entry.rssKb;
    }
    return {
      processCount: entries.length,
      cpuPercent: cpu === null ? null : round1(cpu),
      memoryMB: toMB(kb),
    };
  };

  const byPid = new Map(current.map((entry) => [entry.pid, entry]));
  const claimed = new Set<number>();
  const claimTree = (rootPid: number): CensusEntry[] => {
    const tree = (collectProcessTree(rootPid, current) as CensusEntry[]).filter(
      (entry) => !claimed.has(entry.pid),
    );
    for (const entry of tree) claimed.add(entry.pid);
    return tree;
  };

  // Electron's own processes and anything under them (renderers fork from
  // the zygote on Linux). The main process itself is handled below, since
  // everything Dyad starts descends from it.
  for (const pid of input.electronPids) {
    if (pid !== mainPid) claimTree(pid);
  }
  claimed.add(mainPid);
  // Windows lists its idle time as a process; that is not load.
  for (const entry of current) {
    if (entry.pid === 0 && entry.command === "System Idle Process") {
      claimed.add(0);
    }
  }

  const nextTracked = new Map<number, TrackedProcess>();

  const devServers: DyadProcessCensus["devServers"] = [];
  for (const { appId, pid } of roots.devServers) {
    if (!byPid.has(pid)) continue;
    const tree = claimTree(pid);
    devServers.push({ appId, pid, ...usageOf(tree) });
    for (const entry of tree) {
      nextTracked.set(entry.pid, {
        kind: "dev-server",
        label: `app ${appId}`,
        name: entry.command,
      });
    }
  }
  const mcpServers: DyadProcessCensus["mcpServers"] = [];
  for (const { name, pid } of roots.mcpServers) {
    if (!byPid.has(pid)) continue;
    const tree = claimTree(pid);
    mcpServers.push({ name, pid, ...usageOf(tree) });
    for (const entry of tree) {
      nextTracked.set(entry.pid, {
        kind: "mcp-server",
        label: name,
        name: entry.command,
      });
    }
  }

  // A process seen in a dev-server or MCP tree before, still running with
  // the same name, but no longer under a live root. Its children count
  // too: on Windows they keep pointing at their stopped parent.
  const leftovers: DyadProcessCensus["leftovers"] = [];
  for (const [pid, owner] of tracked) {
    const entry = byPid.get(pid);
    if (!entry || claimed.has(pid)) continue;
    if (owner.name !== null && owner.name !== entry.command) continue;
    for (const member of claimTree(pid)) {
      const cpu = cpuOf(member);
      leftovers.push({
        kind: owner.kind,
        label: owner.label,
        pid: member.pid,
        name: member.command,
        cpuPercent: cpu === null ? null : round1(cpu),
        memoryMB: toMB(member.rssKb),
      });
      nextTracked.set(member.pid, { ...owner, name: member.command });
    }
  }

  // Everything else Dyad started: git, shells, package installs, its
  // PowerShell helpers. Grouped by program name.
  const helperEntries = new Map<string, CensusEntry[]>();
  for (const entry of claimTree(mainPid)) {
    if (entry.pid === mainPid) continue;
    const group = helperEntries.get(entry.command);
    if (group) group.push(entry);
    else helperEntries.set(entry.command, [entry]);
  }
  // The busiest scripts under a runtime, so "node" says which node.
  const scriptsOf = (entries: CensusEntry[]): ScriptUsage[] | undefined => {
    const byScript = new Map<string, CensusEntry[]>();
    for (const entry of entries) {
      if (!entry.script) continue;
      const group = byScript.get(entry.script);
      if (group) group.push(entry);
      else byScript.set(entry.script, [entry]);
    }
    if (byScript.size === 0) return undefined;
    return [...byScript]
      .map(([script, scriptEntries]) => ({
        script,
        ...usageOf(scriptEntries),
      }))
      .sort((a, b) => (b.cpuPercent ?? -1) - (a.cpuPercent ?? -1))
      .slice(0, TOP_SCRIPT_COUNT);
  };
  const withScripts = <T extends object>(
    group: T,
    entries: CensusEntry[],
  ): T & { scripts?: ScriptUsage[] } => {
    const scripts = scriptsOf(entries);
    return scripts ? { ...group, scripts } : group;
  };

  const helpers = [...helperEntries].map(([name, entries]) =>
    withScripts({ name, ...usageOf(entries) }, entries),
  );

  const others = current.filter((entry) => !claimed.has(entry.pid));
  const othersWithCpu = others
    .map((entry) => ({ entry, cpu: cpuOf(entry) }))
    .filter(
      (item): item is { entry: CensusEntry; cpu: number } => item.cpu !== null,
    );
  const otherProgramsCpuPercent =
    othersWithCpu.length > 0
      ? round1(othersWithCpu.reduce((sum, item) => sum + item.cpu, 0))
      : null;
  // The floor applies to a program's total: a browser spreads its load
  // over many processes that are each small.
  const otherProgramEntries = new Map<string, CensusEntry[]>();
  for (const entry of others) {
    const group = otherProgramEntries.get(entry.command);
    if (group) group.push(entry);
    else otherProgramEntries.set(entry.command, [entry]);
  }
  const topByCpu = [...otherProgramEntries]
    .map(([name, entries]) => ({ name, entries, ...usageOf(entries) }))
    .filter(
      (program): program is typeof program & { cpuPercent: number } =>
        program.cpuPercent !== null &&
        program.cpuPercent >= MIN_OTHER_PROGRAM_CPU_PERCENT,
    )
    .sort((a, b) => b.cpuPercent - a.cpuPercent)
    .slice(0, TOP_OTHER_PROGRAM_COUNT)
    .map(({ entries, ...program }) => withScripts(program, entries));

  const roundedInterval =
    intervalSeconds === null ? null : Math.round(intervalSeconds);
  return {
    census: {
      sampledAt,
      intervalSeconds: roundedInterval,
      devServers,
      mcpServers,
      helpers,
      leftovers,
      otherProgramsCpuPercent,
    },
    otherPrograms: {
      sampledAt,
      intervalSeconds: roundedInterval,
      topByCpu,
    },
    tracked: nextTracked,
  };
}

/** Scalar totals of a census, for the heartbeat snapshot and telemetry. */
export function summarizeProcessCensus(census: DyadProcessCensus): {
  sampledAt: number;
  intervalSeconds?: number;
  devServerCpuPercent?: number;
  mcpServerCpuPercent?: number;
  helperCpuPercent?: number;
  leftoverCount: number;
  leftoverCpuPercent?: number;
  otherProgramsCpuPercent?: number;
} {
  const total = (values: (number | null)[]): number | undefined => {
    const known = values.filter((value): value is number => value !== null);
    return known.length > 0
      ? round1(known.reduce((sum, value) => sum + value, 0))
      : undefined;
  };
  const optional = <K extends string>(key: K, value: number | undefined) =>
    value === undefined ? {} : ({ [key]: value } as Record<K, number>);
  return {
    sampledAt: census.sampledAt,
    ...optional("intervalSeconds", census.intervalSeconds ?? undefined),
    ...optional(
      "devServerCpuPercent",
      total(census.devServers.map((server) => server.cpuPercent)),
    ),
    ...optional(
      "mcpServerCpuPercent",
      total(census.mcpServers.map((server) => server.cpuPercent)),
    ),
    ...optional(
      "helperCpuPercent",
      total(census.helpers.map((helper) => helper.cpuPercent)),
    ),
    leftoverCount: census.leftovers.length,
    ...optional(
      "leftoverCpuPercent",
      total(census.leftovers.map((leftover) => leftover.cpuPercent)),
    ),
    ...optional(
      "otherProgramsCpuPercent",
      census.otherProgramsCpuPercent ?? undefined,
    ),
  };
}
