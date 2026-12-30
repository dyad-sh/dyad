import { describe, it, expect } from "vitest";
import {
  constructBuildAgentPrompt,
  constructLocalAgentPrompt,
  SUGGESTED_PROMPTS_GUIDANCE,
} from "@/prompts/local_agent_prompt";
import {
  SUPABASE_AUTH_REDIRECT_RULE,
  SUPABASE_DISCONNECTED_SYSTEM_PROMPT,
  SUPABASE_EDGE_FUNCTION_JWT_RULE,
  SUPABASE_GRANTS_AND_RLS_RULE,
  SUPABASE_ROOT_NO_MANUAL_MIGRATIONS_RULE,
  SUPABASE_ROOT_RLS_RULE,
  SUPABASE_SERVICE_ROLE_BROWSER_RULE,
} from "@/prompts/supabase_prompt";
import {
  NEON_DISCONNECTED_SYSTEM_PROMPT,
  NEON_NO_BROWSER_DATABASE_URL_RULE,
  NEON_NO_BROWSER_SERVERLESS_RULE,
  NEON_NO_CUSTOM_AUTH_RULE,
  NEON_RLS_REQUIRES_JWT_RULE,
} from "@/prompts/neon_prompt";

const expectGitContextGuidance = (prompt: string) => {
  expect(prompt).toContain("<git_context>");
  expect(prompt).toContain("Dyad may add Git provenance to a user message");
  expect(prompt).toContain(
    "identifies the app state at the start of that turn",
  );
  expect(prompt).toContain(
    "use the provided commit hash with Git inspection tools",
  );
  expect(prompt).not.toContain("<dyad-git-context>");
};

const expectBuildGitContextGuidance = (prompt: string) => {
  expect(prompt).toContain("<git_context>");
  expect(prompt).toContain("Dyad may add Git provenance to a user message");
  expect(prompt).toContain(
    "identifies the app state at the start of that turn",
  );
  expect(prompt).not.toContain("Git inspection tools");
  expect(prompt).not.toContain("<dyad-git-context>");
};

describe("local_agent_prompt", () => {
  it("keeps Supabase safety invariants in the disconnected root prompt", () => {
    expect(SUPABASE_DISCONNECTED_SYSTEM_PROMPT).toContain(
      SUPABASE_SERVICE_ROLE_BROWSER_RULE,
    );
    expect(SUPABASE_DISCONNECTED_SYSTEM_PROMPT).toContain(
      SUPABASE_AUTH_REDIRECT_RULE,
    );
    expect(SUPABASE_DISCONNECTED_SYSTEM_PROMPT).toContain(
      SUPABASE_EDGE_FUNCTION_JWT_RULE,
    );
    expect(SUPABASE_DISCONNECTED_SYSTEM_PROMPT).toContain(
      SUPABASE_GRANTS_AND_RLS_RULE,
    );
    expect(SUPABASE_DISCONNECTED_SYSTEM_PROMPT).toContain(
      SUPABASE_ROOT_RLS_RULE,
    );
    expect(SUPABASE_DISCONNECTED_SYSTEM_PROMPT).toContain(
      SUPABASE_ROOT_NO_MANUAL_MIGRATIONS_RULE,
    );
    expect(SUPABASE_DISCONNECTED_SYSTEM_PROMPT).not.toContain(
      "Report required schema or SQL changes to the root Agent",
    );
  });

  it("keeps Neon safety invariants in the disconnected root prompt", () => {
    expect(NEON_DISCONNECTED_SYSTEM_PROMPT).toContain(NEON_NO_CUSTOM_AUTH_RULE);
    expect(NEON_DISCONNECTED_SYSTEM_PROMPT).toContain(
      NEON_RLS_REQUIRES_JWT_RULE,
    );
    expect(NEON_DISCONNECTED_SYSTEM_PROMPT).toContain(
      NEON_NO_BROWSER_DATABASE_URL_RULE,
    );
    expect(NEON_DISCONNECTED_SYSTEM_PROMPT).toContain(
      NEON_NO_BROWSER_SERVERLESS_RULE,
    );
    expect(NEON_DISCONNECTED_SYSTEM_PROMPT).toContain("reconnect Neon");
    expect(NEON_DISCONNECTED_SYSTEM_PROMPT).toContain(
      "email-verification setting is unknown",
    );
    expect(NEON_DISCONNECTED_SYSTEM_PROMPT).toContain(
      "Do not change authentication or sign-up behavior",
    );
  });

  it("agent mode system prompt", () => {
    const prompt = constructLocalAgentPrompt(undefined);
    expect(prompt).toMatchSnapshot();
    expectGitContextGuidance(prompt);
    expect(prompt).toContain(
      "Use `grep` and `code_search` when the relevant files are not reasonably clear",
    );
    expect(prompt).not.toContain("search tools extensively");
    expect(prompt).toContain(
      "Add targeted runtime logs only when runtime evidence is needed",
    );
    expect(prompt).toContain("<app_lifecycle>");
    expect(prompt).toContain(
      "Rely on hot reload for ordinary source, styling, and asset edits",
    );
    expect(prompt).toContain(
      "Reinstalling dependencies already includes a restart, so never call both lifecycle tools for the same reason",
    );
    expect(prompt).not.toContain(
      '<dyad-command type="restart"></dyad-command>',
    );
    expect(prompt).not.toContain(
      '<dyad-command type="rebuild"></dyad-command>',
    );
    expect(prompt).toContain('<dyad-command type="refresh"></dyad-command>');
    expect(prompt).toContain(
      "selecting **Clear Cache** to clear cookies, local storage, service workers, and cached data",
    );
    expect(prompt).toContain("this may sign them out of other app previews");
  });

  it("agent mode system prompt with code explorer available", () => {
    const prompt = constructLocalAgentPrompt(undefined, undefined, {
      codeExplorerAvailable: true,
    });
    expect(prompt).toMatchSnapshot();
    expect(prompt).toContain('Use `spawn_agent` with persona="explorer"');
    expect(prompt).toContain(
      "when the relevant files are not reasonably clear",
    );
    expect(prompt).toContain("Treat the Explorer report as a starting map");
    expect(prompt).toContain(
      "Explorer spawning waits until its report is ready",
    );
    expect(prompt).toContain(
      "Do not spawn duplicate Explorers for the same investigation",
    );
    expect(prompt).toContain(
      "Validate an Explorer report's exact edit targets",
    );
    expect(prompt).not.toContain("Use `grep` and `code_search`");
    expect(prompt).not.toContain(
      "`list_files`, `code_search`, and `read_file`",
    );
  });

  it("uses direct search guidance when Explorer is unavailable", () => {
    const prompt = constructLocalAgentPrompt(undefined, undefined, {
      codeExplorerAvailable: false,
    });

    expect(prompt).not.toContain('spawn_agent` with persona="explorer"');
    expect(prompt).toContain("Use `grep` and `code_search`");
  });

  it("agent mode system prompt (vite framework includes Nitro nudge)", () => {
    const prompt = constructLocalAgentPrompt(undefined, undefined, {
      frameworkType: "vite",
    });
    expect(prompt).toMatchSnapshot();
  });

  it("agent mode system prompt (vite + supabase suppresses Nitro nudge)", () => {
    const prompt = constructLocalAgentPrompt(undefined, undefined, {
      frameworkType: "vite",
      hasSupabaseProject: true,
    });
    expect(prompt).not.toContain("<server_layer>");
    expect(prompt).not.toContain("enable_nitro");
  });

  it("agent mode system prompt with app blueprint enabled", () => {
    const prompt = constructLocalAgentPrompt(undefined, undefined, {
      enableAppBlueprint: true,
    });
    expect(prompt).toMatchSnapshot();
    expect(prompt).toContain('<app_blueprint mode="required">');
    expect(prompt).toContain("Required App Blueprint Gate");
    expect(prompt).toContain(
      "Blueprint mode is enabled for this turn. Dyad has already determined",
    );
    expect(prompt).toContain("write_app_blueprint");
    expect(prompt).toContain("planning_questionnaire");
    expect(prompt).toContain("Ask 1-5 focused questions (usually 2-3)");
    expect(prompt).toContain(
      "Every radio or checkbox question must have 1-3 options",
    );
    expect(prompt).toContain(
      "It must successfully return the user's answers before you continue",
    );
    expect(prompt).toContain(
      "user-facing product requirements and high-level architectural needs",
    );
    expect(prompt).toContain("whether the app needs user accounts");
    expect(prompt).toContain(
      "whether it needs a database to store persistent app data",
    );
    expect(prompt).toContain(
      "Do not ask the user to choose implementation details such as frameworks, libraries, hosting platforms, database providers, authentication providers, or other technology-specific options",
    );
    expect(prompt).not.toContain("**Clarify (when needed):**");
    expect(prompt).not.toContain("**Implement:**");
  });

  it("basic agent mode system prompt with app blueprint enabled", () => {
    const prompt = constructLocalAgentPrompt(undefined, undefined, {
      basicAgentMode: true,
      enableAppBlueprint: true,
    });
    expect(prompt).toMatchSnapshot();
    expect(prompt).toContain('<app_blueprint mode="required">');
    expect(prompt).toContain("Required App Blueprint Gate");
    expectGitContextGuidance(prompt);
  });

  it("basic agent mode system prompt (vite framework includes Nitro nudge)", () => {
    const prompt = constructLocalAgentPrompt(undefined, undefined, {
      basicAgentMode: true,
      frameworkType: "vite",
    });
    expect(prompt).toMatchSnapshot();
  });

  it("agent mode omits test-writing guidance when testing is disabled", () => {
    const prompt = constructLocalAgentPrompt(undefined);
    expect(prompt).not.toContain("# Writing end-to-end tests");
  });

  it("agent mode includes test-writing guidance when testing is enabled", () => {
    const prompt = constructLocalAgentPrompt(undefined, undefined, {
      testingEnabled: true,
    });
    expect(prompt).toContain("# Writing end-to-end tests");
    expect(prompt).toContain(
      'testFiles: ["e2e-tests/signup.spec.ts", "e2e-tests/checkout.spec.ts"]',
    );
    expect(prompt).toContain(
      "unique default account per case and retry, including across files",
    );
    expect(prompt).toContain("Seed each case independently");
    expect(prompt).not.toContain("no reset between files");
    expect(prompt).toContain("no part of the batch runs");
    expect(prompt).toContain("10-minute execution deadline");
    expect(prompt).toContain("tripled for per-test database isolation");
    expect(prompt).not.toContain("one spec per call");
    expect(prompt).not.toContain("run_tests({ testFile:");
  });

  it("basic agent mode gates test-writing guidance on testingEnabled", () => {
    const disabled = constructLocalAgentPrompt(undefined, undefined, {
      basicAgentMode: true,
    });
    expect(disabled).not.toContain("# Writing end-to-end tests");

    const enabled = constructLocalAgentPrompt(undefined, undefined, {
      basicAgentMode: true,
      testingEnabled: true,
    });
    expect(enabled).toContain("# Writing end-to-end tests");
  });

  it.each(["root", "basic"] as const)(
    "%s inspects Supabase auth requirements before choosing test-user setup",
    (audience) => {
      const prompt = constructLocalAgentPrompt(undefined, undefined, {
        basicAgentMode: audience === "basic",
        testingEnabled: true,
      });

      const inspect = prompt.indexOf(
        "FIRST inspect the database and the app's signup code",
      );
      const choose = prompt.indexOf(
        "If a single default user satisfies those requirements",
      );
      expect(inspect).toBeGreaterThan(-1);
      expect(choose).toBeGreaterThan(inspect);
      expect(prompt).toContain("relevant triggers and functions");
      expect(prompt).toContain("foreign keys, defaults, and RLS policies");
      expect(prompt).toContain('guide="custom-supabase-test-fixtures"');
      expect(prompt).not.toContain("supabase.auth.admin.createUser");
      expect(prompt).not.toContain("must succeed before custom setup can run");
      expect(prompt).not.toContain(
        "You do NOT need to write any setup/teardown code",
      );
    },
  );

  it("gates pre-commit workflow guidance on hook availability", () => {
    const unavailable = constructLocalAgentPrompt(undefined);
    expect(unavailable).not.toContain("call `run_pre_commit`");

    for (const basicAgentMode of [false, true]) {
      const available = constructLocalAgentPrompt(undefined, undefined, {
        basicAgentMode,
        preCommitHookAvailable: true,
      });
      expect(available).toContain(
        "After finishing file edits and the other relevant verification, call `run_pre_commit`",
      );
    }
  });

  it("ask mode system prompt", () => {
    const prompt = constructLocalAgentPrompt(undefined, undefined, {
      readOnly: true,
    });
    expect(prompt).toMatchSnapshot();
    expectGitContextGuidance(prompt);
    expect(prompt).not.toContain("<app_lifecycle>");
    expect(prompt).not.toContain("restart_app");
    expect(prompt).not.toContain("reinstall_and_restart_app");
  });

  it("omits lifecycle tools that are unavailable", () => {
    const prompt = constructLocalAgentPrompt(undefined, undefined, {
      restartAppToolAvailable: false,
      reinstallAndRestartAppToolAvailable: false,
    });

    expect(prompt).not.toContain("<app_lifecycle>");
    expect(prompt).not.toContain("restart_app");
    expect(prompt).not.toContain("reinstall_and_restart_app");
  });

  it("includes lifecycle guidance in the Build prompt", () => {
    const prompt = constructBuildAgentPrompt(undefined);

    expect(prompt).toContain("<app_lifecycle>");
    expect(prompt).toContain("restart_app");
    expect(prompt).toContain("reinstall_and_restart_app");
  });

  it("omits production-build guidance when run_build is unavailable", () => {
    const prompt = constructLocalAgentPrompt(undefined, undefined, {
      runBuildToolAvailable: false,
    });

    expect(prompt).not.toContain("`run_build`");
  });

  it("only orders run_build after verification tools available in the turn", () => {
    const withoutOptionalVerification = constructLocalAgentPrompt(
      undefined,
      undefined,
      {
        testingEnabled: false,
        preCommitHookAvailable: false,
      },
    );
    const withOptionalVerification = constructLocalAgentPrompt(
      undefined,
      undefined,
      {
        testingEnabled: true,
        preCommitHookAvailable: true,
      },
    );

    expect(withoutOptionalVerification).toContain(
      "Run it only after edits and type checks are complete.",
    );
    expect(withoutOptionalVerification).not.toContain("`run_pre_commit`");
    expect(withOptionalVerification).toContain(
      "Run it only after edits, type checks, targeted tests, and `run_pre_commit` are complete.",
    );
  });

  it("agent mode system prompt with app blueprint disabled", () => {
    const prompt = constructLocalAgentPrompt(undefined, undefined, {
      enableAppBlueprint: false,
    });
    expect(prompt).toMatchSnapshot();
    expect(prompt).not.toContain('<app_blueprint mode="required">');
    expect(prompt).not.toContain("Required App Blueprint Gate");
    expect(prompt).not.toContain("write_app_blueprint");
    expect(prompt).toContain("1. **Understand:**");
    expect(prompt).toContain(
      "plan based on the understanding and clarification steps",
    );
  });

  it("basic agent mode system prompt with app blueprint disabled", () => {
    const prompt = constructLocalAgentPrompt(undefined, undefined, {
      basicAgentMode: true,
      enableAppBlueprint: false,
    });
    expect(prompt).toMatchSnapshot();
    expect(prompt).not.toContain('<app_blueprint mode="required">');
    expect(prompt).not.toContain("Required App Blueprint Gate");
    expect(prompt).not.toContain("write_app_blueprint");
    expect(prompt).toContain("1. **Understand:**");
    expect(prompt).toContain(
      "plan based on the understanding and clarification steps",
    );
  });

  it("updates an existing unapproved blueprint without repeating the questionnaire", () => {
    const prompt = constructLocalAgentPrompt(undefined, undefined, {
      enableAppBlueprint: true,
      hasAppBlueprint: true,
      appBlueprint: {
        appName: "Card-edited name",
        userPrompt: "Build an app",
        attachments: [],
        templateId: "react",
        themeId: "default",
        designDirection: "Card-edited direction",
        primaryColor: "#2563EB",
        visuals: [],
      },
    });

    expect(prompt).toContain("an unapproved blueprint already exists");
    expect(prompt).toContain("update the blueprint directly");
    expect(prompt).toContain("Card-edited name");
    expect(prompt).toContain("Card-edited direction");
    expect(prompt).toContain("including edits made in the blueprint card");
    expect(prompt).toContain(
      "Do not repeat it merely to update an existing unapproved blueprint",
    );
    expect(prompt).not.toContain(
      "You MUST call this tool even when the initial request seems concrete",
    );
  });

  it("preserves reserved prompt markers inside blueprint data", () => {
    const prompt = constructLocalAgentPrompt("# Actual app rules", undefined, {
      enableAppBlueprint: true,
      hasAppBlueprint: true,
      appBlueprint: {
        appName: "Marker test",
        userPrompt: "Keep [[AI_RULES]] and [[SERVER_LAYER]] as data",
        attachments: [],
        templateId: "react",
        themeId: "default",
        designDirection: "Literal [[AI_RULES]] marker",
        primaryColor: "#2563EB",
        visuals: [],
      },
    });

    expect(prompt).toContain(
      "Keep \\u005b\\u005bAI_RULES\\u005d\\u005d and \\u005b\\u005bSERVER_LAYER\\u005d\\u005d as data",
    );
    expect(prompt).toContain("# Actual app rules");
    expect(prompt).not.toContain("[[AI_RULES]]");
    expect(prompt).not.toContain("[[SERVER_LAYER]]");
  });

  it("does not repeat a completed initial blueprint questionnaire", () => {
    const prompt = constructLocalAgentPrompt(undefined, undefined, {
      enableAppBlueprint: true,
      appBlueprintQuestionnaireCompleted: true,
      planningQuestionnaireAvailable: false,
    });

    expect(prompt).toContain("initial questionnaire was already completed");
    expect(prompt).toContain("questionnaire answers already recorded");
    expect(prompt).toContain("Do not call `planning_questionnaire` again");
    expect(prompt).not.toContain(
      "You MUST call this tool even when the initial request seems concrete",
    );
  });

  it("surfaces an actionable recovery when the initial questionnaire is disabled", () => {
    const prompt = constructLocalAgentPrompt(undefined, undefined, {
      enableAppBlueprint: true,
      planningQuestionnaireAvailable: false,
    });

    expect(prompt).toContain('state="questionnaire-disabled"');
    expect(prompt).toContain("Settings → Build and Agent Permissions");
    expect(prompt).toContain(
      "set `planning_questionnaire` to Ask or Always allow",
    );
    expect(prompt).toContain("Do not call `write_app_blueprint`");
  });
});

describe("build agent prompt", () => {
  it("describes the curated agentic workflow without excluded tools", () => {
    const prompt = constructBuildAgentPrompt(undefined, undefined, {
      frameworkType: "vite",
      enableAppBlueprint: true,
    });

    expect(prompt).toMatchSnapshot();
    expect(prompt).toContain("<tool_calling>");
    expect(prompt).toContain("`grep` and `list_files`");
    expect(prompt).toContain("`planning_questionnaire`");
    expect(prompt).toContain("write_app_blueprint");
    expectBuildGitContextGuidance(prompt);
    expect(prompt).toContain("Required App Blueprint Gate");
    expect(prompt).not.toContain("**Implement:**");
    for (const unavailableTool of [
      "spawn_agent",
      "web_search",
      "read_logs",
      "run_build",
      "run_type_checks",
      "run_tests",
      "run_pre_commit",
      "execute_sandbox_script",
      "search_chats",
      "generate_image",
    ]) {
      expect(prompt).not.toContain(unavailableTool);
    }
  });

  it("uses the normal Build workflow when app blueprint is disabled", () => {
    const prompt = constructBuildAgentPrompt(undefined, undefined, {
      enableAppBlueprint: false,
    });

    expect(prompt).not.toContain("Required App Blueprint Gate");
    expect(prompt).not.toContain('<app_blueprint mode="required">');
    expect(prompt).toContain("**Clarify (when needed):**");
    expect(prompt).toContain("**Implement:**");
  });
});

describe("suggested follow-up prompts guidance", () => {
  it("is included for writable Pro, Basic, and Build prompts when enabled", () => {
    expect(
      constructLocalAgentPrompt(undefined, undefined, {
        suggestedPromptsEnabled: true,
      }),
    ).toContain(SUGGESTED_PROMPTS_GUIDANCE);
    expect(
      constructLocalAgentPrompt(undefined, undefined, {
        basicAgentMode: true,
        suggestedPromptsEnabled: true,
      }),
    ).toContain(SUGGESTED_PROMPTS_GUIDANCE);
    expect(
      constructBuildAgentPrompt(undefined, undefined, {
        suggestedPromptsEnabled: true,
      }),
    ).toContain(SUGGESTED_PROMPTS_GUIDANCE);
  });

  it("is omitted when the setting is unset", () => {
    expect(constructLocalAgentPrompt(undefined)).not.toContain(
      "dyad-suggested-prompts",
    );
    expect(
      constructLocalAgentPrompt(undefined, undefined, { basicAgentMode: true }),
    ).not.toContain("dyad-suggested-prompts");
    expect(constructBuildAgentPrompt(undefined)).not.toContain(
      "dyad-suggested-prompts",
    );
  });

  it("is omitted when the user setting turns it off", () => {
    expect(
      constructLocalAgentPrompt(undefined, undefined, {
        suggestedPromptsEnabled: false,
      }),
    ).not.toContain("dyad-suggested-prompts");
    expect(
      constructLocalAgentPrompt(undefined, undefined, {
        basicAgentMode: true,
        suggestedPromptsEnabled: false,
      }),
    ).not.toContain("dyad-suggested-prompts");
    expect(
      constructBuildAgentPrompt(undefined, undefined, {
        suggestedPromptsEnabled: false,
      }),
    ).not.toContain("dyad-suggested-prompts");
  });

  it("is omitted from read-only prompts", () => {
    expect(
      constructLocalAgentPrompt(undefined, undefined, {
        readOnly: true,
        suggestedPromptsEnabled: true,
      }),
    ).not.toContain("dyad-suggested-prompts");
  });
});
