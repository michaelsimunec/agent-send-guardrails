import type { Draft, GuardContext, HoldReason, NamedGuard, Reason, SupersededReason, WaitReason } from "./types.ts";
import { SUPERSEDED_REASONS, WAIT_REASONS } from "./types.ts";

/**
 * Runs the guards in order and returns the first reason, or null. A guard that throws counts as
 * a hold: when a check cannot run, nothing is sent.
 */
export function runGuards(guards: readonly NamedGuard[], draft: Draft, ctx: GuardContext): Reason | null {
  for (const guard of guards) {
    try {
      const reason = guard.run(draft, ctx);
      if (reason !== null) return reason;
    } catch {
      return "guard_error";
    }
  }
  return null;
}

/** The same pipeline with one guard removed. Tests use it to prove each guard matters. */
export function without(guards: readonly NamedGuard[], name: string): NamedGuard[] {
  if (!guards.some((g) => g.name === name)) throw new Error(`no guard named ${name}`);
  return guards.filter((g) => g.name !== name);
}

export function isSuperseded(reason: Reason): reason is SupersededReason {
  return (SUPERSEDED_REASONS as readonly string[]).includes(reason);
}

export function isWait(reason: Reason): reason is WaitReason {
  return (WAIT_REASONS as readonly string[]).includes(reason);
}

export function isHold(reason: Reason): reason is HoldReason {
  return !isSuperseded(reason) && !isWait(reason);
}
