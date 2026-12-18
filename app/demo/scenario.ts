// A script in elapsed milliseconds. No server imports or live call identifiers.
import type { CaregiverAction, OperatorAction, Pending, RiskState } from "@/lib/state";
import type { OperatorView } from "@/lib/view";

export type Scenario = "bank" | "advice";
export type Input =
  | { type: "tick"; now: number }
  | { type: "operator"; action: OperatorAction }
  | { type: "caregiver"; action: CaregiverAction };

type Sample = OperatorView & { scenario: Scenario; speechTime: number };

const speech = {
  bank: ["Good morning. How are you today?", "I’m calling from your bank’s security team.",
    "There’s a problem with your account. We need to act right away.",
    "Move your money to a safe account and read me the verification code we just sent."],
  advice: ["Good morning. How are you today?", "I’m calling with a reminder from your bank.",
    "We will never ask you to tell us your PIN.", "Never share a verification code with anyone, even someone from the bank."],
};

function review(c: Sample, index: number): Sample {
  const bank = c.scenario === "bank";
  const urgent = bank && index === 2;
  const high = bank && index === 3;
  const line = speech[c.scenario][index];
  const risk: RiskState = {
    level: high ? "HIGH" : urgent ? "MEDIUM" : "LOW",
    action: high ? "hold_and_alert" : urgent ? "warn_operator" : "none",
    claimedIdentity: index ? (bank ? "the bank’s security team" : "a bank representative") : "",
    reasons: high ? ["Requests a transfer to a “safe account”", "Asks for a private verification code"]
      : urgent ? ["The caller is pressing for immediate action on a bank account."]
      : index >= 2 ? ["The caller advises against sharing secrets and asks for no personal information."]
      : ["No request for money or private information so far."],
    evidence: line, source: "claude+rules", claudeAvailable: true, aiInstruction: false, at: c.now,
  };
  if (high) {
    return request(event({ ...c, risk, highAt: c.now }, "High risk · transfer and code requests"), "hold", "engine");
  }
  return event({ ...c, risk }, urgent ? "Medium risk · pressure to act now"
    : index === 1 ? "Caller claims to represent a bank" : index >= 2 ? "Low risk · safety advice" : "Low risk · greeting");
}

export function begin(scenario: Scenario): Sample {
  return {
    scenario, speechTime: 0, id: "sample", createdAt: 0, now: 0,
    callerSid: "", protectedSid: "sample", conferenceName: "", caller: "connected", protected: "connected",
    protectedName: "Elena", caregiverName: "Alex", from: "+43 ••• •• 42",
    transcription: "on", transcript: [], events: ["0:00 Sample call connected"], decided: false,
  };
}

function event(call: Sample, message: string): Sample {
  const seconds = call.now / 1000;
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  return { ...call, events: [...call.events, `${time} ${message}`] };
}

function request(call: Sample, action: Pending["action"], by: Pending["by"]) {
  const messages = {
    hold: "Hold requested", warn: "Private warning requested", end: "End requested",
    talk: "Private call requested", reconnect: "Reconnection requested",
  };
  return event({ ...call, pending: { action, by, at: call.now } }, messages[action]);
}

function confirm(call: Sample, pending: Pending): Sample {
  const { action, by } = pending;
  const c: Sample = { ...call, pending: null };
  if (action === "hold") {
    c.caller = "held";
    c.heldAt = c.now;
    c.partial = "";
    return event(c, "Caller placed on hold");
  }
  if (action === "warn") return event({ ...c, protected: "warning" }, "Private warning playing for Elena");
  if (by === "caregiver" || by === "timeout" || c.deadlineAt || (c.highAt && !c.decided)) {
    c.decision = { action, status: "confirmed", by: by === "engine" ? "operator" : by ?? "operator", at: c.now };
    c.decided = true;
    c.deadlineAt = undefined;
  }
  if (action === "reconnect") {
    return event({ ...c, protected: "connected", caller: "connected", heldAt: undefined }, "Caller reconnected");
  }
  c.caller = "ended";
  c.transcription = "stopped";
  c.partial = "";
  if (action === "talk") {
    return event({ ...c, protected: "with_caregiver", caregiverLeg: "connected" }, "Caller disconnected. Alex and Elena are speaking privately.");
  }
  c.ended = true;
  c.endedAt = c.now;
  c.protected = "ended";
  if (c.caregiverLeg) c.caregiverLeg = "ended";
  c.endReason = by === "timeout" ? "Ended automatically after 90 seconds" : `Ended by ${by}`;
  return event(c, c.endReason);
}

// Run each scripted beat once. A manual pause also pauses the caller's speech.
function step(previous: Sample): Sample {
  const c = { ...previous, now: previous.now + 1000 };
  if (c.pending) {
    if (c.now - c.pending.at >= 2000) return confirm(c, c.pending);
    return c;
  }
  if (c.caller === "held") {
    if (c.deadlineAt && c.now >= c.deadlineAt) return request(c, "end", "timeout");
    if (c.highAt && !c.decided && !c.alerts) {
      if (c.protected === "connected") return request(c, "warn", "engine");
      if (c.protected === "warning") {
        c.deadlineAt = c.now + 90_000;
        c.alerts = { sms: { status: "sent", at: c.now } };
        return event(c, "SMS alert sent to Alex. 90 seconds to respond.");
      }
    }
    if (c.protected === "warning") return event({ ...c, protected: "waiting" }, "Elena is waiting with music");
    return c;
  }
  if (c.caller !== "connected" || c.speechTime >= 16_000) return c;

  c.speechTime += 1000;
  // Four seconds per phrase, including provisional speech and a review beat.
  const index = Math.floor((c.speechTime - 1) / 4000);
  const line = speech[c.scenario][index];
  const beat = c.speechTime % 4000;
  if (beat === 0) return review(c, index);
  if (beat === 3000) {
    c.partial = "";
    c.transcript = [...c.transcript, { t: c.now, text: line }];
    return c;
  }
  c.partial = line.split(" ").slice(0, beat === 1000 ? 3 : 7).join(" ");
  return c;
}

export function simulate(call: Sample, input: Input): Sample {
  if (call.ended) return call;
  if (input.type === "tick") {
    let next = call;
    while (!next.ended && next.now + 1000 <= input.now) next = step(next);
    return next;
  }
  if (call.pending || (input.type === "caregiver" && (!call.deadlineAt || call.decided))) return call;
  return request(call, input.action, input.type);
}
