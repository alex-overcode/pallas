import { useLayoutEffect, useRef } from "react";
import { maskPhones } from "@/lib/redact";
import { mergeFragments } from "@/lib/transcript";
import type { OperatorView } from "@/lib/view";
import { Icon } from "./brand";
import { clock, riskTone } from "./call-state";
import s from "./dashboard.module.css";

export function Transcript({ call, paused }: { call: OperatorView; paused: boolean }) {
  const panel = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const last = call.transcript.at(-1);
  useLayoutEffect(() => {
    const node = panel.current;
    if (!node) return;
    function follow() {
      if (node && following.current) node.scrollTop = node.scrollHeight;
    }
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const node = panel.current;
    if (node && following.current) node.scrollTop = node.scrollHeight;
  }, [call.transcript.length, last?.text, call.partial, call.risk?.evidence]);

  const status = call.ended || call.caller === "ended" ? "Ended"
    : call.transcription === "error" ? "Error" : call.transcription === "stopped" ? "Stopped"
    : paused ? "Paused" : call.caller === "held" ? "On hold" : call.transcription === "on" ? "Listening" : "Off";
  const listening = status === "Listening";
  const evidence = call.risk?.evidence;
  const length = (call.endedAt ?? call.now) - call.createdAt;
  return (
    <section className={`card ${s.transcript}`} aria-label="Transcription">
      <div className={s.transcriptTitle}>
        <i><Icon name="phone" /></i>
        <div>
          <h2>{maskPhones(call.from) || "Unknown"} → {call.protectedName}</h2>
          <small>Caller transcript · {status}{(!call.ended || call.endedAt) && <> · <time>{clock(length)}</time></>}</small>
        </div>
      </div>
      <div ref={panel} className={s.lines} tabIndex={0} role="region" aria-label="Caller transcript"
        onScroll={(e) => {
          const el = e.currentTarget;
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
        }}>
        {!call.transcript.length && !call.partial && (
          <p>{listening ? "Listening for the caller…" : status === "Off" ? "Transcription has not started yet." : "No transcript available."}</p>
        )}
        {mergeFragments(call.transcript).map(({ t, text }, i) => {
          const start = evidence ? text.indexOf(evidence) : -1;
          return (
            <p className="rise" key={`${t}-${i}`} data-tone={start >= 0 && call.risk ? riskTone[call.risk.level] : undefined}>
              <time>{clock(t - call.createdAt)}</time>
              <span>{start >= 0 && evidence ?
                <>{text.slice(0, start)}<mark>{evidence}</mark>{text.slice(start + evidence.length)}</> : text}</span>
            </p>
          );
        })}
        {call.partial && <p className={s.partial} data-scanning={listening}><time>…</time><span>{call.partial}</span></p>}
        {listening && <div className={s.dots} aria-hidden="true"><i /><i /><i /></div>}
      </div>
      <p className={s.footnote}><Icon name="lock" size={14} />Only the caller’s side is transcribed.</p>
    </section>
  );
}
