import { normalise } from "../normalize.ts";
import { patterns } from "../lists.ts";
import type { Guard } from "../types.ts";

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/;
const SPELLED_EMAIL = /[a-z0-9._-]+\s*\(at\)\s*[a-z0-9-]+(?:\s*(?:\(dot\)|\bdot\b)\s*[a-z]{2,})+/;
const DATE = /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}[/.]\d{1,2}[/.]\d{2,4}\b/g;
const DIGIT_RUN = /\+?\d(?:[\s().-]{0,3}\d){5,}/g;
const DIGIT_WORDS = /(?:\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)\b[\s,.-]*){6,}/;
const MIN_PHONE_DIGITS = 7;

function hasPhoneLikeRun(plain: string): boolean {
  const withoutDates = plain.replace(DATE, " ");
  for (const run of withoutDates.match(DIGIT_RUN) ?? []) {
    if (run.replace(/\D/g, "").length >= MIN_PHONE_DIGITS) return true;
  }
  return DIGIT_WORDS.test(withoutDates);
}

/** Emails, phone-like digit runs, handles that are not ours, and "let's move to another app" wording. */
export const contactDetails: Guard = (draft, ctx) => {
  const { plain } = normalise(draft.text);
  if (EMAIL.test(plain) || SPELLED_EMAIL.test(plain)) return "contact_details";
  if (hasPhoneLikeRun(plain)) return "contact_details";
  const own = new Set(ctx.lists.ownHandles.map((h) => h.toLowerCase()));
  for (const token of plain.split(" ")) {
    const handle = token.replace(/^[("'[]+/, "");
    if (handle.startsWith("@") && handle.length > 2 && !own.has(handle.replace(/[)"'\].,;:!?]+$/, ""))) {
      return "contact_details";
    }
  }
  return patterns(ctx.lists.offPlatform).some((re) => re.test(plain)) ? "contact_details" : null;
};
