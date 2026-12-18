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
  bank: ["This is your bank.", "Move your money to a safe account and read me the code we just sent."],
  advice: ["We will never ask you to tell us your PIN.", "Never tell anyone your PIN."],
};

const assessment: Record<Scenario, RiskState> = {
  bank: {
    level: "HIGH", action: "hold_and_alert", claimedIdentity: "your bank",
    reasons: ["Asks for a transfer to a “safe account”", "Requests a verification code"],
    evidence: speech.bank[1], source: "rules_only", claudeAvailable: false, aiInstruction: false, at: 6000,
  },
  advice: {
    level: "LOW", action: "none", claimedIdentity: "",
    reasons: ["The caller warns against sharing a PIN.", "No request for money or information."],
    evidence: speech.advice[1], source: "rules_only", claudeAvailable: false, aiInstruction: false, at: 6000,
  },
};

export function begin(scenario: Scenario): Sample {
  return {
    scenario, speechTime: 0, id: "sample", createdAt: 0, now: 0,
    callerSid: "", conferenceName: "", caller: "connected", protected: "connected",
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
  if (c.caller !== "connected" || c.risk) return c;

  c.speechTime += 1000;
  const [first, second] = speech[c.scenario];
  switch (c.speechTime) {
    case 1000:
      c.partial = first.split(" ").slice(0, 3).join(" ");
      break;
    case 2000:
      c.partial = "";
      c.transcript = [{ t: c.now, text: first }];
      break;
    case 3000:
    case 4000:
      c.partial = second.split(" ").slice(0, c.speechTime === 3000 ? 3 : 7).join(" ");
      break;
    case 5000:
      c.partial = "";
      c.transcript = [...c.transcript, { t: c.now, text: second }];
      break;
    case 6000:
      c.risk = { ...assessment[c.scenario], at: c.now };
      if (c.scenario === "bank") {
        c.highAt = c.now;
        return request(event(c, "High risk · transfer and code requests"), "hold", "engine");
      }
      return event(c, "Low risk · safety advice. Call continues.");
  }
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
