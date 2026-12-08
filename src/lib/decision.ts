// Decision requests (H18 tier 0). Mirrors verifiable-inference `decision.rs`.

const REQUEST_MAGIC = [0x4b, 0x58, 0x44, 0x51]; // "KXDQ"
const ANSWER_MAGIC = [0x4b, 0x58, 0x44, 0x41]; // "KXDA"
const REQUEST_VERSION = 1;
export const MAX_DECISION_OPTIONS = 255;
const MAX_OPTION_FIELD_BYTES = 0xffff;

export type DecisionKind = "choice" | "score" | "yesno";

const KIND_CODE: Record<DecisionKind, number> = { choice: 0, score: 1, yesno: 2 };

export interface DecisionOption {
  key: string;
  description: string;
}

export interface DecisionRequest {
  kind: DecisionKind;
  state: string;
  instructions: string;
  options: DecisionOption[];
}

const utf8 = (s: string) => new TextEncoder().encode(s);

function putStr(out: number[], s: string, wide: boolean): void {
  const b = utf8(s);
  if (wide) {
    out.push(b.length & 0xff, (b.length >>> 8) & 0xff, (b.length >>> 16) & 0xff, (b.length >>> 24) & 0xff);
  } else {
    if (b.length > MAX_OPTION_FIELD_BYTES) throw new Error("An option is too long.");
    out.push(b.length & 0xff, (b.length >>> 8) & 0xff);
  }
  for (const x of b) out.push(x);
}

/** `"KXDQ" [version] [type] [state: u32 len] [instructions: u32 len] [n] n × ([key: u16 len] [description: u16 len])`. */
export function encodeDecisionRequest(r: DecisionRequest): Uint8Array {
  if (r.options.length === 0 || r.options.length > MAX_DECISION_OPTIONS) {
    throw new Error(`A decision needs 1 to ${MAX_DECISION_OPTIONS} options.`);
  }
  const out: number[] = [...REQUEST_MAGIC, REQUEST_VERSION, KIND_CODE[r.kind]];
  putStr(out, r.state, true);
  putStr(out, r.instructions, true);
  out.push(r.options.length);
  for (const o of r.options) {
    putStr(out, o.key, false);
    putStr(out, o.description, false);
  }
  return new Uint8Array(out);
}

/** Inverse of `encodeDecisionRequest`; null when `b` is not a decision request. */
export function decodeDecisionRequest(b: Uint8Array): DecisionRequest | null {
  if (b.length < 6 || REQUEST_MAGIC.some((x, i) => b[i] !== x) || b[4] !== REQUEST_VERSION) return null;
  const kind = (Object.keys(KIND_CODE) as DecisionKind[]).find((k) => KIND_CODE[k] === b[5]);
  if (!kind) return null;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const text = new TextDecoder();
  let at = 6;
  const take = (wide: boolean): string | null => {
    const w = wide ? 4 : 2;
    if (at + w > b.length) return null;
    const len = wide ? view.getUint32(at, true) : view.getUint16(at, true);
    at += w;
    if (at + len > b.length) return null;
    const s = text.decode(b.subarray(at, at + len));
    at += len;
    return s;
  };
  const state = take(true);
  const instructions = take(true);
  if (state === null || instructions === null || at >= b.length) return null;
  const n = b[at++];
  const options: DecisionOption[] = [];
  for (let i = 0; i < n; i++) {
    const key = take(false);
    const description = take(false);
    if (key === null || description === null) return null;
    options.push({ key, description });
  }
  return n > 0 && at === b.length ? { kind, state, instructions, options } : null;
}

/** Plain-text view of a decision request. */
export function decisionRequestText(r: DecisionRequest): string {
  const head = [r.state, r.instructions].filter((s) => s.trim().length > 0).join("\n\n");
  return `${head}\n\nOptions:\n${r.options.map((o) => `  ${optionLabel(r.kind, o)}`).join("\n")}`;
}

/** Plain-text view of a decision answer: the chosen option, then every option with its probability. */
export function decisionAnswerText(r: DecisionRequest, answer: DecisionAnswer): string | null {
  if (answer.scores.length !== r.options.length) return null;
  const p = probabilities(answer.scores);
  const best = p.indexOf(Math.max(...p));
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`.padStart(6);
  const rows = r.options.map((o, i) => `${i === best ? "→" : " "} ${pct(p[i])}  ${optionLabel(r.kind, o)}`);
  return `${optionLabel(r.kind, r.options[best])} (${pct(p[best]).trim()})\n\n${rows.join("\n")}`;
}

/** Options of a request from one option per line ("key: description" for a choice). */
export function parseOptions(kind: DecisionKind, lines: string): DecisionOption[] {
  if (kind === "yesno") return [{ key: "false", description: "" }, { key: "true", description: "" }];
  const rows = lines.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  if (kind === "score") return rows.map((description, i) => ({ key: String(i + 1), description }));
  return rows.map((row) => {
    const at = row.indexOf(":");
    return at > 0 ? { key: row.slice(0, at).trim(), description: row.slice(at + 1).trim() } : { key: row, description: "" };
  });
}

export interface DecisionAnswer {
  positions: number[];
  scores: number[];
}

/** `"KXDA" [n] n × [position: u32] n × [score: f32]`. */
export function decodeDecisionAnswer(b: Uint8Array): DecisionAnswer | null {
  if (b.length < 5 || ANSWER_MAGIC.some((x, i) => b[i] !== x)) return null;
  const n = b[4];
  if (n === 0 || b.length !== 5 + 8 * n) return null;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const positions = Array.from({ length: n }, (_, i) => view.getUint32(5 + 4 * i, true));
  const scores = Array.from({ length: n }, (_, i) => view.getFloat32(5 + 4 * (n + i), true));
  return { positions, scores };
}

/** Softmax of the scores at temperature `t`. */
export function probabilities(scores: number[], t = 1): number[] {
  const m = Math.max(...scores);
  const e = scores.map((s) => Math.exp((s - m) / t));
  const sum = e.reduce((a, v) => a + v, 0);
  return e.map((v) => v / sum);
}

/** Label of an option as the user wrote it. */
export function optionLabel(kind: DecisionKind, o: DecisionOption): string {
  if (kind === "yesno") return o.key === "true" ? "yes" : "no";
  if (kind === "score") return `${o.key}. ${o.description}`;
  return o.description ? `${o.key}: ${o.description}` : o.key;
}

/** Markdown of a decision answer: the chosen option, then every option with its probability. */
export function formatDecision(kind: DecisionKind, options: DecisionOption[], answer: DecisionAnswer): string | null {
  if (answer.scores.length !== options.length) return null;
  const p = probabilities(answer.scores);
  const best = p.indexOf(Math.max(...p));
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const rows = options.map((o, i) => `| ${i === best ? "**" + optionLabel(kind, o) + "**" : optionLabel(kind, o)} | ${pct(p[i])} |`);
  return `**${optionLabel(kind, options[best])}** (${pct(p[best])})\n\n| option | probability |\n|---|---|\n${rows.join("\n")}`;
}
