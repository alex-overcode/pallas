import type { ReactNode } from "react";
import type { OperatorView } from "@/lib/view";
import { mergeFragments } from "@/lib/transcript";
import { Icon } from "./brand";
import { riskLabel, riskTone } from "./call-state";
import type { Tone } from "./medallion";
import s from "./dashboard.module.css";

interface Step {
  title: string;
  source: string;
  tone: Tone;
  detail?: ReactNode;
}

export function Assessment({ call, simulation, stopped }: { call: OperatorView; simulation: boolean; stopped: boolean }) {
  const { risk } = call;
  const tone = risk ? riskTone[risk.level] : "idle";
  const source = simulation ? "Simulation" : risk?.source === "claude+rules" ? "Claude + Rules"
    : risk ? "Rules only" : call.analysis === "unavailable" ? "Analysis unavailable" : "Analysis";
  const listening = call.transcription === "on" && !stopped && call.caller === "connected";
  const steps: Step[] = [
    { title: risk?.claimedIdentity ? "Who do they say they are?" : "What did the caller say?", source: "Transcript", tone: "info",
      detail: call.transcript.length ? risk?.claimedIdentity ? `They claim to be ${risk.claimedIdentity}.`
        : `“${mergeFragments(call.transcript).at(-1)?.text ?? ""}”` : null },
    { title: "What stands out?", source: "Evidence", tone,
      detail: risk && (risk.evidence ? `“${risk.evidence}”` : "No specific phrase was flagged.") },
    { title: risk?.source === "rules_only" ? "Rule assessment" : "AI assessment", source, tone,
      detail: risk && (risk.reasons.length ? <ul>
        {risk.reasons.map((reason, i) => <li className="rise" key={reason + i}>{reason}</li>)}
      </ul> : "No reasons were provided.") },
    { title: "Should I intervene?", source: "Policy", tone,
      detail: risk && (risk.action === "hold_and_alert" ? "High risk. Hold the caller and alert the caregiver."
        : risk.action === "warn_operator" ? "Medium risk. Flag the call for the operator."
        : "Low risk. Let the conversation continue.") },
  ];
  const complete = steps.filter(step => step.detail).length;
  return (
    <section className={`card ${s.thinking}`} aria-label="Risk assessment">
      <div className={s.cardTitle}>
        <h2 className="eyebrow">{call.ended ? "Final assessment" : "Pallas is thinking"}</h2>
        <small>{complete} of {steps.length} checks</small>
      </div>
      <ol className={s.steps}>
        {steps.map(({ title, source, tone, detail }, i) => {
          const running = !detail && listening && i === complete;
          return (
            <li key={title} data-tone={detail ? tone : running ? "info" : "idle"}>
              <i>{detail ? <Icon name="check" size={16} /> : running ? <span className="spinner" /> : i + 1}</i>
              <div>
                <div className={s.stepTitle}><h3>{title}</h3><span>{source}</span></div>
                <div className={s.detail}>{detail || (running ? (i === 0 ? "Listening…" : "Waiting for analysis…")
                  : call.ended || call.transcription === "error" ? "Unavailable" : "Waiting")}</div>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

const categories = [
  ["LOW", "Low risk", "Let the call continue"],
  ["MEDIUM", "Suspicious", "Warn the operator"],
  ["HIGH", "Scam risk", "Hold and alert family"],
] as const;

export function DecisionBar({ call }: { call: OperatorView }) {
  const level = call.risk?.level;
  return (
    <section className={`card ${s.categories}`} aria-label="Risk classification">
      <div>
        <h2 className="eyebrow">My decision</h2>
        <p>{level ? riskLabel[level] : "Awaiting assessment"}</p>
      </div>
      {categories.map(([id, title, action]) => (
        <div className={s.category} key={id} aria-current={id === level} data-tone={riskTone[id]}>
          <strong>{title}</strong><span>{action}</span>
        </div>
      ))}
    </section>
  );
}
