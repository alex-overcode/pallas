// Minimal Telegram Bot API client over fetch (no SDK). Every request is
// bounded; errors carry the Bot API error code only, never the token.

import { env } from "../env";

export type TelegramApi = (method: string, body: Record<string, unknown>) => Promise<unknown>;

let override: TelegramApi | null = null;
/** Lets the test scripts record Bot API calls instead of sending them. Not used by the app. */
export function setTelegramApiForTests(api: TelegramApi | null): void {
  override = api;
}

export const TELEGRAM_TIMEOUT_MS = 5_000;

export class TelegramError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
    this.name = "TelegramError";
  }
}

/** Call a Bot API method; resolves to its `result`. */
export async function tg<T = unknown>(method: string, body: Record<string, unknown>, timeoutMs = TELEGRAM_TIMEOUT_MS): Promise<T> {
  if (override) return (await override(method, body)) as T;
  const token = env.telegramBotToken;
  if (!token) throw new TelegramError("TELEGRAM_BOT_TOKEN is not set", 0);
  let res: Response;
  try {
    res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // Network errors can mention the URL: never pass the token on.
    const name = err instanceof Error ? err.name : "Error";
    throw new TelegramError(`Telegram ${method}: ${name === "TimeoutError" ? "timeout" : "network error"}`, 0);
  }
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; error_code?: number; description?: string };
  if (!data.ok) throw new TelegramError(`Telegram ${method} failed (${data.error_code ?? res.status})`, data.error_code ?? res.status);
  return data.result as T;
}
