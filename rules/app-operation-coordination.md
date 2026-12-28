# App operation coordination

Use `appOperationCoordinator` for main-process operations that need exclusion
against other work on the same app. Declare only the resources the operation
actually touches; never use a raw numeric `appId` with `withLock`.

## Resource domains

Preview cookie isolation is captured at Dyad startup and changes require restarting Dyad. Never mix isolated and shared-localhost proxies in one process: a shared writer can recreate the credentials an isolated reader's one-time sweep removed. Retire an app's namespaced localhost cookies before every isolation-disabled start, including on app-specific domains, so returning to isolated localhost cannot resurrect a hidden login.

Insert cookie namespaces after browser security prefixes (`__Host-`, `__Secure-`, `__Http-`, `__Host-Http-`); prepending them disables browser enforcement. Match prefixes case-insensitively, as Chromium does: lowercase and mixed-case names also receive prefix protections. Cleanup must recognize both formats, and foreign-namespace exemptions apply only to shared `localhost`, never to an app-specific hostname.

Shared-localhost preview cookie namespacing must expire both the per-app and legacy shared cookie on deletion, including HttpOnly deletions. Otherwise removing the namespaced cookie lets request forwarding fall back to the stale shared session. Detect deletions with RFC 6265 precedence (last attribute wins; a valid integer `Max-Age` overrides `Expires`; an empty `Max-Age=` is ignored), and emit the shared-name copy as `name=; …; Max-Age=0` with `Expires`/`Max-Age` stripped so a misjudged expiry can never store a live session under the shared name. Parse `Expires` with the RFC 6265 §5.1.1 cookie-date algorithm, not `Date.parse`: browsers accept dates like `Wed@09@Jun@2021@10:18:14@GMT` that `Date.parse` rejects, and `Date.parse` rolls `31 Feb` over instead of ignoring it. Match attributes by name (`HttpOnly=false` is still HttpOnly). A live script-readable cookie must also emit a deletion of its namespaced name, or a copy left from when it was HttpOnly keeps winning upstream. Every app's namespaced cookies reach every localhost port, so the proxy server raises `maxHeaderSize` above Node's 16 KiB default to avoid 431s before `rewriteRequestCookies()` can trim them.

| Resource              | Protects                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app-path`            | The app row's path and directory identity. Path consumers take read access; rename, relocation, template path swaps, and deletion take write access.          |
| `chat-content`        | Destructive chat/message mutations.                                                                                                                           |
| `chat-membership`     | Chat creation and app-deletion child snapshots.                                                                                                               |
| `media`               | Files in the app media collection.                                                                                                                            |
| `metadata`            | Read-modify-write app metadata fields.                                                                                                                        |
| `provider`            | Neon/Supabase associations and provider lifecycle state.                                                                                                      |
| `supabase-functions`  | Captured Supabase function deployments, project reassociation, and recording exclusion. Tests use `provider` independently after snapshot capture.            |
| `repository`          | Umbrella claim for both repository subresources below. Existing general repository operations should keep using it.                                           |
| `repository-ref`      | Git HEAD and refs. A read captures a stable commit without excluding a working-tree-only session such as E2E execution or recording.                          |
| `repository-worktree` | Git index and working-tree files. Test and recording sessions write this while reading `repository-ref`, keeping code stable without blocking HEAD snapshots. |
| `runtime`             | Process, proxy, port, and sandbox lifecycle.                                                                                                                  |
| `runtime-config`      | Environment/configuration consumed when starting the runtime. Runtime lifecycle reads it; test/provider environment swaps write it.                           |
| `test-files`          | Test execution inputs and test artifact mutations.                                                                                                            |

For one app, operations acquire all resources atomically, so callers must
declare the full set up front rather than nesting another operation for that
app. Snapshot workflows may use the callback's `releaseResources` to drop
preparation claims after capturing every input; keep the remaining claims and
deletion admission until all network work settles. Released claims cannot be
reacquired through that context. Cross-app operations may compose per-app acquisitions only in ascending
numeric app-ID order, after deduplicating the IDs, so every caller uses the
same global order. Use direct unlocked service primitives only when the outer
operation already owns the required resources, and document that ownership at
the call site.

When a coordinated callback starts parallel subprocesses, wait for every
subprocess to settle before returning or throwing. `Promise.all` rejects early
and can release the claim while sibling processes are still mutating or reading
the protected resource; use an all-settled barrier and rethrow afterward.

Honor boolean process-settlement verdicts: `false` means cleanup must be deferred.
Before returning or throwing, call `blockConflictingOperations` under the existing claim to reject queued/new conflicts and deletion until recovery.
Deleting a Supabase user does not revoke issued JWTs; keep provider cleanup markers until test processes are confirmed stopped.

Sanitize copied dotenv files throughout a disposable test workspace's lifetime.
Preserve only provider-rewritten keys, never whole files, plus public Supabase
URL/anon/publishable settings for RLS-scoped tests; strip privileged database credentials.

Start a provider request's timeout after acquiring its shared project lock, so
other apps' queued updates do not consume its API budget. Keep caller cancellation
active during both admission and retry backoff, and cancel backoff timers on abort.

App deletion closes coordinator admission before draining admitted work. Every
new app-scoped main-process mutation must therefore use the coordinator unless
it is already owned and drained by a domain-specific actor fence. Deletion-only
work uses the opaque deletion handle after `drain()`; ordinary handlers must
never bypass admission. Work coordinated under another key (a worktree's
`workspaceRuntimeId`) is invisible to the app's fence unless it is also
admitted on the app id: `run({ appId, operation: "workspace-only", resources: [] }, ...)` conflicts with
nothing but is refused during deletion and drained by `drain()`.

Chat deletion must start `userInputRegistry.settleChat(chatId)` before closing
chat-actor admission. Otherwise an already-due follow-up can observe the fence
and settle as rejected instead of swept. In that same synchronous turn, close
sub-agent admission with `blockSubagentAdmissionsForChat(chatId)` before the
first await, then hold both the sub-agent settlement release and admission
release until the destructive mutation commits or aborts.

Spawning the long-lived install/dev child is not the end of runtime startup.
Retain app-path and runtime-config admission until the preview is ready. Start,
restart, and rebuild intentionally do not claim the repository or provider. Auth
targets are read after publishing the runtime so provider reconciliation can
find it; discard a startup lookup if a newer provider reconciliation changed
the target, including a disconnect. Never nest provider admission inside runtime
admission: a provider writer may also be waiting for runtime-config. Provider-only
work such as Local Agent Supabase function reconciliation remains admitted, and
repository-only writers may interleave throughout install and readiness. This
includes chat checkpoints, commit/discard operations, switch/pull/merge/rebase, and agent or
test file writes. Operations that also write runtime-config remain excluded;
some restore/checkout paths do, while repository-only GitHub branch operations
do not.

Dependency setup may therefore race a chat checkpoint, so preview-generated
tracked changes such as lockfiles or `pnpm-workspace.yaml` may land in the current
checkpoint, a later checkpoint, or remain uncommitted. A same-file writer may
also be overwritten from a stale read during the allow-builds lookup. These
tradeoffs keep chat completion independent from every preview lifecycle command.
Any later background callback that needs deterministic working-tree state must
acquire its own coordinator operation.

Cloud startup registers file synchronization only after its initial full upload.
Because repository writers remain admitted during that upload, queue a non-blocking
full sync immediately after registration to catch changes whose earlier incremental
sync notifications had no registered sandbox.

Runtime logs span process lifecycles for diagnostics. Start, restart, and rebuild
must append typed boundary entries instead of clearing retained logs, and log
filters in both the preview and agent tools must always preserve those boundaries.
Only explicit log clearing and app deletion discard the retained history.

Keep `withLock` for non-app string identities such as canonical file paths and
token refreshes. Its string-only signature intentionally prevents the old
global `withLock(appId, ...)` pattern from returning.

## Sessions that hold claims for a user-controlled duration

A recording session holds `repository-worktree`, `provider`, `supabase-functions`, `runtime`,
`runtime-config` and `test-files` until the user ends it (capped at 30 minutes),
while retaining read access to `repository-ref`. The
coordinator queues conflicting work with **no timeout** — read-vs-write counts
as a conflict. So every handler taking one of those resources becomes an
indefinite spinner with nothing on screen explaining it. Each such path must
either end the session (`endRecordingForApp`, for Stop/Run/Restart/Delete, which
own the app going away) or refuse when the session is the thing the user is
doing. Adding a resource to a long-lived operation means auditing every other
handler that declares it.

Test runs and recordings set `allowCompatibleQueueBypass` because an ordinary
repository writer can queue behind their working-tree claim and would otherwise
become a fairness barrier for later ref-only snapshots such as New Chat. Use
this flag only on a long-lived owner: bypass is allowed only while every direct
blocker of the queued operation opts in and the later operation is compatible
with those blockers. Every conflict being bypassed must also be on a resource
owned by those blockers, so a repository session cannot reorder operations in
an unrelated domain such as chat content. Domains a snapshot owner released
count as owned only when the queued operation also opts in (a later deploy):
ordinary exclusive work such as a revert must not be overtaken for the length
of an upload. Normal writer fairness resumes when the owner releases.

For cross-app operations, apply recording refusal per app according to that
app's claims, not to the whole operation indiscriminately. For example, moving
media claims `media` on both apps but `repository` only on the target (where it
may update `.gitignore`), so a recording target must refuse while a recording
source can still move the media out.

Refuse by passing `refuseWhenRecording: "<action>"` on the coordinator request,
not by calling `assertNoActiveRecording` beforehand. `run()` checks it in the
same synchronous step as the enqueue, so no session can start in between; a
caller-side check leaves exactly that window, and the operation then queues
behind the session the check existed to avoid. Keep a separate preflight only
where one must precede work the admission cannot cover (`copyApp` recovers a
prior test branch first), and pass the flag as well.

When refusing arrives too late to be free — `restoreToMessage` cancels the
user's in-flight generations before it can take the repository claim — take
`blockRecordingStart(appId, reason)` first and release it in the same `finally`
as the other admission blocks. Refusing after a destructive step costs the user
both the generation and the operation.

Reserve the session's app **before the handler's first await** and give the
reservation a main-owned cancellation tombstone, not just a busy flag. Between
the reservation and the published handle there is nothing for a concurrent
teardown to stop, so it reports success while the reserved start goes on to swap
`.env.local` and restart the dev server the caller was stopping. The start has to
re-read the tombstone after every setup await, and release must be
identity-checked so a cancelled attempt cannot retire its successor's
reservation. Same rule as the main-owned tombstone in
[rules/state-machines.md](state-machines.md), applied main-to-main.

## A deliberate stop looks like a crash to the process close listener

`stopAppByInfo` awaits `killProcess` and only deletes the `runningApps` entry
after it resolves, but the child's spawn-time `close` listener runs _first_ and
synchronously reaches `removeAppIfCurrentProcess` with the entry still current.
Anything that listener treats as "the app went away on its own" therefore fires
for intentional restarts too. Isolation setup restarts the very app it is
preparing to record, so an unmarked restart ended the session it was setting up
and deleted the temporary Neon branch ~200ms after creating it. Mark such stops
(`stopAppByInfo(appId, appInfo, { recordingOwnedRestart: true })`) rather than
assuming map-entry ordering distinguishes them.

## Migrating Neon branches with Auth disabled

A 404 from `getNeonAuth` can coexist with populated `neon_auth` tables. Preserve those tables during migration, including `jwks` and `project_config`. Grant `neon_service` database `CREATE` on the replacement branch so Auth can be enabled later. The grant is enough only when the branch has no `neon_auth` schema or role. Otherwise provisioning still fails with 409 or 412 until they are removed, so the migration warns the user instead of claiming Auth can be enabled.

Do not parse row data as JSON in JS when copying between branches. The driver turns `json` values into JS numbers, which rounds `bigint` and `numeric` values, and row-count verification cannot catch it. Cast the aggregate to `text` and pass it straight to `json_populate_recordset`. When paging rows, name the CTE column `ctid` rather than aliasing it: Postgres rejects user columns named after system columns, so any alias such as `"dyad$ctid"` could collide with a user column and `ctid` cannot. The row alias has the same trap: Postgres resolves the bare `r` in `to_json(r)` to a column named `r` before the row, silently copying that column's value as the whole row. Write whole-row references as `r.*`.

State the migration reads from a branch it later restores must survive a failed or crashed attempt. The retry and `repairInterruptedMigration` re-read it after the restore, and the longest crash window (backup and copy) comes before the `*-replaced-<stamp>` rename that repair keys on. It is unverified whether a restore carries the source's Neon Auth state, so the preview is reused as the copy source only when its Auth matches development's. `FakeNeonBranchApi.restoreCopiesNeonAuth` models the pessimistic case. Version previews restore the preview from development with the same call (`restoreBranchForPreview` in `version_handlers.ts`).

A roll-forward repair loses everything the crashed attempt held in memory, including copy warnings and `notCopied`. Rebuild warnings from the branches, since the old development branch keeps the schema it copied. Repair returns no `backupPath`, so its messages must say where the interrupted attempt's backup is rather than "the backup".

## Clearing data on temporary Neon test branches

Batch runs may share the outer provider/runtime claims and temporary branch,
but must retain the per-case lifecycle hooks and single-worker execution.
Database data and auth users remain isolated for every case and retry across files.

Preserve `neon_auth.project_config` and `neon_auth.jwks` when clearing test data;
they configure the auth service, and deleting them causes signup to fail with
`404 Project config not found`. Clear user/session data with one `TRUNCATE ...
RESTRICT` so unexpected foreign keys cannot cascade into that configuration.

Also preserve extension-owned tables (`pg_depend.deptype = 'e'`) and migration
bookkeeping. Verify the connection hostname belongs to the temporary branch
before exposing the cleanup callback.

Use `retryTestDatabaseCleanup` for repeatable test cleanup; rate-limit retries do not cover network failures.
Neon wraps fetch errors in `sourceError`, while native fetch uses `cause`; log the underlying code.

Lifecycle shutdown must drain provider mutations before releasing its claims.
In particular, don't abort a Supabase user-creation response before persisting
the returned ID; cancel retries and surface a slow drain so recovery stays possible.

When shutdown aborts lifecycle hooks, ignore only the specific shutdown abort
reason, not every error raised while closing. Final cleanup can still fail.
Preserve explicit run cancellation and existing infrastructure errors, including
timeouts, in the final result. Log genuine lifecycle failures separately; when
the run was not cancelled, append their user-facing explanation after any
earlier infrastructure error rather than replacing the primary failure.

## Copying and migrating Neon Auth data

- On a new schema-only branch, the app role can administer `neon_auth` without inheriting its schema ownership. Keep the temporary grant and both drops in one transaction in `prepareSchemaOnlyBranchForNeonAuth`. Provisioned branches can lack that grant permission, so copies and test cleanup must use their existing table privileges.
- Keep Neon Auth foreign keys intact even on legacy app-owned tables; use the destination role's `canAlter` capability separately to decide whether enabled user triggers can be disabled.
- SQL backups must inspect trigger permissions and states on the restore target. Leave disabled triggers alone and restore enabled triggers' original modes within the same transaction.
- Reprovisioning Neon Auth drops legacy custom trigger definitions, including disabled ones. Check `findMigrationBlockers` before schema preparation so migrations cannot silently erase them.
- `drop schema neon_auth cascade` also drops foreign keys into it on tables the app role can't alter (Postgres doesn't check ownership of cascaded objects), so the role may be unable to add them back. In `copyBranchData`, skip a captured extra key only when it is Neon Auth's own key (on a `neon_auth` table, which fresh provisioning recreates with its own keys), is still on the target, or its table is gone; throw `UncopyableDataError` for one the role can't re-add. Never filter by `canAlter`, which commits the branch without the key.
- Foreign keys are listed once, on the partitioned parent (`conparentid = 0`), but copies and backups write leaf partitions. Pass the partition tree to `planDataCopy` so kept keys still order (and refuse) the partitions; otherwise a partition is filled by name and can go in before the rows it references. Expand only _kept_ keys onto partitions (a dropped key binds nothing), and order every leaf under a kept key even if the app role owns it. A kept key from a table _outside_ the copy into one it clears would block or cascade from the delete; refuse only when that table has rows (fresh Neon Auth tables are empty), checking the restore target inside backups. Lock every cleared table it refers to `in exclusive mode` before that check, or a row committed in between (READ COMMITTED) is cascaded away: an insert's foreign-key check takes `FOR KEY SHARE` on the referenced table, which that mode blocks, and the copy's `DELETE` privilege there permits it. Locking the outside table itself needs write privileges the role may lack.
- Run copies, backups, and restore scripts with `set local row_security = off` on every connection. Copying tables the role doesn't own means a role without `BYPASSRLS` sees only the rows its policies allow, and the verifying `count(*)` is filtered the same way, so a partial (or empty) copy verifies and the old branch is deleted. With it off, Postgres fails the query instead.
- Key tables by quoted SQL name (`qualifiedName`), never `${schema}.${name}`: `"public"."x.y"` and `"public.x"."y"` collide, and a Map keyed that way copies one table twice and skips the other.
