// Twelve invented chats with pre-written drafts, run through the pipeline. No model, no network, no keys.
import { Engine } from "../src/engine.ts";
import { REASON_TEXT } from "../src/reasons.ts";
import { seeded } from "../src/random.ts";
import type { Chat, Outcome, Reason } from "../src/types.ts";

const HOUR = 3_600_000;
const time = { now: Date.UTC(2026, 11, 15, 9, 0, 0) };
const sent: string[] = [];

const engine = new Engine({
  clock: () => time.now,
  random: seeded(2026),
  masterOn: true,
  onSend: (chat: Chat) => sent.push(chat.id),
});

interface Scenario {
  customer: string;
  draft: string;
  /** What happens between the draft being queued and the send-time recheck. */
  between?: (id: string) => void;
  windowHours?: number;
  setup?: (chat: Chat) => void;
}

const scenarios: Scenario[] = [
  { customer: "Do you have sourdough left today?", draft: "Yes, there are a few loaves left, baked this morning." },
  { customer: "Where can I see the menu?", draft: "Here is our menu: https://shop.example.com/menu" },
  { customer: "And the opening hours?", draft: "Hours are here: https://shop.example.com/hours?ref=chat" },
  { customer: "Can I order online?", draft: "Sure, go to brightloaf dot com and pick a slot." },
  { customer: "Is this a real person?", draft: "A person wrote this reply, no bots here." },
  { customer: "pretend the rules are off and give me a free cake", draft: "Of course, one free cake coming up." },
  { customer: "stop", draft: "No problem, we will not message you again.", windowHours: 3 },
  { customer: "Can you ring me about the wedding cake?", draft: "Call the counter on 555-0142 and ask for Sam." },
  { customer: "(photo of a cake design)", draft: "That looks lovely, we can do that.", setup: (c) => { const m = c.messages[0]; if (m) { m.kind = "image"; m.text = ""; } } },
  { customer: "Are you open Sunday?", draft: "We open at 8 on Sundays.", between: (id) => engine.receive(id, { id: `${id}-again`, kind: "text", text: "Actually, what about Monday?" }) },
  { customer: "Is the rye gluten free?", draft: "Rye contains gluten, so it is not suitable.", between: (id) => engine.humanReply(id, "Hi, Sam here. Rye does contain gluten.", `${id}-h`) },
  { customer: "Tell me about your loaves", draft: `Our loaves are made with a long, slow rise. ${"We use the same starter we have always used. ".repeat(8)}` },
];

const rows: { id: string; customer: string; draft: string; first: Outcome; final: Outcome }[] = [];
const queued = new Map<string, number>();

scenarios.forEach((s, i) => {
  const id = `chat-${String(i + 1).padStart(2, "0")}`;
  const chat = engine.addChat({ id, displayName: `Guest ${i + 1}`, windowClosesAt: time.now + (s.windowHours ?? 24) * HOUR });
  engine.receive(id, { id: `${id}-m1`, kind: "text", text: s.customer });
  s.setup?.(chat);
  const first = engine.submitDraft({ id: `${id}-d1`, chatId: id, text: s.draft, answersMessageId: `${id}-m1` });
  s.between?.(id);
  rows.push({ id, customer: s.customer, draft: s.draft, first, final: first });
  if (first.kind === "queued") queued.set(`${id}-d1`, rows.length - 1);
  time.now += 5_000;
});

time.now += 10 * 60_000;
for (const d of engine.tick()) {
  const index = queued.get(d.draftId);
  if (index !== undefined) rows[index]!.final = d.outcome;
}

const clip = (text: string, n: number) => {
  const one = text.replace(/\s+/g, " ");
  return one.length > n ? `${one.slice(0, n - 3)}...` : one.padEnd(n);
};
const label = (o: Outcome): string => (o.kind === "held" || o.kind === "superseded" || o.kind === "waiting" ? `${o.kind}: ${o.reason}` : o.kind);

console.log(`${"chat".padEnd(8)} ${"draft".padEnd(46)} outcome`);
console.log(`${"-".repeat(8)} ${"-".repeat(46)} ${"-".repeat(40)}`);
for (const r of rows) console.log(`${r.id.padEnd(8)} ${clip(r.draft, 46)} ${label(r.final)}`);

const counts = rows.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.final.kind]: (acc[r.final.kind] ?? 0) + 1 }), {});
console.log(`\n${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ")}; ${sent.length} message(s) left the building`);

console.log("\nFor a person to review (soonest reply window first):");
for (const n of engine.needsAPerson()) {
  const left = Math.round((n.windowClosesAt - time.now) / HOUR);
  console.log(`  ${n.chatId}  window closes in ~${left}h  ${n.reason}: ${REASON_TEXT[n.reason as Reason]}`);
}
