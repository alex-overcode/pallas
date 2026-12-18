// Tests for caregiver alert channels and the Telegram bot.
//   npm run test:telegram          all sections
//   ONLY=TG3 npm run test:telegram
// Real route handlers; in-memory Upstash emulator, fake Twilio, fake QStash
// and a fake Telegram Bot API that records every call. Nothing leaves the machine.

import {
  BASE,
  check,
  CONF,
  count,
  fakeScheduler,
  fakeTwilio,
  finish,
  requests,
  sid,
  start,
  twilioPost,
} from "./harness";

const ONLY = process.env.ONLY?.split(",").map((s) => s.trim().toUpperCase());

/** Fake Telegram Bot API: every call recorded; failures injectable per method. */
export const tgCalls: { method: string; body: Record<string, unknown> }[] = [];
const tgFailures: { method: string; times: number; code: number }[] = [];
export function failTelegram(method: string, times = 1, code = 403) {
  tgFailures.push({ method, times, code });
}
let messageSeq = 100;
export async function fakeTelegramApi(method: string, body: Record<string, unknown>): Promise<unknown> {
  const f = tgFailures.find((x) => x.method === method && x.times > 0);
  if (f) {
    f.times--;
    throw Object.assign(new Error(`Telegram ${method} failed: chat +43 660 000 0002 not found`), { code: f.code });
  }
  tgCalls.push({ method, body });
  if (method === "sendMessage") return { message_id: ++messageSeq, chat: { id: Number(body.chat_id) } };
  return true;
}

const TG_ENV = {
  CAREGIVER_CHANNELS: "telegram,sms",
  TELEGRAM_BOT_TOKEN: "123456:TEST-TOKEN-not-real",
  TELEGRAM_CAREGIVER_CHAT_ID: "4242",
  TELEGRAM_WEBHOOK_SECRET: "webhook-secret-for-tests",
};

async function main() {
  await start();
  Object.assign(process.env, TG_ENV);
  const { setTwilioClientForTests } = await import("../lib/twilio");
  setTwilioClientForTests(fakeTwilio);
  const { setSchedulerForTests } = await import("../lib/scheduler");
  setSchedulerForTests(fakeScheduler);
  const incoming = await import("../app/api/voice/incoming/route");
  const status = await import("../app/api/voice/status/route");
  const twimlRoute = await import("../app/api/voice/twiml/[action]/route");
  const state = await import("../lib/state");
  const { analyzeCall } = await import("../lib/risk/engine");
  const { settleBackground } = await import("../lib/background");
  const tgApi = await import("../lib/notify/telegram-api");
  tgApi.setTelegramApiForTests(fakeTelegramApi);

  const twiml = (action: string, id: string, params: Record<string, string> = {}) =>
    twimlRoute
      .POST(twilioPost(`/api/voice/twiml/${action}?callId=${id}`, { CallSid: sid("CA", 0xfff), ...params }), {
        params: Promise.resolve({ action }),
      })
      .then((r) => r.text());
  const conf = (id: string, p: Record<string, string>) =>
    status.POST(twilioPost(`/api/voice/status?callId=${id}`, { ConferenceSid: CONF, ...p }));
  let seq = 0x7000;
  async function connectedCall(): Promise<{ A: string; B: string }> {
    const A = sid("CA", ++seq);
    await incoming.POST(twilioPost("/api/voice/incoming", { CallSid: A, From: "+43699000000" }));
    await settleBackground();
    const B = (await state.getCall(A))!.protectedSid!;
    await conf(A, { StatusCallbackEvent: "participant-join", CallSid: A, ParticipantLabel: "caller" });
    await conf(A, { StatusCallbackEvent: "conference-start" });
    await conf(A, { StatusCallbackEvent: "participant-join", CallSid: B, ParticipantLabel: "protected" });
    return { A, B };
  }
  const SCAM = "This is the bank. Move your money to a safe account and read me the code we just sent.";
  const goHigh = async (A: string) => {
    await analyzeCall(A, await state.addPhrase(A, SCAM));
    await settleBackground();
  };
  const holdConfirmed = async (A: string) => {
    await conf(A, { StatusCallbackEvent: "participant-hold", CallSid: A, ParticipantLabel: "caller" });
    await settleBackground();
  };
  /** HIGH, hold confirmed, B at the warning and waiting: the caregiver can decide. */
  async function pausedCall() {
    const { A, B } = await connectedCall();
    await goHigh(A);
    await holdConfirmed(A);
    await twiml("warn", A);
    await twiml("wait", A);
    return { A, B };
  }
  const hangupRe = (s: string) => new RegExp(`calls\\(${s}\\)\\.update \\{"status":"completed"\\}`);
  const ctx = { state, conf, twiml, connectedCall, pausedCall, goHigh, holdConfirmed, settleBackground, hangupRe, requests, count, BASE, sid };

  for (const [id, run] of SECTIONS) {
    if (ONLY && !ONLY.includes(id)) continue;
    console.log(`\n${id}`);
    await run(ctx);
  }
  finish("telegram");
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const SECTIONS: [string, (c: any) => Promise<void>][] = [];

// ---- TG1: notifier: every channel on its own ----
SECTIONS.push([
  "TG1",
  async ({ state, connectedCall, goHigh, holdConfirmed, requests }) => {
    const { registerChannel } = await import("../lib/notify/index");
    registerChannel("brokenchannel", {
      async send() {
        throw Object.assign(new Error("provider says: chat +43 660 123 4567 SECRETMARK blocked"), { code: 400 });
      },
    });
    const saved = process.env.CAREGIVER_CHANNELS;
    process.env.CAREGIVER_CHANNELS = "brokenchannel,sms";
    try {
      const { A } = await connectedCall();
      const sms = requests.filter((r: string) => r.startsWith("messages.create")).length;
      await goHigh(A);
      await holdConfirmed(A);
      const call = await state.getCall(A);
      const alerts = call?.alerts ?? {};
      check(call?.caller === "held", "a failing channel does not block the hold");
      check(alerts.sms?.status === "sent" && requests.filter((r: string) => r.startsWith("messages.create")).length === sms + 1, "SMS still sent when another channel fails", alerts);
      check(alerts.brokenchannel?.status === "failed" && alerts.brokenchannel.code === "BROKENCHANNEL_400", "the failing channel is stored with a safe code", alerts.brokenchannel);
      check(!JSON.stringify(alerts).includes("SECRETMARK") && !JSON.stringify(alerts).includes("660"), "no provider text or numbers in the stored status");
      check(!!call?.decisionUrl, "the operator still has the decision link");
    } finally {
      process.env.CAREGIVER_CHANNELS = saved;
    }
    {
      // Default without CAREGIVER_CHANNELS: SMS, as before.
      delete process.env.CAREGIVER_CHANNELS;
      const { env } = await import("../lib/env");
      check(JSON.stringify(env.caregiverChannels) === '["sms"]', "default channel: sms");
      process.env.CAREGIVER_CHANNELS = " Telegram , sms,telegram ";
      check(JSON.stringify(env.caregiverChannels) === '["telegram","sms"]', "CAREGIVER_CHANNELS parsed (case, spaces, duplicates)");
      process.env.CAREGIVER_CHANNELS = saved;
    }
  },
]);

// ---- TG2: the Telegram alert: content, buttons, no sensitive data ----
SECTIONS.push([
  "TG2",
  async ({ state, pausedCall, connectedCall, goHigh, requests }) => {
    const { failNext } = await import("./harness");
    const sent = () => tgCalls.filter((c) => c.method === "sendMessage");
    const n = sent().length;
    const { A } = await pausedCall();
    const msg = sent()[n];
    const call = await state.getCall(A);
    const text = String(msg?.body.text ?? "");
    const kb = ((msg?.body.reply_markup as { inline_keyboard?: { text: string; callback_data?: string; url?: string }[][] })?.inline_keyboard ?? []).flat();
    check(!!msg && String(msg.body.chat_id) === "4242", "one message to the caregiver chat", msg?.body.chat_id);
    check(text.startsWith("Suspicious call to Maria — call paused"), "headline: 'Suspicious call to Maria — call paused'", text);
    check(/asks to move or hand over money/.test(text) && /asks for codes or passwords/.test(text), "fixed category labels as reasons");
    const all = JSON.stringify(msg?.body ?? {});
    check(!/safe account|read me the code/i.test(all), "no transcript text in the message");
    check(!/\+?43\s?6\d\d|\+16|\+15/.test(all), "no phone numbers in the message");
    check(
      JSON.stringify(kb.filter((b) => b.callback_data).map((b) => b.text)) === JSON.stringify(["End call", "Talk to Maria", "Reconnect"]),
      "buttons: End call, Talk to Maria, Reconnect",
      kb.map((b) => b.text),
    );
    const details = kb.find((b) => b.url);
    check(details?.text === "Open details" && details.url === call?.decisionUrl, "URL button 'Open details' -> the decision page");
    const datas = kb.filter((b) => b.callback_data).map((b) => b.callback_data!);
    check(datas.every((d) => /^g:[A-Za-z0-9_-]{8}:[etr]$/.test(d) && Buffer.byteLength(d) <= 64), "callback_data: short opaque reference (<= 64 bytes)", datas);
    check(!datas.some((d) => d.includes(call!.token!) || /\d{7,}/.test(d)), "callback_data never holds the decision token or a number");
    const ref = /^g:([^:]+):/.exec(datas[0])![1];
    const { callForRef } = await import("../lib/notify/telegram");
    check((await callForRef(ref)) === A, "the reference maps to the call on the server");
    check(call?.alerts?.telegram?.status === "sent" && call.telegram?.messageId !== undefined, "telegram status 'sent', message id stored");

    // Hold failed: alert-only message, no buttons.
    {
      const { A: A2 } = await connectedCall();
      failNext(new RegExp(`participants\\(${A2}\\)\\.update .*"hold":true`), 2);
      const m = sent().length;
      await goHigh(A2);
      const only = sent()[m];
      const kb2 = ((only?.body.reply_markup as { inline_keyboard?: unknown[][] })?.inline_keyboard ?? []).flat();
      check(/we could not pause the call/.test(String(only?.body.text)) && kb2.length === 0, "hold failed: alert-only message without buttons", only?.body.text);
    }
    // Telegram down: SMS and the operator link still work.
    {
      failTelegram("sendMessage", 1, 403);
      const smsBefore = requests.filter((r: string) => r.startsWith("messages.create")).length;
      const { A: A3 } = await pausedCall();
      const c = await state.getCall(A3);
      check(c?.alerts?.telegram?.status === "failed" && c.alerts.telegram.code === "TG_403", "Telegram API failure stored as TG_403", c?.alerts);
      check(requests.filter((r: string) => r.startsWith("messages.create")).length === smsBefore + 1 && c?.alerts?.sms?.status === "sent", "SMS still sent");
      check(!!c?.decisionUrl && c.caller === "held", "operator link and hold unaffected");
    }
  },
]);

// ---- TG3: webhook: verification, buttons -> decisions ----
SECTIONS.push([
  "TG3",
  async ({ state, pausedCall, connectedCall, goHigh, holdConfirmed, conf, twiml, settleBackground, hangupRe, count, requests, BASE }) => {
    const { POST } = await import("../app/api/telegram/webhook/route");
    let updateSeq = 1000;
    const press = (A: string, action: "e" | "t" | "r", opts: { secret?: string | null; chat?: string; updateId?: number; data?: string } = {}) => {
      return (async () => {
        const call = await state.getCall(A);
        const ref = call?.telegram?.ref ?? "xxxxxxxx";
        const body = {
          update_id: opts.updateId ?? ++updateSeq,
          callback_query: {
            id: `cq${updateSeq}`,
            data: opts.data ?? `g:${ref}:${action}`,
            from: { id: Number(opts.chat ?? "4242") },
            message: { message_id: call?.telegram?.messageId ?? 1, chat: { id: Number(opts.chat ?? "4242") } },
          },
        };
        const headers: Record<string, string> = { "content-type": "application/json" };
        const secret = opts.secret === undefined ? "webhook-secret-for-tests" : opts.secret;
        if (secret !== null) headers["x-telegram-bot-api-secret-token"] = secret;
        const res = await POST(new Request(`${BASE}/api/telegram/webhook`, { method: "POST", headers, body: JSON.stringify(body) }));
        await settleBackground();
        return res;
      })();
    };
    const answers = () => tgCalls.filter((c) => c.method === "answerCallbackQuery").map((c) => String(c.body.text));
    const unholdRe = (A: string) => new RegExp(`participants\\(${A}\\)\\.update \\{"hold":false\\}`);
    const caregiverRe = (B: string) => new RegExp(`calls\\(${B}\\)\\.update .*twiml/caregiver\\?`);
    {
      const { A } = await pausedCall();
      const before = { tw: requests.length, tg: tgCalls.length };
      for (const [label, opts] of [
        ["wrong secret", { secret: "nope" }],
        ["no secret header", { secret: null }],
        ["another chat", { chat: "999" }],
      ] as const) {
        const res = await press(A, "e", opts);
        check(res.status === 200, `${label}: 200 (Telegram must not retry)`);
      }
      check(requests.length === before.tw && tgCalls.length === before.tg && !(await state.getCall(A))?.decision, "wrong secret / no secret / wrong chat: no action at all");
    }
    {
      const { A } = await pausedCall();
      await press(A, "e");
      check(answers().at(-1) === "Working…" && count(hangupRe(A)) === 1 && (await state.getCall(A))?.decision?.action === "end", "End call -> 'Working…', caller ended");
    }
    {
      const { A, B } = await pausedCall();
      await press(A, "t");
      check(requests.some((r: string) => caregiverRe(B).test(r)) && (await state.getCall(A))?.decision?.action === "talk", "Talk to Maria -> B connected to the caregiver");
    }
    {
      const { A } = await pausedCall();
      await press(A, "r");
      check(requests.some((r: string) => unholdRe(A).test(r)) && (await state.getCall(A))?.decision?.action === "reconnect", "Reconnect -> caller taken off hold");
    }
    {
      // Hold confirmed but B not yet at the warning: not ready.
      const { A } = await connectedCall();
      await goHigh(A);
      await holdConfirmed(A);
      const before = requests.length;
      await press(A, "e");
      check(answers().at(-1) === "Please wait a second and try again" && !requests.slice(before).some((r: string) => hangupRe(A).test(r)), "pressed before the pause is ready: 'Please wait a second and try again', nothing sent");
      await twiml("warn", A);
      await press(A, "e");
      check(count(hangupRe(A)) === 1, "pressed again once ready: works");
    }
    {
      // Two presses at once (two updates): one Twilio action.
      const { A } = await pausedCall();
      await Promise.all([press(A, "e"), press(A, "e"), press(A, "r")]);
      const actions = count(hangupRe(A)) + requests.filter((r: string) => unholdRe(A).test(r)).length;
      check(actions === 1, "duplicate presses -> exactly one Twilio action", actions);
      const n = answers().length;
      await press(A, "e");
      check(answers().length === n + 1 && answers().at(-1) === "Already being handled ✓", "a later press: 'Already being handled ✓'");
    }
    {
      // Telegram resends the same update: handled once.
      const { A } = await pausedCall();
      const n = answers().length;
      await press(A, "e", { updateId: 777777 });
      await press(A, "e", { updateId: 777777 });
      check(answers().length === n + 1, "same update_id twice -> handled once");
    }
    {
      const { A } = await pausedCall();
      await press(A, "e", { data: "g:AAAAAAAA:e" });
      check(answers().at(-1) === "This alert has expired." && !(await state.getCall(A))?.decision, "unknown reference: 'This alert has expired.', nothing done");
      await press(A, "e", { data: "test:noop" });
      check(answers().at(-1) === "Test button works ✓", "test button (npm run telegram:test) answers");
      await press(A, "e", { data: "../../etc" });
      check(!(await state.getCall(A))?.decision, "malformed callback_data ignored");
    }
    {
      // Fast answer even when the decision is slow (Twilio slow).
      const { setTwilioDelay } = await import("./harness");
      const { A } = await pausedCall();
      setTwilioDelay(4_000);
      const t0 = Date.now();
      const call = await state.getCall(A);
      const res = await POST(
        new Request(`${BASE}/api/telegram/webhook`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "webhook-secret-for-tests" },
          body: JSON.stringify({ update_id: 888888, callback_query: { id: "cqslow", data: `g:${call!.telegram!.ref}:e`, message: { message_id: 1, chat: { id: 4242 } } } }),
        }),
      );
      const ms = Date.now() - t0;
      await settleBackground();
      setTwilioDelay(0);
      check(res.status === 200 && ms < 3_000 && count(hangupRe(A)) === 1, `webhook answers in ${ms} ms while the decision runs after it`, ms);
    }
    void conf;
  },
]);

// ---- TG9: webhook log lines: one reason per refused request, never a value ----
SECTIONS.push([
  "TG9",
  async ({ state, pausedCall, connectedCall, goHigh, holdConfirmed, settleBackground, BASE }) => {
    const { POST } = await import("../app/api/telegram/webhook/route");
    const SECRET = "webhook-secret-for-tests";
    const USER = 31337;
    let seq = 50_000;
    const post = (body: string, secret: string | null = SECRET) => {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (secret !== null) headers["x-telegram-bot-api-secret-token"] = secret;
      return POST(new Request(`${BASE}/api/telegram/webhook`, { method: "POST", headers, body }));
    };
    const update = (data: string, o: { chat?: number; thread?: number; user?: number; updateId?: number } = {}) =>
      JSON.stringify({
        update_id: o.updateId ?? ++seq,
        callback_query: {
          id: `cqlog${seq}`,
          data,
          from: { id: o.user ?? USER },
          message: { message_id: 1, chat: { id: o.chat ?? 4242 }, ...(o.thread === undefined ? {} : { message_thread_id: o.thread }) },
        },
      });
    /** Run one request; return the [telegram] webhook lines it printed. */
    const linesOf = async (fn: () => Promise<unknown>): Promise<string[]> => {
      const lines: string[] = [];
      const orig = console.log;
      console.log = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
      try {
        await fn();
        await settleBackground();
      } finally {
        console.log = orig;
      }
      return lines.filter((l) => l.startsWith("[telegram] webhook"));
    };
    const all: string[] = [];
    const expectReject = async (reason: string, fn: () => Promise<unknown>) => {
      const got = await linesOf(fn);
      all.push(...got);
      check(got.length === 1 && got[0] === `[telegram] webhook rejected: ${reason}`, `rejected: ${reason} -> exactly one reason line`, got);
    };
    const refOf = async (A: string) => (await state.getCall(A))!.telegram!.ref as string;

    await expectReject("bad secret", () => post(update("test:noop"), "nope"));
    await expectReject("bad secret", () => post(update("test:noop"), null));
    await expectReject("invalid body", () => post("not json"));
    await expectReject("not a button press", () => post(JSON.stringify({ update_id: ++seq, message: { text: "/start", chat: { id: 4242 } } })));
    await expectReject("wrong chat", () => post(update("test:noop", { chat: 999 })));
    {
      await post(update("test:noop", { updateId: 60_001 }));
      await expectReject("duplicate update", () => post(update("test:noop", { updateId: 60_001 })));
    }
    {
      const { A } = await pausedCall();
      process.env.TELEGRAM_THREAD_ID = "77";
      const sentBefore = tgCalls.length;
      await pausedCall();
      const sent = tgCalls.slice(sentBefore).find((c) => c.method === "sendMessage");
      check(sent?.body.message_thread_id === 77, "TELEGRAM_THREAD_ID set: the alert goes to that topic", sent?.body.message_thread_id);
      await expectReject("wrong thread", () => post(update("g:zzzzzzzz:e", { thread: 78 })));
      await expectReject("wrong thread", () => post(update("test:noop")));
      const ok = await linesOf(() => post(update("test:noop", { thread: 77 })));
      check(ok.length === 1 && ok[0] === "[telegram] webhook accepted: test button", "matching thread accepted", ok);
      delete process.env.TELEGRAM_THREAD_ID;

      process.env.TELEGRAM_ALLOWED_USER_IDS = `1, ${USER}`;
      await expectReject("unknown user", () => post(update(`g:${"x".repeat(8)}:e`, { user: 999 })));
      const ok2 = await linesOf(() => post(update("test:noop", { user: USER })));
      check(ok2[0] === "[telegram] webhook accepted: test button", "allowed user accepted", ok2);
      delete process.env.TELEGRAM_ALLOWED_USER_IDS;
      check(!(await state.getCall(A))?.decision, "wrong thread / unknown user: no decision taken");
    }
    await expectReject("unknown or expired callback", () => post(update("../../etc")));
    await expectReject("unknown or expired callback", () => post(update("g:AAAAAAAA:e")));
    {
      const { A } = await pausedCall();
      await state.updateCall(A, { ended: true });
      await expectReject("unknown or expired callback", async () => post(update(`g:${await refOf(A)}:e`)));
    }
    {
      // Hold confirmed but B not yet at the warning.
      const { A } = await connectedCall();
      await goHigh(A);
      await holdConfirmed(A);
      const ref = (await state.getCall(A))?.telegram?.ref;
      if (ref) await expectReject("not ready", () => post(update(`g:${ref}:e`)));
      else check(false, "not ready: alert with a ref was sent");
    }
    for (const [code, action] of [["e", "end"], ["t", "talk"], ["r", "reconnect"]] as const) {
      const { A } = await pausedCall();
      const ref = await refOf(A);
      const got = await linesOf(() => post(update(`g:${ref}:${code}`)));
      all.push(...got);
      check(got.length === 1 && got[0] === `[telegram] webhook accepted: action=${action} call=${A}`, `accepted: action=${action} with the call id`, got);
      if (code === "e") await expectReject("already handled", () => post(update(`g:${ref}:r`)));
    }
    const leaks = all.filter((l) => l.includes(SECRET) || l.includes("4242") || l.includes(String(USER)) || /g:|[A-Za-z0-9_-]{8}:[etr]/.test(l) || l.includes("nope"));
    check(all.length > 0 && leaks.length === 0, "no secret, chat id, user id, ref or callback data in any webhook log line", leaks);
  },
]);

// ---- TG4: the message follows the confirmed outcome ----
SECTIONS.push([
  "TG4",
  async ({ state, pausedCall, conf, settleBackground, BASE }) => {
    const { POST } = await import("../app/api/telegram/webhook/route");
    const deadlineRoute = await import("../app/api/internal/deadline/route");
    const { qstashRequest } = await import("./harness");
    let u = 5000;
    const press = async (A: string, code: "e" | "t" | "r") => {
      const call = await state.getCall(A);
      await POST(
        new Request(`${BASE}/api/telegram/webhook`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "webhook-secret-for-tests" },
          body: JSON.stringify({ update_id: ++u, callback_query: { id: `q${u}`, data: `g:${call!.telegram!.ref}:${code}`, message: { message_id: 1, chat: { id: 4242 } } } }),
        }),
      );
      await settleBackground();
    };
    const edits = (A: string) =>
      (async () => {
        const id = (await state.getCall(A))!.telegram!.messageId;
        return tgCalls.filter((c) => c.method === "editMessageText" && c.body.message_id === id);
      })();
    const lastEdit = async (A: string) => (await edits(A)).at(-1);
    const noButtons = (e: { body: Record<string, unknown> } | undefined) =>
      JSON.stringify((e?.body.reply_markup as { inline_keyboard?: unknown[] })?.inline_keyboard) === "[]";
    const callerLeaves = async (A: string) => {
      await conf(A, { StatusCallbackEvent: "participant-leave", CallSid: A, ParticipantLabel: "caller" });
      await settleBackground();
    };
    {
      const { A } = await pausedCall();
      await press(A, "e");
      check((await edits(A)).length === 0, "End pressed: message not changed before Twilio confirms");
      await callerLeaves(A);
      const e = await lastEdit(A);
      check(/Suspicious call to Maria — Call ended ✓/.test(String(e?.body.text)) && noButtons(e), "after Twilio confirms: 'Call ended ✓', buttons removed", e?.body.text);
      await callerLeaves(A); // repeated event
      check((await edits(A)).length === 1, "edited once (repeated events change nothing)");
    }
    {
      const { A } = await pausedCall();
      await state.updateCall(A, { deadlineAt: Date.now() - 1 });
      await deadlineRoute.POST(await qstashRequest("/api/internal/deadline", JSON.stringify({ callId: A })));
      await settleBackground();
      await callerLeaves(A);
      const e = await lastEdit(A);
      check(/ended automatically ✓/.test(String(e?.body.text)) && noButtons(e), "timeout: 'the call was ended automatically ✓', buttons removed", e?.body.text);
    }
    {
      const { A, B } = await pausedCall();
      await press(A, "t");
      await callerLeaves(A);
      check(/Calling you now…/.test(String((await lastEdit(A))?.body.text)), "Talk: 'Calling you now…' once the caller is gone");
      const { twilioPost, sid } = await import("./harness");
      const { POST: statusPOST } = await import("../app/api/voice/status/route");
      await statusPOST(twilioPost(`/api/voice/status?callId=${A}&leg=caregiver`, { CallSid: sid("CA", 0xc01), CallStatus: "in-progress", SequenceNumber: "2" }));
      await settleBackground();
      check(/You are connected with Maria ✓/.test(String((await lastEdit(A))?.body.text)), "Talk: 'You are connected with Maria ✓' after C answers");
      void B;
    }
    {
      const { A, B } = await pausedCall();
      await press(A, "r");
      await conf(A, { StatusCallbackEvent: "participant-join", CallSid: B, ParticipantLabel: "protected" });
      await conf(A, { StatusCallbackEvent: "participant-unhold", CallSid: A, ParticipantLabel: "caller" });
      await settleBackground();
      const e = await lastEdit(A);
      check(/Reconnected ✓/.test(String(e?.body.text)) && noButtons(e), "Reconnect: 'Reconnected ✓' after Twilio confirms", e?.body.text);
    }
    {
      // The caller hangs up while paused, nobody decided.
      const { A } = await pausedCall();
      await callerLeaves(A);
      const e = await lastEdit(A);
      check(/The call has ended\./.test(String(e?.body.text)) && noButtons(e), "call over without a decision: 'The call has ended.', buttons removed", e?.body.text);
      check(!/ends automatically in/.test(String(e?.body.text)), "no countdown text left in the message");
    }
  },
]);

// ---- TG5: setup scripts (against the fake Bot API) ----
SECTIONS.push([
  "TG5",
  async () => {
    const { telegramSetup } = await import("./telegram-setup");
    const { telegramTest } = await import("./telegram-test");
    const lines: string[] = [];
    const n = tgCalls.length;
    // getUpdates returns two chats that pressed Start.
    const api = await import("../lib/notify/telegram-api");
    api.setTelegramApiForTests(async (method, body) => {
      if (method === "getUpdates") {
        return [
          { message: { chat: { id: 4242, type: "private", first_name: "Anna" }, text: "/start" } },
          { message: { chat: { id: 555, type: "private", first_name: "Max" }, text: "/start" } },
        ];
      }
      if (method === "getWebhookInfo") return { url: `${process.env.PUBLIC_BASE_URL}/api/telegram/webhook`, pending_update_count: 0, allowed_updates: ["callback_query", "message"] };
      return fakeTelegramApi(method, body);
    });
    try {
      const code = await telegramSetup((l) => lines.push(l));
      const methods = tgCalls.slice(n).map((c) => c.method);
      check(code === 0, "telegram:setup exits 0");
      const setHook = tgCalls.slice(n).find((c) => c.method === "setWebhook");
      check(JSON.stringify(methods) === JSON.stringify(["deleteWebhook", "setWebhook"]) || methods[0] === "deleteWebhook", "deleteWebhook first (getUpdates needs it)", methods);
      check(
        setHook?.body.url === "https://pallas.example/api/telegram/webhook" &&
          setHook.body.secret_token === "webhook-secret-for-tests" &&
          JSON.stringify(setHook.body.allowed_updates) === '["callback_query","message"]',
        "setWebhook: PUBLIC_BASE_URL/api/telegram/webhook, secret_token, allowed_updates",
        setHook?.body,
      );
      const out = lines.join("\n");
      check(/chat id 4242\s+first name: Anna/.test(out) && /chat id 555\s+first name: Max/.test(out), "prints chat ids and first names of users who pressed Start");
      check(/getWebhookInfo/.test(out) && /url: https:\/\/pallas\.example\/api\/telegram\/webhook/.test(out), "prints getWebhookInfo");
      check(!out.includes(process.env.TELEGRAM_BOT_TOKEN!), "never prints the token");

      lines.length = 0;
      api.setTelegramApiForTests(async () => {
        throw new Error(`fetch https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/setWebhook failed`);
      });
      await telegramSetup((l) => lines.push(l));
      check(!lines.join("\n").includes(process.env.TELEGRAM_BOT_TOKEN!) && lines.join("\n").includes("<token>"), "an error mentioning the token is scrubbed");

      api.setTelegramApiForTests(fakeTelegramApi);
      lines.length = 0;
      const m = tgCalls.length;
      const testCode = await telegramTest((l) => lines.push(l));
      const msg = tgCalls.slice(m).find((c) => c.method === "sendMessage");
      const kb = JSON.stringify(msg?.body.reply_markup);
      check(testCode === 0 && String(msg?.body.chat_id) === "4242" && kb.includes("test:noop"), "telegram:test sends a message with a dummy button to the caregiver chat");
      check(!lines.join("\n").includes(process.env.TELEGRAM_BOT_TOKEN!), "telegram:test never prints the token");

      const saved = process.env.TELEGRAM_WEBHOOK_SECRET;
      delete process.env.TELEGRAM_WEBHOOK_SECRET;
      lines.length = 0;
      check((await telegramSetup((l) => lines.push(l))) === 2 && /Missing: TELEGRAM_WEBHOOK_SECRET/.test(lines.join()), "missing variables are named, exit 2");
      process.env.TELEGRAM_WEBHOOK_SECRET = saved;
    } finally {
      api.setTelegramApiForTests(fakeTelegramApi);
    }
  },
]);

// ---- TG6: config check ----
SECTIONS.push([
  "TG6",
  async () => {
    const { configProblems } = await import("../lib/env");
    const saved = { ...process.env };
    const restore = () => {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    };
    const tgProblems = () => configProblems().filter((p) => /TELEGRAM|CAREGIVER_CHANNELS/.test(p));
    try {
      check(tgProblems().length === 0, "telegram fully configured: no problems", tgProblems());
      for (const name of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CAREGIVER_CHAT_ID", "TELEGRAM_WEBHOOK_SECRET"]) {
        restore();
        delete process.env[name];
        const p = tgProblems();
        check(p.length === 1 && p[0].startsWith(`${name} is not set`), `"telegram" in CAREGIVER_CHANNELS: ${name} required`, p);
      }
      restore();
      process.env.CAREGIVER_CHANNELS = "sms";
      delete process.env.TELEGRAM_BOT_TOKEN;
      delete process.env.TELEGRAM_CAREGIVER_CHAT_ID;
      delete process.env.TELEGRAM_WEBHOOK_SECRET;
      check(tgProblems().length === 0, "sms only: Telegram variables not required");
      delete process.env.CAREGIVER_CHANNELS;
      check(tgProblems().length === 0, "no CAREGIVER_CHANNELS (default sms): nothing required");
      restore();
      process.env.CAREGIVER_CHANNELS = "telegram,whatsapp";
      check(tgProblems().some((p) => /unknown channel "whatsapp"/.test(p)), "unknown channel name reported");
      restore();
      process.env.TELEGRAM_CAREGIVER_CHAT_ID = "@maria";
      check(tgProblems().some((p) => /numeric chat id/.test(p)), "non-numeric chat id reported");
      process.env.TELEGRAM_CAREGIVER_CHAT_ID = "-1001234567890";
      check(tgProblems().length === 0, "group chat id (negative) accepted");
      process.env.TELEGRAM_WEBHOOK_SECRET = "short";
      check(tgProblems().some((p) => /TELEGRAM_WEBHOOK_SECRET must be/.test(p)), "weak / invalid webhook secret reported");
      restore();
      process.env.TELEGRAM_THREAD_ID = "topic";
      process.env.TELEGRAM_ALLOWED_USER_IDS = "12,@maria";
      check(
        tgProblems().some((p) => /TELEGRAM_THREAD_ID must be/.test(p)) && tgProblems().some((p) => /TELEGRAM_ALLOWED_USER_IDS must be/.test(p)),
        "non-numeric thread id / allowed user ids reported",
        tgProblems(),
      );
      process.env.TELEGRAM_THREAD_ID = "77";
      process.env.TELEGRAM_ALLOWED_USER_IDS = "12, 34";
      check(tgProblems().length === 0, "numeric thread id and user id list accepted", tgProblems());
      check(!configProblems().join(" ").includes("TEST-TOKEN"), "problems never contain the token");
    } finally {
      restore();
    }
  },
]);

// ---- TG8: .env.example documents every variable, placeholders only ----
SECTIONS.push([
  "TG8",
  async () => {
    const { readFileSync } = await import("node:fs");
    const example = readFileSync(".env.example", "utf8");
    const line = (name: string) => example.split("\n").find((l) => l.startsWith(`${name}=`));
    for (const name of ["CAREGIVER_CHANNELS", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CAREGIVER_CHAT_ID", "TELEGRAM_WEBHOOK_SECRET", "AMD_ENABLED"]) {
      check(!!line(name), `.env.example lists ${name}`);
    }
    for (const name of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CAREGIVER_CHAT_ID", "TELEGRAM_WEBHOOK_SECRET"]) {
      check(/^[A-Z_]+=\.\.\.(\s|$)/.test(line(name) ?? ""), `${name} is a placeholder ("...")`, line(name));
    }
    check(!/\d{6,}:[A-Za-z0-9_-]{20,}/.test(example), "no bot token shape anywhere in .env.example");
    check(/^CAREGIVER_CHANNELS=(sms|telegram)(,(sms|telegram))*(\s|$)/.test(line("CAREGIVER_CHANNELS") ?? ""), "CAREGIVER_CHANNELS example uses known channels");
    check(/^AMD_ENABLED=true(\s|$)/.test(line("AMD_ENABLED") ?? ""), "AMD_ENABLED documented with its default (true)");
    check(
      /QSTASH_TOKEN is set, BOTH signing keys are required/.test(example) &&
        /^QSTASH_CURRENT_SIGNING_KEY=\.\.\.\s+# required with QSTASH_TOKEN/m.test(example) &&
        /^QSTASH_NEXT_SIGNING_KEY=\.\.\.\s+# required with QSTASH_TOKEN/m.test(example),
      "both QStash signing keys documented as required with QSTASH_TOKEN",
    );
  },
]);

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
