// @vitest-environment node

import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

const workflow = parse(
  readFileSync(".github/workflows/live-database-tests.yml", "utf8"),
);
const job = workflow.jobs.live;

it("schedules both providers daily without cancelling the other on failure", () => {
  expect(workflow.on.schedule[0].cron).toMatch(/^\d+ \d+ \* \* \*$/);
  expect(job.strategy.matrix.provider).toEqual(["supabase", "neon"]);
  expect(job.strategy["fail-fast"]).toBe(false);
  expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
});

it("runs every live database script with only its provider's credentials", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  const commands = Object.keys(scripts)
    .filter((name) => /^test:live:(neon|supabase)/.test(name))
    .map((name) => `npm run ${name}`);
  const steps = job.steps.filter((step: { run?: string }) =>
    step.run?.startsWith("npm run test:live:"),
  );
  expect(steps.map((step: { run: string }) => step.run).sort()).toEqual(
    commands.sort(),
  );
  for (const step of steps) {
    const neon = step.run.startsWith("npm run test:live:neon");
    expect(step.if).toContain(
      `matrix.provider == '${neon ? "neon" : "supabase"}'`,
    );
    expect(step.env).toEqual(
      neon
        ? { DYAD_LIVE_NEON_API_KEY: "${{ secrets.DYAD_LIVE_NEON_API_KEY }}" }
        : {
            SUPABASE_ACCESS_TOKEN: "${{ secrets.SUPABASE_ACCESS_TOKEN }}",
            SUPABASE_ORG_SLUG: "${{ secrets.SUPABASE_ORG_SLUG }}",
          },
    );
  }
});
