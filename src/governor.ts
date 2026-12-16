import { appendFileSync } from "node:fs";
import type { Clock } from "./types.ts";

export type ProviderKind = "subscription" | "free_tier" | "paid";

export interface ProviderDef {
  kind: ProviderKind;
  /** Name of the environment variable holding the key. Leave out for a provider that needs none. */
  envKey?: string;
}

export interface TaskDef {
  provider?: string;
  model?: string;
  /** Background work is refused first as the day's allowance fills. */
  background?: boolean;
  maxTokensPerRun?: number;
  maxCostPerRunUsd?: number;
  /** A daily token budget for this task type alone. */
  dailyTokens?: number;
}

/** A raise to a ceiling that ends by itself: after `until` the base ceiling is back. */
export interface Boost {
  until: string;
  ratio: number;
}

export interface Ceilings {
  dailyTokens: number;
  dailyCostUsd: number;
  /** Background task types are refused once usage passes this share of the daily token ceiling. */
  backgroundThrottleRatio: number;
  boost?: Boost;
}

export interface GovernorConfig {
  defaults: { provider: string; model: string; maxTokensPerRun: number; maxCostPerRunUsd: number };
  ceilings: Ceilings & {
    /** Spend allowed on paid providers per UTC month. Zero means paid providers are off. */
    monthlyPaidUsd: number;
  };
  /** A walled-off tenant has its own ceilings. Its task types start with `<name>-`. */
  tenants: Record<string, Ceilings>;
  taskTypes: Record<string, TaskDef>;
  providers: Record<string, ProviderDef>;
}

export interface Route {
  taskType: string;
  provider: string;
  providerKind: ProviderKind;
  model: string;
  background: boolean;
  maxTokensPerRun: number;
  maxCostPerRunUsd: number;
  dailyTokens?: number;
}

export type RefusalReason =
  | "provider_key_missing"
  | "paid_provider_ceiling"
  | "daily_token_ceiling"
  | "daily_cost_ceiling"
  | "background_throttled"
  | "task_type_daily_tokens";

export interface Decision {
  allowed: boolean;
  route: Route;
  reason?: RefusalReason;
  detail?: string;
  usageToday: { tokens: number; cost: number };
}

export interface RunRow {
  id: number;
  taskType: string;
  provider: string;
  model: string;
  startedAt: string;
  finishedAt: string | null;
  outcome: "running" | "ok" | "error" | "refused";
  tokensIn: number;
  tokensOut: number;
  cacheReadTokens: number;
  costUsd: number;
  error: string | null;
  meta: Record<string, unknown>;
}

export interface OpenRun {
  run: RunRow;
  route: Route;
}

export interface CloseInput {
  outcome: "ok" | "error";
  tokensIn: number;
  tokensOut: number;
  /** Cache reads are counted at a tenth of their size against the daily allowance. */
  cacheReadTokens?: number;
  estimatedCostUsd: number;
  error?: string | null;
}

export class BudgetRefusedError extends Error {
  readonly code = "budget_refused";
  readonly decision: Decision;
  constructor(decision: Decision) {
    super(`run refused: ${decision.reason} (${decision.detail ?? ""})`);
    this.name = "BudgetRefusedError";
    this.decision = decision;
  }
}

/**
 * The share of a cache read that counts against the daily token allowance. A cache read weighs
 * little on a flat plan, and counting it whole refused background work while the allowance was
 * far from full.
 */
export const CACHE_READ_SHARE = 0.1;

export interface Ledger {
  append(line: Record<string, unknown>): void;
}

export class MemoryLedger implements Ledger {
  readonly lines: Record<string, unknown>[] = [];
  append(line: Record<string, unknown>): void {
    this.lines.push(line);
  }
}

/** Append-only JSON lines, one per run, refusals included. */
export class JsonlFileLedger implements Ledger {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }
  append(line: Record<string, unknown>): void {
    appendFileSync(this.path, `${JSON.stringify(line)}\n`);
  }
}

/** Where runs are recorded. Replace it with a table of the same shape to keep them across restarts. */
export class RunLog {
  readonly rows: RunRow[] = [];

  start(init: Pick<RunRow, "taskType" | "provider" | "model" | "meta">, at: string): RunRow {
    const row: RunRow = {
      id: this.rows.length + 1, ...init, startedAt: at, finishedAt: null, outcome: "running",
      tokensIn: 0, tokensOut: 0, cacheReadTokens: 0, costUsd: 0, error: null,
    };
    this.rows.push(row);
    return row;
  }

  usage(since: string, filter: { taskType?: string; prefix?: string; excludePrefixes?: string[] } = {}) {
    const rows = this.rows.filter(
      (r) =>
        r.startedAt >= since &&
        (filter.taskType === undefined || r.taskType === filter.taskType) &&
        (filter.prefix === undefined || r.taskType.startsWith(filter.prefix)) &&
        !(filter.excludePrefixes ?? []).some((p) => r.taskType.startsWith(p)),
    );
    const sum = (f: (r: RunRow) => number) => rows.reduce((t, r) => t + f(r), 0);
    return {
      tokensIn: sum((r) => r.tokensIn),
      tokensOut: sum((r) => r.tokensOut),
      cacheRead: sum((r) => r.cacheReadTokens),
      cost: sum((r) => r.costUsd),
      runs: rows.length,
    };
  }
}

function countedTokens(t: { tokensIn: number; tokensOut: number; cacheRead: number }): number {
  return Math.round(t.tokensIn + t.tokensOut - t.cacheRead * (1 - CACHE_READ_SHARE));
}

/** Days and months are UTC. Dollar figures are notional on a flat plan. */
function startOfDay(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}

function startOfMonth(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

export interface GovernorOptions {
  config: GovernorConfig;
  log?: RunLog;
  ledger?: Ledger;
  clock?: Clock;
  /** Environment used to see which provider keys exist. */
  env?: Record<string, string | undefined>;
}

/**
 * Cost governor. Every model run is checked before it starts, and a refusal is as typed and
 * logged as a send. Interactive work outlives background work: background task types are refused
 * once usage passes a share of the daily ceiling, before the hard ceiling arrives.
 */
export class CostGovernor {
  readonly log: RunLog;
  readonly ledger: Ledger;
  private readonly config: GovernorConfig;
  private readonly clock: Clock;
  private readonly env: Record<string, string | undefined>;

  constructor(opts: GovernorOptions) {
    this.config = opts.config;
    this.log = opts.log ?? new RunLog();
    this.ledger = opts.ledger ?? new MemoryLedger();
    this.clock = opts.clock ?? (() => Date.now());
    this.env = opts.env ?? process.env;
  }

  private now(): Date {
    return new Date(this.clock());
  }

  route(taskType: string): Route {
    const task = this.config.taskTypes[taskType] ?? {};
    const d = this.config.defaults;
    const provider = task.provider ?? d.provider;
    const def = this.config.providers[provider];
    if (!def) throw new Error(`unknown provider: ${provider}`);
    return {
      taskType,
      provider,
      providerKind: def.kind,
      model: task.model ?? d.model,
      background: task.background ?? false,
      maxTokensPerRun: task.maxTokensPerRun ?? d.maxTokensPerRun,
      maxCostPerRunUsd: task.maxCostPerRunUsd ?? d.maxCostPerRunUsd,
      ...(task.dailyTokens !== undefined ? { dailyTokens: task.dailyTokens } : {}),
    };
  }

  /** The tenant a task type belongs to (its prefix before the dash), if any. */
  tenantOf(taskType: string): string | undefined {
    return Object.keys(this.config.tenants).find((name) => taskType.startsWith(`${name}-`));
  }

  private tenantPrefixes(): string[] {
    return Object.keys(this.config.tenants).map((name) => `${name}-`);
  }

  /** Today's usage against the ceiling a task type is judged by: its tenant's, or the owner's own. */
  usageTodayFor(taskType: string) {
    const tenant = this.tenantOf(taskType);
    const since = startOfDay(this.now());
    const u = tenant
      ? this.log.usage(since, { prefix: `${tenant}-` })
      : this.log.usage(since, { excludePrefixes: this.tenantPrefixes() });
    return { tokens: countedTokens(u), cost: u.cost, runs: u.runs };
  }

  /** The ceilings in force for a task type, with a boost applied only while it lasts. */
  ceilingsFor(taskType: string): Ceilings & { monthlyPaidUsd: number } {
    const tenant = this.tenantOf(taskType);
    const base = tenant ? (this.config.tenants[tenant] as Ceilings) : this.config.ceilings;
    const lift = base.boost && this.now().toISOString() < base.boost.until ? base.boost.ratio : 1;
    return {
      dailyTokens: Math.round(base.dailyTokens * lift),
      dailyCostUsd: base.dailyCostUsd * lift,
      backgroundThrottleRatio: base.backgroundThrottleRatio,
      monthlyPaidUsd: this.config.ceilings.monthlyPaidUsd,
    };
  }

  paidSpendThisMonth(): number {
    const since = startOfMonth(this.now());
    const paid = Object.entries(this.config.providers).filter(([, p]) => p.kind === "paid").map(([n]) => n);
    return this.log.rows
      .filter((r) => r.startedAt >= since && paid.includes(r.provider))
      .reduce((t, r) => t + r.costUsd, 0);
  }

  /** The checks, in a fixed order: key, paid ceiling, daily tokens, daily cost, background, task budget. */
  check(taskType: string): Decision {
    const route = this.route(taskType);
    const ceilings = this.ceilingsFor(taskType);
    const today = this.usageTodayFor(taskType);
    const base = { route, usageToday: { tokens: today.tokens, cost: today.cost } };
    const refuse = (reason: RefusalReason, detail: string): Decision => ({ ...base, allowed: false, reason, detail });

    const keyName = this.config.providers[route.provider]?.envKey;
    if (keyName && !this.env[keyName]) return refuse("provider_key_missing", keyName);
    if (route.providerKind === "paid") {
      const spent = this.paidSpendThisMonth();
      if (spent + route.maxCostPerRunUsd > ceilings.monthlyPaidUsd) {
        return refuse("paid_provider_ceiling", `spent ${spent.toFixed(4)} of ${ceilings.monthlyPaidUsd} this month`);
      }
    }
    if (today.tokens >= ceilings.dailyTokens) return refuse("daily_token_ceiling", `${today.tokens} >= ${ceilings.dailyTokens}`);
    if (today.cost >= ceilings.dailyCostUsd) return refuse("daily_cost_ceiling", `${today.cost.toFixed(4)} >= ${ceilings.dailyCostUsd}`);
    const throttleAt = Math.round(ceilings.dailyTokens * ceilings.backgroundThrottleRatio);
    if (route.background && today.tokens >= throttleAt) return refuse("background_throttled", `${today.tokens} >= ${throttleAt}`);
    if (route.dailyTokens !== undefined) {
      const mine = countedTokens(this.log.usage(startOfDay(this.now()), { taskType }));
      if (mine >= route.dailyTokens) return refuse("task_type_daily_tokens", `${mine} >= ${route.dailyTokens}`);
    }
    return { ...base, allowed: true };
  }

  /**
   * Checks, then opens a run. A refusal writes a run row with outcome refused and a ledger line,
   * then throws BudgetRefusedError so the caller can tell the user.
   */
  open(taskType: string): OpenRun {
    const decision = this.check(taskType);
    const { route } = decision;
    const at = this.now().toISOString();
    const run = this.log.start({ taskType, provider: route.provider, model: route.model, meta: {} }, at);
    if (!decision.allowed) {
      const reason = `${decision.reason}: ${decision.detail ?? ""}`;
      run.outcome = "refused";
      run.finishedAt = at;
      run.error = reason;
      this.ledger.append({ ts: at, run_id: run.id, task_type: taskType, provider: route.provider, model: route.model, outcome: "refused", tokens_in: 0, tokens_out: 0, cost_usd: 0, reason });
      throw new BudgetRefusedError(decision);
    }
    return { run, route };
  }

  /** Records tokens and cost. A run over its per-run budget is flagged, not undone: it already happened. */
  close(open: OpenRun, result: CloseInput): RunRow {
    const overTokens = result.tokensIn + result.tokensOut > open.route.maxTokensPerRun;
    const overCost = result.estimatedCostUsd > open.route.maxCostPerRunUsd;
    const at = this.now().toISOString();
    const run = open.run;
    run.outcome = result.outcome;
    run.finishedAt = at;
    run.tokensIn = result.tokensIn;
    run.tokensOut = result.tokensOut;
    run.cacheReadTokens = result.cacheReadTokens ?? 0;
    run.costUsd = result.estimatedCostUsd;
    run.error = result.error ?? null;
    run.meta = { overBudget: overTokens || overCost ? { tokens: overTokens, cost: overCost } : null };
    this.ledger.append({
      ts: at, run_id: run.id, task_type: run.taskType, provider: run.provider, model: run.model,
      outcome: result.outcome, tokens_in: result.tokensIn, tokens_out: result.tokensOut,
      cost_usd: result.estimatedCostUsd,
      ...(overTokens || overCost ? { reason: `over_budget tokens=${overTokens} cost=${overCost}` } : {}),
    });
    return run;
  }
}

/** Example config for a small invented setup. Replace every figure with your own. */
export const EXAMPLE_GOVERNOR_CONFIG: GovernorConfig = {
  defaults: { provider: "flat-plan", model: "medium", maxTokensPerRun: 4_000, maxCostPerRunUsd: 0.05 },
  ceilings: { dailyTokens: 200_000, dailyCostUsd: 2, backgroundThrottleRatio: 0.6, monthlyPaidUsd: 0 },
  tenants: { annex: { dailyTokens: 50_000, dailyCostUsd: 0.5, backgroundThrottleRatio: 0.5 } },
  taskTypes: {
    "reply-draft": { model: "medium" },
    "digest-summary": { model: "small", background: true },
    "intent-label": { model: "small", dailyTokens: 20_000 },
    "annex-reply-draft": { model: "medium" },
    "annex-digest-summary": { model: "small", background: true },
  },
  providers: {
    "flat-plan": { kind: "subscription" },
    "free-pool": { kind: "free_tier", envKey: "EXAMPLE_FREE_POOL_KEY" },
    metered: { kind: "paid", envKey: "EXAMPLE_METERED_KEY" },
  },
};
