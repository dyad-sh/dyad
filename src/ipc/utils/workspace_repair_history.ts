import { and, desc, eq, lte } from "drizzle-orm";
import { db } from "@/db";
import { messages } from "@/db/schema";
import { DyadError, DyadErrorKind } from "@/errors/dyad_error";
import {
  isWorkspaceRepairPrompt,
  WORKSPACE_REPAIR_HISTORY_REASON,
} from "@/shared/workspace_repair_turn";

export async function assertCanUndoChatTurn(chatId: number, messageId: number) {
  const prompt = await db.query.messages.findFirst({
    columns: { role: true, content: true, chatTurnIntentId: true },
    where: and(
      eq(messages.chatId, chatId),
      eq(messages.role, "user"),
      lte(messages.id, messageId),
    ),
    orderBy: desc(messages.id),
  });
  if (isWorkspaceRepairPrompt(prompt)) {
    throw new DyadError(
      WORKSPACE_REPAIR_HISTORY_REASON,
      DyadErrorKind.Precondition,
    );
  }
}
