# Claude Code backend

## MCP progress and timeout diagnosis

- Send progress with the request handler's `extra.sendNotification` so it carries `relatedRequestId`; stateless HTTP servers have no standalone GET/SSE stream, and unscoped `server.notification` heartbeats are silently discarded.
- Keep execution results separate from delivery evidence: `aiMessagesJson` records host results, while Claude Code's idle watchdog can reject without cancelling the underlying MCP request. Test that path separately from SDK timeouts that send `notifications/cancelled`; retain FIFO ownership until execution settles.

## Model switching and the new-chat prompt

Decide whether to show "Start a new chat?" from the current chat's actual
message history and the selected model's backend. Do not infer message history
from the globally selected model or the chat's stored backend alone.

| Current chat's messages  | Model selected        | Show "Start a new chat?"? |
| ------------------------ | --------------------- | ------------------------- |
| No messages              | Any model             | No                        |
| Non–Claude Code messages | Claude Code model     | Yes                       |
| Non–Claude Code messages | Non–Claude Code model | No                        |
| Claude Code messages     | Claude Code model     | No                        |
| Claude Code messages     | Non–Claude Code model | Yes                       |

- An empty chat can switch models in place in either direction. Selecting a
  Claude Code model without sending a message does not require a new chat when
  switching away.
- Switching between Claude Code models does not require a new chat. Switching
  between non–Claude Code models does not require one either.
- Opening or navigating to a chat does not trigger this prompt. Evaluate the
  destination chat's own history when the user subsequently selects a model.
- When the prompt is required, cancelling preserves the current chat and model;
  confirming creates a new chat with the chosen model and preserves the old chat.
- Enabling Claude Code subscription usage does not require a separate first-use
  consent dialog. Keep the new-chat confirmation for existing conversations.
- Keep the picker and main-process mutation rules consistent. Regression tests
  should cover the table above, including a globally selected model or stored
  backend that does not reflect the current chat's actual message history.

## Sessions and working directories

- A turn resumes the chat's CLI session only when `claudeSessionFingerprint`
  matches. Anything that changes per turn but not per conversation (such as
  the isolated worktree path) must be normalized out of it, or every such
  turn silently starts a fresh session from visible history. See
  `rules/worktree-isolation.md`.
- To check what the CLI sends for a given working directory or resume, point
  the real CLI at a local fake Messages API (`ANTHROPIC_BASE_URL`, a dummy
  `ANTHROPIC_API_KEY`, an isolated `HOME`) and log the request bodies. The
  first user message carries the CLI's environment reminder ("Primary working
  directory"); a resume from another directory adds an "Environment update".

## Diagnosing CLI failures

- On macOS, sandboxed `claude auth status` can report `loggedIn: false` when the same account is signed in outside the sandbox. Verify outside the sandbox before diagnosing an authentication failure.
- For a failed turn, `userData/claude-sessions/<chatId>.json` identifies the CLI session; its `~/.claude/projects/<app-path>/<sessionId>.jsonl` record can contain a synthetic assistant entry with the actual API error. Inspect only its error fields, since the file also contains private conversation content.
- When projecting CLI errors through the Git output redactor, assert the exact displayed OAuth refresh guidance and `/login` command: `token:` prose can be mistaken for a secret, and a slash command for an absolute path. Keep credential and real-path redaction tests alongside those assertions.

## Native tools harness

- Probe CLI behavior with an `env -i HOME=$HOME PATH=$PATH USER=$USER claude …` environment. An agent session inherits `ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_BASE_URL`, so a bare `claude` works there even when the machine is signed out, but Dyad strips those variables. Fake CLIs in tests must take their parameters as arguments for the same reason.
- Native turns offer only Claude Code's built-in tools in `NATIVE_TOOL_ALLOWLIST` (`--tools`); every other built-in tool is listed in `NATIVE_TOOLS_KEPT_OFF` with what it does or why it conflicts with a Dyad turn. Keep those reasons durable (no "not verified yet"). `live_native.test.ts` fails when the installed CLI offers a built-in tool in neither list: check the new tool in a real Dyad turn before moving it to the allowlist. `--tools` ignores names the CLI does not have, is variadic (a flag must follow it, or the prompt argument is swallowed as a tool name), and does not affect MCP tools, skills or slash commands. The default set changes between versions (2.1.325 dropped Glob/Grep/WebFetch/TodoWrite from it, though `--tools` can still name Glob and Grep).
- After `result`, a CLI with a live `run_in_background` task does not exit, and a plain SIGKILL of the CLI orphans the task. Stop the process group (POSIX) or the process tree (Windows) instead of waiting for `close`.
- On Windows, `taskkill /T` on the CLI misses programs Git Bash started (`npm`, `bash script.sh`, `sleep`): Git Bash launches them through a process that exits at once, which breaks the parent link. Send the CLI an `interrupt` control request first and kill only if it does not exit. A test whose command writes its file after an `&&` cannot catch this; the leftover program must do the writing itself.
- A user message written to stdin mid-turn is folded into the same turn (one `result`). One written after the final `end_turn` can start a second answer that nobody waits for.
- Native sessions are never rewound or forked (`--resume-session-at`/`--fork-session` are undocumented). Undo and restore reset the session; a missing last-answered message starts a fresh session from Dyad's history. A second pass of the same turn (todo follow-up) must keep its session: `planClaudeSession` takes `currentMessageId` for that.
- `--setting-sources user` loads the user's own setup but not the app folder's `.claude/` settings or commands. User-level skills and plugin commands still load. A project `CLAUDE.md` did not load in `-p` probes even with project sources; Dyad's `AI_RULES.md` carries per-app instructions.
- Slash commands only run when the CLI's user message starts with the command, and Dyad normally sends a serialized conversation. `nativeSlashCommand` sends the user's text as typed, only for names from the CLI's `initialize` `commands` list and only in a resumed session or a new chat.
- Classify every new Dyad tool in `DYAD_TOOL_NATIVE_POLICY` (`native` if Claude Code's built-ins cover it, `mcp` otherwise). Tools whose results depend on current files also belong in `WORKSPACE_DEPENDENT_DYAD_TOOLS`, so native edits' side effects are scheduled first.

## Keeping native turns consistent with Dyad

Native turns replace Dyad's file, shell, Git and search tools with Claude Code's. When a feature adds or changes a rule, ask whether it runs **inside a Dyad tool** or **around the turn**:

- **Around the turn** (commits, preview refresh, deploy finalization, billing, UI): it applies to native turns as is.
- **Inside a Dyad tool that native turns do not offer** (see `DYAD_TOOL_NATIVE_POLICY`): it silently does not apply. Put a preventive rule in a check that both paths call and wire it into `nativeToolRefusal` (`native/workspace_rules.ts`); put bookkeeping where it follows the Git diff (`native/mutation_tracker.ts`), not a tool's own report. If the rule cannot be enforced for arbitrary Bash, add it to the known limits in `docs/claude-code-shared-runtime.md`. Keep the setting's own description to a short gist.
- A new Dyad tool must be classified in `DYAD_TOOL_NATIVE_POLICY`; one whose result depends on current files also belongs in `WORKSPACE_DEPENDENT_DYAD_TOOLS`. If it calls Dyad's AI service (`usesEngineEndpoint`) and stays on the bridge, add it to `DYAD_CREDIT_TOOLS` (a test checks).
- A new user-facing approval for a Dyad tool that a Claude Code tool replaces belongs in `NATIVE_TOOL_CONSENT_SOURCE` (`native/consent_rules.ts`).
- New coordination claims on `run_shell` belong in `native/shell_locks.ts` too. A rule about which folders a turn may touch must also hold in a chat worktree: `ctx.appPath` is then the worktree, and the app's own folder is `ctx.dyadMetadataPath`.
- Dyad's hooks answer with `onFailure: "block"`: a hook that throws refuses the tool. Keep PreToolUse checks fast, and never wait on the user inside a hook; answer `ask` and handle the `can_use_tool` request that follows instead (hooks time out, approvals do not).
- Cover a new guarantee in `turn_native.integration.test.ts` (fake CLI) as well as for Dyad's tools.
