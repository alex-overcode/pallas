// Telegram webhook (setWebhook with secret_token, see npm run telegram:setup).
// Always answers 200: Telegram retries anything else. Updates without the
// right secret, or not from the caregiver's chat, are ignored without action;
// each one logs a single reason line (lib/notify/telegram-webhook.ts), no values.
// Fast: the button press is answered at once, the decision runs afterwards.

import { respondWithin } from "@/lib/deadline";
import { handleTelegramUpdate, logRejected, webhookSecretOk } from "@/lib/notify/telegram-webhook";
import { guarded } from "@/lib/route-guard";
import { readJsonObject } from "@/lib/validate";

const ok = () => new Response("ok", { status: 200 });

async function handlePOST(request: Request): Promise<Response> {
  if (!webhookSecretOk(request.headers.get("x-telegram-bot-api-secret-token"))) {
    logRejected("bad secret");
    return ok();
  }
  const update = await readJsonObject(request, 64_000);
  if (!update) {
    logRejected("invalid body");
    return ok();
  }
  return respondWithin(3_000, async () => {
    await handleTelegramUpdate(update);
    return ok();
  }, ok);
}

/** Errors never reach the framework logger with their details (lib/route-guard.ts). */
export const POST = guarded(handlePOST);
