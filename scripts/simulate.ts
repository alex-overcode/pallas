// End-to-end rehearsal of a whole call without phones, Twilio or Redis.
//   npm run simulate
// Runs the real route handlers against an in-memory Redis (Upstash REST
// emulator) and a fake Twilio client that records every request (scripts/harness.ts). Claude is
// not called (no key), so the rules decide, as in the "Claude down" case.

import { BASE, check, CONF, fakeTwilio, finish, requests, sid, start, took, twilioPost } from "./harness";

async function main() {
  await start();

  const { setTwilioClientForTests } = await import("../lib/twilio");
  setTwilioClientForTests(fakeTwilio);
  const incoming = await import("../app/api/voice/incoming/route");
  const status = await import("../app/api/voice/status/route");
  const twimlRoute = await import("../app/api/voice/twiml/[action]/route");
  const transcription = await import("../app/api/transcription/route");
  const decision = await import("../app/api/decision/route");
  const { addPhrase, getCall, updateCall } = await import("../lib/state");
  const { analyzeCall } = await import("../lib/risk/engine");
  const { operatorAction } = await import("../lib/calls");
  const { settleBackground } = await import("../lib/background");

  const twiml = (action: string, id: string) =>
    twimlRoute
      .POST(twilioPost(`/api/voice/twiml/${action}?callId=${id}`, { CallSid: sid("CA", 0xfff) }), {
        params: Promise.resolve({ action }),
      })
      .then((r) => r.text());
  const conf = (id: string, p: Record<string, string>) =>
    status.POST(twilioPost(`/api/voice/status?callId=${id}`, { ConferenceSid: CONF, ...p }));

  // ---- Stage 1-2: incoming call, conference, dialing B ----
  console.log("Stage 1-2: answer and conference");
  const A = sid("CA", 0xa1);
  let res = await incoming.POST(twilioPost("/api/voice/incoming", { CallSid: A, From: "+43699111222" }));
  await settleBackground(); // B is dialed after the response
  const xml = await res.text();
  check(res.headers.get("content-type") === "text/xml", "TwiML response");
  check(xml.includes("<Transcription") && xml.includes('track="inbound_track"'), "transcription of the caller starts", xml);
  check(xml.includes(`<Conference`) && xml.includes(`call-${A}`), "caller goes into the conference");
  check(took(/calls\.create to=\+43660000001/), "protected person is dialed");
  const B = (await getCall(A))!.protectedSid!;

  await conf(A, { StatusCallbackEvent: "participant-join", CallSid: A, ParticipantLabel: "caller" });
  await status.POST(twilioPost(`/api/voice/status?callId=${A}&leg=protected`, { CallSid: B, CallStatus: "ringing" }));
  check((await getCall(A))?.protected === "ringing", "B ringing");
  const joinXml = await twiml("join", A);
  check(joinXml.includes('participantLabel="protected"') && joinXml.includes('endConferenceOnExit="false"'), "B joins, can leave without ending");
  await conf(A, { StatusCallbackEvent: "conference-start" });
  await conf(A, { StatusCallbackEvent: "participant-join", CallSid: B, ParticipantLabel: "protected" });
  let call = await getCall(A);
  check(call?.caller === "connected" && call?.protected === "connected", "both connected", call);

  // ---- Stage 4: transcription ----
  console.log("Stage 4: transcription");
  res = await transcription.POST(
    twilioPost(`/api/transcription?callId=${A}`, {
      TranscriptionEvent: "transcription-content",
      TranscriptionData: JSON.stringify({ transcript: "Hello, I'm calling from", confidence: 0.9 }),
      Final: "false",
    }),
  );
  check((await getCall(A))?.partial === "Hello, I'm calling from", "partial phrase shown, not analysed");

  // Final phrases go through after() in the route; here we store and analyse directly.
  console.log("Stage 5: risk engine (rules only, Claude unavailable)");
  for (const phrase of [
    "Good afternoon, this is the security department of your bank.",
    "We have detected suspicious activity on your account.",
    "Please move your money to a safe account today.",
    "Read me the code you just received by SMS, and don't tell anyone about this call.",
  ]) {
    await addPhrase(A, phrase);
  }
  await analyzeCall(A);
  call = await getCall(A);
  check(call?.risk?.level === "HIGH", "bank scam -> HIGH", call?.risk);
  check(call?.analysis === "unavailable", "operator sees 'Analysis unavailable'");
  check(took(new RegExp(`participants\\(${A}\\)\\.update .*"hold":true`)), "caller put on hold");
  check(!took(/twiml\/warn/), "warning waits for the hold confirmation");
  // A7 (re-audit): the "call paused" SMS and its link come once Twilio confirms the hold.
  check(!took(/messages\.create/) && !call?.token, "no 'call paused' SMS or link before the hold is confirmed");

  const holdsBefore = requests.filter((r) => r.includes('"hold":true')).length;
  await updateCall(A, {}); // no-op
  await analyzeCall(A);
  check(requests.filter((r) => r.includes('"hold":true')).length === holdsBefore, "HIGH action runs once per call");

  await conf(A, { StatusCallbackEvent: "participant-hold", CallSid: A, ParticipantLabel: "caller", Hold: "true" });
  check(took(new RegExp(`calls\\(${B}\\)\\.update .*twiml/warn`)), "after hold confirmed: B gets the warning");
  check(took(/messages\.create to=\+43660000002 body=Pallas: suspicious call to Maria\./), "SMS to caregiver");
  const token = (await getCall(A))?.token ?? "";
  check(token.length >= 22, "decision token (128 bit)");
  const warnXml = await twiml("warn", A);
  check(/This call may be unsafe/.test(warnXml) && warnXml.includes("/api/voice/twiml/wait"), "warning text, then wait");
  check((await getCall(A))?.protected === "warning", "B status: warning");
  await twiml("wait", A);
  const loopXml = await twiml("wait-loop", A);
  check(loopXml.includes("wait-music.mp3") && loopXml.includes("wait-loop"), "waiting music loops");

  // ---- Stage 6: decision page ----
  console.log("Stage 6: caregiver decision");
  const poll = (t: string) =>
    decision.POST(new Request(`${BASE}/api/decision`, { method: "POST", body: JSON.stringify({ token: t }) }));
  res = await poll(token);
  const view = (await res.json()) as { call: { reasons: string[]; caller: string; deadlineAt: number } };
  check(res.status === 200 && view.call.caller === "held" && view.call.reasons.length > 0, "page shows paused call and reasons", view);
  res = await poll("wrongwrongwrongwrongwrong");
  check(res.status === 404, "unknown token rejected");

  const post = (action: string) =>
    decision.POST(
      new Request(`${BASE}/api/decision`, { method: "POST", body: JSON.stringify({ token, action }) }),
    );
  res = await post("end");
  check(res.status === 200, "End accepted");
  check(took(new RegExp(`calls\\(${B}\\)\\.update .*twiml/ended`)), "B hears 'we ended the call'");
  check(took(new RegExp(`calls\\(${A}\\)\\.update .*completed`)), "caller hung up");
  let d = (await getCall(A))?.decision;
  check(d?.status === "sent", "not shown as done before Twilio confirms", d);
  res = await post("reconnect");
  check(res.status === 409, "second decision ignored (first wins)");
  await conf(A, { StatusCallbackEvent: "participant-leave", CallSid: A, ParticipantLabel: "caller" });
  d = (await getCall(A))?.decision;
  check(d?.status === "confirmed", "confirmed after Twilio event");
  const endedXml = await twiml("ended", A);
  check(endedXml.includes("Anna will call you back") && endedXml.includes("<Hangup"), "B message mentions Anna");
  await status.POST(twilioPost(`/api/voice/status?callId=${A}&leg=protected`, { CallSid: B, CallStatus: "completed" }));
  check((await getCall(A))?.ended === true, "call finished");

  // ---- Normal call: nothing happens ----
  console.log("Normal call (pharmacy)");
  const A2 = sid("CA", 0xa2);
  await incoming.POST(twilioPost("/api/voice/incoming", { CallSid: A2, From: "+43111" }));
  await settleBackground(); // B is dialed after the response
  const B2 = (await getCall(A2))!.protectedSid!;
  await conf(A2, { StatusCallbackEvent: "participant-join", CallSid: B2, ParticipantLabel: "protected" });
  for (const phrase of ["Hello, this is the pharmacy on Main Street.", "Your prescription is ready, you can pick it up today."]) {
    await addPhrase(A2, phrase);
  }
  await new Promise((r) => setTimeout(r, 2100)); // throttle window
  await analyzeCall(A2);
  call = await getCall(A2);
  check(call?.risk?.level === "LOW" && !call?.highAt, "LOW, call untouched", call?.risk);

  // ---- Stage 3: operator buttons ----
  console.log("Stage 3: operator buttons");
  let err = "";
  try {
    await operatorAction(A2, "warn");
  } catch (e) {
    err = String(e);
  }
  check(err.includes("Hold the caller first"), "Warn refused before Hold");
  await operatorAction(A2, "hold");
  check((await getCall(A2))?.pending?.action === "hold", "Hold pending until Twilio confirms");
  await conf(A2, { StatusCallbackEvent: "participant-hold", CallSid: A2, ParticipantLabel: "caller" });
  call = await getCall(A2);
  check(call?.caller === "held" && !call?.pending, "Hold confirmed");
  check(!took(new RegExp(`calls\\(${B2}\\)\\.update .*twiml/warn`)), "manual Hold does not warn by itself");
  await operatorAction(A2, "reconnect");
  await conf(A2, { StatusCallbackEvent: "participant-unhold", CallSid: A2, ParticipantLabel: "caller" });
  check((await getCall(A2))?.caller === "connected", "Reconnect: caller off hold");

  // ---- Timeout ----
  console.log("Stage 6: caregiver timeout");
  const A3 = sid("CA", 0xa3);
  await incoming.POST(twilioPost("/api/voice/incoming", { CallSid: A3, From: "+43222" }));
  await settleBackground(); // B is dialed after the response
  const B3 = (await getCall(A3))!.protectedSid!;
  await conf(A3, { StatusCallbackEvent: "participant-join", CallSid: B3, ParticipantLabel: "protected" });
  await addPhrase(A3, "This is the police. Your grandson had an accident, we need bail money, a courier will come to collect the cash.");
  await addPhrase(A3, "Don't tell anyone, this is confidential.");
  await analyzeCall(A3);
  await conf(A3, { StatusCallbackEvent: "participant-hold", CallSid: A3, ParticipantLabel: "caller" });
  call = await getCall(A3);
  check(!!call?.deadlineAt, "deadline set", call?.risk);
  await updateCall(A3, { deadlineAt: Date.now() - 1 });
  await twiml("wait-loop", A3);
  await settleBackground(); // A4 (re-audit): the loop ends the call after its TwiML answer, not inside it
  d = (await getCall(A3))?.decision;
  check(d?.action === "end" && d?.by === "timeout", "no answer -> call ended automatically", d);
  check(took(new RegExp(`calls\\(${B3}\\)\\.update .*twiml/ended-timeout`)), "B hears the timeout message");

  finish("simulation");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
