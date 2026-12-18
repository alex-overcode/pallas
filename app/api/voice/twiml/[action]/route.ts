// TwiML documents Twilio fetches while a call is running: B joining the
// conference, the warning, waiting music, final messages. Fetching one of
// them is also Twilio's confirmation that the redirect really happened.

import { env, pallasConfigProblem, pallasTargetKind } from "@/lib/env";
import { background } from "@/lib/background";
import { respondWithin, TWILIO_RESPONSE_MS } from "@/lib/deadline";
import { claimAgentHandoff, deadlineDue, enforceDeadline, finishAgentHandoff } from "@/lib/decision";
import { syncTelegram, syncTelegramStatus } from "@/lib/notify/telegram-sync";
import { currentDecision, decisionInForce, getCall, log, transitionOrRecord, type CallState, type ProtectedLeg } from "@/lib/state";
import {
  readTwilioRequest,
  twimlResponse,
  url,
  VoiceResponse,
  type TwilioParams,
  type TwimlDoc,
} from "@/lib/twilio";
import { badRequest, callIdParam } from "@/lib/validate";
import { RINGBACK, speak, WAIT_MUSIC } from "@/lib/voice";

export const maxDuration = 30;

type Handler = (call: CallState, twiml: TwimlDoc, params: TwilioParams) => Promise<void> | void;

/** Twilio fetched this TwiML for B: B is now here. Never moves B out of "ended". */
async function protectedIs(call: CallState, leg: ProtectedLeg, clearPending?: "warn"): Promise<void> {
  await transitionOrRecord(call.id, "update B's state", (c) =>
    c.protected === "ended" || c.protected === leg
      ? null
      : { protected: leg, ...(clearPending && c.pending?.action === clearPending ? { pending: null } : {}) },
  );
}


const next = (call: CallState, action: string) => url(`/api/voice/twiml/${action}`, { callId: call.id });

/**
 * While B is outside the conference, every loop checks whether something
 * already happened: a decision (whose redirect of B may have failed) or the
 * caller hanging up. Writes the TwiML for it and returns true; false = nothing yet.
 * This is the second delivery path, so B never waits in silence or forever.
 */
function outcome(call: CallState, twiml: TwimlDoc): boolean {
  // Only a decision for the current pause: an earlier Reconnect must not pull B into a later hold.
  const d = currentDecision(call);
  if (d && decisionInForce(d)) {
    if (d.action === "end") {
      speak(twiml, d.by === "timeout" ? "endedTimeout" : "ended");
      twiml.hangup();
    } else {
      twiml.redirect({ method: "POST" }, next(call, d.action === "talk" ? "caregiver" : "join"));
    }
    return true;
  }
  if (call.ended || call.caller === "ended") {
    speak(twiml, "callerLeft");
    twiml.hangup();
    return true;
  }
  return false;
}

/** B joins the call's conference (`call-<id>`). */
function joinConference(twiml: TwimlDoc, id: string): void {
  twiml.dial({ timeLimit: env.callTimeLimitSeconds }).conference(
    {
      participantLabel: "protected",
      startConferenceOnEnter: true,
      // B must be able to leave for the warning without ending the conference;
      // B hanging up is handled through its call status instead.
      endConferenceOnExit: false,
      beep: "false",
      statusCallback: url("/api/voice/status", { callId: id }),
      statusCallbackMethod: "POST",
      statusCallbackEvent: ["start", "end", "join", "leave", "hold"],
    },
    `call-${id}`,
  );
}

/** "Talk to Mom": B dials the caregiver's phone; the result comes back to caregiver-done. */
function dialCaregiver(twiml: TwimlDoc, id: string): void {
  speak(twiml, "connectingCaregiver");
  twiml
    .dial({ callerId: env.twilioNumber, timeout: 30, action: url("/api/voice/twiml/caregiver-done", { callId: id }), method: "POST" })
    .number(
      {
        statusCallback: url("/api/voice/status", { callId: id, leg: "caregiver" }),
        statusCallbackMethod: "POST",
        statusCallbackEvent: ["ringing", "answered", "completed"],
      },
      env.caregiverPhone,
    );
}

/** Twilio's <Dial> time limit for the agent call (seconds). */
const PALLAS_TIME_LIMIT_S = 600;

/**
 * B talks to the Pallas agent: <Dial> PALLAS_DIAL_TARGET (E.164 -> <Number>,
 * sip: -> <Sip>). B can leave with *; the result comes back to pallas-done.
 * Returns false (nothing written) if the target is not usable.
 */
function dialAgent(twiml: TwimlDoc, id: string): boolean {
  const target = env.pallasDialTarget;
  const kind = pallasTargetKind(target);
  if (!kind || pallasConfigProblem()) return false;
  const dial = twiml.dial({
    callerId: env.twilioNumber,
    timeout: env.pallasAnswerTimeoutSeconds,
    hangupOnStar: true,
    timeLimit: PALLAS_TIME_LIMIT_S,
    action: url("/api/voice/twiml/pallas-done", { callId: id }),
    method: "POST",
  });
  if (kind === "sip") dial.sip(target);
  else dial.number(target);
  return true;
}

/** The recorded warning, then the waiting loop (the existing HIGH flow). */
function warningThenWait(twiml: TwimlDoc, id: string): void {
  speak(twiml, "warning");
  twiml.redirect({ method: "POST" }, url("/api/voice/twiml/wait", { callId: id }));
}

/**
 * What each TwiML document says when the full answer is not ready within the
 * response deadline: built without Redis, never silence. The state writes of
 * the real handler finish after the response.
 */
function safeTwiml(action: string, id: string | null): TwimlDoc {
  const twiml = new VoiceResponse();
  const to = (a: string) => url(`/api/voice/twiml/${a}`, id ? { callId: id } : {});
  switch (action) {
    case "ringback":
      twiml.play({ loop: 0 }, url(RINGBACK));
      break;
    case "hold-music":
      twiml.play({ loop: 0 }, url(WAIT_MUSIC));
      break;
    case "join":
      if (id) joinConference(twiml, id);
      else twiml.hangup();
      break;
    case "warn":
      speak(twiml, "warning");
      twiml.redirect({ method: "POST" }, to("wait"));
      break;
    case "pallas":
      // Env only, no Redis: dial the agent, or the warning if it is not configured.
      if (!id || !dialAgent(twiml, id)) {
        speak(twiml, "warning");
        twiml.redirect({ method: "POST" }, to("wait"));
      }
      break;
    case "pallas-done":
      // State unknown in time: the waiting loop. It follows any decision (including
      // the handoff the real handler still records after this answer), never the caller.
      speak(twiml, "wait");
      twiml.redirect({ method: "POST" }, to("wait-loop"));
      break;
    case "wait":
    case "wait-loop":
      twiml.play(url(WAIT_MUSIC));
      twiml.redirect({ method: "POST" }, to("wait-loop"));
      break;
    case "hold-please":
    case "hold-loop":
      twiml.play(url(WAIT_MUSIC));
      twiml.redirect({ method: "POST" }, to("hold-loop"));
      break;
    case "caregiver":
      if (id && env.caregiverPhone) dialCaregiver(twiml, id);
      else {
        speak(twiml, "caregiverUnreachable");
        twiml.hangup();
      }
      break;
    case "ended":
      speak(twiml, "ended");
      twiml.hangup();
      break;
    case "ended-timeout":
      speak(twiml, "endedTimeout");
      twiml.hangup();
      break;
    case "caller-left":
      speak(twiml, "callerLeft");
      twiml.hangup();
      break;
    case "unavailable":
      speak(twiml, "unavailable");
      twiml.hangup();
      break;
    default:
      twiml.hangup();
  }
  return twiml;
}

const HANDLERS: Record<string, Handler> = {
  // B answers (or comes back after Reconnect) and joins A's conference.
  async join(call, twiml) {
    if (call.protected === "ended" && call.endReason === "voicemail") {
      // Twilio already said it was a machine (async AMD can beat this request).
      twiml.hangup();
      return;
    }
    if (call.ended || call.caller === "ended") {
      // The caller is gone: an empty conference would be silence.
      speak(twiml, "callerLeft");
      twiml.hangup();
      return;
    }
    joinConference(twiml, call.id);
  },

  // What A hears while waiting for B to answer.
  ringback(_call, twiml) {
    twiml.play({ loop: 0 }, url(RINGBACK));
  },

  // What A hears on hold. Loops until the hold ends.
  "hold-music"(_call, twiml) {
    twiml.play({ loop: 0 }, url(WAIT_MUSIC));
  },

  // Stage 3: B hears the warning, then waits.
  async warn(call, twiml) {
    if (outcome(call, twiml)) return;
    await protectedIs(call, "warning", "warn");
    await log(call.id, "Protected person hears the warning");
    speak(twiml, "warning");
    twiml.redirect({ method: "POST" }, url("/api/voice/twiml/wait", { callId: call.id }));
  },

  async wait(call, twiml) {
    if (outcome(call, twiml)) return;
    await protectedIs(call, "waiting");
    speak(twiml, "wait");
    twiml.redirect({ method: "POST" }, url("/api/voice/twiml/wait-loop", { callId: call.id }));
  },

  // ~12 s of soft music per loop. Each loop also checks the caregiver's
  // deadline (second trigger after QStash). Ending the call happens after the
  // response, never inside it; B is redirected to the ending directly, and the
  // next loop speaks it otherwise.
  async "wait-loop"(call, twiml) {
    if (deadlineDue(call)) background(() => enforceDeadline(call));
    if (outcome(call, twiml)) return;
    twiml.play(url(WAIT_MUSIC));
    twiml.redirect({ method: "POST" }, url("/api/voice/twiml/wait-loop", { callId: call.id }));
  },

  // Operator put the caller on hold (no HIGH): B hears a short note, then soft music.
  async "hold-please"(call, twiml) {
    if (outcome(call, twiml)) return;
    await protectedIs(call, "on_hold");
    await log(call.id, "Protected person hears 'please stay on the line'");
    speak(twiml, "pleaseHold");
    twiml.redirect({ method: "POST" }, next(call, "hold-loop"));
  },

  async "hold-loop"(call, twiml) {
    if (outcome(call, twiml)) return;
    if (call.caller !== "held") {
      // Reconnected, but B's redirect back did not happen: join now.
      twiml.redirect({ method: "POST" }, next(call, "join"));
      return;
    }
    twiml.play(url(WAIT_MUSIC));
    twiml.redirect({ method: "POST" }, next(call, "hold-loop"));
  },

  // HIGH flow with PALLAS_ENABLED: B talks to the Pallas agent instead of hearing the warning.
  async pallas(call, twiml) {
    if (outcome(call, twiml)) return;
    if (!dialAgent(twiml, call.id)) {
      // Configuration changed since the redirect: the existing warning flow.
      await protectedIs(call, "warning", "warn");
      await log(call.id, "Pallas agent not configured: protected person hears the warning");
      warningThenWait(twiml, call.id);
      return;
    }
    await protectedIs(call, "with_agent", "warn");
    await log(call.id, "Pallas agent dialled");
    background(() => syncTelegramStatus(call.id));
  },

  /**
   * The agent's <Dial> is over. A decision made meanwhile (caregiver, operator,
   * or the timeout's "talk", which left B with the agent) wins, as in every
   * waiting loop. Answered and over: B is put through to the caregiver ("talk",
   * actor pallas), also when the caller hung up meanwhile. Unanswered: the
   * recorded warning, then wait (or "caller left" if the caller is gone).
   * Idempotent; never reconnects B to the caller.
   */
  async "pallas-done"(call, twiml, params) {
    // Twilio's DialCallStatus; only [a-z-] reaches the log.
    const status = (params.DialCallStatus || "failed").replace(/[^a-z-]/gi, "").slice(0, 20) || "unknown";
    const answered = status === "completed" || status === "answered";
    const decided = decisionInForce(currentDecision(call));
    // The caller hung up while B talked to the agent: B goes to the caregiver, not "caller left".
    const callerGoneWithAgent = answered && !decided && !call.ended && call.caller === "ended" && call.protected === "with_agent";
    if (!callerGoneWithAgent && outcome(call, twiml)) {
      await log(call.id, `Pallas agent finished (${status}) -> following the decision / call state`);
      return;
    }
    if (call.protected === "ended") {
      twiml.hangup();
      return;
    }
    // Twilio: completed / answered = the agent took the call; busy, no-answer, failed, canceled = it did not.
    if (!answered) {
      await log(call.id, `Pallas agent unavailable: ${status}`);
      await protectedIs(call, "warning");
      await log(call.id, "Protected person hears the warning");
      warningThenWait(twiml, call.id);
      background(() => syncTelegramStatus(call.id));
      return;
    }
    const seconds = Number(params.DialCallDuration);
    const handoff = await claimAgentHandoff(call.id);
    if (handoff.ok) {
      await log(call.id, `Pallas agent finished${Number.isFinite(seconds) ? ` after ${seconds} s` : ""} -> connecting caregiver`);
      twiml.redirect({ method: "POST" }, next(call, "caregiver"));
      background(async () => {
        await finishAgentHandoff(handoff.call, handoff.decision);
        await syncTelegram(call.id);
      });
      return;
    }
    // Refused: someone decided in between, or the call changed. Follow the fresh state.
    const fresh = (await getCall(call.id)) ?? call;
    if (outcome(fresh, twiml)) {
      await log(call.id, "Pallas agent finished -> following the decision / call state");
      return;
    }
    await log(call.id, `Pallas agent finished -> waiting (${handoff.error})`);
    await protectedIs(fresh, "waiting");
    speak(twiml, "wait");
    twiml.redirect({ method: "POST" }, next(call, "wait-loop"));
    background(() => syncTelegramStatus(call.id));
  },

  ended(_call, twiml) {
    speak(twiml, "ended");
    twiml.hangup();
  },

  "ended-timeout"(_call, twiml) {
    speak(twiml, "endedTimeout");
    twiml.hangup();
  },

  // "Talk to Mom": B calls the caregiver's phone (C). B counts as "with the
  // caregiver" only once C answers (status callback leg=caregiver); the
  // dial's result comes back to "caregiver-done".
  async caregiver(call, twiml) {
    if (!env.caregiverPhone) {
      await transitionOrRecord(call.id, "update B's state", () => ({ caregiverLeg: "failed" }));
      speak(twiml, "caregiverUnreachable");
      twiml.hangup();
      return;
    }
    await transitionOrRecord(call.id, "update B's state", (c) =>
      c.protected === "ended" ? null : { protected: "calling_caregiver", caregiverLeg: "ringing" },
    );
    await log(call.id, "Calling the caregiver for the protected person");
    dialCaregiver(twiml, call.id);
  },

  // The <Dial> to the caregiver is over: talked and hung up, or never answered.
  async "caregiver-done"(call, twiml, params) {
    const result = params.DialCallStatus ?? "failed";
    const talked = result === "completed" || result === "answered";
    const leg = talked ? "ended" : result === "busy" || result === "no-answer" ? result : "failed";
    await transitionOrRecord(call.id, "update B's state", () => ({ caregiverLeg: leg }));
    await log(call.id, talked ? "Call with the caregiver finished" : `Caregiver did not answer (${result})`);
    if (!talked) speak(twiml, "caregiverUnreachable");
    twiml.hangup();
  },

  "caller-left"(_call, twiml) {
    speak(twiml, "callerLeft");
    twiml.hangup();
  },

  unavailable(_call, twiml) {
    speak(twiml, "unavailable");
    twiml.hangup();
  },
};

export async function POST(request: Request, ctx: RouteContext<"/api/voice/twiml/[action]">) {
  const params = await readTwilioRequest(request);
  if (params instanceof Response) return params;

  const { action } = await ctx.params;
  const handler = Object.hasOwn(HANDLERS, action) ? HANDLERS[action] : undefined;
  if (!handler) return new Response("Unknown TwiML action", { status: 404 });
  const id = callIdParam(request);
  if (id === false) return badRequest("Malformed callId");

  // A phone is waiting on this answer: at most TWILIO_RESPONSE_MS, else safe TwiML now.
  return respondWithin(
    TWILIO_RESPONSE_MS,
    async () => {
      const call = id ? await getCall(id) : null;
      const twiml = new VoiceResponse();
      if (!call) {
        // Music endpoints still work; everything else ends politely.
        if (action === "ringback" || action === "hold-music") await handler({} as CallState, twiml, params);
        else twiml.hangup();
        return twimlResponse(twiml);
      }
      await handler(call, twiml, params);
      return twimlResponse(twiml);
    },
    () => twimlResponse(safeTwiml(action, id)),
  );
}
