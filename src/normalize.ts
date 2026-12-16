/**
 * Text clean-up shared by the checks that read words. Untrusted text is folded to one plain form
 * before any pattern runs. There are no look-alike tables: letters from another alphabet are
 * caught by a rule instead (see hasMixedScript).
 */

/** Characters in the Unicode "format" category: zero-width joiners, bidi marks, soft hyphen. */
const FORMAT = /\p{Cf}/gu;

/** Punctuation outside ASCII (category Po or Pd) with a letter or digit on each side. */
const BETWEEN_WORD_CHARS = /(?<=[\p{L}\p{N}])[\p{Po}\p{Pd}](?=[\p{L}\p{N}])/gu;

/**
 * NFKC, format characters removed, lower case. A non-ASCII dot-like mark sitting between two
 * word characters is read as ".", so "shop(raised dot)example" is read as an address.
 */
export function fold(text: string): string {
  return text
    .normalize("NFKC")
    .replace(FORMAT, "")
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(BETWEEN_WORD_CHARS, (ch) => (ch > "\u007f" ? "." : ch))
    .replace(/\s+/g, " ")
    .trim();
}

export interface Normalised {
  /** The folded form. Patterns in the lists are matched against this. */
  plain: string;
}

export function normalise(text: string): Normalised {
  return { plain: fold(text) };
}

const WORD = /[\p{L}\p{M}\p{N}]+/gu;
const LATIN = /\p{Script=Latin}/u;
const OTHER_ALPHABET = /\p{Script=Cyrillic}|\p{Script=Greek}/u;

/**
 * True when one word mixes Latin letters with Cyrillic or Greek ones. A real word almost never
 * does; a disguised one ("p" from one alphabet, the rest from another) always does. A whole word
 * in a single alphabet is fine. This is the mixed-script test from Unicode TR39 (Unicode Security
 * Mechanisms, section on mixed-script detection), in its simplest form.
 */
export function hasMixedScript(text: string): boolean {
  const cleaned = text.normalize("NFKC").replace(FORMAT, "");
  return (cleaned.match(WORD) ?? []).some((w) => LATIN.test(w) && OTHER_ALPHABET.test(w));
}
