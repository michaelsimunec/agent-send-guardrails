import type { AuditEntry, AuditReader, Clock } from "./types.ts";

export interface AuditStore extends AuditReader {
  append(entry: Omit<AuditEntry, "id" | "at">): AuditEntry;
}

/** The store interface is the seam to replace with a database table of the same shape. */
export class MemoryAuditStore implements AuditStore {
  private readonly rows: AuditEntry[] = [];

  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  append(entry: Omit<AuditEntry, "id" | "at">): AuditEntry {
    const row: AuditEntry = { ...entry, id: this.rows.length + 1, at: this.clock() };
    this.rows.push(row);
    return row;
  }

  all(): readonly AuditEntry[] {
    return this.rows;
  }
}

export function draftEntity(draftId: string): string {
  return `draft:${draftId}`;
}

export function chatEntity(chatId: string): string {
  return `chat:${chatId}`;
}

/** Reads the payload fields every send, queue and hold row carries. */
export interface Payload {
  chatId?: string;
  text?: string;
  answersMessageId?: string;
  sendAt?: number;
  retryAt?: number;
  reason?: string;
  isNewChat?: boolean;
}

export function payload(entry: AuditEntry): Payload {
  return (entry.after ?? {}) as Payload;
}

/** Sends by this chat's own rows inside a window ending now. */
export function sendsWithin(audit: AuditReader, now: number, windowMs: number, chatId?: string): AuditEntry[] {
  return audit
    .all()
    .filter(
      (e) =>
        e.action === "send" &&
        e.at > now - windowMs &&
        e.at <= now &&
        (chatId === undefined || payload(e).chatId === chatId),
    );
}

/**
 * Drafts queued and neither sent, cancelled, held nor superseded since. Derived from the log, so
 * a restart that keeps the log keeps the queue.
 */
export function pendingQueue(audit: AuditReader): AuditEntry[] {
  const open = new Map<string, AuditEntry>();
  for (const e of audit.all()) {
    if (e.action === "queue") open.set(e.entity, e);
    else if (["send", "cancel", "hold", "supersede", "wait"].includes(e.action)) open.delete(e.entity);
  }
  return [...open.values()];
}

/** Drafts that hit a wait and were not decided since. */
export function pendingWaiting(audit: AuditReader): AuditEntry[] {
  const open = new Map<string, AuditEntry>();
  for (const e of audit.all()) {
    if (e.action === "wait") open.set(e.entity, e);
    else if (["send", "cancel", "hold", "supersede", "queue"].includes(e.action)) open.delete(e.entity);
  }
  return [...open.values()];
}
