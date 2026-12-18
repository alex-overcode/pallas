// Stage 6: the caregiver's decision page talks to this endpoint.
// POST {token}                    -> what the page shows (polled once a second)
// POST {token, action}            -> End / Talk to Mom / Reconnect
// The token is the only credential: 128 random bits, valid DECISION_LINK_TTL_MINUTES.
// It travels in the body, never in a query string, so it does not end up in
// access logs; GET is refused.

import { guarded } from "@/lib/route-guard";
import { decide, enforceDeadline } from "@/lib/decision";
import { callIdForToken, getCall, type CaregiverAction } from "@/lib/state";
import { badRequest, readJsonObject, TOKEN } from "@/lib/validate";
import { caregiverView } from "@/lib/view";

const ACTIONS: CaregiverAction[] = ["end", "talk", "reconnect"];
const noStore = { "Cache-Control": "no-store" };

async function callForToken(token: string) {
  const id = await callIdForToken(token);
  const call = id ? await getCall(id) : null;
  return call && call.token === token ? call : null;
}

export function GET() {
  return Response.json({ error: "Use POST with the token in the body" }, { status: 405, headers: { Allow: "POST", ...noStore } });
}

async function handlePOST(request: Request) {
  const body = await readJsonObject(request);
  if (!body) return badRequest("Expected a JSON object");
  if (typeof body.token !== "string" || !TOKEN.test(body.token)) return badRequest("token is missing or malformed");
  if (body.action !== undefined && typeof body.action !== "string") return badRequest("action must be a string");
  const call = await callForToken(body.token);

  // No action: the page's poll.
  if (body.action === undefined) {
    if (!call) return Response.json({ error: "This link is invalid or has expired" }, { status: 404, headers: noStore });
    const fresh = await enforceDeadline(call);
    return Response.json({ call: await caregiverView(fresh) }, { headers: noStore });
  }

  const action = body.action as CaregiverAction;
  if (!ACTIONS.includes(action)) return Response.json({ error: "Unknown action" }, { status: 400 });
  if (!call) return Response.json({ error: "This link is invalid or has expired" }, { status: 404 });

  const result = await decide(call.id, action, "caregiver");
  if (!result.ok) {
    return Response.json(
      { error: result.error, call: result.call ? await caregiverView(result.call) : null },
      { status: result.status },
    );
  }
  return Response.json({ call: await caregiverView(result.call) });
}

/** Errors never reach the framework logger with their details (lib/route-guard.ts). */
export const POST = guarded(handlePOST);
