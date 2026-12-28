import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { wallet, formatKrx } from "../lib/wallet";
import { useWalletState } from "../lib/useWallet";
import { Select } from "../components/Select";
import { MIN_AI_REQUEST_PRIORITY_FEE, h14ActivationDaa, h15ActivationDaa } from "../lib/aiRequest";
import { ALL_MODELS, announcedTokens, isH19Active, KRX_RATE_INITIAL, lineupAt, requestPriceH19, TierModel } from "../lib/lineup";
import { decodeDecisionAnswer, DecisionKind, encodeDecisionRequest, formatDecision, MAX_DECISION_OPTIONS, parseOptions } from "../lib/decision";
import { decisionTokenEstimate, tokenEstimate } from "../lib/tokenEstimate";
import { BLOCKED_MINOR_MESSAGE, isBlockedMinorSexual } from "../lib/contentGuard";
import { AiProviders, explorerApi, explorerBase } from "../lib/explorerApi";
import {
  bytesToHex, cohortSeed, compressBytes, compressPrompt, deriveRequestSecret, hexToBytes, maxPrivatePromptLen, maxRequestPayloadLen, openResponseBytes,
  openResponseText, sealRecipients, sealRequest, sealRequestInParts, SealRequestArgs,
} from "../lib/privateInference";
import { byteLength, ChatMessage, composePrompt, Conversation, loadConversations, saveConversations } from "../lib/chatStore";
import { buildKeryxContext, fetchLiveFacts, isKeryxQuestion, namesKeryx } from "../lib/keryxContext";
import { replyLanguageLine } from "../lib/language";
import {
  admitsNoKnowledge, buildWebContext, DEFAULT_WEB_ENDPOINT, isSearchRequest, loadWebMode, saveWebMode, searchWeb, stripWebPrefix, wantsWeb, WebMode,
} from "../lib/webSearch";

const MIN_PRIORITY_FEE_SOMPI = Number(MIN_AI_REQUEST_PRIORITY_FEE);
// Before First Contact every engine holds 32k and answers stay under 2 048 tokens; from it each
// tier holds its own context and answers may reach 4 096 tokens.
const LEGACY_CONTEXT_TOKENS = 32_768;
const capTokensFor = (h19: boolean) => (h19 ? 4_096 : 2_048);
const contextFor = (model: TierModel, h19: boolean) => (h19 && model.context ? model.context : LEGACY_CONTEXT_TOKENS);
// Tokens kept free beside the prompt and the answer (chat template, tokenizer drift).
const CONTEXT_MARGIN_TOKENS = 512;
const BYTES_PER_TOKEN = 3;
// Densest an attached facts or web block reads, in bytes per estimated token.
const ATTACHED_BYTES_PER_TOKEN = 2.5;
const CONTINUE_PROMPT = "Continue exactly where you stopped.";
const FACTS_BUDGET_BYTES = 9_000;
const WEB_BUDGET_BYTES = 2_600;
const WEB_MIN_BYTES = 700;
const POLL_MS = 2_000;
// A cohort seen this recently still counts when a fresh read comes back empty for a moment.
const COHORT_MEMORY_MS = 5 * 60 * 1000;
const PENDING_TIMEOUT_MS = 15 * 60 * 1000;
// After the first answer opens, how long the other miners of the cohort get before the majority is shown.
const MAJORITY_WAIT_MS = 5_000;

/** Display name of a model by its API name, for messages sent under any lineup. */
const shortLabel = (name: string) => ALL_MODELS.find((m) => m.name === name)?.model ?? name;

// The models respell the ticker when it recurs in the prompt (KRC, KRIX, KRYX, KXR, KTX…); shown as KRX.
const TICKER_RESPELLINGS = /(?<![\p{L}\d])(T?)K(?:R[A-Z]{1,2}|[A-Z]?X|[A-Z]R[A-Z]?)(?![\p{L}\d])/gu;
const KNOWN_ACRONYMS = new Set(["KYC", "KPI", "KVM", "KHZ", "KWH", "KMH", "KGS", "KEY", "KIT"]);
function normalizeTicker(text: string): string {
  return text
    .replace(/\b(T-)?K-R-X\b/g, (_m: string, t: string | undefined) => (t ? "TKRX" : "KRX"))
    .replace(TICKER_RESPELLINGS, (word: string, t: string) =>
      KNOWN_ACRONYMS.has(word.replace(/^T/, "")) || word === `${t}KRX` ? word : `${t}KRX`,
    );
}
const rewardFor = (model: TierModel) => Math.round(model.minKrx * 1e8);
/** Attempts per request part before the request is given up. */
const PART_ATTEMPTS = 3;
/** Largest prompt an H19 request to `model` sends in parts: two sealed bytes per token of its context. */
const splitRoomFor = (model: TierModel) => (model.context ? 2 * model.context - 16 : 0);
const flatCapFor = (model: TierModel, h19: boolean, promptBytes: number) =>
  Math.max(256, Math.min(capTokensFor(h19), contextFor(model, h19) - Math.ceil(promptBytes / BYTES_PER_TOKEN) - 128));
/** Prompt bytes the context takes next to a full-length answer. */
const promptBudgetFor = (model: TierModel, h19: boolean) =>
  (contextFor(model, h19) - capTokensFor(h19) - CONTEXT_MARGIN_TOKENS) * BYTES_PER_TOKEN;
/** The miner is stateless and the model has no clock: every prompt opens with the time. */
function dateLineOf(clock: Date): string {
  return `Current date and time: ${clock.toUTCString().replace(/:\d\d GMT$/, " UTC")} (${clock.toISOString().slice(0, 10)}). ` +
    "Mention it only when the question is about the date, the day or the time.\n\n";
}
/** Placed right before the conversation: the blocks above are in English, the user may not be. */
const guidanceFor = (web: boolean) =>
  "Reply in the language of the user's message below, whatever the language of the material above. " +
  "Do not introduce yourself and do not describe the Keryx network unless the user asks about it. " +
  (web
    ? "\n\n"
    : "No web search was made for this message: never claim you searched the web, cite online sources " +
      "or give live figures you do not have.\n\n");
/** Last line of the prompt: the reply language, written in that language. */
function replyTailOf(question: string): string {
  const line = replyLanguageLine(question);
  return line ? `\n\n${line}` : "";
}
/** Earlier exchanges a message carries; a retry with the web leaves the last one out. */
const historyOf = (thread: ChatMessage[], retryWeb: boolean) =>
  (retryWeb ? thread.slice(0, -1) : thread)
    .filter((m) => m.status === "answered" && m.answer && !m.decision)
    .map((m) => ({ question: m.question, answer: m.answer as string }));
/** Whether a typed message is searched. One naming Keryx is answered from the Keryx facts unless a search is asked for. */
function plansWeb(text: string, mode: WebMode): boolean {
  const keryxOnly = namesKeryx(text) && !isSearchRequest(text) && stripWebPrefix(text) === text.trim();
  return mode !== "off" && (mode === "on" || (!keryxOnly && wantsWeb(text)));
}
interface Override {
  question: string;
  retryWeb?: boolean;
}
interface BuiltPrompt {
  encoded: string | Uint8Array;
  /** Prompt tokens the request announces. */
  promptTokens: number;
  used: number;
  factsBlock: string;
  sources: ChatMessage["sources"];
  tokens: number;
}

const newId = () => bytesToHex(crypto.getRandomValues(new Uint8Array(8)));
const titleOf = (question: string) => (question.length > 42 ? question.slice(0, 42).trimEnd() + "…" : question);
const krx = (sompi: number) => formatKrx(BigInt(sompi));

/** Groups decisions by the chosen option, since scores differ slightly between GPUs, and chat answers by text. */
function majorityAnswer(answers: { text: string; responder: string; choice?: number }[]): { text: string; responder: string; count: number } {
  const group = (a: { text: string; choice?: number }) => (a.choice === undefined ? `text:${a.text.trim()}` : `choice:${a.choice}`);
  const counts = new Map<string, number>();
  for (const a of answers) counts.set(group(a), (counts.get(group(a)) ?? 0) + 1);
  let best = { text: answers[0].text, responder: answers[0].responder, count: 0 };
  for (const a of answers) {
    const count = counts.get(group(a))!;
    if (count > best.count) best = { text: a.text, responder: a.responder, count };
  }
  return best;
}

/** An answer that used most of its cap and does not end on closing punctuation was likely cut. */
function looksTruncated(m: ChatMessage): boolean {
  const answer = (m.answer ?? "").trim();
  if (!answer) return false;
  return answer.split(/\s+/).length >= m.maxTokens * 0.5 && !/[.!?…。:;»"'”’)\]`*|]$/.test(answer);
}

function minersOf(providers: AiProviders | null, tier: number): number | null {
  if (!providers) return null;
  return new Set(providers.cohort.filter((p) => p.tier === tier).map((p) => p.escrow_pubkey)).size;
}

function elapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
}

const markdownComponents = {
  p: (props: React.ComponentProps<"p">) => <p className="mb-3 last:mb-0" {...props} />,
  ul: (props: React.ComponentProps<"ul">) => <ul className="mb-3 list-disc pl-5 last:mb-0" {...props} />,
  ol: (props: React.ComponentProps<"ol">) => <ol className="mb-3 list-decimal pl-5 last:mb-0" {...props} />,
  h1: (props: React.ComponentProps<"h1">) => <h1 className="mb-2 text-base font-bold" {...props} />,
  h2: (props: React.ComponentProps<"h2">) => <h2 className="mb-2 text-base font-bold" {...props} />,
  h3: (props: React.ComponentProps<"h3">) => <h3 className="mb-2 font-bold" {...props} />,
  a: (props: React.ComponentProps<"a">) => (
    <a className="text-keryx-bright underline" target="_blank" rel="noopener noreferrer" {...props} />
  ),
  pre: (props: React.ComponentProps<"pre">) => (
    <pre className="mb-3 overflow-x-auto rounded-sm border border-keryx-border bg-keryx-surface p-3 text-xs last:mb-0" {...props} />
  ),
  code: (props: React.ComponentProps<"code">) => <code className="text-keryx-bright" {...props} />,
  table: (props: React.ComponentProps<"table">) => (
    <div className="mb-3 overflow-x-auto last:mb-0">
      <table className="border-collapse text-xs" {...props} />
    </div>
  ),
  th: (props: React.ComponentProps<"th">) => <th className="border border-keryx-border px-2 py-1 text-left" {...props} />,
  td: (props: React.ComponentProps<"td">) => <td className="border border-keryx-border px-2 py-1" {...props} />,
};

export function Chat({ onClose }: { onClose: () => void }) {
  const w = useWalletState();
  const networkId = w.networkId;
  const api = useMemo(() => explorerApi(networkId), [networkId]);
  const explorer = explorerBase(networkId);

  const primaryAddress = w.receiveAddresses[0] ?? null;
  const [walletKey, setWalletKey] = useState<{ address: string; privateKeyHex: string } | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);
  useEffect(() => {
    try {
      setWalletKey(wallet.chatKey());
      setKeyError(null);
    } catch (e) {
      setWalletKey(null);
      setKeyError(e instanceof Error ? e.message : String(e));
    }
  }, [networkId, primaryAddress]);

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [tier, setTier] = useState(3);
  const [tierChosen, setTierChosen] = useState(false);
  const [draft, setDraft] = useState("");
  const [decisionKind, setDecisionKind] = useState<DecisionKind>("yesno");
  const [decisionState, setDecisionState] = useState("");
  const [decisionOptions, setDecisionOptions] = useState("");
  const [sending, setSending] = useState(false);
  const [webMode, setWebMode] = useState<WebMode>(loadWebMode);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [providers, setProviders] = useState<AiProviders | null>(null);
  /** KRX rate of the network; null until the node gave one. */
  const [krxRate, setKrxRate] = useState<number | null>(null);
  const chosenModel = useRef<string | null>(null);
  /** A built message that costs more than shown, waiting for the user. */
  const [priceAsk, setPriceAsk] = useState<{ cost: number; shown: number } | null>(null);
  const priceAnswer = useRef<((send: boolean) => void) | null>(null);
  const answerPrice = useCallback((send: boolean) => {
    priceAnswer.current?.(send);
    priceAnswer.current = null;
    setPriceAsk(null);
  }, []);
  // Leaving the chat refuses the price: the send must not stay open.
  useEffect(() => () => priceAnswer.current?.(false), []);
  const lastCohort = useRef<Map<number, { cohort: string[]; window: string[]; at: number }>>(new Map());
  const [nowMs, setNowMs] = useState(0);

  const firstAnswerAt = useRef<Map<string, number>>(new Map());
  const conversationsRef = useRef<Conversation[]>([]);
  conversationsRef.current = conversations;
  const threadEnd = useRef<HTMLDivElement>(null);

  const active = useMemo(() => conversations.find((c) => c.id === activeId) ?? null, [conversations, activeId]);
  const hasPending = conversations.some((c) => c.messages.some((m) => m.status === "pending"));

  // The lineup of the current era; the index is the tier.
  const daa = w.nodeDaa != null ? Number(w.nodeDaa) : 0;
  const lineup = lineupAt(networkId, w.nodeDaa != null ? daa : null);
  const model = lineup[Math.min(tier, lineup.length - 1)];
  const decision = model.decision;

  // A pick holds only while its model is in the current lineup, whatever its tier there.
  useEffect(() => {
    if (chosenModel.current === null) return;
    const t = lineup.findIndex((m) => m.model === chosenModel.current);
    if (t >= 0) setTier(t);
    else setTierChosen(false);
  }, [lineup]);

  // ── Local history ──────────────────────────────────────────────────────────

  useEffect(() => {
    setLoaded(false);
    setConversations([]);
    setActiveId(null);
    if (!walletKey) return;
    let cancelled = false;
    loadConversations(walletKey.address, walletKey.privateKeyHex).then((stored) => {
      if (cancelled) return;
      setConversations(stored);
      setActiveId(stored[0]?.id ?? null);
      setLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [walletKey]);

  useEffect(() => {
    if (!walletKey || !loaded) return;
    saveConversations(walletKey.address, walletKey.privateKeyHex, conversations).catch(() => {
      setError("The wallet refused to store the conversation: it will be lost when the chat closes.");
    });
  }, [conversations, walletKey, loaded]);

  // ── Chain state ────────────────────────────────────────────────────────────

  useEffect(() => {
    const load = () => {
      api
        .aiProviders()
        .then((p) => {
          setProviders(p);
          for (const t of new Set(p.cohort.map((x) => x.tier))) {
            const cohort = p.cohort.filter((x) => x.tier === t).map((x) => x.escrow_pubkey);
            if (cohort.length > 0)
              lastCohort.current.set(t, { cohort, window: p.window.filter((x) => x.tier === t).map((x) => x.escrow_pubkey), at: Date.now() });
          }
        })
        .catch(() => {});
      api
        .krxRate()
        .then((r) => setKrxRate(r.active ? r.rate : null))
        .catch(() => {});
    };
    load();
    const id = setInterval(load, 10_000);
    return () => clearInterval(id);
  }, [api]);

  // Until the user picks one, follow the largest model that has miners.
  useEffect(() => {
    if (tierChosen || !providers) return;
    for (let t = lineup.length - 1; t >= 0; t--) {
      if (!lineup[t].decision && (minersOf(providers, t) ?? 0) > 0) {
        setTier(t);
        return;
      }
    }
  }, [providers, tierChosen, lineup]);

  // ── Answers ────────────────────────────────────────────────────────────────

  const patchMessage = useCallback((id: string, patch: Partial<ChatMessage>) => {
    setConversations((all) =>
      all.map((c) =>
        c.messages.some((m) => m.id === id)
          ? { ...c, updatedAt: Date.now(), messages: c.messages.map((m) => (m.id === id ? { ...m, ...patch } : m)) }
          : c,
      ),
    );
  }, []);

  useEffect(() => {
    if (!walletKey || !hasPending) return;
    const privateKeyHex = walletKey.privateKeyHex;
    const tick = async () => {
      setNowMs(Date.now());
      const pending = conversationsRef.current.flatMap((c) => c.messages).filter((m) => m.status === "pending");
      for (const message of pending) {
        const result = await api.inferenceResult(message.id).catch(() => null);
        const responses = result?.sealed_responses ?? [];
        if (responses.length > 0) {
          const secret = deriveRequestSecret(privateKeyHex, hexToBytes(message.seedHex));
          let unreadable: string | null = null;
          const opened: { text: string; responder: string; choice?: number }[] = [];
          for (const response of responses) {
            try {
              let text: string;
              let choice: number | undefined;
              if (message.decision) {
                const decoded = decodeDecisionAnswer(openResponseBytes(secret, message.id, response.responder_pubkey, hexToBytes(response.body)));
                const formatted = decoded && formatDecision(message.decision.kind, message.decision.options, decoded);
                if (!formatted) {
                  unreadable = "a decision answer that does not match the request";
                  continue;
                }
                text = formatted;
                choice = decoded.scores.indexOf(Math.max(...decoded.scores));
              } else {
                text = await openResponseText(secret, message.id, response.responder_pubkey, hexToBytes(response.body));
              }
              opened.push({ text, responder: response.responder_pubkey, choice });
            } catch {
              // A miner that could not open the request says so in a body that is not an envelope.
              unreadable = new TextDecoder().decode(hexToBytes(response.body)).slice(0, 300);
            }
          }
          if (opened.length > 0) {
            const firstAt = firstAnswerAt.current.get(message.id) ?? Date.now();
            firstAnswerAt.current.set(message.id, firstAt);
            if (opened.length < message.recipients && Date.now() - firstAt < MAJORITY_WAIT_MS) continue;
            const best = majorityAnswer(opened);
            patchMessage(message.id, {
              status: "answered",
              answer: best.text,
              responder: best.responder,
              answeredAt: firstAt,
              answersOpened: opened.length,
              answersAgreeing: best.count,
            });
            firstAnswerAt.current.delete(message.id);
            continue;
          }
          if (Date.now() - message.sentAt > PENDING_TIMEOUT_MS) {
            patchMessage(message.id, { status: "failed", error: `No answer could be opened. A miner replied: ${unreadable ?? "?"}` });
          }
        } else if (Date.now() - message.sentAt > PENDING_TIMEOUT_MS) {
          patchMessage(message.id, { status: "failed", error: "No miner answered in time." });
        }
      }
    };
    tick();
    const id = setInterval(tick, POLL_MS);
    return () => clearInterval(id);
  }, [walletKey, hasPending, patchMessage, api]);

  const messageCount = active?.messages.length ?? 0;
  const lastStatus = active?.messages[messageCount - 1]?.status;
  useEffect(() => {
    threadEnd.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messageCount, lastStatus]);

  // ── Sending ────────────────────────────────────────────────────────────────

  const gateDaa = h14ActivationDaa(networkId);
  const gateOpen = w.nodeDaa != null && BigInt(w.nodeDaa) >= gateDaa;
  const h19 = isH19Active(networkId, w.nodeDaa != null ? daa : null);
  const parsedOptions = parseOptions(decisionKind, decisionOptions);
  // Size of a text prompt as `send` builds it, with the facts and web blocks at their largest.
  const textQuote = (override?: Override) => {
    const question = (override?.question ?? stripWebPrefix(draft)).trim();
    const retryWeb = !!override?.retryWeb;
    const continuing = !!override && !retryWeb;
    const history = historyOf(active?.messages ?? [], retryWeb);
    const web = retryWeb || (!override && plansWeb(draft, webMode));
    const attached =
      (!continuing && isKeryxQuestion(question, history[history.length - 1]) ? FACTS_BUDGET_BYTES : 0) + (web ? WEB_BUDGET_BYTES : 0);
    const frame = dateLineOf(new Date()) + guidanceFor(false) + replyTailOf(question);
    const budget = promptBudgetFor(model, true) - attached - byteLength(frame);
    const text = frame + composePrompt(history, question, budget, continuing).prompt;
    return { bytes: byteLength(text) + attached, tokens: tokenEstimate(text) + Math.ceil(attached / ATTACHED_BYTES_PER_TOKEN) };
  };
  // The encoder refuses an empty list: options still to be typed count as one blank.
  const pricedOptions = parsedOptions.length > 0 ? parsedOptions.slice(0, MAX_DECISION_OPTIONS) : [{ key: "", description: "" }];
  const costFor = (override?: Override) => {
    if (!h19) return rewardFor(model) + MIN_PRIORITY_FEE_SOMPI;
    // A decision generates no tokens: it pays for its prompt alone, as `send` prices it.
    const request = decision
      ? { kind: decisionKind, state: decisionState.trim(), instructions: draft.trim(), options: pricedOptions }
      : null;
    const answer = request ? 0 : capTokensFor(true);
    const text = request ? null : textQuote(override);
    const size = request ? encodeDecisionRequest(request).length : text!.bytes;
    const estimate = request ? decisionTokenEstimate(request, model.tier) : text!.tokens;
    const { reward, fee } = requestPriceH19(model, size, announcedTokens(model, estimate, answer), answer, krxRate ?? KRX_RATE_INITIAL);
    return reward + fee;
  };
  const costRef = useRef(costFor);
  costRef.current = costFor;
  const cost = useMemo(() => costFor(), [draft, model, active, h19, krxRate, webMode, decisionKind, decisionState, decisionOptions]);
  const miners = minersOf(providers, model.tier);
  const balance = w.balance.mature;
  const hasFunds = balance > BigInt(cost);
  const optionsReady = !decision || decisionKind === "yesno" || parsedOptions.length >= 2;
  const canSend = !!walletKey && draft.trim().length > 0 && !sending && gateOpen && (miners ?? 0) > 0 && hasFunds && optionsReady && (!h19 || krxRate !== null);

  // `override` sends a fixed question instead of the draft: the Continue button, or with `retryWeb`
  // the last question again with a web search, its answer left out of the context.
  const send = useCallback(
    async (override?: Override) => {
      if (!walletKey) return;
      const question = (override?.question ?? (decision ? draft : stripWebPrefix(draft))).trim();
      const tier = model.tier;
      const decisionInfo = decision && !override ? { kind: decisionKind, options: parseOptions(decisionKind, decisionOptions) } : undefined;
      const shownCost = costRef.current(override);
      if (!question) return;
      // Refused before sealing: nothing is sent and nothing is paid.
      const guarded = decisionInfo
        ? [question, decisionState, ...decisionInfo.options.flatMap((o) => [o.key, o.description])].join("\n")
        : question;
      const earlier = (conversationsRef.current.find((c) => c.id === activeId)?.messages ?? []).slice(-3).map((m) => m.question);
      if (isBlockedMinorSexual(guarded, earlier)) {
        setError(BLOCKED_MINOR_MESSAGE);
        return;
      }
      setSending(true);
      setError(null);
      try {
        const [info, firstLive] = await Promise.all([api.info().catch(() => null), api.aiProviders()]);
        const nodeDaa = wallet.nodeDaa;
        const sendH19 = isH19Active(networkId, nodeDaa != null ? Number(nodeDaa) : null);
        const network = sendH19 ? await api.krxRate() : null;
        if (network && !network.active) throw new Error("The network has no KRX rate yet. Try again in a moment. Nothing has been sent.");
        const legacyPrice = { reward: rewardFor(model), fee: MIN_PRIORITY_FEE_SOMPI };
        const priceAtRate = (promptBytes: number, promptTokens: number, answerTokens: number) =>
          requestPriceH19(model, promptBytes, promptTokens, answerTokens, network!.rate);
        const decisionRequest = decisionInfo
          ? { kind: decisionInfo.kind, state: decisionState.trim(), instructions: question, options: decisionInfo.options }
          : null;
        const decisionBytes = decisionRequest ? encodeDecisionRequest(decisionRequest) : null;
        const decisionTokens = decisionRequest ? announcedTokens(model, decisionTokenEstimate(decisionRequest, tier), 0) : 0;
        // The inputs are chosen for the decision or the largest text prompt; the price is set once the prompt is built.
        const most = !sendH19
          ? legacyPrice
          : decisionBytes
            ? priceAtRate(decisionBytes.length, decisionTokens, 0)
            : priceAtRate(promptBudgetFor(model, true), announcedTokens(model, contextFor(model, true), 0), capTokensFor(true));
        const shownFee = sendH19 ? Math.ceil(shownCost / 10) : legacyPrice.fee;
        const priceOf = ({ reward, fee }: typeof most) => ({ rewardSompi: BigInt(reward), feeSompi: BigInt(fee) });
        // The cohort read can come back empty for a moment; ask again before giving up.
        let live = firstLive;
        for (let attempt = 0; attempt < 2 && !live.cohort.some((p) => p.tier === tier); attempt++) {
          await new Promise((r) => setTimeout(r, 1_000));
          live = await api.aiProviders();
        }
        setProviders(live);
        const keysOf = (list: AiProviders["cohort"]) => list.filter((p) => p.tier === tier).map((p) => p.escrow_pubkey);
        let cohort = keysOf(live.cohort);
        let windowKeys = keysOf(live.window);
        if (cohort.length > 0) {
          lastCohort.current.set(tier, { cohort, window: windowKeys, at: Date.now() });
        } else {
          const remembered = lastCohort.current.get(tier);
          if (remembered && Date.now() - remembered.at < COHORT_MEMORY_MS) {
            cohort = remembered.cohort;
            windowKeys = remembered.window;
          }
        }
        if (cohort.length === 0) {
          throw new Error(`No miner is serving ${model.model} right now. Nothing has been sent.`);
        }
        let seed: Uint8Array = new Uint8Array();
        let recipients: string[] = [];
        let built!: BuiltPrompt;
        let requestCost = 0;
        let parts: Uint8Array[] = [];

        const { txId } = await wallet.submitSealedInference({
          most: priceOf(most),
          shown: priceOf(sendH19 ? { reward: shownCost - shownFee, fee: shownFee } : legacyPrice),
          h19: sendH19,
          seal: async (inputs) => {
            // The first input seeds the target cohort, so the inputs are fixed before sealing.
            seed = cohortSeed(inputs[0].transactionId, inputs[0].index);
            recipients = sealRecipients(seed, cohort, windowKeys);
            const room = maxPrivatePromptLen(recipients.length, maxRequestPayloadLen(inputs.length, sendH19), sendH19);
            // A decision carries its encoded request alone: no history, no facts, no web.
            const decisionPrompt = async (): Promise<BuiltPrompt> => {
              let bytes = decisionBytes!;
              if (sendH19 && bytes.length > room) {
                const packed = await compressBytes(bytes);
                if (packed.length < bytes.length) bytes = packed;
              }
              const fits = Math.max(room, sendH19 ? splitRoomFor(model) : 0);
              if (bytes.length > fits) throw new Error(`This decision is too long: ${bytes.length} bytes, about ${fits} fit. Nothing has been sent.`);
              return { encoded: bytes, promptTokens: decisionTokens, used: 0, factsBlock: "", sources: undefined, tokens: 0 };
            };
            const textPrompt = async (): Promise<BuiltPrompt> => {
              const contextRoom = promptBudgetFor(model, sendH19) - 1_024;
              if (byteLength(question) > contextRoom) {
                throw new Error(
                  `This message is too long for ${model.model}: ${byteLength(question)} bytes, about ${contextRoom} fit in its context. Nothing has been sent.`
                );
              }
              if (byteLength(question) > room && (await compressPrompt(question)).length > room) {
                throw new Error(`This message is too long: ${byteLength(question)} bytes, too large even compressed. Nothing has been sent.`);
              }
              const thread = conversationsRef.current.find((c) => c.id === activeId)?.messages ?? [];
              const retryWeb = !!override?.retryWeb;
              const continuing = !!override && !retryWeb;
              const history = historyOf(thread, retryWeb);
              // Facts about Keryx ride along silently when the question, or the last exchange, is about it.
              const withFacts = !continuing && isKeryxQuestion(question, history[history.length - 1]);
              let factsBlock = "";
              let promptBudget = promptBudgetFor(model, sendH19);
              if (withFacts) {
                const liveFacts = await fetchLiveFacts(api, question, live, info);
                factsBlock = buildKeryxContext(question, liveFacts, Math.min(FACTS_BUDGET_BYTES, promptBudget - byteLength(question) - 256));
                promptBudget -= byteLength(factsBlock);
              }
              // Auto mode searches every message but small talk, writing tasks, calculations and pasted
              // material; the search query leaves the wallet in clear through the relay, the request stays sealed.
              let webBlock = "";
              let sources: ChatMessage["sources"];
              const asked = retryWeb ? question : draft;
              const previous = (retryWeb ? thread.slice(0, -1) : thread).filter((m) => !m.decision).slice(-1)[0];
              const withWeb = retryWeb || (!override && plansWeb(draft, webMode));
              if (withWeb) {
                const webCap = Math.min(WEB_BUDGET_BYTES, promptBudget - byteLength(question) - 256);
                if (webCap >= WEB_MIN_BYTES) {
                  setSearching(true);
                  try {
                    const found = await searchWeb(asked, DEFAULT_WEB_ENDPOINT, previous?.question);
                    const built = buildWebContext(found, webCap);
                    webBlock = built.block;
                    if (built.sources.length > 0) sources = built.sources;
                  } catch (e) {
                    // The answer still goes out without the web; the user sees why.
                    setError(`Web search skipped: ${e instanceof Error ? e.message : String(e)}`);
                  } finally {
                    setSearching(false);
                  }
                  promptBudget -= byteLength(webBlock);
                }
              }
              const dateLine = dateLineOf(new Date());
              const guidance = guidanceFor(!!webBlock);
              const tail = replyTailOf(question);
              promptBudget -= byteLength(dateLine) + byteLength(guidance) + byteLength(tail);
              const head = dateLine + factsBlock + webBlock + guidance;
              let composed = composePrompt(history, question, promptBudget, continuing);
              let prompt = head + composed.prompt + tail;
              // Past the payload room the prompt goes compressed; still too large, older exchanges give way.
              let encoded: string | Uint8Array = prompt;
              while (byteLength(prompt) > room) {
                encoded = await compressPrompt(prompt);
                if (encoded.length <= room) break;
                if (composed.used === 0) throw new Error("This message and its context are too large even compressed. Nothing has been sent.");
                promptBudget = Math.floor(byteLength(composed.prompt) * Math.min(0.9, room / encoded.length));
                composed = composePrompt(history, question, promptBudget, continuing);
                prompt = head + composed.prompt + tail;
                encoded = prompt;
              }
              const answer = flatCapFor(model, sendH19, byteLength(prompt));
              return {
                encoded, promptTokens: announcedTokens(model, tokenEstimate(prompt), answer), used: composed.used, factsBlock, sources,
                tokens: answer,
              };
            };
            built = decisionInfo ? await decisionPrompt() : await textPrompt();
            const { encoded, promptTokens, tokens } = built;
            const encodedBytes = typeof encoded === "string" ? byteLength(encoded) : encoded.length;
            const price = sendH19 ? priceAtRate(encodedBytes, promptTokens, tokens) : legacyPrice;
            requestCost = price.reward + price.fee;
            if (
              requestCost > shownCost &&
              !(await new Promise<boolean>((answer) => {
                priceAnswer.current = answer;
                setPriceAsk({ cost: requestCost, shown: shownCost });
              }))
            ) {
              throw new Error("Nothing has been sent.");
            }
            const sealArgs: SealRequestArgs = {
              modelIdHex: model.id,
              maxTokens: tokens,
              inferenceRewardSompi: price.reward,
              priorityFeeSompi: price.fee,
              prompt: encoded,
              recipientsHex: recipients,
              secret: deriveRequestSecret(walletKey.privateKeyHex, seed),
              schedule: nodeDaa != null && nodeDaa >= h15ActivationDaa(networkId) ? 2 : 1,
              promptTokens: sendH19 ? promptTokens : undefined,
            };
            if (sendH19 && encodedBytes > room) {
              const split = sealRequestInParts({ ...sealArgs, promptTokens });
              parts = split.parts;
              return { ...priceOf(price), payloadHex: split.payloadHex };
            }
            return { ...priceOf(price), payloadHex: sealRequest(sealArgs) };
          },
        });

        const message: ChatMessage = {
          id: txId,
          question,
          model: model.name,
          maxTokens: built.tokens,
          costSompi: requestCost,
          sentAt: Date.now(),
          seedHex: bytesToHex(seed),
          recipients: recipients.length,
          contextUsed: built.used,
          status: "pending",
          factsBytes: byteLength(built.factsBlock) || undefined,
          sources: built.sources,
          decision: decisionInfo,
        };
        const now = Date.now();
        const conversationId = activeId ?? newId();
        setConversations((all) =>
          all.some((c) => c.id === conversationId)
            ? all.map((c) => (c.id === conversationId ? { ...c, updatedAt: now, messages: [...c.messages, message] } : c))
            : [{ id: conversationId, title: titleOf(question), createdAt: now, updatedAt: now, messages: [message] }, ...all],
        );
        setActiveId(conversationId);
        if (!override) setDraft("");
        setNowMs(now);
        // A request missing a part is cancelled after about a minute and its reward burned.
        sending: for (const [index, data] of parts.entries()) {
          for (let attempt = 1; ; attempt++) {
            try {
              await wallet.submitRequestPart(txId, index, data);
              break;
            } catch (e) {
              if (attempt >= PART_ATTEMPTS) {
                patchMessage(message.id, {
                  status: "failed",
                  error:
                    `Part ${index + 1} of ${parts.length} of this request was refused: ${e instanceof Error ? e.message : String(e)}. ` +
                    "Without it the network cancels the request within a minute.",
                });
                break sending;
              }
              await new Promise((r) => setTimeout(r, 1_000));
            }
          }
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
      setSending(false);
    },
    [walletKey, draft, model, decision, decisionKind, decisionOptions, decisionState, activeId, webMode, api, networkId, patchMessage],
  );

  const removeConversation = (id: string) => {
    setConversations((all) => all.filter((c) => c.id !== id));
    if (activeId === id) setActiveId(null);
  };

  const sorted = [...conversations].sort((a, b) => b.updatedAt - a.updatedAt);

  return (
    <div className="fixed inset-0 z-40 flex flex-col bg-keryx-bg text-sm">
      <header className="flex items-center justify-between border-b border-keryx-border px-5 py-3">
        <div>
          <h2 className="text-lg font-bold text-keryx-green">Inference</h2>
          <p className="text-xs text-keryx-dim">Sealed end to end: only the miners of the model you pick can read your message, only you can read the answer.</p>
        </div>
        <button className="btn-ghost px-3 py-1.5 text-xs" onClick={onClose}>
          Close
        </button>
      </header>

      <div className="flex min-h-0 flex-1">
        {/* ── Conversations ─────────────────────────────────────────────────── */}
        <aside className="flex w-60 shrink-0 flex-col border-r border-keryx-border bg-keryx-surface">
          <div className="p-3">
            <button
              onClick={() => {
                setActiveId(null);
                setError(null);
              }}
              className="btn-ghost w-full py-2 text-xs"
            >
              + New chat
            </button>
          </div>
          <div className="flex flex-1 flex-col gap-0.5 overflow-y-auto px-2">
            {sorted.length === 0 && <div className="px-2 py-4 text-xs text-keryx-dim">No conversation yet.</div>}
            {sorted.map((c) => (
              <div key={c.id} className={`group flex items-center rounded-sm ${c.id === activeId ? "bg-keryx-bg" : ""}`}>
                <button
                  onClick={() => {
                    setActiveId(c.id);
                    setError(null);
                  }}
                  className={`min-w-0 flex-1 truncate px-2 py-2 text-left text-xs ${c.id === activeId ? "text-keryx-bright" : "text-keryx-text"}`}
                  title={c.title}
                >
                  {c.title}
                </button>
                <button
                  onClick={() => removeConversation(c.id)}
                  className="px-2 text-xs text-keryx-dim opacity-0 hover:!opacity-100 group-hover:opacity-70"
                  aria-label={`Delete conversation ${c.title}`}
                  title="Delete from this wallet"
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
          <div className="flex flex-col gap-1.5 border-t border-keryx-border p-3 text-xs text-keryx-dim">
            <span className="text-keryx-mid">Sealed end to end</span>
            <span>History is kept in this wallet only, encrypted.</span>
            {walletKey && (
              <span className="truncate" title={walletKey.address}>
                {walletKey.address}
              </span>
            )}
            <span className={hasFunds ? "text-keryx-mid" : "text-keryx-error"}>{formatKrx(balance)} KRX</span>
          </div>
        </aside>

        {/* ── Thread ────────────────────────────────────────────────────────── */}
        <section className="flex min-w-0 flex-1 flex-col">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-keryx-border px-4 py-2.5 text-xs">
            <div className="flex items-center gap-2 text-keryx-dim">
              Model
              <Select
                value={String(model.tier)}
                options={lineup.map((m) => {
                  const n = minersOf(providers, m.tier);
                  return {
                    value: String(m.tier),
                    label: `${m.model}${m.decision ? " (decisions)" : ""} · ${n === null ? "…" : n === 0 ? "no miner" : `${n} miner${n > 1 ? "s" : ""}`}`,
                  };
                })}
                onChange={(v) => {
                  setTier(Number(v));
                  chosenModel.current = lineup[Number(v)].model;
                  setTierChosen(true);
                }}
                className="min-w-64"
              />
            </div>
            <span className="ml-auto text-keryx-dim">
              {h19 && !decision ? "up to " : ""}
              <span className="text-keryx-mid">{krx(cost)} KRX</span> per message
            </span>
          </div>

          <div className="flex-1 overflow-y-auto">
            <div className="mx-auto flex max-w-3xl flex-col gap-5 px-4 py-6">
              {!active && (
                <div className="flex flex-col gap-3 py-16 text-center text-keryx-dim">
                  <div className="text-xl font-bold tracking-widest text-keryx-bright">ASK KERYX</div>
                  <div>Your message is sealed to the miners of {model.model}. Only you can read the answer.</div>
                  {decision && (
                    <div>
                      {model.model} answers decisions: write the question, pick the kind of answer and list the options. It returns how likely each
                      option is, not a text.
                    </div>
                  )}
                </div>
              )}
              {active?.messages.map((m) => (
                <div key={m.id} className="flex flex-col gap-2">
                  <div className="max-w-[85%] self-end whitespace-pre-wrap break-words rounded-sm border border-keryx-border bg-keryx-surface px-3 py-2 text-keryx-text">
                    {m.question}
                  </div>
                  {m.status === "answered" && (
                    <div className="flex max-w-full flex-col gap-1.5">
                      <div className="break-words leading-relaxed text-keryx-bright">
                        <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents as never}>
                          {normalizeTicker(m.answer ?? "")}
                        </ReactMarkdown>
                      </div>
                      <div className="text-[11px] text-keryx-dim">
                        {shortLabel(m.model)} · {krx(m.costSompi)} KRX
                        {m.answeredAt ? ` · answered in ${elapsed(m.answeredAt - m.sentAt)}` : ""}
                        {m.answersOpened && m.answersOpened > 1 ? ` · ${m.answersAgreeing} / ${m.answersOpened} miners agree` : ""}
                        {m.contextUsed > 0 ? ` · ${m.contextUsed} earlier exchange${m.contextUsed > 1 ? "s" : ""} as context` : ""}
                        {" · "}
                        <a href={`${explorer}/tx/${m.id}`} target="_blank" rel="noopener noreferrer" className="hover:underline">
                          request {m.id.slice(0, 10)}…
                        </a>
                      </div>
                      {m.sources && m.sources.length > 0 && (
                        <ol className="flex flex-col gap-0.5 text-[11px] text-keryx-dim">
                          {m.sources.map((src, i) => (
                            <li key={src.url} className="truncate">
                              [{i + 1}]{" "}
                              <a href={src.url} target="_blank" rel="noopener noreferrer" className="hover:underline" title={src.url}>
                                {src.title}
                              </a>
                            </li>
                          ))}
                        </ol>
                      )}
                      {m.id === active.messages[active.messages.length - 1].id &&
                        !m.decision &&
                        !decision &&
                        looksTruncated(m) &&
                        (() => {
                          const ready = !sending && gateOpen && (miners ?? 0) > 0;
                          return (
                            <button
                              onClick={() => send({ question: CONTINUE_PROMPT })}
                              disabled={!ready}
                              className={`btn-ghost mt-1 self-start px-3 py-1.5 text-xs ${ready ? "text-keryx-bright" : "text-keryx-dim"}`}
                              title="The answer looks cut at its token cap. This sends a follow-up with the conversation as context."
                            >
                              Continue ↓ · {krx(costFor({ question: CONTINUE_PROMPT }))} KRX
                            </button>
                          );
                        })()}
                      {m.id === active.messages[active.messages.length - 1].id &&
                        !m.decision &&
                        !decision &&
                        !m.sources?.length &&
                        admitsNoKnowledge(m.answer ?? "") &&
                        (() => {
                          const ready = !sending && gateOpen && (miners ?? 0) > 0;
                          return (
                            <button
                              onClick={() => send({ question: m.question, retryWeb: true })}
                              disabled={!ready}
                              className={`btn-ghost mt-1 self-start px-3 py-1.5 text-xs ${ready ? "text-keryx-bright" : "text-keryx-dim"}`}
                              title="The answer says the model lacks current information. This asks the same question again with web results attached."
                            >
                              Search the web and ask again · {krx(costFor({ question: m.question, retryWeb: true }))} KRX
                            </button>
                          );
                        })()}
                    </div>
                  )}
                  {m.status === "pending" && (
                    <div className="animate-pulse text-xs text-keryx-mid">
                      Sealed to {m.recipients} miner{m.recipients > 1 ? "s" : ""} of {shortLabel(m.model)}
                      {m.sources ? ` · ${m.sources.length} web source${m.sources.length > 1 ? "s" : ""} attached` : ""} · waiting for the
                      answer… {nowMs > m.sentAt ? elapsed(nowMs - m.sentAt) : ""}
                    </div>
                  )}
                  {m.status === "failed" && (
                    <div className="text-xs text-keryx-error">
                      {m.error ?? "No answer."}{" "}
                      <a href={`${explorer}/tx/${m.id}`} target="_blank" rel="noopener noreferrer" className="underline">
                        request {m.id.slice(0, 10)}…
                      </a>
                    </div>
                  )}
                </div>
              ))}
              <div ref={threadEnd} />
            </div>
          </div>

          <div className="border-t border-keryx-border px-4 py-3">
            <div className="mx-auto flex max-w-3xl flex-col gap-2">
              {keyError && <div className="text-xs text-keryx-error">{keyError}</div>}
              {!gateOpen && daa > 0 && (
                <div className="text-xs text-keryx-warn">
                  Private inference activates at DAA {Number(gateDaa).toLocaleString("en-US")} (now {daa.toLocaleString("en-US")}).
                </div>
              )}
              {miners === 0 && (
                <div className="text-xs text-keryx-error">
                  No miner is serving {model.model} right now. Pick another model or try again in a moment.
                </div>
              )}
              {!hasFunds && <div className="text-xs text-keryx-error">Balance too low: a message costs {h19 && !decision ? "up to " : ""}{krx(cost)} KRX.</div>}
              {error && <div className="break-words text-xs text-keryx-error">{error}</div>}
              {priceAsk && (
                <div className="flex flex-wrap items-center gap-2 text-xs text-keryx-warn" role="alertdialog">
                  This message costs {krx(priceAsk.cost)} KRX, more than the {krx(priceAsk.shown)} KRX shown.
                  <button className="btn-primary px-3 py-1.5 text-xs" onClick={() => answerPrice(true)}>
                    Send it
                  </button>
                  <button className="btn-ghost px-3 py-1.5 text-xs" onClick={() => answerPrice(false)}>
                    Cancel
                  </button>
                </div>
              )}
              {decision && (
                <div className="flex flex-col gap-2 text-xs text-keryx-dim">
                  <div className="flex flex-wrap items-center gap-2">
                    Answer
                    {(
                      [
                        ["yesno", "yes / no"],
                        ["choice", "one of several options"],
                        ["score", "a score on a scale"],
                      ] as [DecisionKind, string][]
                    ).map(([k, label]) => (
                      <button
                        key={k}
                        onClick={() => setDecisionKind(k)}
                        className={`rounded-sm border border-keryx-border px-2 py-1 ${decisionKind === k ? "font-bold text-keryx-bright" : "text-keryx-dim"}`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <textarea
                    value={decisionState}
                    onChange={(e) => setDecisionState(e.target.value)}
                    rows={2}
                    placeholder="Context the decision is based on (optional): data, situation, constraints…"
                    className="resize-y rounded-sm border border-keryx-border bg-keryx-bg px-3 py-2 text-keryx-text placeholder:text-keryx-dim focus:outline-none"
                  />
                  {decisionKind !== "yesno" && (
                    <textarea
                      value={decisionOptions}
                      onChange={(e) => setDecisionOptions(e.target.value)}
                      rows={3}
                      placeholder={
                        decisionKind === "choice" ? 'One option per line, optionally "key: description" (at least 2)' : "One level per line, lowest first (at least 2)"
                      }
                      className="resize-y rounded-sm border border-keryx-border bg-keryx-bg px-3 py-2 text-keryx-text placeholder:text-keryx-dim focus:outline-none"
                    />
                  )}
                </div>
              )}
              <div className="flex items-end gap-2">
                <textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      if (canSend) send();
                    }
                  }}
                  rows={Math.min(8, Math.max(1, draft.split("\n").length))}
                  placeholder={decision ? `Decision question for ${model.model}…` : `Message ${model.model}…`}
                  className="flex-1 resize-none rounded-sm border border-keryx-border bg-keryx-bg px-3 py-2.5 text-keryx-text placeholder:text-keryx-dim focus:outline-none"
                />
                <button onClick={() => send()} disabled={!canSend} className="btn-primary px-4 py-2.5" aria-label="Send">
                  {sending ? "…" : "↑"}
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-keryx-dim">
                <span>Enter to send · Shift+Enter for a new line · each message is an on-chain transaction</span>
                <span className={decision ? "hidden" : ""}>
                  web search:{" "}
                  {(["auto", "on", "off"] as WebMode[]).map((mode) => (
                    <button
                      key={mode}
                      onClick={() => {
                        setWebMode(mode);
                        saveWebMode(mode);
                      }}
                      className={`px-1 hover:underline ${webMode === mode ? "font-bold text-keryx-bright" : "text-keryx-dim"}`}
                      title={
                        mode === "auto"
                          ? "Searches the web for every message except small talk, writing tasks, calculations and pasted text. The search query (not your message) goes in clear to the keryx-labs.com relay."
                          : mode === "on"
                            ? "Searches the web for every message."
                            : "Never searches the web."
                      }
                    >
                      {mode}
                    </button>
                  ))}
                  {searching ? <span className="animate-pulse"> searching…</span> : null}
                </span>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
