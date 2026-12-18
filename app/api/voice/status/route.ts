// Twilio events: conference (join / leave / hold / unhold / start / end)
// and the protected person's call status. This is where pending actions
// become confirmed, so pages never show a success Twilio did not report.
//
// Each event is applied with one transition() (lib/state.ts):
// - Twilio's SequenceNumber is checked in the same atomic step, so a repeated
//   or late callback changes nothing and triggers nothing;
// - side effects (warning, "please hold", hanging up) run only when this event
//   really changed the state, so they happen once;
// - after the call has ended, events only record that legs are gone.

import { errorCode } from "@/lib/redact";
import { errorText, hangUpConfirmed, readTwilioRequest, tw, url } from "@/lib/twilio";
import { redirectProtectedOrRecord, scheduleCleanup } from "@/lib/calls";
import { afterCallerHeld } from "@/lib/decision";
import { getCall, heldPatch, log, recordFailure, transition, transitionOrRecord, updateCall, type CallState, type Patch } from "@/lib/state";
import { badRequest, callIdParam } from "@/lib/validate";
import { respondWithin, TWILIO_RESPONSE_MS } from "@/lib/deadline";
import { background } from "@/lib/background";
import { syncTelegram } from "@/lib/notify/telegram-sync";

export const maxDuration = 30;

export async function POST(request: Request) {
  const params = await readTwilioRequest(request);
  if (params instanceof Response) return params;

  const id = callIdParam(request);
  if (!id) return badRequest("callId is missing or malformed");
  const leg = new URL(request.url).searchParams.get("leg");
  const noContent = () => new Response(null, { status: 204 });

  // Answer Twilio within TWILIO_RESPONSE_MS; slow work (lock waits, B redirects, hang-up
  // confirmation) goes on after the response.
  return respondWithin(TWILIO_RESPONSE_MS, async () => {
    const call = await getCall(id);
    if (!call) return noContent(); // expired or unknown: nothing to do
    try {
      if (params.StatusCallbackEvent) await onConferenceEvent(call.id, params);
      else if (leg === "caregiver") await onCaregiverCallStatus(call.id, params);
      else if (leg === "amd") await onAnsweredBy(call.id, params);
      else if (params.CallStatus) await onProtectedCallStatus(call.id, params);
    } catch (err) {
      // Twilio does not resend status callbacks: make the lost update visible on the operator page.
      console.error("[status] event failed:", errorCode(err));
      await recordFailure(call.id, `Twilio event ${params.StatusCallbackEvent ?? params.CallStatus ?? params.AnsweredBy ?? "?"}`, err);
    }
    // The caregiver's Telegram message follows what Twilio just confirmed (after the response).
    if (call.telegram) background(() => syncTelegram(call.id));
    return noContent();
  }, noContent);
}

type Params = Record<string, string>;

function who(call: CallState, p: Params): "caller" | "protected" | null {
  if (p.ParticipantLabel === "caller" || p.CallSid === call.callerSid) return "caller";
  if (p.ParticipantLabel === "protected" || (call.protectedSid && p.CallSid === call.protectedSid)) return "protected";
  return null;
}

/** Twilio's SequenceNumber, or null if the callback has none (then it cannot be deduplicated). */
function sequence(p: Params): number | null {
  if (p.SequenceNumber === undefined || p.SequenceNumber === "") return null;
  const n = Number(p.SequenceNumber);
  return Number.isFinite(n) ? n : null;
}

/** How many conference SequenceNumbers to keep for exact-repeat dedup. */
const CONF_SEEN_CAP = 100;

/** Hold / unhold only: ordered per participant. Leave is never skipped for ordering. */
const HOLD_UNHOLD_EVENTS = new Set(["participant-hold", "participant-unhold"]);

/** True when the old global high-water-mark dedup would have dropped this SequenceNumber. */
export function oldConfHighWaterWouldDrop(confSeq: number | undefined, seq: number): boolean {
  return confSeq !== undefined && seq <= confSeq;
}

/** Key for the per-participant hold/unhold watermark (label preferred, else CallSid). */
function holdUnholdKey(leg: "caller" | "protected" | null, p: Params): string | null {
  if (leg) return leg;
  return p.CallSid || null;
}

/** B is outside the conference hearing one of our messages (not a fresh join). */
const PROTECTED_OUTSIDE_CONF = new Set(["warning", "waiting", "with_agent", "on_hold", "calling_caregiver", "with_caregiver"]);

async function onConferenceEvent(id: string, p: Params) {
  const event = p.StatusCallbackEvent;
  const seq = sequence(p);
  let skipped = false;

  const r = await transition(id, (c) => {
    const seen = Array.isArray(c.confSeen) ? c.confSeen.map(Number).filter((n) => Number.isFinite(n)) : [];
    // Exact repeats only for the conference stream (not a high-water mark).
    if (seq !== null && seen.includes(seq)) {
      skipped = true;
      return null;
    }
    const leg = who(c, p);
    // Hold/unhold only: refuse a SequenceNumber older than this participant's watermark.
    // participant-leave is never skipped here (terminal; exact-repeat dedup handles copies).
    if (event && HOLD_UNHOLD_EVENTS.has(event) && seq !== null) {
      const key = holdUnholdKey(leg, p);
      const prev = key ? c.holdUnholdSeq?.[key] : undefined;
      if (prev !== undefined && seq < prev) {
        skipped = true;
        return null;
      }
    }

    const patch: Patch = {};
    if (seq !== null) {
      patch.confSeen = [...seen, seq].slice(-CONF_SEEN_CAP);
      if (event && HOLD_UNHOLD_EVENTS.has(event)) {
        const key = holdUnholdKey(leg, p);
        if (key) {
          const prev = c.holdUnholdSeq?.[key] ?? 0;
          patch.holdUnholdSeq = { ...(c.holdUnholdSeq ?? {}), [key]: Math.max(prev, seq) };
        }
      }
    }
    if (p.ConferenceSid && (!c.conferenceSid || event === "conference-start")) patch.conferenceSid = p.ConferenceSid;
    const pending = c.pending?.action;

    switch (event) {
      case "conference-start":
        // Twilio may deliver this before participant-join callbacks. Both legs are
        // in the room: reconcile state so HIGH / hold are not stuck on "waiting".
        if (!c.conferenceStartedAt) patch.conferenceStartedAt = Date.now();
        if (!c.ended) {
          if (c.caller !== "held" && c.caller !== "ended") patch.caller = "connected";
          if (c.protected !== "ended" && !PROTECTED_OUTSIDE_CONF.has(c.protected)) {
            patch.protected = "connected";
            if (!c.protectedJoinedAt) patch.protectedJoinedAt = Date.now();
          }
        }
        break;

      case "participant-join":
        if (c.ended) break;
        if (leg === "caller") {
          // A late join must not undo a hold or an end.
          if (c.caller === "held" || c.caller === "ended") break;
          patch.caller = c.protected === "connected" || patch.protected === "connected" ? "connected" : "waiting";
        } else if (leg === "protected") {
          if (c.protected === "ended") break; // a delayed join must not bring an ended B back
          // A join means B is in the conference (including after Reconnect from warning/wait).
          // Exact-repeat SequenceNumber dedup drops a delayed copy of the initial join after warn.
          patch.protected = "connected";
          if (!c.protectedJoinedAt) patch.protectedJoinedAt = Date.now();
          // conference-start may have been lost: B joining means the conference is up.
          if (!c.conferenceStartedAt) patch.conferenceStartedAt = Date.now();
          if (c.caller === "waiting") patch.caller = "connected";
          if (pending === "reconnect" && c.caller !== "held") patch.pending = null;
          if (c.decision?.action === "reconnect" && c.caller !== "held") patch.decision = { ...c.decision, status: "confirmed" };
        }
        break;

      case "participant-hold":
        if (c.ended || leg !== "caller" || c.caller === "ended") break;
        Object.assign(patch, heldPatch(c));
        if (pending === "hold") patch.pending = null;
        patch.warnAfterHold = null; // one-shot: consumed by this event (HDEL)
        break;

      case "participant-unhold":
        if (c.ended || leg !== "caller" || c.caller === "ended") break;
        patch.caller = "connected";
        patch.heldAt = null;
        // Reconnect is confirmed when the caller is off hold and B is back in the room.
        if (c.protected === "connected") {
          if (pending === "reconnect") patch.pending = null;
          if (c.decision?.action === "reconnect") patch.decision = { ...c.decision, status: "confirmed" };
        }
        break;

      case "participant-leave":
        if (leg !== "caller") break;
        patch.caller = "ended";
        if (c.decision && (c.decision.action === "end" || c.decision.action === "talk")) {
          patch.decision = { ...c.decision, status: "confirmed" };
        }
        if (pending === "end") patch.pending = null;
        break;
    }
    return patch;
  });

  if (!r) return;
  if (skipped) {
    await log(id, `Ignored a repeated or late Twilio event (${event} #${seq})`);
    return;
  }
  const { before, after } = r;
  const leg = who(before, p);

  switch (event) {
    case "conference-start":
      await log(id, "Conference started: both phones connected");
      break;
    case "conference-end":
      await log(id, `Conference ended (${p.ReasonConferenceEnded ?? "unknown"})`);
      break;
    case "participant-join":
      if (leg === "protected" && !before.ended) await log(id, "Protected person joined the conference");
      break;
    case "participant-hold":
      // Warning or "please hold" for B, and after HIGH the caregiver alert (lib/decision.ts).
      if (leg === "caller") await afterCallerHeld(before, after, "Twilio");
      break;
    case "participant-unhold":
      if (leg === "caller" && !before.ended && before.caller === "held") await log(id, "Caller is off hold");
      break;
    case "participant-leave":
      if (leg === "caller" && before.caller !== "ended") await onCallerLeft(after);
      else if (leg === "protected") {
        // B leaves either because we redirected it (warning, caregiver) or because B hung up;
        // the second case arrives as call status "completed".
        await log(id, "Protected person left the conference");
      }
      break;
  }
}

async function onCallerLeft(call: CallState) {
  await log(call.id, "Caller left the call");
  if (call.ended) return; // already over: nothing more to do

  // Caller hung up on their own while B is waiting outside the conference: tell B.
  // (If this redirect fails, B's waiting loop says the same on its next round.)
  const bOutside = call.protected === "warning" || call.protected === "waiting" || call.protected === "on_hold";
  if (!call.decision && bOutside && call.protectedSid) {
    await redirectProtectedOrRecord(call, "caller-left");
  }
  // B never answered or is still ringing: stop dialing.
  if ((call.protected === "dialing" || call.protected === "ringing") && call.protectedSid) {
    await hangUpOrRecord(call.id, call.protectedSid, "protected");
  }
  if (call.protected === "connected" || call.protected === "dialing" || call.protected === "ringing") {
    await markEnded(call.id, "caller hung up");
  }
}

const TERMINAL = ["completed", "busy", "no-answer", "failed", "canceled"];

/**
 * Async answering machine detection on B's call (asyncAmd). B is already in
 * the conference; a machine or fax ends B's leg and A hears "not available".
 */
async function onAnsweredBy(id: string, p: Params) {
  const answeredBy = p.AnsweredBy ?? "unknown";
  const machine = answeredBy.startsWith("machine_") || answeredBy === "fax";
  if (!machine) {
    await log(id, `Answered by ${answeredBy}`);
    return;
  }
  let applies = false;
  let why = "";
  const r = await transition(id, (c) => {
    why = amdIgnoredBecause(c, p.CallSid);
    applies = !why;
    return applies ? { protected: "ended", endReason: "voicemail" } : null;
  });
  if (!r) return;
  if (!applies) {
    await log(id, `Ignored voicemail result ${answeredBy}: ${why}`);
    return;
  }
  const call = r.after;
  await log(id, `Voicemail answered (${answeredBy}): telling the caller`);
  if (call.caller !== "ended") {
    try {
      await tw().calls(call.callerSid).update({ url: url("/api/voice/twiml/unavailable", { callId: id }), method: "POST" });
    } catch (err) {
      await updateCall(id, { lastError: `voicemail -> unavailable: ${errorText(err)}` });
      await hangUpOrRecord(id, call.callerSid, "caller");
    }
  }
  if (call.protectedSid) await hangUpOrRecord(id, call.protectedSid, "protected");
}

/** Voicemail results are trusted only for B's own call, right after it joined, before anything happened. */
const AMD_WINDOW_MS = 8_000;
function amdIgnoredBecause(c: CallState, callSid: string | undefined): string {
  if (c.ended || c.protected === "ended") return "the call is over";
  if (!c.protectedSid || callSid !== c.protectedSid) return "not B's call";
  if (c.highAt) return "the call is already in the HIGH flow";
  if (c.pauseId || c.heldAt) return "the caller has been on hold";
  if (c.decision) return "a decision exists";
  if (c.caregiverLeg || c.protected === "calling_caregiver" || c.protected === "with_caregiver") return "B is with the caregiver";
  if (c.protectedJoinedAt && Date.now() - c.protectedJoinedAt > AMD_WINDOW_MS) return "more than 8 s after B joined";
  return "";
}

/** "Talk to Mom": the caregiver's phone C. Never touches A or the end of the call. */
async function onCaregiverCallStatus(id: string, p: Params) {
  const status = p.CallStatus;
  const seq = sequence(p);
  let stale = false;
  const r = await transition(id, (c) => {
    stale = seq !== null && c.caregiverSeq !== undefined && seq <= c.caregiverSeq;
    if (stale) return null;
    const patch: Patch = seq !== null ? { caregiverSeq: seq } : {};
    if (p.CallSid) patch.caregiverSid = p.CallSid;
    if (status === "ringing" && !c.caregiverLeg) patch.caregiverLeg = "ringing";
    if (status === "in-progress" || status === "answered") {
      patch.caregiverLeg = "connected";
      if (c.protected !== "ended") patch.protected = "with_caregiver";
    }
    if (status === "completed") patch.caregiverLeg = c.caregiverLeg === "connected" ? "ended" : (c.caregiverLeg ?? "ended");
    if (status === "busy" || status === "no-answer") patch.caregiverLeg = status;
    if (status === "failed" || status === "canceled") patch.caregiverLeg = "failed";
    return patch;
  });
  if (!r || stale) return;
  if (r.after.caregiverLeg !== r.before.caregiverLeg) await log(id, `Caregiver's phone: ${r.after.caregiverLeg}`);
}

async function onProtectedCallStatus(id: string, p: Params) {
  const status = p.CallStatus;
  const seq = sequence(p);
  let stale = false;
  let otherCall = false;

  const r = await transition(id, (c) => {
    // Only B's own call: a status for any other call SID must not end this call.
    otherCall = !!(p.CallSid && c.protectedSid && p.CallSid !== c.protectedSid);
    if (otherCall) return null;
    stale = seq !== null && c.protectedSeq !== undefined && seq <= c.protectedSeq;
    if (stale) return null;
    const patch: Patch = seq !== null ? { protectedSeq: seq } : {};
    if (status === "ringing" && c.protected === "dialing") patch.protected = "ringing";
    if (TERMINAL.includes(status)) patch.protected = "ended";
    return patch;
  });
  if (!r) return;
  if (otherCall) {
    await log(id, `Ignored a call status for another call (${status})`);
    return;
  }
  if (stale) {
    await log(id, `Ignored a repeated or late call status (${status} #${seq})`);
    return;
  }
  const { before } = r;

  if (status === "ringing") {
    if (!before.ended) await log(id, "Protected person's phone is ringing");
    return;
  }
  if (status === "in-progress") {
    if (!before.ended) await log(id, "Protected person answered");
    return;
  }
  if (!TERMINAL.includes(status)) return;

  await log(id, `Protected person's call ${status}`);
  // B is gone: the caller has nobody to talk to. Only once, and not after the call ended.
  // Voicemail: A is already hearing "not available" and hangs up by itself.
  if (!before.ended && before.protected !== "ended" && before.caller !== "ended" && before.endReason !== "voicemail") {
    if (status !== "completed") {
      // B never picked up: tell A politely, then hang up.
      try {
        await tw()
          .calls(before.callerSid)
          .update({ url: url("/api/voice/twiml/unavailable", { callId: id }), method: "POST" });
      } catch {
        await hangUpOrRecord(id, before.callerSid, "caller");
      }
    } else {
      await hangUpOrRecord(id, before.callerSid, "caller");
    }
  }
  await markEnded(id, before.endReason ?? `protected ${status}`);
}

/** Hang up and wait for Twilio's confirmation; a failure goes to lastError (cleanup retries later). */
async function hangUpOrRecord(id: string, sid: string, leg: string) {
  try {
    await hangUpConfirmed(sid);
  } catch (err) {
    await updateCall(id, { lastError: `hang up ${leg}: ${errorText(err)}` });
    await log(id, `Could not confirm the ${leg} hung up`, err);
  }
}

async function markEnded(id: string, reason: string) {
  const r = await transitionOrRecord(id, "mark call ended", (c) =>
    c.ended ? null : { ended: true, endedAt: Date.now(), endReason: c.endReason ?? reason, pending: null },
  );
  if (r?.changed) {
    await log(id, `Call finished (${r.after.endReason ?? reason})`);
    await scheduleCleanup(id);
  }
}
