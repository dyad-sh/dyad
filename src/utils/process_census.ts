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

// Programs Dyad runs itself. A program Dyad's main process starts directly
// is a helper only if it is one of these or Dyad's own executable: on
// Windows, a browser opened from a link is Dyad's child too, but not its
// work. Best effort: a program missing here is counted with other programs.
const HELPER_PROGRAMS =
  /^(git|node|nodejs|npm|npx|pnpm|pnpx|yarn|corepack|bun|bunx|deno|cmd|powershell|pwsh|conhost|sh|bash|zsh|dash|claude|codex|docker|rg|ssh|ssh-keygen|security|attrib|taskkill|where|ps|getconf|chrome_crashpad_handler|chrome_crashpad)(\.exe)?$/i;

/** A process-table row that also carries total CPU time since it started. */
export interface CensusEntry extends PsProcessEntry {
  cpuSeconds: number;
  // For a script runtime such as node or python: the file name of the
  // script it runs. Never inline code.
  script?: string;
  // When the process started, where known: Linux and Windows, each in its
  // own units. Tells a process apart from a later one with the same pid.
  startTime?: number;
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
  "--cwd",
  "-W",
  "-X",
]);
// Inline code: there is no script, and the code itself must never be sent.
// Short flags can be combined (`node -pe`, `python -uc`) and the code
// attached (`python -c"code"`), so any short flag with c, e or p counts.
const INLINE_CODE_FLAG = /^-[A-Za-z]*[cep]|^--(eval|print)(=|$)/;
// `bun run x`, `deno run x`: the subcommand is not the script.
const RUNTIME_SUBCOMMANDS = new Set(["run", "x", "exec"]);
const MAX_SCRIPT_NAME_LENGTH = 80;
// Only plain file-name characters, so a URL, a token or code never passes.
const SAFE_SCRIPT_NAME = /^[\w.-]+$/;

/**
 * The file name of the script a runtime process runs, from its arguments
 * (without the executable). Undefined for other programs and for inline
 * code.
 *
 * Two rules of different strength. Only a plain file name is ever
 * returned, so code, URLs and tokens are never sent. Naming the right
 * script is best effort: after a flag this function does not know, the
 * name can be missing or, rarely, a folder's name instead.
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

// A script has an extension, or a full or `./` path as tools under
// node_modules/.bin have. A bare name is taken only after `-m` or a
// subcommand such as `run`. URLs never count.
function safeScriptName(
  arg: string | undefined,
  { bareNameOk }: { bareNameOk: boolean },
): string | undefined {
  if (!arg || arg.includes("://")) return undefined;
  const name = programName(arg);
  if (!SAFE_SCRIPT_NAME.test(name) || name.length > MAX_SCRIPT_NAME_LENGTH) {
    return undefined;
  }
  const looksLikeFile =
    /\.\w+$/.test(name) || /^(\/|\.\.?[\\/]|[A-Za-z]:[\\/]|\\\\)/.test(arg);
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
    const script = scriptOf(
      entry.command,
      argsAfterExecutable(splitCommandLine(args), entry.command),
    );
    if (script) entry.script = script;
  }
}

// The arguments after the executable, whose path may have been split at
// its spaces when it was not quoted.
function argsAfterExecutable(tokens: string[], program: string): string[] {
  const bare = (name: string) => name.toLowerCase().replace(/\.exe$/, "");
  const executable = tokens.findIndex(
    (token) => bare(programName(token)) === bare(program),
  );
  return tokens.slice(executable >= 0 ? executable + 1 : 1);
}

/**
 * Parses macOS `ps -axo pid=,ppid=,rss=,time=,comm=` output. `comm` is the
 * executable path and may hold spaces.
 */
export function parsePsCensusTable(output: string): CensusEntry[] {
  const entries: CensusEntry[] = [];
  for (const line of output.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/);
    if (!match) continue;
    const cpuSeconds = parsePsCpuTime(match[4]);
    if (cpuSeconds === null) continue;
    entries.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      rssKb: Number(match[3]),
      cpuSeconds,
      command: programName(match[5]),
    });
  }
  return entries;
}

export interface LinuxProcUnits {
  ticksPerSecond: number;
  pageSizeKb: number;
}

/**
 * One Linux process from `/proc/<pid>/stat` and `/proc/<pid>/cmdline`.
 * Null when stat cannot be read.
 *
 * cmdline separates arguments with NUL bytes, so a path with spaces stays
 * whole. It is empty for kernel threads, which are named `[name]` as `ps`
 * does, without the part after "/": a worker's name changes with its
 * task. A process that has exited but not been reaped (state Z) also has
 * an empty cmdline, and one that rewrote its title has a single string
 * with spaces; both are named by stat's name.
 */
export function parseLinuxProcess(
  pid: number,
  stat: string,
  cmdline: string,
  { ticksPerSecond, pageSizeKb }: LinuxProcUnits,
): CensusEntry | null {
  // The name sits in parentheses and may itself hold spaces or ")".
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const statName = stat.slice(open + 1, close);
  // Fields after the name, from 0: state, ppid, ..., utime (11),
  // stime (12), ..., start time (19), vsize, rss in pages (21).
  const fields = stat.slice(close + 2).split(" ");
  const ppid = Number(fields[1]);
  const ticks = Number(fields[11]) + Number(fields[12]);
  const startTime = Number(fields[19]);
  const rssPages = Number(fields[21]);
  if (![ppid, ticks, startTime, rssPages].every(Number.isFinite)) return null;

  const args = cmdline.split("\0");
  while (args.length > 0 && args[args.length - 1] === "") args.pop();
  let command: string;
  let script: string | undefined;
  if (args.length === 0) {
    command = fields[0] === "Z" ? statName : `[${statName.split("/")[0]}]`;
  } else if (args.length === 1 && args[0].includes(" ")) {
    command = statName;
  } else {
    command = programName(args[0]);
    script = scriptOf(command, args.slice(1));
  }
  return {
    pid,
    ppid,
    rssKb: rssPages * pageSizeKb,
    cpuSeconds: ticks / ticksPerSecond,
    command,
    ...(script && { script }),
    startTime,
  };
}

/**
 * Parses the Win32_Process query's tab-separated lines: pid, parent pid,
 * private bytes, kernel time, user time (100 ns units), start time (ms,
 * 0 when unknown), name, and command line. Name and command line can hold
 * spaces, hence the tabs.
 */
export function parseWindowsCensusTable(output: string): CensusEntry[] {
  const entries: CensusEntry[] = [];
  // PowerShell may start UTF-8 output with a byte-order mark.
  for (const line of output.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const [
      pid,
      ppid,
      privateBytes,
      kernel,
      user,
      started,
      name,
      commandLine = "",
    ] = line.split("\t");
    if (
      !name ||
      ![pid, ppid, privateBytes, kernel, user, started].every(isDigits)
    ) {
      continue;
    }
    const command = programName(name.trim());
    const script = scriptOf(
      command,
      argsAfterExecutable(splitCommandLine(commandLine), command),
    );
    const startTime = Number(started);
    entries.push({
      pid: Number(pid),
      ppid: Number(ppid),
      // rssKb holds private commit on Windows, as elsewhere in this folder.
      rssKb: Math.round(Number(privateBytes) / BYTES_PER_KB),
      cpuSeconds: (Number(kernel) + Number(user)) / WINDOWS_TICKS_PER_SECOND,
      command,
      ...(script && { script }),
      ...(startTime > 0 && { startTime }),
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
 * A snapshot without the process that took it, and anything under it (on
 * Windows, PowerShell's console host). That is the cost of measuring, not
 * load, and as a new process all of its CPU would otherwise count.
 */
export function withoutProcessTree(
  entries: CensusEntry[],
  pid: number | undefined,
): CensusEntry[] {
  if (pid === undefined) return entries;
  const own = new Set(collectProcessTree(pid, entries).map((e) => e.pid));
  return entries.filter((entry) => !own.has(entry.pid));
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
  // The last snapshot's entry for this same process. Undefined when the
  // process started since, including when its pid was reused: the start
  // time differs or, where it is unknown, the name changed or the CPU time
  // went down.
  const earlierOf = (entry: CensusEntry): CensusEntry | undefined => {
    const before = previousByPid.get(entry.pid);
    if (!before) return undefined;
    if (before.startTime !== undefined && entry.startTime !== undefined) {
      return before.startTime === entry.startTime ? before : undefined;
    }
    return before.command === entry.command &&
      before.cpuSeconds <= entry.cpuSeconds
      ? before
      : undefined;
  };
  const cpuOf = (entry: CensusEntry): number | null => {
    if (intervalSeconds === null) return null;
    // A process that started since the last snapshot: all its CPU counts.
    const used = entry.cpuSeconds - (earlierOf(entry)?.cpuSeconds ?? 0);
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

  // A process seen in a dev-server or MCP tree before, still the same
  // process, but no longer under a live root. Its children count too: on
  // Windows they keep pointing at their stopped parent.
  const leftovers: DyadProcessCensus["leftovers"] = [];
  for (const [pid, owner] of tracked) {
    const entry = byPid.get(pid);
    if (!entry || claimed.has(pid)) continue;
    // A root known only from the heartbeat has no earlier entry to match.
    if (owner.name !== null && !earlierOf(entry)) continue;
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

  // The tools Dyad runs, with everything they start: git, shells, package
  // installs, its PowerShell helpers. Grouped by program name.
  const helperEntries = new Map<string, CensusEntry[]>();
  const mainCommand = byPid.get(mainPid)?.command;
  for (const child of current) {
    if (child.ppid !== mainPid || claimed.has(child.pid)) continue;
    if (
      child.command !== mainCommand &&
      !HELPER_PROGRAMS.test(programName(child.command))
    ) {
      continue;
    }
    for (const entry of claimTree(child.pid)) {
      const group = helperEntries.get(entry.command);
      if (group) group.push(entry);
      else helperEntries.set(entry.command, [entry]);
    }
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
