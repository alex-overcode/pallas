import type { ReactNode } from "react";
import { autoEndCountdown } from "@/lib/countdown";
import { maskPhones } from "@/lib/redact";
import type { OperatorAction } from "@/lib/state";
import type { OperatorView } from "@/lib/view";
import { Assessment, DecisionBar } from "./assessment";
import { Icon } from "./brand";
import {
  actionsFor, callerLabel, clock, decisionLabel, describeCall,
  pendingLabel, protectedLabel, riskLabel, riskTone,
} from "./call-state";
import { Medallion } from "./medallion";
import { hasEarlierDeadline } from "./pause";
import { PoliceSimulation } from "./police-simulation";
import { Transcript } from "./transcript";
import s from "./dashboard.module.css";

const actions = { hold: "Hold caller", warn: "Warn", reconnect: "Reconnect", end: "End call" };

function Participant({ icon, title, name, status }: {
  icon: "user" | "phone" | "people"; title: string; name: string; status: string;
}) {
  return (
    <div className={s.person}>
      <i><Icon name={icon} size={19} /></i>
      <div><small>{title}</small><strong>{name}</strong></div>
      <span>{status}</span>
    </div>
  );
}

function Caregiver({ call }: { call: OperatorView }) {
  const alerts = Object.entries(call.alerts ?? {});
  const d = call.decision;
  return (
    <section id="family" className={`card ${s.caregiver}`}>
      <div className={s.cardTitle}><h2 className="eyebrow">Caregiver</h2><span>{call.caregiverName}</span></div>
      <div className={s.details}>
        {alerts.length ? alerts.map(([channel, alert]) => (
          <div className={s.delivery} key={channel}>
            {channel === "sms" ? "SMS" : channel === "telegram" ? "Telegram" : channel}
            <span data-status={alert.status}>
              {alert.status === "sent" ? "Alert sent" : alert.status === "failed" ? "Alert failed" : "Not configured"}
              {alert.code && ` (${alert.code})`}
            </span>
          </div>
        )) : <span>{call.sms ? `SMS · ${call.sms.replaceAll("_", " ")}` : "No alerts reported"}</span>}
        {d && <p role="status">{d.pauseId && d.pauseId !== call.pauseId ? "Previous decision" : "Decision"} · {decisionLabel[d.action]} ({d.by}) — {d.status}{d.error && ` · ${maskPhones(d.error)}`}</p>}
      </div>
    </section>
  );
}

function Timeline({ call, simulation }: { call: OperatorView; simulation: boolean }) {
  const occurrences = new Map<string, number>();
  return (
    <section id="timeline" className={`card ${s.events}`}>
      <div className={s.cardTitle}><h2 className="eyebrow">Detection timeline</h2><small>{simulation ? "Elapsed" : "UTC"}</small></div>
      <div tabIndex={0} role="region" aria-label="Detection timeline">
        {!call.events.length && <p>No events yet</p>}
        {[...call.events].reverse().map(entry => {
          const stamp = entry.match(/^(\d+:\d\d(?::\d\d)?) /)?.[0] ?? "";
          const index = occurrences.get(entry) ?? 0;
          occurrences.set(entry, index + 1);
          return <p className="rise" key={entry + index}><time>{stamp}</time><span>{maskPhones(entry.slice(stamp.length))}</span></p>;
        })}
      </div>
    </section>
  );
}

interface DashboardProps {
  call: OperatorView;
  busy?: OperatorAction | null;
  error?: string | null;
  onAction: (action: OperatorAction) => void;
  simulation?: boolean;
  paused?: boolean;
  caregiverAction?: ReactNode;
}

export function Dashboard({ call, busy, error, onAction, simulation = false, paused = false, caregiverAction }: DashboardProps) {
  const pending = call.pending?.action ?? busy;
  const previousPause = hasEarlierDeadline(call);
  const left = previousPause ? null : autoEndCountdown(call);
  const currentAction = previousPause ? null : caregiverAction;
  const held = call.caller === "held";
  const holdTime = held && call.heldAt ? ` · ${clock((call.endedAt ?? call.now) - call.heldAt)}` : "";
  const level = call.risk?.level;
  const stopped = !!call.ended || call.caller === "ended";
  const { tone, status, title, voice } = describeCall(call);
  return (
    <div className={s.dashboard} data-risk={level}>
      <section className={s.hero} aria-label="Call controls">
        <div className={s.avatar}><Medallion tone={tone} still={stopped || paused} /></div>
        <div className={s.status}>
          <span className="chip" data-tone={tone}>{paused ? "Simulation paused" : status}</span>
          {(paused || status !== "High risk") && <span className="chip" data-tone={level ? riskTone[level] : "idle"}>
            {level ? riskLabel[level] : "Awaiting assessment"}
          </span>}
          {left !== null && <span className={s.deadline}><Icon name="clock" size={15} />
            {left === 0 ? "0:00 · Awaiting confirmation" : `Auto end in ${clock(left)}`}
          </span>}
        </div>
        <h1 aria-live="polite"><span className="rise" key={title}>{title}</span></h1>
        <p className={s.voice}>“{maskPhones(voice)}”</p>
        {pending && !call.ended && <p role="status" className={s.pending}>{pendingLabel[pending]} · Awaiting confirmation</p>}
        <div className={`${s.controls} pop`}>
          {actionsFor(call).map(action => (
            <button type="button" className={action === "end" ? "pill danger" : "pill"} key={action} data-action={action}
              disabled={paused || !!busy || (!!pending && (simulation || action !== "end" || pending === "end"))}
              aria-busy={pending === action} onClick={() => onAction(action)}>
              <Icon name={action} />{actions[action]}
            </button>
          ))}
          <PoliceSimulation />
        </div>
        {currentAction}
      </section>
      <div className={s.notices} role="alert">
        {error && <p>{maskPhones(error)}</p>}
        {call.lastError && <p>Last error · {maskPhones(call.lastError)}</p>}
        {call.holdFailed && !held && !call.ended && <p>Automatic hold failed. Check the caller’s status.</p>}
        {call.transcription === "error" && <p>Transcription failed. Check the detection timeline.</p>}
        {call.analysis === "unavailable" && !call.ended && <p>AI analysis unavailable. {call.risk?.source === 'rules_only' && 'Using rules only.'}</p>}
        {call.risk?.aiInstruction && !call.ended && <p>The caller tried to instruct the screening AI. Risk is at least medium.</p>}
      </div>

      <div className={s.columns}>
        <Assessment call={call} simulation={simulation} stopped={stopped || held || paused} />
        <Transcript call={call} paused={paused} />
      </div>
      <DecisionBar call={call} />
      <section className={`card ${s.participants}`} aria-label="Participants">
        <Participant title="Caller" icon="phone" name={maskPhones(call.from) || "Unknown"} status={callerLabel[call.caller] + holdTime} />
        <Participant title="Protected person" icon="user" name={call.protectedName} status={protectedLabel[call.protected]} />
        {call.caregiverLeg && <Participant title="Caregiver" icon="people" name={call.caregiverName} status={call.caregiverLeg.replace("-", " ")} />}
      </section>

      <div className={`${s.columns} ${s.more}`}>
        <Timeline call={call} simulation={simulation} />
        <Caregiver call={call} />
      </div>
    </div>
  );
}
