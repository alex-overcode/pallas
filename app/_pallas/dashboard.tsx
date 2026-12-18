import { useLayoutEffect, useRef, type ReactNode } from "react";
import { autoEndCountdown } from "@/lib/countdown";
import { maskPhones } from "@/lib/redact";
import type { OperatorAction } from "@/lib/state";
import { mergeFragments } from "@/lib/transcript";
import type { OperatorView } from "@/lib/view";
import { Brand, Icon } from "./brand";
import { hasEarlierDeadline } from "./pause";
import s from "./dashboard.module.css";

const actions = [
  ["hold", "Hold caller"], ["warn", "Warn"], ["reconnect", "Reconnect"], ["end", "End"],
] as const;

const callerLabel = {
  waiting: "Waiting for answer", connected: "Connected", held: "On hold", ended: "Disconnected",
};
const protectedLabel = {
  dialing: "Dialing", ringing: "Ringing", connected: "Connected", warning: "Hearing private warning",
  waiting: "Waiting with music", on_hold: "On hold with music", calling_caregiver: "Calling caregiver",
  with_caregiver: "Speaking with caregiver", ended: "Disconnected",
};
const pendingLabel = {
  hold: "Requesting hold", warn: "Requesting warning", reconnect: "Requesting reconnection",
  end: "Requesting end", talk: "Requesting private call",
};
const riskLabel = { HIGH: "High risk", MEDIUM: "Medium risk", LOW: "Low risk" };
const decisionLabel = { end: "End call", reconnect: "Reconnect", talk: "Talk privately" };

export function clock(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function ConsoleHeader({ simulation = false }: { simulation?: boolean }) {
  return (
    <header className={s.header}>
      <div>
        <Brand />
        <h1>{simulation ? "Sample call" : "Operator dashboard"}</h1>
        {simulation ? <span className={s.simulation}><Icon name="play" size={12} />Simulation · No real calls</span>
          : <span className={s.access}><Icon name="lock" size={15} /> Operator access</span>}
      </div>
    </header>
  );
}

export function EmptyState({ loading, error }: { loading: boolean; error: string | null }) {
  return (
    <section className={s.empty} role="status">
      <Icon name={error ? "alert" : "phone"} size={32} />
      <h2>{error ? "Unable to load call" : loading ? "Loading call…" : "Waiting for a call"}</h2>
      <p>{error ? `${error}. Retrying automatically.` : loading ? "Checking for the latest call." : "Incoming calls will appear here automatically."}</p>
    </section>
  );
}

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

function Transcript({ call }: { call: OperatorView }) {
  const panel = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const last = call.transcript.at(-1);
  useLayoutEffect(() => {
    const node = panel.current;
    if (node && following.current) node.scrollTop = node.scrollHeight;
  }, [call.transcript.length, last?.text, call.partial, call.risk?.evidence]);

  const status = call.ended || call.caller === "ended" ? "Ended"
    : call.transcription === "error" ? "Error" : call.transcription === "stopped" ? "Stopped"
    : call.transcription === "on" ? "On" : "Off";
  const evidence = call.risk?.evidence;
  return (
    <section className={`${s.panel} ${s.transcript}`}>
      <h2><Icon name="wave" size={21} />Caller transcript <small>Transcription {status.toLowerCase()}</small></h2>
      <div ref={panel} className={s.lines} tabIndex={0} role="region" aria-label="Caller transcript"
        onScroll={(e) => {
          const el = e.currentTarget;
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
        }}>
        {!call.transcript.length && !call.partial && (
          <p className={s.dim}>{status === "On" ? "Listening for the caller…" : status === "Off" ? "Transcription has not started yet." : "No transcript available."}</p>
        )}
        {mergeFragments(call.transcript).map(({ t, text }, i) => {
          const start = evidence ? text.indexOf(evidence) : -1;
          return (
            <p key={`${t}-${i}`}>
              <time>{clock(t - call.createdAt)}</time>
              <span>{start >= 0 && evidence ?
                <>{text.slice(0, start)}<mark>{evidence}</mark>{text.slice(start + evidence.length)}</> : text}</span>
            </p>
          );
        })}
        {call.partial && <p className={s.partial}><time>…</time><span>{call.partial}</span></p>}
      </div>
      <div className={s.footnote}><Icon name="lock" size={14} />Only the caller’s side is transcribed.</div>
    </section>
  );
}

function Assessment({ call, simulation }: { call: OperatorView; simulation: boolean }) {
  const risk = call.risk;
  return (
    <section className={`${s.panel} ${s.assessment}`}>
      <h2><Icon name="shield" size={21} /> Risk assessment
        {risk && <small>{simulation ? "Scripted" : risk.source === "rules_only" ? "Rules only" : "Claude + rules"}</small>}
      </h2>
      <div className={s.details}>
        <strong role="status" className={s.level}>
          {risk && <Icon name={risk.level === "LOW" ? "shield" : "alert"} size={23} />}
          {risk ? riskLabel[risk.level] : "Awaiting assessment"}
        </strong>
        {risk?.claimedIdentity && <p>Claims to be {risk.claimedIdentity}</p>}
        {!!risk?.reasons.length && <ul>{risk.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul>}
        {risk?.evidence && <blockquote>“{risk.evidence}”</blockquote>}
      </div>
    </section>
  );
}

function Caregiver({ call, children }: { call: OperatorView; children?: ReactNode }) {
  const alerts = Object.entries(call.alerts ?? {});
  const d = call.decision;
  return (
    <section className={`${s.panel} ${s.caregiver}`}>
      <h2><Icon name="people" size={21} />Caregiver <small>{call.caregiverName}</small></h2>
      <div className={s.details}>
        {alerts.length ? alerts.map(([channel, alert]) => (
          <div className={s.delivery} key={channel}>
            {channel === "sms" ? "SMS" : channel === "telegram" ? "Telegram" : channel}
            <span data-status={alert.status}>
              {alert.status === "sent" ? "Alert sent" : alert.status === "failed" ? "Alert failed" : "Not configured"}
              {alert.code && ` (${alert.code})`}
            </span>
          </div>
        )) : <span className={s.dim}>{call.sms ? `SMS · ${call.sms.replaceAll("_", " ")}` : "No alerts reported"}</span>}
        {d && <p role="status">{d.pauseId && d.pauseId !== call.pauseId ? "Previous decision" : "Decision"} · {decisionLabel[d.action]} ({d.by}) — {d.status}{d.error && ` · ${d.error}`}</p>}
        {children}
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
  disabled?: OperatorAction[];
  caregiverAction?: ReactNode;
}

export function Dashboard({ call, busy, error, onAction, simulation = false, disabled, caregiverAction }: DashboardProps) {
  const pending = call.pending?.action ?? busy;
  const previousPause = hasEarlierDeadline(call);
  const left = previousPause ? null : autoEndCountdown(call);
  const currentAction = previousPause ? null : caregiverAction;
  const held = call.caller === "held";
  const summary = call.ended ? "Call ended" : call.protected === "with_caregiver" ? "Private call"
    : held ? "Caller on hold" : call.caller === "ended" ? "Caller disconnected"
    : call.caller === "connected" ? "Call in progress" : "Connecting call";
  const holdTime = held && call.heldAt ? ` · ${clock((call.endedAt ?? call.now) - call.heldAt)}` : "";
  const level = call.risk?.level;
  return (
    <div className={s.dashboard} data-risk={level}>
      <section className={s.summary} aria-label="Call controls">
        <div className={s.status}>
          <div className={s.heading}>
            <h2 role="status">{summary}</h2>
            <span className={s.badge}>{level ? riskLabel[level] : "Awaiting assessment"}</span>
          </div>
          <div className={s.substatus}>
            <span role="status">{pending && !call.ended ? pendingLabel[pending] : call.ended ? call.endReason : held ? "Hold confirmed" : "Call duration"}</span>
            {!call.ended && !pending && !held && <time>{clock(call.now - call.createdAt)}</time>}
            {left !== null && <span className={s.deadline}><Icon name="clock" size={15} />
              {left === 0 ? "0:00 · Awaiting confirmation" : `Auto end in ${clock(left)}`}
            </span>}
          </div>
        </div>
        <div className={s.controls}>
          {actions.map(([action, label]) => (
            <button type="button" key={action} data-action={action}
              disabled={!!call.ended || !!busy || call.pending?.action === action || disabled?.includes(action)}
              aria-busy={busy === action}
              onClick={() => onAction(action)}>
              <Icon name={action} />{label}
            </button>
          ))}
        </div>
        {currentAction && <div className={s.compactDecision}>{currentAction}</div>}
      </section>
      <div className={s.notices} role="alert">
        {error && <p>{error}</p>}
        {call.lastError && <p>Last error · {maskPhones(call.lastError)}</p>}
        {call.holdFailed && !held && !call.ended && <p>Automatic hold failed. Check the caller’s status.</p>}
        {call.transcription === "error" && <p>Transcription failed. Check the event log.</p>}
        {call.analysis === "unavailable" && !call.ended && <p>AI analysis unavailable. Using rules only.</p>}
        {call.risk?.aiInstruction && !call.ended && <p>The caller tried to instruct the screening AI. Risk is at least medium.</p>}
      </div>
      <section className={s.participants} aria-label="Participants">
        <Participant title="Caller" icon="phone" name={maskPhones(call.from) || "Unknown"} status={callerLabel[call.caller] + holdTime} />
        <Participant title="Protected person" icon="user" name={call.protectedName} status={protectedLabel[call.protected]} />
        {call.caregiverLeg && <Participant title="Caregiver" icon="people" name={call.caregiverName} status={call.caregiverLeg.replace("-", " ")} />}
      </section>
      <div className={s.columns}>
        <Transcript key={call.id} call={call} />
        <div className={s.side}>
          <Assessment call={call} simulation={simulation} />
          <Caregiver call={call}>{currentAction}</Caregiver>
        </div>
      </div>
      <section className={`${s.panel} ${s.events}`}>
        <h2><Icon name="history" size={20} />Event log <small>{simulation ? "Elapsed" : "UTC"}</small></h2>
        <div tabIndex={0} role="region" aria-label="Event log">
          {!call.events.length && <p className={s.dim}>No events yet</p>}
          {[...call.events].reverse().map((entry, i) => {
            const stamp = entry.match(/^(\d+:\d\d(?::\d\d)?) /)?.[0] ?? "";
            return <p key={i}><time>{stamp}</time><span>{maskPhones(entry.slice(stamp.length))}</span></p>;
          })}
        </div>
      </section>
    </div>
  );
}
