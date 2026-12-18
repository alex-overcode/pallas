// Telegram channel: one message to the caregiver's chat with the alert,
// buttons for the three decisions and a link to the decision page. Same
// privacy rules as the SMS: fixed texts and category labels only, no
// transcript, no phone numbers. A button carries an opaque reference
// (g:<ref>:<action>, 8-character ref) that only the server can map to the
// call; never the decision token.

import { randomBytes } from "node:crypto";
import { env } from "../env";
import { categoryLabels } from "../risk/rules";
import { redis, transitionOrRecord, type CallState } from "../state";
import { registerChannel, safeCode, type AlertKind, type AlertSender } from "./index";
import { tg } from "./telegram-api";

export type ButtonAction = "end" | "talk" | "reconnect";
const ACTION_CODE: Record<ButtonAction, string> = { end: "e", talk: "t", reconnect: "r" };
export const CODE_ACTION: Record<string, ButtonAction> = { e: "end", t: "talk", r: "reconnect" };
export const CALLBACK_DATA = /^g:([A-Za-z0-9_-]{8}):([etr])$/;

const refKey = (ref: string) => `tg:cb:${ref}`;

interface InlineButton {
  text: string;
  callback_data?: string;
  url?: string;
}
export type InlineKeyboard = InlineButton[][];

export function headline(suffix: string): string {
  return `Suspicious call to ${env.protectedName} — ${suffix}`;
}

/** Fixed category labels: the only thing the message says about the call. */
export function reasonsLine(call: CallState): string {
  const labels = categoryLabels(call.risk?.categories ?? []).slice(0, 3);
  return labels.length ? `Why: the caller ${labels.join("; ")}.` : "Why: the call shows signs of a scam.";
}

/** A live status line while the alert's buttons still apply, e.g. while B talks to the Pallas agent. */
export function liveStatus(call: CallState): string | null {
  return call.protected === "with_agent" ? `${env.protectedName} is talking to Pallas.` : null;
}

/** The alert message and its buttons (pure; the ref is created by the caller). */
export function alertMessage(call: CallState, kind: AlertKind, link: string | null, ref: string): { text: string; keyboard: InlineKeyboard } {
  if (kind === "unpaused") {
    return {
      text: [headline("we could not pause the call"), reasonsLine(call), `Please call ${env.protectedName} now.`].join("\n"),
      keyboard: [],
    };
  }
  const keyboard: InlineKeyboard = [
    [
      { text: "End call", callback_data: `g:${ref}:${ACTION_CODE.end}` },
      { text: `Talk to ${env.protectedName}`, callback_data: `g:${ref}:${ACTION_CODE.talk}` },
      { text: "Reconnect", callback_data: `g:${ref}:${ACTION_CODE.reconnect}` },
    ],
  ];
  if (link) keyboard.push([detailsButton(link)]);
  return {
    text: [
      headline("call paused"),
      reasonsLine(call),
      ...(liveStatus(call) ? [liveStatus(call)!] : []),
      `If nobody decides, the call ends automatically in about ${env.caregiverTimeoutSeconds} seconds.`,
    ].join("\n"),
    keyboard,
  };
}

export const detailsButton = (link: string): InlineButton => ({ text: "Open details", url: link });

/** Which call a button reference belongs to (null if unknown or expired). */
export async function callForRef(ref: string): Promise<string | null> {
  return redis().get<string>(refKey(ref));
}

export const telegramSender: AlertSender = {
  async send(call, kind, link) {
    const chatId = env.telegramChatId;
    if (!env.telegramBotToken || !chatId) return { status: "not_configured", code: "NO_TELEGRAM_CONFIG", at: Date.now() };
    const ref = randomBytes(6).toString("base64url"); // 8 characters
    if (kind === "paused") {
      // Valid a little longer than the decision link, so late presses get a clear answer.
      await redis().set(refKey(ref), call.id, { ex: env.decisionLinkTtlMinutes * 60 + 3_600 });
    }
    const { text, keyboard } = alertMessage(call, kind, link, ref);
    try {
      const sent = await tg<{ message_id: number }>("sendMessage", {
        chat_id: chatId,
        ...(env.telegramThreadId ? { message_thread_id: Number(env.telegramThreadId) } : {}),
        text,
        reply_markup: { inline_keyboard: keyboard },
        disable_web_page_preview: true,
      });
      await transitionOrRecord(call.id, "store Telegram message", () => ({
        telegram: { chatId, messageId: sent.message_id, ref, kind, text, status: kind === "paused" ? liveStatus(call) : null },
      }));
      return { status: "sent", at: Date.now() };
    } catch (err) {
      return { status: "failed", code: safeCode("TG", err), at: Date.now() };
    }
  },
};
registerChannel("telegram", telegramSender);
