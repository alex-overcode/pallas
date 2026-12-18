// Run offline with npx tsx --test app/demo/scenario.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { autoEndCountdown } from "@/lib/countdown";
import { begin, simulate } from "./scenario";

function advance(call: ReturnType<typeof begin>, seconds: number) {
  return simulate(call, { type: "tick", now: call.now + seconds * 1000 });
}

test("a request, a hold, a private warning and a caregiver alert are separate events", () => {
  const request = advance(begin("bank"), 6);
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
  for (let i = 0; i < 110; i++) call = advance(call, 1);
  assert.deepEqual(advance(begin("bank"), 110), call);
});

test("all three caregiver actions stop the deadline and survive subsequent ticks", () => {
  const held = advance(begin("bank"), 15);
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
