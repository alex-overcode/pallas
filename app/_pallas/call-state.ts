import type { OperatorAction } from "@/lib/state";
import type { OperatorView } from "@/lib/view";
import type { Tone } from "./medallion";

export const callerLabel = {
  waiting: "Waiting for answer", connected: "Connected", held: "On hold", ended: "Disconnected",
};
export const protectedLabel = {
  dialing: "Dialing", ringing: "Ringing", connected: "Connected", warning: "Hearing private warning",
  waiting: "Waiting with music", on_hold: "On hold with music", calling_caregiver: "Calling caregiver",
  with_caregiver: "Speaking with caregiver", with_agent: "Talking to Pallas", ended: "Disconnected",
};
export const pendingLabel = {
  hold: "Requesting hold", warn: "Requesting warning", reconnect: "Requesting reconnection",
  end: "Requesting end", talk: "Requesting private call",
};
export const riskLabel = { HIGH: "High risk", MEDIUM: "Medium risk", LOW: "Low risk" };
export const decisionLabel = { end: "End call", reconnect: "Reconnect", talk: "Talk privately" };

export function clock(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export const riskTone = { LOW: "safe", MEDIUM: "caution", HIGH: "threat" } as const;

export function actionsFor(c: OperatorView): OperatorAction[] {
  if (c.ended) return [];
  const actions: OperatorAction[] = ["end"];
  const outside = c.protected === "warning" || c.protected === "waiting" || c.protected === "with_agent";
  if (c.caller === "connected") actions.push("hold");
  if (c.caller === "held" && !outside && c.protected !== "ended" && c.protectedSid) actions.push("warn");
  if (c.caller !== "ended" && (c.caller === "held" || outside)) actions.push("reconnect");
  return actions;
}

interface Message { tone: Tone; status: string; title: string; voice: string }

export function describeCall(c: OperatorView): Message {
  const name = c.protectedName;
  if (c.ended) return { tone: "idle", status: "Call ended", title: "The call has ended.",
    voice: c.endReason || "You can review the transcript and call history below." };
  if (c.protected === "with_caregiver") return { tone: "safe", status: "Private call",
    title: `${name} is speaking with ${c.caregiverName}.`, voice: "The original caller is disconnected." };
  if (c.protected === "with_agent" && c.caller === "ended") return { tone: "safe", status: "Talking to Pallas",
    title: `${name} is talking to Pallas.`,
    voice: `The caller is disconnected. I’ll connect ${name} with ${c.caregiverName} when they finish.` };
  if (c.caller === "ended") return { tone: "idle", status: "Caller disconnected",
    title: "The caller has left.", voice: "You can review the call history below." };
  if (c.caller === "held") {
    const sent = c.sms === "sent" || Object.values(c.alerts ?? {}).some(a => a.status === "sent");
    const alerted = sent && !c.decided && c.deadlinePause === c.pauseId;
    if (c.protected === "with_agent") return { tone: "safe", status: "Talking to Pallas",
      title: `${name} is talking to Pallas.`,
      voice: alerted ? `The caller is on hold. I sent an alert to ${c.caregiverName} to help decide what happens next.`
        : "The caller is on hold and can’t hear them." };
    return { tone: "safe", status: "Caller on hold", title: "I’ve put the caller on hold.",
      voice: alerted ? `I sent an alert to ${c.caregiverName} to help decide what happens next.`
        : c.protected === "warning" ? `${name} is hearing a private warning.`
        : "The caller can’t speak to the person I’m protecting." };
  }
  if (c.caller === "waiting") return { tone: "info", status: "Connecting", title: `I’m waiting for ${name} to answer.`,
    voice: "I’ll check the caller’s words for signs of a scam." };
  if (c.risk?.level === "HIGH") return { tone: "threat", status: "High risk",
    title: "I’ve found signs of a possible scam.",
    voice: c.pending?.action === "hold" ? "I’ve requested a hold. The caller is still connected." : "The caller is still connected. Review the evidence below." };
  if (c.risk?.level === "MEDIUM") return { tone: "caution", status: "Suspicious",
    title: "Something doesn’t add up.", voice: "I’ve flagged a concern. The call is still connected." };
  if (c.transcription !== "on") return { tone: "idle", status: "Connected",
    title: `${name}’s call is connected.`, voice: "I’m not receiving live transcription right now." };
  const reviewing = !c.risk && c.transcript.length > 0;
  return { tone: "info", status: reviewing ? "Reviewing" : "Listening",
    title: `I’m watching over ${name}’s call.`,
    voice: c.risk ? "I see no reason to interrupt this call so far." : "I’m listening for pressure, payment requests and private codes." };
}
