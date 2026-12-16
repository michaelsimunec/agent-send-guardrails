import type { NamedGuard } from "../types.ts";
import { chatSwitch, draftPresent, masterSwitch, replyWindow, silencedChat } from "./gate.ts";
import { staleness } from "./staleness.ts";
import { optedOut } from "./stop.ts";
import {
  aiDenial,
  autoReplyRate,
  duplicateText,
  injectionScreen,
  mixedScript,
  lengthCaps,
  repeatInbound,
  unreadableMedia,
} from "./content.ts";
import { contactDetails } from "./contact.ts";
import { linkAllowList } from "./links.ts";

/**
 * The fixed order, first reason wins. Cheap facts about the account and the chat come first, so
 * nothing else runs when sending is off or the draft is stale. Then the customer's opt-out, then
 * safety of the words, then format, then volume across chats, which needs the most history.
 */
export const GUARDS: readonly NamedGuard[] = [
  { name: "master_switch", run: masterSwitch },
  { name: "chat_switch", run: chatSwitch },
  { name: "silenced_chat", run: silencedChat },
  { name: "reply_window", run: replyWindow },
  { name: "staleness", run: staleness },
  { name: "draft_present", run: draftPresent },
  { name: "opt_out", run: optedOut },
  { name: "unreadable_media", run: unreadableMedia },
  { name: "mixed_script", run: mixedScript },
  { name: "injection_screen", run: injectionScreen },
  { name: "ai_denial", run: aiDenial },
  { name: "length_caps", run: lengthCaps },
  { name: "contact_details", run: contactDetails },
  { name: "link_allow_list", run: linkAllowList },
  { name: "repeat_inbound", run: repeatInbound },
  { name: "auto_reply_rate", run: autoReplyRate },
  { name: "duplicate_text", run: duplicateText },
];
