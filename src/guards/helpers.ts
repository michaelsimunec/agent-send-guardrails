import type { Chat, ChatMessage } from "../types.ts";

export function customerMessages(chat: Chat): ChatMessage[] {
  return chat.messages.filter((m) => m.from === "customer");
}

export function latestCustomer(chat: Chat): ChatMessage | undefined {
  return customerMessages(chat).at(-1);
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
