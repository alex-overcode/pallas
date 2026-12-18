// Stage 3: operator buttons Hold / Warn / Reconnect / End. Protected by proxy.ts.

import { guarded } from "@/lib/route-guard";
import { ActionError, operatorAction } from "@/lib/calls";
import { lock, unlock, type OperatorAction } from "@/lib/state";
import { badRequest, isCallSid, readJsonObject } from "@/lib/validate";
import { operatorView } from "@/lib/view";

const ACTIONS: OperatorAction[] = ["hold", "warn", "reconnect", "end"];

async function handlePOST(request: Request) {
  const body = await readJsonObject(request);
  if (!body) return badRequest("Expected a JSON object");
  const action = body.action as OperatorAction;
  if (!isCallSid(body.callId) || !ACTIONS.includes(action)) {
    return badRequest("callId and a valid action are required");
  }

  // A second click does not reach Twilio while the first request is still running.
  if (!(await lock(body.callId, "operator", 15_000))) {
    return Response.json({ error: "The previous action is still running" }, { status: 429 });
  }
  try {
    const call = await operatorAction(body.callId, action);
    return Response.json({ call: await operatorView(call) });
  } catch (err) {
    if (err instanceof ActionError) return Response.json({ error: err.message }, { status: err.status });
    return Response.json({ error: "Twilio request failed" }, { status: 502 });
  } finally {
    await unlock(body.callId, "operator");
  }
}

/** Errors never reach the framework logger with their details (lib/route-guard.ts). */
export const POST = guarded(handlePOST);
