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
import s from "./caregiver.module.css";

type Action = "end" | "talk" | "reconnect";

function clock(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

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

  if (notFound) {
    return (
      <main className={`page narrow ${s.caregiver}`}>
        <h1>Caregiver decision</h1>
        <div className="card">This link is invalid or has expired.</div>
      </main>
    );
  }
  if (!call) {
    return (
      <main className={`page narrow ${s.caregiver}`}>
        <h1>Caregiver decision</h1>
        <p className="muted">Loading…</p>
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
          : d.action === "talk"
            ? `Call ended ✓ We are calling you to connect you with ${name}.`
            : d.by === "timeout"
              ? "Call ended automatically ✓"
              : d.by === "operator"
                ? "The Pallas operator ended the call ✓"
                : "Call ended ✓",
    };
  } else if (d) status = { text: "Working on it…", kind: "warn" };
  else if (call.caller === "held") status = { text: `Call paused${pausedFor ? ` · ${pausedFor}` : ""}`, kind: "warn" };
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

  return (
    <main className={`page narrow ${s.caregiver}`}>
      <h1>Suspicious call to {name}</h1>
      <div className={`banner ${status.kind}`}>{status.text}</div>

      <div className="card">
        <div className="muted small">Caller</div>
        <strong>{call.claimedIdentity || "Unknown"}</strong>
        {call.from && <div className="muted small">{call.from}</div>}
        {call.reasons.length > 0 && (
          <>
            <div className="muted small" style={{ marginTop: 10 }}>
              Why it looks suspicious
            </div>
            <ul className="reasons">
              {call.reasons.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          </>
        )}
        {call.lastPhrase && <p className="muted small">Last words: “{call.lastPhrase}”</p>}
        {autoEndIn && (
          <p className="small">
            If you do nothing, the call ends automatically in <span className="timer">{autoEndIn}</span>.
          </p>
        )}
      </div>

      {error && <div className="banner error">{error}</div>}
      {(failed || error || status.kind === "error") && call.protectedPhone && (
        <div className="big-buttons" style={{ marginBottom: 12 }}>
          <a className="button" href={`tel:${call.protectedPhone}`}>
            Call {name}
          </a>
        </div>
      )}

      {canDecide && (
        <div className="big-buttons">
          {!call.ready && <p className="muted small">Pausing the call… the buttons work in a moment.</p>}
          <button className="primary" disabled={busy} onClick={() => send("end")}>
            {sending === "end" ? "…" : "End the call"}
          </button>
          <button className="secondary" disabled={busy} onClick={() => send("talk")}>
            {sending === "talk" ? "…" : `Talk to ${name}`}
          </button>
          {confirmReconnect ? (
            <button disabled={busy} onClick={() => send("reconnect")}>
              {sending === "reconnect" ? "…" : "Yes, reconnect the caller"}
            </button>
          ) : (
            <button disabled={busy} onClick={() => setConfirmReconnect(true)}>
              Reconnect
            </button>
          )}
          {confirmReconnect && <p className="muted small">Are you sure? The caller will talk to {name} again.</p>}
        </div>
      )}
    </main>
  );
}
