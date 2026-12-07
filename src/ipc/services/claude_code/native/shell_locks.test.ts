import { describe, expect, it, vi } from "vitest";
import { createNativeShellLocks, type AcquireShellClaims } from "./shell_locks";

function fakeClaims() {
  const releases: ReturnType<typeof vi.fn>[] = [];
  const acquire = vi.fn<AcquireShellClaims>(async () => {
    const release = vi.fn();
    releases.push(release);
    return release;
  });
  return { acquire, releases };
}

const signal = new AbortController().signal;

describe("native shell locks", () => {
  it("takes run_shell's claims on the app and the turn's worktree", async () => {
    const { acquire } = fakeClaims();
    const locks = createNativeShellLocks(
      { appId: 3, workspaceCoordinationKey: 1_000_000_004 },
      acquire,
    );
    await locks.hold("toolu_1", signal);
    expect(acquire).toHaveBeenCalledWith(
      expect.objectContaining({
        appId: 3,
        workspaceKey: 1_000_000_004,
        appResources: expect.arrayContaining([
          { resource: "repository-ref", mode: "read" },
          "provider",
          "runtime-config",
        ]),
        workspaceResources: expect.arrayContaining(["repository"]),
        refuseWhenRecording: "run shell commands",
      }),
    );
    expect(locks.isHeld("toolu_1")).toBe(true);
  });

  it("releases a command's claims once, when it finishes", async () => {
    const { acquire, releases } = fakeClaims();
    const locks = createNativeShellLocks({ appId: 1 }, acquire);
    await locks.hold("toolu_1", signal);
    await locks.hold("toolu_1", signal);
    expect(acquire).toHaveBeenCalledTimes(1);
    locks.release("toolu_1");
    locks.release("toolu_1");
    expect(releases[0]).toHaveBeenCalledTimes(1);
    expect(locks.isHeld("toolu_1")).toBe(false);
  });

  it("drops claims that arrive after the command already ended", async () => {
    let grant!: (release: () => void) => void;
    const release = vi.fn();
    const locks = createNativeShellLocks({ appId: 1 }, () => {
      return new Promise((resolve) => {
        grant = resolve;
      });
    });
    const holding = locks.hold("toolu_1", signal);
    // The CLI gave up on the call (a hook timeout) and reported its result.
    locks.release("toolu_1");
    grant(release);
    await holding;
    expect(release).toHaveBeenCalledTimes(1);
    expect(locks.isHeld("toolu_1")).toBe(false);
  });

  it("lets go while a person decides, then takes the claims again", async () => {
    const { acquire, releases } = fakeClaims();
    const locks = createNativeShellLocks({ appId: 1 }, acquire);
    await locks.hold("toolu_1", signal);
    locks.pause("toolu_1");
    expect(releases[0]).toHaveBeenCalled();
    await locks.hold("toolu_1", signal);
    expect(locks.isHeld("toolu_1")).toBe(true);
    locks.releaseAll();
    expect(releases[1]).toHaveBeenCalled();
  });

  it("passes on a refusal, such as a recording holding the app", async () => {
    const locks = createNativeShellLocks({ appId: 1 }, async () => {
      throw new Error("A recording is in progress");
    });
    await expect(locks.hold("toolu_1", signal)).rejects.toThrow(/recording/);
    expect(locks.isHeld("toolu_1")).toBe(false);
  });
});
