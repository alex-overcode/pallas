// Call state in Upstash Redis. Vercel functions keep nothing between
// requests, so everything the next webhook needs lives here.
//
// Keys (all expire after a day, nothing is kept longer):
//   call:<id>             hash, see CallState
//   call:<id>:transcript  list of final caller phrases
//   call:<id>:phrase-seq  index of the latest final phrase (1, 2, 3, ...)
//   call:<id>:analysed    highest phrase index the risk engine has scored
//   call:<id>:log         list of short event lines for the operator page
//   sid:<CallSid>         -> call id, for both legs
//   token:<token>         -> call id, the caregiver's decision link
//   calls:current         -> id of the latest call (operator page)
//   incoming:<CallSid>    "pending" while the first /api/voice/incoming runs, then its TwiML

import { randomBytes } from "node:crypto";
import { Redis } from "@upstash/redis";
import { errorCode, maskPhones, safeErrorText } from "./redact";
import { REDIS_TIMEOUT_MS, TimeoutError, withTimeout } from "./timeout";
import { TOKEN } from "./validate";
import type { Decision as RiskDecision } from "./risk/policy";
import type { Category } from "./risk/rules";

export const TTL_SECONDS = 24 * 60 * 60;

let client: Redis | null = null;
export function redis(): Redis {
  if (client) return client;
  // Vercel Marketplace adds KV_REST_API_*; a direct Upstash setup uses UPSTASH_REDIS_REST_*.
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error("Missing KV_REST_API_URL / KV_REST_API_TOKEN for Upstash Redis");
  client = new Redis({
    url,
    token,
    // Bounded: a fresh 2 s abort signal per request, at most 2 quick retries.
    signal: () => AbortSignal.timeout(REDIS_TIMEOUT_MS),
    retry: { retries: 2, backoff: (n) => 50 * 2 ** n },
  });
  return client;
}

/** Caller (phone A) as seen by the conference. */
export type CallerLeg = "waiting" | "connected" | "held" | "ended";
/** Protected person (phone B). */
export type ProtectedLeg =
  | "dialing"
  | "ringing"
  | "connected" // in the conference, talking to A
  | "warning" // hearing the recorded warning
  | "waiting" // "we have notified your family", soft music
  | "on_hold" // operator put the caller on hold: "please stay on the line", soft music
  | "calling_caregiver" // "Talk to Mom": the caregiver's phone (C) is ringing
  | "with_caregiver" // C answered: talking to the caregiver
  | "with_agent" // HIGH flow with PALLAS_ENABLED: talking to the Pallas voice agent
  | "ended";

export type OperatorAction = "hold" | "warn" | "reconnect" | "end";
export type CaregiverAction = "end" | "talk" | "reconnect";

export interface Pending {
  action: OperatorAction | CaregiverAction;
  at: number;
  /** Who asked: the operator page, the risk engine (automatic hold / warning), the caregiver or the timeout. */
  by?: "operator" | "engine" | "caregiver" | "timeout" | "pallas";
}

/** A pending action Twilio has not confirmed after this long is treated as failed. */
export const PENDING_TTL_MS = 20_000;

export function pendingActive(call: CallState, now = Date.now()): Pending | null {
  return call.pending && now - call.pending.at < PENDING_TTL_MS ? call.pending : null;
}

export interface RiskState extends RiskDecision {
  claimedIdentity: string;
  evidence: string;
  /** Rule categories that matched: the only thing an SMS may say about the call. */
  categories?: Category[];
  at: number;
}

/**
 * A decision stuck in "sending" (the function died mid-action) stops counting
 * after this long: the timeout fires again and the caregiver can decide again.
 */
export const DECISION_LEASE_MS = 30_000;

/**
 * The decision for the current pause. Each confirmed hold starts a new pause
 * (pauseId); a decision from an earlier pause (e.g. a caregiver Reconnect)
 * says nothing about a later Hold. Decisions without pauseId count as current.
 */
export function currentDecision(call: CallState): DecisionState | null {
  const d = call.decision;
  if (!d) return null;
  return !d.pauseId || d.pauseId === call.pauseId ? d : null;
}

/** Fields a confirmed hold of the caller sets: a new pause, the caregiver deadline belongs to the first pause after HIGH. */
export function heldPatch(c: CallState, now = Date.now()): Patch {
  if (c.caller === "held") return { caller: "held" };
  const pauseId = `p${now.toString(36)}${randomBytes(3).toString("hex")}`;
  return {
    caller: "held",
    heldAt: now,
    pauseId,
    ...(c.highAt && !c.deadlinePause ? { deadlinePause: pauseId } : {}),
  };
}

/** The decision that is in force: sent or confirmed, or still being sent within its lease. Failed counts as none. */
export function decisionInForce(d: DecisionState | null | undefined, now = Date.now()): boolean {
  if (!d) return false;
  if (d.status === "sent" || d.status === "confirmed") return true;
  return d.status === "sending" && now - d.at < DECISION_LEASE_MS;
}

export interface DecisionState {
  /** The pause this decision belongs to (CallState.pauseId when it was made). */
  pauseId?: string;
  action: CaregiverAction;
  /**
   * operator: Reconnect or End on the operator page while the caregiver's deadline was running.
   * pallas: the Pallas agent finished its call with B, who is then put through to the caregiver ("talk").
   */
  by: "caregiver" | "timeout" | "operator" | "pallas";
  at: number;
  /** sent: Twilio accepted the request; confirmed: Twilio reported the result. */
  status: "sending" | "sent" | "confirmed" | "failed";
  error?: string;
}

export interface CallState {
  id: string; // = CallSid of the caller's leg (A)
  /** Version, +1 on every write: transition() only applies a change to the version it read. */
  v?: number;
  /**
   * Conference SequenceNumbers already applied (exact-repeat dedup). Twilio can
   * deliver callbacks out of order; a lower number must still be applied once.
   */
  confSeen?: number[];
  /**
   * Per-participant watermark for participant-hold / participant-unhold only
   * (keyed by ParticipantLabel or CallSid). A late older hold must not re-hold
   * after a newer unhold. Joins, conference-start, and leave are not ordered here.
   */
  holdUnholdSeq?: Record<string, number>;
  /**
   * @deprecated Kept for older test writes; conference ordering no longer uses a
   * global SequenceNumber high-water mark.
   */
  confSeq?: number;
  protectedSeq?: number;
  createdAt: number;
  from: string;
  conferenceName: string;
  conferenceSid?: string;
  /**
   * Set when the conference has really started (conference-start, or B's join as
   * a reconcile). Not the same as conferenceSid, which appears as soon as A joins.
   */
  conferenceStartedAt?: number;
  callerSid: string;
  protectedSid?: string;
  caller: CallerLeg;
  protected: ProtectedLeg;
  ended?: boolean;
  endedAt?: number;
  /** Twilio confirmed a final status for both legs after the end. */
  legsClosed?: boolean;
  endReason?: string;
  heldAt?: number;
  /** When B first joined the conference (voicemail results are only trusted shortly after). */
  protectedJoinedAt?: number;
  /** Last non-"already high" onHighRisk refusal reason logged (dedupes log noise). */
  lastHighRefuse?: string;
  /** New for every confirmed hold: decisions and outcomes apply to one pause only. */
  pauseId?: string;
  /** The pause the caregiver's deadline belongs to (the first hold after HIGH). */
  deadlinePause?: string;
  /** Operator button waiting for Twilio's confirmation. */
  pending?: Pending | null;
  lastError?: string | null;
  /** After the hold is confirmed, send B to the warning (HIGH flow or "Hold + Warn"). */
  warnAfterHold?: boolean;
  partial?: string;
  transcription?: "off" | "on" | "error" | "stopped";
  /** skipped: reserved analysis state (caller addressed the screening AI). */
  analysis?: "idle" | "ok" | "unavailable" | "skipped";
  risk?: RiskState;
  highAt?: number;
  /** The automatic hold failed twice; the caregiver got an SMS without a link. */
  holdFailed?: boolean;
  token?: string;
  decisionUrl?: string;
  sms?: "sent" | "failed" | "not_configured";
  /** The caregiver's Telegram message for this call (to edit it with the outcome). */
  telegram?: {
    chatId: string;
    messageId: number;
    ref: string;
    kind: "paused" | "unpaused";
    text: string;
    final?: string;
    /** Live status line shown with the buttons (e.g. "Maria is talking to Pallas."), until the outcome. */
    status?: string | null;
  };
  /** Caregiver alert result per channel (lib/notify): safe codes only. */
  alerts?: Record<string, { status: "sent" | "failed" | "not_configured"; code?: string; at: number }>;
  deadlineAt?: number;
  decision?: DecisionState;
  /** "Talk to Mom": the caregiver's phone C, as Twilio reports it. */
  caregiverLeg?: CaregiverLeg;
  caregiverSid?: string;
  caregiverSeq?: number;
}

export type CaregiverLeg = "ringing" | "connected" | "busy" | "no-answer" | "failed" | "ended";

const callKey = (id: string) => `call:${id}`;

export async function createCall(state: CallState): Promise<void> {
  const r = redis();
  await r
    .pipeline()
    .hset(callKey(state.id), state as unknown as Record<string, unknown>)
    .expire(callKey(state.id), TTL_SECONDS)
    .set(`sid:${state.callerSid}`, state.id, { ex: TTL_SECONDS })
    .set("calls:current", state.id, { ex: TTL_SECONDS })
    .exec();
}

export async function getCall(id: string): Promise<CallState | null> {
  const data = await redis().hgetall<Record<string, unknown>>(callKey(id));
  if (!data || !data.id) return null;
  return data as unknown as CallState;
}

/** Field changes: a value sets the field, null deletes it (HDEL), undefined leaves it alone. */
export type Patch = { [K in keyof CallState]?: CallState[K] | null };

function splitPatch(patch: Patch): { set: Record<string, unknown>; del: string[] } {
  const set: Record<string, unknown> = {};
  const del: string[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (k === "v" || v === undefined) continue;
    if (v === null) del.push(k);
    else set[k] = v;
  }
  return { set, del };
}

/**
 * Write fields that no decision depends on (logs, transcript, SMS status, ...).
 * Each field is written atomically and the version is bumped, so a transition()
 * that read the old state retries instead of acting on it.
 */
export async function updateCall(id: string, fields: Patch): Promise<void> {
  const { set, del } = splitPatch(fields);
  if (!Object.keys(set).length && !del.length) return;
  const p = redis().pipeline();
  if (Object.keys(set).length) p.hset(callKey(id), set);
  if (del.length) p.hdel(callKey(id), ...del);
  p.hincrby(callKey(id), "v", 1);
  await p.exec();
}

// Compare-and-set on the call's version, and release of the caller's lock.
// KEYS: call hash, the call's state lock, optional op marker (op:<id>:<opId>). ARGV: expected version, lock token
// ("" = no lock held), number of fields to set, field/value pairs, then fields
// to delete. Returns the new version, -1 if someone wrote first (the lock is
// kept: the caller retries), -2 if the call does not exist. On success and on
// -2 the lock is released, but only if this caller still owns it.
// The test emulator (scripts/harness.ts) implements the same contract.
export const TRANSITION_SCRIPT = `-- pallas:transition
local function release()
  if ARGV[2] ~= '' and redis.call('GET', KEYS[2]) == ARGV[2] then redis.call('DEL', KEYS[2]) end
end
if redis.call('EXISTS', KEYS[1]) == 0 then release() return -2 end
local cur = redis.call('HGET', KEYS[1], 'v')
if (cur or '0') ~= ARGV[1] then return -1 end
local n = tonumber(ARGV[3])
for i = 0, n - 1 do
  redis.call('HSET', KEYS[1], ARGV[4 + i * 2], ARGV[5 + i * 2])
end
for i = 4 + n * 2, #ARGV do
  redis.call('HDEL', KEYS[1], ARGV[i])
end
local v = redis.call('HINCRBY', KEYS[1], 'v', 1)
-- Marker that this transition was applied: a retry whose answer was lost finds it (opId).
if KEYS[3] then redis.call('SET', KEYS[3], '1', 'PX', 120000) end
release()
return v`;

/** Delete a lock only if `token` still owns it (a lock that expired and was taken by someone else stays). */
export const UNLOCK_SCRIPT = `-- pallas:unlock
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`;

export class TransitionConflict extends Error {}

/**
 * Make a failure visible: lastError for the operator page plus the event log.
 * A plain write (no transition), so it cannot itself fail on contention; it
 * never throws.
 */
export async function recordFailure(id: string, what: string, err: unknown): Promise<void> {
  await updateCall(id, { lastError: `${what}: ${safeErrorText(err)}` }).catch(() => undefined);
  await log(id, `${what} failed`, err).catch(() => undefined);
}

/**
 * transition() for bookkeeping that must not break the caller (TwiML answers,
 * Twilio callbacks): on failure the error is recorded and null returned.
 */
export async function transitionOrRecord(
  id: string,
  what: string,
  decide: (call: CallState) => Patch | null | undefined,
): Promise<TransitionResult | null> {
  try {
    return await transition(id, decide);
  } catch (err) {
    await recordFailure(id, what, err);
    return null;
  }
}

export interface TransitionResult {
  before: CallState;
  after: CallState;
  changed: boolean;
}

/**
 * How long one transition may take, waiting for the lock included. Writers to
 * the same call queue behind the lock (each needs three round trips), so this
 * covers a burst of 20 writers even at ~100 ms per round trip; on Vercel next
 * to Upstash a round trip is a few ms.
 */
export const TRANSITION_BUDGET_MS = 12_000;
let transitionBudgetMs = TRANSITION_BUDGET_MS;
/** Lets the test scripts shorten the budget to test what happens when it runs out. Not used by the app. */
export function setTransitionBudgetForTests(ms: number | null): void {
  transitionBudgetMs = ms ?? TRANSITION_BUDGET_MS;
}
/** The lock outlives a slow holder by little: if it expires, the version check still refuses a stale write. */
const STATE_LOCK_PX = 3_000;

const stateLockKey = (id: string) => `lock:${id}:state`;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Full-jitter exponential backoff: attempt 0, 1, 2, ... -> random wait up to min(cap, base * 2^attempt). */
const backoff = (attempt: number, base = 10, cap = 80) => pause(Math.random() * Math.min(cap, base * 2 ** attempt));

/** Queue for the call's state lock (SET NX PX with a random owner token). Null if the time ran out. */
async function acquireStateLock(id: string, giveUpAt: number): Promise<string | null> {
  const token = newClaimToken();
  for (let attempt = 0; Date.now() < giveUpAt; attempt++) {
    const got = await withTimeout(claimKey(stateLockKey(id), token, { px: STATE_LOCK_PX }), Math.max(1, giveUpAt - Date.now()), "state lock").catch(
      () => false,
    );
    if (got) return token;
    await backoff(attempt);
  }
  return null;
}

/** A unique value for an owner-checked claim (prefixed so it never parses as JSON). */
export function newClaimToken(): string {
  return `t:${randomBytes(12).toString("base64url")}`;
}

/**
 * SET NX that survives a lost answer: the Upstash client retries a request
 * whose response did not arrive, and the retry of a SET NX that already went
 * through answers null. So a null reply is checked: if the key holds our own
 * unique value, the claim is ours.
 */
export async function claimKey(key: string, value: string, ttl: { ex?: number; px?: number }): Promise<boolean> {
  const opts = ttl.px ? { nx: true as const, px: ttl.px } : { nx: true as const, ex: ttl.ex ?? TTL_SECONDS };
  if ((await redis().set(key, value, opts)) === "OK") return true;
  return (await redis().get<string>(key)) === value;
}

async function releaseStateLock(id: string, token: string): Promise<void> {
  await redis()
    .eval(UNLOCK_SCRIPT, [stateLockKey(id)], [token])
    .catch(() => undefined); // it expires on its own after STATE_LOCK_PX
}

/**
 * The one way to change a call's state machine (engine, operator, caregiver,
 * Twilio callbacks). `decide` sees the current state and returns the change,
 * or null for "nothing to do"; it may throw to refuse.
 *
 * Writers to one call queue behind a short per-call lock, so they do not race
 * each other into retries; the change is still applied with a compare-and-set
 * on the call's version, so a write never lands on state it did not see (even
 * if the lock expired, or updateCall() wrote in between: then `decide` runs
 * again on the fresh state). Throws TransitionConflict only if the budget
 * (TRANSITION_BUDGET_MS) runs out. Returns null if the call does not exist.
 */
export async function transition(id: string, decide: (call: CallState) => Patch | null | undefined): Promise<TransitionResult | null> {
  const giveUpAt = Date.now() + transitionBudgetMs;
  // The budget is hard: every Redis call below gets only the time that is left.
  const bounded = <T>(p: Promise<T>, what: string): Promise<T> =>
    withTimeout(p, Math.max(1, giveUpAt - Date.now()), what).catch((err) => {
      throw err instanceof TimeoutError
        ? new TransitionConflict(`Call ${id}: state change did not go through within ${transitionBudgetMs / 1000} s (${what})`)
        : err;
    });
  // Leave room for a few optimistic attempts if the lock never comes free (e.g. its holder died).
  const token = await acquireStateLock(id, giveUpAt - 1_000);
  // Marks this transition as applied (written by the script). If the answer to the script is
  // lost and the client's retry is refused as stale, the marker says the write did happen.
  const opKey = `op:${id}:${randomBytes(9).toString("base64url")}`;
  let released = false;
  const applied = (before: CallState, set: Record<string, unknown>, del: string[], v: number): TransitionResult => {
    const after = { ...before, ...set, v } as CallState;
    for (const k of del) delete (after as unknown as Record<string, unknown>)[k];
    return { before, after, changed: true };
  };
  try {
    for (let attempt = 0; ; attempt++) {
      const before = await bounded(getCall(id), "read");
      if (!before) return null;
      const patch = decide(before);
      if (!patch) return { before, after: before, changed: false };
      const { set, del } = splitPatch(patch);
      const pairs = Object.entries(set).flat();
      let result: number;
      try {
        result = await bounded(
          redis().eval<unknown[], number>(
            TRANSITION_SCRIPT,
            [callKey(id), stateLockKey(id), opKey],
            [String(before.v ?? 0), token ?? "", Object.keys(set).length, ...pairs, ...del],
          ),
          "write",
        );
      } catch (err) {
        // No answer at all: the write may still have happened.
        if ((await withTimeout(redis().exists(opKey), 1_000, "op marker").catch(() => 0)) === 1) result = -3;
        else throw err;
      }
      if (result === -2) {
        released = true;
        return null;
      }
      if (result === -3 || (result === -1 && (await bounded(redis().exists(opKey), "op marker")) === 1)) {
        // Our own write went through; its answer was lost.
        released = true;
        const now = await getCall(id);
        return applied(before, set, del, Number(now?.v ?? Number(before.v ?? 0) + 1));
      }
      if (result !== -1) {
        released = true;
        return applied(before, set, del, Number(result));
      }
      if (Date.now() >= giveUpAt) break;
      await backoff(attempt, 10, 200);
    }
  } finally {
    if (token && !released) await releaseStateLock(id, token);
  }
  throw new TransitionConflict(`Call ${id}: state change did not go through within ${transitionBudgetMs / 1000} s`);
}

/**
 * Claim the caller's CallSid for /api/voice/incoming. Only the first request
 * gets true; a Twilio retry of the same webhook gets false and must not dial B
 * again. The claim is short-lived until the TwiML is stored, so a request that
 * crashed does not block the call forever.
 */
export async function claimIncoming(callSid: string): Promise<boolean> {
  // "pending:<token>": a retried SET whose first answer was lost still recognises its own claim.
  return claimKey(`incoming:${callSid}`, `pending:${newClaimToken()}`, { ex: 15 });
}

export async function saveIncomingTwiml(callSid: string, xml: string): Promise<void> {
  await redis().set(`incoming:${callSid}`, xml, { ex: TTL_SECONDS });
}

/** The TwiML the first request answered with, or null while it is still running. */
export async function incomingTwiml(callSid: string): Promise<string | null> {
  const v = await redis().get<string>(`incoming:${callSid}`);
  return typeof v === "string" && !v.startsWith("pending") ? v : null;
}

export async function linkSid(callSid: string, id: string): Promise<void> {
  await redis().set(`sid:${callSid}`, id, { ex: TTL_SECONDS });
}

export async function callIdForSid(callSid: string): Promise<string | null> {
  return redis().get<string>(`sid:${callSid}`);
}

export async function currentCallId(): Promise<string | null> {
  return redis().get<string>("calls:current");
}

// Dedup + append + index in one atomic step. KEYS: transcript list, phrase-seq,
// dedup key ("" = none). ARGV: phrase JSON, TTL. Returns {index, duplicate}:
// a repeated callback (or a client retry after a lost answer) gets the index of
// the phrase already stored, so it is analysed, never silently dropped, and a
// failed write leaves no dedup mark behind.
export const APPEND_PHRASE_SCRIPT = `-- pallas:append-phrase
if KEYS[3] ~= '' then
  local seen = redis.call('GET', KEYS[3])
  if seen then return {tonumber(seen), 1} end
end
redis.call('RPUSH', KEYS[1], ARGV[1])
redis.call('EXPIRE', KEYS[1], ARGV[2])
local idx = redis.call('INCR', KEYS[2])
redis.call('EXPIRE', KEYS[2], ARGV[2])
if KEYS[3] ~= '' then redis.call('SET', KEYS[3], idx, 'EX', ARGV[2]) end
return {idx, 0}`;

/** Stores a final caller phrase once per `dedupId` (Twilio SequenceId). Index is monotonic per call, from 1. */
export async function appendPhrase(id: string, text: string, dedupId?: string): Promise<{ index: number; duplicate: boolean }> {
  const dedupKey = dedupId ? `seen:tr:${id}:${dedupId}` : "";
  const [index, dup] = await redis().eval<unknown[], [number, number]>(
    APPEND_PHRASE_SCRIPT,
    [`${callKey(id)}:transcript`, `${callKey(id)}:phrase-seq`, dedupKey],
    [JSON.stringify({ t: Date.now(), text }), TTL_SECONDS],
  );
  return { index: Number(index), duplicate: Number(dup) === 1 };
}

/** Stores a final caller phrase and returns its index (monotonic per call, starting at 1). */
export async function addPhrase(id: string, text: string): Promise<number> {
  return (await appendPhrase(id, text)).index;
}

/** Phrases `from`..`to` by index (1-based, inclusive). */
export async function getPhraseRange(id: string, from: number, to: number): Promise<Phrase[]> {
  if (to < from) return [];
  const raw = await redis().lrange<Phrase | string>(`${callKey(id)}:transcript`, Math.max(0, from - 1), to - 1);
  return raw.map((p) => (typeof p === "string" ? (JSON.parse(p) as Phrase) : p));
}

/** Index of the latest final phrase (0 if none yet). */
export async function latestPhraseIndex(id: string): Promise<number> {
  return Number((await redis().get<number>(`${callKey(id)}:phrase-seq`)) ?? 0);
}

/** Highest phrase index the risk engine has already scored. */
export async function analysedIndex(id: string): Promise<number> {
  return Number((await redis().get<number>(`${callKey(id)}:analysed`)) ?? 0);
}

/** Only the holder of the "risk" lock writes this, so a plain SET cannot go backwards. */
export async function setAnalysedIndex(id: string, index: number): Promise<void> {
  await redis().set(`${callKey(id)}:analysed`, index, { ex: TTL_SECONDS });
}

export interface Phrase {
  t: number;
  text: string;
}

export async function getPhrases(id: string, last = 0): Promise<Phrase[]> {
  const raw = await redis().lrange<Phrase | string>(`${callKey(id)}:transcript`, last ? -last : 0, -1);
  return raw.map((p) => (typeof p === "string" ? (JSON.parse(p) as Phrase) : p));
}

/**
 * One event line for the operator page. With `err`, the page gets the error
 * message; the server console only gets its code (lib/redact.ts), and phone
 * numbers are masked there.
 */
export async function log(id: string, line: string, err?: unknown): Promise<void> {
  const key = `${callKey(id)}:log`;
  const stamp = new Date().toISOString().slice(11, 19);
  const detail = err === undefined ? "" : safeErrorText(err);
  console.log(`[call ${id.slice(-6)}] ${maskPhones(line)}${err === undefined ? "" : ` (${errorCode(err)})`}`);
  const stored = detail ? `${line}: ${detail}` : line;
  await redis().pipeline().rpush(key, `${stamp} ${stored}`).ltrim(key, -200, -1).expire(key, TTL_SECONDS).exec();
}

export async function getLog(id: string, last = 50): Promise<string[]> {
  return redis().lrange<string>(`${callKey(id)}:log`, -last, -1);
}

/** True only the first time this key is seen (for a day). Drops repeated webhooks. */
export async function firstTime(key: string): Promise<boolean> {
  return claimKey(`seen:${key}`, newClaimToken(), { ex: TTL_SECONDS });
}

/** Short lock against double clicks and parallel runs. */
export async function lock(id: string, name: string, ms: number): Promise<boolean> {
  const ok = await redis().set(`lock:${id}:${name}`, "1", { nx: true, px: ms });
  return ok === "OK";
}

/** Keep an existing lock for `ms` more milliseconds (used for "one Claude request per 2 s"). */
export async function extendLock(id: string, name: string, ms: number): Promise<void> {
  if (ms <= 0) await unlock(id, name);
  else await redis().set(`lock:${id}:${name}`, "1", { px: ms });
}

/** Milliseconds left on a lock, 0 if it is free. */
export async function lockTtl(id: string, name: string): Promise<number> {
  const ms = await redis().pttl(`lock:${id}:${name}`);
  return ms > 0 ? ms : 0;
}

export async function unlock(id: string, name: string): Promise<void> {
  await redis().del(`lock:${id}:${name}`);
}

export async function saveToken(token: string, id: string, ttlSeconds: number): Promise<void> {
  await redis().set(`token:${token}`, id, { ex: ttlSeconds });
}

export async function callIdForToken(token: string): Promise<string | null> {
  if (!TOKEN.test(token)) return null;
  return redis().get<string>(`token:${token}`);
}
