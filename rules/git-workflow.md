# Git Workflow

When pushing changes and creating PRs:

1. If the branch already has an associated PR, push to whichever remote the branch is tracking.
2. If the branch hasn't been pushed before, default to pushing to `origin` (the fork `wwwillchen/dyad`), then create a PR from the fork to the upstream repo (`dyad-sh/dyad`).
3. If you cannot push to the fork due to permissions, push directly to `upstream` (`dyad-sh/dyad`) as a last resort.

**Bot account push permissions:** The `keppo-bot` account does NOT have write access to `upstream` (`dyad-sh/dyad`). If a branch tracks `upstream` (e.g., `upstream/claude/...`), pushing will fail with a permission error. In this case, push to `origin` (the bot's fork at `keppo-bot/dyad`) instead:

```bash
git push --force-with-lease -u origin HEAD
```

This overrides the branch's tracking remote. Always check which remote `origin` points to (`git remote -v`) — for bot workspaces, `origin` is typically the bot's fork, not the upstream repo.

If `git push` uses `GH_TOKEN` for an under-permissioned bot and fails with `Permission to <owner>/<repo>.git denied`, but local credentials should have access, retry as `env -u GH_TOKEN git push --force-with-lease` so git can use the local credential helper instead of the bot token.

When creating a new worktree branch from `upstream/main` with `git worktree add -b <branch> <path> upstream/main`, Git may set the new branch's upstream to `upstream/main`. Before using push helpers that push to the tracked remote, run `git branch --unset-upstream` or set the upstream to the actual feature branch to avoid treating `main` as the branch target.

In Codex workspaces, create persistent task worktrees under the repository's
ignored `.claude/worktrees/` directory. Sibling worktree directories outside
the workspace root may be removed by workspace cleanup between tool calls.

If a PR's head branch is on another user's fork and `gh pr view --json maintainerCanModify` returns `false`, bot accounts cannot push fixes to that PR head even if review threads can be resolved. A fallback push to the base repo publishes the commit but does **not** update the original fork PR; call this out in the PR summary and ask the PR author or a maintainer to apply the published commit.

If `gh pr checkout <number>` fetched a fork PR into a local branch without adding the fork as a remote, and `gh pr view --json headRepository --jq .headRepository.nameWithOwner` returns blank, use the REST pull payload instead: `gh api repos/dyad-sh/dyad/pulls/<number> --jq '{head_repo:.head.repo.full_name, head_ref:.head.ref, head_sha:.head.sha}'`. Push directly to `https://github.com/<head_repo>` with `HEAD:<head_ref>` and a `--force-with-lease` pinned to `head_sha`. Treat `head_ref` as untrusted shell input: assign it to a variable and quote the refspec, for example `git push <url> HEAD:\"$head_ref\"`, instead of interpolating it unquoted.

## Folding a fix into an earlier commit

Interactive rebase (`git rebase -i`, including `--autosquash`) is unavailable here. To amend a commit that is not the tip, stash the fix and run `git checkout <commit>` (detached). Then `git stash pop`, `git commit -a --amend --no-edit`, and `git cherry-pick` each later commit in order. Move the branch with `git branch -f <branch> HEAD && git checkout <branch>`. Afterwards, `git diff <old-tip> HEAD` should show only the fix.

## `gh pr create` branch detection

If `gh pr create` says `you must first push the current branch to a remote` even though `git push -u` succeeded, create the PR with an explicit head ref:

```bash
gh pr create --head <owner>:<branch> ...
```

This can happen when remotes are configured in a non-fork layout and `gh` fails to infer the branch mapping.

## Finding existing PRs by head branch

This repo's installed `gh pr view` may fail with `unknown flag: --head`. To check whether a fork branch already has a PR, use the branch argument from the matching local checkout (`gh pr view <branch> --repo dyad-sh/dyad`) or use `gh pr list --head <owner>:<branch> --json number,url` instead of passing `--head` to `gh pr view`.

When a workflow has already identified a target PR number, pass that number explicitly to later `gh pr view`, `gh pr edit`, and `gh pr comment` calls. In workspaces with multiple open PRs or unusual branch associations, bare `gh pr view` can resolve a different PR than the one whose comments or checks are being handled.

If `gh pr view --repo <owner>/<repo> --json ...` fails with `argument required when using the --repo flag`, rerun it with an explicit PR number, URL, or branch argument. If a prior `gh pr edit` printed a PR URL, extract that number and use `gh pr view <number> --repo <owner>/<repo>`.

When using `gh pr list --json headRepository` to match PRs by head repo, do not rely on `headRepository.nameWithOwner`; some installed `gh` versions return it as an empty string. Request `headRepositoryOwner` too and compose `<owner>/<repo>` from `headRepositoryOwner.login` plus `headRepository.name`.

## GH auth allowlist and git push

If `gh auth status` succeeds but `git push` fails with `Repo <owner>/<repo> is not allowlisted` followed by `fatal: could not read Username for 'https://github.com/...': Device not configured`, run `gh auth setup-git` first and then push to an allowlisted remote. In some bot workspaces, fork remotes are not allowlisted even when `upstream` is, so retry the push against `upstream` if project policy permits it.

If `git push` succeeds but sandboxed `gh pr view` / `gh auth status` reports `The token in default is invalid`, rerun the `gh` command outside the sandbox before giving up on PR creation. The keyring-backed token may be available only to escalated commands.

## Empty branches cannot produce PRs

Before creating a PR for a freshly pushed branch, check whether it is actually ahead of the base branch:

```bash
git rev-list --left-right --count upstream/main...HEAD
```

If this returns `0	0`, the branch has no commits ahead of `upstream/main`. GitHub cannot open a PR for an empty branch, so do not fabricate an empty commit just to satisfy `gh pr create`; report the branch as pushed but PR-blocked instead.

## `gh pr create` fork-collab permission error

If `gh pr create` from a fork fails with `GraphQL: Fork collab Fork collab can't be granted by someone without permission (createPullRequest)`, add `--no-maintainer-edit`. `gh` defaults to enabling maintainer edits, which requires a permission the fork account does not have for the upstream repo.

```bash
gh pr create --repo dyad-sh/dyad --head <owner>:<branch> --no-maintainer-edit --title "..." --body "..."
```

## `gh pr create` body quoting

When passing a PR body inline via `gh pr create --body "..."`, unescaped backticks are evaluated by `zsh` before `gh` runs. Avoid backticks in inline bodies, or use a body file / heredoc so literal code identifiers do not turn into `command not found` errors.

## PR description quality

Publishing helpers must transport an agent-written PR body based on the complete branch diff; a commit subject plus changed filenames is not an acceptable summary. Start with a 1-2 sentence overview, then highlight subjective design decisions, trade-offs, boundaries, and questions reviewers should verify. Do not add a routine testing section, and preserve human or review-tool additions when refreshing an existing PR body.

## Another session may already be fixing the same review comments

Before writing code to address PR review comments, run `git fetch <remote> <branch>` and compare the remote tip to your local `HEAD`. A second agent session on the same branch can push its own fix for the identical threads while you work, and you only find out when the push is rejected with `stale info`. If the remote is ahead:

- Read the remote commit's diff before touching anything. If it addresses the same comments, `git reset --hard <remote>/<branch>` and replay only your genuinely new commits on top — do **not** force-push your duplicate over a version that has already been posted and had its threads resolved.
- Verify the resolution status of the threads (`isResolved` in the `reviewThreads` GraphQL query) before assuming there is work left to do.

Sessions can also share one worktree _directory_ (`lsof -a -p <pid> -d cwd -Fn` on each `claude` process shows its cwd), so `git status` can show edits you never made mid-session, e.g. an unpinned formatter's rewrite of `e2e-tests/fixtures/**`. Leave them in place, commit your own files by explicit path, and push with `git push` rather than `pr_push.sh`, which stages every modified file.

Before running `pr_push.sh` from a worktree for an existing fork PR, make the local branch track the PR's actual head remote and ref. A differently named, untracked local branch stops matching the PR once it gains a new commit, so the helper can push that local name and open a duplicate PR instead of updating the intended one.

## Final automated-review audit

When `gh run list --workflow CI` shows stale runs, query by commit without the
workflow filter and select `workflowName == "CI"`; the name filter can resolve
an older workflow ID. For completed jobs in an unfinished run, download logs
with `gh api repos/dyad-sh/dyad/actions/jobs/<id>/logs --allow-escape-sequences`.

An automated review workflow can finish successfully before its GitHub review
comments become visible. After every review and CI check is terminal, query
unresolved review threads again before declaring the PR clean; do not treat a
green review check alone as proof that it posted no findings.

## Always paginate `reviewThreads` — page 1 hides unresolved threads

The GitHub connector returns `is_resolved` and `database_id`; raw GraphQL uses
`isResolved` and `databaseId`. Normalize the response before filtering or replying,
or resolved threads can be mistaken for unresolved ones.

`reviewThreads(first: 100)` silently truncates, and bot-reviewed PRs blow past
100 fast (dyad-sh/dyad#4065 had 217). The first page reported **1** unresolved
thread; paginating surfaced **11**. Nothing in the response says it was cut off
unless you ask for `pageInfo`/`totalCount`, so a single-page query reads as a
clean PR.

Name the cursor variable `$endCursor` and include `pageInfo { hasNextPage
endCursor }`, then let `gh` walk it. Any other name (e.g. `$after`) is never
filled in, so `--paginate` re-fetches page 1 forever and the command just hangs
until the tool timeout. Note `--paginate` emits one JSON document
per page, so apply `--jq` per page rather than expecting one combined array.
`gh api --slurp` would combine them, but this environment's `gh` is 2.45, which
predates that flag and fails with `unknown flag: --slurp`:

```bash
# query file: query($owner:String!,$repo:String!,$pr:Int!,$endCursor:String){...
#   reviewThreads(first:100, after:$endCursor){ pageInfo{hasNextPage endCursor} totalCount nodes{...} } }
gh api graphql --paginate -F query=@threads.graphql \
  -f owner=dyad-sh -f repo=dyad -F pr=4065 \
  --jq '.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved == false)'
```

`-F query=@file` also sidesteps the security hook that blocks inline `-f
query='...'` for containing shell metacharacters — the same `@file` trick the
"GitHub API calls with special characters" section uses for comment bodies.

The hook still refused this command (`Command contains shell metacharacters
that could allow injection`) when its `--jq` output was redirected and chained
with `; wc -l ...; jq ... | sort | uniq -c` in the same Bash call. The `;` is
the trigger: a `>` redirect alone, or an `&&` chain, passes. Run the
`gh api graphql --paginate` call alone with no `--jq`, redirecting to a scratch
file, then filter that file in a separate call with
`jq -c '.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved == false)'`.
`jq` reads the stream of per-page documents without `--slurp`.

## A contributor fork's `origin` makes bare `gh pr` commands miss the PR

In a contributor's clone, `origin` is their own fork, so `gh pr view 4065`
fails with `GraphQL: Could not resolve to a PullRequest with the number of
4065` and `gh pr list` returns `[]` — the PR lives upstream. Pass `--repo
dyad-sh/dyad` on every `gh pr`/`gh run`/`gh api` call rather than concluding
the PR does not exist. Check `git remote -v` first: matching local branch name
plus an empty `gh pr list` is the tell.

## Fork PRs may have no CI run at all for the head SHA

Outside-contributor PRs need a maintainer to approve each workflow run, so a
fork PR can sit with only review bots reporting (`codex-review`,
`claude-review`, CLA, Socket) and **no `CI` run for the head SHA** — `gh run
list --commit <sha>` returns just the review workflows. Do not read that as
"CI passed" or hunt for a failing job that was never created; confirm with:

```bash
gh run list -R dyad-sh/dyad --workflow CI --commit <HEAD_SHA> --json databaseId,status,conclusion
```

**Pass the full 40-character SHA.** `--commit 8935bba2` returns `[]` rather than
an error, which is indistinguishable from "no runs exist" — the exact wrong
conclusion here. Take it from `gh pr view <n> --json headRefOid`.

When it is genuinely empty, local `npm test` plus `npm run presubmit` and `npm
run ts` are the only pre-merge signal — say so explicitly rather than implying
CI verified the change. Logs from an older approved run on the same branch
expire, so they cannot substitute either.

## Formatter Touching Unrelated Skill Files

`npm run fmt` may rewrite Markdown emphasis in `.claude/skills/*.md`. After
formatting, check `git status` and revert unrelated skill-file churn before
committing unless the task intentionally changes those skill docs.

When editing skill files through `.agents/skills/...`, remember that
`.agents/skills` is a symlink to `../.claude/skills`. If Git reports
`fatal: pathspec '.agents/skills/...' is beyond a symbolic link`, inspect and
commit the corresponding tracked `.claude/skills/...` path instead.

## node_modules symlinks and `.gitignore`

`.gitignore` lists `node_modules` **without** a trailing slash, and it must stay that way. A worktree that symlinks `node_modules` at another checkout (common in agent worktrees to avoid reinstalling) is not a directory, so the old directory-only `node_modules/` pattern did not match it and `git add -A` staged the symlink — committing an absolute path from one machine, which made every later checkout of that branch replace the reader's real `node_modules` with a dangling link. The bare pattern covers symlinks and nested copies such as `testing/fake-llm-server/node_modules` alike. If one is ever staged again, untrack it with `git rm --cached node_modules`.

A worktree that symlinks the root `node_modules` must also link `testing/fake-llm-server/node_modules`. Otherwise every Vitest integration suite fails at load with `Cannot find module 'git-http-mock-server/middleware'` before any test runs.

## Consumers of `git status --porcelain`

`git status --porcelain` defaults to `--untracked-files=normal`, which collapses a wholly-untracked directory into a **single entry whose path ends in `/`** (`?? src/newfolder/`) instead of listing the files inside it. `getGitUncommittedFiles`/`getGitUncommittedFilesWithStatus` pass that entry straight through, so anything matching those paths against a real file list (file-tree markers, per-file UI) silently misses every file in a new folder. Either expand the entry against the file list or drop it — never let it flow into path-derived state, or you get a folder flagged as changed with no changed child. Adding `-uall` fixes the shape but makes `attachLineStats` run per untracked file, so it is not free for large unignored directories.

## Commit hooks and untracked artifacts

After a commit with lint-staged hooks, re-check both `git status --short` and any untracked artifact files you intentionally left out of the commit. Hook cleanup can leave the tracked tree clean while untracked scratch files under directories like `.agents/` have been removed; restore or report them before finishing.

## Token-authenticated GitHub preflight

Fetch the canonical GitHub HTTPS URL after validating the app's origin.
Passing HTTPS credentials while fetching an accepted SSH origin still requires
a local SSH key.

## Runtime commit hook policy

Dyad's low-level `gitCommit` helper is hook-free and does not expose a caller option. `--no-verify` alone is not enough: it bypasses only `pre-commit` and `commit-msg`, while Git still runs `prepare-commit-msg` (and `post-commit`), so a hook that appends to the message would rewrite it _after_ an explicit `commit-msg` run had already validated it. `gitCommit` therefore creates a fresh empty hooks directory under the OS temporary directory, passes its absolute path through `-c core.hooksPath=...`, and removes it after the commit. Never use a repository-relative suppression path: an imported repository could populate that path with executable hooks.

Workflows that create user-requested commits must explicitly run every hook they promise to preserve, **in Git's own order**, before calling `gitCommit`. The manual UI flow runs `pre-commit`, then `prepare-commit-msg`, then `commit-msg` against `COMMIT_EDITMSG`, and commits whatever message those hooks left behind. Keep hook execution separate so failures can be surfaced and recovered from before committing, and never reorder the two message hooks — `commit-msg` must be the last thing to see the message that gets committed.

When native Git commands accept a revision followed by optional paths, append
`--` after the revision even when no paths are supplied. A branch name can also
name a project file or directory (for example `src`), and omitting the separator
makes commands such as `git log src` fail with an ambiguous-argument error.

Staged deletions and staged rename sources are absent from both disk and Git's index, so re-adding them by path fails with `pathspec did not match any files`. Publishing helpers should preserve those staged removals while still staging index-present unstaged deletions and files recreated on disk.

For filesystem traversal or bulk sync, do not run `git check-ignore` once per path: it spawns excessive Git processes, and a Git-enumeration fallback may fail open because it depends on the same valid-repository state. Use the cached standalone `ignore` parser for `.gitignore` rules, and stop evaluating nested ignore files below an ignored parent directory because Git never descends into it.

## Skipping automated review

Add `#skip-bugbot` to the PR description for trivial PRs that won't affect end-users, such as:

- Claude settings, commands, or agent configuration
- Linting or test setup changes
- Documentation-only changes
- CI/build configuration updates

## Cross-repo PR workflows (forks)

- Base new feature branches on `upstream/main`, not `origin/main`. The fork's
  `main` can lag far behind and lack files that exist upstream; cherry-picks
  then fail with modify/delete conflicts and can push an empty tip.
- **A missing `upstream` remote is not permission to rebase onto `origin/main`.**
  Some worktrees have only `origin` pointing at a contributor fork, so a
  rebase helper's "use `origin/main` when there is no `upstream`" fallback
  silently rebases onto a stale base — the fork's `main` had no commits of its
  own and was simply 5 behind, so nothing looked wrong and the rebase reported
  success. The PR still targets `dyad-sh/dyad:main`, so verify before rebasing
  and add the remote when it is absent:

  ```bash
  git ls-remote https://github.com/dyad-sh/dyad main   # compare to origin/main
  git remote add upstream https://github.com/dyad-sh/dyad.git && git fetch upstream main
  ```

  The tell is a green rebase that resolves conflicts only against code older
  than upstream's tip; the newer commits' conflicts surface on the _second_
  rebase, so budget for another conflict pass.

- `git fetch --all` can return nonzero after successfully refreshing
  `upstream/main` when unrelated collaborator remotes are inaccessible (for
  example, `Repo ... is not allowlisted`) or have clashing historical tags
  (`would clobber existing tag`). Verify the base ref was updated, then rebase
  onto it; do not treat an unrelated remote's failure as a stale upstream
  fetch.
- A SessionStart `npm install` ran against the pre-rebase lockfile, so after
  rebasing onto dependency bumps rerun `npm install` before tests. Stale
  packages show up as failures in files the branch never touched, such as
  `Failed to resolve import "@vercel/sdk/models/..."` or
  `MCPClientError: Server's protocol version is not supported`. The install
  also rewrites `package-lock.json` metadata: it strips `"libc": ["glibc"]`
  entries, or adds `"hasInstallScript": true` to the `better-sqlite3` entry.
  Those hunks are npm artifacts, so revert only them instead of committing
  them, before and after the rebase. Inspect `git diff -- package-lock.json`
  first: when such a hunk is the file's only change,
  `git checkout -- package-lock.json` reverts it, but that also discards any
  real dependency change left uncommitted there. Otherwise undo those lines
  by hand (Edit tool) at the places the diff shows. `git checkout -p` would
  select just that hunk, but it is interactive, and agent shells cannot
  answer its prompts.

When running GitHub Actions with `pull_request_target` on cross-repo PRs (from forks):

- The checkout action sets `origin` to the **fork** (head repo), not the base repo
- To rebase onto the base repo's main, you must add an `upstream` remote: `git remote add upstream https://github.com/<base-repo>.git`
- Remote setup for cross-repo PRs: `origin` → fork (push here), `upstream` → base repo (rebase from here)
- The `GITHUB_TOKEN` can push to the fork if the PR author enabled "Allow edits from maintainers"
- **`claude-code-action` overwrites origin's fetch URL** to point to the base repo (using `GITHUB_REPOSITORY`). Any workflow that needs to push to the fork must set `pushurl` separately via `git remote set-url --push origin <fork-url>`, because git uses `pushurl` over `url` when both are configured.
- **Fork checkouts also ship the fork's `.claude/settings.json`**, which merges its `permissions.allow` list into the agent's effective allowlist. Strip it after checkout (or skip checkout) — see [rules/claude-github-workflows.md](claude-github-workflows.md) for hardening guidance.

## GITHUB_TOKEN and workflow chaining

Actions performed using the default `GITHUB_TOKEN` (including labels added by `github-actions[bot]` via `actions/github-script`) do **not** trigger `pull_request_target` or other workflow events. This is a GitHub limitation to prevent infinite loops. If one workflow adds a label that should trigger another workflow, the label-adding step must use a **PAT** or **GitHub App token** (e.g., `PR_RW_GITHUB_TOKEN`) instead of `GITHUB_TOKEN`.

## Bash `case` allowlists in workflows

When matching GitHub bot logins in Bash `case` patterns, escape literal square brackets. For example, `keppo-bot[bot]` is parsed as a character class and does not match the login; use `keppo-bot\[bot\]`.

## GitHub API calls with special characters

When using `gh api` to post comments or replies containing backticks, `$()`, or other shell metacharacters, the security hook will block the command. Instead of passing the body inline with `-f body="..."`, write a JSON file and use `--input`:

```bash
# Write JSON body to a file (use the Write tool, not echo/cat)
# File: .claude/tmp/reply_body.json
# {"body": "Your comment with `backticks` and special chars"}

gh api repos/dyad-sh/dyad/pulls/123/comments/456/replies --input .claude/tmp/reply_body.json
```

Similarly for GraphQL mutations, write the full query + variables as JSON and use `--input`:

```bash
# {"query": "mutation($threadId: ID!) { ... }", "variables": {"threadId": "PRRT_abc123"}}
gh api graphql --input .claude/tmp/resolve_thread.json
```

For a single body field, `-F body=@path/to/body.md` is simpler than `--input`: it posts the raw file contents as that field with no JSON escaping needed. Note the hook blocks the _command line_, not the payload — a heredoc or `-f body="..."` with backticks/parens trips it, `@file` never does.

That `-F body=@...` form is specific to `gh api`. For a top-level PR comment, use `gh pr comment <number> --body-file path/to/body.md`; `gh pr comment -F body=@...` treats the value as a filename and fails with `no such file or directory`.

`jq` is not installed on every machine: check `command -v jq` first. Without it, use `gh`'s built-in `--jq` flag for JSON extraction, or a Python script for larger parsing (see the sandbox note in `AGENTS.md`: inline `python3 -c` is blocked and scripts must live under `.claude/`).

## Adding labels to PRs

`gh pr edit --add-label` can fail for two reasons:

1. **GraphQL "Projects (classic)" deprecation error** on repos that had classic projects. Use the REST API instead:

```bash
gh api repos/dyad-sh/dyad/issues/{PR_NUMBER}/labels -f "labels[]=label-name"
```

2. **Bot account permission errors:** The `keppo-bot` account (and similar bot/fork accounts) may not have permission to add labels on the upstream repo (`dyad-sh/dyad`). Both `gh pr edit --add-label` and the REST API will fail with 403/permission errors. In this case, skip label addition and note it in the PR summary rather than failing the workflow. Labels can be added later by a maintainer with appropriate permissions.

The same "Projects (classic) is being deprecated … (repository.pullRequest.projectCards)" error also breaks `gh pr edit --body-file` / `--title` on this repo — the whole `gh pr edit` command goes through that GraphQL path, not just `--add-label`. Update the description over REST instead, which takes the body from a file with no shell quoting:

```bash
gh api repos/dyad-sh/dyad/pulls/<PR_NUMBER> -X PATCH -F body=@.claude/tmp/pr-body.md --jq .html_url
```

## CI file access (claude-code-action)

In CI, `claude-code-action` restricts file access to the repo working directory (e.g., `/home/runner/work/dyad/dyad`). Skills that save intermediate files (like PR diffs) must use `./filename` (current working directory), **never** `/tmp/`. Using `/tmp/` causes errors like: `cat in '/tmp/pr_*_diff.patch' was blocked. For security, Claude Code may only concatenate files from the allowed working directories`.

## Force-pushing after rebase with split-remote origin

When `origin` has separate fetch and push URLs (e.g., fetch → `dyad-sh/dyad`, push → `keppo-bot/dyad`), `git push --force-with-lease` fails with **"stale info"** after a rebase because the local tracking ref was refreshed from the fetch URL but does not reflect the push URL's state. In this specific split-remote configuration, use `git push --force origin HEAD`:

```bash
git push --force origin HEAD
```

**Note:** Plain `--force` can overwrite others' remote commits. Only use this in the split-remote scenario described above, where `--force-with-lease` cannot work. In normal setups, always prefer `--force-with-lease`.

## Repo allowlist push fallback

In some Codex shells, pushing to fork remotes can fail immediately with `Repo <owner>/<repo> is not allowlisted` even when `gh auth status` shows a valid token. If both fork remotes are blocked this way but `upstream` is allowed, push the branch directly to `upstream` (for example `git push --force-with-lease upstream HEAD:<branch>`) and then repoint the local branch to track `upstream/<branch>` so later status and push commands reflect the real remote.

## GitHub broker credential failures

If `git push`, `gh pr view`, and `gh auth status` fail with only `fetch failed`, but unauthenticated `git ls-remote https://github.com/dyad-sh/dyad HEAD` works, the local `gh-broker` credential helper is unreachable rather than GitHub being down. Check the broker health/token path before retrying pushes; SSH is not a fallback unless `ssh -T git@github.com` succeeds.

If broker-backed commands fail with `Unexpected token '<', "<!DOCTYPE "... is not valid JSON`, the configured broker URL is returning an HTML error page instead of the token API response. Verify `BROKER_BASE_URL` and broker routes such as `/healthz` or `/mint` before changing remotes or retrying GitHub commands.

## Rebase workflow and conflict resolution

If `git fetch --all` fails on a contributor remote with `would clobber existing tag`, but the output shows `Fetching upstream` completed first, do not treat the rebase as blocked. Run `git fetch upstream` to confirm the base remote is current, then rebase onto `upstream/main`.

When the lower branch of a stacked PR was squash-merged and its remote branch
was deleted, find the upper branch's fork point against a remaining local copy
of the lower branch, then use `git rebase --onto origin/main <fork-point>`.
Plain `git rebase origin/main` can replay the lower stack's commits.

For stacked PRs, upstream may contain a squashed or hardened version of an
earlier stack commit even when Git cannot detect it as an already-applied
patch. If replaying that commit conflicts against newer upstream code, compare
the upstream merge commit and final branch diff; skip the stale commit when
reapplying it would regress the merged implementation, then continue with the
stack's genuinely new commits.

### Handling unstaged changes during rebase

If `git rebase` fails with "You have unstaged changes" (common with spurious `package-lock.json` changes), look at the diff before setting it aside. The stash stack is shared across worktrees, so never use bare `git stash` / `git stash pop`. Keep real work in a temporary WIP commit, or in a tagged stash that you `git stash apply <sha>` by SHA afterward.

A worktree can also carry leftover unpinned-oxfmt collateral from an earlier session. Recognize it by diffs only under `.oxfmtrc.json` `ignorePatterns` paths: de-indented code blocks in `e2e-tests/fixtures/*.md`, reflowed `src/prompts/guides/*.ts`, or a `saas-api-events-large.json` grown by about 33k lines. The `"libc"` lockfile hunk often comes with it. None of this should be committed, so do not stash it and reapply it. Save it with `git diff --binary > <scratchpad>/pre-rebase.patch`, then `git restore -- .`.

### Conflict resolution tips

- **Modify/delete conflicts**: When a rebase shows `CONFLICT (modify/delete): <file> deleted in <commit> and modified in HEAD`, use `git rm <file>` (not `git add`) to resolve by confirming the deletion. Use `git add <file>` only when you want to keep the modified version instead.
- **Non-interactive rebase continue**: After resolving conflicts, prefer `GIT_EDITOR=true git rebase --continue` in agent shells. Plain `git rebase --continue` can open `vi` for `COMMIT_EDITMSG` and fail with `error: vi died of signal 15` when stdin is not interactive.
- **Before rebasing:** If `npm install` modified `package-lock.json` (common in CI/local), discard changes with `git restore package-lock.json` to avoid "unstaged changes" errors
- When resolving import conflicts (e.g., `<<<<<<< HEAD` with different imports), keep **both** imports if both are valid and needed by the component
- When resolving conflicts in i18n-related commits, watch for duplicate constant definitions that conflict with imports from `@/lib/schemas` (e.g., `DEFAULT_ZOOM_LEVEL`)
- If both sides of a conflict have valid imports/hooks, keep both and remove any duplicate constant redefinitions
- When rebasing documentation/table conflicts (e.g., workflow README tables), prefer keeping **both** additions from HEAD and upstream - merge new rows/content from both branches rather than choosing one side
- **Complementary additions**: When both sides added new sections at the end of a file (e.g., both added different documentation tips), keep both sections rather than choosing one — they're not truly conflicting, just different additions
- **Preserve variable declarations used in common code**: When one side of a conflict declares a variable (e.g., `const iframe = po.previewPanel.getPreviewIframeElement()`) that is referenced in non-conflicting code between or after conflict markers, keep the declaration even when adopting the other side's verification approach — the variable is needed regardless of which style you choose
- When a feature extracts or wraps an existing handler behind a new main-owned
  service, do not resolve a rebase conflict by taking that feature file whole.
  Reapply newer upstream admission, cancellation, and deletion fences inside
  the extracted core; otherwise the branch can silently reverse a newer
  authority migration while its feature-specific tests still pass.
- **React component wrapper conflicts**: When rebasing UI changes that conflict on wrapper div classes (e.g., `flex items-start space-x-2` vs `flex items-end gap-1`), keep the newer styling from the incoming commit but preserve any functional components (like dialogs or modals) that exist in HEAD but not in the incoming change
- **Atom refactor fallout after rebase**: If `npm run ts` reports `TS2305: Module '"@/atoms/appAtoms"' has no exported member 'currentAppAtom'`, the app-list state moved out of `appAtoms`; derive the selected app with `useLoadApps()` plus `selectedAppIdAtom` instead of reintroducing `currentAppAtom`.
- **Refactoring conflicts**: When incoming commits refactor code (e.g., extracting inline logic into helper functions), and HEAD has new features in the same area, integrate HEAD's features into the new structure. Example: if incoming code moves streaming logic to `runSingleStreamPass()` and HEAD adds mid-turn compaction to the inline code, add compaction support to the new function rather than keeping the old inline version
- **Snapshot file conflicts (e.g., `e2e-tests/snapshots/*.txt`, `*.snap`)**: When a rebase conflicts on a snapshot, neither side may match what the rebased code actually produces (e.g., upstream changed the system prompt, your branch added new tools). Resolve quickly with `git checkout --theirs <file>` to unblock the rebase, then **regenerate snapshots after the rebase completes**: `npm test -- -u` for vitest snapshots, and re-run the affected E2E spec with `--update-snapshots` for E2E `.txt`/`.yml` snapshots. The system-prompt snapshot in `src/__tests__/__snapshots__/local_agent_prompt.test.ts.snap` and the matching E2E snapshots often drift together — after rebasing, expect to update both.
- **Tests pinning specific prose**: A test that asserts on exact wording added by your branch (e.g., `expect(contents).toContain("REQUIRED")` for a phrase introduced in your AI rules patcher) will silently start asserting against text that was rebased away when upstream reworded the same section. After resolving the prose conflict, search for tests that reference the removed phrase (`grep "REQUIRED" *.test.ts`) and either delete the now-redundant assertion or update it to match the merged wording — the rebase itself does not surface this.
- **Inverse of refactoring conflicts (incoming commit adds a feature in the old structure)**: When your branch extracted a helper (e.g., moved Nitro setup into `src/ipc/utils/nitro_setup.ts`) and an upstream commit later added a new step to the inline code (e.g., `addNitroToViteConfig` patching `vite.config.ts` from `enable_nitro.ts`), don't just take "ours" for the conflict. Port upstream's new step into your helper so the new feature still runs — otherwise the rebase silently drops upstream's feature for every caller of the helper.
- **Auto-merged region can silently drop a definition needed by a conflict region**: A conflict may surface only at a symbol's _use_ site while its _definition_ site auto-merges to the side that lacks it. Example: upstream added `const PRO_AGENT_ONLY_TOOLS = new Set()` plus its use in `shouldIncludeTool`; only the use site conflicted, and the declaration block auto-merged to the branch's version (no definition), causing `TS2304: Cannot find name 'PRO_AGENT_ONLY_TOOLS'`. **Always run `npm run ts` after every conflict resolution** — grep-checking the conflict markers alone won't catch a dropped definition in a cleanly auto-merged hunk; restore it from `git show upstream/main:<file>`.
- **Native-git migration conflicts (`git_utils.ts`)**: `git_utils.ts` no longer has the `settings.enableNativeGit` dual-path — upstream is native-git-only (no `readSettings`/`enableNativeGit`, no `isomorphic-git` import or `git.statusMatrix`/`git.readBlob` calls). When an older branch conflicts here, take the native path and drop the whole `if (settings.enableNativeGit) {...} else {...isomorphic...}` gate (de-indent the native body). Preserve any semantic refinements your branch made to the native path (e.g. a boolean return via `hasStagedChanges`, rename-aware porcelain parsing). Then fix `git_utils.test.ts`: remove `vi.mocked(readSettings)` calls and tests that exercise isomorphic behavior, or they fail with `ReferenceError: readSettings is not defined`.
- **Upstream independently added the same capability under a different name**: When both sides implemented the same feature and only differ in naming (e.g. upstream added `GitCommitParams.paths` while the branch added `filepaths` for the same `git commit -- <pathspec>` behavior), adopt upstream's name — it is now the established API for other callers. The conflict markers only appear at the declaration and one use site, so `grep` the branch's old name repo-wide afterwards and rename the call sites in files that merged cleanly. Keep any semantic refinement your side had (e.g. `.map(normalizePath)`) while taking upstream's name. The same grep matters when upstream _widens_ a check behind a new helper and keeps the old one exported (e.g. `isSupabaseFunctionSyncSkipped` = `isSupabaseFunctionSyncDeferred` plus a new unsupported-project error). Files the branch added still type-check on the old helper, but they miss the new case. Conflict hunks show the new helper; for every one, grep the branch's own files for the old helper it replaced. When both PRs landed the _same_ helper under the same name (e.g. `isSupabaseRefreshRejected` in #5132 and in a later branch commit), a replayed commit can still conflict; if `git show <original-commit>:<path>` already contains upstream's hunk and upstream has no later edits to the file, write that version back instead of hand-merging.
- **`lock_utils` → `appOperationCoordinator` migration (upstream #4223)**: app-level locking moved out of `src/ipc/utils/lock_utils.ts`. It no longer exports `isLockHeld`, and `withLock` now takes a **string** key (for file writes via `getFileWriteKey`), not an app id. A branch that locked per-app merges cleanly and fails only at typecheck with `TS2305: Module '"../utils/lock_utils"' has no exported member 'isLockHeld'` plus `TS2345: Argument of type 'number' is not assignable to parameter of type 'string'`. Port to `appOperationCoordinator.run({appId, operation, resources}, fn)` and `appOperationCoordinator.isBusy(appId, resources)`, declaring the resources the operation owns (see `APP_OPERATION_RESOURCES`); `tests_handlers.ts` is the reference for an operation that holds resources across a prepare → run → teardown lifecycle. In tests, keep using the **real** coordinator — a stub that just invokes the callback cannot tell serialized from concurrent, which is the property such tests exist to protect.
- **A later branch commit fully reverts an earlier one's file changes**: If an early commit conflicts in a file, check `git diff <old-merge-base> <old-branch-tip> -- <file>` first. When it is empty, the branch's net effect is zero: resolve the early commit as a union, and expect the reverting commit to conflict too — resolve that one with `git checkout upstream/main -- <file>` instead of hand-merging the removal.
- **Auto-merged test files need a real test run, not just `npm run ts`**: A rebased `*.test.ts` can typecheck yet fail at runtime — stale mocks of a now-removed module, or a test auto-merged into the _wrong_ `describe` block (so it references a `let repoDir`/`afterEach` that only exists in a sibling block) throwing `ReferenceError`. After resolving conflicts, run the affected test files (`npx vitest run <file>`), not only the typechecker.

## Rebasing with uncommitted changes

If you need to rebase but have uncommitted changes (e.g., package-lock.json from startup npm install):

1. Stash changes: `git stash push -m "Stash changes before rebase"`
2. Rebase: `git rebase upstream/main` (resolve conflicts if needed)
3. After rebase completes, review stashed changes: `git stash show -p`
4. If stashed changes are spurious (e.g., package-lock.json peer markers when package.json conflicts were resolved during rebase), drop the stash: `git stash drop`
5. Otherwise, pop stash: `git stash pop` and discard spurious changes: `git restore package-lock.json` (if package.json unchanged)

This prevents rebase conflicts from uncommitted changes while preserving any work in progress.

## `git stash push` flags must precede `--`

`git stash push -- <path> -q` parses `-q` as a **pathspec**, not a flag, and fails with `error: pathspec ':(,prefix:0)-q' did not match any file(s)`. Put flags before `--`: `git stash push -q -- <path>`.

This matters because of what usually follows: chaining `git stash push ... && <cmd>; git stash pop` runs the `pop` unconditionally when the push fails, popping whatever unrelated stash sits at `stash@{0}` into the working tree (conflicts, stray files, staged changes from someone else's branch). Never pair push/pop across a `;`, and prefer editing the file back with an editor tool over stashing when you only need to A/B one file.

## Resolving documentation rebase conflicts

When rebasing a PR branch that conflicts with upstream documentation changes (e.g., AGENTS.md):

- If upstream has reorganized content (e.g., moved sections to separate `rules/*.md` files), keep upstream's version
- Discard the PR's inline content that conflicts with the new organization
- The PR's documentation changes may need to be re-applied to the new file locations after the rebase

## Resolving package.json engine conflicts

When rebasing causes conflicts in the `engines` field of `package.json` (e.g., node version requirements), accept the incoming change from upstream/main to maintain consistency with the base branch requirements. The same resolution should be applied to the corresponding section in `package-lock.json`.

## Resolving package-lock.json version conflicts after a release bump

When rebasing past an upstream release tag, `package-lock.json` may conflict only on the two top-level `"version"` fields (e.g., `0.45.0` vs your branch's older `0.45.0-beta.1`). The lockfile's dependency tree is otherwise identical to upstream. Resolve by taking upstream's tree (`git checkout --ours package-lock.json` when rebasing onto upstream — `ours` is the rebase target during a `git rebase`), then manually edit the two `"version"` entries to match the current `package.json` version. Running `npm install` afterward is unnecessary just for this; only do it if a real dependency change requires regeneration.

## Re-run `npm install` after taking either side of a `package-lock.json` conflict

If a `package-lock.json` conflict during rebase isn't a pure version-bump and you resolve it by taking one side wholesale (`git checkout --ours package-lock.json` or `--theirs`), run `npm install` before `npm run ts` / tests. Otherwise `node_modules` still reflects the _pre-rebase_ lockfile, and tsc fails with `Cannot find module '<pkg>'` for any dependency that was added upstream during the rebase window. Symptom: typecheck errors on packages you never touched in your branch.

Even without an explicit lockfile conflict, if a rebase brings in a new local package dependency and tests fail with Vite import resolution like `Failed to resolve import "pg" from "packages/ts-pg-schema-diff/..."`, run `npm install` before retrying tests so `node_modules` matches the rebased lockfile.

This applies equally to **published npm dependencies added upstream when `package-lock.json` merged cleanly (no conflict at all)**: a clean rebase does not run `npm install` for you, so `npm run ts` fails with `Cannot find module '@xterm/...'` (or similar) for packages you never touched. Don't assume a missing-module typecheck error is a code problem — `grep` the package in `package.json` and `ls node_modules/<pkg>`; if it's listed but absent, run `npm install`. An upstream version bump of an _installed_ package fails the same way on a new subpath (e.g. `Cannot find module '@vercel/sdk/models/createprojectprojectschecksstate.js'` after `^1.28.35` → `^1.28.37`), so also compare `node_modules/<pkg>/package.json`'s `version` with the lockfile. Rule of thumb: after any rebase whose merged lockfile differs from your pre-rebase `node_modules`, run `npm install` before `npm run ts` / tests.

## Label creation is blocked locally

`.claude/hooks/gh-permission-hook.py` denies `gh label create|edit|delete` ("Destructive gh command blocked: Label modification"). When a workflow needs a new label, have the workflow create it with its app token on first use (see `ensureLabelExists` in `scripts/issue-triage/apply-triage.mjs`) instead of creating it from the agent session.
