// Telegram bot setup (run once, with real credentials in the environment):
//   npm run telegram:setup
// Reads TELEGRAM_BOT_TOKEN, PUBLIC_BASE_URL, TELEGRAM_WEBHOOK_SECRET.
// (a) deleteWebhook, then getUpdates: prints chat id + first name of everyone
//     who pressed Start in the bot (use it for TELEGRAM_CAREGIVER_CHAT_ID);
// (b) setWebhook to PUBLIC_BASE_URL/api/telegram/webhook with the secret and
//     allowed_updates ["callback_query", "message"];
// (c) prints getWebhookInfo. The token is never printed.

import { pathToFileURL } from "node:url";
import { tg } from "../lib/notify/telegram-api";

type Print = (line: string) => void;

/** Never let the token reach the output, whatever an error message contains. */
export function scrub(text: string): string {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  return token ? text.split(token).join("<token>") : text;
}

interface Update {
  message?: { chat?: { id?: number; type?: string; first_name?: string; title?: string }; from?: { first_name?: string } };
}

export async function telegramSetup(print: Print = console.log): Promise<number> {
  const out = (s: string) => print(scrub(s));
  const missing = ["TELEGRAM_BOT_TOKEN", "PUBLIC_BASE_URL", "TELEGRAM_WEBHOOK_SECRET"].filter((n) => !process.env[n]);
  if (missing.length) {
    out(`Missing: ${missing.join(", ")}`);
    return 2;
  }
  const base = process.env.PUBLIC_BASE_URL!.replace(/\/+$/, "");
  try {
    out("(a) Chats that pressed Start in the bot:");
    await tg("deleteWebhook", { drop_pending_updates: false });
    const updates = await tg<Update[]>("getUpdates", { allowed_updates: ["message"], timeout: 0 });
    const chats = new Map<number, string>();
    for (const u of updates ?? []) {
      const chat = u.message?.chat;
      if (chat?.id !== undefined) chats.set(chat.id, chat.first_name ?? chat.title ?? u.message?.from?.first_name ?? "?");
    }
    if (!chats.size) out("    none yet: open the bot in Telegram, press Start, then run this again.");
    for (const [id, name] of chats) out(`    chat id ${id}  first name: ${name}`);

    const url = `${base}/api/telegram/webhook`;
    out(`(b) setWebhook -> ${url}`);
    await tg("setWebhook", {
      url,
      secret_token: process.env.TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ["callback_query", "message"],
    });

    const info = await tg<{ url?: string; pending_update_count?: number; last_error_message?: string; allowed_updates?: string[] }>("getWebhookInfo", {});
    out("(c) getWebhookInfo:");
    out(`    url: ${info?.url ?? "-"}`);
    out(`    allowed_updates: ${(info?.allowed_updates ?? []).join(", ") || "-"}`);
    out(`    pending updates: ${info?.pending_update_count ?? 0}`);
    out(`    last error: ${info?.last_error_message ?? "none"}`);
    return 0;
  } catch (err) {
    out(`Failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  telegramSetup().then((code) => process.exit(code));
}
