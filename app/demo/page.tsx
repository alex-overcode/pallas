"use client";

import { useEffect, useReducer, useRef, useState } from "react";
import { autoEndCountdown } from "@/lib/countdown";
import type { CaregiverAction } from "@/lib/state";
import type { OperatorView } from "@/lib/view";
import { Icon } from "../_pallas/brand";
import { clock } from "../_pallas/call-state";
import { Console } from "../_pallas/console";
import { Dashboard } from "../_pallas/dashboard";
import { Medallion } from "../_pallas/medallion";
import { PoliceSimulation } from "../_pallas/police-simulation";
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
        <div className="eyebrow">Simulated caregiver view</div>
        <button aria-label="Close caregiver view" onClick={close}><Icon name="close" /></button>
      </div>
      <Medallion tone={call.decision ? "safe" : "threat"} still={!!call.ended} />
      <h2 id="caregiver-heading">Suspicious call to {call.protectedName}</h2>
      <p>The caller asked for a money transfer and a verification code.</p>
      {call.decision ? (
        <p role="status">{call.decision.action === "talk" ? `You’re speaking privately with ${call.protectedName}.`
          : call.decision.action === "reconnect" ? "Caller reconnected."
          : call.decision.by === "timeout" ? "Call ended automatically." : "Call ended."}</p>
      ) : call.pending || !left ? <p role="status">Waiting for confirmation…</p> : (
        <>
          <p>Caller on hold · Auto end in <strong>{clock(left)}</strong></p>
          <button className="pill danger" onClick={() => decide("end")}><Icon name="end" /> End the call</button>
          <button className="pill" onClick={() => decide("talk")}><Icon name="phone" /> Talk privately with {call.protectedName}</button>
          <button className="pill ghost" onClick={() => confirm ? decide("reconnect") : setConfirm(true)}>
            <Icon name="reconnect" />{confirm ? "Yes, reconnect the caller" : "Reconnect"}
          </button>
          {confirm && <p>The caller will be able to speak to {call.protectedName} again.</p>}
        </>
      )}
      <PoliceSimulation />
    </dialog>
  );
}

export default function DemoPage() {
  const [run, setRun] = useState(0);
  const [paused, setPaused] = useState(false);
  const [showCaregiver, setShowCaregiver] = useState(false);
  const [call, dispatch] = useReducer(
    (state: ReturnType<typeof begin>, input: Parameters<typeof simulate>[1] | { type: "start"; scenario: Scenario }) =>
      input.type === "start" ? begin(input.scenario) : simulate(state, input),
    "bank" as Scenario, begin,
  );
  const elapsed = useRef(0);

  useEffect(() => {
    if (paused || call.ended) return;
    const origin = performance.now() - elapsed.current;
    const timer = setInterval(() => {
      elapsed.current = performance.now() - origin;
      dispatch({ type: "tick", now: elapsed.current });
    }, 1000);
    return () => clearInterval(timer);
  }, [paused, call.ended, run]);

  function start(scenario: Scenario) {
    elapsed.current = 0;
    setRun(n => n + 1);
    setShowCaregiver(false);
    setPaused(false);
    dispatch({ type: "start", scenario });
  }

  return (
    <Console scenarios={<>
      <button aria-pressed={call.scenario === "bank"} onClick={() => start("bank")}>Bank impersonation</button>
      <button aria-pressed={call.scenario === "advice"} onClick={() => start("advice")}>Safety advice</button>
    </>} playback={<>
      <button className="pill" aria-label={call.ended ? "Start simulation" : paused ? "Resume simulation" : "Pause simulation"}
        onClick={() => call.ended ? start(call.scenario) : setPaused(!paused)}>
        <Icon name={paused || call.ended ? "play" : "hold"} size={15} />
        <span>{call.ended ? "Start" : paused ? "Resume" : "Pause"}</span>
      </button>
      <button className="pill" aria-label="Restart simulation" title="Restart simulation" onClick={() => start(call.scenario)}>
        <Icon name="restart" size={16} />
      </button>
    </>}>
      <Dashboard key={run} call={call} simulation paused={paused}
        onAction={action => dispatch({ type: "operator", action })}
        caregiverAction={!!call.deadlineAt && !call.decided && (
          <button className={s.decision} disabled={paused || !!call.pending} onClick={() => setShowCaregiver(true)}>
            Open caregiver view <Icon name="diagonal" size={16} />
          </button>
        )}
      />
      {showCaregiver && <CaregiverDialog call={call} close={() => setShowCaregiver(false)}
        decide={action => dispatch({ type: "caregiver", action })} />}
    </Console>
  );
}
