import { payload, pendingQueue } from "./audit.ts";
import type { Draft, GuardContext, HoldReason, PacingConfig, Random, WaitReason } from "./types.ts";
import { draftEntity } from "./audit.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export type CapResult = { reason: HoldReason | WaitReason; retryAt?: number } | null;

/** Moments this chat (or the whole account) is using up: sends so far and queued sends still to come. */
function slots(ctx: GuardContext, ownEntity: string): { at: number; chatId: string; isNew: boolean }[] {
  const used: { at: number; chatId: string; isNew: boolean }[] = [];
  for (const e of ctx.audit.all()) {
    if (e.action === "send") used.push({ at: e.at, chatId: payload(e).chatId ?? "", isNew: payload(e).isNewChat === true });
  }
  for (const e of pendingQueue(ctx.audit)) {
    if (e.entity === ownEntity) continue;
    used.push({ at: payload(e).sendAt ?? e.at, chatId: payload(e).chatId ?? "", isNew: payload(e).isNewChat === true });
  }
  return used;
}

/**
 * The caps, counted from the audit log. Over the hourly cap a draft waits; over the daily cap
 * a person decides. The new-chat cap is account wide and never blocks a chat already talking.
 */
export function checkCaps(draft: Draft, ctx: GuardContext, pacing: PacingConfig): CapResult {
  const own = draftEntity(draft.id);
  const all = slots(ctx, own);
  const mine = all.filter((s) => s.chatId === draft.chatId);

  const day = mine.filter((s) => s.at > ctx.now - DAY);
  if (day.length >= pacing.chatDailyCap) return { reason: "daily_chat_cap" };

  const hour = mine.filter((s) => s.at > ctx.now - HOUR);
  if (hour.length >= pacing.chatHourlyCap) {
    const oldest = Math.min(...hour.map((s) => s.at));
    return { reason: "hourly_chat_cap", retryAt: oldest + HOUR };
  }

  if (mine.length === 0) {
    if (pacing.firstRepliesPerHour <= 0) return { reason: "new_chat_cap_zero" };
    const firsts = all.filter((s) => s.isNew && s.at > ctx.now - HOUR);
    if (firsts.length >= pacing.firstRepliesPerHour) {
      return { reason: "new_chat_hourly_cap", retryAt: Math.min(...firsts.map((s) => s.at)) + HOUR };
    }
  }
  return null;
}

/** True when this chat has never been answered, by a send or a queued send. */
export function isNewChat(draft: Draft, ctx: GuardContext): boolean {
  return !slots(ctx, draftEntity(draft.id)).some((s) => s.chatId === draft.chatId);
}

/** A random delay inside the range, pushed later if a minimum gap would otherwise be broken. */
export function pickSendAt(draft: Draft, ctx: GuardContext, pacing: PacingConfig, random: Random): number {
  const all = slots(ctx, draftEntity(draft.id));
  const lastIn = (list: { at: number }[]) => list.reduce((m, s) => Math.max(m, s.at), -Infinity);
  const delay = pacing.delayMinMs + random() * (pacing.delayMaxMs - pacing.delayMinMs);
  return Math.ceil(
    Math.max(
      ctx.now + delay,
      lastIn(all.filter((s) => s.chatId === draft.chatId)) + pacing.minGapSameChatMs,
      lastIn(all) + pacing.minGapAnyChatMs,
    ),
  );
}

/** When each part of a multi-part reply goes out, relative to the first. */
export function partOffsets(parts: number, pacing: PacingConfig): number[] {
  return Array.from({ length: parts }, (_, i) => i * pacing.minGapBetweenPartsMs);
}
