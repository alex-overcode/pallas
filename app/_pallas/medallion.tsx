"use client";

import { useEffect, useRef } from "react";
import s from "./medallion.module.css";

export type Tone = "idle" | "info" | "safe" | "caution" | "threat";

export function Medallion({ tone = "info", still = false }: { tone?: Tone; still?: boolean }) {
  const avatar = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const video = avatar.current!;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let visible = true;
    function sync() {
      if (still || reduced.matches || !visible || document.hidden) video.pause();
      else void video.play().catch(() => { /* Keep the poster when autoplay is unavailable. */ });
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      sync();
    });
    observer.observe(video);
    reduced.addEventListener("change", sync);
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      observer.disconnect();
      reduced.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", sync);
      video.pause();
    };
  }, [still]);

  return (
    <div className={s.medal} data-tone={tone} data-still={still} aria-hidden="true">
      <video ref={avatar} muted loop playsInline preload="none"
        poster="/pallas/pallas-medallion-poster.png" src="/pallas/pallas-medallion.mp4" />
    </div>
  );
}
