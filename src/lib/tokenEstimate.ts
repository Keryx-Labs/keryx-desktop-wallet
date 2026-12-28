import type { DecisionRequest } from "./decision";

/** Letters and digits past which a run without a break is not read as words. */
const LONG_RUN = 30;
/** Tokens the template of a decision adds to each option, at most. */
const OPTION_TOKENS = 8;
/** Longest request, in characters, the Cerno prompt repeats (node `CERNO_REPEAT_CHARS`). */
const CERNO_REPEAT_CHARS = 10_500;

const wordCost = (n: number) => (n === 0 ? 0 : n <= 14 ? 10 + Math.max(0, n - 4) : 5 * n);
const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/**
 * Tokens `text` takes with any model of the lineup, rounded up by a fifth. Calibrated on their
 * tokenizers; must match the node CLI's `token_estimate`.
 */
export function tokenEstimate(text: string): number {
  // in tenths of a token
  let tenths = 0;
  let letters = 0;
  let run = 0;
  let cost = 0;
  let last = "";
  const close = () => {
    cost += wordCost(letters);
    tenths += run > LONG_RUN ? Math.max(cost, 9 * run) : cost;
    letters = run = cost = 0;
  };
  for (const c of text) {
    const o = c.codePointAt(0)!;
    const digit = o >= 48 && o <= 57;
    const upper = o >= 65 && o <= 90;
    const lower = o >= 97 && o <= 122;
    if (digit || upper || lower) {
      if (digit || (upper && last === "lower")) {
        cost += wordCost(letters);
        letters = 0;
      }
      if (digit) cost += 10;
      else letters++;
      run++;
      last = digit ? "digit" : upper ? "upper" : "lower";
      continue;
    }
    close();
    if (c === " ") {
      tenths += last === "space" || last === "line" ? 2 : 0;
      last = "space";
    } else if (c === "\n" || c === "\t" || c === "\r") {
      tenths += last === "line" ? 3 : 8;
      last = "line";
    } else if (o < 0x80) {
      tenths += last === "sign" ? 6 : 9;
      last = "sign";
    } else {
      tenths += o < 0x250 ? 12 : o < 0x590 ? 8 : o < 0x900 ? 11 : o < 0x10000 ? 12 : 30;
      last = "other";
    }
  }
  close();
  return Math.min(Math.ceil((tenths * 12) / 100), utf8Length(text));
}

/** Tokens the prompt of a decision takes on `tier`, its template left out. Cerno reads a short request twice. */
export function decisionTokenEstimate(request: DecisionRequest, tier: number): number {
  const texts = [request.state, request.instructions, ...request.options.flatMap((o) => [o.key, o.description])];
  const tokens = texts.reduce((sum, t) => sum + tokenEstimate(t), 0) + request.options.length * OPTION_TOKENS;
  const chars = texts.reduce((sum, t) => sum + Array.from(t).length, 0);
  return tier === 3 && chars <= CERNO_REPEAT_CHARS ? 2 * tokens : tokens;
}
