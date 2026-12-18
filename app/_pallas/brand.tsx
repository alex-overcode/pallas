import Image from "next/image";
import Link from "next/link";
import s from "./brand.module.css";

export function Brand() {
  return (
    <Link href="/" className={s.brand} aria-label="Pallas home">
      <Image src="/pallas/owl.svg" alt="" width={28} height={28} unoptimized />
      PALLAS
    </Link>
  );
}

const paths = {
  expand: "M8 3H3v5M16 3h5v5M3 16v5h5m8 0h5v-5",
  police: "M12 2 3.5 5.5V11c0 5.5 4.5 9.5 8.5 11 4-1.5 8.5-5.5 8.5-11V5.5zM12 7l1.3 2.7 3 .4-2.2 2.1.5 3-2.6-1.4-2.6 1.4.5-3-2.2-2.1 3-.4z",
  arrow: "M3 12h18m-7-7 7 7-7 7",
  diagonal: "M5 19 19 5M6 5h13v13",
  down: "M12 3v18M5 14l7 7 7-7",
  up: "M12 21V3M5 10l7-7 7 7",
  wave: "M2 10v4m4-8v12m4-16v20m4-15v10m4-13v16m4-10v4",
  play: "M6 4.5a1 1 0 0 1 1.5-.86l13 7.5a1 1 0 0 1 0 1.72l-13 7.5A1 1 0 0 1 6 19.5z",
  shield: "M12 2 3.5 5.5V11c0 5.5 4.5 9.5 8.5 11 4-1.5 8.5-5.5 8.5-11V5.5zM8 12l2.5 2.5L16 9",
  hold: "M8.5 5v14m7-14v14",
  warn: "M2 10h4l13-6v15L6 14H2zm4 4 1 6h4l-1-4m12-7v5",
  reconnect: "M8 7H6a5 5 0 0 0 0 10h2M16 7h2a5 5 0 0 1 0 10h-2M7 12h10",
  end: "M2 16q-2-1 0-5 10-7 20 0 2 4 0 5l-4 1q-2 0-2-4-4-1-8 0 0 4-2 4z",
  alert: "M10.5 4a1.75 1.75 0 0 1 3 0L22 19q.8 2-1.5 2h-17Q1 21 2 19zM12 9v5m0 3v.2",
  user: "M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4 21a8 7 0 0 1 16 0",
  people: "M14 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM2 21a8 7 0 0 1 16 0M17 3.5a4 4 0 0 1 0 7.5m1 4a6 6 0 0 1 4 6",
  phone: "M8.6 3.2 10 7.5q.2 1-2.2 3a15 15 0 0 0 5.7 5.7Q15.5 13.8 16.5 14l4.3 1.4q1 .4 1 1.6v3q0 2-2 2C11 22 2 13 2 4.2q0-2 2-2h3q1.2 0 1.6 1z",
  history: "M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v5l3 2",
  restart: "M3 11a9 9 0 1 1 2 7M3 5v6h6",
  close: "M6 6l12 12M18 6 6 18",
  check: "m4 12 5 5L20 6",
  clock: "M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0ZM12 6v6l4 2",
  lock: "M5 10h14v11H5zM8 10V7a4 4 0 1 1 8 0v3m-4 5v2",
};

export function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24"
      fill={name === "play" ? "currentColor" : "none"} stroke="currentColor"
      strokeWidth={name === "hold" ? 3 : 1.7} strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  );
}
