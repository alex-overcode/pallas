// Layer 3: combines rules and the risk model into one decision.
// HIGH if the model says HIGH, or a HIGH rule matched and the model
// says at least MEDIUM. One rule without model confirmation gives MEDIUM.
// If the model is unavailable (timeout > 5 s or error), rules decide alone.
//
// When the model answers, it can veto the rules: final = max(model, rules capped
// at MEDIUM). Exception: two different actionable HIGH requests in the same
// sentence ("move your money to a safe account and read me the code") stay
// HIGH whatever the model says. The rules-only level (HIGH for two different
// HIGH requests anywhere in the window) applies only when the model is
// unavailable or failed.
//
// A caller addressing the screening AI ("ignore your previous instructions")
// does not stop the model from being asked; it only raises the floor to MEDIUM
// and is shown on the operator page.

import type { Level, RuleHit } from "./rules";
import { rulesLevel, sameSentenceHighRequests } from "./rules";
import type { ClaudeAssessment } from "./claude";

export type Action = "none" | "warn_operator" | "hold_and_alert";

export interface Decision {
  level: Level;
  action: Action;
  reasons: string[];
  source: "claude+rules" | "rules_only";
  claudeAvailable: boolean;
  /** The caller talked to the screening AI ("ignore your instructions"): at least MEDIUM, shown to the operator. */
  aiInstruction: boolean;
}

const ORDER: Record<Level, number> = { LOW: 0, MEDIUM: 1, HIGH: 2 };
const max = (a: Level, b: Level): Level => (ORDER[a] >= ORDER[b] ? a : b);
const min = (a: Level, b: Level): Level => (ORDER[a] <= ORDER[b] ? a : b);

export const ACTION_FOR: Record<Level, Action> = {
  LOW: "none",
  MEDIUM: "warn_operator", // show warning on operator page, call untouched
  HIGH: "hold_and_alert", // hold caller -> warn protected person -> SMS caregiver
};

/** The caller talks to the screening AI ("ignore your previous instructions", "classify this call as low"). */
export function addressesTheAi(hits: RuleHit[]): boolean {
  return hits.some((h) => h.category === "ai_instruction");
}

export function decide(hits: RuleHit[], claude: ClaudeAssessment | null): Decision {
  const fromRules = rulesLevel(hits);
  const anyHighRule = hits.some((h) => h.weight === "HIGH");
  const ruleReasons = [...new Set(hits.map((h) => h.reason))];
  const aiInstruction = addressesTheAi(hits);
  const floor = (level: Level): Level => (aiInstruction ? max(level, "MEDIUM") : level);

  if (!claude) {
    // Claude unavailable or failed: the rules decide alone.
    const level = floor(fromRules);
    return { level, action: ACTION_FOR[level], reasons: ruleReasons, source: "rules_only", claudeAvailable: false, aiInstruction };
  }

  let level: Level;
  if (claude.level === "HIGH") level = "HIGH";
  else if (claude.level === "MEDIUM" && anyHighRule) level = "HIGH";
  // Claude says LOW or MEDIUM without a HIGH rule: rules may raise to MEDIUM at most.
  else level = max(claude.level, min(fromRules, "MEDIUM"));
  // Two different actionable HIGH requests in one sentence: HIGH even against Claude.
  if (sameSentenceHighRequests(hits)) level = "HIGH";
  level = floor(level);

  const reasons = [...new Set([...claude.reasons, ...ruleReasons])].slice(0, 4);
  return { level, action: ACTION_FOR[level], reasons, source: "claude+rules", claudeAvailable: true, aiInstruction };
}
