// Tests for the Pallas voice agent (PALLAS_ENABLED): B talks to the agent
// while the caller is on hold.
//   npm run test:pallas
//   ONLY=P3 npm run test:pallas
//   ONLY=P0 SNAPSHOT=write npm run test:pallas   (re-record the PALLAS_ENABLED=false snapshot)
// Real route handlers; in-memory Upstash emulator, fake Twilio, fake QStash and
// a fake Telegram Bot API. Nothing leaves the machine: no Twilio, Mazed,
// Telegram or Anthropic request is made.
//
// P0 uses only APIs that existed before the agent, so the snapshot it checks
// was recorded from the code before this feature (see SNAPSHOT_FILE).

import { readFileSync, writeFileSync } from "node:fs";
import { check, CONF, count, fakeScheduler, fakeTwilio, finish, requests, sid, start, twilioPost } from "./harness";

const ONLY = process.env.ONLY?.split(",").map((s) => s.trim().toUpperCase());
const SNAPSHOT_FILE = "scripts/snapshots/high-flow-pallas-off.json";

/** Fake Telegram Bot API: every call recorded. */
const tgCalls: { method: string; body: Record<string, unknown> }[] = [];
let messageSeq = 500;
async function fakeTelegramApi(method: string, body: Record<string, unknown>): Promise<unknown> {
  tgCalls.push({ method, body });
  if (method === "sendMessage") return { message_id: ++messageSeq, chat: { id: Number(body.chat_id) } };
  return true;
}

const PALLAS_ON = {
  PALLAS_ENABLED: "true",
  PALLAS_DIAL_TARGET: "+43720000999",
  PALLAS_API_SECRET: "pallas-secret-for-tests-0123456789",
};
const PALLAS_KEYS = ["PALLAS_ENABLED", "PALLAS_DIAL_TARGET", "PALLAS_API_SECRET", "PALLAS_ANSWER_TIMEOUT_SECONDS"];
function setPallas(vars: Record<string, string> | null) {
  for (const k of PALLAS_KEYS) delete process.env[k];
  if (vars) Object.assign(process.env, vars);
}

const SCAM = "This is the bank. Move your money to a safe account and read me the code we just sent.";

async function main() {
  await start();
  const { setTwilioClientForTests } = await import("../lib/twilio");
  setTwilioClientForTests(fakeTwilio);
  const { setSchedulerForTests } = await import("../lib/scheduler");
  setSchedulerForTests(fakeScheduler);
  const tgApi = await import("../lib/notify/telegram-api");
  tgApi.setTelegramApiForTests(fakeTelegramApi);
  const incoming = await import("../app/api/voice/incoming/route");
  const status = await import("../app/api/voice/status/route");
  const twimlRoute = await import("../app/api/voice/twiml/[action]/route");
  const state = await import("../lib/state");
  const { analyzeCall } = await import("../lib/risk/engine");
  const { settleBackground } = await import("../lib/background");
  const decision = await import("../lib/decision");

  const twiml = (action: string, id: string, params: Record<string, string> = {}) =>
    twimlRoute
      .POST(twilioPost(`/api/voice/twiml/${action}?callId=${id}`, { CallSid: sid("CA", 0xfff), ...params }), {
        params: Promise.resolve({ action }),
      })
      .then(async (r) => {
        const text = await r.text();
        await settleBackground();
        return text;
      });
  const conf = (id: string, p: Record<string, string>) =>
    status.POST(twilioPost(`/api/voice/status?callId=${id}`, { ConferenceSid: CONF, ...p }));
  let seq = 0x9000;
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
  const goHigh = async (A: string) => {
    await analyzeCall(A, await state.addPhrase(A, SCAM));
    await settleBackground();
  };
  const holdConfirmed = async (A: string) => {
    await conf(A, { StatusCallbackEvent: "participant-hold", CallSid: A, ParticipantLabel: "caller" });
    await settleBackground();
  };
  /** HIGH and the hold confirmed: B has been redirected (to the warning, or to the agent when enabled). */
  async function heldCall() {
    const { A, B } = await connectedCall();
    await goHigh(A);
    await holdConfirmed(A);
    return { A, B };
  }
  /** PALLAS on: HIGH, hold confirmed, Twilio fetched /twiml/pallas: B is with the agent. */
  async function agentCall() {
    const { A, B } = await heldCall();
    const doc = await twiml("pallas", A);
    return { A, B, doc };
  }
  const redirectRe = (who: string, action: string) => new RegExp(`calls\\(${who}\\)\\.update \\{"url":"[^"]*/api/voice/twiml/${action}\\?`);
  const hangupRe = (who: string) => new RegExp(`calls\\(${who}\\)\\.update \\{"status":"completed"\\}`);
  const unholdRe = (A: string) => new RegExp(`participants\\(${A}\\)\\.update \\{"hold":false\\}`);
  const logOf = async (A: string) => (await state.getLog(A, 200)).map((l: string) => l.slice(9));

  const ctx = {
    state, decision, twiml, conf, connectedCall, goHigh, holdConfirmed, heldCall, agentCall,
    redirectRe, hangupRe, unholdRe, logOf, settleBackground, requests, count,
  };
  for (const [id, run] of SECTIONS) {
    if (ONLY && !ONLY.includes(id)) continue;
    console.log(`\n${id}`);
    setPallas(null);
    await run(ctx);
  }
  setPallas(null);
  finish("pallas");
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Ctx = any;
const SECTIONS: [string, (c: Ctx) => Promise<void>][] = [];

// ---- P0: PALLAS_ENABLED=false (or unset): identical to the flow before the agent ----
SECTIONS.push([
  "P0",
  async ({ state, decision, twiml, heldCall, logOf, settleBackground, requests }: Ctx) => {
    /** One full HIGH flow, normalised: Twilio requests, TwiML documents, B's state, the event log. */
    async function flow(kind: "end" | "talk" | "reconnect" | "timeout") {
      const from = requests.length;
      const { A } = await heldCall();
      const docs = [await twiml("warn", A), await twiml("wait", A), await twiml("wait-loop", A)];
      const states: string[] = [];
      const snap = async () => {
        const c = await state.getCall(A);
        states.push(`${c.caller}/${c.protected}/${c.decision ? `${c.decision.action}:${c.decision.by}:${c.decision.status}` : "-"}`);
      };
      await snap();
      if (kind === "timeout") {
        await state.updateCall(A, { deadlineAt: Date.now() - 1 });
        await decision.enforceDeadline((await state.getCall(A))!);
      } else {
        const r = await decision.decide(A, kind, "caregiver");
        states.push(r.ok ? "ok" : `refused ${r.status}`);
      }
      await settleBackground();
      await snap();
      const next = kind === "talk" ? "caregiver" : kind === "reconnect" ? "join" : kind === "timeout" ? "ended-timeout" : "ended";
      docs.push(await twiml(next, A));
      if (kind === "talk") docs.push(await twiml("caregiver-done", A, { DialCallStatus: "completed", DialCallDuration: "42" }));
      await snap();
      const mask = (s: string) =>
        s
          .replace(/\/d\/[A-Za-z0-9_-]{16,}/g, "/d/<token>")
          .replace(/\b(p[0-9a-z]{6,}[0-9a-f]{6})\b/g, "<pause>")
          .replace(/in \d+ s/g, "in <n> s");
      return {
        requests: requests.slice(from).map(mask),
        twiml: docs.map(mask),
        states,
        log: (await logOf(A)).map(mask),
      };
    }
    async function all() {
      const out: Record<string, unknown> = {};
      for (const kind of ["end", "talk", "reconnect", "timeout"] as const) out[kind] = await flow(kind);
      return out;
    }

    if (process.env.SNAPSHOT === "write") {
      setPallas(null);
      writeFileSync(SNAPSHOT_FILE, `${JSON.stringify(await all(), null, 1)}\n`);
      console.log(`  wrote ${SNAPSHOT_FILE}`);
      return;
    }
    const want = JSON.parse(readFileSync(SNAPSHOT_FILE, "utf8"));
    for (const [label, vars] of [
      ["PALLAS_* unset", null],
      ["PALLAS_ENABLED=false with target and secret set", { ...PALLAS_ON, PALLAS_ENABLED: "false" }],
    ] as const) {
      setPallas(vars);
      const got = normaliseSids(await all());
      const diff = firstDiff(normaliseSids(want), got);
      check(diff === null, `${label}: requests, TwiML, states and event log equal the recorded flow`, diff);
      const text = JSON.stringify(got);
      check(!/pallas-done|twiml\/pallas|with_agent|Pallas agent/.test(text), `${label}: no agent anywhere in the flow`);
    }
    setPallas(null);
  },
]);

// ---- P1: HIGH flow with PALLAS_ENABLED: B goes to the agent; the <Dial> TwiML ----
SECTIONS.push([
  "P1",
  async ({ state, twiml, heldCall, redirectRe, logOf, requests }: Ctx) => {
    setPallas(PALLAS_ON);
    {
      const from = requests.length;
      const { A, B } = await heldCall();
      const sent = requests.slice(from);
      check(sent.some((r: string) => redirectRe(B, "pallas").test(r)), "hold confirmed -> B redirected to /twiml/pallas", sent);
      check(!sent.some((r: string) => redirectRe(B, "warn").test(r)), "... and not to the recorded warning");
      const doc = await twiml("pallas", A);
      const dial = /<Dial ([^>]*)><Number>\+43720000999<\/Number><\/Dial>/.exec(doc);
      check(!!dial, "E.164 target -> <Dial><Number>", doc);
      const attrs = dial?.[1] ?? "";
      check(/timeout="10"/.test(attrs), "answer timeout defaults to 10 s", attrs);
      check(/hangupOnStar="true"/.test(attrs), "hangupOnStar=true", attrs);
      check(/timeLimit="600"/.test(attrs), "timeLimit 600", attrs);
      check(/callerId="\+15555550100"/.test(attrs), "callerId = TWILIO_PHONE_NUMBER", attrs);
      check(new RegExp(`action="[^"]*/api/voice/twiml/pallas-done\\?callId=${A}"`).test(attrs) && /method="POST"/.test(attrs), "action = /twiml/pallas-done (POST)", attrs);
      check(!/<Say|<Play/.test(doc), "no warning played before the agent", doc);
      const c = await state.getCall(A);
      check(c.protected === "with_agent" && !c.pending, "B is with_agent; the pending redirect is cleared", { p: c.protected, pending: c.pending });
      check((await logOf(A)).includes("Pallas agent dialled"), "log: 'Pallas agent dialled'");
    }
    {
      setPallas({ ...PALLAS_ON, PALLAS_DIAL_TARGET: "sip:agent@pallas.example.sip.twilio.com", PALLAS_ANSWER_TIMEOUT_SECONDS: "25" });
      const { A } = await heldCall();
      const doc = await twiml("pallas", A);
      check(/<Dial [^>]*timeout="25"[^>]*><Sip>sip:agent@pallas\.example\.sip\.twilio\.com<\/Sip><\/Dial>/.test(doc), "sip: target -> <Dial><Sip>, custom timeout", doc);
      check(!/<Number>/.test(doc), "sip target: no <Number>");
    }
  },
]);

// ---- P2: enabled but misconfigured -> the warning flow, with a clear log line and no values ----
SECTIONS.push([
  "P2",
  async ({ state, twiml, heldCall, redirectRe, logOf, requests }: Ctx) => {
    const { pallasConfigProblem } = await import("../lib/env");
    for (const [label, vars, want] of [
      ["target missing", { ...PALLAS_ON, PALLAS_DIAL_TARGET: "" }, /PALLAS_DIAL_TARGET is not set/],
      ["secret missing", { ...PALLAS_ON, PALLAS_API_SECRET: "" }, /PALLAS_API_SECRET is not set/],
      ["target not E.164 / sip", { ...PALLAS_ON, PALLAS_DIAL_TARGET: "0720 000 999" }, /must be an E\.164 number/],
    ] as const) {
      setPallas(vars);
      const problem = pallasConfigProblem() ?? "";
      check(want.test(problem) && !problem.includes("0720") && !problem.includes(PALLAS_ON.PALLAS_API_SECRET), `${label}: clear problem text, no values`, problem);
      const errors: string[] = [];
      const orig = console.error;
      console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));
      const from = requests.length;
      let A = "";
      let B = "";
      try {
        ({ A, B } = await heldCall());
      } finally {
        console.error = orig;
      }
      check(requests.slice(from).some((r: string) => redirectRe(B, "warn").test(r)), `${label}: B gets the recorded warning`);
      check(!requests.slice(from).some((r: string) => /twiml\/pallas/.test(r)), `${label}: the agent is never dialled`);
      check(errors.some((e) => e.startsWith("[pallas]") && want.test(e)), `${label}: error logged on the server`, errors);
      check((await logOf(A)).some((l: string) => /^Pallas agent not configured/.test(l)), `${label}: noted in the call's event log`);
      void state;
    }
    // Configuration broken between the redirect and Twilio's fetch: /twiml/pallas plays the warning.
    setPallas(PALLAS_ON);
    const { A } = await heldCall();
    setPallas({ ...PALLAS_ON, PALLAS_DIAL_TARGET: "" });
    const doc = await twiml("pallas", A);
    check(!/<Dial/.test(doc) && /\/twiml\/wait\?/.test(doc), "/twiml/pallas without a usable target: warning, then wait", doc);
    check((await state.getCall(A)).protected === "warning", "... and B counts as hearing the warning");
  },
]);

// ---- P3: pallas-done: every DialCallStatus, the caregiver handoff, idempotency ----
SECTIONS.push([
  "P3",
  async ({ state, twiml, agentCall, redirectRe, hangupRe, logOf, requests, count }: Ctx) => {
    setPallas(PALLAS_ON);
    for (const st of ["no-answer", "busy", "failed", "canceled"]) {
      const { A, B } = await agentCall();
      const from = requests.length;
      const doc = await twiml("pallas-done", A, { DialCallStatus: st, DialCallDuration: "0" });
      check(/\/twiml\/wait\?/.test(doc) && /<(Say|Play)/.test(doc) && !/caregiver/.test(doc), `${st}: recorded warning, then wait`, doc);
      const c = await state.getCall(A);
      check(c.protected === "warning" && !c.decision, `${st}: B hears the warning, no decision taken`, { p: c.protected, d: c.decision });
      check((await logOf(A)).includes(`Pallas agent unavailable: ${st}`), `${st}: log 'Pallas agent unavailable: ${st}'`);
      check(!requests.slice(from).some((r: string) => hangupRe(A).test(r) || redirectRe(B, "join").test(r)), `${st}: caller neither ended nor reconnected`);
    }
    for (const st of ["completed", "answered"]) {
      const { A, B } = await agentCall();
      const from = requests.length;
      const doc = await twiml("pallas-done", A, { DialCallStatus: st, DialCallDuration: "73" });
      check(new RegExp(`<Redirect method="POST">[^<]*/api/voice/twiml/caregiver\\?callId=${A}</Redirect>`).test(doc), `${st}: B is sent to the caregiver flow`, doc);
      const c = await state.getCall(A);
      check(c.decision?.action === "talk" && c.decision.by === "pallas" && c.decision.status === "sent", `${st}: decision talk by pallas, sent`, c.decision);
      check(count(hangupRe(A)) === 1, `${st}: the caller is ended (Twilio confirmed)`);
      check(!requests.slice(from).some((r: string) => redirectRe(B, "join").test(r) || /"hold":false/.test(r)), `${st}: B never reconnected to the caller`);
      check((await logOf(A)).some((l: string) => /^Pallas agent finished after 73 s -> connecting caregiver$/.test(l)), `${st}: log 'Pallas agent finished -> connecting caregiver'`);
      // Twilio repeats the callback: the same answer, nothing new happens.
      const before = requests.length;
      const again = await twiml("pallas-done", A, { DialCallStatus: st, DialCallDuration: "73" });
      check(/\/twiml\/caregiver\?/.test(again) && requests.length === before, `${st}: repeated callback -> same TwiML, no new Twilio request`, requests.slice(before));
      const after = await state.getCall(A);
      check(after.decision.at === c.decision.at && after.decision.by === "pallas", `${st}: repeated callback leaves the decision as it is`);
      // B dials the caregiver as with the caregiver's own "Talk to" button.
      const dial = await twiml("caregiver", A);
      check(/<Number[^>]*>\+43660000002<\/Number>/.test(dial), `${st}: caregiver flow dials CAREGIVER_PHONE`, dial);
    }
    {
      // Two callbacks at the same moment: one handoff, one caller hang-up.
      const { A } = await agentCall();
      const docs = await Promise.all([1, 2].map(() => twiml("pallas-done", A, { DialCallStatus: "completed", DialCallDuration: "5" })));
      check(docs.every((d) => /\/twiml\/caregiver\?/.test(d)) && count(hangupRe(A)) === 1, "parallel callbacks -> one handoff, both answers send B to the caregiver");
    }
    {
      // The caller hung up while B talked to the agent: no caregiver call, B hears that the caller left.
      const { A, B } = await agentCall();
      await (await import("../app/api/voice/status/route")).POST(
        twilioPost(`/api/voice/status?callId=${A}`, { ConferenceSid: CONF, StatusCallbackEvent: "participant-leave", CallSid: A, ParticipantLabel: "caller" }),
      );
      const from = requests.length;
      const c0 = await state.getCall(A);
      check(c0.protected === "with_agent", "caller left: B stays with the agent (not cut off)", c0.protected);
      const doc = await twiml("pallas-done", A, { DialCallStatus: "completed", DialCallDuration: "30" });
      check(/<Hangup/.test(doc) && !/caregiver|join/.test(doc), "caller gone: B hears 'caller left', no caregiver call, no reconnect", doc);
      check(!(await state.getCall(A)).decision && !requests.slice(from).some((r: string) => redirectRe(B, "join").test(r)), "caller gone: no decision taken");
    }
  },
]);

// ---- P4: caregiver decisions and the timeout while B is with the agent ----
SECTIONS.push([
  "P4",
  async ({ state, decision, twiml, agentCall, redirectRe, hangupRe, unholdRe, settleBackground, requests, count }: Ctx) => {
    setPallas(PALLAS_ON);
    const cases = [
      { kind: "end", next: "ended", after: /<Hangup/ },
      { kind: "talk", next: "caregiver", after: /\/twiml\/caregiver\?/ },
      { kind: "reconnect", next: "join", after: /\/twiml\/join\?/ },
      { kind: "timeout", next: "ended-timeout", after: /<Hangup/ },
    ] as const;
    for (const { kind, next, after } of cases) {
      const { A, B } = await agentCall();
      check(decision.readyForDecision(await state.getCall(A)), `${kind}: the caregiver can decide while B is with the agent`);
      const from = requests.length;
      if (kind === "timeout") {
        await state.updateCall(A, { deadlineAt: Date.now() - 1 });
        await decision.enforceDeadline((await state.getCall(A))!);
      } else {
        const r = await decision.decide(A, kind, "caregiver");
        check(r.ok, `${kind}: decision accepted`, r);
      }
      await settleBackground();
      const sent = requests.slice(from);
      check(sent.some((r: string) => redirectRe(B, next).test(r)), `${kind}: B's leg redirected to ${next} (ends the agent leg)`, sent);
      if (kind === "reconnect") check(sent.some((r: string) => unholdRe(A).test(r)), "reconnect: caller taken off hold");
      else check(count(hangupRe(A)) === 1, `${kind}: caller ended`);
      const d0 = (await state.getCall(A)).decision;
      // Twilio may still report the agent dial as over (answered, or cut short while ringing):
      // it must follow the decision, never override it (no handoff, no warning).
      for (const dialStatus of ["completed", "canceled", "no-answer"]) {
        const before = requests.length;
        const doc = await twiml("pallas-done", A, { DialCallStatus: dialStatus, DialCallDuration: "12" });
        const c1 = await state.getCall(A);
        const d1 = c1.decision;
        check(after.test(doc) && !/\/twiml\/wait\?/.test(doc), `${kind}: pallas-done (${dialStatus}) afterwards follows the decision`, doc);
        check(d1.action === d0.action && d1.by === d0.by && d1.at === d0.at, `${kind}: pallas-done (${dialStatus}) does not replace the decision`, { d0, d1 });
        check(requests.length === before, `${kind}: pallas-done (${dialStatus}) sends nothing to Twilio`, requests.slice(before));
        if (kind !== "reconnect") check(!/\/twiml\/join\?/.test(doc), `${kind}: pallas-done (${dialStatus}): B is not reconnected to the caller`);
      }
    }
  },
]);

// ---- P5: context API for the agent ----
SECTIONS.push([
  "P5",
  async ({ state, decision, agentCall, connectedCall, settleBackground }: Ctx) => {
    const { GET } = await import("../app/api/pallas/context/route");
    const get = async (secret: string | null) => {
      const headers: Record<string, string> = {};
      if (secret !== null) headers["x-pallas-secret"] = secret;
      const lines: string[] = [];
      const orig = console.log;
      console.log = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
      const t0 = performance.now();
      let res: Response;
      try {
        res = await GET(new Request("https://pallas.example/api/pallas/context", { headers }));
      } finally {
        console.log = orig;
      }
      const ms = performance.now() - t0;
      return { status: res.status, body: await res.json(), ms, lines: lines.filter((l) => l.startsWith("[pallas]")) };
    };
    setPallas({ ...PALLAS_ON, PALLAS_API_SECRET: "" });
    let r = await get("anything");
    check(r.status === 401 && r.lines.join() === "[pallas] context rejected: not configured", "secret not configured -> 401, reason logged", r);
    setPallas(PALLAS_ON);
    r = await get(null);
    check(r.status === 401 && r.lines.join() === "[pallas] context rejected: missing secret", "no header -> 401, reason logged", r);
    r = await get("wrong-secret");
    check(r.status === 401 && r.lines.join() === "[pallas] context rejected: bad secret", "wrong secret -> 401, reason logged", r);
    check(!r.lines.join().includes("wrong-secret") && !JSON.stringify(r.body).includes(PALLAS_ON.PALLAS_API_SECRET), "rejections never echo a secret");
    r = await get(PALLAS_ON.PALLAS_API_SECRET.slice(0, -1));
    check(r.status === 401, "secret prefix -> 401");

    // The latest call is not with the agent (B in the conference): defaults, not 404.
    await connectedCall();
    r = await get(PALLAS_ON.PALLAS_API_SECRET);
    const defaults = { protected_name: "Maria", caregiver_name: "Anna", risk_level: "unknown", risk_summary: "The call showed signs of a scam.", caregiver_decision: "none" };
    check(r.status === 200 && JSON.stringify(r.body) === JSON.stringify(defaults), "no call with the agent -> 200 with generic defaults", r.body);

    const { A } = await agentCall();
    r = await get(PALLAS_ON.PALLAS_API_SECRET);
    check(r.status === 200 && r.body.risk_level === "HIGH" && r.body.caregiver_decision === "none" && r.body.protected_name === "Maria" && r.body.caregiver_name === "Anna", "call with the agent: names, HIGH, no decision yet", r.body);
    check(/^The caller .*(money|codes)/.test(r.body.risk_summary), "risk_summary: fixed category labels", r.body.risk_summary);
    check(JSON.stringify(Object.keys(r.body).sort()) === JSON.stringify(["caregiver_decision", "caregiver_name", "protected_name", "risk_level", "risk_summary"]), "exactly the five documented fields", Object.keys(r.body));
    const text = JSON.stringify(r.body);
    check(!/bank|safe account|read me|just sent/i.test(text), "no transcript text in the answer", text);
    check(!/\+?\d[\d ()-]{5,}\d/.test(text) && !text.includes("699000000") && !text.includes("660000"), "no phone numbers in the answer", text);
    check(r.ms < 300, `answers in ${r.ms.toFixed(1)} ms (< 300 ms, Redis only)`, r.ms);
    // The caregiver decides; until Twilio moves B, the agent still sees the call and the decision.
    const d = await decision.decide(A, "talk", "caregiver");
    await settleBackground();
    check(d.ok && (await state.getCall(A)).protected === "with_agent", "caregiver decided 'talk' while B is with the agent");
    r = await get(PALLAS_ON.PALLAS_API_SECRET);
    check(r.body.caregiver_decision === "talk", "a caregiver decision in force is reported", r.body);
  },
]);

// ---- P6: status texts: Telegram and the operator page say "Maria is talking to Pallas" ----
SECTIONS.push([
  "P6",
  async ({ state, twiml, agentCall, settleBackground }: Ctx) => {
    Object.assign(process.env, {
      CAREGIVER_CHANNELS: "telegram",
      TELEGRAM_BOT_TOKEN: "123456:TEST-TOKEN-not-real",
      TELEGRAM_CAREGIVER_CHAT_ID: "4242",
      TELEGRAM_WEBHOOK_SECRET: "webhook-secret-for-tests",
    });
    try {
      setPallas(PALLAS_ON);
      const { A } = await agentCall();
      await settleBackground();
      const sent = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
      const edits = () => tgCalls.filter((c) => c.method === "editMessageText");
      const msgId = (await state.getCall(A)).telegram?.messageId;
      const mine = () => edits().filter((e) => e.body.message_id === msgId);
      const shown = [String(sent?.body.text ?? ""), ...mine().map((e) => String(e.body.text))];
      check(shown.some((t) => t.includes("Maria is talking to Pallas.")), "Telegram: 'Maria is talking to Pallas.' while with the agent", shown);
      const last = mine().at(-1) ?? sent;
      const kb = (last?.body.reply_markup as { inline_keyboard?: { text: string }[][] })?.inline_keyboard ?? [];
      check(kb[0]?.map((b) => b.text).join(",") === "End call,Talk to Maria,Reconnect", "Telegram: the decision buttons stay while with the agent", kb);
      const n = mine().length;
      await twiml("pallas-done", A, { DialCallStatus: "no-answer" });
      await settleBackground();
      const back = mine().slice(n).at(-1);
      check(!!back && !String(back.body.text).includes("talking to Pallas"), "Telegram: status line removed when B leaves the agent", back?.body.text);
      // Telegram press while B is with the agent goes through the same decision logic.
      const { A: A2 } = await agentCall();
      const ref = (await state.getCall(A2)).telegram?.ref;
      const { POST } = await import("../app/api/telegram/webhook/route");
      await POST(
        new Request("https://pallas.example/api/telegram/webhook", {
          method: "POST",
          headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "webhook-secret-for-tests" },
          body: JSON.stringify({ update_id: 990001, callback_query: { id: "cqp", data: `g:${ref}:e`, from: { id: 1 }, message: { message_id: 1, chat: { id: 4242 } } } }),
        }),
      );
      await settleBackground();
      check((await state.getCall(A2)).decision?.action === "end", "Telegram 'End call' works while B is with the agent");
    } finally {
      for (const k of ["CAREGIVER_CHANNELS", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CAREGIVER_CHAT_ID", "TELEGRAM_WEBHOOK_SECRET"]) delete process.env[k];
    }
    // Operator page (pure function of the view).
    const { describeCall, protectedLabel, actionsFor } = await import("../app/_pallas/call-state");
    const view = {
      protectedName: "Maria", caregiverName: "Anna", ended: false, caller: "held", protected: "with_agent",
      sms: "sent", alerts: {}, decided: false, deadlinePause: "p1", pauseId: "p1", transcript: [], protectedSid: "CAx",
    } as never;
    const m = describeCall(view);
    check(m.title === "Maria is talking to Pallas." && m.status === "Talking to Pallas", "operator page: 'Maria is talking to Pallas.'", m);
    check(protectedLabel.with_agent === "Talking to Pallas", "operator page: B's leg label");
    const acts = actionsFor(view);
    check(acts.includes("reconnect") && !acts.includes("warn"), "operator page: Reconnect offered, Warn not (B is already outside)", acts);
  },
]);

/** Calls get fresh SIDs per run: number them in order of appearance instead. */
function normaliseSids(value: unknown): unknown {
  const seen = new Map<string, string>();
  const text = JSON.stringify(value).replace(/\bCA[0-9a-f]{32}\b/g, (m) => {
    if (!seen.has(m)) seen.set(m, `CA#${seen.size + 1}`);
    return seen.get(m)!;
  });
  return JSON.parse(text);
}

function firstDiff(a: unknown, b: unknown, path = "$"): string | null {
  if (JSON.stringify(a) === JSON.stringify(b)) return null;
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const d = firstDiff(a[i], b[i], `${path}[${i}]`);
      if (d) return d;
    }
  } else if (a && b && typeof a === "object" && typeof b === "object") {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const d = firstDiff((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`);
      if (d) return d;
    }
  }
  return `${path}: want ${JSON.stringify(a)?.slice(0, 300)} got ${JSON.stringify(b)?.slice(0, 300)}`;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
