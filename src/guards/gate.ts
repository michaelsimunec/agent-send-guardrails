import type { Guard } from "../types.ts";

/** Gate checks: is automation allowed to talk in this chat at all. */

export const masterSwitch: Guard = (_draft, ctx) => (ctx.masterOn ? null : "master_switch_off");

export const chatSwitch: Guard = (_draft, ctx) => (ctx.chat.automation === "off" ? "chat_switched_off" : null);

export const silencedChat: Guard = (_draft, ctx) => (ctx.chat.silenced ? "chat_silenced" : null);

export const replyWindow: Guard = (_draft, ctx) => (ctx.now >= ctx.chat.windowClosesAt ? "window_closed" : null);

const PLACEHOLDER = /\{\{.*?\}\}|\[\[.*?\]\]|<[A-Z_]{3,}>/;

export const draftPresent: Guard = (draft) =>
  draft.text.trim() === "" || PLACEHOLDER.test(draft.text) ? "empty_draft" : null;
