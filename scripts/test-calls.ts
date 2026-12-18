// Regression tests for the call engine (audit findings), without phones.
//   npm run test:calls
// Real route handlers, in-memory Upstash emulator and fake Twilio from
// scripts/harness.ts. Claude is never called: rules decide.

import {
  BASE,
  callStatus,
  check,
  CONF,
  count,
  failNext,
  failed,
  fakeScheduler,
  fakeTwilio,
  finish,
  qstashRequest,
  requests,
  scheduled,
  sid,
  store,
  sleep,
  start,
  TEST_ENV,
  took,
  twilioPost,
} from "./harness";

async function main() {
  await start();
  const { setTwilioClientForTests } = await import("../lib/twilio");
  setTwilioClientForTests(fakeTwilio);
  const incoming = await import("../app/api/voice/incoming/route");
  const status = await import("../app/api/voice/status/route");
  const state = await import("../lib/state");
  const { analyzeCall } = await import("../lib/risk/engine");
  const twimlRoute = await import("../app/api/voice/twiml/[action]/route");
  const decisionRoute = await import("../app/api/decision/route");
  const deadlineRoute = await import("../app/api/internal/deadline/route");
  const operatorRoute = await import("../app/api/operator/action/route");
  const callsRoute = await import("../app/api/calls/[id]/route");
  const cleanupRoute = await import("../app/api/internal/cleanup/route");
  const transcriptionRoute = await import("../app/api/transcription/route");
  const { decide, enforceDeadline } = await import("../lib/decision");
  const { operatorAction } = await import("../lib/calls");
  const { setSchedulerForTests } = await import("../lib/scheduler");
  const { settleBackground } = await import("../lib/background");
  setSchedulerForTests(fakeScheduler);

  const twiml = (action: string, id: string, params: Record<string, string> = {}) =>
    twimlRoute
      .POST(twilioPost(`/api/voice/twiml/${action}?callId=${id}`, { CallSid: sid("CA", 0xfff), ...params }), {
        params: Promise.resolve({ action }),
      })
      .then((r) => r.text());
  const conf = (id: string, p: Record<string, string>) =>
    status.POST(twilioPost(`/api/voice/status?callId=${id}`, { ConferenceSid: CONF, ...p }));
  const caregiverPost = (token: string, action: string) =>
    decisionRoute.POST(new Request(`${BASE}/api/decision`, { method: "POST", body: JSON.stringify({ token, action }) }));
  const deliverDeadline = async (callId: string) => {
    const body = JSON.stringify({ callId });
    return deadlineRoute.POST(await qstashRequest("/api/internal/deadline", body));
  };

  let seq = 0;
  /** A fresh call with both phones in the conference. Returns the caller's SID (= call id). */
  async function connectedCall(): Promise<{ A: string; B: string }> {
    const A = sid("CA", ++seq);
    await incoming.POST(twilioPost("/api/voice/incoming", { CallSid: A, From: "+43699000000" }));
    await settleBackground();
    const B = (await state.getCall(A))!.protectedSid!;
    const conf = (p: Record<string, string>) =>
      status.POST(twilioPost(`/api/voice/status?callId=${A}`, { ConferenceSid: CONF, ...p }));
    await conf({ StatusCallbackEvent: "participant-join", CallSid: A, ParticipantLabel: "caller" });
    await conf({ StatusCallbackEvent: "conference-start" });
    await conf({ StatusCallbackEvent: "participant-join", CallSid: B, ParticipantLabel: "protected" });
    return { A, B };
  }

  const SCAM = "This is the bank. Move your money to a safe account and read me the code we just sent.";
  /** Drive the call to HIGH with a phrase the rules alone score HIGH. */
  async function goHigh(A: string) {
    await analyzeCall(A, await state.addPhrase(A, SCAM));
  }
  const holdRe = (A: string) => new RegExp(`participants\\(${A}\\)\\.update .*"hold":true`);
  const smsFor = () => requests.filter((r) => r.startsWith("messages.create"));
  const hangupRe = (sid: string) => new RegExp(`calls\\(${sid}\\)\\.update \\{"status":"completed"\\}`);
  const unholdRe = (A: string) => new RegExp(`participants\\(${A}\\)\\.update \\{"hold":false\\}`);

  /** HIGH, hold confirmed by Twilio, B heard the warning and waits: the caregiver can decide. */
  async function pausedCall(): Promise<{ A: string; B: string; token: string }> {
    const { A, B } = await connectedCall();
    await goHigh(A);
    await conf(A, { StatusCallbackEvent: "participant-hold", CallSid: A, ParticipantLabel: "caller" });
    await twiml("warn", A);
    await twiml("wait", A);
    return { A, B, token: (await state.getCall(A))!.token! };
  }
  const expire = (A: string) => state.updateCall(A, { deadlineAt: Date.now() - 1 });

  // ---- P0-1: risk throttle never drops a final phrase ----
  console.log("P0-1 throttle window");
  {
    const { A } = await connectedCall();
    const first = await state.addPhrase(A, "Hello, this is your bank calling.");
    await analyzeCall(A, first); // fast: rules only, leaves a 2 s window behind
    check((await state.getCall(A))?.risk?.level !== "HIGH", "first phrase scored, not HIGH");

    await sleep(1000); // inside the 2 s window of the first run
    const second = await state.addPhrase(A, "Move your money to a safe account and read me the code we just sent.");
    const t0 = Date.now();
    await analyzeCall(A, second);
    const call = await state.getCall(A);
    check(call?.risk?.level === "HIGH", "phrase 1 s after a fast analysis gets scored", call?.risk);
    check(Date.now() - t0 >= 800, "it waited for the 2 s window instead of skipping");
    check((await state.analysedIndex(A)) >= second, "analysed index caught up");
    check(took(new RegExp(`participants\\(${A}\\)\\.update .*"hold":true`)), "HIGH acted on");
  }
  {
    // Two runs started together for two phrases: both phrases end up scored.
    const { A } = await connectedCall();
    const i1 = await state.addPhrase(A, "Good afternoon.");
    const p1 = analyzeCall(A, i1);
    const i2 = await state.addPhrase(A, "Install AnyDesk and tell me the PIN, right now.");
    await Promise.all([p1, analyzeCall(A, i2)]);
    check((await state.analysedIndex(A)) >= i2, "parallel runs: the later phrase is scored too");
  }

  // ---- P0-2: a failed auto-hold is retried and the caregiver is told regardless ----
  console.log("P0-2 hold failure -> SMS + retry");
  {
    const { A } = await connectedCall();
    failNext(holdRe(A), 1);
    const sms = smsFor().length;
    await goHigh(A);
    check(failed.some((r) => holdRe(A).test(r)) && count(holdRe(A)) === 1, "hold failed once, retry succeeded");
    // A7 (re-audit): the SMS with the link follows Twilio's confirmation of the hold.
    await conf(A, { StatusCallbackEvent: "participant-hold", CallSid: A, ParticipantLabel: "caller" });
    const text = smsFor().slice(sms).join("\n");
    check(/The call is paused\. Decide: https:\/\/pallas\.example\/d\//.test(text), "normal SMS with the decision link", text);
    check(!!(await state.getCall(A))?.deadlineAt, "deadline set after the retried hold");
  }
  {
    const { A } = await connectedCall();
    failNext(holdRe(A), 2);
    const sms = smsFor().length;
    await goHigh(A);
    const call = await state.getCall(A);
    check(count(holdRe(A)) === 0, "hold failed twice");
    const text = smsFor().slice(sms).join("\n");
    check(/We could not pause the call\. Please call Maria now\./.test(text) && !text.includes("/d/"), "SMS sent anyway, without a link", text);
    check(call?.holdFailed === true && /auto hold/.test(call?.lastError ?? ""), "failure visible to the operator", call?.lastError);
    check(!call?.deadlineAt, "no timeout for a call that is not paused");
  }

  // ---- P0-3: reliable caregiver timeout ----
  console.log("P0-3 caregiver timeout");
  {
    const before = scheduled.length;
    const { A } = await pausedCall();
    const job = scheduled.slice(before).find((j) => (j.body as { callId?: string }).callId === A);
    check(job?.url === `${BASE}/api/internal/deadline` && job.delay >= 90 && job.delay <= 92, "QStash job scheduled for the deadline", job);

    let res = await deliverDeadline(A);
    check(res.status === 200 && !(await state.getCall(A))?.decision, "early delivery: nothing ended, checked again later");
    check(scheduled.filter((j) => (j.body as { callId?: string }).callId === A).length === 2, "early delivery reschedules");

    await expire(A);
    res = await deliverDeadline(A);
    const d = (await state.getCall(A))?.decision;
    check(res.status === 200 && d?.by === "timeout" && d.action === "end", "QStash delivery ends the call", d);
    check(took(hangupRe(A)), "caller hung up by the durable job");

    const body = JSON.stringify({ callId: A });
    const unsigned = await deadlineRoute.POST(new Request(`${BASE}/api/internal/deadline`, { method: "POST", body }));
    check(unsigned.status === 403, "unsigned deadline request: 403");
    const wrongKey = await deadlineRoute.POST(await qstashRequest("/api/internal/deadline", body, { key: "not-the-key" }));
    check(wrongKey.status === 403, "deadline request signed with another key: 403");
    const otherUrl = await deadlineRoute.POST(
      await qstashRequest("/api/internal/deadline", body, { url: `${BASE}/api/somewhere-else` }),
    );
    check(otherUrl.status === 403, "signature for another URL: 403");
    const nextKey = await deadlineRoute.POST(
      await qstashRequest("/api/internal/deadline", body, { key: TEST_ENV.QSTASH_NEXT_SIGNING_KEY }),
    );
    check(nextKey.status === 200, "signed with the next key (rotation): accepted");
  }
  {
    // Caregiver decision fails -> the timeout still fires.
    const { A, token } = await pausedCall();
    failNext(unholdRe(A), 1);
    const res = await caregiverPost(token, "reconnect");
    check(res.status === 502 && (await state.getCall(A))?.decision?.status === "failed", "caregiver Reconnect failed");
    await expire(A);
    await twiml("wait-loop", A);
    await settleBackground(); // A4 (re-audit): the loop ends the call after its TwiML answer, not inside it
    const d = (await state.getCall(A))?.decision;
    check(d?.by === "timeout" && d.status !== "failed" && took(hangupRe(A)), "decision failure -> timeout still fires", d);
  }
  {
    // Operator Reconnect while the deadline runs resolves it.
    const { A, token } = await pausedCall();
    await operatorAction(A, "reconnect");
    let call = await state.getCall(A);
    check(call?.decision?.by === "operator" && call.decision.action === "reconnect", "operator Reconnect recorded as the decision", call?.decision);
    await expire(A);
    await twiml("wait-loop", A);
    await deliverDeadline(A);
    call = await state.getCall(A);
    check(!took(hangupRe(A)) && call?.decision?.by === "operator", "operator Reconnect -> no timeout");
    check((await caregiverPost(token, "end")).status === 409, "caregiver can no longer decide after the operator");
  }
  {
    // Operator End while the deadline runs: recorded too, ends everything.
    const { A } = await pausedCall();
    await operatorAction(A, "end");
    const d = (await state.getCall(A))?.decision;
    check(d?.by === "operator" && d.action === "end" && took(hangupRe(A)), "operator End recorded as the decision", d);
  }
  {
    // Caregiver decision and timeout at the same moment: exactly one Twilio action.
    const { A } = await pausedCall();
    await expire(A);
    const call = (await state.getCall(A))!;
    const before = requests.length;
    const [r1] = await Promise.all([decide(A, "reconnect", "caregiver"), enforceDeadline(call)]);
    const after = requests.slice(before);
    const unholds = after.filter((r) => unholdRe(A).test(r)).length;
    const hangups = after.filter((r) => hangupRe(A).test(r)).length;
    check(unholds + (hangups > 0 ? 1 : 0) === 1, "decision vs timeout race: exactly one Twilio action", after);
    check(r1.ok ? unholds === 1 : hangups > 0, "the winner's action is the one sent");
  }
  {
    // Timeout only ends a caller who is actually on hold.
    const { A } = await connectedCall();
    await state.updateCall(A, { deadlineAt: Date.now() - 1 });
    await enforceDeadline((await state.getCall(A))!);
    check(!(await state.getCall(A))?.decision && !took(hangupRe(A)), "no timeout while the caller is not held");
  }
  {
    // Ending A does not depend on B's redirect.
    const { A, B } = await pausedCall();
    await expire(A);
    failNext(new RegExp(`calls\\(${B}\\)\\.update .*ended-timeout`), 3); // every retry fails
    await deliverDeadline(A);
    const call = await state.getCall(A);
    check(took(hangupRe(A)) && callStatus.get(A) === "completed", "B redirect failed, caller ended anyway");
    check(/redirect to ended-timeout/.test(call?.lastError ?? ""), "failed redirect recorded", call?.lastError);
  }
  {
    // A's hang-up is retried until Twilio confirms it.
    const { A } = await pausedCall();
    await expire(A);
    failNext(hangupRe(A), 1);
    await deliverDeadline(A);
    check(callStatus.get(A) === "completed" && (await state.getCall(A))?.decision?.status === "sent", "hang-up retried until confirmed");

    const { A: A2 } = await pausedCall();
    await expire(A2);
    failNext(new RegExp(`calls\\(${A2}\\)\\.(update|fetch)`), 20);
    const res = await deliverDeadline(A2);
    check(res.status === 503 && (await state.getCall(A2))?.decision?.status === "failed", "unconfirmed hang-up -> 503, QStash retries");
  }

  // ---- P0-5: no decision before the pause is real ----
  console.log("P0-5 decisions check the phase");
  const operatorPost = (callId: string, action: string) =>
    operatorRoute.POST(new Request(`${BASE}/api/operator/action`, { method: "POST", body: JSON.stringify({ callId, action }) }));
  {
    const { A } = await connectedCall();
    await goHigh(A); // hold requested, Twilio has not confirmed it yet
    // A7 (re-audit): no decision link exists before the hold is confirmed; the decision API refuses too.
    check(!(await state.getCall(A))?.token, "no decision link before the hold is confirmed");
    const early = await decide(A, "end", "caregiver");
    check(!early.ok && early.status === 409 && /not paused yet/.test(early.error), "caregiver End before hold confirmed: 409", early);
    check(!took(hangupRe(A)) && !(await state.getCall(A))?.decision, "nothing sent to Twilio, no decision stored");

    await conf(A, { StatusCallbackEvent: "participant-hold", CallSid: A, ParticipantLabel: "caller" });
    const token = (await state.getCall(A))!.token!;
    let res = await caregiverPost(token, "end");
    check(res.status === 409, "hold confirmed but B not yet at the warning: still 409");

    await twiml("warn", A);
    res = await caregiverPost(token, "end");
    const body = (await res.json()) as { error?: string; call?: { ready?: boolean } };
    check(res.status === 200 && took(hangupRe(A)), "after the pause is real the same decision works", body);
  }
  {
    const { A } = await connectedCall();
    let res = await operatorPost(A, "reconnect");
    check(res.status === 409 && /Nothing to reconnect/.test(((await res.json()) as { error: string }).error), "operator Reconnect on a live call: 409, not a silent success");
    check(!(await state.getCall(A))?.pending, "no pending action left behind");
    res = await operatorPost(A, "warn");
    check(res.status === 409, "operator Warn before Hold: 409");
    res = await operatorPost(A, "hold");
    check(res.status === 200, "operator Hold accepted");
    await conf(A, { StatusCallbackEvent: "participant-hold", CallSid: A, ParticipantLabel: "caller" });
    res = await operatorPost(A, "hold");
    check(res.status === 409, "second Hold on a held caller: 409");
    res = await operatorPost(sid("CA", 0xdead), "end");
    check(res.status === 404, "unknown call: 404");
  }

  // ---- P0-6: grandma never hears silence ----
  console.log("P0-6 no silence for the protected person");
  const redirectRe = (B: string, action: string) => new RegExp(`calls\\(${B}\\)\\.update .*twiml/${action}\\?`);
  {
    // Manual hold (no HIGH): B leaves the empty conference for "please stay on the line".
    const { A, B } = await connectedCall();
    await operatorAction(A, "hold");
    await conf(A, { StatusCallbackEvent: "participant-hold", CallSid: A, ParticipantLabel: "caller" });
    check(took(redirectRe(B, "hold-please")), "confirmed manual hold moves B to 'please hold'");
    const please = await twiml("hold-please", A);
    check(/Please stay on the line/.test(please) && please.includes("hold-loop"), "B hears a note, then the hold loop", please);
    check((await state.getCall(A))?.protected === "on_hold", "B status: on_hold");
    const loop = await twiml("hold-loop", A);
    check(loop.includes("wait-music.mp3") && loop.includes("hold-loop"), "hold loop plays music and repeats");
    await operatorAction(A, "reconnect");
    check(took(redirectRe(B, "join")), "Reconnect brings B back from the hold loop");
  }
  {
    // A failed warn redirect is retried.
    const { A, B } = await connectedCall();
    await goHigh(A);
    failNext(redirectRe(B, "warn"), 1);
    await conf(A, { StatusCallbackEvent: "participant-hold", CallSid: A, ParticipantLabel: "caller" });
    check(failed.some((r) => redirectRe(B, "warn").test(r)) && took(redirectRe(B, "warn")), "failed warn redirect retried");
  }
  {
    const { A, B } = await connectedCall();
    await goHigh(A);
    failNext(redirectRe(B, "warn"), 3);
    await conf(A, { StatusCallbackEvent: "participant-hold", CallSid: A, ParticipantLabel: "caller" });
    const call = await state.getCall(A);
    check(!took(redirectRe(B, "warn")) && /warn/.test(call?.lastError ?? ""), "warn failing 3 times is recorded in lastError", call?.lastError);
  }
  {
    // B answers after the caller already hung up.
    const A = sid("CA", ++seq);
    await incoming.POST(twilioPost("/api/voice/incoming", { CallSid: A, From: "+43699000000" }));
    await settleBackground();
    await conf(A, { StatusCallbackEvent: "participant-join", CallSid: A, ParticipantLabel: "caller" });
    await conf(A, { StatusCallbackEvent: "participant-leave", CallSid: A, ParticipantLabel: "caller" });
    const join = await twiml("join", A);
    check(/The caller has hung up/.test(join) && join.includes("<Hangup/>") && !join.includes("<Conference"), "join after caller left: callerLeft + <Hangup/>", join);
  }
  {
    // Caller hangs up while B waits; the redirect to "caller-left" fails: the loop says it.
    const { A, B } = await pausedCall();
    failNext(redirectRe(B, "caller-left"), 3);
    await conf(A, { StatusCallbackEvent: "participant-leave", CallSid: A, ParticipantLabel: "caller" });
    check(/caller-left/.test((await state.getCall(A))?.lastError ?? ""), "failed caller-left redirect recorded");
    const loop = await twiml("wait-loop", A);
    check(/The caller has hung up/.test(loop) && loop.includes("<Hangup/>"), "waiting loop tells B the caller left", loop);
  }
  {
    // Caregiver ends the call but B's redirect fails: the loop delivers the ending.
    const { A, B, token } = await pausedCall();
    failNext(redirectRe(B, "ended"), 3);
    const res = await caregiverPost(token, "end");
    check(res.status === 200 && took(hangupRe(A)), "caller ended although B's redirect failed");
    const loop = await twiml("wait-loop", A);
    check(/We have ended the call/.test(loop) && loop.includes("<Hangup/>"), "waiting loop speaks the ending instead of silence", loop);
  }

  // ---- P0-7: a repeated incoming webhook never dials B twice ----
  console.log("P0-7 duplicate incoming webhook");
  {
    const A = sid("CA", ++seq);
    const dials = () => requests.filter((r) => r.startsWith("calls.create") && r.includes(`callId=${A}`)).length;
    const first = await (await incoming.POST(twilioPost("/api/voice/incoming", { CallSid: A, From: "+43699000000" }))).text();
    const replay = await (await incoming.POST(twilioPost("/api/voice/incoming", { CallSid: A, From: "+43699000000" }))).text();
    await settleBackground();
    check(dials() === 1, "duplicate incoming webhook -> one B call", dials());
    check(replay === first && first.includes(`call-${A}`), "replay returns the stored TwiML");

    const A2 = sid("CA", ++seq);
    const both = await Promise.all(
      [1, 2].map(() => incoming.POST(twilioPost("/api/voice/incoming", { CallSid: A2, From: "+43699000000" })).then((r) => r.text())),
    );
    await settleBackground();
    const dials2 = requests.filter((r) => r.startsWith("calls.create") && r.includes(`callId=${A2}`)).length;
    check(dials2 === 1, "two webhooks at the same time -> one B call", dials2);
    check(both.every((x) => x.includes(`call-${A2}`)), "both answers put the caller in the conference");
  }

  // ---- P0-8 (follow-up): async voicemail detection ----
  console.log("P0-8 voicemail (async AMD)");
  {
    const amd = (A: string, CallSid: string, AnsweredBy: string) =>
      status.POST(twilioPost(`/api/voice/status?callId=${A}&leg=amd`, { CallSid, AnsweredBy }));
    const A = sid("CA", ++seq);
    await incoming.POST(twilioPost("/api/voice/incoming", { CallSid: A, From: "+43699000000" }));
    await settleBackground();
    check(
      took(new RegExp(`calls\\.create .*callId=${A} amd=Enable async=true amdCallback=.*leg=amd`)),
      "B is dialed with async machine detection and its callback",
    );
    const B = (await state.getCall(A))!.protectedSid!;
    await conf(A, { StatusCallbackEvent: "participant-join", CallSid: A, ParticipantLabel: "caller" });
    const join = await twiml("join", A, { CallSid: B });
    check(join.includes("<Conference"), "B joins the conference immediately (no wait for detection)");
    await conf(A, { StatusCallbackEvent: "participant-join", CallSid: B, ParticipantLabel: "protected" });

    await amd(A, B, "machine_end_beep");
    check(took(new RegExp(`calls\\(${A}\\)\\.update .*twiml/unavailable`)), "machine: caller hears 'not available'");
    check(took(hangupRe(B)) && callStatus.get(B) === "completed", "machine: B's leg hung up");
    const hangupsA = count(hangupRe(A));
    await amd(A, B, "machine_end_beep"); // repeated callback
    await status.POST(twilioPost(`/api/voice/status?callId=${A}&leg=protected`, { CallSid: B, CallStatus: "completed" }));
    const call = await state.getCall(A);
    check(count(hangupRe(A)) === hangupsA, "the message to the caller is not cut off; repeat changes nothing");
    check(call?.ended === true && call.endReason === "voicemail", "call finished as voicemail", call?.endReason);
    check(
      (await twiml("join", A, { CallSid: B })).includes("<Hangup/>"),
      "a late join after the machine result hangs up instead of joining",
    );

    // Human, unknown, or a result for some other call: nothing happens.
    const { A: A2, B: B2 } = await connectedCall();
    const before = requests.length;
    await amd(A2, B2, "human");
    await amd(A2, B2, "unknown");
    await amd(A2, sid("CA", 0xbad), "machine_start");
    const c2 = await state.getCall(A2);
    check(requests.length === before && c2?.protected === "connected" && !c2.ended, "human / unknown / other call: B stays connected");
  }

  // ---- P1-9: atomic transitions, repeated and late Twilio callbacks ----
  console.log("P1-9 atomic state transitions");
  const warnRe = (B: string) => new RegExp(`calls\\(${B}\\)\\.update .*twiml/warn\\?`);
  const holdEvent = (A: string, seq?: number) =>
    conf(A, { StatusCallbackEvent: "participant-hold", CallSid: A, ParticipantLabel: "caller", ...(seq !== undefined ? { SequenceNumber: String(seq) } : {}) });
  {
    // Same callback twice (same SequenceNumber): applied once, one warning.
    const { A, B } = await connectedCall();
    await goHigh(A);
    await holdEvent(A, 7);
    await holdEvent(A, 7);
    check(count(warnRe(B)) === 1, "duplicate hold callback -> one warning", count(warnRe(B)));
  }
  {
    // Same callback twice at the same moment, without a SequenceNumber: still one warning.
    const { A, B } = await connectedCall();
    await goHigh(A);
    await Promise.all([holdEvent(A), holdEvent(A)]);
    check(count(warnRe(B)) === 1, "parallel duplicate hold callbacks -> one warning (one-shot warnAfterHold)", count(warnRe(B)));
  }
  {
    // Out of order: unhold (#11) arrives before the hold (#10) it follows.
    const { A, B } = await connectedCall();
    await operatorAction(A, "hold");
    await conf(A, { StatusCallbackEvent: "participant-unhold", CallSid: A, ParticipantLabel: "caller", SequenceNumber: "11" });
    await holdEvent(A, 10);
    const call = await state.getCall(A);
    check(call?.caller === "connected", "late hold callback ignored: caller stays connected", call?.caller);
    check(!took(redirectRe(B, "hold-please")), "late callback triggers nothing");
  }
  {
    // B's call status out of order: "ringing" after "completed".
    const { A, B } = await connectedCall();
    const bStatus = (CallStatus: string, SequenceNumber: string) =>
      status.POST(twilioPost(`/api/voice/status?callId=${A}&leg=protected`, { CallSid: B, CallStatus, SequenceNumber }));
    await bStatus("completed", "3");
    await bStatus("ringing", "1");
    check((await state.getCall(A))?.protected === "ended", "late 'ringing' after 'completed' ignored");
    const hangups = count(hangupRe(A));
    await bStatus("completed", "3");
    check(count(hangupRe(A)) === hangups, "repeated 'completed' does not hang up again");
  }
  {
    // Events after the call ended change nothing and trigger nothing.
    const { A, B } = await connectedCall();
    await conf(A, { StatusCallbackEvent: "participant-leave", CallSid: A, ParticipantLabel: "caller" });
    check((await state.getCall(A))?.ended === true, "call ended when the caller left");
    const before = requests.length;
    await holdEvent(A);
    await conf(A, { StatusCallbackEvent: "participant-join", CallSid: B, ParticipantLabel: "protected" });
    const call = await state.getCall(A);
    check(requests.length === before && call?.caller === "ended", "events after the end: no Twilio request, no state change");
    await transcriptionRoute.POST(
      twilioPost(`/api/transcription?callId=${A}`, {
        TranscriptionEvent: "transcription-content",
        TranscriptionData: JSON.stringify({ transcript: "Read me the code." }),
        Final: "true",
      }),
    );
    check((await state.getPhrases(A)).length === 0, "transcription after the end is ignored");
  }
  {
    // Operator Hold and the engine's HIGH hold at the same moment: one Twilio hold, warning not lost.
    const { A, B } = await connectedCall();
    await state.addPhrase(A, SCAM);
    await Promise.all([operatorAction(A, "hold").catch(() => undefined), analyzeCall(A)]);
    check(count(holdRe(A)) === 1, "operator + engine hold at once -> one Twilio hold", count(holdRe(A)));
    await holdEvent(A);
    check(count(warnRe(B)) === 1, "the engine's warning still follows the hold");
  }
  {
    // Compare-and-set: 20 writers at once, no update lost.
    const { A } = await connectedCall();
    await Promise.all(
      Array.from({ length: 20 }, () => state.transition(A, (c) => ({ endedAt: (c.endedAt ?? 0) + 1 }))),
    );
    check((await state.getCall(A))?.endedAt === 20, "20 parallel transitions, none lost", (await state.getCall(A))?.endedAt);
  }
  {
    // A pending action Twilio never confirmed expires.
    const { A } = await connectedCall();
    await state.updateCall(A, { pending: { action: "hold", at: Date.now() - 30_000, by: "operator" } });
    const res = await callsRoute.GET(new Request(`${BASE}/api/calls/${A}`), { params: Promise.resolve({ id: A }) });
    const view = ((await res.json()) as { call: { pending?: unknown; lastError?: string } }).call;
    check(!view.pending && /did not confirm/.test(view.lastError ?? ""), "stale pending expires with an error", view.lastError);
    check((await operatorPost(A, "hold")).status === 200, "after expiry the operator can act again");
  }
  {
    // A confirmation that arrives before "sent" is not overwritten.
    const { A, token } = await pausedCall();
    const { claimDecision, settleDecision } = await import("../lib/calls");
    const claimed = await claimDecision(A, "end", "caregiver", () => null);
    if ("decision" in claimed) {
      await conf(A, { StatusCallbackEvent: "participant-leave", CallSid: A, ParticipantLabel: "caller" });
      await settleDecision(A, claimed.decision, "sent");
    }
    check((await state.getCall(A))?.decision?.status === "confirmed", "'sent' never overwrites 'confirmed'");
    check((await caregiverPost(token, "reconnect")).status === 409, "second decision still refused");
  }
  {
    // Repeated final transcription callback (same SequenceId): stored once.
    const { A } = await connectedCall();
    const final = () =>
      transcriptionRoute.POST(
        twilioPost(`/api/transcription?callId=${A}`, {
          TranscriptionEvent: "transcription-content",
          TranscriptionData: JSON.stringify({ transcript: "Hello there." }),
          Final: "true",
          SequenceId: "4",
        }),
      );
    await final();
    await final();
    await (await import("../lib/background")).settleBackground();
    check((await state.getPhrases(A)).length === 1, "duplicate transcription callback stored once");
  }

  // ---- P1-10: cleanup counts only a confirmed final status ----
  console.log("P1-10 cleanup of both legs");
  const deliverCleanup = async (callId: string) =>
    cleanupRoute.POST(await qstashRequest("/api/internal/cleanup", JSON.stringify({ callId })));
  {
    const { A, B } = await connectedCall();
    const res = await operatorPost(A, "end");
    check(res.status === 200 && callStatus.get(A) === "completed" && callStatus.get(B) === "completed", "operator End: both legs confirmed over");
  }
  {
    const { A, B } = await connectedCall();
    failNext(new RegExp(`calls\\(${B}\\)\\.(update|fetch)`), 50);
    const res = await operatorPost(A, "end");
    const call = await state.getCall(A);
    check(res.status === 502, "operator End with a leg Twilio never confirms: 502, not success", res.status);
    check(/end: Maria/.test(call?.lastError ?? "") && !call?.pending, "failure recorded, pending cleared", call?.lastError);
  }
  {
    // Caller hangs up; B's call is still up in Twilio. The cleanup job closes it.
    const { A, B } = await connectedCall();
    callStatus.set(B, "in-progress");
    const jobs = scheduled.length;
    await conf(A, { StatusCallbackEvent: "participant-leave", CallSid: A, ParticipantLabel: "caller" });
    const job = scheduled.slice(jobs).find((j) => j.url.endsWith("/api/internal/cleanup"));
    check(!!job && job.delay >= 30, "cleanup job scheduled ~30 s after the end", job);

    failNext(new RegExp(`calls\\(${B}\\)\\.(update|fetch)`), 50);
    let res = await deliverCleanup(A);
    check(res.status === 503 && !(await state.getCall(A))?.legsClosed, "leg not confirmed: 503, QStash retries");
    const { clearFailures } = await import("./harness");
    clearFailures();
    res = await deliverCleanup(A);
    check(res.status === 200 && callStatus.get(B) === "completed" && (await state.getCall(A))?.legsClosed === true, "retry: B hung up and confirmed, legsClosed");
    const unsigned = await cleanupRoute.POST(new Request(`${BASE}/api/internal/cleanup`, { method: "POST", body: JSON.stringify({ callId: A }) }));
    check(unsigned.status === 403, "unsigned cleanup request: 403");
  }
  {
    // Second path: the operator page's poll reconciles an old ended call.
    const { A, B } = await connectedCall();
    callStatus.set(B, "in-progress");
    await state.updateCall(A, { ended: true, endedAt: Date.now() - 60_000 });
    await callsRoute.GET(new Request(`${BASE}/api/calls/${A}`), { params: Promise.resolve({ id: A }) });
    check(callStatus.get(B) === "completed" && (await state.getCall(A))?.legsClosed === true, "poll reconciles legs of an ended call");
  }
  {
    // A call Twilio no longer knows (404) is over.
    const { A, B } = await connectedCall();
    const gone = { message: "The requested resource was not found", code: 20404, status: 404 };
    failNext(new RegExp(`calls\\(${B}\\)\\.(update|fetch)`), 2, gone);
    await state.updateCall(A, { ended: true, endedAt: Date.now() - 60_000 });
    check((await deliverCleanup(A)).status === 200, "404 from Twilio counts as a closed leg");
  }

  // ---- P1-11: the incoming webhook answers fast, every I/O is bounded ----
  console.log("P1-11 fast incoming webhook");
  {
    const { setTwilioDelay, setRedisMode } = await import("./harness");
    const A = sid("CA", ++seq);
    setTwilioDelay(1500); // Twilio REST is slow today
    const t0 = Date.now();
    const res = await incoming.POST(twilioPost("/api/voice/incoming", { CallSid: A, From: "+43699000000" }));
    const ms = Date.now() - t0;
    const xml = await res.text();
    check(ms < 800 && xml.includes(`call-${A}`), `caller's TwiML returned before B is dialed (${ms} ms)`);
    await settleBackground();
    setTwilioDelay(0);
    check(took(new RegExp(`calls\\.create .*callId=${A}`)), "B dialed after the response");

    // Dialing B fails after the response: A hears "not available" instead of endless ringing.
    const A2 = sid("CA", ++seq);
    failNext(new RegExp(`calls\\.create .*callId=${A2}`), 1);
    await incoming.POST(twilioPost("/api/voice/incoming", { CallSid: A2, From: "+43699000000" }));
    await settleBackground();
    check(took(new RegExp(`calls\\(${A2}\\)\\.update .*twiml/unavailable`)), "failed dial: caller redirected to 'not available'");
    check(/dial B/.test((await state.getCall(A2))?.lastError ?? ""), "failed dial recorded");

    // Upstash down (errors): the caller is put straight through to B, unprotected.
    setRedisMode("error");
    let t1 = Date.now();
    const down = await (await incoming.POST(twilioPost("/api/voice/incoming", { CallSid: sid("CA", ++seq), From: "+43699000000" }))).text();
    check(down.includes("<Dial") && down.includes("+43660000001") && !down.includes("<Conference"), `Redis erroring: direct dial to B (${Date.now() - t1} ms)`, down);

    // Upstash hangs: bounded by the timeout, same fallback.
    setRedisMode("hang");
    t1 = Date.now();
    const hung = await (await incoming.POST(twilioPost("/api/voice/incoming", { CallSid: sid("CA", ++seq), From: "+43699000000" }))).text();
    const hungMs = Date.now() - t1;
    setRedisMode("ok");
    check(hung.includes("+43660000001") && hungMs < 5000, `Redis hanging: answered in ${hungMs} ms with a direct dial`);
  }

  // ---- P1-12: "Talk to Mom" tracks the caregiver's own phone ----
  console.log("P1-12 Talk to Mom");
  const caregiverStatus = (A: string, CallStatus: string, SequenceNumber: string) =>
    status.POST(twilioPost(`/api/voice/status?callId=${A}&leg=caregiver`, { CallSid: sid("CA", 0xc0), CallStatus, SequenceNumber }));
  const viewOf = async (token: string) =>
    ((await (await decisionRoute.POST(new Request(`${BASE}/api/decision`, { method: "POST", body: JSON.stringify({ token }) }))).json()) as {
      call: { caregiverLeg: string | null };
    }).call;
  {
    const { A, B, token } = await pausedCall();
    check((await caregiverPost(token, "talk")).status === 200 && took(redirectRe(B, "caregiver")), "Talk: B redirected to the caregiver dial");
    await conf(A, { StatusCallbackEvent: "participant-leave", CallSid: A, ParticipantLabel: "caller" });
    const xml = await twiml("caregiver", A);
    check(xml.includes("<Dial") && xml.includes("twiml/caregiver-done") && /<Number[^>]*leg=caregiver/.test(xml), "caregiver dial reports its result and C's status", xml);
    let call = await state.getCall(A);
    check(call?.protected === "calling_caregiver" && call.caregiverLeg === "ringing", "not 'connected' before C answers", call?.protected);
    check(call?.ended !== true, "the call is not over while B calls C");

    await caregiverStatus(A, "in-progress", "2");
    call = await state.getCall(A);
    check(call?.protected === "with_caregiver" && call.caregiverLeg === "connected", "C answered -> connected");
    check((await viewOf(token)).caregiverLeg === "connected", "decision page sees the caregiver connected");

    const hangupsA = count(hangupRe(A));
    await caregiverStatus(A, "completed", "3");
    call = await state.getCall(A);
    check(call?.caregiverLeg === "ended" && count(hangupRe(A)) === hangupsA && !call.ended, "C hanging up does not count as B's call ending");
    const done = await twiml("caregiver-done", A, { DialCallStatus: "completed" });
    check(done.includes("<Hangup/>") && !/could not reach/i.test(done), "after the talk B's call ends quietly");
  }
  {
    const { A, token } = await pausedCall();
    await caregiverPost(token, "talk");
    await conf(A, { StatusCallbackEvent: "participant-leave", CallSid: A, ParticipantLabel: "caller" });
    await twiml("caregiver", A);
    const busy = await twiml("caregiver-done", A, { DialCallStatus: "busy" });
    check(/could not reach Anna/.test(busy) && busy.includes("<Hangup/>"), "C busy: B hears 'could not reach', then goodbye", busy);
    check((await viewOf(token)).caregiverLeg === "busy", "C busy shown on the decision page");
  }
  {
    const { A, token } = await pausedCall();
    await caregiverPost(token, "talk");
    await twiml("caregiver", A);
    await twiml("caregiver-done", A, { DialCallStatus: "no-answer" });
    check((await state.getCall(A))?.caregiverLeg === "no-answer", "C no answer recorded");
  }

  // ---- P1-13: privacy ----
  console.log("P1-13 privacy");
  {
    const { maskPhones, errorCode } = await import("../lib/redact");
    check(maskPhones("Incoming call from +43 699 111 222") === "Incoming call from +43•••22", "phone numbers masked", maskPhones("Incoming call from +43 699 111 222"));
    check(maskPhones("call CA1234567890abcdef at 18:12:01, 120000 ms") === "call CA1234567890abcdef at 18:12:01, 120000 ms", "SIDs, times and durations untouched");
    check(errorCode({ message: "Unable to create record: +43660000001 is unreachable", code: 21217, status: 400 }) === "code 21217", "provider error reduced to its code");

    // Capture everything the app prints while a HIGH call runs with failures.
    const printed: string[] = [];
    const orig = { log: console.log, warn: console.warn, error: console.error };
    const grab = (...a: unknown[]) => printed.push(a.map(String).join(" "));
    console.log = console.warn = console.error = grab;
    let A = "";
    try {
      const c = await connectedCall();
      A = c.A;
      failNext(redirectRe(c.B, "warn"), 1, { message: "Secret provider detail for +43660000001", code: 21220, status: 400 });
      await goHigh(A);
      await holdEvent(A);
    } finally {
      Object.assign(console, orig);
    }
    const out = printed.join("\n");
    check(printed.length > 0 && !/\+43\d{6,}/.test(out.replace(/\s/g, "")), "console: no full phone number", out.match(/\+43[\d ]{6,}/)?.[0]);
    check(!out.includes("Secret provider detail") && out.includes("code 21220"), "console: provider error as a code only");
    const events = await state.getLog(A);
    check(events.some((e) => e.includes("Secret provider detail")), "operator event log keeps the detail");

    const sms = smsFor().at(-1) ?? "";
    check(
      sms.includes("The caller asks to move or hand over money and asks for codes or passwords. The call is paused."),
      "SMS uses fixed category labels",
      sms,
    );
    const { smsText } = await import("../lib/sms");
    check(!smsText("https://x/d/t", []).includes("undefined") && /signs of a scam/.test(smsText("https://x/d/t", [])), "SMS without categories: generic text");

    const token = (await state.getCall(A))!.token!;
    const get = await decisionRoute.GET();
    check(get.status === 405, "decision GET (token in the URL) refused");
    const poll = await decisionRoute.POST(new Request(`${BASE}/api/decision`, { method: "POST", body: JSON.stringify({ token }) }));
    check(poll.status === 200, "caregiver page polls with the token in the body");
  }

  // ---- P1-14: input validation, Twilio signatures, startup config ----
  console.log("P1-14 input validation");
  {
    const twilioLib = (await import("twilio")).default;
    const { A } = await connectedCall();
    const routes: [string, (r: Request) => Promise<Response>][] = [
      ["/api/voice/incoming", (r) => incoming.POST(r)],
      [`/api/voice/status?callId=${A}`, (r) => status.POST(r)],
      [`/api/voice/twiml/wait-loop?callId=${A}`, (r) => twimlRoute.POST(r, { params: Promise.resolve({ action: "wait-loop" }) })],
      [`/api/transcription?callId=${A}`, (r) => transcriptionRoute.POST(r)],
    ];
    const params = { CallSid: A, From: "+43699000000", TranscriptionEvent: "transcription-started" };
    delete process.env.SKIP_TWILIO_SIGNATURE; // real signature checks from here
    try {
      for (const [path, call] of routes) {
        const name = path.split("?")[0];
        const none = await call(twilioPost(path, params));
        const wrong = await call(twilioPost(path, params, { "x-twilio-signature": "bm90IGEgc2lnbmF0dXJl" }));
        const good = twilioLib.getExpectedTwilioSignature(TEST_ENV.TWILIO_AUTH_TOKEN, `${BASE}${path}`, params);
        const signed = await call(twilioPost(path, params, { "x-twilio-signature": good }));
        check(none.status === 403 && wrong.status === 403, `${name}: 403 without or with a wrong signature`);
        check(signed.status !== 403 && signed.status < 500, `${name}: accepted with Twilio's signature (${signed.status})`);
      }
      const badSid = { ...params, CallSid: "CA' OR 1=1" };
      const sig = twilioLib.getExpectedTwilioSignature(TEST_ENV.TWILIO_AUTH_TOKEN, `${BASE}/api/voice/incoming`, badSid);
      const res = await incoming.POST(twilioPost("/api/voice/incoming", badSid, { "x-twilio-signature": sig }));
      check(res.status === 400, "signed but malformed CallSid: 400");
    } finally {
      process.env.SKIP_TWILIO_SIGNATURE = "1";
    }

    const notForm = await status.POST(
      new Request(`${BASE}/api/voice/status?callId=${A}`, { method: "POST", body: "{not a form", headers: { "content-type": "multipart/form-data; boundary=x" } }),
    );
    check(notForm.status === 400, "body that is not a form: 400", notForm.status);
    const badCallId = await status.POST(twilioPost("/api/voice/status?callId=../../etc", { CallSid: A }));
    check(badCallId.status === 400, "malformed callId in the webhook URL: 400");
    const badTwiml = await twimlRoute.POST(twilioPost("/api/voice/twiml/join?callId=nope", {}), { params: Promise.resolve({ action: "join" }) });
    check(badTwiml.status === 400, "TwiML route with a malformed callId: 400");
    const proto = await twimlRoute.POST(twilioPost(`/api/voice/twiml/constructor?callId=${A}`, {}), { params: Promise.resolve({ action: "constructor" }) });
    check(proto.status === 404, "TwiML route ignores inherited names (constructor): 404");

    const post = (url: string, body: string) => new Request(`${BASE}${url}`, { method: "POST", body });
    check((await decisionRoute.POST(post("/api/decision", "not json"))).status === 400, "decision: not JSON -> 400");
    check((await decisionRoute.POST(post("/api/decision", JSON.stringify({ token: "../x" })))).status === 400, "decision: malformed token -> 400");
    check((await decisionRoute.POST(post("/api/decision", JSON.stringify({ token: "A".repeat(22) })))).status === 404, "decision: unknown token -> 404");
    check((await decisionRoute.POST(post("/api/decision", JSON.stringify([1, 2])))).status === 400, "decision: JSON that is not an object -> 400");
    check((await operatorRoute.POST(post("/api/operator/action", "{"))).status === 400, "operator: not JSON -> 400");
    check((await operatorRoute.POST(post("/api/operator/action", JSON.stringify({ callId: "x", action: "end" })))).status === 400, "operator: malformed callId -> 400");
    const callsBad = await callsRoute.GET(new Request(`${BASE}/api/calls/abc`), { params: Promise.resolve({ id: "abc" }) });
    check(callsBad.status === 400, "calls/[id]: malformed id -> 400");
    const deadlineBad = await deadlineRoute.POST(await qstashRequest("/api/internal/deadline", JSON.stringify({ callId: "x" })));
    check(deadlineBad.status === 400, "internal deadline: signed but malformed callId -> 400");
  }
  {
    const { configProblems, baseUrlProblem } = await import("../lib/env");
    const { register } = await import("../instrumentation");
    check(baseUrlProblem(undefined)?.includes("PUBLIC_BASE_URL is not set") === true, "missing PUBLIC_BASE_URL is named");
    check(!!baseUrlProblem("pallas.example") && !!baseUrlProblem("http://pallas.example") && !!baseUrlProblem("https://x.example/api"), "malformed PUBLIC_BASE_URL rejected");
    check(baseUrlProblem("https://pallas.example/") === null && baseUrlProblem("http://localhost:3000") === null, "valid PUBLIC_BASE_URL accepted");
    const saved = process.env.PUBLIC_BASE_URL;
    delete process.env.PUBLIC_BASE_URL;
    let startup = "";
    const orig = console.error;
    console.error = () => undefined;
    try {
      await register();
    } catch (e) {
      startup = String(e);
    } finally {
      console.error = orig;
      process.env.PUBLIC_BASE_URL = saved;
    }
    check(/Pallas is not configured[\s\S]*PUBLIC_BASE_URL is not set/.test(startup), "server start fails with a clear message", startup);
    check(configProblems().length === 0, "test configuration passes the startup check");
  }

  // ---- P2-18: pages ignore stale poll responses ----
  console.log("P2-18 stale poll responses");
  {
    const { acceptResponse, newGate, takeTicket } = await import("../lib/poll");
    const A = "CAa";
    // Two polls; the later one answers first.
    let g = newGate();
    const p1 = takeTicket(g);
    const p2 = takeTicket(g);
    check(acceptResponse(g, p2, { id: A, v: 4 }, { id: A, v: 5 }), "newer poll applied");
    check(!acceptResponse(g, p1, { id: A, v: 5 }, { id: A, v: 4 }), "older poll answering late is dropped");
    // Button answer (v7) overtaken by a poll that read before the change (v6).
    g = newGate();
    const act = takeTicket(g);
    const poll = takeTicket(g);
    check(acceptResponse(g, poll, { id: A, v: 5 }, { id: A, v: 6 }), "poll applied");
    check(acceptResponse(g, act, { id: A, v: 6 }, { id: A, v: 7 }), "button answer with a newer version still wins");
    check(!acceptResponse(g, takeTicket(g) - 3, { id: A, v: 7 }, { id: A, v: 6 }), "older version never replaces a newer one");
    // Equal version: request order decides; a new call replaces by request order.
    g = newGate();
    const e1 = takeTicket(g);
    const e2 = takeTicket(g);
    check(acceptResponse(g, e2, { id: A, v: 3 }, { id: A, v: 3 }) && !acceptResponse(g, e1, { id: A, v: 3 }, { id: A, v: 3 }), "same version: later request wins");
    check(acceptResponse(g, takeTicket(g), { id: A, v: 9 }, { id: "CAb", v: 1 }), "a newer request for a new call is shown");

    // The server side: views carry the version, and it grows with every change.
    const { A: call, token } = await pausedCall();
    const view = async () =>
      ((await (await decisionRoute.POST(new Request(`${BASE}/api/decision`, { method: "POST", body: JSON.stringify({ token }) }))).json()) as {
        call: { v: number };
      }).call.v;
    const before = await view();
    await caregiverPost(token, "end");
    check((await view()) > before && before > 0, "caregiver view version grows with the call");
    const op = await callsRoute.GET(new Request(`${BASE}/api/calls/${call}`), { params: Promise.resolve({ id: call }) });
    check(typeof ((await op.json()) as { call: { v?: number } }).call.v === "number", "operator view carries the version");
  }

  // ---- P1-9 follow-up: contention over a real network (lock-queued transitions) ----
  console.log("P1-9 contention with network latency");
  {
    const { setRedisLatency } = await import("./harness");
    const bad = (r: Response) => r.status >= 500;
    const partial = (A: string, text: string) =>
      transcriptionRoute.POST(
        twilioPost(`/api/transcription?callId=${A}`, {
          TranscriptionEvent: "transcription-content",
          TranscriptionData: JSON.stringify({ transcript: text }),
          Final: "false",
        }),
      );

    // 20 writers on one call at a 60 ms (+/- 30 ms) round trip: failed 10 of 20 with the old retry loop.
    const { A } = await connectedCall();
    setRedisLatency(60, 30);
    const v0 = Number((await state.getCall(A))?.v ?? 0);
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => state.transition(A, (c) => ({ endedAt: Number(c.endedAt ?? 0) + 1 }))),
    );
    setRedisLatency(0);
    const call = await state.getCall(A);
    check(results.every((r) => r.status === "fulfilled"), "20 parallel transitions at 60 ms RTT: none fails", results.filter((r) => r.status === "rejected").length);
    check(Number(call?.endedAt) === 20 && Number(call?.v) === v0 + 20, "none lost, version +20");
    check(!store.alive(`lock:${A}:state`), "state lock released afterwards");

    // HIGH burst: engine (HIGH), duplicate status callback, operator Hold, partial transcript, caregiver - at once.
    {
      const { A, B } = await connectedCall();
      await state.addPhrase(A, SCAM);
      setRedisLatency(60, 30);
      const out = await Promise.allSettled([
        analyzeCall(A),
        conf(A, { StatusCallbackEvent: "participant-join", CallSid: B, ParticipantLabel: "protected", SequenceNumber: "50" }),
        operatorPost(A, "hold"),
        partial(A, "and read me the code"),
        decide(A, "end", "caregiver"),
      ]);
      setRedisLatency(0);
      const thrown = out.filter((r) => r.status === "rejected");
      const statuses = out.flatMap((r) => (r.status === "fulfilled" && r.value instanceof Response ? [r.value.status] : []));
      const c = await state.getCall(A);
      check(thrown.length === 0 && !statuses.some((x) => x >= 500), "HIGH burst of 5 writers: nothing throws, no 5xx", { thrown: thrown.length, statuses });
      check(!!c?.highAt && count(holdRe(A)) === 1 && c.warnAfterHold === true, "exactly one hold, the engine's warning kept", { holds: count(holdRe(A)), warn: c?.warnAfterHold });
      check(!/did not go through/.test(c?.lastError ?? ""), "no state change ran out of time", c?.lastError);
      await holdEvent(A);
      check(count(warnRe(B)) === 1, "after the hold: one warning");
    }

    // Decision burst on a paused call past its deadline, 3 rounds:
    // status callback + transcript + operator Reconnect + caregiver End + QStash deadline.
    for (let round = 1; round <= 3; round++) {
      const { A, token } = await pausedCall();
      await expire(A);
      const before = requests.length;
      setRedisLatency(60, 30);
      const out = await Promise.allSettled([
        holdEvent(A, 900 + round),
        partial(A, "hello?"),
        operatorPost(A, "reconnect"),
        caregiverPost(token, "end"),
        deliverDeadline(A),
      ]);
      setRedisLatency(0);
      const after = requests.slice(before);
      const c = await state.getCall(A);
      const responses = out.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
      const ended = after.some((r) => hangupRe(A).test(r));
      const unheld = after.some((r) => unholdRe(A).test(r));
      check(
        out.every((r) => r.status === "fulfilled") && !responses.some(bad),
        `decision burst ${round}: nothing throws, no 5xx`,
        responses.map((r) => r.status),
      );
      check(!!c?.decision && c.decision.status !== "failed" && ended !== unheld, `decision burst ${round}: one decision (${c?.decision?.by} ${c?.decision?.action}), one Twilio action`, {
        decision: c?.decision,
        ended,
        unheld,
      });
      check(!/did not go through/.test(c?.lastError ?? ""), `decision burst ${round}: no state change ran out of time`, c?.lastError);
    }
  }

  // ---- P1-9 follow-up: a state change that runs out of time is never silent ----
  console.log("P1-9 failed transitions are visible");
  {
    const { setForceConflict } = await import("./harness");
    const { setTransitionBudgetForTests } = state;
    const lastError = async (A: string) => (await state.getCall(A))?.lastError ?? "";
    const fresh = async () => {
      const c = await pausedCall();
      await expire(c.A);
      await state.updateCall(c.A, { lastError: null });
      return c;
    };
    setTransitionBudgetForTests(600);
    try {
      // Caregiver: 503 "try again", nothing sent to Twilio, lastError.
      {
        const { A, token } = await fresh();
        const before = requests.length;
        setForceConflict(true);
        const res = await caregiverPost(token, "end");
        setForceConflict(false);
        check(res.status === 503 && requests.length === before, "caregiver decision not recorded: 503, nothing sent to Twilio", res.status);
        check(/Decision end \(caregiver\): .*did not go through/.test(await lastError(A)), "caregiver failure in lastError", await lastError(A));
      }
      // Deadline: 503, so QStash retries; then it goes through.
      {
        const { A } = await fresh();
        setForceConflict(true);
        let res = await deliverDeadline(A);
        setForceConflict(false);
        check(res.status === 503 && /Decision end \(timeout\)/.test(await lastError(A)), "deadline not recorded: 503 (QStash retries) + lastError");
        res = await deliverDeadline(A);
        check(res.status === 200 && (await state.getCall(A))?.decision?.by === "timeout", "QStash retry: the timeout goes through");
      }
      // Operator: 5xx and lastError.
      {
        const { A } = await fresh();
        const before = requests.length;
        setForceConflict(true);
        const res = await operatorPost(A, "end");
        setForceConflict(false);
        check(res.status >= 500 && /Operator end: .*did not go through/.test(await lastError(A)), "operator action not recorded: 5xx + lastError", {
          status: res.status,
          lastError: await lastError(A),
        });
        check(requests.length === before, "operator: nothing sent to Twilio when the action was not recorded");
      }
      // Twilio status callback (never resent by Twilio): lastError.
      {
        const { A } = await fresh();
        setForceConflict(true);
        const res = await conf(A, { StatusCallbackEvent: "participant-unhold", CallSid: A, ParticipantLabel: "caller" });
        setForceConflict(false);
        check(res.status === 204 && /Twilio event participant-unhold/.test(await lastError(A)), "lost Twilio event shown in lastError");
      }
      // TwiML for B whose state write fails: still valid TwiML (no "application error" in Maria's ear), lastError.
      // hold-please must write (B: waiting -> on_hold).
      {
        const { A } = await fresh();
        setForceConflict(true);
        const xml = await twiml("hold-please", A);
        setForceConflict(false);
        check(/Please stay on the line/.test(xml) && xml.includes("hold-loop"), "TwiML still served when its state write fails", xml);
        check(/update B's state/.test(await lastError(A)), "TwiML state-write failure in lastError", await lastError(A));
      }

      // Engine HIGH: the failed round is recorded, the next round goes through.
      const { A: E } = await connectedCall();
      await state.addPhrase(E, SCAM);
      setForceConflict(true);
      setTimeout(() => setForceConflict(false), 900);
      await analyzeCall(E);
      const events = await state.getLog(E);
      check(events.some((e) => e.includes("Risk analysis failed")), "engine: failed round recorded");
      check(!!(await state.getCall(E))?.highAt && count(holdRe(E)) === 1, "engine: next round reaches HIGH and holds");
    } finally {
      setForceConflict(false);
      setTransitionBudgetForTests(null);
    }
  }

  // ---- Conference SequenceNumbers out of order (production c6af55) ----
  // Twilio delivers conference callbacks concurrently. A high-water mark on
  // SequenceNumber dropped protected join #2 after conference-start #3, left
  // the caller on "waiting", and onHighRisk returned without holding.
  console.log("Conference SequenceNumber out of order");
  {
    const { oldConfHighWaterWouldDrop } = await import("../app/api/voice/status/route");
    const { onHighRisk } = await import("../lib/decision");
    const confEvt = (id: string, p: Record<string, string>) =>
      status.POST(twilioPost(`/api/voice/status?callId=${id}`, { ConferenceSid: CONF, ...p }));

    /** Production order: caller join #1, conference-start #3, protected join #2, then HIGH. */
    {
      const A = sid("CA", ++seq);
      await incoming.POST(twilioPost("/api/voice/incoming", { CallSid: A, From: "+43699000000" }));
      await settleBackground();
      const B = (await state.getCall(A))!.protectedSid!;
      await confEvt(A, { StatusCallbackEvent: "participant-join", CallSid: A, ParticipantLabel: "caller", SequenceNumber: "1" });
      await confEvt(A, { StatusCallbackEvent: "conference-start", SequenceNumber: "3" });
      let call = await state.getCall(A);
      check(call?.caller === "connected" && call?.protected === "connected" && !!call?.conferenceStartedAt, "conference-start reconciles both legs to connected", {
        caller: call?.caller,
        protected: call?.protected,
        started: !!call?.conferenceStartedAt,
      });
      check(oldConfHighWaterWouldDrop(3, 2) === true, "mutation: old high-water mark would drop protected join #2 after start #3");
      await confEvt(A, { StatusCallbackEvent: "participant-join", CallSid: B, ParticipantLabel: "protected", SequenceNumber: "2" });
      call = await state.getCall(A);
      check(call?.caller === "connected" && call?.protected === "connected", "out-of-order protected join #2 still applies", {
        caller: call?.caller,
        protected: call?.protected,
        confSeen: call?.confSeen,
      });
      const ignoreJoin = (await state.getLog(A)).filter((e) => /Ignored a repeated or late Twilio event \(participant-join #2\)/.test(e));
      check(ignoreJoin.length === 0, "protected join #2 is not ignored as stale");
      await goHigh(A);
      call = await state.getCall(A);
      check(!!call?.highAt && count(holdRe(A)) === 1, "HIGH after ooo join holds the caller", { highAt: call?.highAt, holds: count(holdRe(A)) });
      check((await state.getLog(A)).some((e) => /HIGH risk: holding the caller/.test(e)), "HIGH logs the hold (not a silent return)");
      await holdEvent(A);
      call = await state.getCall(A);
      check(!!call?.token && call.sms === "sent", "caregiver alert sent after the hold is confirmed", { token: !!call?.token, sms: call?.sms });
      // Exact repeat of join #2 must still be dropped.
      const before = requests.length;
      await confEvt(A, { StatusCallbackEvent: "participant-join", CallSid: B, ParticipantLabel: "protected", SequenceNumber: "2" });
      check(requests.length === before, "exact repeat of join #2 changes nothing");
      check((await state.getLog(A)).some((e) => /Ignored a repeated or late Twilio event \(participant-join #2\)/.test(e)), "exact repeat is logged as ignored");
    }

    /** Every order of the three conference events ends connected; HIGH still holds. */
    const orders: number[][] = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ];
    for (const order of orders) {
      const A = sid("CA", ++seq);
      await incoming.POST(twilioPost("/api/voice/incoming", { CallSid: A, From: "+43699000000" }));
      await settleBackground();
      const B = (await state.getCall(A))!.protectedSid!;
      const steps: Record<string, string>[] = [
        { StatusCallbackEvent: "participant-join", CallSid: A, ParticipantLabel: "caller", SequenceNumber: "1" },
        { StatusCallbackEvent: "conference-start", SequenceNumber: "3" },
        { StatusCallbackEvent: "participant-join", CallSid: B, ParticipantLabel: "protected", SequenceNumber: "2" },
      ];
      for (const i of order) await confEvt(A, steps[i]);
      const call = await state.getCall(A);
      check(
        call?.caller === "connected" && call?.protected === "connected",
        `shuffled conference events [${order.join(",")}] -> both connected`,
        { caller: call?.caller, protected: call?.protected },
      );
      await goHigh(A);
      check(count(holdRe(A)) === 1 && !!(await state.getCall(A))?.highAt, `shuffled [${order.join(",")}] then HIGH -> hold`);
    }

    /** Late leave must not be dropped by a newer join SequenceNumber (old global watermark). */
    {
      const { A, B } = await connectedCall();
      await state.updateCall(A, {
        decision: { action: "end", by: "caregiver", at: Date.now(), status: "sent", pauseId: (await state.getCall(A))?.pauseId },
      });
      await confEvt(A, { StatusCallbackEvent: "participant-join", CallSid: B, ParticipantLabel: "protected", SequenceNumber: "7" });
      check(oldConfHighWaterWouldDrop(7, 6) === true, "mutation: old global watermark would drop leave #6 after join #7");
      await confEvt(A, { StatusCallbackEvent: "participant-leave", CallSid: A, ParticipantLabel: "caller", SequenceNumber: "6" });
      const call = await state.getCall(A);
      check(call?.caller === "ended" && call?.decision?.status === "confirmed", "leave #6 after join #7 still ends the caller and confirms End", {
        caller: call?.caller,
        decision: call?.decision,
      });
    }

    /** Hold #4 / unhold #5 reversed: still ends unheld (per-participant watermark). */
    {
      const { A } = await connectedCall();
      await operatorAction(A, "hold");
      await confEvt(A, { StatusCallbackEvent: "participant-unhold", CallSid: A, ParticipantLabel: "caller", SequenceNumber: "5" });
      await confEvt(A, { StatusCallbackEvent: "participant-hold", CallSid: A, ParticipantLabel: "caller", SequenceNumber: "4" });
      check((await state.getCall(A))?.caller === "connected", "hold #4 after unhold #5 ignored: caller stays unheld");
    }

    /** Leave before a late hold: caller stays ended. */
    {
      const { A } = await connectedCall();
      await confEvt(A, { StatusCallbackEvent: "participant-leave", CallSid: A, ParticipantLabel: "caller", SequenceNumber: "8" });
      check((await state.getCall(A))?.caller === "ended", "leave applied");
      await confEvt(A, { StatusCallbackEvent: "participant-hold", CallSid: A, ParticipantLabel: "caller", SequenceNumber: "9" });
      check((await state.getCall(A))?.caller === "ended", "late hold after leave does not resurrect the caller");
    }

    /** HIGH while B is still ringing: conferenceSid may exist, but conference has not started. */
    {
      const A = sid("CA", ++seq);
      await incoming.POST(twilioPost("/api/voice/incoming", { CallSid: A, From: "+43699000000" }));
      await settleBackground();
      await confEvt(A, { StatusCallbackEvent: "participant-join", CallSid: A, ParticipantLabel: "caller", SequenceNumber: "1" });
      let call = await state.getCall(A);
      check(call?.caller === "waiting" && !!call?.conferenceSid && !call?.conferenceStartedAt && call?.protected !== "connected", "setup: A waiting, B not answered", {
        caller: call?.caller,
        sid: !!call?.conferenceSid,
        started: call?.conferenceStartedAt,
        protected: call?.protected,
      });
      // Mutation: treating conferenceSid as "conference up" would wrongly hold here.
      check(!!call?.conferenceSid && call.protected !== "connected", "mutation: conferenceSid alone would look like conference up before B answers");
      await goHigh(A);
      call = await state.getCall(A);
      check(!call?.highAt && count(holdRe(A)) === 0, "HIGH while B ringing: not held", { highAt: call?.highAt, holds: count(holdRe(A)) });
      check((await state.getLog(A)).some((e) => /HIGH risk: not holding \(caller waiting \(B not answered\)\)/.test(e)), "ringing HIGH logs B not answered");
      // Same refusal again: no second log line.
      const logs = (await state.getLog(A)).filter((e) => /HIGH risk: not holding \(caller waiting \(B not answered\)\)/.test(e)).length;
      await onHighRisk((await state.getCall(A))!);
      check(
        (await state.getLog(A)).filter((e) => /HIGH risk: not holding \(caller waiting \(B not answered\)\)/.test(e)).length === logs,
        "same refusal reason is not logged again",
      );
    }

    /** onHighRisk: waiting but conference already started still holds. */
    {
      const { A } = await connectedCall();
      await state.updateCall(A, { caller: "waiting" });
      check((await state.getCall(A))?.caller === "waiting" && !!(await state.getCall(A))?.conferenceStartedAt, "setup: caller waiting with conferenceStartedAt");
      await goHigh(A);
      const call = await state.getCall(A);
      check(call?.caller === "connected" && !!call.highAt && count(holdRe(A)) === 1, "HIGH while waiting but conference started: promote and hold", {
        caller: call?.caller,
        highAt: call?.highAt,
      });
    }
    {
      const { A } = await connectedCall();
      await goHigh(A);
      const holds = count(holdRe(A));
      const before = (await state.getLog(A)).filter((e) => /HIGH risk: not holding/.test(e)).length;
      // analyzeCall pauses after highAt; call onHighRisk directly.
      await onHighRisk((await state.getCall(A))!);
      await onHighRisk((await state.getCall(A))!);
      check(count(holdRe(A)) === holds, "second HIGH does not hold again");
      check(
        (await state.getLog(A)).filter((e) => /HIGH risk: not holding \(already high\)/.test(e)).length === 0,
        "already-high refusals are not logged",
      );
      check((await state.getLog(A)).filter((e) => /HIGH risk: not holding/.test(e)).length === before, "already-high does not add refusal log noise");
    }
  }

  // ---- Repo hygiene: no real phone numbers in examples ----
  console.log("Placeholder numbers");
  {
    const { readFileSync } = await import("node:fs");
    const example = readFileSync(".env.example", "utf8");
    const twilioLine = example.split("\n").find((l) => l.startsWith("TWILIO_PHONE_NUMBER=")) ?? "";
    check(/^TWILIO_PHONE_NUMBER=\+1555555010\d\b/.test(twilioLine), ".env.example uses the fictional +1 555-0100 range", twilioLine);
    check(TEST_ENV.TWILIO_PHONE_NUMBER === "+15555550100", "simulator / tests use the placeholder number");
  }

  finish("call engine");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
