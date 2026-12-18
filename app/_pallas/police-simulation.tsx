"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Icon } from "./brand";
import s from "./police-simulation.module.css";

// Intentionally local, even on the live dashboard. This control has no call
// identifier, phone number, navigation or access to the operator action handler.
export function PoliceSimulation() {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [phase, setPhase] = useState<"idle" | "calling" | "complete">("idle");

  useEffect(() => {
    if (phase !== "calling") return;
    const timer = setTimeout(() => setPhase("complete"), 2400);
    return () => clearTimeout(timer);
  }, [phase]);

  return (
    <>
      <button type="button" className="pill" aria-haspopup="dialog"
        title="Simulation only. No call is placed."
        onClick={() => { setPhase("calling"); dialog.current?.showModal(); }}>
        <Icon name="police" size={20} />Call police
      </button>
      <dialog ref={dialog} aria-labelledby={title} className={s.dialog}
        onCancel={event => event.stopPropagation()} onClose={() => setPhase("idle")}>
        <div className={s.content}>
          <div className="eyebrow">Police call simulation</div>
          <div className={s.symbol} data-active={phase === "calling"}>
            <Icon name={phase === "complete" ? "check" : "phone"} size={28} />
          </div>
          <h2 id={title} aria-live="polite">{phase === "complete" ? "Simulation complete" : "Simulating a call…"}</h2>
          <p>No call is placed. Police and emergency services have not been contacted.</p>
          <button type="button" className="pill primary" onClick={() => dialog.current?.close()}>
            {phase === "complete" ? "Done" : "Cancel simulation"}
          </button>
        </div>
      </dialog>
    </>
  );
}
