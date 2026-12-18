"use client";

// Stage 3-5: operator page. Shows the current call, live transcript, risk
// and the four manual buttons. Polls the server once a second (more reliable
// on Vercel than a long-lived connection). Statuses change only after
// Twilio confirms them.

import { useCallback, useEffect, useRef, useState } from "react";
import { acceptResponse, newGate, takeTicket } from "@/lib/poll";
import type { OperatorAction as Action } from "@/lib/state";
import type { OperatorView } from "@/lib/view";
import { Icon } from "../_pallas/brand";
import { ConsoleHeader, Dashboard, EmptyState } from "../_pallas/dashboard";
import s from "../_pallas/dashboard.module.css";

export default function OperatorPage() {
  const [call, setCall] = useState<OperatorView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Out-of-order answers (slow poll, button answer) never replace newer state.
  const gate = useRef(newGate());
  const shown = useRef<OperatorView | null>(null);
  const show = useCallback((ticket: number, next: OperatorView | null) => {
    if (!acceptResponse(gate.current, ticket, shown.current, next)) return;
    if (shown.current?.id !== next?.id) setActionError(null);
    shown.current = next;
    setCall(next);
    setLoading(false);
  }, []);

  const refresh = useCallback(async () => {
    const ticket = takeTicket(gate.current);
    try {
      const res = await fetch("/api/calls/current", { cache: "no-store" });
      if (!res.ok) throw new Error(`Server answered ${res.status}`);
      const data = (await res.json()) as { call: OperatorView | null };
      show(ticket, data.call);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [show]);

  useEffect(() => {
    const first = setTimeout(refresh, 0);
    const timer = setInterval(refresh, 1000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [refresh]);

  async function act(action: Action) {
    if (!call || busy) return; // no second request while the first is running
    setBusy(action);
    setActionError(null);
    const ticket = takeTicket(gate.current);
    try {
      const res = await fetch("/api/operator/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callId: call.id, action }),
      });
      const data = (await res.json()) as { call?: OperatorView; error?: string };
      if (!res.ok) setActionError(`Did not work: ${data.error ?? res.status}`);
      if (data.call) show(ticket, data.call);
    } catch {
      setActionError("Did not work: no connection to the server");
    } finally {
      setBusy(null);
    }
  }

  const errors = [loadError && `Cannot refresh · ${loadError}`, actionError].filter(Boolean).join(" · ");
  return (
    <div className={s.console}>
      <ConsoleHeader />
      <main className={s.main}>
        {!call ? <EmptyState loading={loading} error={loadError} /> : (
          <Dashboard call={call} busy={busy} error={errors} onAction={act}
            caregiverAction={call.decisionUrl && !call.decided && !call.ended && call.caller !== "ended" && (
              <a className={s.decision} href={call.decisionUrl} target="_blank" rel="noopener noreferrer">
                Open caregiver decision <Icon name="diagonal" size={16} />
              </a>
            )}
          />
        )}
      </main>
    </div>
  );
}
