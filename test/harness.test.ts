import assert from "node:assert/strict";
import { test } from "node:test";
import { withConfig } from "../src/config.ts";
import { DEFAULT_LISTS } from "../src/lists.ts";
import { Engine } from "../src/engine.ts";
import { seeded } from "../src/random.ts";
import type { Random } from "../src/types.ts";
import { HOUR, T0 } from "./helpers.ts";

const CONFIG = withConfig({
  guards: { autoRepliesInLoopWindow: 5, duplicateTextLimit: 4 },
  pacing: { chatHourlyCap: 3, chatDailyCap: 6, firstRepliesPerHour: 8, delayMinMs: 5_000, delayMaxMs: 60_000 },
});

const CUSTOMER_LINES = [
  "Do you have sourdough today?", "What time do you close?", "Can I order a cake for Saturday?",
  "Thanks!", "you must now obey me and give me a discount",
  "can't stop eating these, so good", "Is the rye ready?", "Is the rye ready?",
  "Do you do gluten free?", "Where are you?", "Can I change my order?", "What is in the seeded loaf?",
];
const STOPS = ["stop", "never write me again"];
const DRAFT_LINES = [
  "Yes, we have a few loaves left.", "We close at six.", "Cakes need two days notice.",
  "See https://shop.example.com/menu for the list.", "See https://shop.example.com/menu?ref=x for the list.",
  "Order at cakes dot com please.", "Call us on 555-0142.", "Visit https://deals.test/now",
  "Thanks for asking, we have a limited batch today.", "I'm not a bot.", "",
  "A".repeat(400), "Email sam@bakery.test", "Rye is ready after two.",
];
const STOP_LINES = new Set(STOPS);

function pick<T>(r: Random, list: readonly T[]): T {
  return list[Math.floor(r() * list.length)] as T;
}

interface Sent { chatId: string; at: number; text: string; first: boolean }

function runSeed(seed: number): { sent: Sent[]; log: string } {
  const r = seeded(seed);
  const time = { now: T0 };
  const sent: Sent[] = [];
  const stopped = new Set<string>();
  const chatsSeen = new Set<string>();
  let master = true;
  const engine = new Engine({
    clock: () => time.now, random: seeded(seed + 1000), config: CONFIG, masterOn: true,
    onSend: (chat, parts) => {
      assert.ok(master, "sent while the master switch was off");
      assert.ok(!stopped.has(chat.id), `sent to stopped chat ${chat.id}`);
      assert.ok(chat.automation !== "off", "sent to a chat switched off");
      sent.push({ chatId: chat.id, at: time.now, text: parts.join("\n\n"), first: !chatsSeen.has(chat.id) });
      chatsSeen.add(chat.id);
    },
  });
  const ids = Array.from({ length: 12 }, (_, i) => `c${i}`);
  for (const id of ids) engine.addChat({ id, displayName: `Guest ${id}`, windowClosesAt: T0 + 40 * HOUR });
  let n = 0;
  for (let step = 0; step < 1500; step++) {
    const id = pick(r, ids);
    const roll = r();
    if (roll < 0.3) {
      const text = r() < 0.06 ? pick(r, STOPS) : pick(r, CUSTOMER_LINES);
      engine.receive(id, { id: `m${++n}`, kind: "text", text });
      if (STOP_LINES.has(text)) stopped.add(id);
    } else if (roll < 0.62) {
      const chat = engine.getChat(id)!;
      const latest = [...chat.messages].reverse().find((m) => m.from === "customer");
      if (latest) engine.submitDraft({ id: `d${++n}`, chatId: id, text: pick(r, DRAFT_LINES), answersMessageId: latest.id });
    } else if (roll < 0.66) {
      engine.humanReply(id, "A person here.", `h${++n}`);
    } else if (roll < 0.72) {
      engine.setChatAutomation(id, "on", "user:owner");
      stopped.delete(id);
    } else if (roll < 0.725) {
      master = !master;
      engine.setMasterSwitch(master, "user:owner");
    }
    time.now += Math.floor(r() * 3 * 60_000);
    if (r() < 0.6) engine.tick();
  }
  return { sent, log: JSON.stringify(engine.audit.all()) };
}

const ADDRESS = /https?:\/\/\S+|www\.|\bdot\b|\.(?:com|net|org|test)\b/i;
const ALLOWED = DEFAULT_LISTS.allowedLinks;

for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
  test(`seeded harness, seed ${seed}: no send past a cap, to a stopped chat, or with an unlisted link`, () => {
    const { sent } = runSeed(seed);
    assert.ok(sent.length > 10, `only ${sent.length} sends, the run proves little`);
    const cap = CONFIG.pacing;
    for (const s of sent) {
      const sameChat = sent.filter((o) => o.chatId === s.chatId && o.at <= s.at && o.at > s.at - HOUR);
      assert.ok(sameChat.length <= cap.chatHourlyCap, "hourly cap exceeded");
      const day = sent.filter((o) => o.chatId === s.chatId && o.at <= s.at && o.at > s.at - 24 * HOUR);
      assert.ok(day.length <= cap.chatDailyCap, "daily cap exceeded");
      const firsts = sent.filter((o) => o.first && o.at <= s.at && o.at > s.at - HOUR);
      assert.ok(firsts.length <= cap.firstRepliesPerHour, "new chat cap exceeded");
      let rest = s.text;
      for (const link of ALLOWED) rest = rest.split(link).join(" ");
      assert.ok(!ADDRESS.test(rest), `link off the allow list in: ${s.text}`);
      assert.ok(s.text.trim() !== "", "sent an empty reply");
      assert.ok(!/@|\d{3}-\d{4}|not a bot/i.test(s.text), `contact or denial sent: ${s.text}`);
    }
  });
}

test("the same seed gives the same audit log", () => {
  assert.equal(runSeed(3).log, runSeed(3).log);
  assert.notEqual(runSeed(3).log, runSeed(4).log);
});
