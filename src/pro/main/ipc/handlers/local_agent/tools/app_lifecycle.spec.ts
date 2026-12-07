import { beforeEach, describe, expect, it, vi } from "vitest";

import { appRunActorService } from "@/ipc/services/app_run_actor_service";
import { reinstallAndRestartAppTool, restartAppTool } from "./app_lifecycle";
import type { AgentContext } from "./types";

vi.mock("@/ipc/services/app_run_actor_service", () => ({
  appRunActorService: {
    executeExternalLifecycle: vi.fn(),
  },
}));

describe("app lifecycle tools", () => {
  const ctx = {
    appId: 42,
    event: { sender: undefined },
    onXmlStream: vi.fn(),
    onXmlComplete: vi.fn(),
  } as unknown as AgentContext;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(appRunActorService.executeExternalLifecycle).mockResolvedValue(
      undefined,
    );
  });

  it("declares restart as an auto-approved runtime mutation", () => {
    expect(restartAppTool.inputSchema.parse({})).toEqual({});
    expect(restartAppTool.defaultConsent).toBe("always");
    expect(restartAppTool.modifiesState).toBe(true);
    expect(restartAppTool.description).toContain(
      "Do not use after ordinary source/style/asset edits",
    );
  });

  it("restarts the current app without removing dependencies", async () => {
    await expect(restartAppTool.execute({}, ctx)).resolves.toBe(
      "The app restarted successfully.",
    );

    expect(appRunActorService.executeExternalLifecycle).toHaveBeenCalledWith({
      appId: 42,
      operation: "restart",
      abortSignal: undefined,
      timeoutMs: undefined,
    });
    expect(ctx.onXmlStream).toHaveBeenCalledWith(
      '<dyad-status title="Restarting app"></dyad-status>',
    );
    expect(ctx.onXmlComplete).toHaveBeenCalledWith(
      '<dyad-status title="App restarted" state="finished"></dyad-status>',
    );
  });

  it("declares dependency reinstall as an approval-required runtime mutation", () => {
    expect(reinstallAndRestartAppTool.inputSchema.parse({})).toEqual({});
    expect(reinstallAndRestartAppTool.defaultConsent).toBe("ask");
    expect(reinstallAndRestartAppTool.modifiesState).toBe(true);
    expect(reinstallAndRestartAppTool.shouldTrackMutation?.({}, "", ctx)).toBe(
      true,
    );
    expect(reinstallAndRestartAppTool.description).toContain(
      "Never use for ordinary code errors",
    );
    expect(reinstallAndRestartAppTool.description).not.toContain("Rebuild");
  });

  it("reinstalls dependencies and restarts the current app", async () => {
    await expect(reinstallAndRestartAppTool.execute({}, ctx)).resolves.toBe(
      "Dependencies were reinstalled and the app restarted successfully.",
    );

    expect(appRunActorService.executeExternalLifecycle).toHaveBeenCalledWith({
      appId: 42,
      operation: "rebuild",
      abortSignal: undefined,
      timeoutMs: 10 * 60 * 1_000,
    });
    expect(ctx.onXmlStream).toHaveBeenCalledWith(
      '<dyad-status title="Reinstalling dependencies"></dyad-status>',
    );
    expect(ctx.onXmlComplete).toHaveBeenCalledWith(
      '<dyad-status title="Dependencies reinstalled; app restarted" state="finished"></dyad-status>',
    );
  });

  it("restarts and reinstalls an isolated chat's workspace runtime, not the app's", async () => {
    const workspaceRuntimeId = 1_000_000_003;
    const workspaceCtx = {
      ...ctx,
      runtimeAppId: workspaceRuntimeId,
    } as AgentContext;

    await restartAppTool.execute({}, workspaceCtx);
    await reinstallAndRestartAppTool.execute({}, workspaceCtx);

    expect(
      vi
        .mocked(appRunActorService.executeExternalLifecycle)
        .mock.calls.map(([request]) => [request.appId, request.operation]),
    ).toEqual([
      [workspaceRuntimeId, "restart"],
      [workspaceRuntimeId, "rebuild"],
    ]);
  });

  it("does not render a duplicate completed preview", () => {
    expect(restartAppTool.buildXml?.({}, false)).toContain("Restarting app");
    expect(restartAppTool.buildXml?.({}, true)).toBeUndefined();
    expect(reinstallAndRestartAppTool.buildXml?.({}, false)).toContain(
      "Reinstalling dependencies",
    );
    expect(reinstallAndRestartAppTool.buildXml?.({}, true)).toBeUndefined();
  });

  it("does not start a lifecycle mutation after the turn is cancelled", async () => {
    const abortController = new AbortController();
    abortController.abort();
    const cancelledCtx = {
      ...ctx,
      abortSignal: abortController.signal,
    } as AgentContext;

    await expect(restartAppTool.execute({}, cancelledCtx)).rejects.toThrow(
      "cancelled before it started",
    );

    expect(appRunActorService.executeExternalLifecycle).not.toHaveBeenCalled();
    expect(ctx.onXmlStream).not.toHaveBeenCalled();
  });
});
