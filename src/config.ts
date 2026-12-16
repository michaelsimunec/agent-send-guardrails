import type { EngineConfig } from "./types.ts";

const MINUTE = 60_000;

/**
 * Example values for a small invented shop. Every number here is a choice to make for your own
 * channel and its platform rules, not a recommendation.
 */
export const DEFAULT_CONFIG: EngineConfig = {
  guards: {
    loopRepeatCount: 4,
    autoRepliesInLoopWindow: 5,
    loopWindowMs: 12 * MINUTE,
    maxPartChars: 220,
    maxParts: 2,
    duplicateTextLimit: 4,
    injectionLookback: 5,
  },
  pacing: {
    delayMinMs: 15_000,
    delayMaxMs: 75_000,
    chatHourlyCap: 6,
    chatDailyCap: 20,
    firstRepliesPerHour: 12,
    minGapSameChatMs: 15_000,
    minGapAnyChatMs: 5_000,
    minGapBetweenPartsMs: 2_500,
  },
};

export function withConfig(partial: {
  guards?: Partial<EngineConfig["guards"]>;
  pacing?: Partial<EngineConfig["pacing"]>;
}): EngineConfig {
  return {
    guards: { ...DEFAULT_CONFIG.guards, ...partial.guards },
    pacing: { ...DEFAULT_CONFIG.pacing, ...partial.pacing },
  };
}
