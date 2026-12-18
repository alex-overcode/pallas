// Sends a test message with dummy buttons to TELEGRAM_CAREGIVER_CHAT_ID:
//   npm run telegram:test
// The "Test button" answers "Test button works ✓" once the webhook is set
// (npm run telegram:setup). The token is never printed.

import { pathToFileURL } from "node:url";
import { tg } from "../lib/notify/telegram-api";
import { scrub } from "./telegram-setup";

export async function telegramTest(print: (line: string) => void = console.log): Promise<number> {
  const out = (s: string) => print(scrub(s));
  const missing = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CAREGIVER_CHAT_ID"].filter((n) => !process.env[n]);
  if (missing.length) {
    out(`Missing: ${missing.join(", ")}`);
    return 2;
  }
  const keyboard: { text: string; callback_data?: string; url?: string }[][] = [[{ text: "Test button", callback_data: "test:noop" }]];
  const base = process.env.PUBLIC_BASE_URL?.replace(/\/+$/, "");
  if (base?.startsWith("https://")) keyboard.push([{ text: "Open Pallas", url: base }]);
  try {
    const sent = await tg<{ message_id: number }>("sendMessage", {
      chat_id: process.env.TELEGRAM_CAREGIVER_CHAT_ID,
      ...(process.env.TELEGRAM_THREAD_ID ? { message_thread_id: Number(process.env.TELEGRAM_THREAD_ID) } : {}),
      text: "Pallas test message. If you can read this, caregiver alerts will reach you here. The button below does nothing.",
      reply_markup: { inline_keyboard: keyboard },
    });
    out(`Sent (message id ${sent?.message_id ?? "?"}).`);
    return 0;
  } catch (err) {
    out(`Failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  telegramTest().then((code) => process.exit(code));
}
