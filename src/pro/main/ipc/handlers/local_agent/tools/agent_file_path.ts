import path from "node:path";
import {
  assertMutationPathAllowed,
  prepareDeletePath,
  safeJoin,
} from "@/ipc/utils/path_utils";
import { assertDyadInternalAccessAllowed } from "./resolve_app_context";
import type { AgentContext } from "./types";

/** Repair prompts name every conflict relative to the nested app folder. */
export function resolveAgentFilePath(
  ctx: Pick<AgentContext, "appPath" | "repairRepositoryPath">,
  filePath: string,
) {
  const root = ctx.repairRepositoryPath;
  if (root) {
    const fullPath = safeJoin(root, path.relative(root, ctx.appPath), filePath);
    const fromApp = path.relative(ctx.appPath, fullPath);
    if (fromApp === ".." || fromApp.startsWith(`..${path.sep}`)) {
      return { root, relativePath: path.relative(root, fullPath) };
    }
  }
  return { root: ctx.appPath, relativePath: filePath };
}

export async function prepareAgentFileMutation(
  ctx: AgentContext,
  filePath: string,
  operation: "write" | "delete",
) {
  const { root, relativePath } = resolveAgentFilePath(ctx, filePath);
  const target =
    operation === "delete"
      ? await prepareDeletePath(root, relativePath)
      : await prepareWritePath(root, relativePath);
  // Git metadata is never edited through file tools, as read tools already
  // refuse it. In an isolated chat workspace the root's .git is a file that
  // controls which repository Git operates on.
  for (const name of [relativePath, target.relativePath]) {
    assertDyadInternalAccessAllowed({
      targetAppPath: root,
      fullFilePath: safeJoin(root, name),
      appName: undefined,
    });
  }
  return { ...target, root, inApp: root === ctx.appPath };
}

async function prepareWritePath(root: string, filePath: string) {
  const relativePath = await assertMutationPathAllowed({
    appPath: root,
    relativePath: filePath,
  });
  return { relativePath, fullPath: safeJoin(root, relativePath) };
}
