// Twilio client, webhook signature check and small TwiML helpers.

import twilio from "twilio";
import { env } from "./env";
import { safeErrorText } from "./redact";
import { TWILIO_TIMEOUT_MS } from "./timeout";
import { badRequest, CALL_SID, CONFERENCE_SID } from "./validate";

let restClient: twilio.Twilio | null = null;

/** Lets scripts/simulate.ts replace the REST client with a recorder. Not used by the app. */
export function setTwilioClientForTests(client: unknown): void {
  restClient = client as twilio.Twilio;
}

export function tw(): twilio.Twilio {
  if (restClient) return restClient;
  // Prefer an API key (can be revoked separately); fall back to the Auth Token.
  // Every REST request is bounded (ms); hangUpConfirmed and redirects retry on their own.
  restClient =
    env.apiKeySid && env.apiKeySecret
      ? twilio(env.apiKeySid, env.apiKeySecret, { accountSid: env.accountSid, timeout: TWILIO_TIMEOUT_MS })
      : twilio(env.accountSid, env.authToken, { timeout: TWILIO_TIMEOUT_MS });
  return restClient;
}

export const VoiceResponse = twilio.twiml.VoiceResponse;
export type TwimlDoc = InstanceType<typeof VoiceResponse>;

/** Absolute URL of one of our endpoints, as Twilio must call it. */
export function url(path: string, query: Record<string, string> = {}): string {
  const qs = new URLSearchParams(query).toString();
  return `${env.baseUrl}${path}${qs ? `?${qs}` : ""}`;
}

export type TwilioParams = Record<string, string>;

/**
 * Reads a Twilio webhook (form POST) and checks X-Twilio-Signature with the Auth Token.
 * Returns the parameters, or the error response to send: 400 for a body that
 * is not a form or SIDs of the wrong shape, 403 if the request is not from Twilio.
 * The URL is rebuilt from PUBLIC_BASE_URL because behind Vercel's proxy
 * request.url may differ from the address Twilio signed.
 */
export async function readTwilioRequest(request: Request): Promise<TwilioParams | Response> {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return badRequest("Expected a form body");
  }
  const params: TwilioParams = {};
  form.forEach((value, key) => {
    if (typeof value === "string") params[key] = value;
  });

  if (!env.skipSignatureCheck) {
    const signature = request.headers.get("x-twilio-signature");
    if (!signature) return forbidden();
    const incoming = new URL(request.url);
    const signedUrl = `${env.baseUrl}${incoming.pathname}${incoming.search}`;
    if (!twilio.validateRequest(env.authToken, signature, signedUrl, params)) return forbidden();
  }

  // Signed by Twilio, but still check the shapes before they reach Redis keys and REST paths.
  if (params.CallSid !== undefined && !CALL_SID.test(params.CallSid)) return badRequest("Malformed CallSid");
  if (params.ConferenceSid !== undefined && !CONFERENCE_SID.test(params.ConferenceSid)) return badRequest("Malformed ConferenceSid");
  return params;
}

export function forbidden(): Response {
  return new Response("Invalid Twilio signature", { status: 403 });
}

export function twimlResponse(twiml: { toString(): string }): Response {
  return new Response(twiml.toString(), { headers: { "Content-Type": "text/xml" } });
}

const TERMINAL = new Set(["completed", "canceled", "failed", "busy", "no-answer"]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * End a call leg and make sure it is really over: retries, and reads the call
 * back from Twilio. Only a final status counts as success (a call Twilio does
 * not know, 404, is over too). Throws if Twilio never reports one.
 */
export async function hangUpConfirmed(callSid: string, attempts = 3): Promise<void> {
  let lastError = "no final status";
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(250 * 2 ** (i - 1));
    try {
      const updated = await tw().calls(callSid).update({ status: "completed" });
      if (TERMINAL.has(updated.status)) return;
    } catch (err) {
      lastError = errorText(err);
    }
    try {
      const current = await tw()
        .calls(callSid)
        .fetch()
        .catch((err: { status?: number }) => {
          if (err?.status === 404) return { status: "completed" as const };
          throw err;
        });
      if (TERMINAL.has(current.status)) return;
      if (current.status === "queued" || current.status === "ringing") {
        // Not answered yet: "completed" is refused for these, "canceled" works.
        const canceled = await tw().calls(callSid).update({ status: "canceled" });
        if (TERMINAL.has(canceled.status)) return;
      }
    } catch (err) {
      lastError = errorText(err);
    }
  }
  throw new Error(`Twilio did not confirm the end of the call (${lastError})`);
}

/** Short readable Twilio error for the operator page. */
export function errorText(err: unknown): string {
  // Sanitized (lib/redact.ts): no serialized Redis commands, no full phone numbers.
  return safeErrorText(err);
}
