// Keeps the caregiver's Telegram message in step with the call: once Twilio
// has confirmed what happened (decision confirmed, call over), the message
// shows that outcome and loses its buttons. Driven by Twilio's status
// callbacks, so it never claims a result Twilio did not report.

import { env } from "../env";
import { currentDecision, getCall, log, transitionOrRecord, type CallState } from "../state";
import { alertMessage, headline, liveStatus, reasonsLine } from "./telegram";
import { tg } from "./telegram-api";

/** The confirmed outcome to show, or null while there is nothing final to say. */
export function telegramOutcome(call: CallState): string | null {
  const name = env.protectedName;
  const d = currentDecision(call) ?? call.decision ?? null;
  if (d && d.status === "confirmed") {
    if (d.action === "end") {
      if (d.by === "timeout") return "No decision in time — the call was ended automatically ✓";
      if (d.by === "operator") return "The operator ended the call ✓";
      return "Call ended ✓";
    }
    if (d.action === "talk") {
      if (call.protected === "with_agent") {
        // The timeout (or the caller's own hang-up) ended the caller; B finishes with the agent first.
        return d.by === "timeout"
          ? `No decision in time — the caller was disconnected ✓ ${name} is talking to Pallas; we will connect you with ${name} afterwards.`
          : `The caller is disconnected ✓ We will connect you with ${name} now.`;
      }
      if (call.caregiverLeg === "connected") return `You are connected with ${name} ✓`;
      if (call.caregiverLeg === "ended") return `Your call with ${name} has finished.`;
      if (call.caregiverLeg === "busy" || call.caregiverLeg === "no-answer" || call.caregiverLeg === "failed") {
        return `We could not connect you. Please call ${name}.`;
      }
      return "Calling you now…";
    }
    return "Reconnected ✓";
  }
  if (!call.ended && call.caller === "ended" && call.protected === "with_agent") {
    return `The caller hung up ✓ ${name} is talking to Pallas; we will connect you with ${name} afterwards.`;
  }
  if (call.ended || call.caller === "ended") return "The call has ended.";
  return null;
}

/** Edit the message to the current outcome (once per outcome) and remove the buttons. */
export async function syncTelegram(callId: string): Promise<void> {
  const call = await getCall(callId);
  const msg = call?.telegram;
  if (!call || !msg || msg.kind !== "paused") return;
  const outcome = telegramOutcome(call);
  if (!outcome || outcome === msg.final) return;
  // Claim this outcome atomically: parallel callbacks edit once.
  const r = await transitionOrRecord(callId, "Telegram message", (c) =>
    c.telegram && c.telegram.final !== outcome ? { telegram: { ...c.telegram, final: outcome } } : null,
  );
  if (!r?.changed) return;
  try {
    await tg("editMessageText", {
      chat_id: msg.chatId,
      message_id: msg.messageId,
      text: [headline(outcome), reasonsLine(call)].join("\n"),
      reply_markup: { inline_keyboard: [] },
    });
  } catch (err) {
    await log(callId, "Telegram message update failed", err);
  }
}

/**
 * Before any outcome: keep the alert's status line current (e.g. "Maria is
 * talking to Pallas.") and its buttons. Once per change; the outcome edit
 * (syncTelegram) takes over for good.
 */
export async function syncTelegramStatus(callId: string): Promise<void> {
  const call = await getCall(callId);
  const msg = call?.telegram;
  if (!call || !msg || msg.kind !== "paused" || msg.final || telegramOutcome(call)) return;
  const status = liveStatus(call);
  if ((msg.status ?? null) === status) return;
  const r = await transitionOrRecord(callId, "Telegram status", (c) =>
    c.telegram && !c.telegram.final && (c.telegram.status ?? null) !== status ? { telegram: { ...c.telegram, status } } : null,
  );
  if (!r?.changed) return;
  // The same text and buttons as the alert, built from the current state.
  const { text, keyboard } = alertMessage(r.after, "paused", call.decisionUrl ?? null, msg.ref);
  try {
    await tg("editMessageText", {
      chat_id: msg.chatId,
      message_id: msg.messageId,
      text,
      reply_markup: { inline_keyboard: keyboard },
      disable_web_page_preview: true,
    });
  } catch (err) {
    await log(callId, "Telegram status update failed", err);
  }
}
