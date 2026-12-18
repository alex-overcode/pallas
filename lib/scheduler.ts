// Durable delayed jobs through Upstash QStash. Vercel functions cannot sleep
// for 90 s, so when HIGH starts we ask QStash to call
// /api/internal/deadline back when the caregiver's time is up. QStash signs
// that request; the endpoint accepts nothing else.
//
// Without QSTASH_TOKEN nothing is scheduled and the timeout still fires from
// B's waiting loop (~every 12 s) and from page polls, as before.

import { Client, Receiver } from "@upstash/qstash";
import { env } from "./env";
import { QSTASH_TIMEOUT_MS, withTimeout } from "./timeout";
import { url } from "./twilio";

export const DEADLINE_PATH = "/api/internal/deadline";
export const CLEANUP_PATH = "/api/internal/cleanup";

export interface Scheduler {
  publish(url: string, body: unknown, delaySeconds: number): Promise<void>;
}

let override: Scheduler | null = null;
let client: Client | null = null;

/** Lets the test scripts record jobs instead of sending them. Not used by the app. */
export function setSchedulerForTests(s: Scheduler | null): void {
  override = s;
}

function scheduler(): Scheduler | null {
  if (override) return override;
  if (!env.qstashToken) return null;
  client ??= new Client({ token: env.qstashToken, baseUrl: env.qstashUrl, devMode: false, retry: { retries: 1 } });
  return {
    async publish(target, body, delaySeconds) {
      // QStash retries a failed delivery (non-2xx) on its own.
      await withTimeout(
        client!.publishJSON({ url: target, body, delay: delaySeconds, retries: 3 }),
        QSTASH_TIMEOUT_MS,
        "QStash publish",
      );
    },
  };
}

/** Ask QStash to POST `{ callId }` to one of our internal endpoints at `atMs`. Returns false if not scheduled. */
export async function scheduleJob(path: string, callId: string, atMs: number): Promise<boolean> {
  const s = scheduler();
  if (!s) return false;
  const delay = Math.max(1, Math.ceil((atMs - Date.now()) / 1000) + 1);
  await s.publish(url(path), { callId }, delay);
  return true;
}

/** Ask QStash to check the caregiver's deadline at `atMs`. */
export function scheduleDeadlineCheck(callId: string, atMs: number): Promise<boolean> {
  return scheduleJob(DEADLINE_PATH, callId, atMs);
}

/**
 * Checks the Upstash-Signature header against the raw body and the exact URL
 * QStash was told to call (rebuilt from PUBLIC_BASE_URL, as for Twilio).
 */
export async function verifyQstashRequest(request: Request, rawBody: string): Promise<boolean> {
  const signature = request.headers.get("upstash-signature");
  if (!signature || !env.qstashCurrentSigningKey || !env.qstashNextSigningKey) return false;
  const receiver = new Receiver({
    currentSigningKey: env.qstashCurrentSigningKey,
    nextSigningKey: env.qstashNextSigningKey,
    devMode: false,
  });
  const incoming = new URL(request.url);
  try {
    return await receiver.verify({
      signature,
      body: rawBody,
      url: `${env.baseUrl}${incoming.pathname}${incoming.search}`,
      clockTolerance: 5,
    });
  } catch {
    return false;
  }
}
