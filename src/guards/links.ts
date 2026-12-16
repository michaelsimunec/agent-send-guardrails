import { fold, normalise } from "../normalize.ts";
import type { Guard } from "../types.ts";
import { escapeRegExp } from "./helpers.ts";

const LEADING = /^[("'[]+/;
const TRAILING = /[)"'\].,;:!?]+$/;

/**
 * Blanks out allow-listed links. The text is split on whitespace and each token, minus
 * punctuation at its edges, must equal an allowed link exactly. Matching is on the raw text, so a
 * link written with look-alike letters or hidden characters stays visible to the detector, and so
 * does one with a path, query string or fragment added.
 */
export function stripAllowedLinks(raw: string, allowed: string[]): string {
  const exact = new Set(allowed.map((l) => l.toLowerCase()));
  return raw
    .toLowerCase()
    .split(/(\s+)/)
    .map((token) => (exact.has(token.replace(LEADING, "").replace(TRAILING, "")) ? " " : token))
    .join("");
}

function addressPatterns(tlds: string[]): RegExp[] {
  const t = tlds.map(escapeRegExp).join("|");
  return [
    /[a-z][a-z0-9+.-]*:\/\//,
    /\bwww\b/,
    new RegExp(`\\b[a-z0-9-]{2,}(?:\\.[a-z0-9-]+)*\\.(?:${t})(?![a-z0-9-])`),
    /\b[a-z0-9-]{2,}\.[a-z]{2,}[/?#:]/,
    new RegExp(`\\b[a-z0-9-]{2,}(?:\\s+dot\\s+|\\s*\\(dot\\)\\s*)(?:${t})\\b`),
  ];
}

export function looksLikeAddress(raw: string, tlds: string[]): boolean {
  const { plain } = normalise(raw);
  const patternList = addressPatterns(tlds);
  return patternList.some((re) => re.test(plain));
}

/** Only exact, whole, allow-listed links may appear. Anything else that reads as an address holds. */
export const linkAllowList: Guard = (draft, ctx) => {
  const remainder = stripAllowedLinks(draft.text, ctx.lists.allowedLinks);
  return looksLikeAddress(remainder, ctx.lists.topLevelDomains) ? "link_not_allowed" : null;
};

export { fold };
