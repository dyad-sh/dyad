# Vitest Integration Testing

Use Vitest integration tests for cross-module behavior that can run inside the
test process with deterministic fakes. Name these files
`*.integration.test.ts` or `*.integration.test.tsx` — any such file under
`src/` is routed to the `integration` Vitest project (happy-dom, the shared
electron/posthog/react-i18next mocks from `src/testing/hybrid.setup.ts`, and
the forks pool). One deliberate exception: node-layer harness tests that
self-manage their environment (an `@vitest-environment node` pragma plus their
own `vi.mock("electron")`, e.g. `src/testing/chat_flow_harness.smoke.test.ts`)
keep a plain `.test.ts` suffix and run in the unit project, because the
integration project's setup mocks would conflict with theirs.

Hybrid IPC handlers need Node fetch even when happy-dom's same-origin policy
is disabled: browser fetch still strips cross-origin Authorization headers.
The harness installs undici fetch for its lifetime and restores it on disposal.

Prefer a Vitest integration test over Playwright E2E when the test can prove the
behavior through real IPC handlers, sqlite, git, fake LLM/Engine/Gateway routes,
or the renderer+IPC chat harness without needing the packaged Electron app.
These tests are faster, easier to debug, and avoid Electron launch/package
overhead.

`vi.waitFor` advances fake time even with `vi.useFakeTimers({ toFake: ["Date"] })`.
For cache-sharing tests, hold the provider response until both readers enter and
keep query bounds fixed. Also cover readers joining after the clock advances:
sharing must depend on the in-flight request, not identical timestamps.

When moving a workflow from Build mode to Agent mode, update its fake-LLM
response from `<dyad-write>` XML to a local-Agent fixture that invokes
`write_file` or `search_replace`, then run the integration path that exercises
the real chat stream. Build-mode text responses are not processed as Agent tool
calls.

Local Agent roots and OpenAI-backed Implementers can use different transports:
roots may call Chat Completions while Implementers call the Responses API. When
a fake fixture covers both actors, implement equivalent fixture-tool streaming
for both endpoints or the Implementer will never execute its tool calls.

Local-agent fixtures advance by tool-result message count. On Chat Completions,
multiple tool calls in one fixture turn can skip the next turn; put prerequisite
tool calls in separate turns when a later scripted action must run.

In a fresh worktree, the root `npm install` does not install the nested
`testing/fake-llm-server` package. Before chat-flow or hybrid suites that load
its Git routes, run `npm ci --prefix testing/fake-llm-server`; otherwise test
collection fails with `Cannot find module 'git-http-mock-server/middleware'`.

Use Playwright E2E when the behavior depends on the packaged Electron runtime,
real browser/Electron behavior, native dialogs, screenshots/visual layout,
Monaco or Lexical browser interactions, drag/click/focus behavior that
happy-dom cannot model, or a full user journey across app shell navigation.

Base UI dropdown actions have `role="menuitem"`, while
`HybridChatHarness.clickMenuItem()` currently looks for `role="button"`. For
dropdown tests, query the open menu with `within(...).getByRole("menuitem")`
unless the harness helper has been expanded to support both roles.

`HybridChatHarness` keeps its mounted Jotai store private. When a regression
test must seed or inspect atom state, add a narrow domain helper to the harness
instead of assuming a public `harness.store` property.

Default to the node chat-flow harness when assertions are about files, git, db
rows, IPC events, or LLM request dumps. Use the renderer+IPC hybrid harness only
when assertions are about rendered UI or a flow that must be driven through a
real UI event in the mounted React tree.

When production UI gains a required root-scoped provider, mount that provider
explicitly in `hybrid_chat_harness.tsx` with harness-owned dependencies. Do not
add a module-global fallback just to keep hybrid tests working; it bypasses the
same ownership and disposal semantics the test should exercise.

Do not drive overlapping `chat:stream` calls for the same chat through the
chat-flow or hybrid harness. Both invocations read and write the same persisted
conversation, so one stream's user/tool messages can change the other stream's
fake-fixture routing or turn count and make timing-based tests hang. Cover
per-invocation tracking with a focused unit test, and use separate chats for
integration coverage of app-wide cancellation.

To make a handler's DB mutation fail in a chat-flow test, do not spy on the
Drizzle client: `vi.spyOn(harness.db, "delete")` throws `delete does not exist`.
Spy on a module-namespace function the mutation calls instead (`import * as
chatJournalCleanup ...; vi.spyOn(chatJournalCleanup, "deleteChatJournals")
.mockRejectedValueOnce(...)`), which this repo's Vitest setup patches for
importers too.

When a renderer+IPC hybrid or chat-flow harness test passes `engine: true`,
production code must read Dyad Engine/Gateway URLs at call time. If a test still
logs `POST https://engine.dyad.sh/v1/... 401 (Unauthorized)`, search for
module-scope `DYAD_ENGINE_URL` constants and switch those call sites to
`getDyadEngineBaseUrl()`.

## Test log noise

- `src/testing/hybrid.setup.ts` caps electron-log's console transport at
  `warn` (its default prints everything, including `logger.debug`). Set
  `DYAD_TEST_LOG_LEVEL=debug` to see info/debug logs while debugging a test.
  New per-request logging in app code should be `logger.debug`, not
  `logger.info`/`logger.log`.
- In `testing/fake-llm-server/`, informational logs must go through
  `fakeLlmLog` from `./log` (silenced by `FAKE_LLM_QUIET=1`, which the vitest
  harnesses set). Reserve raw `console.error` for genuine failures — it is
  never suppressed.
- TypeScript fixtures under `e2e-tests/fixtures/` are loaded by the fake LLM
  server through `ts-node` with its default library target. Avoid newer built-in
  methods such as `String.prototype.padStart`, which can fail type-checking
  before the fixture runs even though the main Vitest compiler accepts them.
- Some unit tests mock electron-log with an explicit method object
  (`vi.mock("electron-log", ... { scope: () => ({ info, log, warn, error }) })`).
  Calling a logger method the mock omits fails with e.g. "logger.debug is not
  a function" — grep `vi.mock("electron-log"` when changing log levels.
- `runTypeScriptCheck` is stubbed to `{ problems: [] }` in
  `hybrid.setup.ts`: it launches the app-local TypeScript CLI and depends on
  project files that the renderer harness does not provide. Integration tests
  cannot assert on real TypeScript problem reports.
- Suppress known-noisy test console output (React `act(...)` warnings,
  TanStack `useRouter` provider warnings) via `noisyConsolePatterns` in
  `vitest.config.ts` rather than letting it accumulate.
- If a hybrid test triggers a success toast but does not assert toast behavior,
  partially mock the relevant `@/lib/toast` helper. Sonner's auto-dismiss timer
  can otherwise fire after happy-dom teardown on slower full-suite runs and
  report `ReferenceError: window is not defined` from `sonner/dist/index.mjs`.

Full `npm test` runs can fail inside the Codex sandbox before test logic runs
when OAuth, proxy, or hybrid harness suites bind/connect to loopback ports. If
the failure is `listen EPERM` or `connect EPERM` for `127.0.0.1`, `localhost`,
or `::1`, re-run the same command outside the sandbox before debugging tests.

OAuth integration callback listeners must use OS-assigned available ports, not
fixed high ports. Windows commonly assigns dynamic ports in the 49152-65535
range, so a fixed callback port there can collide only under CI load and make
`runOAuthFlow` return immediately with a misleading authentication failure.

Tests that intentionally stream large files should declare a timeout sized for
loaded Windows CI runners. Keep the large fixture when it proves bounded-memory
behavior; raising that individual test's timeout is preferable to weakening the
streaming regression coverage or raising the timeout suite-wide.

A Vitest test that hits its timeout keeps running, so its late side effects
(telemetry mock calls, logs) land in the next test, whose failure is a cascade,
not a second bug. Match the log's project/app IDs to tell which test emitted them.
When every test in a suite spawns many git processes (e.g.
`neon_revert.integration.test.tsx`, or the plain unit test
`workspace_validation.test.ts`), set `describe(name, { timeout }, fn)`:
the 5s default is too tight on loaded Windows runners, where Git work runs
4-10x slower (a submodule test took 0.55s on macOS and 5.3s on Windows).

If the unsandboxed rerun reaches the harness but fails loading
`better-sqlite3` with a `NODE_MODULE_VERSION` mismatch, follow the
`npm rebuild better-sqlite3` recovery in `rules/native-modules.md` (single
source of truth for native-module rebuild guidance) before debugging tests.

A partial `@/main/settings` mock that swaps only `readSettings` for the
harness does not reach the module's own `writeSettings` / `readEffectiveSettings`:
they keep using the real settings file, and `readEffectiveSettings` also fetches
remote config. Tests that invoke `set-user-settings` must replace all three
exports, or the write never reaches the settings the handlers read:

- `readSettings` → `harness.readSettings`
- `writeSettings` → `harness.writeSettings`
- `readEffectiveSettings` (async) → `async () => harness.readSettings()`

See `src/ipc/handlers/__tests__/supabase_edge_logs.integration.test.ts`.

When a hybrid test needs `IS_TEST_BUILD` behavior from modules that capture
`process.env.E2E_TEST_BUILD` at import time, set it in a `vi.hoisted()` block
before app imports. `setupHybridChatHarness({ testBuild: true })` sets the flag
before dynamic IPC registration, but it cannot fix static imports that already
loaded modules such as the Neon management client.

In test builds, `getNeonClient()` returns a mock object with no axios
`instance` (`Cannot read properties of undefined (reading 'defaults')`), and
stubbing a client method such as `getProject` bypasses HTTP-layer handling like
the 401 reconnect interceptor. To exercise it, build a real client with
`createNeonApiClient(token, readSettings())`, set `client.instance.defaults.adapter`
to reject with `{ response: { status, data: {}, headers: {} } }`, and spy
`getNeonClient` to return it. A custom adapter must reject non-2xx itself: a
resolved 401 counts as success. Include `config` in the rejection: a 401 now
forces one refresh even before local expiry, or retries with replacement
credentials after a concurrent sign-in. Stub the refresh transport too. A spy on
`getNeonClient` cannot intercept same-module calls, such as
`getNeonOrganizationId` calling `getNeonClient` in a unit test without
`IS_TEST_BUILD`. To cover those, wrap `createApiClient` in a
`vi.mock("@neondatabase/api-client", importOriginal)` that passes the adapter.

`neon_revert.integration.test.tsx` runs without `IS_TEST_BUILD`, so the
`IS_TEST_BUILD` early returns in `src/ipc/utils/neon_branch_data.ts` do not
apply there. The suite partially mocks that module through its `branchData`
object. Add any new export that queries a branch database to that object.
Otherwise the real function runs against `FakeNeonBranchApi` connection URIs.
Also keep the mocked return shapes in sync with the real types, such as
`copyBranchData`'s `skipped`. Decision logic inside a mocked export never runs
in this suite: a refusal once placed inside `findMigrationBlockers` (mocked to
`[]`) had no coverage. Keep those exports plain queries, such as
`findLeftoverNeonAuthObjects`, and decide in `neon_dev_branch.ts`, so a test can
drive the decision with `mockResolvedValueOnce`.

In `src/ipc/utils/neon_branch_data.test.ts`, a mocked paging query must return
`{ json, count, last }` (the `rowsPage()` helper), the shape `readRowsPage`
reads. A mock left on the older `{ rows, last }` shape hangs the test rather
than failing it: `page.count` is `undefined`, so no loop exit fires. When a
copy test times out, check its `json_agg` mock first.

The shared Electron mock's `utilityProcess.fork()` is intentionally inert and
never emits `spawn`, `message`, or `exit`. If a hybrid flow reaches a packaged
utility-process boundary, mock that processor in `hybrid.setup.ts` with a
deterministic fallback; otherwise the handler waits for its production timeout
and teardown reports a misleading pending `chat:stream`.

If a chat-flow or hybrid harness suite passes all tests but fails during
`dispose()` with `ENOTEMPTY` for a `dyad-chat-flow-*` temp directory, look for a
launched app process still writing under that root (often `pnpm install`). Stop
running apps and await process closure before removing the harness temp dir.

When a hybrid test involving git passes locally but fails in CI with messages
like `Failed to resolve ref 'main'` or a branch banner showing `master`, check
the fixture repo's `git init` default branch. Either make production code use
the current branch instead of assuming `main`, or force the fixture branch name
in the test so local and CI exercise the same branch layout.

Git integration fixtures must also use filenames that are valid on Windows.
When testing literal pathspec handling, keep the POSIX `:(glob)` case on Unix
and use a Windows-safe metacharacter filename such as `literal[1].txt` on
Windows. For executable restores, assert the returned Git mode on every
platform and assert filesystem execute bits only on POSIX. Temporary Git repos
can retain handles briefly on Windows, so teardown should use bounded
`fs.rm` retries (`maxRetries` plus `retryDelay`) rather than making successful
test logic fail with a transient `EBUSY`.

For Vitest `node:os` mocks, expose overrides through both named and default exports: build `mockedOs = { ...actual, platform: vi.fn(actual.platform) }` and return `{ ...mockedOs, default: mockedOs }`. A named-only mock can leave production imports using the real platform.
When exercising Windows Git policy with the host's real Git, mock `os.platform()` rather than `process.platform`; Dugite uses the latter to locate its platform-specific executable.

When a hybrid Git fixture creates commits directly, pass an explicit test
identity with `git -c user.email=... -c user.name=... commit` (or configure it
locally first). CI and fresh developer environments may have no global Git
identity, causing `Author identity unknown` before the UI flow runs.

For cross-platform path assertions, match the path contract being exercised.
Use `path.normalize()` when the code preserves a rooted path such as `/tmp/...`;
`path.resolve()` adds the runner's current drive on Windows and is only correct
when production code also resolves the path to an absolute drive-qualified one.

Mocks returning paths to Git overlay workspaces must preserve the resolver's
canonical-path contract: use `fs.realpath()` for fixture roots. macOS symlinks
and Windows 8.3 temp aliases otherwise make relative install paths escape the sandbox.

For asynchronous Git actions driven through the renderer, file existence and
chat end events can precede Local Agent Git finalization. Before direct Git
mutations, retry decisions, or test completion, wait for the expected branch,
an absent `.git/index.lock`, and a clean `git status --porcelain`.

The fake GitHub server records push events when it parses the receive-pack
request, before `git-receive-pack` finishes. Use them as evidence of a push
attempt, then wait for the authoritative operation-success UI/state before
asserting local and remote refs.

When resetting fake GitHub repositories, clear deploy keys as well as API metadata.
Capture each Git request's repository generation and reject late body/completion
callbacks from a discarded generation so retries cannot inherit old push events.

When a hybrid surface can temporarily return to a loading state during query
invalidation, await the exact control with `findByRole` before interacting.
Finding separate page text first does not guarantee a later `getByRole` is
synchronous or race-free.

After cancelling a chat stream, do not immediately submit through a previously
captured Lexical root: cancellation can re-render the composer while its local
acceptance latch settles. Use `typeInChat()` and invoke the enabled Send control
it returns so the test targets the current composer instance.

When a renderer action awaits IPC post-effects that can outlive the first
observable DOM or database update, call `await harness.bridge.settleInFlight()`
before ending the test. Otherwise provider teardown can dispose the owning state
machine while its command is still settling and produce misleading disposal
errors after an otherwise successful assertion.

Chat messages can render optimistically before SQLite persistence. Poll the
database assertion with `waitFor`, then await stream completion before cleanup;
finding the rendered attachment does not prove the user-message row exists.

Mock main-process utility modules that the runtime service pulls in
transitively — such as `../utils/cloud_sandbox_provider` — with `importOriginal`
and spread the actual exports, overriding only what the test needs. A factory
listing just the used exports collects fine today but breaks the moment an
unrelated export is added upstream, failing with `[vitest] No
"restartCloudSandbox" export is defined on the "../utils/cloud_sandbox_provider"
mock` from a file the branch never touched.

`settleInFlight()` must observe an empty invoke set for a complete event-loop
turn. A raw invoke can leave the tracked set before its renderer-side `.then()`
continuation schedules a dependent invoke, so returning on the first empty
observation recreates teardown races.

If `settleInFlight()` times out with pending `nodejs-status`, check host Node/pnpm
probes. The hybrid harness sets and restores `DYAD_DEV_NODEJS_STATUS=installed`
to avoid those subprocesses; skipping implicit pnpm installation alone is insufficient.

A distributed-machine dispatch receipt confirms admission, not completion of
the main-owned command. Hybrid harness disposal must fence new actor work,
cancel and dispose every harness-owned actor, drain legacy stream handlers, and
await harness wrapper post-processing before closing SQLite, fake services, or
the temp root. Enumerate every app and chat in the isolated harness database;
tests can create secondary apps whose actors are still owned by that harness.

Close a harness's public operation admission synchronously when disposal
starts, before its first `await`. Draining a one-time snapshot of tracked work
is insufficient if a continuation can enqueue another operation during
teardown.

Fake-server delays used for cancellation tests must clear their timers when the
HTTP response closes. Do not treat the request's `close` event as client
disconnect: it can fire after the request body is consumed while the response
is still active, prematurely abandoning the stream.

Cap Vitest worker concurrency for Git/sqlite/server-backed integration suites
relative to `availableParallelism()`. Unbounded fork bursts on large or shared
runners cause rotating DOM/event timeouts while increasing total runtime.

`harness.waitForStreamEnd()` waits for `chat:response:end`, which can arrive
before the transport emits `chat:stream:end`. If a test asserts the latter
channel, also await `harness.waitForEvent("chat:stream:end")` before inspecting
the recorded bridge events.

When a pause/resume test must cancel immediately after resumed work starts,
snapshot `harness.eventCount("chat:stream:start")`, resume, wait for that count
to advance, and then cancel. Waiting for queue UI to render first can let a fast
fake response drain the queue on a loaded runner before cancellation occurs.

When a hybrid suite shares its harness app between tests, keep any test that
deletes that app last. Creating a later chat against the deleted app fails the
database foreign-key constraint before the behavior under test can run.

## Live Neon suites

- `src/ipc/handlers/__tests__/neon_live/*.live.integration.test.ts` (and
  `neon_revert.live.integration.test.tsx`) run against the real Neon API. They
  are skipped unless `DYAD_LIVE_NEON_API_KEY` is set; run them with
  `DYAD_LIVE_NEON_API_KEY=... npm run test:live:neon`, which fails without
  the key instead of passing with every suite skipped. Each test creates its
  own `dyad-livetest-*` project (name it with `liveProjectName`) and deletes it
  in `afterEach`; a project older than 3 hours with that prefix is swept at the
  start of the next run. The branch-limit test needs a Free-plan key (a small
  branch limit) and skips itself otherwise.
- Mock the management client with
  `withLiveNeonClient(await importOriginal())` from
  `src/testing/neon_live_client.ts`, and share setup through
  `src/testing/neon_live_harness.ts`. The mock swaps `getNeonClient` and
  `getNeonOrganizationId` only: a function that calls `getNeonClient` from
  inside `neon_management_client.ts` (such as `getCachedEmailPasswordConfig`)
  still needs a signed-in account, so read those values from `liveNeon`.
- The live client uses Node's `http` adapter, because happy-dom drops a
  cross-origin `Authorization` header, and strips the key from failed
  requests. Never print a raw Neon API error in a live suite: log
  `getNeonErrorMessage(error)` or assert on its status.
- `createApiClient` from `@neondatabase/api-client` copies its options into
  every axios request config, so a failed request's error holds the key in
  `config.apiKey` as well as in the `Authorization` header. Blanking only the
  header still prints the key. `src/testing/neon_live_client.test.ts` sends a
  request to a loopback server and checks the whole `util.inspect` dump; run
  it after changing the redaction.
- Neon behaviors the mocks don't show: adding a Neon Auth trusted domain the
  branch already has fails with a bare 400 (`"request failed"`), not 409, so
  list the domains to tell a duplicate apart; a new branch's Neon Auth has
  `allow_localhost: true`, so any `localhost`/`127.0.0.1` origin signs in
  without registration (turn it off with `updateNeonAuthAllowLocalhost` to
  test registration); and a branch's `updated_at` does not change when SQL
  writes to its database.

- Neon answers a branch restore once it is accepted, not once it is done. Until
  the response's `operations` finish, the branch can serve its old data or fail
  with `Couldn't connect to compute node`. App code that uses the branch next
  must call `waitForNeonOperations` (`src/ipc/utils/neon_operations.ts`). Don't
  fix such a live-suite flake by adding `waitForOperations` to the test: that
  hides the app's race.

## Headless real-engine runs (benchmarks, evals through the chat-flow harness)

- `src/testing/headless_proxy_server.ts` re-implements `startProxy` with its own
  `workerData`. When you add an option to `startProxy` in
  `src/ipc/utils/start_proxy_server.ts`, mirror it there and assert it in the
  packaged/headless `describe.each` in `start_proxy_server.test.ts`; otherwise
  headless suites silently run the worker without the new behavior.
- Any code path through `runPtyCommand` (e.g. `add_dependency` → npm) fails under
  plain node/vitest with `posix_spawnp failed` — node-pty is built for Electron's
  ABI. Set `DYAD_DISABLE_PTY=1` to use the child_process fallback.
- Local-agent consent-gated tools default to "ask"; headless there is no UI, so
  each prompt waits indefinitely for a human response or cancellation.
  Pre-seed `settings.agentToolConsents`
  using EXACT tool names (`restart_app`, `rebuild_app`, `execute_sql`,
  `add_dependency`, `web_search`, `web_crawl`) — not file names like
  `app_lifecycle`.
- `getElectron()` (src/paths/paths.ts) gates on `process.versions.electron`, so
  `vi.mock("electron")` never reaches it — helpers that dereference
  `electron.app` need explicit non-Electron fallbacks. Symptom:
  `Cannot read properties of undefined (reading 'app')`.
- The Dyad engine does not cancel server-side work when a client disconnects.
  Killing a mid-stream run leaves zombies that degrade the engine until even
  tiny requests time out (undici's 300s headersTimeout + silent AI-SDK retries
  look like exactly-300s stall loops). Probe with a small request before starting
  a new run; never kill-and-relaunch without letting the engine drain.
- Long-lived benchmark servers: a bash trap that kills a `( cd … && node … )`
  subshell does NOT kill the node child — orphaned listeners then squat on the
  port and health checks silently pass against STALE code. Kill by port
  (`lsof -ti :PORT | xargs kill`) before binding, and treat any in-memory
  registry as lost on restart (rebuild from durable state, e.g. Postgres).
- When two different models/agents fail the SAME single test, suspect the test
  or the environment before the models — in this benchmark that signature was,
  in successive rounds: a missing browser build, an over-strict assertion, and
  a stale server. All three masqueraded as "consistent model failure".
- Score aggregators must gate on status before counting failures: a checkpoint
  whose suite never ran reports an EMPTY failures list, which naive aggregation
  reads as a perfect pass. Zero-credit anything whose buildStatus isn't "ok",
  and exclude partially-scored cells from composites instead of counting their
  unscored parts as zeros.

## Live Supabase suites

- `supabase.live.integration.test.ts` (`npm run test:live:supabase`) and
  `supabase_edge_logs.live.integration.test.ts`
  (`npm run test:live:supabase-logs`) run against the real Management API.
  They need `SUPABASE_ACCESS_TOKEN` and `SUPABASE_ORG_SLUG` for a test
  organization and are skipped unless their own flag is set
  (`DYAD_LIVE_SUPABASE=1`, `DYAD_LIVE_SUPABASE_LOGS=1`), which the scripts set.
  Leave `E2E_TEST_BUILD` unset: every Supabase call returns a stub in the test
  build.
- A free organization allows two active projects, and a new project takes
  minutes to come up. Each file creates one project in `beforeAll` and shares
  it across its tests. `supabase.live` names its project `dyad-livetest-supabase-*`
  and deletes any such project older than 3 hours at the start of a run.
- Run them in the Node environment (`// @vitest-environment node`), not
  happy-dom. Use `setupHandlerTestHarness` and mock `@/main/settings` with the
  harness's settings. Store the token as an organization credential with a
  long `expiresIn` (`organizationSettings` in `supabase_live_fixture.ts`): a
  personal access token has no refresh token.
- Supabase behaviors the stubs don't show: a new project's secrets API lists
  none of the built-in `SUPABASE_*` variables (Edge Functions still get
  them), and the table-schema tool's output from a real database adds each
  column's collation (`text COLLATE "pg_catalog"."default"`) and Supabase's
  default grants to `anon`, `authenticated` and `service_role`.
- `getDyadAppPath` uses an absolute app `path` as is, so `createLiveApp` puts
  each app in a committed git repository in a temp folder. It isn't linked to
  a project: link it through `supabase:create-project` or by writing the app
  row.
