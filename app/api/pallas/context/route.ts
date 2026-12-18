// Context for the Pallas voice agent while it talks to the protected person.
// GET only, header X-Pallas-Secret = PALLAS_API_SECRET (constant-time). Redis
// only (no Claude, no Twilio): it must answer within a few hundred ms.
// Without a call at the agent: 200 with generic defaults, so the agent still works.

import { env } from "@/lib/env";
import { pallasContext, pallasSecretOk } from "@/lib/pallas";
import { guarded } from "@/lib/route-guard";
import { currentCallId, getCall } from "@/lib/state";

const headers = { "Cache-Control": "no-store" };

async function handleGET(request: Request): Promise<Response> {
  const given = request.headers.get("x-pallas-secret");
  if (!pallasSecretOk(given)) {
    const reason = !env.pallasApiSecret ? "not configured" : !given ? "missing secret" : "bad secret";
    console.log(`[pallas] context rejected: ${reason}`);
    return Response.json({ error: "Unauthorized" }, { status: 401, headers });
  }
  const id = await currentCallId();
  const call = id ? await getCall(id) : null;
  return Response.json(pallasContext(call), { headers });
}

/** Errors never reach the framework logger with their details (lib/route-guard.ts). */
export const GET = guarded(handleGET);
