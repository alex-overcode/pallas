"use client";

import { useEffect, useRef, type ReactNode } from "react";
import s from "../home.module.css";

const fraction = (value: number) => Math.min(1, Math.max(0, value)).toFixed(4);

export function HomeMotion({ children }: { children: ReactNode }) {
  const main = useRef<HTMLElement>(null);

  useEffect(() => {
    const root = main.current!;
    const portrait = root.querySelector<HTMLElement>(`.${s.portrait}`)!;
    const headline = root.querySelector("h1")!;
    const divider = root.querySelector<HTMLElement>(`.${s.divider}`)!;
    const reveals = Array.from(root.querySelectorAll<HTMLElement>("[data-reveal]"));
    const motion = window.matchMedia("(prefers-reduced-motion: no-preference)");
    let frame = 0;
    let extreme = window.scrollY;
    let direction = "down";

    // Measure the stationary wrappers together before moving any children.
    function paint() {
      frame = 0;
      const { scrollY, innerHeight } = window;
      const image = portrait.getBoundingClientRect();
      const title = headline.getBoundingClientRect();
      const waveY = divider.getBoundingClientRect().top;
      const boxes = reveals.map((element) => element.getBoundingClientRect());

      portrait.style.setProperty("--travel", fraction(-image.top / image.height));
      portrait.toggleAttribute("data-away", image.bottom <= 0);
      headline.style.setProperty("--depart", fraction(.12 - title.top / title.height));

      // Ignore small trackpad reversals so the wave finishes its sweep.
      extreme = direction === "down" ? Math.max(extreme, scrollY) : Math.min(extreme, scrollY);
      if (Math.abs(scrollY - extreme) > 42) {
        direction = direction === "down" ? "up" : "down";
        extreme = scrollY;
      }
      if (waveY < -48 || waveY >= innerHeight) {
        divider.removeAttribute("data-pulse");
      } else if ((direction === "up" || scrollY > 12) && waveY < innerHeight - 36 && divider.dataset.pulse !== direction) {
        divider.dataset.pulse = direction;
      }

      reveals.forEach((element, index) => {
        const { top, bottom, height } = boxes[index];
        const last = element.dataset.reveal;
        const reenter = last === "above" || last === "entered-up";
        const state = bottom <= 0 ? "above" : top >= innerHeight ? "below" : reenter ? "entered-up" : "entered";
        if (state !== last) element.dataset.reveal = state;
        // The last part of each reveal follows the viewport on the way back
        // up, including on screens tall enough to keep the heading in view.
        const distance = Math.min(height, innerHeight * .12, 88);
        element.style.setProperty("--fold", fraction(1 - (innerHeight - top) / distance));
      });
    }

    function schedule() {
      if (!frame) frame = requestAnimationFrame(paint);
    }

    function stop() {
      cancelAnimationFrame(frame);
      frame = 0;
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      portrait.style.removeProperty("--travel");
      portrait.removeAttribute("data-away");
      headline.style.removeProperty("--depart");
      divider.removeAttribute("data-pulse");
      reveals.forEach((element) => {
        element.dataset.reveal = "";
        element.style.removeProperty("--fold");
      });
    }

    function sync() {
      if (!motion.matches) return stop();
      paint();
      window.addEventListener("scroll", schedule, { passive: true });
      window.addEventListener("resize", schedule);
    }

    sync();
    motion.addEventListener("change", sync);
    return () => {
      motion.removeEventListener("change", sync);
      stop();
    };
  }, []);

  return <main ref={main}>{children}</main>;
}
