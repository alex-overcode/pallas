// Stage 6: one-time decision link for the caregiver and the SMS with it.

import { randomBytes } from "node:crypto";
import { env } from "./env";
import { tw, url } from "./twilio";
import { categoryLabels, type Category } from "./risk/rules";
import { log, saveToken, updateCall, type CallState } from "./state";

/** 128-bit random token, URL-safe. */
export function newToken(): string {
  return randomBytes(16).toString("base64url");
}

export async function createDecisionLink(call: CallState): Promise<{ token: string; link: string }> {
  const token = newToken();
  await saveToken(token, call.id, env.decisionLinkTtlMinutes * 60);
  const link = url(`/d/${token}`);
  await updateCall(call.id, { token, decisionUrl: link });
  return { token, link };
}

/**
 * Short text, no transcript details (plan, stage 6 step 2). Only fixed
 * category labels, never the model's free text: an SMS leaves our hands.
 * link = null: the caller could not be paused, so there is nothing to decide; ask for a call instead.
 */
export function smsText(link: string | null, categories: Category[] = []): string {
  const labels = categoryLabels(categories).slice(0, 2);
  const detail = labels.length ? `The caller ${labels.join(" and ")}.` : "The call shows signs of a scam.";
  const next = link
    ? `The call is paused. Decide: ${link}`
    : `We could not pause the call. Please call ${env.protectedName} now.`;
  return `Pallas: suspicious call to ${env.protectedName}. ${detail} ${next}`.replace(/\s+/g, " ");
}

export async function sendCaregiverSms(call: CallState, body: string): Promise<{ ok: boolean; error?: unknown }> {
  if (!env.caregiverPhone) {
    await updateCall(call.id, { sms: "not_configured" });
    await log(call.id, "SMS skipped: CAREGIVER_PHONE is not set (link is on the operator page)");
    return { ok: false };
  }
  try {
    const msg = await tw().messages.create({ from: env.twilioNumber, to: env.caregiverPhone, body });
    await updateCall(call.id, { sms: "sent" });
    await log(call.id, `SMS sent to caregiver (${msg.sid})`);
    return { ok: true };
  } catch (err) {
    await updateCall(call.id, { sms: "failed" });
    await log(call.id, `SMS failed (link is on the operator page)`, err);
    return { ok: false, error: err };
  }
}
