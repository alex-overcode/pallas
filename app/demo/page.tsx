"use client";

import { useEffect, useReducer, useRef, useState } from "react";
import { autoEndCountdown } from "@/lib/countdown";
import type { CaregiverAction, OperatorAction } from "@/lib/state";
import type { OperatorView } from "@/lib/view";
import { Icon } from "../_pallas/brand";
import { clock, ConsoleHeader, Dashboard } from "../_pallas/dashboard";
import s from "../_pallas/dashboard.module.css";
import d from "./demo.module.css";
import { begin, simulate, type Scenario } from "./scenario";

function CaregiverDialog({ call, decide, close }: {
  call: OperatorView; decide: (action: CaregiverAction) => void; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  const left = autoEndCountdown(call);
  return (
    <dialog ref={dialog} className={d.dialog} aria-labelledby="caregiver-heading"
      onCancel={close}>
      <div>
        <div className={d.caption}>Simulated caregiver view</div>
        <button aria-label="Close caregiver view" onClick={close}><Icon name="close" /></button>
      </div>
      <h2 id="caregiver-heading">Suspicious call to {call.protectedName}</h2>
      <p>The caller asked for a money transfer and a verification code.</p>
      {call.decision ? (
        <p role="status">{call.decision.action === "talk" ? `You’re speaking privately with ${call.protectedName}.`
          : call.decision.action === "reconnect" ? "Caller reconnected."
          : call.decision.by === "timeout" ? "Call ended automatically." : "Call ended."}</p>
      ) : call.pending || !left ? <p role="status">Waiting for confirmation…</p> : (
        <>
          <p>Caller on hold · Auto end in <strong>{clock(left)}</strong></p>
          <button onClick={() => decide("end")}><Icon name="end" /> End the call</button>
          <button onClick={() => decide("talk")}><Icon name="phone" /> Talk privately with {call.protectedName}</button>
          <button onClick={() => confirm ? decide("reconnect") : setConfirm(true)}>
            <Icon name="reconnect" />{confirm ? "Yes, reconnect the caller" : "Reconnect"}
          </button>
          {confirm && <p>The caller will be able to speak to {call.protectedName} again.</p>}
        </>
      )}
    </dialog>
  );
}

function SampleCall({ scenario }: { scenario: Scenario }) {
  const [call, dispatch] = useReducer(simulate, scenario, begin);
  const [showCaregiver, setShowCaregiver] = useState(false);
  useEffect(() => {
    if (call.ended) return;
    const start = Date.now();
    const timer = setInterval(() => dispatch({ type: "tick", now: Date.now() - start }), 1000);
    return () => clearInterval(timer);
  }, [call.ended]);

  const disabled: OperatorAction[] = [];
  if (call.caller !== "connected") disabled.push("hold");
  if (call.caller !== "held") disabled.push("reconnect");
  if (call.caller !== "held" || call.protected !== "connected") disabled.push("warn");
  if (call.pending) disabled.push("hold", "warn", "end", "reconnect");

  return (
    <>
      <Dashboard call={call} simulation disabled={disabled}
        onAction={(action) => dispatch({ type: "operator", action })}
        caregiverAction={!!call.deadlineAt && !call.decided && (
          <button className={s.decision} disabled={!!call.pending} onClick={() => setShowCaregiver(true)}>
            Open caregiver view <Icon name="diagonal" size={16} />
          </button>
        )}
      />
      {showCaregiver && <CaregiverDialog call={call} close={() => setShowCaregiver(false)}
        decide={(action) => dispatch({ type: "caregiver", action })} />}
    </>
  );
}

export default function DemoPage() {
  const [scenario, setScenario] = useState<Scenario>("bank");
  const [run, setRun] = useState(0);
  return (
    <div className={s.console}>
      <ConsoleHeader simulation />
      <main className={s.main}>
        <div className={d.bar}>
          <span className={d.caption}>Scripted scenario</span>
          <div className={d.scenarios} role="group" aria-label="Scripted scenario">
            <button aria-pressed={scenario === "bank"} onClick={() => setScenario("bank")}>Bank impersonation</button>
            <button aria-pressed={scenario === "advice"} onClick={() => setScenario("advice")}>Safety advice</button>
          </div>
          <button className={d.restart} onClick={() => setRun(run + 1)}><Icon name="restart" size={16} />Restart</button>
        </div>
        {/* Each run owns its timer, state and dialog. Nothing carries over on restart. */}
        <SampleCall key={scenario + run} scenario={scenario} />
      </main>
    </div>
  );
}
