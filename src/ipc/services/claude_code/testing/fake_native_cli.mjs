// Fake Claude Code CLI for native-harness runtime tests. Speaks the subset of
// the stream-json protocol Dyad uses: initialize (hook registration),
// can_use_tool, hook_callback, tool events and result. Like the real CLI with
// a background Bash task, it does NOT exit after its result; it also starts a
// long-running child process, whose pid it writes to the --fake-pid-file path (Dyad strips the CLI's
// environment, so tests cannot pass it as a variable), so the
// test can check that Dyad's process cleanup reaches grandchildren too.
// It models an allowed call only: it runs the hooks and reports the
// permission answer, but does not skip the tool when Dyad denies it.
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const sessionId = flag("--session-id") ?? flag("--resume") ?? randomUUID();
// Like the real CLI: --tools replaces the default set, and names the CLI
// does not have are ignored.
const DEFAULT_TOOLS = [
  "Read",
  "Write",
  "Edit",
  "Bash",
  "Task",
  "Skill",
  "CronCreate",
];
const KNOWN_TOOLS = new Set([
  ...DEFAULT_TOOLS,
  "Glob",
  "Grep",
  "ToolSearch",
  "NotebookEdit",
  "Agent",
  "WebSearch",
]);
const tools = args.includes("--tools")
  ? (flag("--tools") ?? "").split(",").filter((name) => KNOWN_TOOLS.has(name))
  : DEFAULT_TOOLS;
const write = (event) => process.stdout.write(JSON.stringify(event) + "\n");

const pending = new Map();
const request = (body) =>
  new Promise((resolve) => {
    const id = randomUUID();
    pending.set(id, resolve);
    write({ type: "control_request", request_id: id, request: body });
  });

let hooks = {};
let started = false;
let interrupted = false;
let background;
let escapedPid;
// Keep the process alive like a CLI waiting on a background task.
setInterval(() => {}, 1_000);

async function runTurn() {
  const init = {
    type: "system",
    subtype: "init",
    session_id: sessionId,
    tools: [...tools, "mcp__dyad__restart_app"],
    mcp_servers: [{ name: "dyad", status: "connected" }],
  };
  // --fake-exit-after-permission-request: the CLI asks for a permission in
  // the same write as its first event, then exits without waiting.
  if (args.includes("--fake-exit-after-permission-request")) {
    const ask = {
      type: "control_request",
      request_id: randomUUID(),
      request: { subtype: "can_use_tool", tool_name: "Bash", input: {} },
    };
    process.stdout.write(
      `${JSON.stringify(init)}\n${JSON.stringify(ask)}\n`,
      () => process.exit(0),
    );
    return;
  }
  write(init);
  // --fake-crash-holding-output: the CLI starts a child that shares its
  // stdout, then exits before any result. With --fake-detached-holder the
  // child leaves the process group, so stopping the group misses it.
  if (args.includes("--fake-crash-holding-output")) {
    const holder = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      {
        stdio: ["ignore", "inherit", "inherit"],
        detached: args.includes("--fake-detached-holder"),
      },
    );
    const holderPidFile = flag("--fake-pid-file");
    if (holderPidFile) writeFileSync(holderPidFile, String(holder.pid));
    process.exit(1);
  }
  // --fake-stubborn-child: a background process that ignores polite stop
  // signals, so only a forced kill of the process group ends it.
  const childScript = args.includes("--fake-stubborn-child")
    ? "process.on('SIGTERM', () => {}); process.on('SIGINT', () => {}); setInterval(() => {}, 1000)"
    : "setInterval(() => {}, 1000)";
  // --fake-child-holds-output: the background child shares the CLI's
  // output and leaves its process group, so it keeps the output open after
  // the CLI exits.
  const holdsOutput = args.includes("--fake-child-holds-output");
  background = spawn(process.execPath, ["-e", childScript], {
    stdio: holdsOutput ? ["ignore", "inherit", "inherit"] : "ignore",
    detached: holdsOutput,
  });
  const pidFile = flag("--fake-pid-file");
  if (pidFile) writeFileSync(pidFile, String(background.pid));
  // --fake-escaped-pid-file: a command started through a process that exits
  // at once, as Git Bash does, so killing the CLI's process tree misses it.
  const escapedPidFile = flag("--fake-escaped-pid-file");
  if (escapedPidFile) {
    const launcher = spawnSync(
      process.execPath,
      [
        "-e",
        `const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", windowsHide: true });
child.unref();
console.log(child.pid);`,
      ],
      { encoding: "utf8", windowsHide: true },
    );
    escapedPid = Number(launcher.stdout);
    writeFileSync(escapedPidFile, String(escapedPid));
  }
  const input = { command: "sleep 600", run_in_background: true };
  write({
    type: "assistant",
    uuid: randomUUID(),
    parent_tool_use_id: null,
    message: {
      model: "fake-model",
      content: [{ type: "tool_use", id: "tool-1", name: "Bash", input }],
    },
  });
  const permission = await request({
    subtype: "can_use_tool",
    tool_name: "Bash",
    input,
  });
  for (const id of hooks.PreToolUse ?? [])
    await request({
      subtype: "hook_callback",
      callback_id: id,
      input: {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: input,
      },
    });
  for (const id of hooks.PostToolUse ?? [])
    await request({
      subtype: "hook_callback",
      callback_id: id,
      input: {
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: input,
      },
    });
  write({
    type: "user",
    parent_tool_use_id: null,
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "tool-1",
          content: `permission: ${permission?.response?.behavior ?? "none"}`,
        },
      ],
    },
  });
  write({
    type: "stream_event",
    parent_tool_use_id: null,
    event: { delta: { type: "text_delta", text: "started" } },
  });
  // --fake-burst-before-result: about 80 KB of events just before the
  // result, more than one read of the CLI's output.
  if (args.includes("--fake-burst-before-result"))
    for (let i = 0; i < 40; i++)
      write({ type: "system", subtype: "fake_burst", text: "x".repeat(2_000) });
  write({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 2,
    result: "started",
    modelUsage: {},
  });
  // --fake-exit-after-result: the CLI exits on its own right after its
  // result, leaving its background child behind in the process group.
  if (args.includes("--fake-exit-after-result"))
    setTimeout(() => process.exit(0), 50);
}

const input = createInterface({ input: process.stdin });
input.on("close", () => {
  if (interrupted) process.exit(0);
});
input.on("line", (line) => {
  if (!line.trim()) return;
  const event = JSON.parse(line);
  if (
    event.type === "control_request" &&
    event.request?.subtype === "initialize"
  ) {
    // --fake-ignore-initialize: never answer, like a stuck CLI.
    if (args.includes("--fake-ignore-initialize")) return;
    // --fake-reject-hooks: answer as the CLI does for a hook format it does
    // not accept.
    if (args.includes("--fake-reject-hooks")) {
      write({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: event.request_id,
          error: "initialize: hooks must map hook events to arrays of matchers",
        },
      });
      return;
    }
    for (const [name, matchers] of Object.entries(event.request.hooks ?? {}))
      hooks[name] = matchers.flatMap(
        (matcher) => matcher.hookCallbackIds ?? [],
      );
    write({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: event.request_id,
        response: { hooks_applied: true },
      },
    });
    return;
  }
  // Like the real CLI: end the running command, report the interrupted turn,
  // and exit once Dyad closes the input. --fake-ignore-interrupt: carry on with the turn.
  if (
    event.type === "control_request" &&
    event.request?.subtype === "interrupt"
  ) {
    if (args.includes("--fake-ignore-interrupt")) return;
    // --fake-hang-on-interrupt: stop doing anything, without a result.
    if (args.includes("--fake-hang-on-interrupt")) {
      pending.clear();
      return;
    }
    interrupted = true;
    pending.clear();
    background?.kill();
    if (escapedPid) process.kill(escapedPid);
    write({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      num_turns: 1,
      modelUsage: {},
    });
    return;
  }
  if (event.type === "control_response") {
    pending.get(event.response?.request_id)?.(event.response);
    pending.delete(event.response?.request_id);
    return;
  }
  if (event.type === "user" && !started) {
    started = true;
    void runTurn();
  }
});
