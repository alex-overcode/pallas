// Stage 4: Twilio Real-Time Transcription posts the caller's words here.
// Final phrases are stored and analysed (stage 5); partial ones are only
// shown on the operator page.

import { background } from "@/lib/background";
import { analyzeCall } from "@/lib/risk/engine";
import { appendPhrase, getCall, log, updateCall } from "@/lib/state";
import { readTwilioRequest } from "@/lib/twilio";
import { badRequest, callIdParam } from "@/lib/validate";
import { respondWithin, TWILIO_RESPONSE_MS } from "@/lib/deadline";

// Room for the analysis that runs after the response (Claude timeout is 5 s).
export const maxDuration = 60;

export async function POST(request: Request) {
  const params = await readTwilioRequest(request);
  if (params instanceof Response) return params;

  const id = callIdParam(request);
  if (!id) return badRequest("callId is missing or malformed");
  const noContent = () => new Response(null, { status: 204 });
  return respondWithin(TWILIO_RESPONSE_MS, async () => {
    const call = await getCall(id);
    if (!call) return new Response(null, { status: 204 });
    // After the call: nothing to transcribe or analyse any more.
    if (call.ended || call.caller === "ended") return new Response(null, { status: 204 });

    switch (params.TranscriptionEvent) {
      case "transcription-started":
        await updateCall(call.id, { transcription: "on" });
        await log(call.id, "Transcription started");
        break;

      case "transcription-content": {
        let text = "";
        try {
          text = (JSON.parse(params.TranscriptionData ?? "{}") as { transcript?: string }).transcript?.trim() ?? "";
        } catch {
          // Malformed payload: ignore this phrase.
        }
        if (!text) break;
        if (params.Final === "true") {
          // Stored once per SequenceId, atomically with the dedup mark (a failed write leaves no mark,
          // so Twilio's replay stores it). A duplicate still schedules analysis: if our first write's
          // answer was lost, this is the only run that will score it; extra runs return at once.
          const { index, duplicate } = await appendPhrase(call.id, text, params.SequenceId || undefined);
          if (!duplicate) await updateCall(call.id, { partial: "" });
          // Each final phrase is scored, even when it arrives inside the 2 s throttle window.
          background(() => analyzeCall(call.id, index));
        } else {
          await updateCall(call.id, { partial: text });
        }
        break;
      }

      case "transcription-error":
        await updateCall(call.id, { transcription: "error" });
        await log(call.id, `Transcription error ${params.TranscriptionErrorCode ?? ""}`, params.TranscriptionError ?? "");
        break;

      case "transcription-stopped":
        await updateCall(call.id, { transcription: "stopped", partial: "" });
        break;
    }
    return noContent();
  }, noContent, () => new Response(null, { status: 503 })); // storage failed: let Twilio resend
}
