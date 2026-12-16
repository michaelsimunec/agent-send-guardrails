import { createHash, randomBytes } from "node:crypto";
import type { Clock } from "./types.ts";

/** What a tool can do to the world. Anything that leaves the system is write_external. */
export type SideEffect = "read" | "write_internal" | "write_external";

/** Thrown when a write_external tool runs without a valid approval token. */
export class ApprovalRequiredError extends Error {
  readonly code = "approval_required";
  readonly toolName: string;
  /** A plain statement of exactly what would be sent and to whom. */
  readonly summary: string;
  constructor(toolName: string, summary: string) {
    super(`approval required: ${toolName}`);
    this.name = "ApprovalRequiredError";
    this.toolName = toolName;
    this.summary = summary;
  }
}

/** Thrown when a risky call waits for a strong confirmation (a passkey or biometric prompt). */
export class ConfirmRequiredError extends Error {
  readonly code = "confirm_required";
  readonly toolName: string;
  readonly summary: string;
  readonly confirm: { id: string; url: string };
  constructor(toolName: string, summary: string, confirm: { id: string; url: string }) {
    super(`confirm required: ${toolName}`);
    this.name = "ConfirmRequiredError";
    this.toolName = toolName;
    this.summary = summary;
    this.confirm = confirm;
  }
}

export class ToolInputError extends Error {
  constructor(toolName: string, detail: string) {
    super(`bad input for ${toolName}: ${detail}`);
    this.name = "ToolInputError";
  }
}

export const APPROVAL_TTL_MS = 60 * 60 * 1000;

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

export function hashInput(input: unknown): string {
  return createHash("sha256").update(stableStringify(input)).digest("hex");
}

export interface PendingApproval {
  token: string;
  toolName: string;
  inputHash: string;
  summary: string;
  createdAt: number;
  expiresAt: number;
}

/**
 * In-memory approval store. A token is random, bound to one tool and the exact input, expires
 * after an hour and is used up by its first successful use. It is not kept on disk: an approval
 * that outlives the process should be asked for again.
 */
export class ApprovalStore {
  private readonly pending = new Map<string, PendingApproval>();

  private readonly clock: Clock;

  constructor(clock: Clock = () => Date.now()) {
    this.clock = clock;
  }

  request(toolName: string, input: unknown, summary: string): PendingApproval {
    const createdAt = this.clock();
    const approval: PendingApproval = {
      token: randomBytes(16).toString("hex"),
      toolName,
      inputHash: hashInput(input),
      summary,
      createdAt,
      expiresAt: createdAt + APPROVAL_TTL_MS,
    };
    this.pending.set(approval.token, approval);
    return approval;
  }

  /** True, and the token is spent, only if it matches this tool and input and has not expired. */
  consume(token: string, toolName: string, input: unknown): boolean {
    const approval = this.pending.get(token);
    if (!approval) return false;
    if (approval.expiresAt <= this.clock()) {
      this.pending.delete(token);
      return false;
    }
    if (approval.toolName !== toolName || approval.inputHash !== hashInput(input)) return false;
    this.pending.delete(token);
    return true;
  }

  get size(): number {
    return this.pending.size;
  }
}

/** A hook that parks a call as a waiting confirmation. Returning null means confirmations are only logged. */
export type ConfirmHook = (toolName: string, input: unknown, summary: string) => { id: string; url: string } | null;

export interface Tool<I, O> {
  name: string;
  description: string;
  /** May depend on the input: the same tool can be safe or external depending on its arguments. */
  sideEffect: SideEffect | ((input: I) => SideEffect);
  parseInput(raw: unknown): I;
  parseOutput(raw: unknown): O;
  /** A plain statement of exactly what would happen, shown to the person approving. */
  describe(input: I): string;
  /** Return a summary to demand a strong confirmation for this call, or null for none. */
  strong?(input: I): string | null;
  run(input: I): O | Promise<O>;
}

export interface CallContext {
  approvalToken?: string;
  /** Set by the confirmation flow once the person has confirmed this exact call. */
  confirmed?: boolean;
}

/**
 * The single place tools run. invoke() validates input, requires an approval for anything that
 * leaves the system, demands a strong confirmation where a tool asks for one, and validates output.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, Tool<never, unknown>>();
  private confirmHook: ConfirmHook | undefined;
  /** Strong calls let through because no confirmation is enforced (log mode). */
  readonly unconfirmedLog: { toolName: string; summary: string }[] = [];

  private readonly approvals: ApprovalStore;
  private readonly mode: "on" | "log";

  constructor(approvals: ApprovalStore, mode: "on" | "log" = "on") {
    this.approvals = approvals;
    this.mode = mode;
  }

  setConfirmHook(hook: ConfirmHook | undefined): void {
    this.confirmHook = hook;
  }

  register<I, O>(tool: Tool<I, O>): this {
    if (this.tools.has(tool.name)) throw new Error(`tool already registered: ${tool.name}`);
    this.tools.set(tool.name, tool as unknown as Tool<never, unknown>);
    return this;
  }

  private require(name: string): Tool<unknown, unknown> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`no such tool: ${name}`);
    return tool as unknown as Tool<unknown, unknown>;
  }

  /** The statement to show before asking for approval. */
  describeCall(name: string, raw: unknown): string {
    const tool = this.require(name);
    return tool.describe(tool.parseInput(raw));
  }

  /** Asks for an approval for exactly this call. The person sees the summary, then the token is handed back. */
  requestApproval(name: string, raw: unknown): PendingApproval {
    const tool = this.require(name);
    const input = tool.parseInput(raw);
    return this.approvals.request(name, input, tool.describe(input));
  }

  async invoke(name: string, raw: unknown, ctx: CallContext = {}): Promise<unknown> {
    const tool = this.require(name);
    const input = tool.parseInput(raw);
    const effect = typeof tool.sideEffect === "function" ? tool.sideEffect(input) : tool.sideEffect;
    if (effect === "write_external") {
      const ok = ctx.approvalToken ? this.approvals.consume(ctx.approvalToken, name, input) : false;
      if (!ok) throw new ApprovalRequiredError(name, tool.describe(input));
    }
    if (tool.strong && ctx.confirmed !== true) {
      const summary = tool.strong(input);
      if (summary) {
        if (this.mode === "on") {
          // With no hook, nothing can confirm, so the call is refused rather than run.
          if (!this.confirmHook) throw new ConfirmRequiredError(name, summary, { id: "", url: "" });
          const parked = this.confirmHook(name, input, summary);
          if (parked) throw new ConfirmRequiredError(name, summary, parked);
        }
        this.unconfirmedLog.push({ toolName: name, summary });
      }
    }
    return tool.parseOutput(await tool.run(input));
  }
}
