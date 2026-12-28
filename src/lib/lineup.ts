/** One mining tier: the model it mines and serves, and what it pays. */
export interface TierModel {
  tier: number;
  flag: string;
  model: string;
  title: string;
  quant: string;
  vram: number;
  /** Tier reward, percent of the miner cut. */
  reward: number;
  /** Minimum inference_reward per request, KRX. */
  minKrx: number;
  /** Model name as the API reports it. */
  name: string;
  /** model_id, lowercase hex. */
  id: string;
  /** Answers decision requests only (max_tokens 0). */
  decision: boolean;
  tag: string;
  blurb: string;
  /** H19: price in 1e-8 USD per 1 000 prompt tokens (node `INFERENCE_PRICES_H19`). */
  usdPerKtok?: number;
  /** H19: context floor of the tier, in tokens. */
  context?: number;
}

/** H18 gate of `networkId` (node `H18_ACTIVATION_DAA`); null when not scheduled. */
export function h18ActivationDaa(networkId: string): number | null {
  if (networkId === "mainnet") return 171_205_000;
  if (networkId === "testnet" || networkId === "testnet-10") return 3_000;
  return null;
}

export const LINEUP_H17: readonly TierModel[] = [
  {
    tier: 0, flag: "--very-light", model: "Qwen3.5-9B", title: "Qwen3.5 9B", quant: "Q5_K_M", vram: 8, reward: 60, minKrx: 0.5,
    name: "qwen3.5-9b-abliterated", id: "bd34568cd89f5f19c6c3a6e1a61b929bc868709409eaad8e672d85f3c1eb5710",
    decision: false, tag: "9B params · uncensored",
    blurb: "Light and unfiltered. Runs on an 8 GB GPU — the entry tier for high-frequency agent calls and synthetic workloads.",
  },
  {
    tier: 1, flag: "--light", model: "GLM-4-9B", title: "GLM-4 9B", quant: "Q6_K", vram: 12, reward: 70, minKrx: 1.0,
    name: "glm-4-9b-0414", id: "fa2f13be0850e26c5ce86c7ac79da85e300c1da8b3290f9a18d47105f1f2140a",
    decision: false, tag: "9B params · uncensored",
    blurb: "Balanced reasoning and speed, no corporate filters. Suitable for complex queries, on-chain agent decisions, and multi-step logic.",
  },
  {
    tier: 2, flag: "(default)", model: "Gemma-4-12B", title: "Gemma-4 12B", quant: "Q6_K", vram: 16, reward: 80, minKrx: 1.5,
    name: "gemma-4-12b-abliterated", id: "399984045600f7d58d1b2cf01e6a4bf466fa15c7ac31bd0dd1a71e003b617cc6",
    decision: false, tag: "12B params · uncensored",
    blurb: "Unfiltered mid-tier for 16 GB cards. Strong general reasoning and instruction-following, sitting between the 9B tier and Qwen3.8-27B.",
  },
  {
    tier: 3, flag: "--high", model: "Qwen3.8-27B", title: "Qwen3.8 27B", quant: "Q4_K", vram: 24, reward: 90, minKrx: 2.0,
    name: "qwen3.8-27b", id: "73740b443bdc00afda5fa34eb9999d3fea77dcc3f6de238fab701394cdc96fb3",
    decision: false, tag: "27B params · uncensored",
    blurb: "High-fidelity reasoning at scale, unrestricted. Deep analysis, code generation and long-context understanding on a single 24 GB card.",
  },
  {
    tier: 4, flag: "--very-high", model: "Kimi-Linear-48B", title: "Kimi-Linear 48B", quant: "Q4_K_M", vram: 32, reward: 100, minKrx: 2.5,
    name: "kimi-linear-48b", id: "3dc09358ad75c6ef0c9c86ee4f47c4d6acda961fecbd0e4f9cf55e8f0fdffddb",
    decision: false, tag: "48B params (MoE) · uncensored",
    blurb: "State-of-the-art open MoE, fully unfiltered — 48B total, 3B active per token. The Q4_K_M quant fits a single 32 GB card. Reserved for the most demanding autonomous agent workflows.",
  },
];

export const LINEUP_H18: readonly TierModel[] = [
  {
    tier: 0, flag: "--very-light", model: "Kev-4B", title: "Kev 4B", quant: "Q8_0", vram: 8, reward: 45, minKrx: 0.5,
    name: "kev-4b", id: "d32575e61af49d71fa6c310f6d6befe1fe4ba9e384bc03a16181940e5ceb5251",
    decision: true, tag: "4B params · decision model",
    blurb: "Built for on-chain agent decisions: a structured verdict instead of free text. Runs on an 8 GB GPU — the entry tier for high-frequency agent calls.",
  },
  {
    tier: 1, flag: "--light", model: "GLiDE-9B", title: "GLiDE 9B", quant: "Q8_0", vram: 12, reward: 60, minKrx: 1.0,
    name: "glide-9b", id: "d5a0880f9f329233f2e21dcf1dc9cc4381048003200961bb9c47cd67995f7181",
    decision: true, tag: "9B params · decision model",
    blurb: "The stronger decision model: long states (up to 40K tokens per question), sharper on agent traces and documents. Runs on a 12 GB GPU. Built with Fastino GLiDE.",
  },
  {
    tier: 2, flag: "(default)", model: "Gemma-4-26B-A4B", title: "Gemma-4 26B A4B", quant: "IQ4_XS", vram: 16, reward: 75, minKrx: 1.5,
    name: "gemma-4-26b-a4b", id: "01e32fef397f94ef3e0472720fad5a56dc3959529d104a354aaeb39b84e0b5f0",
    decision: false, tag: "26B params (MoE) · uncensored",
    blurb: "A 26B mixture-of-experts with 4B active per token, on a 16 GB card. Fast and unfiltered, with strong reasoning for its size.",
  },
  {
    tier: 3, flag: "--high", model: "Inkling-2-Mini", title: "Inkling 2 Mini", quant: "Q5_K", vram: 24, reward: 85, minKrx: 2.0,
    name: "inkling-2-mini", id: "2a75de62c385b4e13408077f387d1c096188f64829e3cec431a928be5445ad8a",
    decision: false, tag: "looped model · uncensored",
    blurb: "A looped transformer on a single 24 GB card: its core layers run several passes per token for deeper reasoning, without corporate filters.",
  },
  {
    tier: 4, flag: "--very-high", model: "Qwen3.8-27B TURBO", title: "Qwen3.8 27B TURBO", quant: "Q8_0", vram: 32, reward: 95, minKrx: 2.5,
    name: "qwen3.8-27b-turbo", id: "7b14b0b4aac301692a393d5c0746a8b73cc550d1fb5fde4aa99fe945bb267c15",
    decision: false, tag: "27B params · uncensored",
    blurb: "Qwen3.8 27B at Q8_0 on 32 GB cards: near-lossless reasoning, code generation and long-context work, with concise answers.",
  },
  {
    tier: 5, flag: "--ultra", model: "Ling-3.2-air", title: "Ling 3.2 air", quant: "IQ4_XS", vram: 80, reward: 250, minKrx: 2.75,
    name: "ling-3.2-air", id: "750e12bed07fd6c4975f67067a8dfd3cc356b42a4ea70a7c3618f1baa9f82931",
    decision: false, tag: "MoE, 512 experts · uncensored",
    blurb: "Datacenter tier for 80 GB cards such as the H100 and A100: a 124B mixture-of-experts with hybrid linear attention, fast on long contexts.",
  },
  {
    tier: 6, flag: "--very-ultra", model: "GLM-5.3-Flash", title: "GLM-5.3 Flash", quant: "IQ2_XXS", vram: 96, reward: 280, minKrx: 3.0,
    name: "glm-5.3-flash", id: "3660760659df7f1726c047de0b305462dcd4b22911622c03beee10cd29469967",
    decision: false, tag: "MoE, 288 experts · uncensored",
    blurb: "Datacenter tier for 96 GB cards such as the RTX PRO 6000 Blackwell. A large frontier MoE for the most demanding agent workflows.",
  },
  {
    tier: 7, flag: "--max", model: "DeepSeek-V4.1-Flash", title: "DeepSeek-V4.1 Flash", quant: "IQ2_XXS", vram: 141, reward: 540, minKrx: 4.0,
    name: "deepseek-v4.1-flash", id: "5b58145dacfc8565254f256ba00e9ee991d99958aeb133876768b13776ccbd75",
    decision: false, tag: "MoE, 384 experts · uncensored",
    blurb: "Top tier for 141 GB cards such as the H200. The largest model on the network; its Engram tables (~110 GB) are read from host RAM.",
  },
];

/** H19 gate of `networkId` (node `H19_ACTIVATION_DAA`); null when not scheduled. */
export function h19ActivationDaa(networkId: string): number | null {
  if (networkId === "mainnet") return 189_350_000;
  if (networkId === "testnet" || networkId === "testnet-10") return 3_000;
  return null;
}

/** Whether H19 is live at `daa` on `networkId`. Unknown height = not live. */
export function isH19Active(networkId: string, daa: number | null | undefined): boolean {
  const gate = h19ActivationDaa(networkId);
  return gate !== null && daa != null && daa >= gate;
}

/** Prompt tokens an H19 request pays for, at least. */
export const PRICE_MIN_TOKENS_H19 = 1_000;
/** Sealed prompt bytes that cost one prompt token, at least. */
export const PRICE_BYTES_PER_TOKEN_H19 = 4;
/** Context tokens the node reserves beyond the prompt and the answer. */
const CONTEXT_OVERHEAD_TOKENS = 512;
/** Price of one token of `max_tokens`, in prompt tokens. */
export const ANSWER_PRICE_FACTOR_H19 = 6;
/** Units of a KRX rate per USD: 1e-10 USD per KRX (node `RATE_UNITS_PER_USD`). */
const RATE_UNITS_PER_USD = 10_000_000_000n;
/** KRX rate before the first publication, 0.00038 USD (node `KRX_RATE_INITIAL`). */
export const KRX_RATE_INITIAL = 3_800_000;

/**
 * Prompt tokens an H19 request to `model` announces for an estimate of `tokens`: the paid minimum is
 * always announced, and no more than the context holds next to the answer.
 */
export function announcedTokens(model: TierModel, tokens: number, maxTokens: number): number {
  const room = (model.context ?? Infinity) - maxTokens - CONTEXT_OVERHEAD_TOKENS;
  return Math.max(1, Math.min(Math.max(tokens, PRICE_MIN_TOKENS_H19), room));
}

/**
 * `(reward, fee)` in sompi of an H19 request to `model` whose prompt takes `sealedLen` bytes and
 * announces `promptTokens`, for `maxTokens` of answer at `rate` (node `inference_price_h19`): nine tenths reward, one tenth fee.
 */
export function requestPriceH19(model: TierModel, sealedLen: number, promptTokens: number, maxTokens: number, rate: number): { reward: number; fee: number } {
  if (model.usdPerKtok === undefined) throw new Error(`${model.model} has no H19 price`);
  const prompt = Math.max(promptTokens, Math.ceil(sealedLen / PRICE_BYTES_PER_TOKEN_H19), PRICE_MIN_TOKENS_H19);
  const units = BigInt(prompt) + BigInt(maxTokens) * BigInt(ANSWER_PRICE_FACTOR_H19);
  const divisor = BigInt(Math.max(1, rate));
  const price = (BigInt(model.usdPerKtok) * units * (RATE_UNITS_PER_USD / 1_000n) + divisor - 1n) / divisor;
  const fee = (price + 9n) / 10n;
  return { reward: Number(price - fee), fee: Number(fee) };
}

/** KRX of a reference request (1 000 prompt tokens, 256 tokens of answer) at `KRX_RATE_INITIAL`. */
const referenceKrx = (usdPerKtok: number) =>
  Math.ceil((usdPerKtok * (PRICE_MIN_TOKENS_H19 + 256 * ANSWER_PRICE_FACTOR_H19) * 1e7) / KRX_RATE_INITIAL) / 1e8;

const h18Tier = (tier: number) => LINEUP_H18.find((m) => m.tier === tier)!;

export const LINEUP_H19: readonly TierModel[] = [
  { ...h18Tier(0), reward: 25, usdPerKtok: 500, context: 65_536, minKrx: referenceKrx(500) },
  { ...h18Tier(1), reward: 40, usdPerKtok: 800, context: 65_536, minKrx: referenceKrx(800) },
  {
    ...h18Tier(2), quant: "IQ3_M", reward: 55, usdPerKtok: 1_000, context: 65_536, minKrx: referenceKrx(1_000),
    name: "gemma-4-26b-a4b-iq3m", id: "6cff8b8ada1290d69d8ca16402acde294ac456aa9cff9f92cf6102484c6aeaaa",
  },
  {
    tier: 3, flag: "--high", model: "Cerno-27B", title: "Cerno 27B", quant: "Q4_K_M", vram: 24, reward: 60, minKrx: referenceKrx(1_300),
    name: "cerno-27b", id: "f55836732daa1f6ae8306806219c87ff05ee276315a06b25f3e89804425c612a",
    decision: true, tag: "27B params · decision model", usdPerKtok: 1_300, context: 65_536,
    blurb: "The strongest decision model of the network, on a single 24 GB card: structured verdicts over long agent states.",
  },
  {
    ...h18Tier(3), tier: 4, flag: "--very-high", quant: "Q6_K", vram: 32, reward: 95, usdPerKtok: 1_600, context: 65_536,
    minKrx: referenceKrx(1_600), name: "inkling-2-mini-q6k", id: "0e30982fcbbdca3b388296e912fac562add3ea484aa2e5d29628f65fe014bdf2",
  },
  {
    tier: 5, flag: "--ultra", model: "Qwen4-35B-A3B", title: "Qwen4 35B A3B", quant: "Q8_0", vram: 48, reward: 200, minKrx: referenceKrx(1_700),
    name: "qwen4-35b-a3b", id: "24b29f5768b34e653c2293c92f985334ba004ac50942451f1963c394896def2d",
    decision: false, tag: "35B params (MoE) · agents and code", usdPerKtok: 1_700, context: 65_536,
    blurb: "A 35B mixture-of-experts with 3B active per token, near-lossless at Q8_0 on 48 GB cards. Strong on agent workflows and code.",
  },
  { ...h18Tier(5), tier: 6, flag: "--very-ultra", reward: 350, usdPerKtok: 1_900, context: 65_536, minKrx: referenceKrx(1_900) },
  { ...h18Tier(6), tier: 7, flag: "--max", reward: 400, usdPerKtok: 2_200, context: 65_536, minKrx: referenceKrx(2_200) },
  {
    ...h18Tier(7), model: "DeepSeek-V4.1-Flash-1214", title: "DeepSeek-V4.1 Flash 1214", name: "deepseek-v4.1-flash-1214", id: "e85304ced8a86a049989922ad49b0ad2ddd552291660af6735c02be373201d67", tier: 8, flag: "--very-max", reward: 1_200, usdPerKtok: 2_500, context: 65_536, minKrx: referenceKrx(2_500) },
];

/** Network minimum fee of a standard transaction, in sompi: 0.3 KRX, 0.003 KRX once H19 is live. */
export function minimumTxFeeSompi(networkId: string, daa: number | null | undefined): number {
  return isH19Active(networkId, daa) ? 300_000 : 30_000_000;
}

/** Mempool minimum fee of a native transaction, in sompi: from H19 it also follows the transaction's mass. */
export function transactionFeeSompi(networkId: string, daa: number | null | undefined, inputs: number, outputs: number): number {
  const flat = minimumTxFeeSompi(networkId, daa);
  return isH19Active(networkId, daa) ? Math.max(flat, (100 + 1_120 * inputs + 420 * outputs) * 100) : flat;
}

/** Whether H18 is live at `daa` on `networkId`. Unknown height = not live. */
export function isH18Active(networkId: string, daa: number | null | undefined): boolean {
  const gate = h18ActivationDaa(networkId);
  return gate !== null && daa != null && daa >= gate;
}

/** The lineup mined and served at `daa` on `networkId`. */
export function lineupAt(networkId: string, daa: number | null | undefined): readonly TierModel[] {
  return isH19Active(networkId, daa) ? LINEUP_H19 : isH18Active(networkId, daa) ? LINEUP_H18 : LINEUP_H17;
}

/** Every model of every era, for labelling past requests. */
export const ALL_MODELS: readonly TierModel[] = [...LINEUP_H17, ...LINEUP_H18, ...LINEUP_H19];

/** `id` as shown on cards: first 8 and last 6 hex digits. */
export const shortId = (id: string) => `${id.slice(0, 8)}...${id.slice(-6)}`;
