// Stage 1-2 (+4): Twilio calls this when someone dials our number.
// The caller (A) goes into a conference; then we dial the protected person (B)
// into the same conference. Live transcription of A starts here (stage 4).
// The answer is fast: state is written with a 3 s bound, B is dialed after
// the response. If the state store is down, A is connected straight to B.

import { guarded } from "@/lib/route-guard";
import { env } from "@/lib/env";
import { background } from "@/lib/background";
import { claimIncoming, createCall, incomingTwiml, linkSid, log, saveIncomingTwiml, transitionOrRecord } from "@/lib/state";
import { errorCode } from "@/lib/redact";
import { withTimeout } from "@/lib/timeout";
import { TWILIO_RESPONSE_MS } from "@/lib/deadline";
import { badRequest } from "@/lib/validate";
import {
  errorText,
  hangUpConfirmed,
  readTwilioRequest,
  tw,
  twimlResponse,
  url,
  VoiceResponse,
  type TwimlDoc,
} from "@/lib/twilio";
import { speak, transcriptionHints } from "@/lib/voice";

export const maxDuration = 30;

const CONFERENCE_EVENTS = ["start", "end", "join", "leave", "hold"] as const;

/** What the caller hears: transcription starts, then the conference with ring tone until B joins. */
function callerTwiml(id: string): TwimlDoc {
  const twiml = new VoiceResponse();
  // Stage 4: transcribe only the caller's voice.
  twiml.start().transcription({
    statusCallbackUrl: url("/api/transcription", { callId: id }),
    track: "inbound_track",
    transcriptionEngine: env.transcriptionEngine,
    languageCode: env.transcriptionLanguage,
    partialResults: true,
    hints: transcriptionHints(),
  });

  // Stage 2: A waits (hearing a ring tone) until B joins.
  const dial = twiml.dial({ timeLimit: env.callTimeLimitSeconds });
  dial.conference(
    {
      participantLabel: "caller",
      startConferenceOnEnter: false,
      endConferenceOnExit: true, // A hangs up -> everything ends
      beep: "false",
      waitUrl: url("/api/voice/twiml/ringback"),
      waitMethod: "POST",
      statusCallback: url("/api/voice/status", { callId: id }),
      statusCallbackMethod: "POST",
      statusCallbackEvent: [...CONFERENCE_EVENTS],
    },
    `call-${id}`,
  );
  return twiml;
}

/**
 * Our state store is unreachable: put the caller straight through to B,
 * unprotected, rather than leave them in silence. Same as the Twilio
 * fallback TwiML Bin in the README.
 */
function directDialTwiml(): TwimlDoc {
  const twiml = new VoiceResponse();
  twiml.dial({ timeout: 30, timeLimit: env.callTimeLimitSeconds }, env.protectedPhone);
  speak(twiml, "unavailable");
  return twiml;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const STATE_BUDGET_MS = 3_000; // claim + create the call; Twilio waits up to 15 s in total

async function handlePOST(request: Request) {
  const params = await readTwilioRequest(request);
  if (params instanceof Response) return params;

  // One absolute deadline for everything this request does before it answers.
  const answerBy = Date.now() + TWILIO_RESPONSE_MS;
  const left = (cap = TWILIO_RESPONSE_MS) => Math.max(1, Math.min(cap, answerBy - Date.now()));

  const callSid = params.CallSid;
  if (!callSid) return badRequest("CallSid is required");
  const id = callSid; // the caller's CallSid is unique: it is our call ID

  try {
    if (!env.protectedPhone || !env.baseUrl) throw new Error("PROTECTED_PERSON_PHONE / PUBLIC_BASE_URL missing");
  } catch (err) {
    console.error("[incoming] not configured:", errorCode(err));
    const twiml = new VoiceResponse();
    speak(twiml, "notConfigured");
    return twimlResponse(twiml);
  }

  // Twilio may send the same webhook twice (retry after a slow answer). Only the
  // first request creates the call and dials B; a replay gets the same TwiML.
  let claimed: boolean;
  try {
    claimed = await withTimeout(claimIncoming(callSid), left(STATE_BUDGET_MS), "claim incoming call");
  } catch (err) {
    console.error("[incoming] state store unavailable, connecting directly:", errorCode(err));
    return twimlResponse(directDialTwiml());
  }
  if (!claimed) {
    // Wait for the first request's TwiML, but only until the deadline (each lookup bounded too).
    while (answerBy - Date.now() > 300) {
      const stored = await withTimeout(incomingTwiml(callSid), left() - 250, "stored TwiML").catch(() => null);
      if (stored) return twimlResponse(stored);
      await sleep(Math.min(200, left()));
    }
    // The first request is still running: same conference, without a second call to B.
    return twimlResponse(callerTwiml(id));
  }

  try {
    await withTimeout(
      createCall({
        id,
        createdAt: Date.now(),
        from: params.From ?? "",
        conferenceName: `call-${id}`,
        callerSid: callSid,
        caller: "waiting",
        protected: "dialing",
        transcription: "off",
        analysis: "idle",
      }),
      left(STATE_BUDGET_MS),
      "create call",
    );
  } catch (err) {
    console.error("[incoming] could not store the call, connecting directly:", errorCode(err));
    return twimlResponse(directDialTwiml());
  }

  // Answer A right away; dialing B (a Twilio REST request) happens after the response.
  const xml = callerTwiml(id).toString();
  await withTimeout(saveIncomingTwiml(callSid, xml), left(), "store TwiML").catch(() => undefined);
  background(async () => {
    await log(id, `Incoming call from ${params.From ?? "unknown"}`);
    await dialProtected(id);
  });
  return twimlResponse(xml);
}

/** Dial B into the conference. If that fails, A hears "not available" instead of endless ringing. */
async function dialProtected(id: string): Promise<void> {
  try {
    const outbound = await tw().calls.create({
      to: env.protectedPhone,
      from: env.twilioNumber,
      url: url("/api/voice/twiml/join", { callId: id }),
      method: "POST",
      timeout: 30,
      timeLimit: env.callTimeLimitSeconds,
      // Voicemail detection runs asynchronously: B joins the conference at once (no pause after
      // "Hallo?"); if Twilio decides it was a machine, /api/voice/status?leg=amd ends B's leg.
      // AMD_ENABLED=false: no detection is requested at all.
      ...(env.amdEnabled
        ? {
            machineDetection: "Enable",
            machineDetectionTimeout: 10, // then "unknown" = treated as a person
            asyncAmd: "true",
            asyncAmdStatusCallback: url("/api/voice/status", { callId: id, leg: "amd" }),
            asyncAmdStatusCallbackMethod: "POST",
          }
        : {}),
      statusCallback: url("/api/voice/status", { callId: id, leg: "protected" }),
      statusCallbackMethod: "POST",
      statusCallbackEvent: ["initiated", "ringing", "answered", "completed"],
    });
    await linkSid(outbound.sid, id);
    // Without protectedSid nothing can redirect or hang up B: transition() retries, then it is made visible.
    await transitionOrRecord(id, "store B's call", () => ({ protectedSid: outbound.sid }));
    await log(id, `Dialing ${env.protectedName}`);
  } catch (err) {
    await transitionOrRecord(id, "dial B", () => ({ lastError: `dial B: ${errorText(err)}`, protected: "ended" }));
    await log(id, `Could not dial ${env.protectedName}`, err);
    try {
      await tw().calls(id).update({ url: url("/api/voice/twiml/unavailable", { callId: id }), method: "POST" });
    } catch {
      await hangUpConfirmed(id).catch(() => undefined); // the cleanup job confirms it later
    }
  }
}

/** Errors never reach the framework logger with their details (lib/route-guard.ts). */
export const POST = guarded(handlePOST);
