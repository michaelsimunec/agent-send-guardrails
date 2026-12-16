/** Epoch milliseconds. Every clock in this library is a function returning one. */
export type Clock = () => number;
/** A random source returning a number in [0, 1). Seed it in tests. */
export type Random = () => number;

export type MessageKind = "text" | "image" | "video" | "audio";

export interface ChatMessage {
  id: string;
  from: "customer" | "team" | "auto";
  kind: MessageKind;
  text: string;
  at: number;
  /** Text a reader pulled out of an image, if any. It is untrusted like everything else. */
  extractedText?: string;
}

export type Automation = "default" | "on" | "off";

export interface Chat {
  id: string;
  displayName: string;
  messages: ChatMessage[];
  /** Per-chat override set by a person. "default" follows the master switch. */
  automation: Automation;
  /** Set by a stop request. Only a person clears it. */
  silenced: boolean;
  /** When the platform's reply window closes for this chat. */
  windowClosesAt: number;
  /** The id of the newest draft the model wrote for this chat. */
  newestDraftId: string | null;
}

/** What the model hands back: data, never an action. */
export interface Draft {
  id: string;
  chatId: string;
  text: string;
  /** The customer message this draft answers. */
  answersMessageId: string;
}

export const HOLD_REASONS = [
  "guard_error",
  "unknown_chat",
  "master_switch_off",
  "chat_switched_off",
  "chat_silenced",
  "window_closed",
  "empty_draft",
  "opted_out",
  "unreadable_media",
  "mixed_script",
  "prompt_injection",
  "ai_denial",
  "repeat_inbound",
  "auto_reply_rate",
  "message_too_long",
  "too_many_parts",
  "link_not_allowed",
  "contact_details",
  "duplicate_text",
  "daily_chat_cap",
  "new_chat_cap_zero",
] as const;
export type HoldReason = (typeof HOLD_REASONS)[number];

export const SUPERSEDED_REASONS = ["newer_draft", "newer_message", "person_answered"] as const;
export type SupersededReason = (typeof SUPERSEDED_REASONS)[number];

export const WAIT_REASONS = ["hourly_chat_cap", "new_chat_hourly_cap"] as const;
export type WaitReason = (typeof WAIT_REASONS)[number];

/** Anything a guard may return instead of null. */
export type Reason = HoldReason | SupersededReason | WaitReason;

export type Outcome =
  | { kind: "queued"; sendAt: number }
  | { kind: "sent"; at: number }
  | { kind: "waiting"; reason: WaitReason; retryAt: number }
  | { kind: "held"; reason: HoldReason }
  | { kind: "superseded"; reason: SupersededReason }
  | { kind: "refused"; reason: string };

export interface GuardContext {
  chat: Chat;
  now: number;
  config: GuardConfig;
  lists: Lists;
  audit: AuditReader;
  /** The account-wide master switch. */
  masterOn: boolean;
  /** True when the check only reads (the model's check_draft tool). */
  dryRun: boolean;
}

/** A guard returns a typed reason, or null when it has no objection. */
export type Guard = (draft: Draft, ctx: GuardContext) => Reason | null;

export interface NamedGuard {
  name: string;
  run: Guard;
}

export interface Lists {
  stopWhole: string[];
  stopInside: string[];
  injection: string[];
  aiDenial: string[];
  offPlatform: string[];
  allowedLinks: string[];
  topLevelDomains: string[];
  ownHandles: string[];
}

export interface GuardConfig {
  /** Customer messages in a row with identical text before a loop is declared. */
  loopRepeatCount: number;
  /** Automatic replies allowed in the loop window before a person is asked. */
  autoRepliesInLoopWindow: number;
  loopWindowMs: number;
  maxPartChars: number;
  maxParts: number;
  /** Distinct chats that may receive identical text in one UTC day. */
  duplicateTextLimit: number;
  /** How many of the newest customer messages the injection screen reads. */
  injectionLookback: number;
}

export interface PacingConfig {
  delayMinMs: number;
  delayMaxMs: number;
  /** Sends per chat per rolling hour. Over it, the draft waits. */
  chatHourlyCap: number;
  /** Sends per chat per rolling day. Over it, a person decides. */
  chatDailyCap: number;
  /** First replies to new chats per rolling hour, account wide. Zero means none. */
  firstRepliesPerHour: number;
  minGapSameChatMs: number;
  minGapAnyChatMs: number;
  minGapBetweenPartsMs: number;
}

export interface EngineConfig {
  guards: GuardConfig;
  pacing: PacingConfig;
}

export interface AuditEntry {
  id: number;
  actor: string;
  action: string;
  entity: string;
  before: unknown;
  after: unknown;
  at: number;
}

export interface AuditReader {
  all(): readonly AuditEntry[];
}
