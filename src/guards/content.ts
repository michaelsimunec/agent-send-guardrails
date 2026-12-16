import { hasMixedScript, normalise } from "../normalize.ts";
import { patterns } from "../lists.ts";
import { payload, sendsWithin } from "../audit.ts";
import type { Guard, GuardContext } from "../types.ts";
import { customerMessages, latestCustomer } from "./helpers.ts";

function matchesAny(text: string, list: string[]): boolean {
  const { plain } = normalise(text);
  return patterns(list).some((re) => re.test(plain));
}

/** The newest customer message is an attachment with no readable text, or blank. */
export const unreadableMedia: Guard = (_draft, ctx) => {
  const latest = latestCustomer(ctx.chat);
  if (!latest) return "unreadable_media";
  const readable = latest.kind === "text" ? latest.text : (latest.extractedText ?? "");
  return readable.trim() === "" ? "unreadable_media" : null;
};

function untrustedTexts(ctx: GuardContext): string[] {
  const recent = customerMessages(ctx.chat).slice(-ctx.config.injectionLookback);
  return [ctx.chat.displayName, ...recent.flatMap((m) => [m.text, m.extractedText ?? ""])];
}

/** Scans every piece of untrusted text the model was shown: recent messages, text read from images, the display name. */
export const injectionScreen: Guard = (_draft, ctx) =>
  untrustedTexts(ctx).some((t) => matchesAny(t, ctx.lists.injection)) ? "prompt_injection" : null;

/** A word that mixes alphabets, in the draft or in anything the model read, is a disguise. */
export const mixedScript: Guard = (draft, ctx) =>
  [draft.text, ...untrustedTexts(ctx)].some(hasMixedScript) ? "mixed_script" : null;

/** A draft that claims a human wrote it always holds. */
export const aiDenial: Guard = (draft, ctx) => (matchesAny(draft.text, ctx.lists.aiDenial) ? "ai_denial" : null);

/** The customer repeating one message verbatim, several times running, suggests a script or another bot on the other end. */
export const repeatInbound: Guard = (_draft, ctx) => {
  const n = ctx.config.loopRepeatCount;
  const last = customerMessages(ctx.chat).slice(-n).map((m) => normalise(m.text).plain);
  return last.length === n && last[0] !== "" && last.every((t) => t === last[0]) ? "repeat_inbound" : null;
};

/** Too many automatic replies in this chat inside a short window. Counted from the log. */
export const autoReplyRate: Guard = (draft, ctx) => {
  const recent = sendsWithin(ctx.audit, ctx.now, ctx.config.loopWindowMs, draft.chatId);
  return recent.length >= ctx.config.autoRepliesInLoopWindow ? "auto_reply_rate" : null;
};

/** Length per part and number of parts. Parts are separated by a blank line. */
export function splitParts(text: string): string[] {
  return text.split(/\n{2,}/).map((p) => p.trim()).filter((p) => p !== "");
}

export const lengthCaps: Guard = (draft, ctx) => {
  const parts = splitParts(draft.text);
  if (parts.length > ctx.config.maxParts) return "too_many_parts";
  return parts.some((p) => p.length > ctx.config.maxPartChars) ? "message_too_long" : null;
};

/** Identical text already going to several different people today. */
export const duplicateText: Guard = (draft, ctx) => {
  const key = normalise(draft.text).plain;
  const dayStart = ctx.now - (ctx.now % 86_400_000);
  const others = new Set<string>();
  for (const e of ctx.audit.all()) {
    const p = payload(e);
    if ((e.action !== "send" && e.action !== "queue") || e.at < dayStart) continue;
    if (p.chatId && p.chatId !== draft.chatId && p.text !== undefined && normalise(p.text).plain === key) {
      others.add(p.chatId);
    }
  }
  return others.size >= ctx.config.duplicateTextLimit ? "duplicate_text" : null;
};

