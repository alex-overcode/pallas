// The "call ends automatically in …" countdown, shared by the operator and
// caregiver pages. Pure, so it can be tested without a browser.

export interface CountdownInput {
  deadlineAt?: number | null;
  ended?: boolean;
  caller?: string;
  /** A decision is in force (sent / confirmed / sending within its lease). */
  decided?: boolean;
  now: number;
}

/**
 * Milliseconds left before the automatic end, or null when there is nothing
 * to count down: no deadline, the call has ended (the outcome is shown
 * instead), the caller left, or a decision has been made.
 */
export function autoEndCountdown(c: CountdownInput): number | null {
  if (!c.deadlineAt || c.ended || c.caller === "ended" || c.decided) return null;
  return Math.max(0, c.deadlineAt - c.now);
}
