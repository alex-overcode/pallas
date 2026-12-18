// Every network call on a live phone call has an upper bound: Twilio waits
// at most 15 s for a webhook answer, and a hanging request must not hold the
// caller in silence.

export const REDIS_TIMEOUT_MS = 2_000;
export const TWILIO_TIMEOUT_MS = 5_000;
export const QSTASH_TIMEOUT_MS = 3_000;

export class TimeoutError extends Error {}

/** Rejects with TimeoutError if `p` has not settled after `ms`. */
export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(`${label} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}
