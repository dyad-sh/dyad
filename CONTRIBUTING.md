# Contributing

Before opening a pull request, please open an issue and discuss whether the change makes sense in Dyad. Ensuring a cohesive user experience sometimes means we can't include every possible feature or we need to consider the long-term design of how we want to support a feature area.

- For a high-level overview of how Dyad works, please see the [Architecture Guide](./docs/architecture.md). Understanding the architecture will help ensure your contributions align with the overall design of the project.
- For a detailed architecture on how the new local agent mode (aka Agent v2) works, please read the [Agent Architecture Guide](./docs/agent_architecture.md)
- For an in-depth overview of the Dyad codebase, see the DeepWiki documentation [![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/dyad-sh/dyad)

> **Note:** By submitting a contribution within `src/pro`, you agree that such contribution is licensed under the Fair Source License (FSL) used by that directory.

## More than code contributions

Something that I really appreciate are all the non-code contributions, such as reporting bugs, writing feature requests and participating on [Dyad's sub-reddit](https://www.reddit.com/r/dyadbuilders).

## Development

Dyad is an Electron app.

**Install dependencies:**

```sh
npm install
```

**Create the userData directory (required for database)**

```sh
# Unix/macOS/Linux:
mkdir -p userData

# Windows PowerShell (run only if folder doesn't exist):
mkdir userData

# Windows Command Prompt (run only if folder doesn't exist):
md userData
```

**Generate DB migrations:**

If you change the DB schema (i.e. `src/db/schema.ts`), you will need to generate a DB migration.

```sh
npm run db:generate
```

> If you want to discard a DB migration, you will likely need to reset your database which you can do by deleting the file in `userData/sqlite.db`.

**Run locally:**

```sh
npm start
```

## Setup

If you'd like to contribute a pull request, we highly recommend setting the pre-commit hooks which will run the formatter and linter before each git commit. This is a great way of catching issues early on without waiting to run the GitHub Actions for your pull request.

Simply run this once in your repo:

```sh
npm run init-precommit
```

## Testing

### Unit tests

```sh
npm test
```

### Live Supabase tests

The live Supabase integration test covers creating and linking a project, the keys and context the agent gets, SQL through the agent's tools, Edge Function deploys, preview redirect URLs, and the Tests panel's temporary users. Set `SUPABASE_ACCESS_TOKEN` and `SUPABASE_ORG_SLUG` for a test organization, leave `E2E_TEST_BUILD` unset, and run `npm run test:live:supabase`. The suite creates one project named `dyad-livetest-supabase-*` in `us-east-1` and deletes it during teardown; a run also deletes such projects left over (more than 3 hours old) by an interrupted run. It needs a free project slot in the organization. Use a personal access token: the suite also reads the project's secret API key, changes its Auth settings, and deletes projects.

For the live Supabase Edge Function logs integration test, set `SUPABASE_ACCESS_TOKEN` and `SUPABASE_ORG_SLUG` for a test organization, leave `E2E_TEST_BUILD` unset, and run `npm run test:live:supabase-logs`. The suite creates one project in `us-east-1`, deploys and invokes a log-producing function, and deletes the project during teardown. A fine-grained token needs `organization_projects_create`, `project_admin_read`, `edge_functions_write`, `analytics_logs_read`, and `project_admin_write` for that organization and its new projects.

### E2E tests

Build the app for E2E testing:

```sh
npm run build
```

> Note: you only need to re-build the app when changing the app code. You don't need to re-build the app if you're just updating the tests.

Run the whole e2e test suite:

```sh
npm run e2e
```

Run a specific test file:

```sh
npm run e2e e2e-tests/context_manage.spec.ts
```

Update snapshots for a test:

```sh
npm run e2e e2e-tests/context_manage.spec.ts -- --update-snapshots
```

## Code reviews

Dyad relies on several AI code reviewers to catch issues. If a comment is irrelevant please leave a brief comment and mark the comment as resolved.

You can also do local code reviews with the following tools:

- Codex CLI - `codex` -> `/review`
- Claude Code CLI - `claude` -> `/review`
