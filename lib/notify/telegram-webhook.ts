// Button presses from the caregiver's Telegram chat. They go through the
// exact same decision logic as the decision page (decide(): phase check,
// first decision wins, pause scoping, deadline, lease). The webhook answers
// the press at once; the decision itself runs after the response, and the
// message shows the result only once Twilio confirms it (syncTelegram).

import { createHash, timingSafeEqual } from "node:crypto";
import { background } from "../background";
import { decide, readyForDecision } from "../decision";
import { env } from "../env";
import { currentDecision, decisionInForce, firstTime, getCall, log } from "../state";
import { CALLBACK_DATA, callForRef, CODE_ACTION, detailsButton, headline, reasonsLine } from "./telegram";
import { tg } from "./telegram-api";

/** Constant-time check of X-Telegram-Bot-Api-Secret-Token (hashes make the lengths equal). */
export function webhookSecretOk(given: string | null): boolean {
  const want = env.telegramWebhookSecret;
  if (!want || !given) return false;
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(want).digest();
  return timingSafeEqual(a, b);
}

interface CallbackQuery {
  id?: string;
  data?: string;
  from?: { id?: number | string };
  message?: { message_id?: number; chat?: { id?: number | string } };
}

export const TEXT = {
  working: "Working…",
  wait: "Please wait a second and try again",
  expired: "This alert has expired.",
  already: "Already being handled ✓",
  test: "Test button works ✓",
} as const;

async function answer(id: string | undefined, text: string): Promise<void> {
  if (!id) return;
  await tg("answerCallbackQuery", { callback_query_id: id, text }, 2_000).catch(() => undefined);
}

/** Handle one update. Anything not from the caregiver's chat, or not a known button, is ignored. */
export async function handleTelegramUpdate(update: Record<string, unknown>): Promise<void> {
  const updateId = update.update_id;
  if (typeof updateId === "number" && !(await firstTime(`tgupd:${updateId}`))) return; // Telegram resent it
  const cq = update.callback_query as CallbackQuery | undefined;
  if (!cq || typeof cq !== "object") return; // plain messages ("/start") are not acted on
  const chatId = String(cq.message?.chat?.id ?? "");
  if (!env.telegramChatId || chatId !== env.telegramChatId) return;

  const data = typeof cq.data === "string" ? cq.data : "";
  if (data === "test:noop") return answer(cq.id, TEXT.test);
  const m = CALLBACK_DATA.exec(data);
  if (!m) return;
  const callId = await callForRef(m[1]);
  const call = callId ? await getCall(callId) : null;
  if (!call) return answer(cq.id, TEXT.expired);
  const action = CODE_ACTION[m[2]];

  if (decisionInForce(currentDecision(call))) return answer(cq.id, TEXT.already);
  if (call.ended || call.caller === "ended") return answer(cq.id, TEXT.expired);
  if (!readyForDecision(call)) return answer(cq.id, TEXT.wait);

  await answer(cq.id, TEXT.working);
  await log(call.id, `Telegram button: ${action}`);
  background(() => pressButton(call.id, action));
}

/** The decision itself (after the response). A failure shows a safe error and the details link. */
async function pressButton(callId: string, action: "end" | "talk" | "reconnect"): Promise<void> {
  const result = await decide(callId, action, "caregiver");
  if (result.ok) return; // the message changes when Twilio confirms (syncTelegram)
  if (result.status === 409 && /already been made/.test(result.error)) return; // a parallel press won
  const call = result.call ?? (await getCall(callId));
  const tgMsg = call?.telegram;
  if (!call || !tgMsg) return;
  const text = [headline("call paused"), reasonsLine(call), "Could not complete the action. Please open the details."].join("\n");
  await tg("editMessageText", {
    chat_id: tgMsg.chatId,
    message_id: tgMsg.messageId,
    text,
    reply_markup: { inline_keyboard: call.decisionUrl ? [[detailsButton(call.decisionUrl)]] : [] },
  }).catch(() => undefined);
}
