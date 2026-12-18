// SMS channel: the existing Twilio SMS (lib/sms.ts) behind the notifier.

import { sendCaregiverSms, smsText } from "../sms";
import { registerChannel, safeCode, type AlertSender } from "./index";
import { env } from "../env";

export const smsSender: AlertSender = {
  async send(call, kind, link) {
    if (!env.caregiverPhone) return { status: "not_configured", code: "NO_CAREGIVER_PHONE", at: Date.now() };
    const result = await sendCaregiverSms(call, smsText(kind === "paused" ? link : null, call.risk?.categories));
    return result.ok
      ? { status: "sent", at: Date.now() }
      : { status: "failed", code: safeCode("TWILIO", result.error), at: Date.now() };
  },
};
registerChannel("sms", smsSender);
