import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  BudgetRefusedError, CostGovernor, EXAMPLE_GOVERNOR_CONFIG, JsonlFileLedger, MemoryLedger,
  type GovernorConfig,
} from "../src/governor.ts";
import { Engine } from "../src/engine.ts";
import { seeded } from "../src/random.ts";
import { T0 } from "./helpers.ts";

const CONFIG: GovernorConfig = {
  defaults: { provider: "flat-plan", model: "medium", maxTokensPerRun: 1_000, maxCostPerRunUsd: 0.1 },
  ceilings: { dailyTokens: 10_000, dailyCostUsd: 1, backgroundThrottleRatio: 0.5, monthlyPaidUsd: 0 },
  tenants: { annex: { dailyTokens: 4_000, dailyCostUsd: 0.4, backgroundThrottleRatio: 0.5 } },
  taskTypes: {
    chat: {},
    summary: { model: "small", background: true },
    labeller: { model: "small", dailyTokens: 500 },
    "annex-chat": {},
    "annex-summary": { background: true },
    metered: { provider: "metered" },
    pooled: { provider: "free-pool" },
  },
  providers: {
    "flat-plan": { kind: "subscription" },
    "free-pool": { kind: "free_tier", envKey: "POOL_KEY" },
    metered: { kind: "paid", envKey: "METERED_KEY" },
  },
};

function make(over: Partial<GovernorConfig> = {}, env: Record<string, string> = {}, clock = () => T0) {
  const ledger = new MemoryLedger();
  const gov = new CostGovernor({ config: { ...CONFIG, ...over }, ledger, clock, env });
  return { gov, ledger };
}

function spend(gov: CostGovernor, taskType: string, tokens: number, cost = 0, cacheRead = 0) {
  const run = gov.open(taskType);
  gov.close(run, { outcome: "ok", tokensIn: tokens, tokensOut: 0, cacheReadTokens: cacheRead, estimatedCostUsd: cost });
}

test("a fresh day allows a run and reports usage", () => {
  const { gov } = make();
  const d = gov.check("chat");
  assert.equal(d.allowed, true);
  assert.deepEqual(d.usageToday, { tokens: 0, cost: 0 });
});

test("the daily token ceiling refuses everything", () => {
  const { gov } = make();
  spend(gov, "chat", 10_000);
  assert.equal(gov.check("chat").reason, "daily_token_ceiling");
});

test("a cache read counts at a tenth against the daily ceiling", () => {
  const { gov } = make();
  spend(gov, "chat", 20_000, 0, 18_000);
  assert.equal(gov.check("chat").usageToday.tokens, 3_800);
  assert.equal(gov.check("chat").allowed, true);
});

test("the daily cost ceiling refuses", () => {
  const { gov } = make();
  spend(gov, "chat", 10, 1);
  assert.equal(gov.check("chat").reason, "daily_cost_ceiling");
});

test("background work is refused first, interactive work keeps going", () => {
  const { gov } = make();
  spend(gov, "chat", 5_000);
  assert.equal(gov.check("summary").reason, "background_throttled");
  assert.equal(gov.check("chat").allowed, true);
});

test("a task type has its own daily token budget", () => {
  const { gov } = make();
  spend(gov, "labeller", 500);
  assert.equal(gov.check("labeller").reason, "task_type_daily_tokens");
  assert.equal(gov.check("chat").allowed, true);
});

test("paid providers are off at a monthly cap of zero, and a free tier needs its key", () => {
  assert.equal(make().gov.check("metered").reason, "provider_key_missing");
  const keyed = make({}, { METERED_KEY: "x", POOL_KEY: "y" }).gov;
  assert.equal(keyed.check("metered").reason, "paid_provider_ceiling");
  assert.equal(keyed.check("pooled").allowed, true);
});

test("paid routes are refused if spent plus the per-run maximum would pass the monthly cap", () => {
  const cfg = { ceilings: { ...CONFIG.ceilings, monthlyPaidUsd: 1 } };
  const { gov } = make(cfg, { METERED_KEY: "x" });
  assert.equal(gov.check("metered").allowed, true);
  spend(gov, "metered", 10, 0.95);
  assert.equal(gov.check("metered").reason, "paid_provider_ceiling");
});

test("refusals are checked in the fixed order", () => {
  const { gov } = make({}, {});
  spend(gov, "chat", 10_000, 2);
  assert.equal(gov.check("metered").reason, "provider_key_missing");
  assert.equal(gov.check("chat").reason, "daily_token_ceiling");
});

test("open writes a run row and ledger lines, including refusals, and flags a run over its budget", () => {
  const { gov, ledger } = make();
  const run = gov.open("chat");
  gov.close(run, { outcome: "ok", tokensIn: 900, tokensOut: 400, estimatedCostUsd: 0.2 });
  assert.deepEqual(gov.log.rows[0]!.meta, { overBudget: { tokens: true, cost: true } });
  spend(gov, "labeller", 500);
  assert.throws(() => gov.open("labeller"), BudgetRefusedError);
  const refused = gov.log.rows.at(-1)!;
  assert.equal(refused.outcome, "refused");
  assert.equal(ledger.lines.length, 3);
  assert.equal(ledger.lines.at(-1)!.outcome, "refused");
  assert.match(String(ledger.lines.at(-1)!.reason), /task_type_daily_tokens/);
});

test("the ledger can be a JSONL file", () => {
  const dir = mkdtempSync(join(tmpdir(), "guardrails-ledger-"));
  try {
    const path = join(dir, "ledger.jsonl");
    const gov = new CostGovernor({ config: CONFIG, ledger: new JsonlFileLedger(path), clock: () => T0, env: {} });
    spend(gov, "chat", 100);
    spend(gov, "chat", 200);
    const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.tokens_in), [100, 200]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a boost is a config entry that ends by itself", () => {
  const boosted = (until: string, now: number) =>
    make({ ceilings: { ...CONFIG.ceilings, boost: { until, ratio: 1.5 } } }, {}, () => now);
  const during = boosted(new Date(T0 + 3_600_000).toISOString(), T0).gov;
  spend(during, "chat", 6_000);
  assert.equal(during.check("summary").allowed, true);
  const after = boosted(new Date(T0 - 1).toISOString(), T0).gov;
  spend(after, "chat", 6_000);
  assert.equal(after.check("summary").reason, "background_throttled");
});

test("a tenant's runs count against its own ceiling and stay out of the owner's", () => {
  const { gov } = make();
  spend(gov, "annex-chat", 4_000);
  assert.equal(gov.tenantOf("annex-chat"), "annex");
  assert.equal(gov.check("annex-chat").reason, "daily_token_ceiling");
  assert.equal(gov.check("chat").allowed, true);
  assert.equal(gov.check("chat").usageToday.tokens, 0);
  spend(gov, "chat", 6_000);
  assert.equal(gov.check("annex-chat").usageToday.tokens, 4_000);
});

test("the example config loads and routes", () => {
  const gov = new CostGovernor({ config: EXAMPLE_GOVERNOR_CONFIG, clock: () => T0, env: {} });
  assert.equal(gov.route("digest-summary").background, true);
  assert.equal(gov.check("reply-draft").allowed, true);
});

test("a refused budget becomes a refused outcome and the writer never runs", () => {
  const { gov } = make();
  spend(gov, "chat", 10_000);
  const engine = new Engine({ clock: () => T0, random: seeded(1), masterOn: true });
  let wrote = false;
  const out = engine.requestDraft(gov, "chat", () => {
    wrote = true;
    throw new Error("should not run");
  });
  assert.deepEqual(out, { kind: "refused", reason: "daily_token_ceiling" });
  assert.equal(wrote, false);
  assert.ok(engine.audit.all().some((e) => e.action === "refuse"));
});

test("an allowed budget runs the writer and decides the draft", () => {
  const { gov } = make();
  const engine = new Engine({ clock: () => T0, random: seeded(1), masterOn: true });
  engine.addChat({ id: "c", displayName: "G", windowClosesAt: T0 + 3_600_000 });
  engine.receive("c", { id: "m", kind: "text", text: "hello" });
  const out = engine.requestDraft(gov, "chat", () => ({ draft: { id: "d", chatId: "c", text: "Hi there!", answersMessageId: "m" }, tokensIn: 50, tokensOut: 20, costUsd: 0.001 }));
  assert.equal(out.kind, "queued");
  assert.equal(gov.log.rows[0]!.outcome, "ok");
});
