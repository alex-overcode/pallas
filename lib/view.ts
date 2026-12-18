// What the pages see. The caregiver's view is deliberately smaller than the operator's.

import { readyForDecision } from "./decision";
import { env } from "./env";
import { currentDecision, decisionInForce, getLog, getPhrases, type CallState } from "./state";

export async function operatorView(call: CallState) {
  const [transcript, events] = await Promise.all([getPhrases(call.id), getLog(call.id, 40)]);
  return {
    ...call,
    /** A decision is in force for the current pause (countdown hidden). */
    decided: decisionInForce(currentDecision(call)),
    protectedName: env.protectedName,
    caregiverName: env.caregiverName,
    transcript,
    events,
    now: Date.now(),
  };
}
export type OperatorView = Awaited<ReturnType<typeof operatorView>>;

export async function caregiverView(call: CallState) {
  const last = await getPhrases(call.id, 1);
  return {
    protectedName: env.protectedName,
    protectedPhone: process.env.PROTECTED_PERSON_PHONE ?? "",
    caregiverName: env.caregiverName,
    from: call.from,
    claimedIdentity: call.risk?.claimedIdentity ?? "",
    reasons: call.risk?.reasons ?? [],
    lastPhrase: last[0]?.text ?? "",
    caller: call.caller,
    protected: call.protected,
    heldAt: call.heldAt || null,
    deadlineAt: call.deadlineAt ?? null,
    // No error text for the caregiver: it may hold provider details (the operator sees lastError).
    decision: call.decision ? { ...call.decision, error: undefined } : null,
    /** A decision is in force (sent, confirmed, or sending within its 30 s lease): no buttons. */
    decided: decisionInForce(currentDecision(call)),
    /** Call version: the page drops responses older than what it shows (lib/poll.ts). */
    v: call.v ?? 0,
    /** "Talk to Mom": the caregiver's own phone, as Twilio reports it. */
    caregiverLeg: call.caregiverLeg ?? null,
    /** The buttons work only when the pause is confirmed (otherwise the API answers 409). */
    ready: readyForDecision(call),
    ended: !!call.ended,
    now: Date.now(),
  };
}
export type CaregiverView = Awaited<ReturnType<typeof caregiverView>>;
