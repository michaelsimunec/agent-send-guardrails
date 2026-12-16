import type { Engine } from "./engine.ts";
import { REASON_TEXT } from "./reasons.ts";
import { latestCustomer } from "./guards/helpers.ts";

/** A tool definition in the common JSON-schema shape. It can only read: no send, no write. */
export const CHECK_DRAFT_TOOL = {
  name: "check_draft",
  description:
    "Checks a reply you are about to propose against the sending rules and says whether it would be held, and why. It does not send anything. Use it to fix a draft before you hand it in.",
  input_schema: {
    type: "object",
    properties: {
      chat_id: { type: "string", description: "The chat the reply is for." },
      text: { type: "string", description: "The reply text." },
    },
    required: ["chat_id", "text"],
    additionalProperties: false,
  },
} as const;

export interface CheckDraftResult {
  ok: boolean;
  reason: string | null;
  explanation: string | null;
}

/** Runs the same checks the engine runs, without writing to the log or the chat. */
export function runCheckDraft(engine: Engine, input: unknown): CheckDraftResult {
  const raw = input as { chat_id?: unknown; text?: unknown } | null;
  if (typeof raw?.chat_id !== "string" || typeof raw.text !== "string") {
    return { ok: false, reason: "guard_error", explanation: REASON_TEXT.guard_error };
  }
  const chat = engine.getChat(raw.chat_id);
  const latest = chat ? latestCustomer(chat) : undefined;
  const reason = engine.dryRun({
    id: chat?.newestDraftId ?? "preview",
    chatId: raw.chat_id,
    text: raw.text,
    answersMessageId: latest?.id ?? "",
  });
  return { ok: reason === null, reason, explanation: reason ? REASON_TEXT[reason] : null };
}
