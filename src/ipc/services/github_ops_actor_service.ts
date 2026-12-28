import {
  GITHUB_OPS_MACHINE_ID,
  githubOpsKey,
  type GithubOpsActorState,
  type GithubOpsWireEvent,
} from "@/github_ops/transport";
import type { GithubOpsIgnoreReason } from "@/github_ops/state";
import { remoteMachineHost } from "./distributed_machine_actor_host";

type GithubOpsActorHost = Pick<
  typeof remoteMachineHost,
  "disposeKey" | "disposeMachine" | "peek"
>;

export interface GithubConflictResolution {
  readonly files: readonly string[];
  isCurrent(): boolean;
  finish(): void;
}

export class GithubOpsActorService {
  constructor(private readonly host: GithubOpsActorHost = remoteMachineHost) {}

  /** Only the chat accepted by the app's active Resolve with AI claim may repair its checkout. */
  getConflictResolution(
    appId: number,
    chatId: number,
  ): GithubConflictResolution | undefined {
    const peek = () =>
      this.host.peek<
        GithubOpsActorState,
        GithubOpsWireEvent,
        GithubOpsIgnoreReason | "stale-operation"
      >(GITHUB_OPS_MACHINE_ID, githubOpsKey(appId));
    const actor = peek();
    if (!actor) return undefined;
    const state = actor.getSnapshot().state;
    if (
      state.type !== "conflicted" ||
      state.resolution !== "resolving" ||
      state.resolutionChatId !== chatId
    )
      return undefined;
    const sink = actor.captureSink({ revisionPolicy: "allow-advance" });
    const isCurrent = () => {
      const current = actor.getSnapshot().state;
      return (
        peek() === actor &&
        current.type === "conflicted" &&
        current.resolution === "resolving" &&
        current.resolutionChatId === chatId
      );
    };
    return {
      files: state.files,
      isCurrent,
      finish: () => {
        if (isCurrent()) {
          sink.send({ type: "CONFLICT_RESOLUTION_FINISHED", chatId });
        }
      },
    };
  }

  disposeApp(appId: number): Promise<void> {
    return this.host.disposeKey(
      GITHUB_OPS_MACHINE_ID,
      githubOpsKey(appId),
      "entity-deletion",
    );
  }

  disposeAllApps(): Promise<void> {
    return this.host.disposeMachine(GITHUB_OPS_MACHINE_ID);
  }
}

export const githubOpsActorService = new GithubOpsActorService();
