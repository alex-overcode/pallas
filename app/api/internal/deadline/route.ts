// Stage 6: QStash calls this when the caregiver's time is up (lib/scheduler.ts).
// Only requests signed by QStash are accepted. A non-2xx answer makes QStash
// retry, which is what we want when ending the call failed.

import { guarded } from "@/lib/route-guard";
import { deadlineDue, enforceDeadline, scheduleTimeout } from "@/lib/decision";
import { verifyQstashRequest } from "@/lib/scheduler";
import { badRequest, isCallSid } from "@/lib/validate";
import { getCall } from "@/lib/state";

export const maxDuration = 30;

async function handlePOST(request: Request) {
  const raw = await request.text();
  if (!(await verifyQstashRequest(request, raw))) {
    return new Response("Invalid signature", { status: 403 });
  }

  let callId: unknown;
  try {
    callId = (JSON.parse(raw) as { callId?: unknown } | null)?.callId;
  } catch {
    // handled below
  }
  if (!isCallSid(callId)) return badRequest("callId is missing or malformed");

  const call = await getCall(callId);
  if (!call) return Response.json({ ok: true, result: "unknown call" });
  // A call that is over needs nothing: no new job, no retry.
  if (call.ended) return Response.json({ ok: true, result: "call ended" });

  // Delivered early (clock skew): check again when the deadline has really passed.
  if (call.deadlineAt && Date.now() < call.deadlineAt) {
    // If the new job could not be published, this delivery is the only one left: let QStash retry it.
    if ((await scheduleTimeout(call.id, call.deadlineAt)) === "failed") {
      return Response.json({ error: "Could not reschedule the timeout, retry" }, { status: 503 });
    }
    return Response.json({ ok: true, result: "rescheduled" });
  }

  const fresh = await enforceDeadline(call);
  if (fresh.ended) return Response.json({ ok: true, result: "call ended" });
  // Still due (the decision could not be recorded) or ending the call failed: QStash retries.
  if (deadlineDue(fresh) || (fresh.decision?.by === "timeout" && fresh.decision.status === "failed")) {
    return Response.json({ error: "The timeout did not go through, retry" }, { status: 503 });
  }
  return Response.json({ ok: true, result: fresh.decision ? `decided by ${fresh.decision.by}` : "nothing to do" });
}

/** Errors never reach the framework logger with their details (lib/route-guard.ts). */
export const POST = guarded(handlePOST);
