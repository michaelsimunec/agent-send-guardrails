import assert from "node:assert/strict";
import { test } from "node:test";
import { REASON_TEXT } from "../src/reasons.ts";
import { MemoryAuditStore } from "../src/audit.ts";
import { withConfig } from "../src/config.ts";
import { Engine } from "../src/engine.ts";
import { GUARDS } from "../src/guards/index.ts";
import { seeded } from "../src/random.ts";
import { CHECK_DRAFT_TOOL, runCheckDraft } from "../src/tool.ts";
import { HOLD_REASONS, SUPERSEDED_REASONS, WAIT_REASONS } from "../src/types.ts";
import { HOUR, T0, world } from "./helpers.ts";

test("a stop message silences the chat and cancels queued sends at once", () => {
  const w = world();
  w.chat("c1", "Do you open early?");
  w.engine.submitDraft(w.draft("c1", "We open at 7."));
  w.advance(1_000);
  w.engine.receive("c1", { id: "s", kind: "text", text: "stop" });
  assert.equal(w.engine.getChat("c1")!.silenced, true);
  assert.deepEqual(w.settle(), []);
  assert.deepEqual(w.sent, []);
  const actions = w.engine.audit.all().map((e) => `${e.actor}:${e.action}`);
  assert.ok(actions.includes("guard:stop:silence"));
  assert.ok(actions.includes("guard:stop:cancel"));
});

test("only a person lifts a stop silence", () => {
  const w = world();
  w.chat("c1", "stop");
  w.engine.receive("c1", { id: "n", kind: "text", text: "sorry, one more question about rye" });
  assert.equal(w.engine.submitDraft(w.draft("c1", "Rye is baked Fridays.")).kind, "held");
  w.engine.setChatAutomation("c1", "on", "user:owner");
  w.engine.receive("c1", { id: "n2", kind: "text", text: "and sourdough?" });
  assert.equal(w.engine.submitDraft(w.draft("c1", "Sourdough is daily.")).kind, "queued");
});

test("turning the master switch off cancels everything queued", () => {
  const w = world();
  w.chat("c1", "Hi");
  w.chat("c2", "Hello");
  w.engine.submitDraft(w.draft("c1", "Hello there."));
  w.engine.submitDraft(w.draft("c2", "Hi, how can we help?"));
  w.engine.setMasterSwitch(false, "user:owner");
  assert.deepEqual(w.settle(), []);
  assert.equal(w.sent.length, 0);
});

test("the master switch starts off", () => {
  const engine = new Engine({ clock: () => T0, random: seeded(1) });
  engine.addChat({ id: "c", displayName: "G", windowClosesAt: T0 + HOUR });
  engine.receive("c", { id: "m", kind: "text", text: "hi" });
  assert.deepEqual(engine.submitDraft({ id: "d", chatId: "c", text: "hello", answersMessageId: "m" }), { kind: "held", reason: "master_switch_off" });
});

test("the send-time recheck catches a switch turned off after queueing", () => {
  const w = world();
  w.chat("c1", "Hi");
  w.engine.submitDraft(w.draft("c1", "Hello there."));
  w.engine.setChatAutomation("c1", "off", "user:owner");
  assert.deepEqual(w.settle(), []);
  assert.equal(w.sent.length, 0);
});

test("a draft is never sent twice", () => {
  const w = world();
  w.chat("c1", "Hi");
  const d = w.draft("c1", "Hello there.", "once");
  w.engine.submitDraft(d);
  w.settle();
  assert.equal(w.engine.submitDraft(d).kind, "refused");
  w.settle();
  assert.equal(w.sent.length, 1);
});

test("a multi-part reply goes out in order with gaps between the parts", () => {
  const offsets: number[][] = [];
  const w = world();
  const e = new Engine({ clock: () => w.time.now, random: seeded(2), masterOn: true, onSend: (_c, _p, o) => offsets.push(o) });
  e.addChat({ id: "c", displayName: "G", windowClosesAt: T0 + HOUR });
  e.receive("c", { id: "m", kind: "text", text: "hi" });
  e.submitDraft({ id: "d", chatId: "c", text: "One.\n\nTwo.", answersMessageId: "m" });
  w.advance(5 * 60_000);
  e.tick();
  assert.deepEqual(offsets, [[0, 2_500]]);
});

test("random delays stay in range, are seeded, and respect the minimum gap", () => {
  const run = () => {
    const w = world({ seed: 99 });
    const times: number[] = [];
    for (const id of ["a", "b", "c", "d", "e"]) {
      w.chat(id, "Hi");
      const out = w.engine.submitDraft(w.draft(id, `Reply for ${id}, specifically.`));
      times.push((out as { sendAt: number }).sendAt - T0);
    }
    return times;
  };
  const first = run();
  assert.deepEqual(first, run());
  assert.ok(first.every((t) => t >= 15_000));
  const sorted = [...first].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i++) assert.ok(sorted[i]! - sorted[i - 1]! >= 5_000);
});

test("caps count from the audit log, so a restart loses nothing", () => {
  const config = withConfig({ pacing: { chatHourlyCap: 2 } });
  const w = world({ config });
  w.chat("c1", "q0");
  for (let i = 0; i < 2; i++) {
    w.engine.submitDraft(w.draft("c1", `Reply ${i}`));
    w.settle(3 * 60_000);
    w.engine.receive("c1", { id: `n${i}`, kind: "text", text: `question ${i + 1}` });
  }
  const restarted = new Engine({ clock: () => w.time.now, random: seeded(5), masterOn: true, config, audit: w.engine.audit as MemoryAuditStore });
  const chat = restarted.addChat({ id: "c1", displayName: "G", windowClosesAt: w.time.now + HOUR });
  chat.messages.push(...w.engine.getChat("c1")!.messages);
  const out = restarted.submitDraft(w.draft("c1", "Reply 3"));
  assert.equal(out.kind, "waiting");
});

test("a queued draft survives a restart because the queue lives in the log", () => {
  const w = world();
  w.chat("c1", "Hi");
  w.engine.submitDraft(w.draft("c1", "Hello there."));
  const sent: string[] = [];
  const restarted = new Engine({ clock: () => w.time.now, random: seeded(5), masterOn: true, audit: w.engine.audit as MemoryAuditStore, onSend: (c) => sent.push(c.id) });
  const chat = restarted.addChat({ id: "c1", displayName: "G", windowClosesAt: w.time.now + HOUR });
  chat.messages.push(...w.engine.getChat("c1")!.messages);
  chat.newestDraftId = w.engine.getChat("c1")!.newestDraftId;
  w.advance(5 * 60_000);
  restarted.tick();
  assert.deepEqual(sent, ["c1"]);
});

test("the audit log records actor, action, entity, before, after and time", () => {
  const w = world();
  w.chat("c1", "Hi");
  w.engine.setChatAutomation("c1", "off", "user:owner");
  const row = w.engine.audit.all().at(-1)!;
  assert.deepEqual({ actor: row.actor, action: row.action, entity: row.entity, before: row.before, after: row.after, at: row.at }, {
    actor: "user:owner", action: "set_chat_automation", entity: "chat:c1", before: "default", after: "off", at: T0,
  });
});

test("the review list: held and silenced chats, soonest window close first, answered ones drop off", () => {
  const w = world();
  w.chat("late", "Hi there", 20);
  w.chat("soon", "Hello", 2);
  w.chat("quiet", "stop", 5);
  w.chat("fine", "Hey", 1);
  w.chat("gone", "Hey you", -1);
  w.engine.submitDraft(w.draft("late", "Call 555-0142 now"));
  w.engine.submitDraft(w.draft("soon", "I'm not a bot, promise."));
  w.engine.submitDraft(w.draft("fine", "Hi, how can we help?"));
  assert.deepEqual(w.engine.needsAPerson().map((n) => [n.chatId, n.reason]), [
    ["soon", "ai_denial"],
    ["quiet", "chat_silenced"],
    ["late", "contact_details"],
  ]);
  w.engine.humanReply("soon", "Hi! Sam here.", "h");
  assert.deepEqual(w.engine.needsAPerson().map((n) => n.chatId), ["quiet", "late"]);
});

test("check_draft is read-only: it returns the reason and writes nothing", () => {
  const w = world();
  w.chat("c1", "Do you have rye?");
  const before = w.engine.audit.all().length;
  const bad = runCheckDraft(w.engine, { chat_id: "c1", text: "Order on bakerydeals dot com" });
  assert.deepEqual([bad.ok, bad.reason], [false, "link_not_allowed"]);
  assert.match(bad.explanation ?? "", /allow-list/);
  const good = runCheckDraft(w.engine, { chat_id: "c1", text: "Rye is baked on Fridays." });
  assert.deepEqual([good.ok, good.reason], [true, null]);
  assert.equal(w.engine.audit.all().length, before);
  assert.equal(w.sent.length, 0);
  assert.equal(runCheckDraft(w.engine, { chat_id: 4 }).reason, "guard_error");
  assert.equal(CHECK_DRAFT_TOOL.name, "check_draft");
  assert.deepEqual(CHECK_DRAFT_TOOL.input_schema.required, ["chat_id", "text"]);
});

test("every reason has a plain line, and the guard order is fixed", () => {
  for (const r of [...HOLD_REASONS, ...SUPERSEDED_REASONS, ...WAIT_REASONS]) assert.ok(REASON_TEXT[r].length > 10, r);
  assert.deepEqual(GUARDS.map((g) => g.name).slice(0, 3), ["master_switch", "chat_switch", "silenced_chat"]);
});
