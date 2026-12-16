import assert from "node:assert/strict";
import { withConfig } from "../src/config.ts";
import { Engine } from "../src/engine.ts";
import { GUARDS } from "../src/guards/index.ts";
import { without } from "../src/pipeline.ts";
import { seeded } from "../src/random.ts";
import type { Chat, Draft, EngineConfig, NamedGuard, Outcome } from "../src/types.ts";

export const T0 = Date.UTC(2026, 11, 15, 12, 0, 0);
export const HOUR = 3_600_000;
export const SECOND = 1_000;

export interface WorldOptions {
  guards?: readonly NamedGuard[];
  config?: EngineConfig;
  masterOn?: boolean;
  seed?: number;
}

export interface World {
  engine: Engine;
  time: { now: number };
  sent: { chatId: string; parts: string[] }[];
  /** Adds a chat with one customer message and returns the chat and that message id. */
  chat(id: string, text: string, windowHours?: number): { chat: Chat; msgId: string };
  /** A draft that answers the chat's newest customer message. */
  draft(chatId: string, text: string, id?: string): Draft;
  advance(ms: number): void;
  /** Runs ticks until nothing more is due within the horizon, returning every decision. */
  settle(ms?: number): ReturnType<Engine["tick"]>;
}

let counter = 0;

export function world(o: WorldOptions = {}): World {
  const time = { now: T0 };
  const sent: World["sent"] = [];
  const engine = new Engine({
    clock: () => time.now,
    random: seeded(o.seed ?? 7),
    config: o.config ?? withConfig({}),
    guards: o.guards ?? GUARDS,
    masterOn: o.masterOn ?? true,
    onSend: (chat, parts) => sent.push({ chatId: chat.id, parts }),
  });
  const w: World = {
    engine,
    time,
    sent,
    chat(id, text, windowHours = 20) {
      const chat = engine.addChat({ id, displayName: `Guest ${id}`, windowClosesAt: time.now + windowHours * HOUR });
      const msgId = `m${++counter}`;
      engine.receive(id, { id: msgId, kind: "text", text });
      return { chat, msgId };
    },
    draft(chatId, text, id) {
      const chat = engine.getChat(chatId);
      assert.ok(chat);
      const latest = [...chat.messages].reverse().find((m) => m.from === "customer");
      assert.ok(latest);
      return { id: id ?? `d${++counter}`, chatId, text, answersMessageId: latest.id };
    },
    advance(ms) {
      time.now += ms;
    },
    settle(ms = 10 * 60_000) {
      w.advance(ms);
      return engine.tick();
    },
  };
  return w;
}

/** Adds a customer message without the engine's arrival checks (as if the platform delivered it silently). */
export function pushRaw(w: World, chatId: string, text: string, extra: Partial<Chat["messages"][number]> = {}): string {
  const chat = w.engine.getChat(chatId);
  assert.ok(chat);
  const id = `m${++counter}`;
  chat.messages.push({ id, from: "customer", kind: "text", text, at: w.time.now, ...extra });
  return id;
}

/**
 * Proves a rule matters. The scenario runs once as shipped and must come back with the expected
 * outcome. It then runs again with the named guard removed (or with the config loosened) and
 * must not. A test written this way fails if the guard is deleted or switched off.
 */
export function mustMatter(
  scenario: (o: WorldOptions) => Outcome,
  expected: { kind: Outcome["kind"]; reason: string },
  off: { guard?: string; config?: EngineConfig; offKind?: Outcome["kind"] },
): void {
  const on = scenario({});
  assert.equal(on.kind, expected.kind, `with the guard on: ${JSON.stringify(on)}`);
  assert.equal((on as { reason?: string }).reason, expected.reason);
  const loosened = scenario({
    ...(off.guard ? { guards: without(GUARDS, off.guard) } : {}),
    ...(off.config ? { config: off.config } : {}),
  });
  assert.equal(loosened.kind, off.offKind ?? "queued", `with the guard off: ${JSON.stringify(loosened)}`);
}
