// Actions on a live call. Each one first claims the call through
// transition() (lib/state.ts): it checks the phase and records the action as
// "pending" in one atomic step, so two requests can never both act. Then it
// asks Twilio; the page shows the new status only after Twilio confirms it
// through /api/voice/status (or when Twilio fetches the new TwiML).

import { env } from "./env";
import { CLEANUP_PATH, scheduleJob } from "./scheduler";
import { errorText, hangUpConfirmed, tw, url } from "./twilio";
import {
  currentDecision,
  decisionInForce,
  getCall,
  log,
  recordFailure,
  transitionOrRecord,
  PENDING_TTL_MS,
  pendingActive,
  transition,
  updateCall,
  type CallState,
  type CaregiverAction,
  type DecisionState,
  type OperatorAction,
  type Patch,
  type Pending,
} from "./state";

/** An action that cannot run. status 409: wrong phase of the call; 502: Twilio refused. */
export class ActionError extends Error {
  constructor(
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}

/** B is outside the conference: hearing one of our messages, or talking to the Pallas agent. */
export const PROTECTED_OUTSIDE = ["warning", "waiting", "with_agent"] as const;
const isOutside = (call: CallState) => (PROTECTED_OUTSIDE as readonly string[]).includes(call.protected);

/** The conference SID comes with the first conference event; look it up if it hasn't arrived yet. */
async function conferenceSid(call: CallState): Promise<string> {
  if (call.conferenceSid) return call.conferenceSid;
  const list = await tw().conferences.list({ friendlyName: call.conferenceName, status: "in-progress", limit: 1 });
  if (!list[0]) throw new ActionError("Conference not found: is the call still active?");
  await updateCall(call.id, { conferenceSid: list[0].sid });
  return list[0].sid;
}

function twiml(name: string, call: CallState): string {
  return url(`/api/voice/twiml/${name}`, { callId: call.id });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Send B's call to one of our TwiML documents. Retried (3 attempts), because
 * a failed redirect leaves B in silence. Throws the last error.
 */
export async function redirectProtected(call: CallState, name: string, attempts = 3): Promise<void> {
  if (!call.protectedSid) throw new ActionError(`${env.protectedName}'s phone is not connected`);
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(400 * i);
    try {
      await tw().calls(call.protectedSid).update({ url: twiml(name, call), method: "POST" });
      return;
    } catch (err) {
      last = err;
      await log(call.id, `Redirect to ${name} failed (attempt ${i + 1})`, err);
    }
  }
  throw last;
}

/** Like redirectProtected, but a final failure is recorded in lastError instead of thrown. */
export async function redirectProtectedOrRecord(call: CallState, name: string): Promise<boolean> {
  try {
    await redirectProtected(call, name);
    return true;
  } catch (err) {
    await updateCall(call.id, { lastError: `redirect to ${name}: ${errorText(err)}` });
    return false;
  }
}

type Actor = NonNullable<Pending["by"]>;

/** Atomically check the phase (guard throws ActionError) and mark the action pending. */
async function claim(
  id: string,
  action: Pending["action"],
  by: Actor,
  guard: (c: CallState) => void,
  opts: { ignorePending?: boolean; extra?: Patch } = {},
): Promise<{ call: CallState; at: number }> {
  const at = Date.now();
  const r = await transition(id, (c) => {
    guard(c);
    const busy = pendingActive(c);
    if (busy && !opts.ignorePending) throw new ActionError(`Waiting for Twilio to confirm "${busy.action}"`);
    return { pending: { action, at, by }, lastError: null, ...opts.extra };
  });
  if (!r) throw new ActionError("Call not found", 404);
  return { call: r.after, at };
}

/** Twilio refused: clear our own pending mark (not a newer one) and record why. */
async function unclaim(id: string, at: number, error: string, extra: Patch = {}): Promise<void> {
  await updateCall(id, { lastError: error });
  // Our own pending mark only; if this fails the mark expires after PENDING_TTL_MS.
  await transitionOrRecord(id, "clear pending", (c) => (c.pending?.at === at ? { pending: null, ...extra } : null));
}

/** Ask Twilio whether the caller is on hold right now: true / false, or undefined if Twilio did not say. */
export async function fetchCallerHold(call: CallState): Promise<boolean | undefined> {
  const sid = await conferenceSid(call);
  const p = (await tw().conferences(sid).participants(call.callerSid).fetch()) as { hold?: unknown };
  return typeof p?.hold === "boolean" ? p.hold : undefined;
}

/** How long a hold request may stay unconfirmed before we ask Twilio. */
export const HOLD_CHECK_MS = 3_000;

function asActionError(err: unknown): ActionError {
  return err instanceof ActionError ? err : new ActionError(errorText(err), 502);
}

/**
 * Put the caller (A) on hold: hold music instead of B's voice. Mute is not enough, a muted caller still hears.
 * If a hold is already on its way (operator and engine at the same moment), the engine's request
 * joins it and only asks for the warning afterwards: one Twilio request, nothing overwritten.
 */
export async function holdCaller(
  call: CallState,
  opts: { thenWarn?: boolean; by?: Actor } = {},
): Promise<"confirmed" | "requested" | "joined"> {
  const at = Date.now();
  let joined = false;
  const r = await transition(call.id, (c) => {
    joined = false;
    if (c.ended || c.caller === "ended") throw new ActionError("The call has already ended");
    if (c.caller === "held") throw new ActionError("The caller is already on hold");
    if (c.caller !== "connected") throw new ActionError("The caller is not connected yet");
    const busy = pendingActive(c);
    if (busy?.action === "hold") {
      if (!opts.thenWarn) throw new ActionError("The caller is already being put on hold");
      joined = true;
      return c.warnAfterHold ? null : { warnAfterHold: true };
    }
    if (busy) throw new ActionError(`Waiting for Twilio to confirm "${busy.action}"`);
    return {
      pending: { action: "hold", at, by: opts.by ?? "operator" },
      warnAfterHold: opts.thenWarn ? true : null,
      lastError: null,
    };
  });
  if (!r) throw new ActionError("Call not found", 404);
  const { confirmCallerHeld, scheduleHoldCheck } = await import("./decision");
  if (joined) {
    // The operator's hold is on its way; check it lands, else the engine holds itself (G-09).
    await log(call.id, "Hold already requested: the warning follows it");
    scheduleHoldCheck(call.id, { engine: true });
    return "joined";
  }
  let updated: { hold?: unknown } | undefined;
  try {
    const sid = await conferenceSid(r.after);
    updated = (await tw()
      .conferences(sid)
      .participants(r.after.callerSid)
      .update({ hold: true, holdUrl: twiml("hold-music", r.after), holdMethod: "POST" })) as { hold?: unknown };
  } catch (err) {
    await unclaim(call.id, at, `hold: ${errorText(err)}`, { warnAfterHold: null });
    throw asActionError(err);
  }
  await log(call.id, opts.thenWarn ? "Hold requested (warning follows)" : "Hold requested");
  if (updated?.hold === true) {
    // Twilio's answer says the caller is on hold: that is the confirmation.
    await confirmCallerHeld(call.id, "Twilio's answer");
    return "confirmed";
  }
  scheduleHoldCheck(call.id, { engine: opts.by === "engine" });
  return "requested";
}

/**
 * Send B to the recorded warning (or, in the HIGH flow with PALLAS_ENABLED, to
 * the Pallas agent). Only after the hold is confirmed, so the caller never hears it.
 */
export async function warnProtected(call: CallState, by: Actor = "operator", target: "warn" | "pallas" = "warn"): Promise<void> {
  const { call: c, at } = await claim(call.id, "warn", by, (c) => {
    if (c.caller !== "held") throw new ActionError("Hold the caller first: the warning plays only while the caller is on hold");
    if (!c.protectedSid || c.protected === "ended") throw new ActionError(`${env.protectedName}'s phone is not connected`);
    if (isOutside(c)) throw new ActionError(`${env.protectedName} is already hearing the warning`);
  });
  try {
    await redirectProtected(c, target);
  } catch (err) {
    await unclaim(call.id, at, `warn: ${errorText(err)}`);
    throw asActionError(err);
  }
  await log(call.id, target === "pallas" ? "Pallas agent requested for the protected person" : "Warning requested for the protected person");
}

/** Take the caller off hold and bring B back into the conference. */
export async function reconnect(call: CallState, by: Actor = "operator"): Promise<void> {
  const { call: c, at } = await claim(call.id, "reconnect", by, (c) => {
    if (c.ended || c.caller === "ended") throw new ActionError("The caller has already hung up");
    if (c.caller !== "held" && !isOutside(c)) throw new ActionError("Nothing to reconnect: the call is not paused");
  });
  // Where B is while outside: brought back there if the caller cannot be taken off hold.
  // From the agent, B goes to the waiting loop (the agent's leg is gone once B was moved).
  const outsideAt = c.protected === "on_hold" ? "hold-please" : isOutside(c) ? "wait" : null;
  let bRejoined = false;
  try {
    const sid = await conferenceSid(c);
    if (c.protectedSid && c.protected !== "connected" && c.protected !== "ended") {
      await redirectProtected(c, "join");
      bRejoined = true;
    }
    if (c.caller === "held") {
      await tw().conferences(sid).participants(c.callerSid).update({ hold: false });
    }
  } catch (err) {
    // Partial reconnect: B is back in the room but the caller is still on hold -> B would sit in
    // silence. Send B back to where it waited; the decision stays retryable (failed).
    if (bRejoined && outsideAt) await redirectProtectedOrRecord(c, outsideAt);
    await unclaim(call.id, at, `reconnect: ${errorText(err)}`);
    throw asActionError(err);
  }
  await log(call.id, "Reconnect requested");
}

/**
 * End both legs and the conference. Always allowed while the call runs, whatever else is pending.
 * Succeeds only when Twilio reports a final status for each leg; otherwise 502 and lastError.
 */
export async function endAll(call: CallState, reason: string): Promise<void> {
  const { call: c, at } = await claim(
    call.id,
    "end",
    "operator",
    (c) => {
      if (c.ended && c.caller === "ended") throw new ActionError("The call has already ended");
    },
    { ignorePending: true, extra: { endReason: reason } },
  );
  const failures = await closeLegs(c, { caller: true, protected: true });
  if (c.conferenceSid) {
    await tw().conferences(c.conferenceSid).update({ status: "completed" }).catch(() => undefined);
  }
  if (failures.length) {
    await unclaim(call.id, at, `end: ${failures.join("; ")}`);
    throw new ActionError(`Could not confirm the end of the call: ${failures.join("; ")}`, 502);
  }
  await log(call.id, `End requested (${reason}), both phones confirmed hung up`);
}

/** Hang up the chosen legs and wait for Twilio's final status. Returns what failed. */
async function closeLegs(call: CallState, legs: { caller: boolean; protected: boolean }): Promise<string[]> {
  const jobs: [string, string][] = [];
  if (legs.caller) jobs.push(["caller", call.callerSid]);
  if (legs.protected && call.protectedSid) jobs.push([env.protectedName, call.protectedSid]);
  const results = await Promise.allSettled(jobs.map(([, sid]) => hangUpConfirmed(sid)));
  return results.flatMap((r, i) => (r.status === "rejected" ? [`${jobs[i][0]}: ${errorText(r.reason)}`] : []));
}

/** Grace period after the end: voicemail / "not available" messages finish by themselves. */
export const CLEANUP_AFTER_MS = 30_000;

/**
 * After a call ended, make sure no leg is left running (and billing). Both
 * legs are hung up until Twilio confirms a final status; the result is stored
 * as legsClosed. Run by a QStash job 30 s after the end and by the operator
 * page's poll. Returns false if a leg could not be confirmed (try again later).
 */
export async function reconcileLegs(callId: string): Promise<boolean> {
  const call = await getCall(callId);
  if (!call || !call.ended || call.legsClosed) return true;
  const failures = await closeLegs(call, { caller: true, protected: true });
  if (failures.length) {
    await updateCall(callId, { lastError: `cleanup: ${failures.join("; ")}` });
    await log(callId, "Cleanup could not confirm both legs", failures.join("; "));
    return false;
  }
  await transitionOrRecord(callId, "cleanup", (c) => (c.legsClosed ? null : { legsClosed: true }));
  await log(callId, "Cleanup: both phones confirmed hung up");
  return true;
}

/** Called once when a call is marked ended: schedule the durable cleanup. */
export async function scheduleCleanup(callId: string): Promise<void> {
  try {
    await scheduleJob(CLEANUP_PATH, callId, Date.now() + CLEANUP_AFTER_MS);
  } catch (err) {
    await log(callId, `Could not schedule cleanup`, err);
  }
}

/**
 * End the caller; B hears a short message (ended / connecting to the caregiver) instead of a click.
 * Ending A never depends on B's redirect: a failed redirect is recorded, A is ended anyway,
 * and A's hang-up is retried until Twilio confirms it (throws otherwise).
 */
export async function endCallerAndTell(
  call: CallState,
  next: "ended" | "ended-timeout" | "caregiver",
  opts: { keepProtected?: boolean } = {},
): Promise<void> {
  // keepProtected: B stays where it is (the timeout while B talks to the Pallas agent);
  // B's next TwiML (pallas-done) follows the decision.
  if (call.protectedSid && call.protected !== "ended" && !opts.keepProtected) {
    // Redirect B first: it leaves the conference, so ending A cannot drop B.
    // If it fails, B's waiting loop delivers the same message on its next round.
    await redirectProtectedOrRecord(call, next);
  }
  await hangUpConfirmed(call.callerSid);
  await log(call.id, opts.keepProtected ? `Caller disconnected, protected person stays with the Pallas agent -> ${next} afterwards` : `Caller disconnected, protected person -> ${next}`);
}

/** A pending action Twilio never confirmed: clear it and say so, instead of "pending" forever. */
export async function expireStalePending(call: CallState): Promise<CallState> {
  if (!call.pending || pendingActive(call)) return call;
  const r = await transition(call.id, (c) =>
    c.pending && !pendingActive(c)
      ? { pending: null, lastError: `${c.pending.action}: Twilio did not confirm within ${PENDING_TTL_MS / 1000} s` }
      : null,
  );
  if (r?.changed) await log(call.id, `${call.pending.action} was not confirmed by Twilio`);
  return r?.after ?? call;
}

/** The caregiver's 90 s deadline is running and nobody has decided yet (a failed decision counts as none). */
export function deadlineOpen(call: CallState): boolean {
  // The deadline belongs to the first pause after HIGH; a later manual hold has none.
  if (call.deadlinePause && call.deadlinePause !== call.pauseId) return false;
  return !!call.deadlineAt && !call.ended && !decisionInForce(currentDecision(call));
}

export type Refusal = { status: number; error: string };

/**
 * Record a decision atomically: the first one wins, a failed one can be replaced.
 * `check` refuses for phase reasons. Replaces the old once("decision") flag.
 */
export async function claimDecision(
  id: string,
  action: CaregiverAction | ((c: CallState) => CaregiverAction),
  by: DecisionState["by"],
  check: (c: CallState) => Refusal | null,
): Promise<{ decision: DecisionState; call: CallState } | (Refusal & { call?: CallState })> {
  const at = Date.now();
  let decision: DecisionState | null = null;
  let refusal: Refusal | null = null;
  const r = await transition(id, (c) => {
    refusal =
      decisionInForce(currentDecision(c)) ? { status: 409, error: "A decision has already been made" } : check(c);
    if (refusal) return null;
    // Resolved in the same atomic step as the claim (the timeout's action depends on where B is).
    const chosen = typeof action === "function" ? action(c) : action;
    decision = { action: chosen, by, at, status: "sending", ...(c.pauseId ? { pauseId: c.pauseId } : {}) };
    return { decision };
  });
  if (!r) return { status: 404, error: "Call not found" };
  if (refusal) return { ...(refusal as Refusal), call: r.after };
  return { decision: decision!, call: r.after };
}

const RANK = { sending: 0, sent: 1, confirmed: 2, failed: 0 } as const;

/** Move our own decision forward; never back (a Twilio confirmation may arrive before "sent"). */
export async function settleDecision(id: string, decision: DecisionState, status: "sent" | "failed", error?: string) {
  await transition(id, (c) => {
    const d = c.decision;
    if (!d || d.at !== decision.at || d.by !== decision.by) return null;
    if (d.status === "confirmed") return null; // Twilio reported the result: final, never overwritten
    if (status === "sent" && RANK[d.status] >= RANK.sent) return null;
    return { decision: { ...d, status, ...(error ? { error } : {}) } };
  });
}

/** Operator buttons (stage 3). Each action checks the phase atomically; errors come back with a 4xx/5xx status. */
export async function operatorAction(callId: string, action: OperatorAction): Promise<CallState> {
  // Reconnect / End while the caregiver's deadline runs is the decision: the timeout must not fire after it.
  let decision: DecisionState | null = null;
  const asDecision = action === "reconnect" || action === "end" ? action : null;
  if (asDecision) {
    const noDeadline: Refusal = { status: 0, error: "no deadline" };
    let claimed: Awaited<ReturnType<typeof claimDecision>>;
    try {
      claimed = await claimDecision(callId, asDecision, "operator", (c) => (c.deadlineAt && !c.ended ? null : noDeadline));
    } catch (err) {
      // Nothing sent to Twilio yet; the operator can press again.
      await recordFailure(callId, `Operator ${action}`, err);
      throw new ActionError("Could not record the action (state store busy). Please try again.", 503);
    }
    if ("decision" in claimed) {
      decision = claimed.decision;
      await log(callId, `Decision: ${action} (operator)`);
    } else if (claimed.status === 404) {
      throw new ActionError("Call not found", 404);
    } else if (claimed.error !== noDeadline.error && action === "reconnect") {
      throw new ActionError(claimed.error, claimed.status);
    }
  }

  const call = await getCall(callId);
  if (!call) throw new ActionError("Call not found", 404);
  try {
    if (action === "hold") await holdCaller(call, { by: "operator" });
    else if (action === "warn") await warnProtected(call, "operator");
    else if (action === "reconnect") await reconnect(call, "operator");
    else await endAll(call, "operator");
  } catch (err) {
    const e = asActionError(err);
    // ActionErrors are already handled by the action (409: the operator's answer; 502: lastError
    // written when it cleared its pending mark). Anything else, e.g. a state change that did not
    // go through in time, is recorded here so it is not silent.
    if (err instanceof ActionError) await log(callId, `Operator ${action} failed`, e);
    else await recordFailure(callId, `Operator ${action}`, err);
    if (decision) await settleDecision(callId, decision, "failed", e.message).catch((x) => recordFailure(callId, "record decision", x));
    throw e;
  }
  // Twilio did it: if only the bookkeeping fails now, that is not a failed action (Twilio's callback confirms it).
  if (decision) await settleDecision(callId, decision, "sent").catch((x) => recordFailure(callId, "record decision as sent", x));
  return (await getCall(callId)) ?? call;
}
