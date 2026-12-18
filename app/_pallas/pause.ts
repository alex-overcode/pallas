import type { CaregiverView, OperatorView } from "@/lib/view";

// A new manual hold doesn't reopen the deadline from the initial high-risk hold.
export function hasEarlierDeadline(call: Pick<OperatorView, "deadlinePause" | "pauseId">) {
  return !!call.deadlinePause && call.deadlinePause !== call.pauseId;
}

// The caregiver response omits pause IDs. A decision predating the current
// hold belongs to an earlier pause. The server still controls eligibility.
export function hasEarlierDecision(call: Pick<CaregiverView, "heldAt" | "decision" | "decided">) {
  return !call.decided && !!call.heldAt && !!call.decision && call.decision.at < call.heldAt;
}
