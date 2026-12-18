// Run offline with npx tsx --test app/demo/scenario.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { actionsFor, describeCall } from "@/app/_pallas/call-state";
import { autoEndCountdown } from "@/lib/countdown";
import { begin, simulate } from "./scenario";

function advance(call: ReturnType<typeof begin>, seconds: number) {
  return simulate(call, { type: "tick", now: call.now + seconds * 1000 });
}

test("a request, a hold, a private warning and a caregiver alert are separate events", () => {
  const request = advance(begin("bank"), 16);
  assert.equal(request.risk?.level, "HIGH");
  assert.equal(request.pending?.action, "hold");
  assert.equal(request.caller, "connected");
  const held = advance(request, 2);
  assert.equal(held.caller, "held");
  assert.equal(held.protected, "connected");
  const warning = advance(held, 3);
  assert.equal(warning.protected, "warning");
  assert.equal(warning.alerts, undefined);
  assert.equal(autoEndCountdown(warning), null);
  const alerted = advance(warning, 1);
  assert.equal(alerted.alerts?.sms.status, "sent");
  assert.equal(autoEndCountdown(alerted), 90_000);
  const expired = advance(alerted, 90);
  assert.equal(autoEndCountdown(expired), 0);
  assert.equal(expired.pending?.by, "timeout");
  assert.equal(expired.ended, undefined);
  assert.equal(advance(expired, 2).ended, true);
});

test("a late tick reaches the same result as stepping through the call", () => {
  let call = begin("bank");
  for (let i = 0; i < 120; i++) call = advance(call, 1);
  assert.deepEqual(advance(begin("bank"), 120), call);
});

test("all three caregiver actions stop the deadline and survive subsequent ticks", () => {
  const held = advance(begin("bank"), 25);
  for (const action of ["end", "talk", "reconnect"] as const) {
    const requested = simulate(held, { type: "caregiver", action });
    const result = advance(requested, 100);
    assert.equal(result.decision?.action, action);
    assert.equal(autoEndCountdown(result), null);
    assert.equal(result.caller, action === "reconnect" ? "connected" : "ended");
    assert.equal(result.protected, action === "talk" ? "with_caregiver" : result.caller);
  }
});

test("safety advice never triggers a hold and manual intervention remains possible", () => {
  const safe = advance(begin("advice"), 120);
  assert.equal(safe.risk?.level, "LOW");
  assert.equal(safe.caller, "connected");
  assert.equal(safe.highAt, undefined);
  assert.equal(safe.alerts, undefined);
  const held = advance(simulate(safe, { type: "operator", action: "hold" }), 2);
  const warned = advance(simulate(held, { type: "operator", action: "warn" }), 2);
  assert.equal(warned.protected, "warning");
  const back = advance(simulate(warned, { type: "operator", action: "reconnect" }), 2);
  assert.equal(back.caller, "connected");
  assert.equal(advance(simulate(back, { type: "operator", action: "end" }), 2).ended, true);
});

test("the bank script only escalates on completed phrases and keeps the evidence on hold", () => {
  const sample = begin("bank");
  assert.equal(advance(sample, 3).risk, undefined);
  assert.equal(advance(sample, 4).risk?.level, "LOW");
  assert.equal(advance(sample, 11).risk?.level, "LOW");
  assert.equal(advance(sample, 12).risk?.level, "MEDIUM");
  assert.equal(advance(sample, 15).pending, undefined);
  const held = advance(sample, 18);
  assert.equal(held.risk?.level, "HIGH");
  assert.equal(held.transcript.at(-1)?.text, held.risk?.evidence);
  assert.equal(held.caller, "held");
});

test("manual hold stops speech until the caller is reconnected", () => {
  const before = advance(begin("bank"), 7);
  const held = advance(simulate(before, { type: "operator", action: "hold" }), 20);
  assert.equal(held.speechTime, before.speechTime);
  assert.deepEqual(held.transcript, before.transcript);
  const back = advance(simulate(held, { type: "operator", action: "reconnect" }), 11);
  assert.equal(back.risk?.level, "HIGH");
  assert.equal(back.pending?.action, "hold");
});

test("the dashboard distinguishes a high-risk hold request from a confirmed hold", () => {
  const request = advance(begin("bank"), 16);
  assert.equal(describeCall(request).tone, "threat");
  assert.doesNotMatch(describeCall(request).title, /on hold/);
  assert.deepEqual(actionsFor(request), ["end", "hold"]);
  const held = advance(request, 2);
  assert.equal(describeCall(held).status, "Caller on hold");
  assert.deepEqual(actionsFor(held), ["end", "warn", "reconnect"]);
  assert.doesNotMatch(describeCall(held).voice, /sent an alert/);
  const alerted = advance(held, 5);
  assert.match(describeCall(alerted).voice, /sent an alert/);
  assert.deepEqual(actionsFor(alerted), ["end", "reconnect"]);
  assert.doesNotMatch(describeCall({ ...alerted, pauseId: "later" }).voice, /sent an alert/);
  const ended = advance(alerted, 95);
  assert.equal(describeCall(ended).status, "Call ended");
  assert.deepEqual(actionsFor(ended), []);
  assert.equal(ended.risk?.level, "HIGH");
});
