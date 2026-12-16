import { describe, it, expect } from "vitest";
import {
  addScriptsFromPsArgs,
  buildProcessCensus,
  parseLinuxProcess,
  parsePsCensusTable,
  parsePsCpuTime,
  parseWindowsCensusTable,
  scriptOf,
  splitCommandLine,
  summarizeProcessCensus,
  withoutProcessTree,
  type CensusEntry,
  type TrackedProcess,
} from "@/utils/process_census";

describe("parsePsCpuTime", () => {
  it("reads Linux and macOS formats", () => {
    expect(parsePsCpuTime("00:01:05")).toBe(65);
    expect(parsePsCpuTime("1-02:03:04")).toBe(93_784);
    expect(parsePsCpuTime("1:05.32")).toBeCloseTo(65.32);
    expect(parsePsCpuTime("123:45.67")).toBeCloseTo(7425.67);
    expect(parsePsCpuTime("nonsense")).toBeNull();
  });
});

describe("parsePsCensusTable", () => {
  it("parses rows and keeps only the program name", () => {
    expect(
      parsePsCensusTable(
        [
          "  100     1  10240 00:00:03 node",
          "  101   100   2048     0:01.50 /Users/someone/Apps/My App.app/Contents/MacOS/My App",
          "garbage",
        ].join("\n"),
      ),
    ).toEqual([
      { pid: 100, ppid: 1, rssKb: 10240, cpuSeconds: 3, command: "node" },
      { pid: 101, ppid: 100, rssKb: 2048, cpuSeconds: 1.5, command: "My App" },
    ]);
  });
});

describe("parseLinuxProcess", () => {
  const units = { ticksPerSecond: 100, pageSizeKb: 4 };
  // pid (name) state ppid pgrp session tty tpgid flags minflt cminflt
  // majflt cmajflt utime stime cutime cstime priority nice threads
  // itreal starttime vsize rss ...
  const stat = (name: string, ppid: number, utime: number, stime: number) =>
    `100 (${name}) S ${ppid} 100 100 0 -1 4194304 500 0 0 0 ${utime} ${stime} 0 0 20 0 11 0 12345 1000000 2560 18446744073709551615`;

  it("reads parent, CPU in ticks and memory in pages", () => {
    expect(
      parseLinuxProcess(
        100,
        stat("node", 1, 250, 50),
        "/usr/bin/node\0/home/someone/app/node_modules/.bin/vite\0--port\x0032100\0",
        units,
      ),
    ).toEqual({
      pid: 100,
      ppid: 1,
      rssKb: 10240,
      cpuSeconds: 3,
      command: "node",
      script: "vite",
      startTime: 12345,
    });
  });

  it("keeps a program path with spaces whole", () => {
    expect(
      parseLinuxProcess(
        100,
        stat("tool", 1, 0, 0),
        "/home/someone/My Tools/tool\0--flag\0",
        units,
      )?.command,
    ).toBe("tool");
  });

  it("reads a name holding spaces and parentheses", () => {
    expect(
      parseLinuxProcess(100, stat("a) (b", 7, 100, 0), "", units),
    ).toMatchObject({ ppid: 7, cpuSeconds: 1, command: "[a) (b]" });
  });

  it("names kernel threads and rewritten titles by stat's name", () => {
    expect(
      parseLinuxProcess(100, stat("kworker/0:1", 2, 0, 0), "", units)?.command,
    ).toBe("[kworker]");
    expect(
      parseLinuxProcess(
        100,
        stat("postgres", 1, 0, 0),
        "postgres: checkpointer \0\0\0",
        units,
      )?.command,
    ).toBe("postgres");
  });

  it("names a zombie by its program, not as a kernel thread", () => {
    const zombie = stat("node", 1, 0, 0).replace(") S ", ") Z ");
    expect(parseLinuxProcess(100, zombie, "", units)?.command).toBe("node");
  });

  it("is null for a stat it cannot read", () => {
    expect(parseLinuxProcess(100, "garbage", "", units)).toBeNull();
  });
});

describe("scriptOf", () => {
  it("finds the script past the runtime's flags", () => {
    expect(
      scriptOf("node", ["--max-old-space-size=4096", "/a/b/server.js"]),
    ).toBe("server.js");
    expect(scriptOf("node", ["-r", "dotenv/config", "/a/index.mjs"])).toBe(
      "index.mjs",
    );
    expect(scriptOf("bun", ["run", "dev"])).toBe("dev");
    expect(scriptOf("python3", ["-m", "http.server"])).toBe("http.server");
    expect(scriptOf("node.exe", ["C:\\app\\worker.js"])).toBe("worker.js");
  });

  it("never returns inline code", () => {
    expect(scriptOf("node", ["-e", "secret()"])).toBeUndefined();
    expect(scriptOf("python", ["-c", "print(1)"])).toBeUndefined();
    expect(scriptOf("node", ["-pe", "require.resolve"])).toBeUndefined();
    expect(scriptOf("python3", ["-uc", "x.py"])).toBeUndefined();
    expect(scriptOf("ruby", ["-ne", "puts.rb"])).toBeUndefined();
    expect(scriptOf("node", ["--eval=1", "a.js"])).toBeUndefined();
    // The code attached to its flag.
    expect(scriptOf("python3", ["-cprint(1)", "key.abc"])).toBeUndefined();
    expect(scriptOf("python3", ["-uccode", "key.abc"])).toBeUndefined();
    expect(scriptOf("ruby", ["-eputs 1", "key.abc"])).toBeUndefined();
  });

  it("returns nothing for an argument that is not a file", () => {
    // The value of a flag it does not know: a URL, a token.
    expect(
      scriptOf("bun", ["--fetch-preconnect", "http://user:secret@host/a.js"]),
    ).toBeUndefined();
    expect(scriptOf("node", ["--token", "abc123", "a.js"])).toBeUndefined();
    expect(scriptOf("node", ["--x", "a b(c).js"])).toBeUndefined();
  });

  it("does not take a folder for the script", () => {
    expect(scriptOf("bun", ["--cwd", "apps/web", "run", "dev"])).toBe("dev");
    // A relative path without an extension is likely a flag's value.
    expect(scriptOf("node", ["--x", "apps/web"])).toBeUndefined();
    // Tools under node_modules/.bin run by full or ./ path.
    expect(scriptOf("node", ["./node_modules/.bin/vite"])).toBe("vite");
  });

  it("is only for script runtimes", () => {
    expect(scriptOf("chrome", ["/a/b/page.js"])).toBeUndefined();
  });
});

describe("splitCommandLine", () => {
  it("keeps quoted paths whole", () => {
    expect(
      splitCommandLine(
        '"C:\\Program Files\\nodejs\\node.exe" "C:\\My App\\x.js" --a',
      ),
    ).toEqual([
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\My App\\x.js",
      "--a",
    ]);
  });
});

describe("addScriptsFromPsArgs", () => {
  it("adds scripts to runtimes from a separate args listing", () => {
    const entries = parsePsCensusTable(
      [
        "  100     1  10240 0:03.00 /usr/local/bin/node",
        "  101     1   2048 0:01.50 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      ].join("\n"),
    );
    addScriptsFromPsArgs(
      entries,
      [
        "  100 /usr/local/bin/node /Users/someone/app/node_modules/.bin/next dev",
        "  101 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --flag",
      ].join("\n"),
    );
    expect(entries.map((e) => [e.command, e.script])).toEqual([
      ["node", "next"],
      ["Google Chrome", undefined],
    ]);
  });
});

describe("parseWindowsCensusTable", () => {
  it("ignores a byte-order mark at the start", () => {
    expect(
      parseWindowsCensusTable("\uFEFF4\t0\t40960\t0\t0\t0\tSystem\t"),
    ).toEqual([
      { pid: 4, ppid: 0, rssKb: 40, cpuSeconds: 0, command: "System" },
    ]);
  });

  it("converts private bytes to KB and 100 ns ticks to seconds", () => {
    expect(
      parseWindowsCensusTable(
        [
          "",
          "0\t0\t0\t0\t0\t0\tSystem Idle Process\t",
          '1234\t4\t104857600\t20000000\t10000000\t63900000000000\tnode.exe\t"C:\\Program Files\\nodejs\\node.exe" C:\\app\\server.js',
          "not a row",
        ].join("\r\n"),
      ),
    ).toEqual([
      {
        pid: 0,
        ppid: 0,
        rssKb: 0,
        cpuSeconds: 0,
        command: "System Idle Process",
      },
      {
        pid: 1234,
        ppid: 4,
        rssKb: 102400,
        cpuSeconds: 3,
        command: "node.exe",
        script: "server.js",
        startTime: 63900000000000,
      },
    ]);
  });

  it("finds the script after an unquoted executable path with spaces", () => {
    expect(
      parseWindowsCensusTable(
        "1234\t4\t0\t0\t0\t0\tnode.exe\tC:\\Program Files\\nodejs\\node.exe C:\\app\\server.js",
      )[0].script,
    ).toBe("server.js");
  });
});

describe("withoutProcessTree", () => {
  it("leaves out the snapshot's own process and its children", () => {
    const entries = [
      entry(MAIN, 1, "dyad", 0),
      entry(50, MAIN, "powershell.exe", 1),
      entry(51, 50, "conhost.exe", 0),
      entry(60, MAIN, "git", 0),
    ];
    expect(withoutProcessTree(entries, 50).map((e) => e.pid)).toEqual([
      MAIN,
      60,
    ]);
    expect(withoutProcessTree(entries, undefined)).toBe(entries);
  });
});

const MAIN = 10;
const entry = (
  pid: number,
  ppid: number,
  command: string,
  cpuSeconds: number,
  rssKb = 1024,
): CensusEntry => ({ pid, ppid, rssKb, cpuSeconds, command });

// Main (10) with Electron's GPU process (11), a dev server (20 -> 21), an
// MCP server (30), git (40), and two other programs.
const before = [
  entry(MAIN, 1, "dyad", 100),
  entry(11, MAIN, "dyad", 50),
  entry(20, MAIN, "npm", 1),
  entry(21, 20, "node", 10),
  entry(30, MAIN, "npx", 2),
  entry(40, MAIN, "git", 0),
  entry(90, 1, "Slack", 100),
  entry(91, 1, "bash", 5),
];

function census(
  current: CensusEntry[],
  options: {
    tracked?: Map<number, TrackedProcess>;
    roots?: Parameters<typeof buildProcessCensus>[0]["roots"];
  } = {},
) {
  return buildProcessCensus({
    current,
    sampledAt: 100_000,
    previous: { entries: before, sampledAt: 0 },
    mainPid: MAIN,
    electronPids: [MAIN, 11],
    roots: options.roots ?? {
      devServers: [{ appId: 7, pid: 20 }],
      mcpServers: [{ name: "github", pid: 30 }],
    },
    tracked: options.tracked ?? new Map(),
  });
}

describe("buildProcessCensus", () => {
  it("attributes CPU over the interval to each group", () => {
    // 100 s between snapshots: 50 CPU-seconds is 50% of one core.
    const { census: result, otherPrograms } = census([
      entry(MAIN, 1, "dyad", 200),
      entry(11, MAIN, "dyad", 150),
      entry(20, MAIN, "npm", 1),
      entry(21, 20, "node", 60),
      entry(30, MAIN, "npx", 12),
      entry(40, MAIN, "git", 5),
      entry(41, MAIN, "git", 3),
      entry(90, 1, "Slack", 180),
      entry(91, 1, "bash", 6),
    ]);

    expect(result.intervalSeconds).toBe(100);
    expect(result.devServers).toEqual([
      { appId: 7, pid: 20, processCount: 2, cpuPercent: 50, memoryMB: 2 },
    ]);
    expect(result.mcpServers).toEqual([
      { name: "github", pid: 30, processCount: 1, cpuPercent: 10, memoryMB: 1 },
    ]);
    // git 41 is new, so all 3 of its CPU-seconds count.
    expect(result.helpers).toEqual([
      { name: "git", processCount: 2, cpuPercent: 8, memoryMB: 2 },
    ]);
    expect(result.leftovers).toEqual([]);
    // bash still counts in the total, but at 1% it is not named.
    expect(result.otherProgramsCpuPercent).toBe(81);
    expect(otherPrograms.topByCpu.map((p) => [p.name, p.cpuPercent])).toEqual([
      ["Slack", 80],
    ]);
  });

  it("counts only the tools Dyad runs as helpers", () => {
    const { census: result, otherPrograms } = census([
      ...before,
      // A browser opened from a link, with its own child.
      entry(50, MAIN, "chrome.exe", 20),
      entry(51, 50, "chrome.exe", 10),
      // A shell running a command, and Dyad's crash handler.
      entry(60, MAIN, "cmd.exe", 0),
      entry(61, 60, "python.exe", 10),
      entry(70, MAIN, "dyad", 0),
    ]);
    expect(result.helpers.map((helper) => helper.name).sort()).toEqual([
      "cmd.exe",
      "dyad",
      "git",
      "python.exe",
    ]);
    expect(otherPrograms.topByCpu).toContainEqual(
      expect.objectContaining({
        name: "chrome.exe",
        processCount: 2,
        cpuPercent: 30,
      }),
    );
  });

  it("has no CPU without an earlier snapshot", () => {
    const result = buildProcessCensus({
      current: before,
      sampledAt: 100_000,
      previous: null,
      mainPid: MAIN,
      electronPids: [MAIN, 11],
      roots: { devServers: [{ appId: 7, pid: 20 }], mcpServers: [] },
      tracked: new Map(),
    });
    expect(result.census.intervalSeconds).toBeNull();
    expect(result.census.devServers[0].cpuPercent).toBeNull();
    expect(result.census.otherProgramsCpuPercent).toBeNull();
    expect(result.otherPrograms.topByCpu).toEqual([]);
  });

  it("counts a program's processes together", () => {
    const previous = [
      entry(MAIN, 1, "dyad", 0),
      entry(70, 1, "chrome", 0),
      entry(71, 70, "chrome", 0),
      entry(72, 70, "chrome", 0),
    ];
    const result = buildProcessCensus({
      // Each tab is under the 5% floor; the browser as a whole is not.
      current: [
        entry(MAIN, 1, "dyad", 0),
        entry(70, 1, "chrome", 3),
        entry(71, 70, "chrome", 4, 2048),
        entry(72, 70, "chrome", 2),
      ],
      sampledAt: 100_000,
      previous: { entries: previous, sampledAt: 0 },
      mainPid: MAIN,
      electronPids: [MAIN],
      roots: { devServers: [], mcpServers: [] },
      tracked: new Map(),
    });
    expect(result.otherPrograms.topByCpu).toEqual([
      { name: "chrome", processCount: 3, cpuPercent: 9, memoryMB: 4 },
    ]);
  });

  it("breaks a runtime down by script", () => {
    const node = (pid: number, cpuSeconds: number, script: string) => ({
      ...entry(pid, 1, "node", cpuSeconds),
      script,
    });
    const result = buildProcessCensus({
      current: [
        entry(MAIN, 1, "dyad", 0),
        node(80, 20, "next"),
        node(81, 4, "vite"),
        node(82, 4, "vite"),
        node(83, 1, "tsserver.js"),
        node(84, 1, "eslintServer.js"),
      ],
      sampledAt: 100_000,
      previous: {
        entries: [80, 81, 82, 83, 84].map((pid) => entry(pid, 1, "node", 0)),
        sampledAt: 0,
      },
      mainPid: MAIN,
      electronPids: [MAIN],
      roots: { devServers: [], mcpServers: [] },
      tracked: new Map(),
    });
    const [program] = result.otherPrograms.topByCpu;
    expect(program).toMatchObject({
      name: "node",
      processCount: 5,
      cpuPercent: 30,
    });
    // The three busiest scripts, each under the floor or not.
    expect(program.scripts?.map((s) => [s.script, s.cpuPercent])).toEqual([
      ["next", 20],
      ["vite", 8],
      ["tsserver.js", 1],
    ]);
  });

  it("counts all the CPU time of a process started since the last snapshot", () => {
    const { otherPrograms } = census([
      entry(MAIN, 1, "dyad", 100),
      entry(90, 1, "Slack", 100),
      entry(95, 1, "node", 60),
    ]);
    expect(otherPrograms.topByCpu).toEqual([
      expect.objectContaining({ name: "node", cpuPercent: 60 }),
    ]);
  });

  it("treats a reused pid as a new process", () => {
    // Slack's pid now belongs to Teams: its CPU time is not measured
    // against Slack's.
    const { otherPrograms } = census([
      entry(MAIN, 1, "dyad", 100),
      entry(90, 1, "Teams", 50),
    ]);
    expect(otherPrograms.topByCpu).toEqual([
      expect.objectContaining({ name: "Teams", cpuPercent: 50 }),
    ]);
  });

  it("treats a same-name process whose CPU time went down as new", () => {
    // Slack (100 CPU-seconds before) restarted under the same pid.
    const { otherPrograms } = census([
      entry(MAIN, 1, "dyad", 100),
      entry(90, 1, "Slack", 30),
    ]);
    expect(otherPrograms.topByCpu).toEqual([
      expect.objectContaining({ name: "Slack", cpuPercent: 30 }),
    ]);
  });

  it("reports a stopped dev server still running as a leftover", () => {
    const first = census(before);
    // The app was stopped: its root is gone from Dyad's list, but the
    // node child survived and was reparented.
    const { census: result } = census(
      [
        entry(MAIN, 1, "dyad", 100),
        entry(21, 1, "node", 40),
        entry(90, 1, "Slack", 100),
      ],
      { tracked: first.tracked, roots: { devServers: [], mcpServers: [] } },
    );
    expect(result.leftovers).toEqual([
      {
        kind: "dev-server",
        label: "app 7",
        pid: 21,
        name: "node",
        cpuPercent: 30,
        memoryMB: 1,
      },
    ]);
    // Not double counted as another program.
    expect(result.otherProgramsCpuPercent).toBe(0);
  });

  it("does not treat a reused pid as a leftover", () => {
    const first = census(before);
    const { census: result } = census([entry(21, 1, "python", 40)], {
      tracked: first.tracked,
      roots: { devServers: [], mcpServers: [] },
    });
    expect(result.leftovers).toEqual([]);
  });

  it("does not treat a pid reused under the same name as a leftover", () => {
    const first = census(before);
    // Another node got pid 21: its CPU time is below the old one's.
    const { census: result } = census([entry(21, 1, "node", 2)], {
      tracked: first.tracked,
      roots: { devServers: [], mcpServers: [] },
    });
    expect(result.leftovers).toEqual([]);
  });

  it("tells processes apart by start time where it is known", () => {
    const withStart = (e: CensusEntry, startTime: number) => ({
      ...e,
      startTime,
    });
    const result = buildProcessCensus({
      current: [
        entry(MAIN, 1, "dyad", 100),
        // Same process, renamed: only the CPU since counts.
        withStart(entry(90, 1, "Slack Helper", 130), 1),
        // A new process that reused the pid, with more CPU than the old.
        withStart(entry(91, 1, "bash", 60), 9),
      ],
      sampledAt: 100_000,
      previous: {
        entries: [
          withStart(entry(90, 1, "Slack", 100), 1),
          withStart(entry(91, 1, "bash", 5), 2),
        ],
        sampledAt: 0,
      },
      mainPid: MAIN,
      electronPids: [MAIN],
      roots: { devServers: [], mcpServers: [] },
      tracked: new Map(),
    });
    expect(
      result.otherPrograms.topByCpu.map((p) => [p.name, p.cpuPercent]),
    ).toEqual([
      ["bash", 60],
      ["Slack Helper", 30],
    ]);
  });

  it("finds a root known only from the heartbeat by pid", () => {
    const tracked = new Map<number, TrackedProcess>([
      [55, { kind: "mcp-server", label: "files", name: null }],
    ]);
    const { census: result } = census([entry(55, 1, "node", 1)], {
      tracked,
      roots: { devServers: [], mcpServers: [] },
    });
    expect(result.leftovers.map((l) => [l.label, l.pid])).toEqual([
      ["files", 55],
    ]);
  });

  it("leaves out Windows idle time", () => {
    const result = buildProcessCensus({
      current: [
        entry(0, 0, "System Idle Process", 900),
        entry(MAIN, 1, "dyad", 0),
      ],
      sampledAt: 100_000,
      previous: {
        entries: [
          entry(0, 0, "System Idle Process", 100),
          entry(MAIN, 1, "dyad", 0),
        ],
        sampledAt: 0,
      },
      mainPid: MAIN,
      electronPids: [MAIN],
      roots: { devServers: [], mcpServers: [] },
      tracked: new Map(),
    });
    expect(result.otherPrograms.topByCpu).toEqual([]);
  });
});

describe("summarizeProcessCensus", () => {
  it("totals each group and leaves out unknowns", () => {
    const { census: result } = census([
      entry(MAIN, 1, "dyad", 200),
      entry(20, MAIN, "npm", 1),
      entry(21, 20, "node", 60),
      entry(90, 1, "Slack", 180),
    ]);
    expect(summarizeProcessCensus(result)).toEqual({
      sampledAt: 100_000,
      intervalSeconds: 100,
      devServerCpuPercent: 50,
      leftoverCount: 0,
      otherProgramsCpuPercent: 80,
    });
  });
});
