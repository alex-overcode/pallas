// The Pallas voice agent's view of the call (GET /api/pallas/context): names
// from the configuration and fixed category labels only. Never a transcript,
// a phone number or a provider message.

import { createHash, timingSafeEqual } from "node:crypto";
import { env } from "./env";
import { categoryLabels } from "./risk/rules";
import { currentDecision, decisionInForce, type CallState } from "./state";

/** Constant-time check (hashes make the lengths equal). Unset secret: nobody gets in. */
export function pallasSecretOk(given: string | null): boolean {
  const want = env.pallasApiSecret;
  if (!want || !given) return false;
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(want).digest();
  return timingSafeEqual(a, b);
}

export interface PallasContext {
  protected_name: string;
  caregiver_name: string;
  risk_level: "HIGH" | "MEDIUM" | "LOW" | "unknown";
  /** Fixed category labels only, e.g. "asks to move or hand over money". */
  risk_summary: string;
  /** The caregiver's (or operator's / timeout's) decision in force for this pause, else "none". */
  caregiver_decision: "none" | "end" | "talk" | "reconnect";
}

/** The answer for the call B is on with the agent; generic defaults without one. */
export function pallasContext(call: CallState | null): PallasContext {
  const base: PallasContext = {
    protected_name: env.protectedName,
    caregiver_name: env.caregiverName,
    risk_level: "unknown",
    risk_summary: "The call showed signs of a scam.",
    caregiver_decision: "none",
  };
  if (!call || call.protected !== "with_agent") return base;
  const labels = categoryLabels(call.risk?.categories ?? []);
  const d = currentDecision(call);
  return {
    ...base,
    risk_level: call.risk?.level ?? "unknown",
    risk_summary: labels.length ? `The caller ${labels.join("; ")}.` : base.risk_summary,
    caregiver_decision: d && decisionInForce(d) ? d.action : "none",
  };
}
