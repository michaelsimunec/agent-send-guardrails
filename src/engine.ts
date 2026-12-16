import { chatEntity, draftEntity, MemoryAuditStore, payload, pendingQueue, pendingWaiting, type AuditStore } from "./audit.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { BudgetRefusedError, type CostGovernor } from "./governor.ts";
import { GUARDS } from "./guards/index.ts";
import { latestCustomer } from "./guards/helpers.ts";
import { splitParts } from "./guards/content.ts";
import { isStopRequest } from "./guards/stop.ts";
import { DEFAULT_LISTS } from "./lists.ts";
import { checkCaps, isNewChat, partOffsets, pickSendAt } from "./pacing.ts";
import { isHold, isSuperseded, isWait, runGuards } from "./pipeline.ts";
import type {
  Automation, AuditEntry, Chat, ChatMessage, Clock, Draft, EngineConfig, GuardContext, Lists, NamedGuard, Outcome, Random, Reason,
} from "./types.ts";

export interface EngineOptions {
  clock: Clock;
  random: Random;
  config?: EngineConfig;
  lists?: Lists;
  /** Defaults to the shipped order. Pass a shortened list to test one guard switched off. */
  guards?: readonly NamedGuard[];
  audit?: AuditStore;
  /** Called for each reply that goes out. This is the only place a message leaves the library. */
  onSend?: (chat: Chat, parts: string[], offsetsMs: number[]) => void;
  /** Starts off. Nothing is sent until a person switches the account on. */
  masterOn?: boolean;
}

export interface NeedsAPerson {
  chatId: string;
  displayName: string;
  reason: string;
  windowClosesAt: number;
}

export interface Decided {
  draftId: string;
  outcome: Outcome;
}

export interface DraftResult {
  draft: Draft;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

/**
 * The decision layer. A model writes drafts; this class is the only thing that can send, and it
 * does so by plain rules that run when the draft arrives and again just before it goes out.
 * Queued and waiting drafts live in the audit log, so a restart that keeps the log keeps them.
 */
export class Engine {
  readonly audit: AuditStore;
  readonly config: EngineConfig;
  readonly lists: Lists;
  private readonly guards: readonly NamedGuard[];
  private readonly chats = new Map<string, Chat>();
  private readonly drafts = new Map<string, Draft>();
  private masterOn: boolean;

  private readonly opts: EngineOptions;

  constructor(opts: EngineOptions) {
    this.opts = opts;
    this.audit = opts.audit ?? new MemoryAuditStore(opts.clock);
    this.config = opts.config ?? DEFAULT_CONFIG;
    this.lists = opts.lists ?? DEFAULT_LISTS;
    this.guards = opts.guards ?? GUARDS;
    this.masterOn = opts.masterOn ?? false;
  }

  // Chats and messages come from the channel; these are the ways it tells the engine.

  addChat(init: { id: string; displayName: string; windowClosesAt: number }): Chat {
    const chat: Chat = { ...init, messages: [], automation: "default", silenced: false, newestDraftId: null };
    this.chats.set(chat.id, chat);
    return chat;
  }

  getChat(id: string): Chat | undefined {
    return this.chats.get(id);
  }

  /** A customer message arrives. A stop request silences the chat and cancels its queued sends at once. */
  receive(chatId: string, msg: Omit<ChatMessage, "from" | "at">): void {
    const chat = this.requireChat(chatId);
    chat.messages.push({ ...msg, from: "customer", at: this.opts.clock() });
    if (msg.kind === "text" && isStopRequest(msg.text, this.lists)) {
      chat.silenced = true;
      this.audit.append({ actor: "guard:stop", action: "silence", entity: chatEntity(chatId), before: false, after: true });
      this.cancelFor((p) => p.chatId === chatId, "guard:stop");
    }
  }

  /** A person replied from outside the engine. Drafts older than this are dropped at send time. */
  humanReply(chatId: string, text: string, id: string): void {
    this.requireChat(chatId).messages.push({ id, from: "team", kind: "text", text, at: this.opts.clock() });
  }

  setMasterSwitch(on: boolean, actor: string): void {
    this.audit.append({ actor, action: "set_master_switch", entity: "account", before: this.masterOn, after: on });
    this.masterOn = on;
    if (!on) this.cancelFor(() => true, actor);
  }

  /** A person turns a chat on, off or back to default. Turning it on also lifts a stop silence. */
  setChatAutomation(chatId: string, mode: Automation, actor: string): void {
    const chat = this.requireChat(chatId);
    this.audit.append({ actor, action: "set_chat_automation", entity: chatEntity(chatId), before: chat.automation, after: mode });
    chat.automation = mode;
    if (mode === "off") this.cancelFor((p) => p.chatId === chatId, actor);
    else chat.silenced = false;
  }

  // Drafts.

  /**
   * Asks for a draft under the cost governor and then decides what happens to it. A refusal is
   * logged and returned as an outcome; the writer never runs.
   */
  requestDraft(governor: CostGovernor, taskType: string, write: () => DraftResult): Outcome {
    let run;
    try {
      run = governor.open(taskType);
    } catch (e) {
      if (!(e instanceof BudgetRefusedError)) throw e;
      const reason = e.decision.reason ?? "refused";
      this.audit.append({ actor: "system:budget", action: "refuse", entity: `task:${taskType}`, before: null, after: { reason } });
      return { kind: "refused", reason };
    }
    const result = write();
    governor.close(run, { outcome: "ok", tokensIn: result.tokensIn, tokensOut: result.tokensOut, estimatedCostUsd: result.costUsd });
    return this.submitDraft(result.draft);
  }

  /** A new draft arrives. It replaces any earlier queued draft for the chat, then goes through the checks. */
  submitDraft(draft: Draft): Outcome {
    if (this.handled(draft.id)) return { kind: "refused", reason: "draft_already_decided" };
    const chat = this.chats.get(draft.chatId);
    if (!chat) return this.record(draft, "unknown_chat");
    this.drafts.set(draft.id, draft);
    for (const e of [...pendingQueue(this.audit), ...pendingWaiting(this.audit)]) {
      if (payload(e).chatId === draft.chatId && e.entity !== draftEntity(draft.id)) {
        this.audit.append({ actor: "system:guard", action: "supersede", entity: e.entity, before: null, after: { chatId: draft.chatId, reason: "newer_draft" } });
      }
    }
    chat.newestDraftId = draft.id;
    return this.decide(draft);
  }

  /** Read-only: the reason the draft would be held now, or null. Writes nothing and sends nothing. */
  dryRun(draft: Draft): Reason | null {
    const chat = this.chats.get(draft.chatId);
    if (!chat) return "unknown_chat";
    const ctx = this.context(chat, true);
    return runGuards(this.guards, draft, ctx) ?? checkCaps(draft, ctx, this.config.pacing)?.reason ?? null;
  }

  /**
   * Send time. Every due queued draft goes through the checks again, because the world moves: they
   * may have written again, a person may have answered, a switch may have been turned off. Drafts
   * that were waiting for a place are retried when their time comes.
   */
  tick(): Decided[] {
    const now = this.opts.clock();
    const decided: Decided[] = [];
    const due = pendingWaiting(this.audit)
      .filter((e) => (payload(e).retryAt ?? 0) <= now)
      .map((e) => ({ at: payload(e).retryAt ?? 0, e, queued: false }))
      .concat(
        pendingQueue(this.audit)
          .filter((e) => (payload(e).sendAt ?? 0) <= now)
          .map((e) => ({ at: payload(e).sendAt ?? 0, e, queued: true })),
      )
      .sort((a, b) => a.at - b.at);
    for (const { e, queued } of due) {
      const draft = this.draftFromRow(e);
      decided.push({ draftId: draft.id, outcome: queued ? this.sendNow(draft) : this.decide(draft) });
    }
    return decided;
  }

  /** Chats automation did not answer where a person should: held or silenced, soonest window close first. */
  needsAPerson(): NeedsAPerson[] {
    const now = this.opts.clock();
    const list: NeedsAPerson[] = [];
    for (const chat of this.chats.values()) {
      const latest = chat.messages.at(-1);
      if (!latest || latest.from !== "customer" || chat.windowClosesAt <= now) continue;
      let reason: string | null = null;
      if (chat.silenced) reason = "chat_silenced";
      else if (chat.automation === "off") reason = "chat_switched_off";
      else {
        const hold = this.audit.all().filter((e) => e.action === "hold" && payload(e).chatId === chat.id).at(-1);
        if (hold && payload(hold).answersMessageId === latestCustomer(chat)?.id) reason = payload(hold).reason ?? "held";
      }
      if (reason) list.push({ chatId: chat.id, displayName: chat.displayName, reason, windowClosesAt: chat.windowClosesAt });
    }
    return list.sort((a, b) => a.windowClosesAt - b.windowClosesAt);
  }

  // Internals.

  /** The draft behind a queued or waiting row. After a restart it is rebuilt from the log. */
  private draftFromRow(row: AuditEntry): Draft {
    const id = row.entity.slice("draft:".length);
    const known = this.drafts.get(id);
    if (known) return known;
    const p = payload(row);
    const draft: Draft = { id, chatId: p.chatId ?? "", text: p.text ?? "", answersMessageId: p.answersMessageId ?? "" };
    this.drafts.set(id, draft);
    return draft;
  }

  private requireChat(id: string): Chat {
    const chat = this.chats.get(id);
    if (!chat) throw new Error(`unknown chat: ${id}`);
    return chat;
  }

  private context(chat: Chat, dryRun: boolean): GuardContext {
    return { chat, now: this.opts.clock(), config: this.config.guards, lists: this.lists, audit: this.audit, masterOn: this.masterOn, dryRun };
  }

  private handled(draftId: string): boolean {
    const entity = draftEntity(draftId);
    return this.audit.all().some((e) => e.entity === entity && (e.action === "send" || e.action === "hold" || e.action === "supersede" || e.action === "cancel"));
  }

  /** Guards, then caps, then a random delay. */
  private decide(draft: Draft): Outcome {
    const chat = this.requireChat(draft.chatId);
    const ctx = this.context(chat, false);
    const reason = runGuards(this.guards, draft, ctx);
    if (reason) return this.record(draft, reason);
    const cap = checkCaps(draft, ctx, this.config.pacing);
    if (cap) return this.record(draft, cap.reason, cap.retryAt);
    const sendAt = pickSendAt(draft, ctx, this.config.pacing, this.opts.random);
    const isNew = isNewChat(draft, ctx);
    this.audit.append({ actor: "system:guard", action: "queue", entity: draftEntity(draft.id), before: null, after: { chatId: draft.chatId, text: draft.text, answersMessageId: draft.answersMessageId, sendAt, isNewChat: isNew } });
    return { kind: "queued", sendAt };
  }

  /** The send-time recheck, then the send. */
  private sendNow(draft: Draft): Outcome {
    const chat = this.requireChat(draft.chatId);
    const ctx = this.context(chat, false);
    const reason = runGuards(this.guards, draft, ctx) ?? checkCaps(draft, ctx, this.config.pacing)?.reason ?? null;
    if (reason) {
      const cap = isWait(reason) ? checkCaps(draft, ctx, this.config.pacing) : null;
      return this.record(draft, reason, cap?.retryAt);
    }
    const queued = pendingQueue(this.audit).find((e) => e.entity === draftEntity(draft.id));
    const isNew = queued ? payload(queued).isNewChat === true : false;
    const parts = splitParts(draft.text);
    const offsets = partOffsets(parts.length, this.config.pacing);
    const now = this.opts.clock();
    this.audit.append({ actor: "system:guard", action: "send", entity: draftEntity(draft.id), before: null, after: { chatId: draft.chatId, text: draft.text, parts: parts.length, partOffsetsMs: offsets, isNewChat: isNew } });
    chat.messages.push({ id: `auto:${draft.id}`, from: "auto", kind: "text", text: draft.text, at: now });
    this.opts.onSend?.(chat, parts, offsets);
    return { kind: "sent", at: now };
  }

  /** Writes the audit row for a reason and turns it into a typed outcome. */
  private record(draft: Draft, reason: Reason, retryAt?: number): Outcome {
    const entity = draftEntity(draft.id);
    const after = { chatId: draft.chatId, text: draft.text, answersMessageId: draft.answersMessageId, reason, ...(retryAt !== undefined ? { retryAt } : {}) };
    if (isSuperseded(reason)) {
      this.audit.append({ actor: "system:guard", action: "supersede", entity, before: null, after });
      return { kind: "superseded", reason };
    }
    if (isWait(reason)) {
      this.audit.append({ actor: "system:guard", action: "wait", entity, before: null, after });
      return { kind: "waiting", reason, retryAt: retryAt ?? this.opts.clock() };
    }
    if (!isHold(reason)) throw new Error("unreachable");
    this.audit.append({ actor: "system:guard", action: "hold", entity, before: null, after });
    if (reason === "opted_out") this.silence(draft.chatId);
    return { kind: "held", reason };
  }

  private silence(chatId: string): void {
    const chat = this.chats.get(chatId);
    if (!chat || chat.silenced) return;
    chat.silenced = true;
    this.audit.append({ actor: "guard:stop", action: "silence", entity: chatEntity(chatId), before: false, after: true });
    this.cancelFor((p) => p.chatId === chatId, "guard:stop");
  }

  private cancelFor(match: (p: ReturnType<typeof payload>) => boolean, actor: string): void {
    for (const e of [...pendingQueue(this.audit), ...pendingWaiting(this.audit)]) {
      if (match(payload(e))) {
        this.audit.append({ actor, action: "cancel", entity: e.entity, before: null, after: { chatId: payload(e).chatId } });
      }
    }
  }
}
