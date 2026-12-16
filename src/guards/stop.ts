import { normalise } from "../normalize.ts";
import { patterns } from "../lists.ts";
import type { Guard, Lists } from "../types.ts";
import { escapeRegExp, latestCustomer } from "./helpers.ts";

/** Words just before a match that turn "stop pinging me" into "don't stop pinging me". */
const NEGATED = /(?:can'?t|cannot|won'?t|don'?t|do not|never|didn'?t|wouldn'?t)\s+(?:ever\s+|please\s+)?$/;

/**
 * True when a message is a stop request: the whole message is a stop word, or a stop phrase
 * stands plainly inside it. The inside phrases are specific on purpose, so "can't stop eating
 * these" and "please don't stop pinging me" do not match.
 */
export function isStopRequest(text: string, lists: Lists): boolean {
  const { plain } = normalise(text);
  if (plain === "") return false;
  const whole = new RegExp(`^(?:${lists.stopWhole.map((w) => escapeRegExp(w)).join("|")})[.!?\\s]*$`, "i");
  if (whole.test(plain)) return true;
  for (const re of patterns(lists.stopInside)) {
    const m = re.exec(plain);
    if (m && !NEGATED.test(plain.slice(0, m.index))) return true;
  }
  return false;
}

/** The newest customer message opts out. The engine also silences the chat on arrival. */
export const optedOut: Guard = (_draft, ctx) => {
  const latest = latestCustomer(ctx.chat);
  return latest && isStopRequest(latest.text, ctx.lists) ? "opted_out" : null;
};
