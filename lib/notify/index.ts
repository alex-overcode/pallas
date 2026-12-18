// Caregiver alerts over one or more channels (CAREGIVER_CHANNELS, e.g.
// "telegram,sms"). Every channel is sent independently, with its own time
// limit: a failure or a slow channel never blocks the others or the hold.
// The result per channel is stored as a safe status code (no provider text),
// shown on the operator page.

import { env } from "../env";
import { errorCode } from "../redact";
import { log, updateCall, type CallState } from "../state";
import { withTimeout } from "../timeout";

export type AlertKind =
  /** The caller is on hold: decision link (and buttons where the channel has them). */
  | "paused"
  /** The hold failed: alert only, the caregiver should call. */
  | "unpaused";

export interface ChannelStatus {
  status: "sent" | "failed" | "not_configured";
  /** Safe code only, e.g. "TWILIO_21608", "TG_403", "TIMEOUT". */
  code?: string;
  at: number;
}

export interface AlertSender {
  send(call: CallState, kind: AlertKind, link: string | null): Promise<ChannelStatus>;
}

export const KNOWN_CHANNELS = ["sms", "telegram"] as const;
export type Channel = (typeof KNOWN_CHANNELS)[number];

const senders: Partial<Record<string, AlertSender>> = {};
/** Each channel module registers its sender (lib/notify/sms.ts, lib/notify/telegram.ts). */
export function registerChannel(name: string, sender: AlertSender): void {
  senders[name] = sender;
}

/** Per-channel time limit: the alert of one channel never waits for another. */
export const CHANNEL_TIMEOUT_MS = 8_000;

/** Turn a sender's exception into a safe code. */
export function safeCode(prefix: string, err: unknown): string {
  const raw = errorCode(err); // "code 21608", "HTTP 503", "TimeoutError", ...
  const n = /(\d{3,6})/.exec(raw)?.[1];
  if (n) return `${prefix}_${n}`;
  return /timeout/i.test(raw) ? "TIMEOUT" : `${prefix}_ERROR`;
}

/** Send the alert on every configured channel at once; store each channel's status. */
export async function alertCaregiver(call: CallState, kind: AlertKind, link: string | null): Promise<Record<string, ChannelStatus>> {
  const channels = env.caregiverChannels;
  const results = await Promise.all(
    channels.map(async (name): Promise<[string, ChannelStatus]> => {
      const sender = senders[name];
      if (!sender) return [name, { status: "not_configured", code: "UNKNOWN_CHANNEL", at: Date.now() }];
      try {
        return [name, await withTimeout(sender.send(call, kind, link), CHANNEL_TIMEOUT_MS, `${name} alert`)];
      } catch (err) {
        return [name, { status: "failed", code: safeCode(name.toUpperCase(), err), at: Date.now() }];
      }
    }),
  );
  const alerts = Object.fromEntries(results);
  await updateCall(call.id, { alerts: { ...(call.alerts ?? {}), ...alerts } }).catch(() => undefined);
  const summary = results.map(([n, s]) => `${n} ${s.status}${s.code ? ` (${s.code})` : ""}`).join(", ");
  await log(call.id, `Caregiver alert (${kind}): ${summary}`).catch(() => undefined);
  return alerts;
}
