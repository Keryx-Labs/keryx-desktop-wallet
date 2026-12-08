import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { wallet, formatKrx } from "../lib/wallet";
import { useWalletState } from "../lib/useWallet";
import { Select } from "../components/Select";
import { MIN_AI_REQUEST_PRIORITY_FEE, h14ActivationDaa, h15ActivationDaa } from "../lib/aiRequest";
import { ALL_MODELS, lineupAt, TierModel } from "../lib/lineup";
import { decodeDecisionAnswer, DecisionKind, encodeDecisionRequest, formatDecision, parseOptions } from "../lib/decision";
import { BLOCKED_MINOR_MESSAGE, isBlockedMinorSexual } from "../lib/contentGuard";
import { AiProviders, explorerApi, explorerBase } from "../lib/explorerApi";
import {
  bytesToHex, cohortSeed, compressPrompt, deriveRequestSecret, hexToBytes, maxPrivatePromptLen, maxRequestPayloadLen, openResponse, openResponseBytes, sealRecipients, sealRequest,
} from "../lib/privateInference";
import { byteLength, ChatMessage, composePrompt, Conversation, loadConversations, saveConversations } from "../lib/chatStore";
import { buildKeryxContext, fetchLiveFacts, isKeryxQuestion, namesKeryx } from "../lib/keryxContext";
import { replyLanguageLine } from "../lib/language";
import {
  admitsNoKnowledge, buildWebContext, DEFAULT_WEB_ENDPOINT, isSearchRequest, loadWebMode, saveWebMode, searchWeb, stripWebPrefix, wantsWeb, WebMode,
} from "../lib/webSearch";

const MIN_PRIORITY_FEE_SOMPI = Number(MIN_AI_REQUEST_PRIORITY_FEE);
// Context every tier's engine is expected to hold.
const CONTEXT_TOKENS = 32_768;
const FLAT_CAP_TOKENS = 2_048;
// Tokens kept free beside the prompt and the answer (chat template, tokenizer drift).
const CONTEXT_MARGIN_TOKENS = 512;
const BYTES_PER_TOKEN = 3;
const CONTINUE_PROMPT = "Continue exactly where you stopped.";
const FACTS_BUDGET_BYTES = 3_500;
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
const costFor = (model: TierModel) => rewardFor(model) + MIN_PRIORITY_FEE_SOMPI;
const flatCapFor = (promptBytes: number) =>
  Math.max(256, Math.min(FLAT_CAP_TOKENS, CONTEXT_TOKENS - Math.ceil(promptBytes / BYTES_PER_TOKEN) - 128));
/** Prompt bytes the context takes next to a full-length answer. */
const PROMPT_BUDGET = (CONTEXT_TOKENS - FLAT_CAP_TOKENS - CONTEXT_MARGIN_TOKENS) * BYTES_PER_TOKEN;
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
          for (let t = 0; t < 8; t++) {
            const cohort = p.cohort.filter((x) => x.tier === t).map((x) => x.escrow_pubkey);
            if (cohort.length > 0)
              lastCohort.current.set(t, { cohort, window: p.window.filter((x) => x.tier === t).map((x) => x.escrow_pubkey), at: Date.now() });
          }
        })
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
                text = openResponse(secret, message.id, response.responder_pubkey, hexToBytes(response.body));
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
  const cost = costFor(model);
  const miners = minersOf(providers, model.tier);
  const balance = w.balance.mature;
  const hasFunds = balance > BigInt(cost);
  const optionsReady = !decision || decisionKind === "yesno" || parseOptions(decisionKind, decisionOptions).length >= 2;
  const canSend = !!walletKey && draft.trim().length > 0 && !sending && gateOpen && (miners ?? 0) > 0 && hasFunds && optionsReady;

  // `override` sends a fixed question instead of the draft: the Continue button, or with `retryWeb`
  // the last question again with a web search, its answer left out of the context.
  const send = useCallback(
    async (override?: { question: string; retryWeb?: boolean }) => {
      if (!walletKey) return;
      const question = (override?.question ?? (decision ? draft : stripWebPrefix(draft))).trim();
      const tier = model.tier;
      const decisionInfo = decision && !override ? { kind: decisionKind, options: parseOptions(decisionKind, decisionOptions) } : undefined;
      const requestReward = rewardFor(model);
      const requestCost = requestReward + MIN_PRIORITY_FEE_SOMPI;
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
        const contextRoom = PROMPT_BUDGET - 1_024;
        if (!decisionInfo && byteLength(question) > contextRoom) {
          throw new Error(
            `This message is too long for ${model.model}: ${byteLength(question)} bytes, about ${contextRoom} fit in its context. Nothing has been sent.`,
          );
        }

        let seed: Uint8Array = new Uint8Array();
        let recipients: string[] = [];
        let tokens = decisionInfo ? 0 : FLAT_CAP_TOKENS;
        let used = 0;
        let factsBlock = "";
        let sources: ChatMessage["sources"];

        const { txId } = await wallet.submitSealedInference({
          rewardSompi: BigInt(requestReward),
          feeSompi: BigInt(MIN_PRIORITY_FEE_SOMPI),
          seal: async (inputs) => {
            // The first input seeds the target cohort, so the inputs are fixed before sealing.
            seed = cohortSeed(inputs[0].transactionId, inputs[0].index);
            recipients = sealRecipients(seed, cohort, windowKeys);
            const room = maxPrivatePromptLen(recipients.length, maxRequestPayloadLen(inputs.length));
            const sealWith = (prompt: string | Uint8Array, maxTokens: number) =>
              sealRequest({
                modelIdHex: model.id,
                maxTokens,
                inferenceRewardSompi: requestReward,
                priorityFeeSompi: MIN_PRIORITY_FEE_SOMPI,
                prompt,
                recipientsHex: recipients,
                secret: deriveRequestSecret(walletKey.privateKeyHex, seed),
                schedule: w.nodeDaa != null && BigInt(w.nodeDaa) >= h15ActivationDaa(networkId) ? 2 : 1,
              });
            // A decision carries its encoded request alone: no history, no facts, no web.
            if (decisionInfo) {
              const bytes = encodeDecisionRequest({ kind: decisionInfo.kind, state: decisionState.trim(), instructions: question, options: decisionInfo.options });
              if (bytes.length > room) throw new Error(`This decision is too long: ${bytes.length} bytes, about ${room} fit. Nothing has been sent.`);
              return sealWith(bytes, 0);
            }
            if (byteLength(question) > room && (await compressPrompt(question)).length > room) {
              throw new Error(`This message is too long: ${byteLength(question)} bytes, too large even compressed. Nothing has been sent.`);
            }
            const thread = conversationsRef.current.find((c) => c.id === activeId)?.messages ?? [];
            const retryWeb = !!override?.retryWeb;
            const continuing = !!override && !retryWeb;
            const history = (retryWeb ? thread.slice(0, -1) : thread)
              .filter((m) => m.status === "answered" && m.answer && !m.decision)
              .map((m) => ({ question: m.question, answer: m.answer as string }));
            // Facts about Keryx ride along silently when the question, or the last exchange, is about it.
            const withFacts = !continuing && isKeryxQuestion(question, history[history.length - 1]);
            let promptBudget = PROMPT_BUDGET;
            if (withFacts) {
              const liveFacts = await fetchLiveFacts(api, question, live, info);
              factsBlock = buildKeryxContext(question, liveFacts, Math.min(FACTS_BUDGET_BYTES, promptBudget - byteLength(question) - 256));
              promptBudget -= byteLength(factsBlock);
            }
            // Auto mode searches every message but small talk, writing tasks, calculations and pasted
            // material; the search query leaves the wallet in clear through the relay, the request stays sealed.
            let webBlock = "";
            const asked = retryWeb ? question : draft;
            const previous = (retryWeb ? thread.slice(0, -1) : thread).filter((m) => !m.decision).slice(-1)[0];
            // A question naming Keryx is answered from the Keryx facts unless a search is asked for.
            const keryxOnly = namesKeryx(asked) && !isSearchRequest(asked) && stripWebPrefix(asked) === asked.trim();
            const withWeb = retryWeb || (!override && webMode !== "off" && (webMode === "on" || (!keryxOnly && wantsWeb(draft))));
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
            // The miner is stateless and the model has no clock: every prompt opens with the time.
            const clock = new Date();
            const dateLine =
              `Current date and time: ${clock.toUTCString().replace(/:\d\d GMT$/, " UTC")} (${clock.toISOString().slice(0, 10)}). ` +
              "Mention it only when the question is about the date, the day or the time.\n\n";
            // Placed right before the conversation: the blocks above are in English, the user may not be.
            const guidance =
              "Reply in the language of the user's message below, whatever the language of the material above. " +
              "Do not introduce yourself and do not describe the Keryx network unless the user asks about it. " +
              (webBlock
                ? "\n\n"
                : "No web search was made for this message: never claim you searched the web, cite online sources " +
                  "or give live figures you do not have.\n\n");
            // Last line of the prompt: the reply language, written in that language.
            const replyIn = replyLanguageLine(question);
            const tail = replyIn ? `\n\n${replyIn}` : "";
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
            used = composed.used;
            tokens = flatCapFor(byteLength(prompt));
            return sealWith(encoded, tokens);
          },
        });

        const message: ChatMessage = {
          id: txId,
          question,
          model: model.name,
          maxTokens: tokens,
          costSompi: requestCost,
          sentAt: Date.now(),
          seedHex: bytesToHex(seed),
          recipients: recipients.length,
          contextUsed: used,
          status: "pending",
          factsBytes: byteLength(factsBlock) || undefined,
          sources,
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
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
      setSending(false);
    },
    [walletKey, draft, model, decision, decisionKind, decisionOptions, decisionState, activeId, webMode, api],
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
            <label className="flex items-center gap-2 text-keryx-dim">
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
                  setTierChosen(true);
                }}
                className="min-w-64"
              />
            </label>
            <span className="ml-auto text-keryx-dim">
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
                              Continue ↓ · {krx(cost)} KRX
                            </button>
                          );
                        })()}
                      {m.id === active.messages[active.messages.length - 1].id &&
                        !m.decision &&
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
                              Search the web and ask again · {krx(cost)} KRX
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
              {!hasFunds && <div className="text-xs text-keryx-error">Balance too low: a message costs {krx(cost)} KRX.</div>}
              {error && <div className="break-words text-xs text-keryx-error">{error}</div>}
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
