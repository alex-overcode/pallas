// Stage 5 orchestration: runs on every new final caller phrase.
// Rules (instant) + Claude (1-2 s, 5 s timeout) -> policy -> action.
//
// At most one analysis per call every 2 seconds. Every final phrase gets an
// index (lib/state.ts addPhrase); the run for phrase N does not return until
// the engine has scored phrase N or later. A run that finds the lock taken
// waits for it to expire and checks again, so a phrase that arrives inside
// another run's 2 s window is never dropped.

import { onHighRisk } from "../decision";
import {
  analysedIndex,
  extendLock,
  getCall,
  getPhraseRange,
  latestPhraseIndex,
  lock,
  lockTtl,
  log,
  recordFailure,
  setAnalysedIndex,
  updateCall,
} from "../state";
import { errorCode } from "../redact";
import { assessWithClaude } from "./claude";
import { decide } from "./policy";
import { categoryLabels, matchRules } from "./rules";

export const MIN_INTERVAL_MS = 2_000;
// The transcription route allows 60 s; leave room for the last analysis (Claude timeout 5 s).
const BUDGET_MS = 45_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Score the call until phrase `upTo` (default: the latest phrase now) has been analysed.
 * Safe to call any number of times in parallel: only one run analyses at a time.
 */
export async function analyzeCall(callId: string, upTo?: number): Promise<void> {
  const giveUpAt = Date.now() + BUDGET_MS;
  const target = upTo ?? (await latestPhraseIndex(callId));
  while (Date.now() < giveUpAt) {
    if ((await analysedIndex(callId)) >= target) return;

    // Held for the whole run (Claude may take up to 5 s), then trimmed to the 2 s window.
    if (!(await lock(callId, "risk", 15_000))) {
      // Another run is analysing or inside its 2 s window: wait for the window to end.
      const wait = Math.min((await lockTtl(callId, "risk")) || 100, MIN_INTERVAL_MS);
      await sleep(wait + 50);
      continue;
    }
    const started = Date.now();
    try {
      // Every unread phrase is analysed: windows of up to WINDOW phrases ending at most STEP
      // phrases after the cursor (overlapping by WINDOW - STEP), a few per round. The cursor only
      // moves past phrases that were in an analysed window.
      const latest = await latestPhraseIndex(callId);
      let done = await analysedIndex(callId);
      for (let batch = 0; batch < BATCHES_PER_ROUND && done < latest; batch++) {
        const end = Math.min(latest, done + STEP);
        const level = await analyzeOnce(callId, end);
        await setAnalysedIndex(callId, end);
        done = end;
        if (level === "HIGH") break; // the hold flow takes over; later windows wait (see analyzeOnce)
      }
    } catch (err) {
      // Not marked analysed: the next round of this loop tries again. Visible on the operator page.
      console.error("[risk] analysis failed:", errorCode(err));
      await recordFailure(callId, "Risk analysis", err);
    } finally {
      await extendLock(callId, "risk", MIN_INTERVAL_MS - (Date.now() - started));
    }
  }
  await log(callId, `Risk analysis gave up after ${BUDGET_MS / 1000} s; phrase ${target} not scored`);
}

/** Phrases per analysed window (Claude sees the last 10). */
const WINDOW = 10;
/** New phrases per window: the rest is overlap, so a request split over two windows is still seen. */
const STEP = 8;
const BATCHES_PER_ROUND = 3;

/** Analyse the window of phrases ending at index `end`. Returns the level, or null if paused. */
async function analyzeOnce(callId: string, end: number): Promise<"LOW" | "MEDIUM" | "HIGH" | null> {
  const call = await getCall(callId);
  // Paused while the caller is on hold or the call is over (plan, stage 5 step 7), and while a
  // HIGH is being handled (hold requested, no decision yet): a later benign window must not
  // overwrite the HIGH the operator and caregiver are acting on.
  if (!call || call.ended || call.caller === "held" || call.caller === "ended") return null;
  if (call.highAt && !call.decision) return null;

  const phrases = (await getPhraseRange(callId, Math.max(1, end - WINDOW + 1), end)).map((p) => p.text);
  if (!phrases.length) return null;

  // All languages at once: callers may switch or mix languages; rules match requests, not topics.
  const hits = matchRules(phrases.join(" "));
  // Claude is always asked; a caller addressing the AI only raises the floor to MEDIUM (policy.ts).
  const claude = await assessWithClaude(phrases, hits);
  const decision = decide(hits, claude);

  await updateCall(callId, {
    analysis: claude ? "ok" : "unavailable",
    risk: {
      ...decision,
      claimedIdentity: claude?.claimed_identity ?? "",
      evidence: claude?.evidence || hits[0]?.match || "",
      categories: [...new Set(hits.map((h) => h.category))],
      at: Date.now(),
    },
  });

  const prev = call.risk?.level;
  if (prev !== decision.level) {
    // Fixed category labels only: the model's own words stay out of logs (they are on the operator page).
    const labels = categoryLabels(hits.map((h) => h.category));
    await log(
      callId,
      `Risk ${decision.level} (${decision.source}${claude ? "" : ", Claude unavailable"}${decision.aiInstruction ? ", caller addressed the AI" : ""}): ${labels.join("; ") || "no rule signals"}`,
    );
  }

  if (decision.level === "HIGH") {
    const fresh = await getCall(callId);
    if (fresh) await onHighRisk(fresh);
  }
  return decision.level;
}
