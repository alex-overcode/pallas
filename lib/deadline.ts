// One absolute response deadline for every route Twilio calls. Twilio waits
// at most 15 s for an answer (then it plays an error or retries), and a phone
// must never wait on our Redis lock or REST retries. If the work is not done
// within the deadline, the route answers with safe TwiML (or 204) right away
// and the work finishes after the response (background()).

import { background } from "./background";
import { errorCode } from "./redact";

/** What a Twilio-facing route may spend before it answers. */
export const TWILIO_RESPONSE_MS = 5_000;

/**
 * Answer with `work()`'s response if it is ready within `ms`, else with
 * `fallback()` right away (the work goes on after the response). If the work
 * fails, the route still answers: `onError` (default: the fallback).
 */
export async function respondWithin(
  ms: number,
  work: () => Promise<Response>,
  fallback: () => Response,
  onError: (err: unknown) => Response = () => fallback(),
): Promise<Response> {
  const running = work();
  running.catch(() => undefined); // a failure after the deadline is handled where it happens
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), ms);
  });
  try {
    const first = await Promise.race([running, late]);
    if (first !== "late") return first;
  } catch (err) {
    clearTimeout(timer);
    console.error("[route] failed, safe answer instead:", errorCode(err));
    return onError(err);
  }
  clearTimeout(timer);
  // Too slow: answer now, let the work finish after the response.
  background(() => running);
  return fallback();
}
