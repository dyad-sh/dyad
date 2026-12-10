# DyadError and telemetry

Use `DyadError` from `src/errors/dyad_error.ts` when throwing from **main process / IPC handlers** (or code only called from there) for failures that are **not product bugs**: validation, missing entities, auth/setup prerequisites, user refusal, conflicts, rate limits, etc.

## API

- **`DyadErrorKind`** — enum classifying the failure.
- **`new DyadError(message, kind)`** — `error.name` is `"DyadError"`; use `error.kind` for branching.
- **`isDyadError(error)`** — type guard.
- `DyadError` has no `code` field, but `kind` and `message` survive IPC (`serializeIpcError` / `deserializeIpcError`). When the renderer must tell apart two errors of the same kind, export the message as a constant from `src/shared/` and compare both `kind` and `message` (see `src/shared/neon_auth.ts` and `useNeon`). Matching on `kind` alone treats every `Auth` error as one state.

## Telemetry (PostHog `$exception`)

`sendTelemetryException` in `src/ipc/utils/telemetry.ts` calls `shouldFilterTelemetryException`, which **does not send** exceptions for:

| Kind            | Use for                                                                             |
| --------------- | ----------------------------------------------------------------------------------- |
| `Validation`    | Invalid input, limits, malformed URLs, Zod-style client mistakes surfaced as errors |
| `NotFound`      | App/chat/plan/file missing, stale IDs                                               |
| `Auth`          | Not signed in, missing token, GitHub not linked                                     |
| `Precondition`  | Wrong state for the operation (e.g. feature not installed, sandbox/path rules)      |
| `Conflict`      | Duplicates, git working-tree conflicts, push rejected — user/environment fixable    |
| `UserCancelled` | User declined a tool or similar explicit refusal                                    |
| `RateLimited`   | Quota / 429-style limits (also see legacy `RateLimitError` handling)                |

**Always sent** (actionable or unknown): `External`, `Internal`, `Unknown`.

Prefer **`DyadError`** over growing `FILTERED_EXCEPTION_MESSAGES` in `telemetry.ts` when the failure is stable and classified.

Responses API stream errors can arrive through AI SDK `onError` as plain objects with nested `error.message`, even with HTTP 200. Extract that message before classifying authentication failures; `String(error)` produces `[object Object]`. Cover both HTTP failures and streamed errors when changing provider validation.

Vercel SDK `ResponseValidationError` can follow HTTP 200 after a project was created (e.g. SDK 1.18.0 rejected `resourceConfig.buildMachineType: "basic"`). Surface the API error message or validation cause and include connect-existing guidance for 2xx responses even when details exist; normal API errors extend `VercelError` instead. Keep project-creation telemetry limited to fixed classification fields, since both provider messages and validation stacks can contain private data.

A new self-hosted surface has to be registered in **two** places, not one: its channel prefix in `SELF_HOSTED_CHANNEL_PREFIXES` (which strips `exception_message` and non-frame stack lines), and its error classes by name in `shouldFilterTelemetryException` (which drops the event outright). The prefix alone is not enough because another feature can reach the same server on its own channel — the Coolify deploy talks to GitLab on a `coolify:` channel — and `DyadErrorKind.External` is not otherwise filtered. Give the transport failure its own named error class; a bare `DyadError` cannot be name-matched. Put the name constants in `src/shared/*_error_names.ts` so `telemetry.ts` does not import the client (see `coolify_error_names.ts`, `gitlab_error_names.ts`).

For self-hosted connection failures, inspect nested `cause` (including `AggregateError.errors`): Node's `fetch failed` alone hides TLS/DNS/socket codes. Global main-process `fetch` uses Node's HTTP stack; Electron's Chromium-backed API is `net.fetch`, so successful curl/browser requests do not prove equivalent trust or proxy configuration.

## Non-Pro event sampling (renderer)

The renderer PostHog `before_send` (in `src/renderer.tsx`) drops ~90% of events for **non-Pro** users. Any event whose audience is primarily free users (conversion funnels like `promo_click`, upgrade CTAs) must be added to `shouldBypassNonProTelemetrySampling` in `src/lib/posthogTelemetry.ts`, or it will be silently undercounted 10x. Errors, `app:initial-load`, and `sandbox.script.*` already bypass sampling.

Do not treat PostHog's renderer-derived macOS version as the real OS version:
Chromium caps the macOS user-agent token at `10.15.7`, including on Apple
Silicon. Capture the actual version in the main process (for example with
`app.getSystemVersion()`) when OS-version diagnosis matters.

Keep cross-source error throttling in renderer `before_send`: PostHog's internal exception rate limiter does not uniformly cover manually captured IPC exceptions or custom error-shaped events. `PostHogErrorDeduper` applies the shared tier-aware policy there and persists only bounded fingerprint hashes and counters, never raw error payloads.

Sampling exemptions and error deduplication serve different purposes. An error-shaped event such as `sandbox.script.failed` can bypass the non-Pro random sampler and still be deduplicated; use `dyad_error_suppressed_count` on the next admitted event when reconstructing its volume.

When changing crash exemptions, inventory `sendTelemetryEvent` emitters instead of relying only on a naming suffix. Most process crashes use `:crash_detected`, but the code-explorer host uses the deliberate `code_explorer:host_crash` crash-loop signal.

## IPC handlers

- **`createTypedHandler` / `createLoggedTypedHandler`** rethrow the original error after telemetry — `DyadError` is preserved.
- **`createLoggedHandler` (`safe_handle.ts`)** rethrows `DyadError` unchanged so the renderer keeps `instanceof DyadError`.
- In broad `catch` blocks that convert unknown failures to `DyadError`, first rethrow existing `DyadError` instances. Otherwise an already-classified error (for example `Precondition` or `External`) can be wrapped as the wrong kind and change telemetry filtering.
- Classify provider credential rejection (HTTP 401) where the API client is built, not in one handler. Neon has ~30 `getNeonClient()` call sites, so `createNeonApiClient` installs an axios response interceptor that sets `reconnectRequired` and throws the shared reconnect `DyadError`; a handler-local 401 check left project discovery, branch, and agent paths showing a failing Retry instead of Reconnect. Check expiry against the client's captured credentials before latching: `getNeonClient()` checks expiry only when building a client, so a client held across long work (dev-branch migration copy) can get an expiry 401 that must refresh and retry once, not force a browser sign-in.
- When changing a main-process utility from swallowing/logging failures to throwing `DyadError`, audit non-IPC callers such as `app.whenReady()` startup, deep-link handlers, and consent callbacks. These are outside typed handler boundaries, so wrap best-effort writes or surface an explicit dialog instead of letting an unhandled rejection block `createWindow()` or send a success event.

## Migration

Most IPC/main paths and shared utilities (`git_utils`, Supabase admin, local agent tools, etc.) now use **`DyadError`** with an appropriate kind. Remaining `throw new Error(...)` are usually **dynamic** messages (`throw new Error(err.message || …)`), **multi-line** throws, or **renderer** code where telemetry filtering is less critical.

**Do not** import `DyadError` inside preload (`src/preload.ts`) without verifying the preload bundle; preload continues to use plain `Error` for invalid channels.

**Legacy:** `FILTERED_EXCEPTION_MESSAGES`, `RateLimitError` (429) handling in `telemetry.ts`, and bare `TypeError: fetch failed` (via `isGenericFetchFailedError` in `posthogTelemetry.ts`) remain for plain `Error` paths not yet migrated. Renderer PostHog `before_send` uses `shouldFilterPostHogExceptionEvent` for the same fetch noise from autocapture.

When projecting raw main-process errors into renderer-visible text, treat the projection as a security-sensitive boundary and document the redaction tradeoff: a denylist preserves actionable unknown output but cannot guarantee removal of every identifier. Test known sensitive syntax variants, including authorization headers, identities, common secret/token shapes, quoted and unquoted paths with spaces or embedded delimiter characters, `--flag=/path`, bracketed paths, UNC paths, generic URL schemes, scheme-less/SCP Git remotes, and internal hostnames. Test public remediation URLs, source locations, and common filenames separately so redaction does not erase the guidance users need. Pre-bound both total untrusted text and individual lines before running regex-heavy sanitization, then apply the final length bound after composing prefixes or guidance so the serialized state can never exceed its codec limit. Audit every renderer site for bounded multiline presentation when increasing that limit.

For Supabase/Neon API error text shown in a renderer banner, use `redactProviderErrorMessage` (`src/ipc/utils/provider_error_redaction.ts`), not `safeGithubOpsErrorMessage`: the Git redactor removes generic URLs and selected sensitive hostnames, which erases the redirect URL or preview address the user has to fix. Redact only the provider-derived detail, then bound the composed message with the codec's exported limit (e.g. `PREVIEW_AUTH_MESSAGE_MAX_LENGTH` in `src/app_run/state.ts`) rather than a second copy of the number. A pre-bound cut, or a provider's own truncated body, can leave a credential no pattern recognizes: a quoted value missing its closing quote, or a URL's `user:pass` before its `@`. Let quoted-value patterns end at the line or input end, and drop the partial token at the cut. A URL password may legally hold `'`, `,`, `;`, `&` or a raw `@`, so do not end URL userinfo at those: match it to the last `@` of the authority (it still ends at `"`, so a JSON `"url":"..."` cannot run into a later `"email":"...@..."` field), and when the cut lands inside a URL's authority, drop the whole URL from its scheme rather than walking back to the nearest value delimiter, which can stop inside the password. Build the userinfo pattern and the cut's authority-end check from one shared character set; when the cut check missed `"`, `<` and `>`, it dropped pathless URLs in JSON bodies. Test each of those delimiters both inside a whole password and at the cut. Run the userinfo pass before every other pattern: a password such as `private&token=123` lets the secret-assignment pass redact through the `@`, after which the userinfo pattern no longer matches and `dbuser:private&` reaches the renderer. Add a regression case for each pattern that can match inside a password. A secret query parameter's value may also legally hold `'`, `,` or `;`, so end it only at `&`, `#`, whitespace, `"`, `<` or `>`, in its own pass before the secret-assignment pass, whose prose delimiters turned `?password=firstpart,secondpart` into `?password=[redacted],secondpart`. The digit heuristic that keeps prose such as `Invalid token: it has expired` must apply only when neither the name nor the value is quoted; a quoted passphrase (`password: 'correct-horse-battery-staple'`) has no digit and otherwise reaches the renderer whole. A match kept as prose has still consumed its value, so `replaceAll` resumes after it: in `Invalid token: password='secret123'` the kept `token: password=` hid the quoted password from every later match. Scan a kept match again from its value (an `exec` loop that resets `lastIndex`), and test each assignment shape nested inside a prose field.

Never treat a diagnostic remaining unchanged after denylist sanitization as proof that it is safe for third-party telemetry. Arbitrary provider/tool errors can still contain prompts, source snippets, customer identifiers, or unknown credentials; emit fixed classification metadata or explicitly allowlisted machine-generated fields instead, and do not bypass an expected failure's `DyadErrorKind` by manually capturing a plain `Error`.

Before projecting a stored `error` column, verify its semantic use by status: some lifecycle rows reuse error fields for partial-result or success notices that must remain intact. Apply renderer redaction at the IPC projection boundary rather than a shared in-process loader so trusted agent remediation paths retain actionable diagnostics.

Truncation helpers with a caller-supplied bound must also handle bounds shorter than their truncation notice; never pass a negative slice endpoint through and return a value larger than the requested limit.

## Automation pitfalls

- When auto-inserting `import { DyadError, DyadErrorKind } from "@/errors/dyad_error"`, **never** place it inside another `import { ... }` block — it must be its own import statement or TypeScript fails with “Identifier expected” at the next line.
- Automated line-based migrations must **not** match strings inside **test fixtures** (e.g. template literals that embed sample source code); that can inject imports into fake file content.
