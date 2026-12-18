// Stage 5 (HIGH action) and stage 6 (caregiver decision and timeout).

import { env, pallasConfigProblem } from "./env";
import {
  claimDecision,
  deadlineOpen,
  endCallerAndTell,
  fetchCallerHold,
  HOLD_CHECK_MS,
  holdCaller,
  PROTECTED_OUTSIDE,
  reconnect,
  redirectProtectedOrRecord,
  settleDecision,
  warnProtected,
} from "./calls";
import { background } from "./background";
import { scheduleDeadlineCheck } from "./scheduler";
import { createDecisionLink } from "./sms";
import { alertCaregiver } from "./notify/channels";
import { errorText, hangUpConfirmed } from "./twilio";
import {
  getCall,
  heldPatch,
  log,
  recordFailure,
  transition,
  transitionOrRecord,
  updateCall,
  type CallState,
  type CaregiverAction,
  type DecisionState,
} from "./state";

const HOLD_RETRY_MS = 1_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * HIGH risk: runs once per call. Hold A; the caregiver is alerted (decision
 * link, deadline, "call paused" SMS) once the hold is confirmed, in
 * afterCallerHeld(). If the hold fails twice and Twilio confirms the caller
 * is not on hold, the caregiver gets an alert-only SMS without a link.
 */
export async function onHighRisk(call: CallState): Promise<void> {
  // highAt is the one-shot mark: set atomically, only while the caller is talking.
  // If Twilio's conference-start arrived before participant-join, caller may still
  // be "waiting" even though both phones are in the room — treat that as connected.
  // conferenceSid alone is not enough: it is set when A joins, while B may still ring.
  let refuse: string | null = null;
  const claimed = await transition(call.id, (c) => {
    if (c.highAt) {
      refuse = "already high";
      return null;
    }
    if (c.ended || c.caller === "ended") {
      refuse = "ended";
      return null;
    }
    if (c.caller === "held") {
      refuse = "already held";
      return null;
    }
    const conferenceUp = !!c.conferenceStartedAt || c.protected === "connected";
    if (c.caller === "waiting" && conferenceUp) {
      return { highAt: Date.now(), caller: "connected", lastHighRefuse: null };
    }
    if (c.caller === "waiting") {
      refuse = "caller waiting (B not answered)";
      return null;
    }
    if (c.caller !== "connected") {
      refuse = `caller ${c.caller}`;
      return null;
    }
    return { highAt: Date.now(), lastHighRefuse: null };
  });
  if (!claimed) {
    await log(call.id, "HIGH risk: not holding (call not found)");
    return;
  }
  if (!claimed.changed) {
    // "already high" is expected every analysis after the first HIGH — stay quiet.
    // Other refusals: log only when the reason changes (avoid ~2 s spam).
    if (refuse && refuse !== "already high") {
      const noted = await transition(call.id, (c) => (c.lastHighRefuse === refuse ? null : { lastHighRefuse: refuse }));
      if (noted?.changed) await log(call.id, `HIGH risk: not holding (${refuse})`);
    }
    return;
  }
  call = claimed.after;
  await log(call.id, "HIGH risk: holding the caller");

  let current = call;
  let failure: unknown = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (attempt > 1) {
      await sleep(HOLD_RETRY_MS);
      const fresh = await getCall(call.id);
      if (!fresh || fresh.ended || fresh.caller === "ended") {
        await log(call.id, "Caller left before the hold could be retried");
        return;
      }
      if (fresh.caller === "held") return; // the first attempt did land after all
      current = fresh;
    }
    try {
      await holdCaller(current, { thenWarn: true, by: "engine" });
      failure = null;
      break;
    } catch (err) {
      failure = err;
      await log(call.id, `Auto hold attempt ${attempt} failed`, err);
    }
  }
  if (failure) await holdDidNotWork(call.id, `auto hold: ${errorText(failure)}`);
}

/**
 * Both hold requests failed (or a check found no hold): a request that timed
 * out may still have been applied, so ask Twilio first. Only a hold that
 * really did not happen sends the alert-only SMS.
 */
async function holdDidNotWork(id: string, error: string): Promise<void> {
  const call = await getCall(id);
  if (!call || call.ended || call.caller === "ended") return;
  const held = await fetchCallerHold(call).catch(() => undefined);
  if (held === true) {
    await confirmCallerHeld(id, "a participant check");
    return;
  }
  await updateCall(id, { lastError: error, holdFailed: true, warnAfterHold: null });
  await log(id, "Auto hold failed: alerting the caregiver anyway");
  const fresh = (await getCall(id)) ?? call;
  await alertCaregiver(fresh, "unpaused", null);
}

/** The caller's hold is confirmed (Twilio's callback, the REST answer, or a participant check). */
export async function confirmCallerHeld(id: string, source: string): Promise<void> {
  const r = await transition(id, (c) =>
    c.ended || c.caller === "ended" || c.caller === "held"
      ? null
      : { ...heldPatch(c), ...(c.pending?.action === "hold" ? { pending: null } : {}), warnAfterHold: null },
  );
  if (r?.changed) await afterCallerHeld(r.before, r.after, source);
}

/**
 * What follows a confirmed hold, once per pause: B leaves the silent
 * conference (warning after HIGH, else "please hold"); after HIGH the
 * caregiver is alerted now that the pause is real.
 */
export async function afterCallerHeld(before: CallState, after: CallState, source: string): Promise<void> {
  if (before.ended || before.caller === "held") return; // nothing new
  await log(after.id, `Caller is on hold (confirmed by ${source})`);
  // The first pause after HIGH always means the warning (warnAfterHold may have been cleared by a
  // failed attempt that Twilio applied after all).
  const highPause = !!after.highAt && !!after.deadlinePause && after.deadlinePause === after.pauseId;
  if (after.protected === "connected") {
    if (before.warnAfterHold || highPause) {
      try {
        await warnProtected(after, "engine", await warningTarget(after));
      } catch (err) {
        await updateCall(after.id, { lastError: `warn: ${errorText(err)}` });
        await log(after.id, "Warning failed", err);
      }
    } else {
      await redirectProtectedOrRecord(after, "hold-please");
    }
  }
  if (highPause && !after.token) {
    await startCaregiverAlert(after);
  }
}

/**
 * Where B goes after a HIGH hold: the Pallas agent when PALLAS_ENABLED and it
 * is fully configured, else the recorded warning. A misconfiguration is logged
 * (no values) and never blocks the warning.
 */
async function warningTarget(call: CallState): Promise<"warn" | "pallas"> {
  if (!env.pallasEnabled || !call.highAt) return "warn";
  const problem = pallasConfigProblem();
  if (!problem) {
    if (!env.qstashToken) {
      await log(call.id, "QStash not configured: while B talks to Pallas the timeout relies on the operator / caregiver page polls");
    }
    return "pallas";
  }
  console.error(`[pallas] ${problem}: using the recorded warning`);
  await log(call.id, `Pallas agent not configured (${problem}): recorded warning instead`);
  return "warn";
}

/** Decision link, deadline (durable via QStash) and the "call paused" SMS. */
async function startCaregiverAlert(call: CallState): Promise<void> {
  const { link } = await createDecisionLink(call);
  const deadlineAt = Date.now() + env.caregiverTimeoutSeconds * 1000;
  await updateCall(call.id, { deadlineAt });
  await scheduleTimeout(call.id, deadlineAt);
  const fresh = (await getCall(call.id)) ?? call;
  await alertCaregiver(fresh, "paused", link);
}

/**
 * No confirmation yet: ask Twilio after HOLD_CHECK_MS. Held -> confirm. Not
 * held -> the hold failed: for the engine's HIGH, hold once more, then the
 * alert-only SMS. Twilio did not say -> keep waiting for the callback.
 */
export function scheduleHoldCheck(id: string, opts: { engine?: boolean; retried?: boolean }): void {
  background(async () => {
    await sleep(HOLD_CHECK_MS);
    const call = await getCall(id);
    if (!call || call.ended || call.caller === "ended" || call.caller === "held") return;
    const held = await fetchCallerHold(call).catch(() => undefined);
    if (held === true) return confirmCallerHeld(id, "a participant check");
    if (held === undefined) return;
    await log(id, "Hold not applied (participant check)");
    await transitionOrRecord(id, "clear failed hold", (c) =>
      c.pending?.action === "hold" ? { pending: null, warnAfterHold: null } : c.warnAfterHold ? { warnAfterHold: null } : null,
    );
    if (!opts.engine || !call.highAt) return;
    if (!opts.retried) {
      try {
        const fresh = (await getCall(id)) ?? call;
        const outcome = await holdCaller(fresh, { thenWarn: true, by: "engine" });
        if (outcome !== "confirmed") scheduleHoldCheck(id, { engine: true, retried: true });
        return;
      } catch (err) {
        await log(id, "Auto hold retry failed", err);
      }
    }
    await holdDidNotWork(id, "auto hold: the hold did not take effect");
  });
}

/** Durable trigger for the timeout (QStash); the waiting loop and page polls stay as a second trigger. */
export async function scheduleTimeout(callId: string, deadlineAt: number): Promise<"scheduled" | "not_configured" | "failed"> {
  try {
    if (!(await scheduleDeadlineCheck(callId, deadlineAt))) {
      await log(callId, "QStash not configured: the timeout relies on the waiting loop and page polls");
      return "not_configured";
    }
    return "scheduled";
  } catch (err) {
    await updateCall(callId, { lastError: `schedule timeout: ${errorText(err)}` });
    await log(callId, `Could not schedule the timeout`, err);
    return "failed";
  }
}

export type DecisionResult =
  | { ok: true; call: CallState }
  | { ok: false; status: number; error: string; call?: CallState };

/**
 * The caregiver can decide once the pause is real: Twilio confirmed the
 * caller's hold and B has left the conference for the warning.
 * The timeout only needs the caller on hold (enforceDeadline).
 */
export function readyForDecision(call: CallState): boolean {
  return (
    !call.ended &&
    call.caller === "held" &&
    (PROTECTED_OUTSIDE as readonly string[]).includes(call.protected)
  );
}

/** The first decision wins; repeated clicks or a second open link change nothing. */
export async function decide(
  callId: string,
  action: CaregiverAction,
  by: DecisionState["by"],
): Promise<DecisionResult> {
  // Phase check and "first decision wins" in one atomic step.
  // The timeout while B talks to the Pallas agent: end the caller only ("talk": B goes to the
  // caregiver when the agent call is over). Chosen atomically with the claim.
  const chosen = by === "timeout" && action === "end" ? timeoutAction : action;
  let claimed: Awaited<ReturnType<typeof claimDecision>>;
  try {
    claimed = await claimDecision(callId, chosen, by, (c) => {
      if (c.ended || c.caller === "ended") return { status: 409, error: "The call has already ended" };
      if (by === "timeout" ? c.caller !== "held" : !readyForDecision(c)) {
        return { status: 409, error: "The call is not paused yet. Try again in a moment." };
      }
      return null;
    });
  } catch (err) {
    // The state store did not take the decision in time: nothing was sent to Twilio. Say so; retry is safe.
    await recordFailure(callId, `Decision ${action} (${by})`, err);
    return { ok: false, status: 503, error: "Could not record the decision. Please try again." };
  }
  if (!("decision" in claimed)) return { ok: false, ...claimed };
  const { decision, call } = claimed;
  action = decision.action;
  // Only the timeout leaves B with the agent; the caregiver's own buttons interrupt the agent.
  const keepWithAgent = by === "timeout" && action === "talk";

  await log(callId, `Decision: ${action} (${by})`);
  if (keepWithAgent) await log(callId, `Timeout while ${env.protectedName} talks to Pallas: ending the caller only, the caregiver follows the agent`);
  try {
    if (action === "end") await endCallerAndTell(call, by === "timeout" ? "ended-timeout" : "ended");
    else if (action === "talk") await endCallerAndTell(call, "caregiver", { keepProtected: keepWithAgent });
    else await reconnect(call, by === "operator" ? "operator" : "caregiver");
  } catch (err) {
    const error = errorText(err);
    // A failed decision counts as none: the caregiver may try again, the timeout still fires.
    await settleDecision(callId, decision, "failed", error).catch((x) => recordFailure(callId, "record failed decision", x));
    await recordFailure(callId, `Decision ${action}`, err);
    // Details go to the operator (lastError); the caregiver gets a plain, fixed text.
    void error;
    return { ok: false, status: 502, error: "Could not complete the action. Please try again.", call: (await getCall(callId)) ?? call };
  }
  // Twilio did it; if only the bookkeeping fails, its own callback still confirms the decision.
  await settleDecision(callId, decision, "sent").catch((x) => recordFailure(callId, "record decision as sent", x));
  return { ok: true, call: (await getCall(callId)) ?? call };
}

/** What the timeout does, decided on the state it is claimed in. */
export const timeoutAction = (c: CallState): CaregiverAction => (c.protected === "with_agent" ? "talk" : "end");

/**
 * The Pallas agent's call with B ended normally (agent hung up, or B pressed *):
 * B is put through to the caregiver, exactly like the caregiver's "Talk to"
 * button, with actor "pallas". Only if nobody decided yet: the first decision
 * wins (claimDecision), so a double callback or a decision made meanwhile is
 * never overridden. B's own TwiML (pallas-done) moves B; the caller is ended
 * here, after the response. Never reconnects B to the caller.
 */
export async function claimAgentHandoff(
  callId: string,
): Promise<{ ok: true; decision: DecisionState; call: CallState } | { ok: false; status: number; error: string }> {
  let claimed: Awaited<ReturnType<typeof claimDecision>>;
  try {
    claimed = await claimDecision(callId, "talk", "pallas", (c) => {
      if (c.ended) return { status: 409, error: "The call has already ended" };
      if (c.protected !== "with_agent" || !c.protectedSid) return { status: 409, error: "B is not with the agent" };
      // The caller is on hold, or already hung up while B talked to the agent: B still goes to the caregiver.
      if (c.caller !== "held" && c.caller !== "ended") return { status: 409, error: "The call is not paused" };
      return null;
    });
  } catch (err) {
    await recordFailure(callId, "Decision talk (pallas)", err);
    return { ok: false, status: 503, error: "Could not record the decision" };
  }
  if (!("decision" in claimed)) return { ok: false, status: claimed.status, error: claimed.error };
  await log(callId, "Decision: talk (pallas)");
  return { ok: true, decision: claimed.decision, call: claimed.call };
}

/** After the handoff's TwiML went out: end the caller (confirmed by Twilio) and settle the decision. */
export async function finishAgentHandoff(call: CallState, decision: DecisionState): Promise<void> {
  if (call.caller === "ended") {
    // The caller hung up while B talked to the agent: nothing to end, nothing Twilio will confirm.
    await transitionOrRecord(call.id, "confirm handoff", (c) =>
      c.decision && c.decision.at === decision.at && c.decision.by === decision.by && c.decision.status !== "confirmed"
        ? { decision: { ...c.decision, status: "confirmed" } }
        : null,
    );
    return;
  }
  try {
    await hangUpConfirmed(call.callerSid);
    await log(call.id, "Caller disconnected, protected person -> caregiver");
  } catch (err) {
    // B is already on the way to the caregiver; the decision stays retryable for the timeout / caregiver.
    await settleDecision(call.id, decision, "failed", errorText(err)).catch((x) => recordFailure(call.id, "record failed decision", x));
    await recordFailure(call.id, "Decision talk (pallas)", err);
    return;
  }
  await settleDecision(call.id, decision, "sent").catch((x) => recordFailure(call.id, "record decision as sent", x));
}

/**
 * No answer from the caregiver within CAREGIVER_TIMEOUT_SECONDS: end the
 * caller's leg automatically. Triggered by a QStash delayed message
 * (/api/internal/deadline), and also checked on every loop of B's waiting
 * music and every poll of the pages.
 * A failed decision counts as no decision. Only a caller who is actually on
 * hold is ended this way.
 */
export async function enforceDeadline(call: CallState): Promise<CallState> {
  if (!deadlineDue(call)) return call;
  await decide(call.id, "end", "timeout");
  return (await getCall(call.id)) ?? call;
}

/** The deadline has passed, the caller is held and no decision is in force: the timeout must act. */
export function deadlineDue(call: CallState, now = Date.now()): boolean {
  return deadlineOpen(call) && now >= call.deadlineAt! && call.caller === "held";
}
