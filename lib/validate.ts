// Input checks shared by all routes: shapes of Twilio SIDs and our tokens,
// guarded JSON parsing, one way to answer 400.

export const CALL_SID = /^CA[0-9a-f]{32}$/;
export const CONFERENCE_SID = /^CF[0-9a-f]{32}$/;
/** Decision link token: 16 random bytes, base64url (22 characters). */
export const TOKEN = /^[A-Za-z0-9_-]{20,64}$/;

export const isCallSid = (v: unknown): v is string => typeof v === "string" && CALL_SID.test(v);

export function badRequest(error: string): Response {
  return Response.json({ error }, { status: 400, headers: { "Cache-Control": "no-store" } });
}

const MAX_JSON_BYTES = 4_096;

/** The request body as a JSON object, or null if it is not one (too big, not JSON, not an object). */
export async function readJsonObject(request: Request, maxBytes = MAX_JSON_BYTES): Promise<Record<string, unknown> | null> {
  let text: string;
  try {
    text = await request.text();
  } catch {
    return null;
  }
  if (text.length > maxBytes) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** ?callId=... of our own webhook URLs: absent is null, malformed is false. */
export function callIdParam(request: Request): string | null | false {
  const id = new URL(request.url).searchParams.get("callId");
  if (id === null) return null;
  return isCallSid(id) ? id : false;
}
