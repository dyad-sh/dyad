# E2E Testing

Use E2E testing when you need to test a complete user flow for a feature.

If you would need to mock a lot of things to unit test a feature, consider a
Vitest integration test first. Use `*.integration.test.ts` /
`*.integration.test.tsx` when the behavior can be proven with real IPC handlers,
sqlite, git, fake LLM/Engine routes, or the renderer+IPC harness without
launching the packaged Electron app. Use Playwright E2E when the test needs the
packaged app, native Electron/browser behavior, real click/focus/keyboard
behavior, screenshots/visual layout, or a complete app-shell user journey.

On macOS, Playwright `page.keyboard.press("Meta+Q")` only sends a renderer key
event and does not exercise Electron's native Quit menu path. For lifecycle
coverage, opt into `macos_native_lifecycle.spec.ts` with
`DYAD_E2E_NATIVE_LIFECYCLE=1` on an Accessibility-authorized host and keep
`PLAYWRIGHT_PARALLELISM=1`; LaunchServices bundle activation is ambiguous when
multiple packaged Dyad instances are running. Post Command-Q directly to the
Electron PID so another process cannot receive it.

To drive the existing development profile (including its configured providers)
through Playwright, launch `npm start -- -- --remote-debugging-port=9222` and
attach with `chromium.connectOverCDP("http://127.0.0.1:9222")`. The first `--`
belongs to npm and the second makes Forge pass the Chromium flag to Electron;
if the attachment fails with loopback `EPERM` in a sandbox, rerun it outside.
Use this only for deliberate one-off manual validation: the CDP port is
unauthenticated to local processes, and the development profile can expose real
provider credentials, chat/app data, and billable API access. Close the app as
soon as validation finishes. For reproducible automation, prefer the packaged
E2E setup and isolate `--user-data-dir`, `XDG_CONFIG_HOME`, and
`GIT_CONFIG_GLOBAL` as described below.

Keep each keyboard shortcut owned by one active listener. Duplicate global and
feature-scoped listeners can make modifier guards or cleanup appear ineffective;
packaged Electron E2E should exercise the chord with focus in every supported
context and assert both the intended reload and non-reload paths.

Do NOT write lots of e2e test cases for one feature. Each e2e test case adds a significant amount of overhead, so instead prefer just one or two E2E test cases that each have broad coverage of the feature in question.

**IMPORTANT: You MUST run `npm run build` before running E2E tests.** E2E tests run against the built application binary, not the source code. If you make any changes to application code (anything outside of `e2e-tests/`), you MUST re-run `npm run build` before running E2E tests, otherwise you'll be testing the old version of the application.

```sh
npm run build
```

Use `npm run build` (alias of `pre:e2e`, which sets `E2E_TEST_BUILD=true`), NOT `npm run package`. Plain `package` attempts macOS code signing, fails without a signing identity, and leaves `out/` empty — every E2E test then fails at `findLatestBuild` in `electron-playwright-helpers` before the app even launches.

To run e2e tests without opening the HTML report (which blocks the terminal), use:

```sh
PLAYWRIGHT_HTML_OPEN=never npm run e2e
```

To get additional debug logs when a test is failing, use:

```sh
DEBUG=pw:browser PLAYWRIGHT_HTML_OPEN=never npm run e2e
```

## Testing transport in another Electron runtime

- For the GitHub gzip/chunked regression, run `github_device_transport.spec.ts`. Set `DYAD_E2E_GITHUB_ELECTRON_EXECUTABLE` and filter `selectable Electron runtime` to test the production transport on a candidate binary without rebuilding app native modules. node-fetch 2.7.0 reproduces `Premature close` on 43.0.0; Node global fetch consumes the same complete body.
- Playwright's `ElectronApplication.evaluate()` has no CommonJS `require` global. In standalone runtime probes, load modules in the test entry script and expose a test-owned global for evaluation.

## PageObject sub-component pattern

Test builds skip `shell.openExternal` in the `open-external-url` handler. To assert the browser-opening URL, capture that IPC handler with `ipcMain.removeHandler`/`ipcMain.handle`; stubbing `shell.openExternal` never sees the preview toolbar action.

The `PageObject` (aliased as `po` in tests) delegates most methods to sub-component page objects. Don't call methods directly on `po` unless they are explicitly defined on `PageObject` itself:

```ts
// Wrong: methods don't exist on po directly
await po.getTitleBarAppNameButton().click();
await po.getCurrentAppPath();
await po.goToChatTab();

// Correct: use the appropriate sub-component
await po.appManagement.getTitleBarAppNameButton().click();
await po.appManagement.getCurrentAppPath();
await po.navigation.goToChatTab();
```

Key sub-components: `po.appManagement`, `po.navigation`, `po.chatActions`, `po.previewPanel`, `po.codeEditor`, `po.githubConnector`, `po.toastNotifications`, `po.settings`, `po.securityReview`, `po.modelPicker`.

Playwright's `FrameLocator` does not expose `evaluate()`. To run code in a
preview frame, select an element first (for example,
`frame.locator("body").evaluate(...)`) and evaluate through that locator.

The preview proxy injects `worker/dyad-sw-register.js` into HTML and serves
`/dyad-sw.js`; preview service-worker assertions do not require the imported
fixture to register its own worker.

When an E2E assertion needs main-owned state after a legacy read IPC channel is
deleted, read the authoritative remote-machine snapshot through
`distributed-machine:subscribe` and immediately balance it with
`distributed-machine:unsubscribe`. Do not retain a test-only legacy channel or
leak a subscription reference just to inspect state.

## Base UI Radio component selection in Playwright

Base UI Radio components render a hidden native `<input type="radio">` with `aria-hidden="true"`. Both `getByRole('radio', { name: '...' })` and `getByLabel('...')` find this hidden input but can't click it (element is outside viewport). Use `getByText` to click the visible label text instead.

```ts
// Correct: click the visible label text
await page.getByText("Vue", { exact: true }).click();

// Won't work: finds hidden input, can't click
await page.getByRole("radio", { name: "Vue" }).click();
await page.getByLabel("Vue").click();
```

Changing an element's ARIA **role** is a breaking change for tests, even when the visible UI is identical. Page objects and Vitest integration tests look controls up by role — `getByRole("button", { name: "Connect to existing repo" })` appears in both `e2e-tests/helpers/page-objects/components/` and `src/ipc/handlers/__tests__/`. When consolidating duplicated controls into a shared component, grep for the labels first and budget for updating the selectors.

A fake server that does not enforce what the real one enforces makes the spec unable to fail for the property it exists to prove. The fake GitLab served private repositories over git-over-HTTP without checking credentials, so the publish specs passed whether or not the host-bound auth header was built at all. When a fake stands in for a service Dyad authenticates against, make it reject the unauthenticated request — and only record a side effect (a push event, a created row) after the underlying command actually succeeds, or a test can assert an operation that was rejected.

A fake that lacks a route the app calls in the background can still break an unrelated step: the app reports the 404 in a warning toast, and the toast can cover a dialog button. The fake Cloudflare API had no Worker secrets or `workers/domains` routes, so every Neon connect toasted "Failed to set the database secrets … 404 Not Found", and the toast took the Deploy dialog's Finish click on the 960×677 macOS runner (error: dialog `toBeHidden` fails while the snapshot shows `button "Finish" [active]`). Grep the CI trace's stderr for `404 Not Found` and look at the failure screenshot before blaming the click itself.

Fakes for services Dyad reaches through a Speakeasy-generated SDK (`@vercel/sdk`) must also return every field the SDK's response schema requires. A Dependabot SDK bump can add a required field: `@vercel/sdk` 1.28.37 made `duration` mandatory on `createDeployment`, so the minimal fake body raised `ResponseValidationError` at HTTP 200 and the UI showed "Vercel deployment failed (HTTP 200). Dyad could not read Vercel's response." To find the missing field, `safeParse` the fake body against `<Op>ResponseBody$inboundSchema` from `@vercel/sdk/models/<op>.js` in a script under `.claude/tmp/`, and read `issues[0].unionErrors` for union schemas.

Let the semantics decide the role, not the selectors. A group of mutually exclusive options is a `radiogroup` of `radio`s; `aria-pressed` on buttons is for independent toggles, and is only a defensible shortcut for a segmented control when the churn is not worth it — say so in the code when you take it.

## Lexical editor in Playwright E2E tests

The chat input uses a Lexical editor (contenteditable). Standard Playwright methods don't always work:

- **Clearing input**: `fill("")` doesn't reliably clear Lexical. Use keyboard shortcuts instead: `Meta+a` then `Backspace`.
- **Timing issues**: Lexical may need time to update its internal state. Use `toPass()` with retries for resilient tests.
- **Helper methods**: Use `po.clearChatInput()` and `po.openChatHistoryMenu()` from test_helper.ts for reliable Lexical interactions.

```ts
// Wrong: may not clear Lexical editor
await chatInput.fill("");

// Correct: use helper with retry logic
await po.clearChatInput();

// For history menu (needs clear + ArrowUp with retries)
await po.openChatHistoryMenu();
```

## Snapshot testing

**NEVER update snapshot files (e.g. `.txt`, `.yml`) by hand.** Always use `--update-snapshots` to regenerate them.

Local Agent request snapshots embed the packaged prompt plus every exposed tool
description and JSON schema. After changing any of those inputs, rebuild the
app and regenerate every affected request-dump snapshot; editing only the
visibly related schema block can leave unrelated stale prompt text behind.

Request snapshots for remote-catalog models derive limits such as `max_output_tokens` from the fake catalog metadata. When a catalog fixture represents a local model, set its `maxOutputTokens` explicitly so regeneration does not silently drop the production limit from the request snapshot.

Keep modules reachable from Node-side E2E helpers Node-loadable. In particular,
`dump-prettifier.ts` reaches the system and Local Agent prompt modules, so those
modules must not import Vite-only assets such as Markdown `?raw` imports. Put
shared prompt constants in a raw-free module instead. Otherwise Playwright can
fail while collecting every spec with `Cannot find module '*.md?raw'` before a
single test runs.

Snapshots must be **deterministic** and **platform-agnostic**. They must not contain:

- Timestamps
- Temporary folder paths (e.g. `/tmp/...`, `/var/folders/...`)
- Randomly generated values (UUIDs, nonces, etc.)
- OS-specific paths or line endings

If the output under test contains non-deterministic or platform-specific content, add sanitization logic in the test helper (e.g. in `test_helper.ts`) to normalize it before snapshotting.

PDF fixtures can contain only ASCII and be treated as text by Git. Keep `*.pdf binary` in `.gitattributes` so Windows checkout preserves their bytes; normalizing an encoded PDF in snapshots would conceal changed stream lengths and cross-reference offsets.

When regenerating one failing snapshot by running an entire spec file, review `git diff` before committing. Neighboring request-dump snapshots in the same file can be rewritten too; keep only the updates needed for the failing assertion unless the broader fixture output intentionally changed.

If a helper moves from Playwright's `toMatchAriaSnapshot()` to a custom `toMatchSnapshot()` filename, rerun affected specs with `--update-snapshots` and review later raw `.aria.yml` snapshots in the same test. The helper no longer consumes Playwright's ARIA snapshot counter, so subsequent raw ARIA baselines can shift even when the UI did not change.

When a test uses both raw Playwright `toMatchAriaSnapshot()` and `po.snapshotMessages()` with the same test title, give `snapshotMessages` an explicit `name`. Otherwise the custom message snapshot can collide with Playwright's numbered component snapshot files and overwrite unrelated baselines.

When multiple tests intentionally share an explicit snapshot name, re-check that their serialized inputs remain identical after history-format changes. Conditional context such as Git provenance can make a first-turn request differ from a later in-chat request; split the baselines instead of letting `--update-snapshots=all` make the last test silently overwrite the first.

Snapshot sanitizers should normalize the captured snapshot text, not mutate React-owned DOM with `innerHTML` before snapshotting. DOM mutation during E2E can trigger React `NotFoundError: Failed to execute 'removeChild' on 'Node'` on the next render.

Custom snapshot helpers that read/write baseline files directly must fail the test after writing a missing baseline (Playwright's default `updateSnapshots: "missing"` writes the file AND fails). Returning silently after the write lets a renamed or typo'd snapshot name pass green on CI without ever comparing.

Snapshot normalizers must be idempotent — `normalize(normalize(x)) === normalize(x)` — and should have a unit test asserting it. In particular, when re-formatting YAML single-quoted lines from `ariaSnapshot()`, unescape doubled `''` to `'` before re-escaping, or quotes double on every pass (`''` → `''''`). To find baselines affected by a normalizer change, run the normalizer over all committed `.aria.yml` files and diff: normalizer-produced baselines should be fixed points (raw `toMatchAriaSnapshot` baselines will differ and can be ignored).

If app-file snapshots unexpectedly include `dist/` assets after running `pnpm --dir scaffold build`, delete `scaffold/dist` and rerun `npm run build` before regenerating E2E baselines. The packaged Electron app snapshots the scaffold contents from the last package build, so a stale packaged `scaffold/dist` can keep contaminating snapshots even after the source directory is cleaned.
When changing provider request model IDs, search all request-dump snapshots for the old model value. Local-agent snapshots can include the same engine model payloads as `engine.spec.ts`, so updating only the obvious engine snapshot may leave stale expected dumps.
If CI shows E2E snapshot drift but a local `--update-snapshots` run produces no diff, rebuild the packaged app with `npm run build` and rerun the updater. A stale packaged Electron app can make local snapshot updates compare against old source behavior and hide required baseline changes.
If a test-only E2E fix fails locally because a new source locator or UI element is missing, check whether the branch already had app-code changes that were never packaged. Rebuild with `npm run build` even if your current diff only touches tests.

`engine.spec.ts` "smart auto should send message to engine" can fail locally even on a clean `main` build (snapshot expects an engine-routed `gpt-5.2` request but gets a `dyad/auto` gateway request). Before debugging it as part of an unrelated diff, stash your changes, rebuild, and rerun it on main — if it fails there too, treat it as a pre-existing local-environment failure.

## Accordion-wrapped settings in E2E tests

The Pro mode build settings (Web Access, Turbo Edits, Smart Context) are inside a collapsed `<Accordion>` in `ProModeSelector`. E2E test helpers must expand the accordion before interacting with elements inside it. The `ProModesDialog` class in `e2e-tests/helpers/page-objects/dialogs/ProModesDialog.ts` has an `expandBuildModeSettings()` method that handles this — call it before clicking any build mode setting buttons.

## Parallel test port isolation

Each parallel Playwright worker gets its own fake LLM server on port `FAKE_LLM_BASE_PORT + parallelIndex`. The base port constant lives in `e2e-tests/helpers/test-ports.ts` (not in `playwright.config.ts`) to avoid importing the Playwright config from test code.

Use `PLAYWRIGHT_PARALLELISM=2 npm run e2e -- ...` to start two workers and both fake servers. Passing only `--workers=2` leaves the server count at one by default, so the second worker gets `ECONNREFUSED ::1:3501` during setup.

When adding new test server URLs, update **both** the test fixtures (`e2e-tests/helpers/fixtures.ts`) and the Electron app source that consumes them. The app reads `process.env.FAKE_LLM_PORT` to build its `TEST_SERVER_BASE` URL — if you hardcode a port in app source, parallel workers will all hit the same server.

For app features that fetch `api.dyad.sh` directly, add a test-only env override in app code and point it at the worker-specific fake server during E2E. Without that override, E2E tests cannot deterministically exercise both the remote-success and local-fallback paths.

## Large-history and memory E2Es

- Test mode renders `MessagesList` without virtualization unless `sessionStorage.setItem("dyad:e2e:virtualized-chat", "true")` runs before the chat opens. Without it, a chat of a few hundred MB crashes the renderer with `V8 javascript OOM (Ineffective mark-compacts near heap limit)`, which production (Virtuoso) does not do.
- The fake LLM server parses bodies with `express.json({ limit: "50mb" })`; larger agent requests fail with `PayloadTooLargeError` and the turn ends with a provider error rather than a reply.
- `e2e-tests/large_history_oom.repro.spec.ts` is an opt-in repro (`DYAD_REPRO_LARGE_HISTORY=1`, sizes via `DYAD_REPRO_MESSAGE_COUNT` / `_CONTENT_BYTES` / `_AI_BYTES`) that seeds history directly in SQLite and logs main-process memory.

## CI scaffold dependency installs

If an E2E CI shard fails before Playwright starts with `[ERR_PNPM_IGNORED_BUILDS]` during `cd scaffold && pnpm install` or `cd nextjs-template && pnpm install`, check the workflow pnpm version first. `pnpm@latest` can change build-script policy between major versions; pin the workflow pnpm version or explicitly update the build-script policy instead of debugging test code.

Cross-platform E2E helpers must not pass POSIX-quoted scripts such as
`node -e '...'` through `execSync`; Windows `cmd.exe` treats the single quotes
as data and can report `Unterminated string constant`. Use
`execFileSync(process.execPath, ["-e", script])` so the script is one argument.

## Sandbox-related Electron launch failures

Packaged Electron E2E runs may fail inside the Codex sandbox before any test logic executes, with Playwright reporting `electron.launch: Process failed to launch!` and the Electron process exiting with `SIGABRT`.

The same sandbox issue can appear earlier as a Playwright `config.webServer` startup failure, for example `Error: listen EPERM: operation not permitted 0.0.0.0:3500` from the fake LLM server. Re-run the same E2E command outside the sandbox before treating it as a product regression.

If Playwright's `config.webServer` exits while building `testing/fake-llm-server` with missing `express`/`cors` type declarations (`TS7016`) or implicit `req`/`res` errors, run `npm install` inside `testing/fake-llm-server` before rerunning E2E.

If every test in a run fails with `apiRequestContext.post: connect ECONNREFUSED ::1:3500`, the run likely reused a fake LLM server leaked from a previous (killed) Playwright run that then finished tearing down mid-run (`reuseExistingServer` is true locally). Kill whatever is listening on port 3500 (`lsof -nP -i :3500`) and rerun.

After changing `testing/fake-llm-server`, run its package build and restart the listener on port 3500 before rerunning Playwright. Local `reuseExistingServer` can otherwise keep serving stale compiled `dist` code, making the source fix appear ineffective.

If this happens:

1. Verify whether the failure reproduces on an existing known-good E2E spec.
2. Re-run the same `npm run e2e -- e2e-tests/<spec>` command outside the sandbox before treating it as an app regression.
3. If the test passes outside the sandbox, treat the sandbox launch failure as environmental rather than a product bug.

## Packaged Electron launch hangs

If an E2E test times out while setting up `electronApp` after `Debugger listening` but before Chromium prints `DevTools listening`, the packaged app may be blocked behind a native startup alert before any BrowserWindow exists. Sample the process; `NSAlert runModal` on the main thread confirms this.

To expose the hidden error, launch the packaged executable with `--inspect-brk=0 --remote-debugging-port=0` and attach a Node inspector client that enables `Debugger.setPauseOnExceptions` before `Runtime.runIfWaitingForDebugger`. Errors like `ENOENT, node_modules/<pkg>/package.json not found in .../app.asar` usually mean `forge.config.ts`'s runtime dependency allowlist is missing a transitive package.

On macOS, do not isolate packaged Electron tests or benchmark launches by overriding `HOME` to a fresh temp directory. The app can start and print main-process logs, but Playwright may never complete `electron.launch`; isolate `--user-data-dir`, `XDG_CONFIG_HOME`, and `GIT_CONFIG_GLOBAL` instead.

## Native rebuild Python issues during E2E builds

If `npm run build` fails while rebuilding native modules with `ImportError` from Homebrew Python 3.14's `pyexpat` (for example `Symbol not found: _XML_SetAllocTrackerActivationThreshold`), rerun the build with the system Python: `PYTHON=/usr/bin/python3 npm run build`.

## Missing dependencies during E2E builds

If `npm run build` / Electron Forge packaging fails with `Failed to locate module "<package>"` but `package.json` and `package-lock.json` already declare that package, run `npm install` to restore `node_modules` before debugging app code.

If a targeted E2E fails before launch with `ENOENT: no such file or directory, scandir '<repo>/out'`, verify `ls out` immediately after `npm run build`. If Forge logs end around `Finalizing package` and `electron-forge:plugin:vite handling process exit` but no `out/` directory exists, treat it as a packaging-environment issue and do not debug the spec assertions yet.

## Common flaky test patterns and fixes

- **Initial app selection**: `po.setUp()` configures the test environment but does not import or select an app. Call `po.importApp(...)` before reading the current app or exercising chat/version UI unless the test deliberately covers the no-app state.
- **CLI invocation probes**: Instrument the exact executable or JavaScript entrypoint that production spawns. Wrapping `node_modules/.bin/<tool>` will not observe code that directly runs `node node_modules/<package>/lib/<entry>.js`, even when `.bin` is on `PATH`.
- **Dependency-install readiness probes**: Do not infer readiness by running the CI runner's `pnpm list` against modules installed by Dyad's bundled pnpm; cross-version Windows installs can report every dependency missing after a successful install. Poll the app's direct `node_modules/<dependency>/package.json` links instead.
- **TypeScript-dependent actions in freshly generated apps**: After `ensurePnpmInstall()`, also call `ensureCodeExplorerReady()` before triggering a manual Problems check or another action that loads the app-local `typescript` module. Direct dependency links can appear while the local TypeScript module is not yet resolvable, making the first check fail as an incomplete install.
- **After `po.importApp(...)`**: Some imports trigger an initial assistant turn (for example `minimal` generating `AI_RULES.md`) that can leave a visible `Retry` button in the chat. If the test is about a later prompt, first wait for that import-time turn to finish, then start a new chat before calling `sendPrompt()`, or helper methods that wait on `Retry` visibility may return too early.
- **Navigating right after `importApp`**: `importApp` returns only once `chat-input-container` is visible. Import navigates to the new chat asynchronously, and a helper that clicked the Apps link in the meantime raced that route change and landed on home with the sidebar pane closed, where `openAppsPane` waited for 60s. Keep that wait if the helper changes.
- **Agent tool approval setup**: Keep shared E2E setup defaults conservative (`autoApprove: false`) so approval flows remain testable. Tests whose fixtures intentionally run mutating Agent or Build tools must pass `autoApprove: true` explicitly; otherwise they can stall on an approval card and report misleading downstream timeouts.
- **MCP manual-consent coverage**: Pro enables `autoApproveSafeMcpTools` by default, independently of the setup helper's `autoApprove` option. Suites asserting consent buttons must explicitly persist `autoApproveSafeMcpTools: false` and poll the saved setting; otherwise safe tools finish successfully while the test times out waiting for `Always allow`.
- **After `page.reload()`**: Always add `await page.waitForLoadState("domcontentloaded")` before interacting with elements. Without this, the page may not have re-rendered yet.
- **Keyboard navigation events (ArrowUp/ArrowDown)**: Add `await page.waitForTimeout(100)` between sequential keyboard presses to let the UI state settle. Rapid keypresses can cause race conditions in menu navigation.
- **Navigation to tabs**: Use `await expect(link).toBeVisible({ timeout: Timeout.EXTRA_LONG })` before clicking tab links (especially in `goToAppsTab()`). Electron sidebar links can take time to render during app initialization.
- **Hover-open submenu locators**: Opening a parent menu can place the pointer over a navigation trigger and open its submenu before the next Playwright action, leaving both the trigger text and submenu label visible. Locate the trigger by `menuitem` role (and scope or select the first trigger when needed) instead of clicking unscoped exact text.
- **Mocked subscription status**: After replacing the status handler, emit the existing `chatgpt-connected` deep-link event and wait for the connected trigger label before hovering. A synthetic window `focus` event does not reliably refresh the account query, and a later refresh can disrupt the open submenu.
- **Navigation after nested menu assertions**: Close a nested Base UI menu with `Escape` before clicking the sidebar. The open modal menu intentionally intercepts outside pointer events, which otherwise appears as a repeated `<html> intercepts pointer events` navigation timeout on every retry and platform.
- **Collapsed sidebar app/chat lists**: App and chat sub-lists may be hidden until the sidebar rail item is hovered. Use page-object helpers such as `po.appManagement.showAppList()` or `po.chatActions.clickNewChat()` instead of asserting list items are visible immediately after navigation. On a loaded runner the sidebar can lose its hover state while the pointer sits on Apps (failure screenshot: home page, collapsed rail, no panel). Hovering the same spot again fires no `mouseenter`, so `hoverAppsIconUntil` (Navigation.ts) leaves the rail for longer than the 300 ms collapse delay before hovering again. Reuse it for any new Apps-panel wait.
- **Waiting for the chat after a Home prompt**: A prompt sent from Home creates the app (template copy, git init and commit) before the URL gains `?id=`. `expect.poll` defaults to 5s, which Windows CI can exceed; pass `timeout: Timeout.MEDIUM`.
- **Asserting on main-process log lines**: Test builds write `main.log` under the test's own `<userData>/logs`, and `app.getPath("logs")` points there, so read that path. (Before this, macOS E2E runs shared `~/Library/Logs/dyad/main.log` across every test and retry, so line counts picked up earlier tests.) Also read `main.old.log`, because electron-log rotates at 1 MB.
- **Starting a new chat during an active first turn**: Before calling `clickNewChat()`, wait until the first chat's ID is present in the URL. If the helper captures a null prior ID, the first chat's delayed navigation can satisfy its "some chat selected" assertion and leave the next prompt in the original chat.
- **Imported chat tab state**: Import flows should select the newly created chat through `useSelectChat().selectChat(...)`, not direct `navigate({ to: "/chat" })`, so current-session chat tabs are seeded consistently.
- **Selecting a specific existing chat after app switches**: Do not use raw `window.history.pushState` to force `/chat` route state; TanStack Router search validation may not observe/coerce it like in-app navigation. Select the app through UI helpers, hover the Apps rail to reveal the chat list, then click `data-testid="chat-list-item-<chatId>"` when the test needs an exact chat. Avoid "Open in Chat" when multiple chats exist because it can open a different chat than the scenario owns.
- **Never walk up from a text locator to reach a row**: `getByText(name).locator("xpath=..")` resolves to the innermost element holding the text, so any new presentational wrapper span silently re-points the parent and sibling buttons fall outside the subtree. Target the row directly by `data-testid` + a stable identifier attribute (e.g. `[data-testid="file-tree-file"][data-path="src/App.tsx"]`), adding those attributes to the component if they don't exist yet.
- **Mention menu selection**: Lexical mention menu items can be visible in the accessibility tree but outside Playwright's clickable viewport. Prefer narrowing the typed query and pressing `Enter`, or use a helper that selects the visible active item instead of raw `menuItem.click()`. Give `pressSequentially()` a per-key delay and wait briefly after the final character before pressing `Enter`; menu visibility can precede the plugin's final replacement-range update, leaving part of the query beside the inserted mention on slower Windows runners.
- **Confirming flakiness**: Use `PLAYWRIGHT_RETRIES=0 PLAYWRIGHT_HTML_OPEN=never npm run e2e -- e2e-tests/<spec> --repeat-each=10` to reproduce flaky tests. `PLAYWRIGHT_RETRIES=0` is critical — CI defaults to 2 retries, hiding flakiness.
- **`expect(...).toPass()` wrappers**: Give inner Playwright actions/assertions short explicit timeouts. Default 30s click/expect timeouts can consume the whole `toPass()` budget, so the retry wrapper never actually retries.
- **Avoid side effects inside `expect(...).toPass()`**: Because Playwright can rerun the callback, don't attach files, click submit, create data, or otherwise mutate app state inside it. Put only idempotent readiness checks in `toPass()`, then perform the side effect afterward and wait for the resulting state.
- **Cancellation after progress appears**: A renderer progress event can be emitted before the underlying subprocess starts. Before clicking cancel in a test that specifically exercises in-flight process cancellation, poll subprocess-owned evidence such as a run log or sentinel; otherwise cancellation can correctly win the startup race and make the test falsely fail.
- **Recorder readiness**: `preview-recording-bar` also renders during setup, while the preview reloads. Use `previewPanel.startRecording()` and wait for `preview-recording-stop-button` before interacting with the iframe; a banner visibility check alone can let the first click land in the document being replaced.
- **Chat prompt submission**: Keep the send-button click outside the input-refill `toPass()` loop and use the normal action timeout. A 1s click can dispatch successfully, then time out during home-to-chat navigation before messages or `Cancel generation` render; immediate `isVisible()` checks cannot prove submission failed, and refilling then sends a duplicate prompt.
- **`sendPrompt` retries and `@app:` mentions**: `ExternalValueSyncPlugin` only rebuilds typed `@app:Name` text into a mention node when the input's external value changes. A retry that refills identical text is not a change, so the mention stays raw and the visible-text check fails on every retry. The helper empties the editor before refilling; keep that when editing the retry loop.
- **Visual-editing saves that succeed and then fail**: If the trace shows the success toast followed by `Failed to create commit` and the source snapshot contains duplicated text/styles or growing whitespace, check for multiple `apply-visual-editing-changes` calls from a re-entered renderer effect. Keep the save single-flight across rerenders; retrying only the Playwright click does not prevent duplicate IPC mutations.
- **Setup-screen tests and provider env vars**: E2E worker processes reuse `process.env`, so tests that set fake provider keys (for example `OPENAI_API_KEY`) can affect later tests in the same worker. When a fixture intentionally shows the setup screen, explicitly clear any env key that would make the provider appear configured.
- **Pre-launch environment overrides**: Configuration set by a fixture's `preLaunchHook` must take precedence over shared launch defaults. Reset scenario-specific worker env before each hook, then assign shared launch defaults with `??=` (or pass them explicitly), so neither the launcher nor a previous test silently overrides the current scenario.
- **AI setup dialog tests**: `showSetupScreen: true` only prevents the fixture from injecting an API key; the home page opens the AI setup dialog after submitting a prompt with no provider configured. The dialog contains both a hidden `DialogTitle` and visible banner heading with "You're almost ready to build", so assert unique body copy or provider option buttons instead of a broad heading locator.
- **First-provider setup resume tests**: Saving the first provider key while a home prompt is pending now navigates home and auto-submits that prompt. E2E tests that only verify setup navigation should avoid saving a first key; tests that exercise the resume path should assert the prompt appears in `messages-list` and the selected app is set.
- **Enter key vs send button are different code paths**: Pressing Enter in the Lexical chat input goes through `EnterKeyPlugin` in `LexicalChatInput.tsx`, not the send-button click handler, and the two have diverged before (Enter once cleared the editor even when the submit was rejected, wiping the pending first prompt). "Unreliable" user repros of submit bugs may just be Enter-vs-button divergence. Tests of submit behavior — especially setup/pending-prompt flows — should cover `chatInput.press("Enter")`, not only the "Send message" button.
- **Custom model setup dialog**: When adding a custom model in Settings helpers, scope inputs to the "Add Custom Model" dialog, assert `#model-id` and `#model-name` values before clicking `Add Model`, and wrap the fill/click in `expect.toPass()`. Fast repeats can otherwise leave the name field empty or append text to the wrong field.
- **Local model picker assertions**: Ollama/LM Studio menu items can expose accessible names that combine display name and model id (for example `Testollama testollama` or `lmstudio-model-1 lmstudio-model-1`). Exact test locators should account for this duplicated label/id shape.
- **Version-prefix model picker selections**: Match model rows by stable provider/model attributes when possible. If an accessible-name fallback is required, include the delimiter after the model name (for example the period followed by whitespace before effort metadata), so `GPT 5` cannot select `GPT 5.2` and `Claude Sonnet 4` cannot select `Claude Sonnet 4.6`. After clicking a model, wait for the picker trigger to show the exact selected model name before sending a prompt; the compact trigger intentionally omits effort. When effort matters, verify it through the menu's accessibility state or the outgoing request snapshot because persistence and request routing update asynchronously.
- **Settings-dependent prompts**: After toggling a setting that affects the next chat request (for example Smart Context mode), wait for the persisted settings state with `expect.poll(() => po.settings.recordSettings().someKey)` before sending the prompt. UI clicks can return before the main-process settings write is visible to the request path.
- **Home Build-mode setup**: If a shared E2E helper expects home-screen prompts to run in Build mode, pin both `selectedChatMode: "build"` and `defaultChatMode: "build"` before returning to home. Retry the idempotent pin until persisted settings match when earlier setup writes can still settle; otherwise the effective-default mode effect can restore Basic Agent/local-agent and suppress proposal controls even after a Build-mode click.
- **Explicitly selecting the effective chat mode**: A new chat can store `chatMode: null` while its selector shows the inherited default. A page-object method that promises to select a mode must click that option at least once before polling the persisted chat row; skipping the click because the label already matches leaves the row unchanged.
- **Setup flows that intentionally switch away from Build**: Keep the Build default pinned until the setup dialog proves the pending prompt was queued, then restore `defaultChatMode: "local-agent"` before completing provider/Pro setup. Leaving Build as the persistent default overrides the post-setup Agent selection.
- **Experiment-gated local-agent tools**: Tool consent does not expose tools disabled by experiments. If an E2E fixture expects an experiment-gated local-agent tool (for example `execute_sandbox_script`), set the experiment through `set-user-settings` or the Settings UI before sending the prompt.
- **Local-agent MCP fixtures**: When `execute_sandbox_script` is enabled, MCP tools are exposed as sandbox host functions, not direct model tools. Fixture tool calls should invoke `execute_sandbox_script` and call the generated JS-safe function name (for example `testing_mcp_server__calculator_add(...)`), and the test should wait for MCP tool discovery before sending the prompt.
- **Local-agent MCP fixture routing**: Use a `tc=local-agent/...` prompt such as `tc=local-agent/mcp-calculator` for Agent v2 MCP E2Es. The legacy `[call_tool=...]` marker only drives the chat-completions fixture and will not produce an Agent v2 consent banner.
- **Plain HTTP MCP fixtures**: The Add Plugin dialog enables OAuth by default for HTTP servers. Tests using an unauthenticated or header-auth fake server must turn off the `Use OAuth` switch before submitting, or plugin creation starts the OAuth discovery flow instead of exercising the intended transport.
- **Settings-dependent app filesystem paths**: After selecting or resetting the custom apps folder, wait for `po.settings.recordSettings().customAppsFolder` to match the expected value before creating, importing, or reopening apps. The folder picker IPC can return before later app-creation paths observe the persisted setting.
- **Security review fix chat snapshots**: Clicking `Fix Issue` in the Security panel creates and selects a new chat asynchronously. Before snapshotting messages, wait for the fix prompt plus `Version N:` in `messages-list`; otherwise the snapshot can race between the original review chat and the fix chat.
- **`waitForChatCompletion` after actions that open a new chat**: `waitForChatCompletion()` only waits for a visible `Retry` button — if the currently displayed chat already finished a turn (e.g. the security review chat), it returns immediately even though the action's new chat hasn't started streaming. Wait for the new chat's prompt text in `messages-list` and for the triggering button's in-flight label (e.g. `Fixing Issue...`) to reach count 0 instead. Otherwise the next `getByRole("button", { name: "Fix Issue" }).first()` can silently match a different row while the first row is renamed to its in-flight label.
- **Monaco file-switch assertions**: For code-editor tests, don't stop at waiting for the editor textbox to appear. Wait until Monaco's active model URI matches the file you clicked; otherwise the test can type into a still-switching editor model and miss real file-switch races.
- **Monaco replacement after file switches**: Prefer focusing `.monaco-editor textarea`, clearing with `ControlOrMeta+A` + `Backspace`, inserting text, and polling the focused Monaco model value. `getByRole("textbox", { name: "Editor content" })` can target a stale editor after rapid file switches.
- **Cross-platform editor and Git content assertions**: Monaco model values and files restored by Git can use CRLF on Windows even when test input uses LF. Normalize `\r\n?` to `\n` at the assertion boundary; byte-for-byte comparisons make otherwise-correct editor and discard flows fail consistently on Windows.
- **Monaco race repros**: If a file-editor bug only appears during quick tab/file changes, alternate between the affected files several times in one test before declaring it non-reproducible. A single switch often misses save-vs-switch timing bugs that show up immediately under `--repeat-each`.
- **GitHub sync success assertions**: Scope "Successfully pushed to GitHub!" assertions to `getByTestId("github-connected-repo")`; the same text can also appear in a toast, causing Playwright strict-mode failures.
- **GitHub fake device flow**: After clicking "Connect to GitHub", setup-repo UI assertions can race the fake auth polling loop. The setup section may render just after a 5s default assertion timeout, so use a medium timeout for "Set up your GitHub repo" / "Create new repo" assertions that depend on connection success.
- **Fake GitHub reset isolation**: Reset both the bare repositories and the API catalog, collaborators, and push events. Playwright retries reuse the server process; deleting only the Git files leaves created names unavailable and hides the original failure behind "Repository already exists."
- **GitHub URL import app names**: Blurring the repository URL auto-fills the optional app-name input from the repo slug. When a test needs a custom name, blur the URL input and wait for that auto-fill before replacing the app-name value; filling immediately can concatenate the generated and custom names.
- **Supabase connection flows**: After clicking the Supabase connect button in E2E, wait for the connected project UI before navigating away or snapshotting. Match the project label with `getByText(name, { exact: true })`: the preview redirect notice also contains the project name, so substring matching violates strict mode. The connect helper can return before renderer state reflects the new integration.
- **Returning from database integration setup**: The Back button can return to the Apps/Home route instead of the selected app chat. Call `po.navigation.goToChatTab()` before sending an app-scoped prompt; otherwise the home input creates a new app and can trigger unrelated blueprint preconditions.
- **Uncommitted-files banner after manual commit**: Commit-triggered app screenshots write under `.dyad/screenshot`. If native-git banner tests still show one uncommitted change after a successful commit, inspect whether Dyad-managed `.dyad/` files are being excluded from Git status before blaming query invalidation.
- **Runtime baselines after generated commits**: Preview visibility can precede the asynchronous `.dyad/screenshot/<commit>.png` write. Before amending runtime artifacts into a clean baseline, poll for the screenshot file; checking and committing immediately can leave a later untracked `.dyad/`.
- **Git operations after generated commits**: Chat completion can precede dependency installation and runtime startup, which deliberately retain repository coordinator claims until preview readiness. Before GitHub publish/sync or direct Git mutations, wait for `preview-iframe-element`; otherwise loaded Windows runners can queue the Git operation past its assertion timeout.
- **Code mode after generated commits**: `CodeView` intentionally shows `Loading files...` while the app runtime is still installing dependencies. After `sendPrompt()`, call `po.appManagement.ensurePnpmInstall()` before switching to Code mode, then retain a UI readiness assertion so the test proves both runtime and renderer state.
- **Manual git commits inside app repos**: If an E2E helper runs `git commit` directly, configure `user.email`, `user.name`, and `commit.gpgsign=false` in that app repo first. Windows CI runners may not have a git identity, causing `Author identity unknown` before UI assertions run.
- **Toast-obscured clicks**: Sonner toasts can intercept clicks after settings saves. Prefer waiting for the expected toast/state transition and clicking a scoped stable target; avoid relying on forced DOM removal when app state may re-render immediately afterward.
- **Clicking a sonner toast's action button**: Sonner toasts animate continuously, so Playwright's actionability check loops on "element is not stable" until the toast auto-dismisses ("element was detached from the DOM"). Use `click({ force: true })` on the toast action button, and give the toast a longer `duration` in app code if users need time to click it.
- **A toast under the click target never auto-dismisses**: Sonner pauses a toast's timer while the pointer is over it, and Playwright parks the pointer on the target it is retrying. A toast that overlaps a dialog button in CI's small window therefore blocks the click for the whole timeout ("`<li data-sonner-toast>` subtree intercepts pointer events"). Close it first via its own close button (`Close error` for `showError` toasts, force-clicked), then wait for `[data-sonner-toast]` to reach count 0.
- **Unawaited `expect(locator)` fails the next test**: A missing `await` on a locator assertion rejects after the test's page closes ("Received: undefined") and Playwright attributes the rejection to whichever test is running in that worker by then. When a flaky failure's location points into a different, already-passed test, look for the missing `await` there.
- **Visual image swap URLs**: Use a reachable fake-server image URL for visual editing URL-swap tests. Broken external URLs (for example `example.com/*.png`) trigger `dyad-image-load-error`, remove the pending image change, and make "component modified" assertions time out.
- **Preview overflow actions during startup**: A preview-ready rerender can detach and close the animated overflow menu while Playwright waits for an item to become stable. For immediate toolbar actions such as Rebuild, open the menu and force-click the already-visible item so the action is dispatched before that rerender.
- **Preview component selection during streaming**: The component-picker button is disabled while the preview is loading, including during an active chat turn. For queue edit/restore coverage that needs selected components during a stream, seed them through the hybrid chat harness instead of waiting on the disabled Playwright control.
- **Selecting the already-active preview tab collapses the panel**: The preview-panel tabs are toggle-to-close — clicking the tab for the mode that is already active closes the whole preview panel instead of being a no-op. Don't call `po.previewPanel.selectPreviewMode(mode)` "just to be sure" when that mode is already selected (e.g. `preview` right after `sendPrompt()`); subsequent toolbar clicks then fail with click timeouts because the panel is collapsed.
- **Preview loading screen assertions**: Use `po.previewPanel.locatePreviewLoadingScreen()` / `locateLoadingAppPreview()` test IDs instead of asserting exact loading copy. The user-facing status text can change independently of the loading state contract.
- **Blank preview after restart**: If a restart E2E trace shows `ERR_CONNECTION_REFUSED`, then a later `proxy-server-start`, and the failure screenshot has a blank preview, check whether the renderer reloads the iframe on the proxy-ready app-output event. A longer snapshot timeout will not fix a frame that already navigated to the dead proxy URL.
- **Preview error fixtures**: If a fixture only needs to remove the dev script, use targeted `dyad-search-replace` against `package.json`; rewriting the whole file can create `ERR_PNPM_OUTDATED_LOCKFILE` and mask the intended preview error.
- **Preview startup error logs**: `pnpm` can print actionable failures such as `ERR_PNPM_NO_SCRIPT Missing script: dev` on stdout, so don't assume only stderr/`level="error"` entries drive the loading-screen error banner. Re-run suspicious preview-error E2Es with `env -u NO_COLOR` because local `NO_COLOR`/`FORCE_COLOR` warnings can accidentally make assertions pass.
- **Custom preview commands**: If an E2E fixture overrides the app start command with a custom server, make it print the served `http://localhost:<port>` URL to stdout. The preview runtime detects the port from app output; a silent server can start successfully while `preview-iframe-element` never appears.
- **Cloud sandbox snapshot assertions**: Preview iframe visibility can happen before the fake cloud sandbox has accepted the latest upload. When asserting remote snapshot changes, poll `get-cloud-sandbox-status` and wait for `syncRevision` to advance before reading the iframe digest; if the next action can trigger a full sync or cancel pending work (for example Undo), wait for the revision to settle first so a debounced upload is not skipped. The first full sync can be revision `1` even when it already includes the prompt change.
- **App file snapshots and Dyad-managed runtime files**: If a spec snapshots app files but does not care about package-manager runtime config, scope `po.snapshotAppFiles({ files: [...] })` to the scenario-owned files. `pnpm-workspace.yaml` can be generated asynchronously by app startup and make otherwise unrelated snapshots timing-dependent.
- **Local-agent message version counts**: ARIA snapshots that include `Version N: (... files changed)` should use a regex for the file count unless the exact count is the behavior under test. Runtime-created files such as `pnpm-workspace.yaml` can change those counts without changing the scenario.
- **App-upgrade version labels**: Do not hardcode the exact `Version N` after an upgrade commit. Runtime baseline commits can advance the number; assert a visible `/^Version \d+$/` control or compare the before/after version when the increment itself matters.
- **Stable message ARIA snapshots**: If snapshots intermittently miss version metadata even though the assistant turn finished, retry the ARIA capture itself. A retry wrapped only around comparing a pre-captured string cannot observe React Query metadata that arrives after the first capture.
- **Uncommitted-files banner clean state / renderer restarts**: If a prompt/app startup creates Dyad-managed runtime files before a banner test asserts a clean worktree, commit that runtime baseline first. Avoid `page.reload()` for packaged Electron app restart simulations; SPA file routes can fail with `net::ERR_FILE_NOT_FOUND`. If a test needs to recreate the renderer, ask the main process to `BrowserWindow.loadFile(path.join(app.getAppPath(), ".vite/renderer/main_window/index.html"))`. TanStack Router can supersede that index navigation while restoring the persisted route, causing `loadFile()` to reject with `ERR_ABORTED (-3)` even though the route loaded; tolerate only that code and retain post-reload UI assertions.
- **Reloading a newly opened product window**: Wait for `page.waitForLoadState("load")`, not only `"domcontentloaded"`, before forcing a main-process `loadFile()`. Starting the reload while the original `BrowserWindow.loadFile()` is still settling can abort the original navigation and make the replacement fail with `ERR_FAILED (-2)` on CI.
- **File diff buttons in message snapshots**: Source-file `A`/`M`/`D` diff buttons can be present in one runner environment and absent in another even when the version summary and assistant output match; omit those buttons from broad message snapshots unless file-level diff UI is under test. Keep the generated `pnpm-lock.yaml` entry but normalize its volatile `+N -N` suffix.
- **Version restore clean state**: If a restore/switch-version test fails with `Cannot revert: working tree has uncommitted changes` from a runtime `pnpm-workspace.yaml`, and exact version numbers are under test, amend that runtime file into the current generated commit instead of adding a new baseline commit that shifts `Version N`.
- **Completion notifications for another chat**: When testing completion notifications while viewing a different chat, make the fake LLM response slow (for example `[sleep=medium]`) or otherwise prove navigation has settled before completion. Fast canned responses can complete while the route still points at the original chat, so the notification handler correctly treats it as the active chat.
- **Completion notifications while hidden**: The handler reads `document.visibilityState` when the response completes, and a canned `hello` can complete ~100ms after Send, before a post-send `simulateAppHidden` lands. Hide before sending the prompt; the override does not affect Playwright's ability to type or click.
- **Updating E2E snapshots**: Pass the update flag directly to the project script, e.g. `PLAYWRIGHT_HTML_OPEN=never npm run e2e -- --update-snapshots=all e2e-tests/<spec>.ts`. Use the explicit `=all` value because Playwright's optional update mode otherwise consumes the following spec path as its argument. Do not insert another `--` before the flag; Playwright will compare instead of updating.
- **Request-dump snapshot final newlines**: `snapshotServerDump("request")` snapshots raw `JSON.stringify(...)` output, which has no final newline. If formatting adds one to a committed `.txt`/extensionless baseline, regenerate it with `--update-snapshots`; do not hand-edit it or change the helper globally.
- **Browser resource teardown**: Tests that start long-lived browser resources such as microphone recording must stop them before the test ends. Killing Electron while Chromium's audio service is active can leave Playwright's worker teardown waiting on a stale browser connection until the worker timeout, even when the test itself passed.
- **Electron fixture teardown**: Call `electronApp.close()` before an OS-level process-group fallback. Do not treat the Electron application's `close` event as proof that Playwright cleanup finished: wait for both `electronApp.close()` and the launched child process to exit. Killing only the Electron PID can leave preview-server descendants or Playwright's protocol connection alive, causing a worker teardown timeout minutes after every test has passed.
- **Preview-panel test isolation**: A CDP connection can expose Dyad product windows alongside the borrowed app page, and context-level init scripts cannot be removed. Never reset a preview batch by closing arbitrary `context.pages()` or clearing the borrowed context; run one test per process and rotate the preview `WebContentsView` to a fresh in-memory session between tests.
- **Runtime test discovery**: In Playwright JSON produced by `--list`, every raw test `status` is `skipped` because nothing executed; use `expectedStatus === "skipped"` to detect declared skips. Select an individual discovered test with escaped `file:line` plus an exact file/title grep, and give each subprocess its own JSON report and output directory.
- **Agentic plan completion assertions**: Build/Plan turns are no longer capped at the legacy continuation boundary, so fixture-driven plans can reach the acceptance controls in one turn. Wait directly for stable plan UI such as `accept-plan-new-chat`; do not require a `Keep going` button that may never render.
- **Main-owned user-input follow-ups**: A resumed turn may route to fallback fake-model prose instead of the original `tc=...` fixture's next text. Finish the import-time turn and start a fresh chat first, then assert the exact persisted follow-up prompt and a new completed assistant message rather than canned copy or the global `Retry` footer.
- **Packaged Electron chat replay**: Do not use `page.reload()` to test remount/replay; the packaged `file://` route can fail with `ERR_FILE_NOT_FOUND`. Switch to another chat and back through the chat tabs, which remounts the message list through the supported app navigation path.
- **Click timeouts with "subtree intercepts pointer events" across many specs**: When several unrelated specs all time out clicking the same button and the call log says another element's "subtree intercepts pointer events", it's a CSS layout overlap (often a flex item shrinking below its `flex-shrink-0` content — see rules/ui-styling.md), not a flaky test. Look at the failure screenshot first and fix the app layout instead of retrying clicks.
- **Negated assertions pass vacuously**: Playwright treats a locator matching zero elements as satisfying `not.toHaveAttribute` / `not.toHaveText` / `not.toContainText`. A renamed test id, a collapsed parent, or a Windows path-separator difference then makes the check pass without ever exercising the feature. Assert the element exists first (`await expect(row).toBeVisible()`), then assert the negation.
- **Filesystem-heavy IPC assertions**: Operations that delete or copy whole app directories (e.g. bulk app delete) can exceed the 5s default expect timeout on CI runners. Give the post-operation assertion an explicit `{ timeout: 30_000 }`.
- **Expensive platform/framework matrices**: Split scenarios that each install dependencies or run production builds into separate tests. Each scenario then gets its own timeout, retry, and failure identity on slower Windows runners instead of sharing one monolithic budget.
- **Env var saves queue behind app startup**: `set-app-env-vars` writes `runtime-config`, which the preview holds until dependency install finishes, so a Save right after a prompt can sit in `Saving...` for longer than a click timeout on Windows runners. The form closes immediately, and each save builds its list from the rows the panel currently shows. After each save, wait for the new row (`edit-env-var-<key>`) before the next edit.
- **Deleting freshly generated apps**: Prompt completion can precede background preview dependency installation. Before bulk deletion, wait for the latest app's `preview-iframe-element`; otherwise deletion can spend its whole timeout interrupting still-installing runtimes one by one.
- **Fake Anthropic engine routes**: When app code uses Anthropic direct passthrough, the fake LLM server must handle `/v1/messages` (and provider-prefixed variants like `/engine/v1/messages`), not just `/chat/completions`. Anthropic tool results come back as user messages with `tool_result` content blocks, so fixture turn counting must skip pure tool-result messages. A user message can contain both `tool_result` and real text (for example queued plan comments); route the text as a real prompt instead of discarding the whole mixed message.
- **Fake LLM fixture routing**: If a `tc=...` prompt unexpectedly returns the canned fallback and proposal buttons never appear, inspect `testing/fake-llm-server` routing. OpenAI-compatible requests can send user content as text parts, append a `<system-reminder>` to marker prompts, or end with a non-user message, so fixture and marker checks should use the extracted last user text and prefix matching where suffix metadata is allowed—not raw `messages[messages.length - 1].content`.
- **Fake LLM streamed tool calls**: watch for the client giving up on `res`, never on `req`. Since Node 16 an `IncomingMessage` emits `close` as soon as the request itself is complete — for a POST whose body express already parsed, that is before the first SSE chunk goes out — so a `req.on("close")` guard trips on every call and the fixture bails mid-stream without ever calling `res.end()`. The symptom is a turn that streams forever with an empty assistant message: the tool never runs, and the E2E times out waiting on a locator that only exists after it does. `curl -N` the fixture directly and count the `data:` chunks to tell a hung fixture apart from an app bug.
- **Local-agent fixture `delayMs`**: Reserve `delayMs` for cancellation/connection tests that intentionally keep a response open. An ordinary fixture can treat the completed request as an abort and send no response, leaving the UI on the streaming animation; when waiting for background work such as a debounced indexer, wait after the prerequisite turn settles in the E2E instead.
- **Legacy local-agent `code_search` coverage**: `code_search` is hidden when code explorer is enabled and ready, so specs that explicitly test `code_search` should set `enableCodeExplorer: false` and poll persisted settings before sending the fixture prompt. Otherwise local and CI can render different snapshots depending on code-explorer readiness.
- **Local-agent request-dump snapshots and code explorer**: If a request-dump spec is not testing `explore_code`, pin `enableCodeExplorer: false` and poll `po.settings.recordSettings().enableCodeExplorer` before sending the prompt. Otherwise the serialized prompt/tool list can flip between `code_search` and `explore_code` depending on whether indexing finished first.
- **Supabase destructive SQL migration proposals**: Auto-approve does not apply destructive SQL changes. If an E2E prompt returns a destructive SQL proposal (for example `DROP TABLE`), call `po.approveProposal()` before asserting that a migration file or app-file change exists.

## Triaging failures from a CI run's html-report

- Electron can expose a window before the packaged document loads, and TanStack Router can replace its entry URL before the test observes it. Wait for the Dyad preload bridge before renderer IPC. To reload the packaged document, resolve its entry from `app.getAppPath()`; the current `file:///` route may not exist on disk.
- If the Playwright artifacts have expired, query failed job IDs from
  `gh run view --json jobs`, then inspect each E2E job with `--job <id> --log`.
  The final Playwright summary and inline snapshot diff usually preserve the
  failing specs and assertion evidence even when traces are gone.
- In the merged `html-report` artifact's `results.json`, failure screenshots are embedded as base64 in `attachments[].body` (the `path` field is empty or CI-side); decode the body to view them. Trace zips live in the artifact's `data/` directory, keyed by the hash in the CI-side path.
- Read the `data/*.markdown` error-context page snapshots first (`grep -l "<spec keyword>" data/*.markdown`). They capture alert and toast text inside dialogs, so an "element(s) not found" failure often turns out to be an app error the test never asserted.
- If a trace attachment's CI-side hash is absent from the merged report's `data/` directory, scan `data/*.zip` by grepping each archive's `test.trace` for the spec filename; some report merges rename resource hashes.
- The merged report mixes macOS and Windows shards, and `results.json` does not say which OS a failure came from. Grep the extracted `test.trace` for `"platform":"darwin"` or `"platform":"win32"` before reasoning about OS-specific causes.
- Before root-causing a failure on a PR branch, download the `html-report` from a recent main-branch CI run and check whether the same spec fails there — pre-existing main failures are out of scope for the PR's deflake.
- When a feature intentionally changes from restart-durable to process-lifetime state, replace restart/legacy-store E2E assertions with a renderer-reload contract. A test polling the removed persistence IPC can fail before it ever exercises relaunch and look like a recovery regression.

## Real Socket Firewall E2E tests

- If a package-manager E2E fixture mutates `package.json` after importing an
  app and then runs a custom `pnpm install` command, include
  `--no-frozen-lockfile`. CI sets frozen lockfile by default, and
  `ERR_PNPM_OUTDATED_LOCKFILE` can otherwise mask the intended Socket Firewall
  or ignored-build behavior.
- If you change the add-dependency/socket-firewall command launch path (for example `spawn` vs PTY execution), proactively run `npm run e2e e2e-tests/package_manager.spec.ts` after `npm run build`. Unit tests and package builds do not cover the real packaged-Electron Socket Firewall flow.
- Keep the target package manager's stores (`npm_config_store_dir` / `pnpm_config_store_dir`) fresh for real `sfw` E2E tests so cached target packages cannot produce false negatives. The pnpm-backed tests may reuse the runner's separate `npm_config_cache` for the pinned `npx` wrapper and binary, then warm it before Electron launches.
- `sfw` fetches release metadata from GitHub's API without using `GITHUB_TOKEN`; once the shared unauthenticated quota reaches zero, bounded retries all fail with `Unable to fetch latest release`. Give the E2E job only `contents: read`, expose its token under a dedicated `SFW_GITHUB_TOKEN`, preload the narrow API-header shim during warmup, and remove the variable before launching Electron so generated-app processes cannot inherit it.
- A timeout set inside a test body does not cover auto-fixture setup that runs first. For slow `preLaunchHook` work, set `ElectronConfig.testTimeout` so the `electronApp` fixture extends the budget before starting the hook.
- Live malware verdicts are not stable test fixtures: both `lodahs` and `axois` security placeholders can install successfully. Use a narrowly scoped firewall-command shim for deterministic blocked-verdict/file-preservation coverage, and retain separate real-firewall installation coverage.
- In package-manager E2E shims, execute the resolved `pnpm` path directly. CI setup can provide a shell wrapper, and running that wrapper through `process.execPath` makes Node parse shell syntax instead of invoking pnpm.
- Fake package-manager shims must parse subcommands across the full argv, not only `argv[0]`. Dyad can invoke `pnpm` as `pnpm --config.pm-on-fail=ignore --config.confirmModulesPurge=false --config.strictDepBuilds=false install`, so fake pnpm scripts should recognize config-prefixed `install`, `run dev`, and `--version`.

## Dialog focus readiness

- After opening the Add Plugin dialog, wait for its initial Name field to be focused before filling other inputs. Base UI autofocus can otherwise redirect a fast Command fill into Name.

## Native scroll readiness

- In virtualized-chat E2Es, wait for native wheel/PageUp movement to settle before recording a reading anchor; a gap threshold alone can pass mid-animation. Bound the settling wait and retain subsequent no-drift assertions.
- Do not combine the chat scroll controller with Virtuoso `initialTopMostItemIndex: LAST`: its index-scroll operation retries on size changes until 150ms of quiet, so fast streaming can keep jumping to bottom after user scroll-away. Let the controller own initial positioning too.
- When testing initial virtualized-chat positioning, sample after animation-frame callbacks and check CSS visibility/opacity; geometry alone can count hidden measurement rows. Cover both opening a long chat at the bottom and restoring a deliberate top-of-history reading position.
- Before virtualized rows are measured, `scrollHeight === clientHeight` can make a saved `scrollTop: 0` look like bottom-follow intent. Preserve explicit reading intent through that phase, and assert the restored position after content measurement and native scrolling settle.

## Waiting for button state transitions

When clicking a button that triggers an async operation and changes its text/state (e.g., "Run Security Review" → "Running Security Review..."), wait for the loading state to appear and disappear rather than just waiting for the original button to be hidden:

```ts
// Wrong: waiting for original button to be hidden may race
const button = page.getByRole("button", { name: "Run Security Review" });
await button.click();
await button.waitFor({ state: "hidden" }); // Unreliable

// Correct: wait for loading state to appear then disappear
const button = page.getByRole("button", { name: "Run Security Review" });
await button.click();
const loadingButton = page.getByRole("button", {
  name: "Running Security Review...",
});
await loadingButton.waitFor({ state: "visible" });
await loadingButton.waitFor({ state: "hidden" });
```

This pattern provides a more reliable signal that the async operation has completed, because:

1. It confirms the operation actually started (loading state appeared)
2. It confirms the operation finished (loading state disappeared)
3. It avoids race conditions where the button might briefly be in the DOM but not yet updated

For streamed progress indicators that may complete quickly, allow the assertion to match either the transient in-progress text or the final completed text, then assert the final state after the operation completes.

## `toBeDisabled()` passes for free — assert the enabled baseline too

A control's `disabled` prop is usually an OR of several preconditions, so
`toBeDisabled()` can pass for a reason that has nothing to do with the gate
under test, and stays green if that gate is deleted. Real example: asserting the
annotator button is disabled during a recording passed in the `recorder`
fixture, but only because that minimal fixture never initializes the component
selector and `!isComponentSelectorInitialized` is in the same list — the button
is disabled for the whole test. Always assert `toBeEnabled()` in the state
before the gate applies. If that baseline fails, the disabled assertion proves
nothing and needs a different fixture (or no E2E at all).

## E2E test fixtures with .dyad directories

- Restart smoke tests must reopen the same user-data profile and explicitly verify the persisted session ID. Electron teardown must tolerate an already-disposed Playwright process channel; otherwise a successful restart can fail again during fixture cleanup.

When adding E2E test fixtures that need a `.dyad` directory for testing:

- The `.dyad` directory is git-ignored by default in test fixtures
- Use `git add -f path/to/.dyad/file` to force-add files inside `.dyad` directories
- If `mkdir` is blocked on `.dyad` paths due to security restrictions, use the Write tool to create files directly (which auto-creates parent directories)

## Local-agent blueprint fixtures and rename assertions

- `write_app_blueprint` fixture args must include at least one entry in `visuals` (`.min(1)` in the tool schema). An empty `visuals: []` fails tool validation silently: the blueprint card still renders from the streamed XML tag and "Approve Plan" is clickable, but approval fails with "Blueprint data is unavailable. Please regenerate the plan." because the plan never reached the renderer atom.
- After a rename/approval, the title bar's `data-app-path` can update a beat later than `data-app-name`. Assert the name AND the path inside a single `expect(async () => {...}).toPass()` poll instead of reading `getCurrentAppPath()` once after the name matches.

## Benchmark harness interactions

- A union locator (`a.or(b)`) is strict: a valid empty list can render both its container and empty-state element. Select a visible alternative, then separately assert no rows; do not mistake the two different test IDs for duplicate IDs.
- Open a menu before counting its lazily mounted options. For mutations, wait for the request or persisted API state before navigating away; an immediate `goto` can abort a correct save, an optimistic UI change is not proof of a committed write, and `toHaveCount(0)` before list hydration can falsely pass.
- Benchmark rescoring must use unchanged checkpoint tags and cloned snapshots. Preserve previous artifacts. If a judge consumes test outcomes, refresh its verdict when that evidence changes; retain only verdicts based on unchanged evidence. Infrastructure failures or missing judges are unscored, not model-quality zeros.
- Do not wait for `response.finished()` on a successful 204 mutation response: Chromium/Playwright can leave that wait pending even after the server committed. Wait for the response headers and then assert persisted state; include 204 as well as JSON responses in helper regression tests.

- Rebuild-menu interactions must retain Playwright actionability checks; forced coordinate clicks can miss the animated item while reporting success. Reopen the menu on a bounded pre-click retry if preview rerenders close it. For dependency replacement, poll the installed package version rather than a transient loading screen or directory existence.
