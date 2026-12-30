import { describe, expect, it } from "vitest";
import { constructClaudeCodeNativePrompt } from "@/prompts/local_agent_prompt";
import { withNativeToolNames } from "@/prompts/system_prompt";

const prompt = (
  options: Parameters<typeof constructClaudeCodeNativePrompt>[2] = {},
) => constructClaudeCodeNativePrompt("Use Tailwind.", "THEME", options);

describe("native Claude Code prompt", () => {
  it("follows Dyad's development workflow with Claude Code's tools", () => {
    const text = prompt();
    expect(text).toContain("<development_workflow>");
    expect(text).toContain("**Clarify (when needed):**");
    expect(text).toContain("`planning_questionnaire`");
    expect(text).toContain("Use your built-in tools (Read, Edit, Write, Bash");
    expect(text).toContain("use `run_type_checks` to verify");
    // Not Dyad's file tools, which a native turn does not offer.
    expect(text).not.toContain("`search_replace`");
    expect(text).not.toContain("`write_file`");
    expect(text).toContain("Use Tailwind.");
    expect(text.endsWith("THEME")).toBe(true);
  });

  it("names the jobs that must go through Dyad's tools", () => {
    const text = prompt();
    for (const tool of [
      "add_dependency",
      "execute_sql",
      "restart_app",
      "read_logs",
      "run_type_checks",
    ])
      expect(text).toContain(`\`${tool}\``);
    expect(text).toContain("supply-chain attacks");
    expect(text).toMatch(/deploys changed files under `supabase\/functions\/`/);
  });

  it("asks for run_pre_commit and run_build only when they are available", () => {
    expect(prompt()).not.toContain("`run_pre_commit`");
    expect(prompt()).not.toContain("`run_build`");
    expect(prompt({ preCommitHookAvailable: true })).toContain(
      "call `run_pre_commit`",
    );
    expect(prompt({ runBuildToolAvailable: true })).toContain("`run_build`");
  });

  it("uses the app blueprint step when the blueprint flow is on", () => {
    const text = prompt({ enableAppBlueprint: true });
    expect(text).not.toContain("**Clarify (when needed):**");
    expect(text).toContain('<app_blueprint mode="required">');
    expect(text).toContain("write_app_blueprint");
  });

  it("writes tests with Claude Code's own tools", () => {
    const text = prompt({ testingEnabled: true });
    expect(text).toContain("Write it with your Write tool");
    expect(text).toContain("`run_tests`");
    expect(text).not.toContain("`read_file`");
    expect(text).not.toContain("`write_file`");
    // `grep` there is run_tests' argument, not the search tool.
    expect(text).toContain("narrow the run with `grep`");
    expect(text).not.toContain("your Read tool the specs");
  });

  it("keeps $ sequences in AI_RULES.md literal", () => {
    expect(
      constructClaudeCodeNativePrompt("Cost: $' and $&", undefined, {}),
    ).toContain("Cost: $' and $&");
  });
});

describe("withNativeToolNames", () => {
  it("maps Dyad file tools to Claude Code built-ins and keeps Dyad-only tools", () => {
    expect(
      withNativeToolNames(
        "Write it with the `write_file` tool, then `read_file` and `list_files`; edit with `write_file` / `search_replace`; filter with `grep`; run `run_tests`.",
      ),
    ).toBe(
      "Write it with your Write tool, then your Read tool and your Glob tool; edit with your Write tool / your Edit tool; filter with `grep`; run `run_tests`.",
    );
  });
});
