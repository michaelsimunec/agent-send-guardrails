import type { Guard } from "../types.ts";
import { latestCustomer } from "./helpers.ts";

/** A draft is only good while the chat still looks the way it did when it was written. */
export const staleness: Guard = (draft, ctx) => {
  const { chat } = ctx;
  if (!ctx.dryRun && chat.newestDraftId !== draft.id) return "newer_draft";
  const answered = chat.messages.find((m) => m.id === draft.answersMessageId && m.from === "customer");
  if (!answered || latestCustomer(chat)?.id !== answered.id) return "newer_message";
  // By position, not time: two messages can share a millisecond.
  for (const m of chat.messages.slice(chat.messages.indexOf(answered) + 1)) {
    if (m.from === "team") return "person_answered";
    if (m.from === "auto") return "newer_draft";
  }
  return null;
};
