// QStash calls this 30 s after a call ended (lib/calls.ts scheduleCleanup):
// both legs are hung up until Twilio confirms a final status. Only requests
// signed by QStash are accepted; 503 makes QStash retry.

import { guarded } from "@/lib/route-guard";
import { reconcileLegs } from "@/lib/calls";
import { verifyQstashRequest } from "@/lib/scheduler";
import { badRequest, isCallSid } from "@/lib/validate";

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

  if (!(await reconcileLegs(callId))) {
    return Response.json({ error: "A leg is not confirmed closed yet, retry" }, { status: 503 });
  }
  return Response.json({ ok: true });
}

/** Errors never reach the framework logger with their details (lib/route-guard.ts). */
export const POST = guarded(handlePOST);
