import assert from "node:assert/strict";
import test from "node:test";
import { hasEarlierDeadline, hasEarlierDecision } from "./pause";

test("the first hold owns its deadline until a new manual pause starts", () => {
  assert.equal(hasEarlierDeadline({}), false);
  assert.equal(hasEarlierDeadline({ deadlinePause: "first", pauseId: "first" }), false);
  assert.equal(hasEarlierDeadline({ deadlinePause: "first", pauseId: "second" }), true);
});

test("reconnecting and holding again retires the preceding caregiver outcome", () => {
  const decision = { action: "reconnect", at: 20, by: "operator", status: "confirmed", error: undefined } as const;
  assert.equal(hasEarlierDecision({ decision, heldAt: 10, decided: true }), false);
  assert.equal(hasEarlierDecision({ decision, heldAt: 30, decided: false }), true);
  assert.equal(hasEarlierDecision({ decision: null, heldAt: 30, decided: false }), false);
  assert.equal(hasEarlierDecision({ decision: { ...decision, status: "failed" }, heldAt: 10, decided: false }), false);
});
