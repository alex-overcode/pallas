// Call state for the operator page, polled once a second.
// /api/calls/current returns the latest call. Protected by proxy.ts.

import { guarded } from "@/lib/route-guard";
import { CLEANUP_AFTER_MS, expireStalePending, reconcileLegs } from "@/lib/calls";
import { enforceDeadline } from "@/lib/decision";
import { currentCallId, getCall, lock } from "@/lib/state";
import { badRequest, isCallSid } from "@/lib/validate";
import { operatorView } from "@/lib/view";

async function handleGET(_request: Request, ctx: RouteContext<"/api/calls/[id]">) {
  const { id: raw } = await ctx.params;
  if (raw !== "current" && !isCallSid(raw)) return badRequest("Malformed call id");
  const id = raw === "current" ? await currentCallId() : raw;
  const call = id ? await getCall(id) : null;
  if (!call) return Response.json({ call: null }, { headers: { "Cache-Control": "no-store" } });
  let fresh = await expireStalePending(await enforceDeadline(call));
  // Second path for the cleanup (the first is a QStash job): legs still not confirmed closed.
  if (fresh.ended && !fresh.legsClosed && Date.now() - (fresh.endedAt ?? 0) > CLEANUP_AFTER_MS) {
    if (await lock(fresh.id, "cleanup", 10_000)) {
      await reconcileLegs(fresh.id);
      fresh = (await getCall(fresh.id)) ?? fresh;
    }
  }
  return Response.json({ call: await operatorView(fresh) }, { headers: { "Cache-Control": "no-store" } });
}

/** Errors never reach the framework logger with their details (lib/route-guard.ts). */
export const GET = guarded(handleGET);
