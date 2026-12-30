# Worktree isolation (isolated chat workspaces)

Opt-in (`enableWorktreeIsolation`). While it is on, an ordinary chat's first
writable turn gives it its own linked Git worktree on `dyad/chat-<id>` (an
app's first chat included), whether or not another chat is writing; Dyad
later merges its finished work back. Claude Code chats require CLI 2.1.19 or
later to create a worktree. While isolation is off, chats without an existing
worktree use the app's original folder.

## Where a turn runs

- GitHub's Resolve with AI turn uses the app checkout while the GitHub operations
  actor assigns that chat to the repair. A fresh worktree at the same commit
  would have its own index and miss the pending merge. The repair reserves the
  app checkout exclusively (`exclusiveOriginal`), so it and other turns there
  wait for each other: an ordinary turn's checkpoint would commit the
  half-repaired merge.
- `chat_stream_handlers.ts` calls `chatWorkspaceService.prepareTurnWorkspace`
  after the placeholder message is inserted and settles it in `finally`. The
  decision is one synchronous `chatWorkspaceRegistry.reserveWritableTurn` call;
  never add an `await` between "is it free?" and the reservation. A chat's
  `new-workspace` reservation makes its other writers wait even once the new
  row is `active`: the creator binds it only after `createWorkspace` returns,
  and locking it in between would be overwritten by that binding. A
  `new-workspace` reservation never falls back to the original folder: while
  the app is not on a branch, the turn waits and says why. There is no limit
  on workspaces per app.
- During a turn, code lives at `ctx.appPath` / `turnWorkspace.appPath`. Never
  re-resolve `getDyadAppPath(chat.app.path)` for code operations (commits,
  reviews, copies, snapshots): it is the app's original folder, not the
  chat's workspace. Use `chatWorkspaceService.resolveChatAppPath(chatId)` or
  `getActiveWorkspaceForChat` outside a turn.
- `.dyad` state that must outlive a workspace (plans, todos) uses
  `ctx.dyadMetadataPath`. Media/attachments (with the folders zip attachments
  were unpacked into) are mirrored into the worktree at turn start. Generated images are saved to the app immediately. Other new
  media files are mirrored back at settlement. A kept worktree's unpacked
  archive is replaced (staged, then swapped in with
  `replaceWithStagedDirectory`, which retries Windows scan locks) when it
  lacks a file of the app's copy at its size (`holdsExtractedFiles`), as the
  app side does. The chat's plan files are
  mirrored in too (`/implement-plan` edits the working plan with ordinary
  file tools). The working plan is copied back only if the turn changed it
  and the app's copy is unchanged since it was mirrored in (`write_plan`,
  `exit_plan`, and the plan editor write the app's copy directly).
- Mirrored files must never look like work: `excludeDyadMetadata` adds
  `.dyad/` to the repository's `info/exclude` (shared by its worktrees)
  because the branch a workspace starts from may predate the app's
  `.gitignore` entry. Dyad's own walkers that match only `.gitignore` (the
  cloud sandbox upload, the codebase traversal fallback) exclude `.dyad` by
  name, since `info/exclude` may be all that ignores it.
- The placeholder's `sourceCommitHash` is recorded after the workspace is
  prepared, so a pre-turn synchronization merge is part of the baseline.
- `TurnWorkspace.appPath` for the original folder is a snapshot. The app can
  move while a turn waits (Claude Code admission), so re-resolve it from the
  app row after any wait; an isolated workspace's path never moves.
- Build mode writes after streaming: pass `workspaceAppPath` to
  `processFullResponseActions`. Approving a proposal reserves the chat's
  workspace like a turn with `synchronize: false`: the proposal was written
  against the unsynchronized code, and merging the target first would let
  its full-file writes silently revert other chats' merged work.

## Claude Code chats

- The CLI runs in the turn's directory, so a Claude Code chat's folder
  changes when it first gets a worktree (its earlier turns ran in the app's
  folder: before isolation was on, or read-only), and again when its worktree
  is deleted. Dyad attempts to preserve its session with `--resume` across
  these moves. `claudeSessionFingerprint` hashes the app's folder, with the
  worktree path in the system prompt mapped back to it. Never fingerprint
  `ctx.appPath` directly.
- Turns and proposal approval use `canClaudeResumeFromAnotherDirectory` from
  `src/shared/claude_code_cli.ts` to gate new worktrees at CLI 2.1.19. Unknown
  versions cannot create a worktree. The chat shows a dismissible upgrade
  banner for known older versions when isolation is enabled and the chat uses
  Claude Code. Dismissal is per CLI version for the current renderer session.
  This check is separate from the stricter CLI minimum for restricted tool
  execution; do not lower that minimum to match the worktree threshold.
- Undo in a workspace clears the chat's Claude session like Undo in the app's
  folder: the CLI transcript still holds the undone turns.

## Runtime, ports, and logs

- A workspace runtime's lifecycle claims `runtime` on the workspace key and
  its app-wide claims (`app-path`, `runtime-config`) on the app
  (`runRuntimeLifecycle`), so app deletion and configuration swaps fence it.
- Neon restore points are stored on the turn's own commit (pass the turn's
  `appPath` to `storeDbTimestampAtCurrentVersion`); integration copies the
  newest included one onto the squash, then replaces it in the background
  with the database as it is when the squash lands (`commitHash: squash`):
  each stamp is taken as a turn starts, so the carried one predates the
  last turn.

- A workspace previews under `workspaceRuntimeId(workspaceId)`
  (`shared/workspace_runtime_id.ts`, 1e9 + id). The app_run actor, log store,
  `runningApps`, and coordinator are keyed by that number; `findRuntimeApp`
  maps it back to the app row plus the worktree path.
- Agent runtime tools (`read_logs`, lifecycle, `run_build`, `run_shell`) use
  `ctx.runtimeAppId`. The renderer's preview, console, and `useRunApp` default
  follow `usePreviewRuntime()`; app-level features stay keyed by the app.
  Each component calls its own `useRunApp`: PreviewPanel's `loading` comes
  from its hook while PreviewIframe and PreviewWebContentsView restart through
  theirs. Async work before the dispatch (such as `preparePreview`) keeps its
  pending state in the module-level store in `useRunApp.ts`, not hook state.
  The address bar's route suggestions read the previewed worktree's files
  (`useParseRouter(appId, chatId)`, `workspace:list-preview-files`), so they
  match the code the iframe serves.
- Workspace runtimes use their own port bands (30100..32099, below the app
  band) and always `localhost`. Never put a fixed dev-server band in the
  Windows/macOS dynamic range (49152+): preview start force-kills the port's
  holder, Windows `kill-port` also matches outbound sockets the OS gave that
  local port, and Hyper-V/WSL2 reserve blocks there (EACCES on a fixed
  `--port`). E2E shards split the workspace bands instead of narrowing the
  apps' block ranges. Cloud runtime refuses workspace runtimes,
  screenshots are off for them, and E2E `run_tests` snapshots
  the turn's worktree and serves that snapshot on its own port. It requires host runtime with isolated test servers enabled; never
  fall back to the main app's preview for a worktree run. Pass the same
  `sourceWorkspace` through queue admission and execution so branch/revision
  checks and file claims describe the code being tested. The invoking turn
  retains workspace ownership through queue waits and cleanup.
- Cloud sandbox syncs from agent tools use `ctx.runtimeAppId`: a workspace's
  edits (especially deletions) must not reach the app's sandbox before they
  are merged. The integration queue syncs the merged files after the
  fast-forward.
- Supabase is not isolated: edge-function deploys and `execute_sql` from an
  isolated turn reach the app's one shared Supabase project immediately, as
  in the app's folder, so the chat's own preview can call them. The agent
  prompt (`SUPABASE_SHARED_EDGE_FUNCTIONS_RULE`,
  `SHARED_DATABASE_MIGRATION_GUIDANCE`) and the worktree tooltip say so.
- Deploy helpers take `appId` for project ownership, which resolves the
  app's own folder: an isolated turn (agent tools, `copy_file`, Build mode,
  turn finalization) also passes `workspaceKey` / `sourceWorkspace` so the
  capture reads the worktree (read-claimed on its key) and never prunes
  functions the worktree lacks. Such a deploy, and a function deletion
  passed the same `workspaceKey`, is refused during a recording instead of
  deferred, since the deferred sync reconciles from the app's folder.
- To bring the deployed functions back in line with the app's folder,
  `resyncSupabaseFunctionsFromApp` redeploys from the main folder after a
  merge lands (what the squash changed plus every file the chat's own
  commits touched since the last integration, so a function an Undo
  reverted counts; also when the tree already matches the target and the
  attempt ends as `NOTHING_TO_INTEGRATE`) and after Delete worktree or chat
  deletion removes unmerged work (own commits, the diff since the last
  integration, and
  uncommitted files, read before the files go). It runs in the background
  after the step's claims are released and never prunes: another chat's
  worktree may have deployed a function the main folder lacks yet. A named
  function the folder lacks is deleted unless the user keeps extra
  functions. Two chats editing one function still overwrite each other's
  deployment until one merges. SQL is never undone. A self-hosted instance
  added without SSH access gets no functions: `appUsesSupabase` and the
  resync check `supportsSupabaseFunctionDeploys`, and the resync treats
  `isSupabaseFunctionSyncSkipped` (recording deferral or unsupported
  project) as quiet, never as a failure toast. The shared-functions prompt
  rule is likewise only in prompts whose functions deploy.
- Every other deploy from the app's folder that prunes dangling functions
  (Redeploy, version restore, a main-folder chat's deploy) keeps any
  function a chat worktree's folder has (`listChatWorktreeFunctionNames`,
  read from Git's worktree list on `dyad/chat-*` branches, after listing the
  deployed functions). An unmerged or merge-blocked chat's function is
  "dangling" to the app's folder but still deployed for its preview.

## Coordination

- Use `runWorkspaceScopedOperation`: file/index/runtime claims go on the
  workspace key, app-wide claims (providers, media, runtime-config, app-path)
  stay on the app id. Workspace keys are larger than app ids, so app-then-
  workspace acquisition follows the ascending-id rule. Workspace-only work
  is still admitted on the app id (with no claims), so app deletion refuses
  and drains it like any other app operation.
- `repository-ref` goes in `appResources`: refs and worktree registrations
  are shared by every worktree of the repository. Isolated `run_shell` and
  `run_pre_commit` read-claim it on the app too (a command or hook can run
  `git stash`, `git tag`, or `git update-ref`), so they never overlap the
  integration fast-forward. A read claim lets chats' shells run side by side;
  Git's own ref locks order their ref writes. The callback's
  `releaseResources` drops the named claims on both keys, so app-keyed code
  that releases preparation claims step by step (e.g. upstream `run_build`)
  ports by splitting its resource list, not by restructuring the releases.
- `chatWorkspaceRegistry` locks a workspace for a turn, integration, or
  removal. Removal must claim first (`tryClaimWorkspaceForRemoval`); a "not
  busy" check alone races new turns.
- With isolation off, chats without a worktree share the app's folder and
  may write concurrently (the pre-isolation behavior), except during a
  Resolve with AI repair. The concurrent-chat
  banner counts only those writers: a chat that kept its worktree still
  writes there.

## Keeping and deleting workspaces

- After recovery and every minute, `workspace_cleanup_service` checks
  `lastActiveAt`. All settled turns (including Ask, Plan and proposal
  approval), Undo, reviews and manual preview starts/restarts update it.
  Integration, chat selection, preview auto-starts and status polling do not.
  A visible preview in any window, a turn or pending integration defers
  cleanup. `selectAppForPreview` carries `visible`: a selected runtime is
  protected from the ten-minute preview GC on every tab, but only a visible
  one (Preview tab, open panel, shown window) defers the idle-hour sweep.
- After one idle hour, stop the workspace preview even if normal preview GC
  is disabled or local edits require keeping the checkout. The process
  manager owns shutdown and deregistration. Under the runtime claim, call
  `stopPreviewForReclamation` before inspecting the checkout. Only a
  `confirmed-stopped` result can permit removal. Recheck `stillStopped()`
  immediately before persisting `dormant`, since an old producer can
  announce another port while Git is running.
- Probe the deterministic port and the loopback ports announced on stdout
  and stderr, including during shutdown. The workspace's `previewHistory`
  persists until reclamation or row deletion. More than 16 distinct ports
  or a legacy checkout with custom commands marks the history incomplete.
  Incomplete history, a pending custom launch, an unanswered strict probe
  or an unconfirmed background stop blocks automatic reclamation. Never
  signal an exited wrapper because its PID may be reused. Manual Stop or
  Restart can release an exited wrapper if none of its ports answers.
  Open pipes still block automatic reclamation. Cancel and drain any pnpm
  install retry so it cannot launch a replacement preview during shutdown.
- A printed URL can be a help link. For custom host previews, require a
  listener before stopping the live process tree and a free port afterwards.
  An exited wrapper cannot establish that a detached server stopped.
  The shell prints a private marker between install and start. A shell
  that closes before that marker never ran the start command, so it
  releases its pending launch whatever made the install fail (pnpm's
  automatic retry adds its own).
- Only an owned, clean, integrated checkout in idle or merged phase can
  become `dormant`. Keep its row, marker and branch. Allow dependencies,
  framework output such as `.next/` and TypeScript build metadata. Check
  that files in `.dyad/` and ignored `.env*` files have identical copies
  in the app's folder. Generic ignored directories such as
  `.cache/`, `build/`, `dist/` and `out/` may contain local data. An
  initialized submodule and index entries marked assume-unchanged or
  skip-worktree also keep the checkout because Git can hide their edits.
  Recheck mirror metadata and Git state after comparing large files,
  since external editors can write during the scan.
  Never resume interrupted idle cleanup as manual deletion.
- Use `acquireWorkspace` for Undo, reviews and manual preview preparation.
  It restores the expected checkout, verifies its identity, records activity
  and reserves it. Release the reservation when done. Recheck `current()`
  under a queued repository claim. A workspace that disappeared during
  restoration must never redirect a review to the app folder. Polling Undo
  eligibility uses the shared commit graph without acquiring a checkout.
- A dormant chat's status is still `kind: "isolated"` (with `dormant: true`),
  so the renderer routes Undo and Retry to the isolated path, which restores
  it. App-branch guards such as the one in `version_handlers.ts` must keep
  refusing for every workspace row, dormant included.
  Git loses its checkout guard during dormancy. Block app branch switches,
  renames (from or to a chat's branch) and branch deletion by workspace
  ownership even when no folder exists.
- The sweep skips a stopped checkout it already kept (`keptCheckouts`) until
  its `lastActiveAt`, integration status or integrated commit changes. An
  integration test that edits a kept checkout must call `ageWorkspace` again
  before the next `cleanIdleWorkspaces()`; otherwise the sweep never rescans
  it and the assertion passes for the wrong reason.
- To test a new keep reason, make it the only thing keeping the checkout.
  A commit made in the worktree is otherwise kept as unmerged, so set the
  row's `lastIntegratedCommit` to the new HEAD (see the submodule scenario).
  Then disable the check once and watch the test fail. Worktrees in that
  suite inherit `.dyad/` and an exact `.env.local` copy from earlier
  scenarios. `git status --ignored` there is empty under `-t` but not in a
  full-file run, so assert on your own paths and run the whole file.
  To reach only the post-scan mirror recheck, rewrite the copy from the
  spied `createReadStream`'s `end` listener: a write while it is read
  changes the hash, so the checkout is kept as `ignored local data`
  instead, and a tracked edit is caught by the Git recheck.
- A registered workspace is forgotten through `deleteChatWorkspace` (the
  chat's Delete worktree button), chat deletion or app deletion. Startup
  recovery also deletes interrupted `creating` rows.
- Deleting stops the workspace runtime, removes the worktree (uncommitted
  changes go with it), and deletes the branch only when the workspace is
  integrated (`isWorkspaceIntegrated`), so unmerged commits stay reachable.
  Use `deleteIntegratedBranch` with the verified commit. This checks for
  other checkouts and deletes the ref only if it still has that tip.
  That check, and the Supabase functions to resync, are read from the
  folder whenever it still links back to the repository on its branch,
  whatever the row's status: a removal resumed at startup (`removing`) or
  retried after a partial one (`unavailable`) must not keep a merged
  branch or skip the resync. The chat's next writable turn creates a new
  workspace.
- `removeLinkedWorktree` never lets Git delete the folder: a worktree's
  install has junctions Git for Windows deletes through
  (`rules/windows-spawn.md`). It first decides from the folder, not from
  Git's (localized) stderr, whether the folder is ours: an unlocked worktree
  of this repository, or one Git no longer has registered (it was
  unregistered, or Git dropped the registration after deleting part of it).
  A folder whose `.git` is a directory, a locked worktree, one failing Git's
  validation, or one whose `.git` cannot be inspected (only `ENOENT` /
  `ENOTDIR` mean "gone") is left in place and the removal throws. Otherwise
  it deletes with `removeWorkspaceDirectory` (`fs.rm`), then withdraws only
  this worktree's registration (`withdrawWorktreeRegistration`), never
  `git worktree prune`.
- Cleanup that cannot remove a worktree folder (failed creation, an
  interrupted "creating" row, app deletion, the orphan sweep) keeps its ownership marker
  while the folder survives, so the next startup's orphan sweep retries
  through the marker's `sourceRepoPath`. Only `ENOENT`/`ENOTDIR` counts as
  gone (`removeMarkerIfFolderGone`); never `existsSync`, which also returns
  false when the folder cannot be inspected.
- Every deletion of a chat that may have run a turn calls
  `prepareChatDeletion` before deleting the row, after the chat's turns are
  cancelled and drained (`afterDrain`), or the runtime, worktree, and queue
  state leak. It captures the workspace (its row cascades with the chat's)
  and returns the removal, which runs only once the delete has committed and
  outside any app claim (removal takes its own): a delete that fails keeps
  the worktree, uncommitted edits included. The `delete-chat` IPC handler
  starts the removal without awaiting it (it can wait up to
  `FORCED_REMOVAL_WAIT_MS` and then deletes the worktree's install); the
  removal logs its own failures and publishes the workspace change. Only rollbacks of a chat created
  moments earlier that never ran a turn (an abandoned first prompt, a
  security-fix chat whose setup failed) delete the row directly: a
  workspace is created by a turn, so they cannot have one. Forced removal never deletes without the removal claim: if
  something still holds the workspace, the folder is left for the startup
  orphan sweep.
- A test of that background removal must poll every effect in one
  `vi.waitFor`: the row vanishes with the chat's, and the folder goes before
  the merged branch, so asserting the branch after "row and folder gone"
  fails on Windows with `expected 'dyad/chat-N' to be ''`. Reproduce such an
  ordering race on macOS by temporarily sleeping between the two steps.
- Startup does not wait for recovery (it runs Git in every worktree);
  instead every operation that changes a workspace (`prepareTurnWorkspace`,
  undo, delete, retry, idle synchronization) awaits `waitForRecovery()`.
  Recovery deletes interrupted "creating" rows and sweeps orphan folders, and
  starts the integration queue even when it fails. Quitting calls
  `workspaceIntegrationQueue.shutdown()`, not `stop()`: recovery is not
  awaited, and its `start()` must not restart integration after quit began.
- `ensureDyadGitignored` does nothing inside a chat worktree
  (`isInsideChatWorkspace`) or where the repository's `info/exclude` already
  lists `.dyad/` (`isDyadMetadataExcludedSync`, which isolation guarantees;
  looked up from the checkout root, since an app in a subfolder of its
  repository has no `.git` of its own):
  a tracked `.gitignore` edit in the app's folder is never committed while
  chats work in worktrees and blocks merges that touch it. With isolation on
  it adds `.dyad/` to `info/exclude` itself, since an attachment on a
  chat's first message is stored before its worktree exists; it falls back
  to `.gitignore` when the repository's Git directory is missing.
- Image generation saves atomically to the app's media library before exposing
  the workspace copy. Settlement skips both previously mirrored media and
  images already saved to the app, so deleting either from the library sticks.
  Other files created in the worktree's media folder are copied at settlement.
  `copy_file` / `<dyad-copy>` look in both folders during the turn. Undo
  that fails after committing interrupted edits resets them to uncommitted
  (checking the reset's exit code); `revertCommitsAsOne` aborts its revert
  when the commit fails, so the reset never keeps the reverted files.
- New workspace ids skip any port slot (`id % workspacePortSlotCount()`) a
  kept workspace holds (`pickWorkspaceId`), so previews share ports only
  once every slot (1,000; 50 per E2E shard) is held by a kept workspace; then the
  next id is used anyway. After a partial removal, return to `active` only
  when the checkout belongs to the expected repository and branch and its
  missing tracked files were restored. Otherwise keep it `unavailable` so
  the user can inspect the remaining files and retry deletion. Forced
  removal that gives up still disposes the workspace's preview.
- `hasUnmergedWork` in the chat's workspace status (unintegrated HEAD or
  uncommitted changes other than install-written files) picks the copy of
  both the Delete worktree dialog and the sidebar's Delete Chat dialog
  (deleting a chat removes its worktree, stopping a pending merge). Never infer it from
  the phase: "merged" stays after a stopped turn leaves edits. It is
  conservatively `true` while a writable turn runs (the status skips Git in
  the folder the turn writes to) and when Git cannot tell.
- `deleteMergedBranch` (orphan sweep, failed creation) also deletes a
  branch whose tree equals its merge-base with `HEAD` (once
  `recordIntegratedSquash` has merged the squash into the worktree, that
  merge-base is the squash): squashed work is never "merged" to
  `git branch -d`.
- For a message whose changes were made in the app's folder (see "Restore
  code & fork chat" below for worktree turns), restore-to-message decides by
  the branch being restored: a target commit
  that branch contains restores as usual. Otherwise it refuses one that only
  worktree branches contain, one written in a worktree (a `Dyad-Chat`
  trailer) that another ordinary branch also reaches, or one no branch
  contains when the chat has a squash (`Dyad-Chat` trailer) on the app's
  branch: after a merged worktree is deleted its checkpoints are on no
  branch. A commit on no branch for a chat that never integrated (history
  rewritten by a rebase) restores as before.
- `parseDyadCommitTrailers` reads trailers only from a message's last
  paragraph, never its subject (the chat summary), and only when every line
  of that paragraph is a `Key: value` trailer, like Git. Never classify a
  commit with `git log --grep` alone: it matches any line, the subject
  included, so confirm matches with the parser. To tell whether a turn's
  commit was written in a worktree, check `chatId`, not `workspaceBranch`:
  Build-mode worktree turn commits carry only `Dyad-Chat`/`Dyad-Turn`, and
  ordinary main-folder turn commits carry no trailers. Integration squashes
  on the app's branch carry `Dyad-Chat` too, so `chatId` alone does not say
  a commit was written in a worktree; the branches that contain it do.
- `syncEnvironmentFiles` copies the app's untracked `.env*` files into a
  worktree (missing or older than the app's copy) at creation, every writable
  turn, and every worktree preview start. Only files the worktree's Git
  ignores (`git check-ignore`) are copied: the scaffold `.gitignore` covers
  only `*.local`, so a plain `.env` would be committed by the chat. Files
  either checkout tracks or has staged (a staged deletion included) are
  skipped (an uncommitted edit in the app's folder would be committed by the
  chat), nothing is copied when Git cannot tell, and a worktree entry that is
  not a plain file is never written. Never open the destination to write it:
  an entry swapped in after an `lstat` is written through, `lstat().isFile()`
  is true for a hard link to a file outside the worktree, and Windows has no
  `O_NOFOLLOW`. `replaceWithCopy` writes a new file in the worktree's
  `.dyad/` (exclusive create; Git ignores it there, so a crash leftover is
  never committed, and the next sync deletes it) and renames it over the
  destination, with the narrower of the two copies' modes, which replaces the
  entry itself and keeps the old file whole if the write fails. Compaction keeps its transcript
  backup in the app's folder too (`durableAppPath`), and turns mirror the
  chat's `.dyad/chats/<id>/` backups in.
- Use `waitForChange(signal, { timeoutMs })` to poll; racing it against a
  timer leaves a waiter and an abort listener behind each round.
- Each worktree installs its own `node_modules`. Workspace status resolves
  the current package manager using the same resolver as installs, so the
  chat can warn npm users, whose worktrees each get a full copy. This is
  derived from the workspace and available tooling, not stored in the DB.

## Integration

- Lifecycle is the pure machine in `src/workspace_integration/`; execution is
  `workspace_integration_queue.ts`, one active attempt per app. Persist each
  transition before running its commands.
- Merge the target into the worktree, validate its committed HEAD (in a
  disposable snapshot of that commit, never the working tree: uncommitted
  edits from a preview install or an editor are not in the squash), then
  land the result as one squash: `createSquashCommit` (`git commit-tree`, so no checkout
  moves) puts the worktree's exact tree on top of the target, and the target
  fast-forwards to it after rechecking branch, HEAD, and cleanliness under the
  app's `repository` claim. The squash carries `Dyad-Chat`, `Dyad-Workspace`,
  and one `Dyad-Turn` per included turn. Never rebase the worktree: message
  `commitHash`/`sourceCommitHash` stay on its branch for Undo.
- A successful fast-forward is integration success. Never decide "is this
  integrated?" by looking for the worktree's commits in the target (they are
  never there): use `isWorkspaceIntegrated`, which compares HEAD with
  `lastIntegratedCommit` (initialized to the creation commit). Anything that
  moves HEAD without adding chat work (pre-turn synchronization, recording a
  squash) must update `lastIntegratedCommit`; a
  spurious "unintegrated" self-heals because identical trees integrate as
  `NOTHING_TO_INTEGRATE`.
- After integration, publish the app's `test-specs` query invalidation along
  with its app/version updates. Chat completion can refresh the Tests panel
  before the background merge lands, leaving its cached spec list stale.
- After the fast-forward, `recordIntegratedSquash` merges the squash into the
  worktree with `-s ours` (no file changes). Without it the next merge with
  the target would start from the old merge-base and conflict with the chat's
  own earlier changes to the same lines.
- Branches are never "merged" in Git's sense, so removal deletes a branch
  (`forceDeleteBranch`) only when the workspace is integrated; otherwise it
  keeps it so unmerged commits stay reachable.
- Conflict repair resumes the originating chat (`workspace-integration` turn
  owner) without holding any claim. While MERGE_HEAD exists, neither the
  Local Agent turn nor a Build-mode response commits (the resolution stays
  staged); `settleMergeTurn` checks markers and unmerged entries before
  completing the merge. A conflict Git cannot mark up (modify/delete, binary,
  a link) still exactly as Git left it is unresolved
  (`listUntouchedConflictsWithoutMarkers`): staging it would silently keep
  one side. The agent changes or deletes it, or stages it to keep it. A
  submodule (gitlink) conflict has nothing to hash or diff (its commits are
  not in the repository), so it stays unresolved until staged or deleted.
  Approving a proposal is refused until then, so a Build-mode repair turn
  applies its response even with auto-approve off (an unapprovable proposal
  would leave the merge paused); integration still validates it.
  While the integration queue waits for the repair turn, it cannot be
  removed from the chat's queue (`awaitWorkspaceRepairIntent`); once the
  repair is released, a leftover entry is removable like any other.
- Use `isMergeInProgress` (looks up the checkout from an app subfolder) or
  `inspectRepositoryHealth` for workspace paths: an app can live in a
  subfolder of its repository, so `<appPath>/.git` may not exist.
- `inspectRepositoryHealth` reads status and conflicts concurrently, so both
  must leave the index alone: status with `--no-optional-locks`, conflicts
  with plumbing `diff-files`. Bundled Git 2.47's porcelain `git diff`
  rewrites the index even with that flag, and on Windows the other reader
  then fails with "Permission denied".
- `git status --porcelain` and `git diff --name-only` report paths relative to
  the repository root even when run from the app's subfolder, but
  `git ls-files` prints them relative to the current directory: strip
  `git rev-parse --show-prefix` before comparing (`listChangedPaths`).
- Git reports paths relative to the repository root (`workspace.path`), not
  the app's folder. Resolve them against `workspace.path` for file checks and
  show the agent `toAppRelativePath(workspace, file)`; run per-file Git
  commands from `workspace.path`.
- Worktree merges skip the app's `test` script in every validation mode.
  Rebuilt Restore commits still run eligible test scripts via `validateCommit`.
  `selectWorkspaceValidationPlan` permits skipping the build script
  only for linear TypeScript source edits under the app's `src/` on an
  unchanged target, after install and type-check both pass and
  `findFilesOutsideTypeScriptProgram` shows the check's program contains
  every edited file: a solution-style `tsconfig.json` (`files: []` plus
  `references`) passes `tsc --project` without checking anything. Non-source
  changes, deletions, merges, repairs, uncertain history and rebuilt Restore
  commits get full checks. Compare the target to `lastIntegratedCommit`,
  which can be a merge recording the same tree after a squash. Classify with
  `diffPathsByStatus`, which passes `--ignore-submodules=none` so the repo's
  `diff.ignoreSubmodules` or `.gitmodules` `ignore` cannot hide a submodule
  update.
- An attempt that restarts after `WAITING` re-merges, but `validate` skips a
  tree that already passed (`passedTrees`), so blocked integration never
  repeats installs and builds. A tree that failed the type-check or build
  (`failedTrees`; never install failures, which are often transient,
  nor `transientFailure` results: a timeout or a check that could not run)
  fails again without rerunning until Retry calls `forgetValidation`.
  Entering `queued` clears `validationJson`, so either cached verdict writes
  its remembered checks back.
  A missing TypeScript package or tsconfig after a successful snapshot
  install makes the type-check `missing` (non-blocking), not transient: it
  would still be missing on a retry.
- When the combined workspace reports TypeScript errors, validation installs
  and checks the captured target commit in a second disposable checkout.
  Before installing dependencies in either snapshot, `syncEnvironmentFiles`
  copies the source workspace's ignored environment files into the snapshot's
  app folder. Both snapshots take their source code from their respective
  commits. Cached verdicts apply to the same combined tree and target commit.
  A lightweight pass also requires the original workspace HEAD and checkpoint
  with no pending repair, at both lookup and fast-forward. The
  copied environment files are not part of that key, so a changed `.env*`
  file needs Retry (`forgetValidation`) to re-run checks.
- For a slow “Checking combined changes”, look for `workspace_validation` in
  `main.log`. Each attempt logs its slowest phase, including resource waits,
  baseline work and cleanup. Keep paths, script output and check summaries out of timing logs.
- The squash is named after the newest own commit that is not the
  install-files commit (`INSTALL_COMMIT_SUBJECT`).
- Uncommitted changes in the app's folder do not block the fast-forward:
  nothing commits there while chats work in worktrees, and Dyad's own writes
  (a `.gitignore` entry, a lockfile) would otherwise stall every merge. Git
  refuses only when the update would overwrite them, which becomes a
  `WAITING` asking the user to commit or discard those files. Install-written
  files in the way (the main preview rewrote a lockfile) are restored to
  `HEAD` first (`setAsideInstallFilesInTheWay`), so only the user's own
  edits ever block. Not when the `package.json` beside them is edited too:
  that is the user's own dependency change, so it waits for them. Dyad
  cannot tell an install's rewrite from a hand edit that left
  `package.json` alone (`npm update`, a hand-written `pnpm-workspace.yaml`),
  so a file whose content differs from what the merge brings is moved into
  a `git stash` entry naming the chat before it is reset, never discarded.
  A file that already has the merge's content, with nothing else staged, is
  reset with nothing to keep (`resetFileLosesNothing`: the reset restores
  the index too, so a different staged version is stashed instead). Compare
  index entries by mode and blob, and treat an unmerged path as staged even
  when HEAD lacks it (no stage 0 and no HEAD entry are both "missing").
  A stash is reported to the user: `INTEGRATED` carries it as the merged
  phase's `detail`, which shows a merged status row (normally hidden), or
  it is appended to the `WAITING` reason when the fast-forward still fails.
- A turn that hit its step limit still committed, so it requests integration
  like a finished one; only cancelled or failed turns wait for the next turn.
  A turn that completes a merge left by an attempt that already failed also
  re-requests, since no repair step is waiting for it.
- The fast-forward lands only a tree that passed validation
  (`passedTrees`): a turn can commit while an attempt is between steps or
  across a restart, and then the attempt goes back to merging and
  validating. Retries reuse the attempt's squash commit while the target and
  tree are unchanged.
- Queue timers drop their wait before kicking: timers can fire a moment
  early, and a wait still "in the future" would be skipped with no retry.
  Registry waits also get a fallback timer: the wait is recorded after the
  worker releases its claims, so a change landing in between is not seen.
- `prepareAttempt` commits install-written dependency files (lockfiles,
  `pnpm-workspace.yaml`) when they are a worktree's only uncommitted changes:
  its own preview and installs rewrite them with no turn left to commit. Not
  gated on `isClean`, which ignores `pnpm-workspace.yaml`. An
  interrupted merge's attempt targets `MERGE_HEAD`, not the moved target.
- Conflict resolution stages from the worktree root, since a conflict can be
  outside the app's subfolder. Only the integration queue's repair turn can
  use app-relative file paths above that subfolder, within its linked worktree
  (`TurnWorkspace.repairRepositoryPath`, resolved by `resolveRepairScopedPath`
  for Local Agent tools and Build-mode `processFullResponseActions` alike).
  A repair turn's Build-mode edits are canonicalized wherever they land, in
  the app's folder too (a root-level app's folder is the worktree root): no
  link out of the worktree or into `.git`. Above the app folder, deletes and
  renames take files only: a directory there may contain the app.
  `processFullResponseActions` resolves every delete, rename, write, and
  search-replace target before applying any, so a refused path applies
  nothing from the response.
  Keep project-specific tool side effects scoped to the app. Repair prompts
  are for conflicts only (stored validation results belong to an earlier
  attempt), and other chats' intents come only from this app's chats.
- A worktree is never deleted while `resolving-conflicts` (a repair turn is
  queued for it). An app deletion that does not go through resumes the
  integration it stopped, for that app only (`resumeIntegrationForApp`):
  another app's deletion may be holding its own stopped.
- An automatic `REQUESTED` from `resolving-conflicts` keeps `repairAttempts`
  (only a user-initiated request resets it), so the repair limit holds.
- A resolved repair with no `targetCommit` (a pause recovered after a
  restart) goes back to `queued`: `VALIDATION_PASSED` needs the target, so
  validating without one would never publish.
- Undo's interrupted-edits checkpoint stages from the worktree root, like
  conflict resolution.
- App deletion calls `stopIntegrationForApp` before `drain()`. After removing
  each folder it withdraws only that worktree's registration
  (`withdrawWorktreeRegistration`); a folder it cannot remove keeps its
  marker. Never `git worktree prune` (here, or when a turn recreates a
  checkout deleted by hand): it is repository-wide, and drops the user's own
  worktrees that are briefly unreachable.
- Proposal approval waits for the workspace silently in the renderer, so a
  timed-out wait reports the last `onWaiting` reason, and the wait only the
  user can end (`WAITING_FOR_BRANCH_MESSAGE`) fails at once.
- Proposal approval passes `refuseWhileMerging`: the merge check must happen
  under the reservation, because a merge can start (and conflict) while the
  approval waits. Never release such a reservation through `settle()`, which
  would report an interrupted conflict repair. A failed approval sets
  `outcome.leaveIntegrationOnFailure`: it is not an interrupted turn, so its
  settlement leaves the merge state as it was instead of pausing it.
- Startup and writable turn preparation check idle/merged workspaces for clean
  commits ahead of the integration checkpoint and request normal validation.
  Uncommitted install-written files alone (a preview install rewrote the
  lockfile) do not pause them (`hasOnlyInstallWrittenChanges`); the next
  attempt's `commitInstallChanges` commits them.
  Interrupted work and intentionally deferred Undo commits stay paused.
  Repair dispatch observes the specific chat intent until it settles, including
  cancellation before workspace acquisition.
- Restart recovery inspects Git before trusting the stored phase. For
  "integrating", the fast-forward landed when the target moved off
  `integrationTargetCommit` and has exactly the worktree's tree; recovery then
  records the squash and marks the work merged.
- The conflict-repair prompt finds other chats' requests from target commits
  by `messages.commitHash` (main-folder chats) or the squash's `Dyad-Turn`
  trailers (worktrees).

## History operations

- Automatic conflict repairs have no independent checkpoint. Disable Undo,
  code Restore, and the chat Retry action (which starts with Undo) for the
  repair turn. Forking its conversation and retrying integration are separate
  operations. Identify repairs from the user message's turn intent ID; forks
  omit delivery IDs, so use Dyad's generated repair prompt there.
  In `MessagesList` the footer's `showFallbackButtons` is no longer
  `!showModifiedFilesCard`, since #5045 hides both while the chat belongs to
  another app. Hiding the card for a repair turn must also add `isRepairTurn`
  to `showFallbackButtons`. Otherwise the turn loses its disabled Undo/Retry
  buttons.
- Undo/Retry for an isolated chat call `workspace:undo-turns`, which reverts
  only the chat's own first-parent non-merge commits. An unmerged turn is
  eligible. For a merged turn, its squash (identified by its `Dyad-Turn`
  trailer) must still be the tip of the workspace's target branch. The footer
  and the Undo/Retry handler both check this, including after a workspace sync.
  A fork's copied responses are matched by their checkpoint's
  `Dyad-Chat`/`Dyad-Turn` (the source chat's turn), as Restore does, never by
  the fork's own message ids. So after an Undo lands, the response before
  it is blocked (the Undo's squash is now the tip); the reason says so when
  the tip names this chat and points to Restore. The renderer reloads the
  chat's messages after an isolated Undo: they live in an atom that only
  loads when the chat opens.
  An unavailable worktree blocks both, with its recovery reason
  (`getUnavailableWorkspaceUndoReason`), in the footer as in the handler.
  A version restore that names a chat message (`currentChatMessageId`) of a
  chat with a worktree refuses: the renderer may not know the chat's
  workspace yet.
- Retry passes `requestIntegration: false`: its replacement turn integrates
  the revert with its own work, so the target never briefly loses the change.
- Undo keeps uncommitted edits only when they are an interrupted
  (cancelled or errored) turn's leftovers, like Undo in the app's folder;
  install-written files alone are committed as install output first, and any
  other uncommitted edit refuses the undo.
- The version list is the app's branch for every chat. `list-versions`
  parses the `Dyad-*` trailers (`parseDyadCommitTrailers`) into each version's
  `workspace` (branch, chat, title) and `turnMessageIds`. Map a message to its
  version with `findVersionIndexForMessage` (its own commit, else the squash
  naming its turn), and never restore the app's branch to a message's
  `sourceCommitHash` unless that commit is one of the branch's versions.

## Restore code & fork chat for worktree turns

- It restores the whole app on the target branch to just before the turn's
  squash landed, rolling back everything that landed later (other chats'
  work included) with one revert commit on top, so every version stays
  recoverable. `resolveRestoreToMessageTarget`
  (`isolated_restore_target.ts`) is shared by the dialog's eligibility query
  and the handler; it only reads Git.
- The boundary is the first response from the prompt on that has a
  `commitHash` (a response that changed nothing has no landing). Its
  checkpoint's trailers decide: no `Dyad-Chat` means it was written in the
  app's folder, so the ordinary restore applies. A fork's copied messages
  have new ids, so the original turn is the checkpoint's `Dyad-Turn` (forks
  copy `commitHash`); never match a fork's own message ids against squash
  trailers.
- The squash is the one first-parent commit on the branch (the checked-out
  branch, or a detached Version History preview's return branch) whose
  `Dyad-Chat`/`Dyad-Turn` name the turn, excluding the checkpoint itself (it
  carries the same turn id). It must have one parent and the checkpoint's
  `Dyad-Workspace`. Zero matches (never landed), several, or a workspace
  whose `targetBranch` is not the branch make it unavailable. Never infer
  turns from "Squashed N commits" (a lockfile commit counts too).
- Target: the squash's parent when the turn was first in it; the squash
  itself when nothing of it comes after; otherwise a rebuilt tree:
  `git merge-tree --write-tree` of the parent with the worktree as it was
  just before the turn (its `sourceCommitHash`). Rebuilding is offered only
  when merging the squash's last checkpoint the same way reproduces the
  squash (install-written files aside); a conflict repair or other blend
  makes the split unavailable rather than a guess.
- A rebuilt version is committed off every branch under
  `refs/dyad/restore-candidates/` and checked with `validateCommit` (baseline:
  the parent) before streams are cancelled. The ref is released on every
  exit, and swept when an interrupted restore is reconciled. It has no Neon
  snapshot, so the dialog says only the code is restored.
- The dialog passes the confirmed `{ branch, tip, squash, target }`; the
  handler compares it in phase 1 and again under the repository claim and
  refuses a change. The renderer refetches on confirm and keeps the dialog
  open with the new impact. Integration's fast-forward rechecks the tip
  under its claim, so another chat's merge validated on the old tip
  re-merges against the revert and lands. The restored chat's own (and, for
  a fork, the source chat's) queued or running attempt is paused instead
  (`pauseSupersededAttempt`, event `ATTEMPT_SUPERSEDED`, under the
  restore's claim): its newer responses would land on top of the restore.
  `fastForwardTarget` rechecks the phase under its claim, so a paused
  attempt never lands even when the restore left the tip unchanged.
- Uncommitted files in the app's folder refuse the restore and are never
  checkpointed: cancelling a writer in a worktree says nothing about who
  wrote them.
- The fork is anchored at `completedHead` (the revert, or the tip when the
  trees already matched). Once the restore's claims are released, it gets
  its worktree right away at that commit
  (`createWorkspaceForRestoredFork`, in the background, reserved like a
  writable turn), so it shows the restored version even if the branch moves
  on before it is used. From its first turn on it synchronizes like any
  worktree. Never create it inside the restore's claims: worktree creation
  takes its own on the app. When it can't be made then (isolation off,
  another branch, Git failed), the fork gets one on its first writable turn
  like any chat.
- `completedHead` is recorded as soon as Git is done, with the fork still
  owed (`fork`: operation id, chat, message, and the branch of an isolated
  restore). The fork stores `restoreOperationId` (unique), so
  reconciliation after a restart, or accepting the repository after a
  failed chat step, finds that fork or makes exactly one, and starts its
  worktree either way (the run that made the fork may have stopped first).

## App and branch changes

- Set `setupSyncPending` under the app repository claim when a template
  or a provider/test setup commit needs to reach a chat. Leave a dormant
  checkout asleep. On restoration, synchronize only a clean checkout on
  its fully integrated branch. Writable turns handle this after reservation,
  preserving proposal approval's `synchronize: false` behavior.
- Applying a template (blueprint approval) commits in the app's folder, so
  `applyAppTemplate` then calls `synchronizeIdleWorkspace(chatId)`, after its
  app claims are released, to bring the chat's idle, fully merged worktree
  onto the new template. It returns the `runtimeAppId` to restart: the
  worktree's runtime, which is what the chat previews.
- Any other setup Dyad writes into the app's folder (Neon's Nitro layer,
  the Tests panel's Playwright bootstrap) goes through
  `commitDyadSetupWhenFree`: with chat worktrees, nothing else commits it
  there, so chats never get it and every merge touching the same files
  (package.json) waits. It queues its own `repository` operation behind the
  caller's claims, commits only the named files plus lockfiles (never the
  user's other edits, and never on a detached HEAD or mid merge, with no
  later retry), then synchronizes idle worktrees. Call
  `readDyadSetupBaseline` before the setup writes and pass its result: a
  named file that already differed from HEAD holds the user's own edits,
  so it is left out of the commit, the setup's change to it included.
  Tracked files the setup deleted are committed as deletions. A new setup
  that writes into the app's folder must list its files the same way
  (`NITRO_SETUP_FILES`, `PLAYWRIGHT_BOOTSTRAP_FILES`).

- Operations that move an app's folder (rename, change location, template
  path swap) call `chatWorkspaceService.reconnectAfterAppMove(appId)` while
  they still hold their claims; it runs `git worktree repair`. Turns and
  startup also repair a broken link (`isWorktreeLinkBroken`) for moves Dyad
  did not see.
- Branch renames call `onBranchRenamed`: renaming the target is not
  switching away from it, so its workspaces follow the new name. There are
  two rename paths: `appContracts.renameBranch` (`app_handlers.ts`) and the
  branch manager's `handleRenameBranch` (`git_branch_handlers.ts`, through
  `githubOpsService`, which calls `renameBranchReferences` directly).
- Copying an app with history skips `.git/worktrees`; the copy must not
  inherit the original's worktree registrations.

## Linked worktrees

- `.git` is a file in a linked worktree. Use `resolveGitDirSync` /
  `rev-parse --git-path` for per-worktree markers and
  `resolveGitCommonDirSync` for shared config. List branches with
  `for-each-ref --format=%(refname:lstrip=2) refs/heads`: `git branch --list`
  adds `*`/`+` markers and a detached-HEAD entry, and `refname:short` prints
  `heads/<name>` when a tag shares the branch's name.
- `execGit` does not force `LC_ALL=C`, so Git's stderr follows the user's
  locale. Decide from exit codes and the folder/repository state, never by
  matching message text (see `removeLinkedWorktree`, `readMergeConflicts`).
- `execGit` runs dugite's bundled Git (`node_modules/dugite/git/bin/git`,
  2.47.3), not the system `git` that test fixtures and your shell use. Check
  Git behavior you rely on with the bundled binary: system Git 2.53 skips the
  index refresh in `git --no-optional-locks diff`, the bundled one does not.
- Compare worktree paths with `fs.realpathSync.native` (or
  `fs.promises.realpath`), never `fs.realpathSync`: on Windows the JS version
  keeps 8.3 short names (`RUNNER~1`) and the caller's casing, while Git
  writes canonical long paths with forward slashes into `.git` files,
  backlinks, and `worktree list --porcelain`. Tests should canonicalize
  their fixture root the same way and `path.normalize` paths Git prints.
- On Windows, reading the index right after a merge can fail with
  `Permission denied` while another process still holds the replaced file.
  Read merge conflicts with `readMergeConflicts`, which retries briefly
  there, so a conflict is not reported as a failed merge.

## Tests

- `src/ipc/handlers/__tests__/worktree_isolation.test.ts` drives two chats
  through the real chat pipeline. It registers the `chat_stream` machine (the
  node harness does not) and stubs `validateWorkspace`, which would install
  dependencies. Run it with the Electron-as-Node recipe from
  `rules/native-modules.md` when `better-sqlite3` is built for Electron.
- Git fixture tests isolate the runner's Git configuration
  (`vi.stubEnv("GIT_CONFIG_GLOBAL", <empty file>)` and
  `GIT_CONFIG_NOSYSTEM=1`, as in `git_worktree_utils.test.ts`): a global
  `core.hooksPath` makes hook-suppression tests pass without running the
  repository's hook, and global commit signing breaks fixture commits. Pair a
  "hook did not run" assertion with a control checkout that does run it.
