"use client";

// Stage 6: the caregiver's mobile decision page, opened from the SMS link.
// Shows who is calling, why it looks suspicious and how long the pause has
// lasted; three big buttons decide. The result is shown only after Twilio
// confirms it.

import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { autoEndCountdown } from "@/lib/countdown";
import { acceptResponse, newGate, takeTicket } from "@/lib/poll";
import type { CaregiverView } from "@/lib/view";
import { hasEarlierDecision } from "@/app/_pallas/pause";
import { Brand, Icon } from "@/app/_pallas/brand";
import { clock } from "@/app/_pallas/call-state";
import { Medallion } from "@/app/_pallas/medallion";
import { PoliceSimulation } from "@/app/_pallas/police-simulation";
import { maskPhones } from "@/lib/redact";
import s from "./caregiver.module.css";

type Action = "end" | "talk" | "reconnect";

export default function DecisionPage() {
  const { token } = useParams<{ token: string }>();
  const [call, setCall] = useState<CaregiverView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [sending, setSending] = useState<Action | null>(null);
  const [confirmReconnect, setConfirmReconnect] = useState(false);
  // Out-of-order answers (slow poll, button answer) never replace newer state.
  const gate = useRef(newGate());
  const shown = useRef<CaregiverView | null>(null);
  const show = useCallback((ticket: number, next: CaregiverView) => {
    if (!acceptResponse(gate.current, ticket, shown.current, next)) return;
    shown.current = next;
    setCall(next);
  }, []);

  const refresh = useCallback(async () => {
    const ticket = takeTicket(gate.current);
    try {
      // Token in the body, not the URL: it must not land in access logs.
      const res = await fetch("/api/decision", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
        cache: "no-store",
      });
      if (res.status === 404) {
        setNotFound(true);
        return;
      }
      const data = (await res.json()) as { call?: CaregiverView };
      if (data.call) show(ticket, data.call);
    } catch {
      // Keep the last state; the next poll will retry.
    }
  }, [token, show]);

  useEffect(() => {
    const first = setTimeout(refresh, 0);
    const timer = setInterval(refresh, 1000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [refresh]);

  async function send(action: Action) {
    if (sending || call?.decided) return;
    setSending(action);
    setError(null);
    const ticket = takeTicket(gate.current);
    try {
      const res = await fetch("/api/decision", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, action }),
      });
      const data = (await res.json()) as { call?: CaregiverView; error?: string };
      if (data.call) show(ticket, data.call);
      if (!res.ok && !data.call?.decision) setError(data.error ?? "Did not work");
    } catch {
      setError("No connection. Please try again.");
    } finally {
      setSending(null);
      setConfirmReconnect(false);
    }
  }

  if (notFound || !call) {
    return (
      <main className={s.caregiver}>
        <Brand />
        <Medallion tone={notFound ? "idle" : "info"} still={notFound} />
        <h1>Caregiver decision</h1>
        <p role="status">{notFound ? "This link is invalid or has expired." : "Loading…"}</p>
      </main>
    );
  }

  const name = call.protectedName;
  const previousPause = hasEarlierDecision(call);
  const d = previousPause ? null : call.decision;
  const failed = d?.status === "failed";
  const pausedFor = call.heldAt && call.caller === "held" ? clock(call.now - call.heldAt) : null;
  // A failed decision counts as none: the automatic end still comes.
  // No countdown once the call is over or decided: only the outcome is shown.
  const left = previousPause ? null : autoEndCountdown(call);
  const autoEndIn = left === null ? null : clock(left);

  let status: { text: string; kind: "ok" | "warn" | "error" };
  if (failed) status = { text: "Did not work. Please try again.", kind: "error" };
  else if (d?.status === "confirmed") {
    status = {
      kind: "ok",
      text:
        d.action === "reconnect"
          ? "Call reconnected ✓"
          : d.action === "talk" && call.protected === "with_agent"
            ? `Caller disconnected ✓ ${name} is talking to Pallas; we will connect you with ${name} afterwards.`
          : d.action === "talk"
            ? `Call ended ✓ We are calling you to connect you with ${name}.`
            : d.by === "timeout"
              ? "Call ended automatically ✓"
              : d.by === "operator"
                ? "The Pallas operator ended the call ✓"
                : "Call ended ✓",
    };
  } else if (d) status = { text: "Working on it…", kind: "warn" };
  else if (call.caller === "held")
    status = {
      text: `Call paused${pausedFor ? ` · ${pausedFor}` : ""}${call.protected === "with_agent" ? ` · ${name} is talking to Pallas` : ""}`,
      kind: "warn",
    };
  else if (!call.ended && call.caller === "ended" && call.protected === "with_agent")
    status = { text: `The caller hung up ✓ ${name} is talking to Pallas; we will connect you with ${name} afterwards.`, kind: "ok" };
  else if (call.ended || call.caller === "ended") status = { text: "The call has ended.", kind: "ok" };
  else status = { text: "Call in progress", kind: "warn" };
  // "Talk to Mom": only Twilio's report about the caregiver's own phone counts.
  if (d?.action === "talk" && !failed) {
    const leg = call.caregiverLeg;
    if (leg === "connected") status = { text: `You are connected with ${name} ✓`, kind: "ok" };
    else if (leg === "ended") status = { text: `Your call with ${name} has finished.`, kind: "ok" };
    else if (leg === "busy" || leg === "no-answer" || leg === "failed") {
      const why = leg === "busy" ? "your phone was busy" : leg === "no-answer" ? "nobody answered" : "the call failed";
      status = { text: `We could not connect you (${why}). Please call ${name}.`, kind: "error" };
    }
  }

  const canDecide = !call.decided && !call.ended && call.caller !== "ended";
  const busy = !!sending || !call.ready;

  const finished = call.ended || call.caller === "ended";
  const tone = status.kind === "ok" ? "safe" : status.kind === "error" ? "caution" : canDecide ? "threat" : "info";
  const title = finished ? "The caller has disconnected." : d?.status === "confirmed" && d.action === "reconnect"
    ? `I’ve reconnected ${name}’s call.` : `I’ve flagged a suspicious call to ${name}.`;

  return (
    <main className={s.caregiver}>
      <Brand />
      <Medallion tone={tone} still={finished} />
      <h1 aria-live="polite">{title}</h1>
      <p className="chip" data-tone={tone}>{status.text}</p>
      <section className={`card ${s.details}`}>
        <h2 className="eyebrow">What I heard</h2>
        <p><strong>{call.claimedIdentity ? `Claims to be ${call.claimedIdentity}` : "Unknown caller"}</strong>
          {call.from && <> · {maskPhones(call.from)}</>}</p>
        {!!call.reasons.length && <ul>
          {call.reasons.slice(0, 3).map((reason, i) => <li key={reason + i}>{reason}</li>)}
        </ul>}
        {call.lastPhrase && <blockquote>“{call.lastPhrase}”</blockquote>}
        {autoEndIn && <p className={s.timer}><Icon name="clock" />
          {left === 0 ? "Awaiting confirmation" : `Call ends automatically in ${autoEndIn}`}</p>}
      </section>

      {error && <p role="alert">{maskPhones(error)}</p>}
      {(failed || error || status.kind === "error") && call.protectedPhone && (
        <a className="pill primary" href={`tel:${call.protectedPhone}`}><Icon name="phone" /> Call {name}</a>
      )}
      {canDecide && (
        <>
          {!call.ready && <p>Waiting for the hold to be confirmed…</p>}
          <button className="pill danger" disabled={busy} onClick={() => send("end")}>
            <Icon name="end" />{sending === "end" ? "Ending…" : "End the call"}
          </button>
          <button className="pill" disabled={busy} onClick={() => send("talk")}>
            <Icon name="phone" />{sending === "talk" ? "Connecting…" : `Let me talk to ${name}`}
          </button>
          <button className="pill ghost" disabled={busy} onClick={() => confirmReconnect ? send("reconnect") : setConfirmReconnect(true)}>
            <Icon name="reconnect" />{sending === "reconnect" ? "Reconnecting…" : confirmReconnect ? "Yes, reconnect the caller" : "Reconnect"}
          </button>
          {confirmReconnect && <p>The caller will be able to speak to {name} again.</p>}
        </>
      )}
      <PoliceSimulation />
    </main>
  );
}
