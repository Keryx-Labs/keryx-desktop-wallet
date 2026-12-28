/**
 * Private inference — client side of the end-to-end encrypted AiRequest / AiResponse.
 *
 * Byte-for-byte mirror of keryx-node `inference/src/private.rs` (envelopes, key schedule) and
 * `consensus/core/src/collateral.rs` (target cohort). A request is sealed to the escrow keys of
 * the whole tier cohort; the answer comes back sealed to the requester (key schedule 2 from the
 * H15 gate on, schedule 1 before; both are opened).
 */

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { blake2b } from "@noble/hashes/blake2.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";

// ── Wire constants (must match keryx-node) ────────────────────────────────────

const PRIVATE_MAGIC = new Uint8Array([0x00, 0x4b, 0x58, 0x50]); // 00 'K' 'X' 'P'
const PRIVATE_VERSION = 1;
/** Request envelope that bounds the tokens of its prompt (H19). */
const PRIVATE_VERSION_SIZED = 2;
/** Sized request envelope whose ciphertext is sent in parts (H19). */
const PRIVATE_VERSION_SPLIT = 3;
const NONCE_LEN = 12;
const TAG_LEN = 16;
const ROOT_KEY_LEN = 32;
const RECIPIENT_ENTRY_LEN = 32 + ROOT_KEY_LEN + TAG_LEN;
const REQUEST_ENVELOPE_HEADER_LEN = PRIVATE_MAGIC.length + 1 + 33 + NONCE_LEN + 1;
const RESPONSE_ENVELOPE_HEADER_LEN = PRIVATE_MAGIC.length + 1 + NONCE_LEN;

export const AI_REQUEST_HEADER_LEN = 52;
export const MAX_AI_REQUEST_PRIVATE_PAYLOAD_LEN = 65_536;
/** Largest AiRequest payload from H19; a sized envelope spends 4 of it on the token bound. */
export const MAX_AI_REQUEST_PAYLOAD_LEN_H19 = 131_072;
/** Sealed prompt bytes of every part of a request sent in parts but the last. */
export const PROMPT_PART_LEN = 32 * 1024;
/** Parts the format allows. */
export const MAX_PROMPT_PARTS = 64;
/** AiRequestPart subnetwork id. */
export const SUBNETWORK_ID_AI_REQUEST_PART = "0700000000000000000000000000000000000000";
export const MAX_PRIVATE_RECIPIENTS = 128;
/** Providers beyond the current cohort a request is also sealed to (~30 min at 10 BPS). */
export const SEAL_WINDOW_DAA = 18_000;

const AI_RESPONSE_V1_LEN = 78;
const AI_RESPONSE_V2_LEN = 174;
const AI_RESPONSE_EXT_PRIVATE_BODY = 0x80;
const AI_RESPONSE_EXT_TRACE = 0x81;
const AI_RESPONSE_TRACE_LEN = 41;
/** The stage-2 trace commitment: the stage-1 one followed by `[tokens_root: 32]`. */
const AI_RESPONSE_TRACE_TOKENS_LEN = AI_RESPONSE_TRACE_LEN + 32;
const AI_RESPONSE_EXT_HEADER_LEN = 5;

const utf8 = (s: string) => new TextEncoder().encode(s);
const KDF_SALT_V1 = utf8("KeryxPrivateInferenceV1");
const KDF_SALT_V2 = utf8("KeryxPrivateInferenceV2");
const INFO_ROOT = utf8("root");
const INFO_EPHEMERAL = utf8("ephemeral");
const INFO_KEK = utf8("kek");
const INFO_PROMPT = utf8("prompt");
const INFO_RESPONSE = utf8("response");
const COHORT_RANK_DOMAIN = utf8("KeryxPrivateCohortV1");
const ROOT_KEY_SALT = utf8("KeryxChatRootKeyV1");
const ROOT_KEY_INFO = utf8("root");

// ── Byte helpers ──────────────────────────────────────────────────────────────

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) throw new Error("invalid hex string");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function u64(value: number, what: string): bigint {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${what} is not a valid u64`);
  return BigInt(value);
}

function hkdf32(salt: Uint8Array, ikm: Uint8Array, ...info: Uint8Array[]): Uint8Array {
  return hkdf(sha256, ikm, salt, concat(...info), 32);
}

// ── Request header ────────────────────────────────────────────────────────────

/** The 52-byte public AiRequest header: model_id ‖ max_tokens ‖ inference_reward ‖ priority_fee. */
export function requestHeaderBytes(
  modelIdHex: string,
  maxTokens: number,
  inferenceRewardSompi: number,
  priorityFeeSompi: number
): Uint8Array {
  const modelId = hexToBytes(modelIdHex);
  if (modelId.length !== 32) throw new Error("model id must be 32 bytes");
  if (!Number.isInteger(maxTokens) || maxTokens < 0 || maxTokens > 0xffff_ffff) throw new Error("max_tokens out of u32 range");
  const out = new Uint8Array(AI_REQUEST_HEADER_LEN);
  const view = new DataView(out.buffer);
  out.set(modelId, 0);
  view.setUint32(32, maxTokens, true);
  view.setBigUint64(36, u64(inferenceRewardSompi, "inference reward"), true);
  view.setBigUint64(44, u64(priorityFeeSompi, "priority fee"), true);
  return out;
}

/**
 * Largest plaintext prompt a request sealed to `nRecipients` keys can carry in `payloadLen` bytes;
 * `h19` for a sized envelope under the H19 payload cap.
 */
export function maxPrivatePromptLen(nRecipients: number, payloadLen = MAX_AI_REQUEST_PRIVATE_PAYLOAD_LEN, h19 = false): number {
  const cap = h19 ? MAX_AI_REQUEST_PAYLOAD_LEN_H19 - 4 : MAX_AI_REQUEST_PRIVATE_PAYLOAD_LEN;
  return Math.max(
    0,
    Math.min(payloadLen, cap) -
      AI_REQUEST_HEADER_LEN -
      (REQUEST_ENVELOPE_HEADER_LEN + nRecipients * RECIPIENT_ENTRY_LEN + TAG_LEN)
  );
}

// Node relay limits for an AiRequest (mining/src/mempool/check_transaction_standard.rs): transient
// mass is 4 per serialized byte; compute mass is 1 per byte, 10 per output script byte, 1,000 per sig op.
const STANDARD_AI_REQUEST_TRANSIENT_MASS = (MAX_AI_REQUEST_PRIVATE_PAYLOAD_LEN + 4_096) * 4;
const STANDARD_AI_REQUEST_TRANSIENT_MASS_H19 = (MAX_AI_REQUEST_PAYLOAD_LEN_H19 + 4_096) * 4;
const STANDARD_COMPUTE_MASS = 100_000;
// Serialized-size upper bounds of a request without its payload (Schnorr P2PK inputs).
const TX_BASE_BYTES = 120;
const TX_INPUT_BYTES = 130;
const TX_OUTPUT_BYTES = 60;
const TX_OUTPUT_SCRIPT_MASS = 40 * 10;
const TX_OUTPUTS = 3;

/**
 * Largest payload a request spending `inputCount` inputs keeps under the node's standard masses.
 * From H19 the compute cap is lifted and the transient one follows the larger payload.
 */
export function maxRequestPayloadLen(inputCount: number, h19 = false): number {
  const rest = TX_BASE_BYTES + inputCount * TX_INPUT_BYTES + TX_OUTPUTS * TX_OUTPUT_BYTES;
  if (h19) {
    return Math.max(0, Math.min(MAX_AI_REQUEST_PAYLOAD_LEN_H19, Math.floor(STANDARD_AI_REQUEST_TRANSIENT_MASS_H19 / 4) - rest));
  }
  const byTransient = Math.floor(STANDARD_AI_REQUEST_TRANSIENT_MASS / 4) - rest;
  const byCompute = STANDARD_COMPUTE_MASS - rest - inputCount * 1_000 - TX_OUTPUTS * TX_OUTPUT_SCRIPT_MASS;
  return Math.max(0, Math.min(MAX_AI_REQUEST_PRIVATE_PAYLOAD_LEN, byTransient, byCompute));
}

/** Leading bytes of a prompt compressed with raw DEFLATE; the miner inflates it after opening. */
const COMPRESSED_PROMPT_MAGIC = new Uint8Array([0x00, 0x4b, 0x5a, 0x01]); // 00 'K' 'Z' 01

/** Largest inflated answer a reader keeps, as the miner caps a prompt. */
const MAX_INFLATED_LEN = 2 << 20;

/** `bytes` inflated when they carry the compression magic, cut at the cap; else unchanged. */
export async function inflateAnswer(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.length < COMPRESSED_PROMPT_MAGIC.length || compareBytes(bytes.subarray(0, 4), COMPRESSED_PROMPT_MAGIC) !== 0) return bytes;
  const reader = new Blob([bytes.slice(4)]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_INFLATED_LEN) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
  } catch {
    if (total === 0) return bytes;
  } finally {
    reader.cancel().catch(() => {});
  }
  return concat(...chunks).subarray(0, MAX_INFLATED_LEN);
}

/** `text` as raw DEFLATE behind the compression magic. */
export async function compressPrompt(text: string): Promise<Uint8Array> {
  return compressBytes(utf8(text));
}

/** `bytes` deflated behind the compressed prompt magic, as miners inflate it. */
export async function compressBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return concat(COMPRESSED_PROMPT_MAGIC, new Uint8Array(await new Response(stream).arrayBuffer()));
}

// ── Target cohort ─────────────────────────────────────────────────────────────

/** Cohort seed of a request: the outpoint its first input spends (`txid ‖ index u32 LE`). */
export function cohortSeed(transactionIdHex: string, index: number): Uint8Array {
  const txid = hexToBytes(transactionIdHex);
  if (txid.length !== 32) throw new Error("transaction id must be 32 bytes");
  const seed = new Uint8Array(36);
  seed.set(txid, 0);
  new DataView(seed.buffer).setUint32(32, index, true);
  return seed;
}

function cohortRank(seed: Uint8Array, key: Uint8Array): Uint8Array {
  return blake2b(concat(COHORT_RANK_DOMAIN, seed, key), { dkLen: 32 });
}

function sortedUniqueKeys(keysHex: string[]): Uint8Array[] {
  const unique = Array.from(new Set(keysHex.map((k) => k.toLowerCase()))).map(hexToBytes);
  for (const k of unique) if (k.length !== 32) throw new Error("escrow key must be 32 bytes");
  return unique.sort(compareBytes);
}

function byRank(seed: Uint8Array, keys: Uint8Array[]): Uint8Array[] {
  return keys
    .map((key) => ({ key, rank: cohortRank(seed, key) }))
    .sort((a, b) => compareBytes(a.rank, b.rank) || compareBytes(a.key, b.key))
    .map((e) => e.key);
}

/**
 * The escrow keys a request must be sealed to: the target cohort of its tier (the whole cohort up
 * to 128 keys, else the 128 of lowest rank), completed by rank with recently active providers.
 * `cohortHex` is the current cohort, `windowHex` the providers of the last `SEAL_WINDOW_DAA`.
 */
export function sealRecipients(seed: Uint8Array, cohortHex: string[], windowHex: string[] = []): string[] {
  let target = sortedUniqueKeys(cohortHex);
  if (target.length > MAX_PRIVATE_RECIPIENTS) {
    target = byRank(seed, target).slice(0, MAX_PRIVATE_RECIPIENTS);
  }
  const chosen = new Set(target.map(bytesToHex));
  const extra = byRank(
    seed,
    sortedUniqueKeys(windowHex).filter((k) => !chosen.has(bytesToHex(k)))
  ).slice(0, MAX_PRIVATE_RECIPIENTS - target.length);
  return [...target, ...extra].sort(compareBytes).map(bytesToHex);
}

// ── Root key ──────────────────────────────────────────────────────────────────

/** Key schedule of a request (keryx-node `private.rs`); not on the wire. */
export type KeySchedule = 1 | 2;

/**
 * Secret of a request, derived from the wallet key and the cohort seed (the first input's
 * outpoint, spent once): the seed of key schedule 2, or the root key of schedule 1.
 * Re-derivable later from the seed phrase and the on-chain request alone.
 */
export function deriveRequestSecret(privateKeyHex: string, seed: Uint8Array): Uint8Array {
  return hkdf32(ROOT_KEY_SALT, hexToBytes(privateKeyHex), ROOT_KEY_INFO, seed);
}

function scheduleSalt(schedule: KeySchedule): Uint8Array {
  return schedule === 2 ? KDF_SALT_V2 : KDF_SALT_V1;
}

function rootKeyOf(secret: Uint8Array, schedule: KeySchedule): Uint8Array {
  return schedule === 2 ? hkdf32(KDF_SALT_V2, secret, INFO_ROOT) : secret;
}

/** Schedule 2's ephemeral secret: the first valid scalar of `HKDF(seed, "ephemeral" ‖ ctr)`. */
function ephemeralSecretV2(seed: Uint8Array): Uint8Array {
  for (let ctr = 0; ctr <= 255; ctr++) {
    const k = hkdf32(KDF_SALT_V2, seed, INFO_EPHEMERAL, new Uint8Array([ctr]));
    if (secp256k1.utils.isValidSecretKey(k)) return k;
  }
  throw new Error("no valid ephemeral scalar");
}

/** libsecp ECDH with the BIP-340 even-Y lift of an x-only key: SHA-256 of the compressed point. */
function ecdh(secret: Uint8Array, xOnly: Uint8Array): Uint8Array {
  return sha256(secp256k1.getSharedSecret(secret, concat(new Uint8Array([0x02]), xOnly), true));
}

// ── Seal / open ───────────────────────────────────────────────────────────────

export interface SealRequestArgs {
  modelIdHex: string;
  maxTokens: number;
  inferenceRewardSompi: number;
  priorityFeeSompi: number;
  /** Text, or bytes already encoded (see `compressPrompt`). */
  prompt: string | Uint8Array;
  /** Escrow keys to seal to (hex, any order, duplicates ignored). */
  recipientsHex: string[];
  /** See `deriveRequestSecret`. */
  secret: Uint8Array;
  schedule: KeySchedule;
  /** H19: most prompt tokens a responder reads, sealed as a sized envelope. */
  promptTokens?: number;
}

/** Builds the payload of a private AiRequest: public header ‖ sealed envelope. Returns hex. */
export function sealRequest(args: SealRequestArgs): string {
  return bytesToHex(sealEnvelope(args, false).payload);
}

/**
 * H19: seals a prompt too long for the request itself. The request carries the token bound, the
 * sealed length and the hash of every part; each part goes in its own AiRequestPart once the
 * request has its transaction id (see `requestPartPayloadHex`).
 */
export function sealRequestInParts(args: SealRequestArgs & { promptTokens: number }): { payloadHex: string; parts: Uint8Array[] } {
  const { payload, sealed } = sealEnvelope(args, true);
  const parts: Uint8Array[] = [];
  for (let at = 0; at < sealed.length; at += PROMPT_PART_LEN) parts.push(sealed.slice(at, at + PROMPT_PART_LEN));
  return { payloadHex: bytesToHex(payload), parts };
}

/** Payload of the AiRequestPart carrying part `index` of request `requestTxidHex`. */
export function requestPartPayloadHex(requestTxidHex: string, index: number, data: Uint8Array): string {
  const txid = hexToBytes(requestTxidHex);
  if (txid.length !== 32) throw new Error("request id must be 32 bytes");
  if (!Number.isInteger(index) || index < 0 || index >= MAX_PROMPT_PARTS) throw new Error("part index out of range");
  if (data.length === 0 || data.length > PROMPT_PART_LEN) throw new Error("part size out of range");
  return bytesToHex(concat(txid, new Uint8Array([index]), data));
}

/** Request payload and, in parts, the whole sealed prompt that travels beside it. */
function sealEnvelope(args: SealRequestArgs, inParts: boolean): { payload: Uint8Array; sealed: Uint8Array } {
  const keys = sortedUniqueKeys(args.recipientsHex);
  if (keys.length === 0) throw new Error("no recipients: no miner of this tier is eligible right now");
  if (keys.length > MAX_PRIVATE_RECIPIENTS) throw new Error(`too many recipients: ${keys.length}`);
  if (args.secret.length !== ROOT_KEY_LEN) throw new Error("request secret must be 32 bytes");
  const prompt = typeof args.prompt === "string" ? utf8(args.prompt) : args.prompt;
  const sized = inParts || args.promptTokens !== undefined;
  if (sized && (!Number.isInteger(args.promptTokens) || args.promptTokens! < 1 || args.promptTokens! > 0xffff_ffff)) {
    throw new Error("prompt token bound out of range");
  }
  const maxPrompt = inParts
    ? MAX_PROMPT_PARTS * PROMPT_PART_LEN - TAG_LEN
    : maxPrivatePromptLen(keys.length, MAX_AI_REQUEST_PAYLOAD_LEN_H19, sized);
  if (prompt.length > maxPrompt) {
    throw new Error(`prompt of ${prompt.length} bytes does not fit (maximum ${maxPrompt} for ${keys.length} recipients)`);
  }

  const header = requestHeaderBytes(args.modelIdHex, args.maxTokens, args.inferenceRewardSompi, args.priorityFeeSompi);
  const salt = scheduleSalt(args.schedule);
  const rootKey = rootKeyOf(args.secret, args.schedule);
  const nonce = randomBytes(NONCE_LEN);
  const ephemeralSecret = args.schedule === 2 ? ephemeralSecretV2(args.secret) : secp256k1.utils.randomSecretKey();
  const ephemeralPubkey = secp256k1.getPublicKey(ephemeralSecret, true);

  const entries = keys.map((key) => {
    const kek = hkdf32(salt, ecdh(ephemeralSecret, key), INFO_KEK, ephemeralPubkey, key);
    return concat(key, chacha20poly1305(kek, nonce, header).encrypt(rootKey));
  });
  const envelopeHeader = concat(
    PRIVATE_MAGIC,
    new Uint8Array([inParts ? PRIVATE_VERSION_SPLIT : sized ? PRIVATE_VERSION_SIZED : PRIVATE_VERSION]),
    ephemeralPubkey,
    nonce,
    new Uint8Array([keys.length]),
    ...entries
  );
  const promptKey = hkdf32(salt, rootKey, INFO_PROMPT);
  const ciphertext = chacha20poly1305(promptKey, nonce, concat(header, envelopeHeader)).encrypt(prompt);
  const bound = new Uint8Array(sized ? 4 : 0);
  if (sized) new DataView(bound.buffer).setUint32(0, args.promptTokens!, true);
  if (!inParts) return { payload: concat(header, envelopeHeader, bound, ciphertext), sealed: new Uint8Array(0) };
  const list = new Uint8Array(4);
  new DataView(list.buffer).setUint32(0, ciphertext.length, true);
  const hashes: Uint8Array[] = [];
  for (let at = 0; at < ciphertext.length; at += PROMPT_PART_LEN) hashes.push(sha256(ciphertext.subarray(at, at + PROMPT_PART_LEN)));
  return { payload: concat(header, envelopeHeader, bound, list, ...hashes), sealed: ciphertext };
}

/** Runs `open` under schedule 2 then 1; the AEAD tag tells which one sealed the request. */
function underEitherSchedule<T>(open: (schedule: KeySchedule) => T): T {
  try {
    return open(2);
  } catch {
    return open(1);
  }
}

/** Requester side: reads back the prompt of one of its own sealed requests from its payload. */
export function openOwnPrompt(secret: Uint8Array, payload: Uint8Array): string {
  return new TextDecoder().decode(openOwnPromptBytes(secret, payload));
}

/** `openOwnPrompt` without the text decoding: the prompt bytes. */
export function openOwnPromptBytes(secret: Uint8Array, payload: Uint8Array): Uint8Array {
  const prompt = payload.subarray(AI_REQUEST_HEADER_LEN);
  if (prompt.length < REQUEST_ENVELOPE_HEADER_LEN || compareBytes(prompt.subarray(0, 4), PRIVATE_MAGIC) !== 0) {
    throw new Error("not a private-inference envelope");
  }
  const version = prompt[4];
  if (version === PRIVATE_VERSION_SPLIT) throw new Error("the prompt of this request is sent in parts");
  if (version !== PRIVATE_VERSION && version !== PRIVATE_VERSION_SIZED) throw new Error("unsupported envelope version");
  const nonce = prompt.subarray(38, 50);
  const headerLen = REQUEST_ENVELOPE_HEADER_LEN + prompt[50] * RECIPIENT_ENTRY_LEN;
  const cipherAt = headerLen + (version === PRIVATE_VERSION_SIZED ? 4 : 0);
  if (prompt.length < cipherAt + TAG_LEN) throw new Error("truncated envelope");
  const aad = concat(payload.subarray(0, AI_REQUEST_HEADER_LEN), prompt.subarray(0, headerLen));
  const plain = underEitherSchedule((schedule) => {
    const promptKey = hkdf32(scheduleSalt(schedule), rootKeyOf(secret, schedule), INFO_PROMPT);
    return chacha20poly1305(promptKey, nonce, aad).decrypt(prompt.subarray(cipherAt));
  });
  return plain;
}

/** Requester side: opens an answer body sealed by `responderEscrowHex` for `requestIdHex`. */
export function openResponse(secret: Uint8Array, requestIdHex: string, responderEscrowHex: string, body: Uint8Array): string {
  return new TextDecoder().decode(openResponseBytes(secret, requestIdHex, responderEscrowHex, body));
}

/** `openResponse` without the text decoding: the answer bytes. A compressed answer stays compressed. */
export function openResponseBytes(secret: Uint8Array, requestIdHex: string, responderEscrowHex: string, body: Uint8Array): Uint8Array {
  return splitAnswer(openResponsePlain(secret, requestIdHex, responderEscrowHex, body)).text;
}

/** `openResponseBytes` that also inflates a compressed answer (H19). */
export async function openResponseInflated(
  secret: Uint8Array,
  requestIdHex: string,
  responderEscrowHex: string,
  body: Uint8Array
): Promise<Uint8Array> {
  return splitAnswer(await inflateAnswer(openResponsePlain(secret, requestIdHex, responderEscrowHex, body))).text;
}

/** `openResponseInflated` decoded as text. */
export async function openResponseText(secret: Uint8Array, requestIdHex: string, responderEscrowHex: string, body: Uint8Array): Promise<string> {
  return new TextDecoder().decode(await openResponseInflated(secret, requestIdHex, responderEscrowHex, body));
}

/** The decrypted answer body, before inflating and splitting. */
function openResponsePlain(secret: Uint8Array, requestIdHex: string, responderEscrowHex: string, body: Uint8Array): Uint8Array {
  if (body.length < RESPONSE_ENVELOPE_HEADER_LEN + TAG_LEN || compareBytes(body.subarray(0, 4), PRIVATE_MAGIC) !== 0) {
    throw new Error("not a private-inference envelope");
  }
  if (body[4] !== PRIVATE_VERSION) throw new Error("unsupported envelope version");
  const responder = hexToBytes(responderEscrowHex);
  const nonce = body.subarray(5, RESPONSE_ENVELOPE_HEADER_LEN);
  const aad = concat(hexToBytes(requestIdHex), responder);
  const plain = underEitherSchedule((schedule) => {
    const rootKey = rootKeyOf(secret, schedule);
    const key =
      schedule === 2
        ? hkdf32(KDF_SALT_V2, concat(ecdh(ephemeralSecretV2(secret), responder), rootKey), INFO_RESPONSE, responder)
        : hkdf32(KDF_SALT_V1, rootKey, INFO_RESPONSE, responder);
    return chacha20poly1305(key, nonce, aad).decrypt(body.subarray(RESPONSE_ENVELOPE_HEADER_LEN));
  });
  return plain;
}

const TOKENS_MAGIC = new TextEncoder().encode("KXTK");
const TOKENS_TRAILER_LEN = 8;

/**
 * Splits a decrypted answer into its text and, for a stage-2 answer, the token ids of its
 * generated positions (`text ‖ ids u32 LE ‖ count u32 LE ‖ "KXTK"`).
 */
export function splitAnswer(plain: Uint8Array): { text: Uint8Array; ids: number[] | null } {
  const body = plain.length - TOKENS_TRAILER_LEN;
  if (body < 0 || compareBytes(plain.subarray(body + 4), TOKENS_MAGIC) !== 0) return { text: plain, ids: null };
  const view = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
  const n = view.getUint32(body, true);
  const textLen = body - 4 * n;
  if (textLen < 0) return { text: plain, ids: null };
  const ids: number[] = [];
  for (let i = 0; i < n; i++) ids.push(view.getUint32(textLen + 4 * i, true));
  return { text: plain.subarray(0, textLen), ids };
}

// ── AiResponse payload ────────────────────────────────────────────────────────

export interface ParsedAiResponse {
  requestIdHex: string;
  /** 34-byte sha2-256 multihash. */
  cidHex: string;
  responseLength: number;
  /** Responder escrow key; absent on unsigned (78-byte) responses. */
  responderEscrowHex: string | null;
  /** Sealed answer carried inline; absent on body-less responses. */
  privateBody: Uint8Array | null;
}

/** Parses an AiResponse payload: 78 bytes, 174 bytes, or 174 + inline sealed body [+ trace commitment]. */
export function parseAiResponse(payload: Uint8Array): ParsedAiResponse | null {
  let privateBody: Uint8Array | null = null;
  if (payload.length > AI_RESPONSE_V2_LEN) {
    if (payload[AI_RESPONSE_V2_LEN] !== AI_RESPONSE_EXT_PRIVATE_BODY) return null;
    let o = AI_RESPONSE_V2_LEN;
    while (o < payload.length) {
      if (o + AI_RESPONSE_EXT_HEADER_LEN > payload.length) return null;
      const kind = payload[o];
      const len = new DataView(payload.buffer, payload.byteOffset + o + 1, 4).getUint32(0, true);
      const end = o + AI_RESPONSE_EXT_HEADER_LEN + len;
      if (end > payload.length) return null;
      if (kind === AI_RESPONSE_EXT_PRIVATE_BODY && privateBody === null) {
        privateBody = payload.subarray(o + AI_RESPONSE_EXT_HEADER_LEN, end);
      } else if (kind === AI_RESPONSE_EXT_TRACE && privateBody !== null && (len === AI_RESPONSE_TRACE_LEN || len === AI_RESPONSE_TRACE_TOKENS_LEN) && end === payload.length) {
        // trace commitment: nothing to show here
      } else {
        return null;
      }
      o = end;
    }
  } else if (payload.length !== AI_RESPONSE_V1_LEN && payload.length !== AI_RESPONSE_V2_LEN) {
    return null;
  }
  return {
    requestIdHex: bytesToHex(payload.subarray(0, 32)),
    cidHex: bytesToHex(payload.subarray(40, 74)),
    responseLength: new DataView(payload.buffer, payload.byteOffset + 74, 4).getUint32(0, true),
    responderEscrowHex: payload.length >= AI_RESPONSE_V2_LEN ? bytesToHex(payload.subarray(78, 110)) : null,
    privateBody,
  };
}
