"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Brand, Icon } from "./brand";
import { Medallion } from "./medallion";
import { PoliceSimulation } from "./police-simulation";
import s from "./dashboard.module.css";

interface ConsoleProps {
  children: ReactNode;
  scenarios?: ReactNode;
  playback?: ReactNode;
  active?: boolean;
}

export function Console({ scenarios, playback, active = true, children }: ConsoleProps) {
  const [presenting, setPresenting] = useState(false);

  useEffect(() => {
    function exit(event: KeyboardEvent) {
      if (event.key !== "Escape" || document.querySelector("dialog[open]")) return;
      setPresenting(false);
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    }
    function sync() {
      if (!document.fullscreenElement) setPresenting(false);
    }
    document.addEventListener("keydown", exit);
    document.addEventListener("fullscreenchange", sync);
    return () => {
      document.removeEventListener("keydown", exit);
      document.removeEventListener("fullscreenchange", sync);
      if (document.fullscreenElement === document.documentElement) void document.exitFullscreen().catch(() => undefined);
    };
  }, []);

  function toggle() {
    setPresenting(!presenting);
    if (!presenting) {
      window.scrollTo({ top: 0 });
      // Keep the larger layout even if the device doesn't support fullscreen.
      void document.documentElement.requestFullscreen?.().catch(() => undefined);
    } else if (document.fullscreenElement) void document.exitFullscreen();
  }

  return (
    <div className={s.console} data-presenting={presenting}>
      <header className={s.header} id="overview">
        <div className={s.brand}>
          <Brand />
          <span className={s.access}>
            <Icon name={scenarios ? "play" : "lock"} size={scenarios ? 12 : 15} />
            {scenarios ? "Demo mode" : "Operator"}
          </span>
        </div>
        {scenarios ? <div className={s.tabs} role="group" aria-label="Demo scenario">{scenarios}</div>
          : active && <nav className={s.tabs} aria-label="Call sections">
            <a href="#overview">Live call</a><a href="#timeline">Timeline</a><a href="#family">Family</a>
          </nav>}
        <div className={s.tools}>
          {playback}
          <button type="button" className="pill" aria-label={presenting ? "Exit presentation" : "Presentation mode"}
            aria-pressed={presenting} onClick={toggle}>
            <Icon name={presenting ? "close" : "expand"} size={16} /><span>{presenting ? "Exit" : "Presentation"}</span>
          </button>
        </div>
      </header>
      <main className={s.main}>{children}</main>
    </div>
  );
}

export function EmptyState({ loading, error }: { loading: boolean; error: string | null }) {
  return (
    <section className={s.hero} role="status">
      <Medallion tone={error ? "caution" : "info"} />
      <h1>{error ? "I can’t load the call." : loading ? "I’m checking for a call." : "I’m ready for the next call."}</h1>
      <p className={s.voice}>{error ? `${error}. Retrying automatically.` : "Incoming calls will appear here automatically."}</p>
      <PoliceSimulation />
    </section>
  );
}
