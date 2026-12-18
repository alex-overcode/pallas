// All configuration comes from environment variables (Vercel → Settings →
// Environment Variables, locally .env.local). Nothing secret is in the repo.

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

function optional(name: string, fallback: string): string {
  return process.env[name] || fallback;
}

/**
 * PUBLIC_BASE_URL: the exact https origin Twilio calls (webhook URLs and
 * signature checks depend on it). http is allowed only for localhost.
 */
export function baseUrlProblem(raw: string | undefined): string | null {
  if (!raw) return "PUBLIC_BASE_URL is not set. Set it to the deployment's public address, e.g. https://pallas.vercel.app";
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return `PUBLIC_BASE_URL is not a URL: "${raw}". Expected e.g. https://pallas.vercel.app`;
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(local && u.protocol === "http:")) return "PUBLIC_BASE_URL must start with https://";
  if (u.pathname.replace(/\/+$/, "") !== "" || u.search || u.hash) return "PUBLIC_BASE_URL must be an origin only, without a path or query";
  return null;
}

/** Everything the server cannot work without. Checked once at startup (instrumentation.ts). */
export function configProblems(): string[] {
  const problems: string[] = [];
  const base = baseUrlProblem(process.env.PUBLIC_BASE_URL);
  if (base) problems.push(base);
  for (const name of ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_PHONE_NUMBER", "PROTECTED_PERSON_PHONE"]) {
    if (!process.env[name]) problems.push(`${name} is not set`);
  }
  if (!(process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL)) problems.push("KV_REST_API_URL (Upstash Redis) is not set");
  if (!(process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN)) problems.push("KV_REST_API_TOKEN (Upstash Redis) is not set");
  // With QStash on, both signing keys are needed: a missing one makes every delivery fail the signature check.
  if (process.env.QSTASH_TOKEN) {
    for (const name of ["QSTASH_CURRENT_SIGNING_KEY", "QSTASH_NEXT_SIGNING_KEY"]) {
      if (!process.env[name]) problems.push(`${name} is not set (required when QSTASH_TOKEN is set)`);
    }
  }
  // Caregiver alert channels: only known names; Telegram needs all three of its variables.
  const channels = (process.env.CAREGIVER_CHANNELS || "sms").split(",").map((c) => c.trim().toLowerCase()).filter(Boolean);
  for (const c of channels) {
    if (c !== "sms" && c !== "telegram") problems.push(`CAREGIVER_CHANNELS: unknown channel "${c.slice(0, 20)}" (use sms, telegram)`);
  }
  if (channels.includes("telegram")) {
    for (const name of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CAREGIVER_CHAT_ID", "TELEGRAM_WEBHOOK_SECRET"]) {
      if (!process.env[name]) problems.push(`${name} is not set (required when CAREGIVER_CHANNELS includes telegram)`);
    }
    const chat = process.env.TELEGRAM_CAREGIVER_CHAT_ID?.trim();
    if (chat && !/^-?\d{1,20}$/.test(chat)) problems.push("TELEGRAM_CAREGIVER_CHAT_ID must be a numeric chat id (see npm run telegram:setup)");
    const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
    if (secret && !/^[A-Za-z0-9_-]{16,256}$/.test(secret)) {
      problems.push("TELEGRAM_WEBHOOK_SECRET must be 16-256 characters of A-Z, a-z, 0-9, _ and -");
    }
    const thread = process.env.TELEGRAM_THREAD_ID?.trim();
    if (thread && !/^\d{1,20}$/.test(thread)) problems.push("TELEGRAM_THREAD_ID must be a numeric forum topic id");
    const users = process.env.TELEGRAM_ALLOWED_USER_IDS?.trim();
    if (users && !/^\d{1,20}(\s*,\s*\d{1,20})*$/.test(users)) {
      problems.push("TELEGRAM_ALLOWED_USER_IDS must be a comma list of numeric Telegram user ids");
    }
  }
  return problems;
}

/** Dial target for the Pallas agent: an E.164 number or a sip: URI. */
export function pallasTargetKind(target: string): "number" | "sip" | null {
  if (/^\+[1-9]\d{6,14}$/.test(target)) return "number";
  if (/^sip:[^\s<>"]+$/i.test(target)) return "sip";
  return null;
}

/**
 * PALLAS_ENABLED=true needs a valid PALLAS_DIAL_TARGET and PALLAS_API_SECRET.
 * Not a startup blocker: with a problem the HIGH flow uses the recorded warning
 * (see instrumentation.ts and lib/decision.ts). Never contains a value.
 */
export function pallasConfigProblem(): string | null {
  if (!env.pallasEnabled) return null;
  const missing = ["PALLAS_DIAL_TARGET", "PALLAS_API_SECRET"].filter((n) => !process.env[n]?.trim());
  if (missing.length) return `PALLAS_ENABLED=true but ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} not set`;
  if (!pallasTargetKind(env.pallasDialTarget)) return "PALLAS_DIAL_TARGET must be an E.164 number (+43...) or a sip: URI";
  return null;
}

function number(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const env = {
  // Twilio
  get accountSid() {
    return required("TWILIO_ACCOUNT_SID");
  },
  get authToken() {
    return required("TWILIO_AUTH_TOKEN");
  },
  get apiKeySid() {
    return process.env.TWILIO_API_KEY_SID;
  },
  get apiKeySecret() {
    return process.env.TWILIO_API_KEY_SECRET;
  },
  get twilioNumber() {
    return required("TWILIO_PHONE_NUMBER");
  },

  // People
  get protectedPhone() {
    return required("PROTECTED_PERSON_PHONE");
  },
  get caregiverPhone() {
    return process.env.CAREGIVER_PHONE || "";
  },
  get protectedName() {
    return optional("PROTECTED_PERSON_NAME", "Mom");
  },
  /**
   * Where caregiver alerts go: CAREGIVER_CHANNELS, comma list of "sms" and
   * "telegram" (e.g. "telegram" or "telegram,sms"). Default "sms".
   */
  get caregiverChannels(): string[] {
    const list = (process.env.CAREGIVER_CHANNELS || "sms")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    return [...new Set(list)];
  },
  // Telegram caregiver alerts (CAREGIVER_CHANNELS contains "telegram").
  get telegramBotToken() {
    return process.env.TELEGRAM_BOT_TOKEN || "";
  },
  get telegramChatId() {
    return (process.env.TELEGRAM_CAREGIVER_CHAT_ID || "").trim();
  },
  get telegramWebhookSecret() {
    return process.env.TELEGRAM_WEBHOOK_SECRET || "";
  },
  /** Optional: forum topic (message_thread_id) the alerts go to; presses from other topics are refused. */
  get telegramThreadId() {
    return (process.env.TELEGRAM_THREAD_ID || "").trim();
  },
  /** Optional: Telegram user ids allowed to press the buttons. Empty = anyone in the chat. */
  get telegramAllowedUserIds(): string[] {
    return (process.env.TELEGRAM_ALLOWED_USER_IDS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  },
  get caregiverName() {
    return optional("CAREGIVER_NAME", "your family");
  },

  // Speech recognition
  get transcriptionEngine() {
    return optional("TRANSCRIPTION_ENGINE", "deepgram");
  },
  get transcriptionLanguage() {
    return optional("TRANSCRIPTION_LANGUAGE", "en-US");
  },
  /** "en" or "de": picks rules, hints and the recorded warning texts. */
  get lang(): "en" | "de" {
    return this.transcriptionLanguage.toLowerCase().startsWith("de") ? "de" : "en";
  },

  // App
  /** Public https address, exactly as Twilio calls it. Used for webhooks and signature checks. */
  get baseUrl() {
    const problem = baseUrlProblem(process.env.PUBLIC_BASE_URL);
    if (problem) throw new Error(problem);
    return process.env.PUBLIC_BASE_URL!.replace(/\/+$/, "");
  },
  get decisionLinkTtlMinutes() {
    return number("DECISION_LINK_TTL_MINUTES", 15);
  },
  get caregiverTimeoutSeconds() {
    return number("CAREGIVER_TIMEOUT_SECONDS", 90);
  },
  /** Hard limit for test calls, so a forgotten call does not burn money. */
  get callTimeLimitSeconds() {
    return number("CALL_TIME_LIMIT_SECONDS", 900);
  },
  get operatorPassword() {
    return process.env.OPERATOR_PASSWORD || "";
  },
  /**
   * Voicemail detection on B's call (async AMD). Default on; AMD_ENABLED=false
   * asks Twilio for no detection at all (e.g. if real people get classified as machines).
   */
  get amdEnabled() {
    const v = (process.env.AMD_ENABLED ?? "").trim().toLowerCase();
    return !(v === "false" || v === "0" || v === "off" || v === "no");
  },

  // Pallas voice agent: talks to the protected person while the caller is on hold (HIGH flow).
  /** PALLAS_ENABLED=true turns it on; default off (the recorded warning, as before). */
  get pallasEnabled() {
    return (process.env.PALLAS_ENABLED ?? "").trim().toLowerCase() === "true";
  },
  get pallasDialTarget() {
    return (process.env.PALLAS_DIAL_TARGET || "").trim();
  },
  get pallasApiSecret() {
    return process.env.PALLAS_API_SECRET || "";
  },
  /** Ring time for the agent before the recorded warning takes over (Twilio <Dial timeout>). */
  get pallasAnswerTimeoutSeconds() {
    return Math.min(number("PALLAS_ANSWER_TIMEOUT_SECONDS", 10), 600);
  },

  // Upstash QStash: durable 90 s caregiver timeout (lib/scheduler.ts). Optional.
  get qstashToken() {
    return process.env.QSTASH_TOKEN || "";
  },
  /** Region endpoint, e.g. https://qstash-eu-central-1.upstash.io; the SDK default otherwise. */
  get qstashUrl() {
    return process.env.QSTASH_URL || undefined;
  },
  get qstashCurrentSigningKey() {
    return process.env.QSTASH_CURRENT_SIGNING_KEY || "";
  },
  get qstashNextSigningKey() {
    return process.env.QSTASH_NEXT_SIGNING_KEY || "";
  },

  /** Only for local experiments with a tunnel; never set in production. */
  get skipSignatureCheck() {
    return process.env.SKIP_TWILIO_SIGNATURE === "1" && process.env.NODE_ENV !== "production";
  },
};
