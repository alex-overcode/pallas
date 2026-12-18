import Image from "next/image";
import Link from "next/link";
import localFont from "next/font/local";
import { Brand, Icon } from "./_pallas/brand";
import { HomeMotion } from "./_pallas/home-motion";
import s from "./home.module.css";

const serif = localFont({
  src: "./_pallas/fonts/source-serif-italic.woff2",
  style: "italic",
  weight: "200 900",
  variable: "--editorial",
  display: "swap",
});

const steps = [
  ["wave", "Understand the request", "Pallas checks what the caller says for signs of pressure, requests for money or attempts to get a private code."],
  ["hold", "Pause the call", "If the risk is high, Pallas puts the caller on hold. Once the hold is confirmed, you hear a private warning."],
  ["people", "Bring in someone you trust", "Your trusted contact gets an alert. They can end the call, talk privately with you or reconnect the caller."],
] as const;

// Keep the lighting in the artwork's own coordinates so it follows every crop.
function Halo() {
  return (
    <svg aria-hidden="true" className={s.halo} viewBox="0 0 1939 811">
      <defs>
        <radialGradient id="halo-light">
          <stop stopColor="#fff8d6" />
          <stop offset=".09" stopColor="#ffd68a" stopOpacity=".84" />
          <stop offset=".35" stopColor="#f9aa45" stopOpacity=".24" />
          <stop offset="1" stopColor="#f7a940" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="halo-tail" x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="#f6b669" stopOpacity="0" />
          <stop offset=".7" stopColor="#ffd18a" stopOpacity=".58" />
          <stop offset="1" stopColor="#fff8df" />
        </linearGradient>
        <g id="halo-spark">
          <path d="M398.8 -185.95 A440 440 0 0 1 440 0" fill="none" stroke="url(#halo-tail)" strokeWidth="2.6" />
          <circle cx="440" r="44" fill="url(#halo-light)" />
          <path d="M440 -17Q441 -1 452 0Q441 1 440 17Q439 1 428 0Q439 -1 440 -17" fill="#fffae7" />
        </g>
      </defs>
      {/* The oval in the portrait has radii of 440 and 394 pixels. */}
      <g transform="translate(1386 342) scale(1 .89545)">
        <g className={s.orbit}>
          {Array.from({ length: 7 }, (_, i) => (
            <use key={i} href="#halo-spark" transform={`rotate(${i * 360 / 7})`} />
          ))}
        </g>
      </g>
    </svg>
  );
}

export default function Home() {
  const preview = process.env.VERCEL_ENV === "preview";

  return (
    <div className={`${s.home} ${serif.variable}`} id="top">
      <header className={s.header}>
        <Brand />
        <nav aria-label="Main">
          <a href="#how-it-works">How it works</a>
          <a className={s.dashboard} href={preview ? "/demo" : "/operator"}>
            {preview ? "Dashboard demo" : "Operator dashboard"} <Icon name="diagonal" size={16} />
          </a>
        </nav>
      </header>
      <HomeMotion>
        <section className={s.hero} aria-labelledby="headline">
          <div className={s.portrait}>
            <div className={s.art}>
              <Image src="/pallas/pallas-athena.png" alt="Athena in a bronze-trimmed helmet"
                fill sizes="(max-width: 700px) 209vw, (max-width: 950px) 1450px, (max-width: 1250px) 1620px, 130vw"
                preload fetchPriority="high" />
              <Halo />
              <div aria-hidden="true" className={s.dust} />
            </div>
          </div>
          <div className={s.copy}>
            <div className={s.eyebrow}><Icon name="wave" size={23} /> AI call protection</div>
            <h1 id="headline"><span>Wisdom on</span> <em>every call.</em></h1>
            <p>Pallas spots signs of a phone scam, pauses the call and gives someone you trust time to help.</p>
            <div className={s.links}>
              <Link href="/demo" className={s.primary}><Icon name="play" size={16} /> Try a sample call</Link>
              <a href="#how-it-works" className={s.secondary}>How it works <Icon name="down" size={16} /></a>
            </div>
          </div>
        </section>

        <section id="how-it-works" className={s.explainer} aria-labelledby="context-heading">
          <div className={s.divider} aria-hidden="true">
            <svg viewBox="0 0 240 60">
              {Array.from({ length: 61 }, (_, i) => {
                const h = 1 + (0.25 + 0.75 * Math.cos(i * 1.23) ** 2) * 25 * Math.exp(-(((i - 30) / 13) ** 2));
                return <path key={i} style={{ animationDelay: `${i * 14}ms` }} d={`M${4 * i} ${30 - h}v${2 * h}`} />;
              })}
            </svg>
          </div>
          <div className={s.eyebrow}>How it works</div>
          <h2 id="context-heading" data-reveal><span>The same words.</span> <em>Different intent.</em></h2>
          <div className={s.examples}>
            <div data-reveal>
              <figure>
                <figcaption><Icon name="alert" /> A suspicious request</figcaption>
                <blockquote>“<span>Read me</span> the code we just sent.”</blockquote>
              </figure>
            </div>
            <div data-reveal>
              <figure>
                <figcaption><Icon name="shield" /> Safety advice</figcaption>
                <blockquote>“<span>Never share</span> the code we just sent.”</blockquote>
              </figure>
            </div>
          </div>
          <ol className={s.steps} data-reveal>
            {steps.map(([icon, title, description]) => (
              <li key={icon} data-reveal>
                <span><Icon name={icon} size={22} /></span>
                <h3>{title}</h3>
                <p>{description}</p>
              </li>
            ))}
          </ol>
          <Link href="/demo" className={s.primary}><Icon name="play" size={16} /> Try a sample call</Link>
        </section>
      </HomeMotion>
      <footer className={s.footer}><Brand /><a href="#top">Back to top <Icon name="up" size={16} /></a></footer>
    </div>
  );
}
