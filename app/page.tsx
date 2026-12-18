import Link from "next/link";
import { Brand, Icon } from "./_pallas/brand";
import { HomeMotion } from "./_pallas/home-motion";
import { Medallion } from "./_pallas/medallion";
import s from "./home.module.css";

const steps = [
  ["wave", "Understand the request", "Pallas checks what the caller says for signs of pressure, requests for money or attempts to get a private code."],
  ["hold", "Pause the call", "If the risk is high, Pallas puts the caller on hold. Once the hold is confirmed, you hear a private warning."],
  ["people", "Bring in someone you trust", "Your trusted contact gets an alert. They can end the call, talk privately with you or reconnect the caller."],
] as const;


// Decorative engraved lines. The two sides share one path group.
function Crest() {
  return (
    <div className={s.portrait} aria-hidden="true">
      <div className={s.art}>
        <svg className={s.ribbons} viewBox="0 0 1440 300" fill="none">
          <defs>
            <g id="engraving">
              {Array.from({ length: 18 }, (_, i) =>
                <path key={i} d={`M-12 ${105 + 6*i} C170 ${-88 + 19*i} 300 ${385 - 16*i} 456 ${148 - 2*i} S648 ${162 + 9*i} 720 150`} />
              )}
            </g>
          </defs>
          <use href="#engraving" />
          <use href="#engraving" transform="translate(1440) scale(-1 1)" />
        </svg>
        <div className={s.orbit}><i /><i /></div>
        <Medallion />
      </div>
    </div>
  );
}

export default function Home() {
  const preview = process.env.VERCEL_ENV === "preview";
  return (
    <div className={s.home} id="top">
      <header className={s.header}>
        <Brand />
        <nav aria-label="Main">
          <a href="#top">Overview</a>
          <a href="#how-it-works">How it works</a>
        </nav>
        <a className="pill" href={preview ? "/demo" : "/operator"}>
          {preview ? "Dashboard demo" : "Operator dashboard"} <Icon name="diagonal" size={16} />
        </a>
      </header>
      <HomeMotion>
        <section className={s.hero} aria-labelledby="headline">
          <Crest />
          <div className={s.copy}>
            <div className="eyebrow">AI call protection</div>
            <h1 id="headline"><span>Wisdom on</span> <em>every call.</em></h1>
            <p>Pallas listens for signs of a phone scam, pauses suspicious calls and gives someone you trust time to help.</p>
            <div className={s.links}>
              <Link href="/demo" className="pill primary"><Icon name="play" size={16} /> Try a sample call</Link>
              <a href="#how-it-works" className="pill">How it works <Icon name="down" size={16} /></a>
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
          <div className="eyebrow">How it works</div>
          <h2 id="context-heading" data-reveal><span>The same words.</span> <em>Different intent.</em></h2>
          <div className={s.examples}>
            <div data-reveal>
              <figure className="card">
                <figcaption><Icon name="alert" /> A suspicious request</figcaption>
                <blockquote>“<span>Read me</span> the code we just sent.”</blockquote>
              </figure>
            </div>
            <div data-reveal>
              <figure className="card">
                <figcaption><Icon name="shield" /> Safety advice</figcaption>
                <blockquote>“<span>Never share</span> the code we just sent.”</blockquote>
              </figure>
            </div>
          </div>
          <ol className={`card ${s.steps}`} data-reveal>
            {steps.map(([icon, title, description]) => (
              <li key={icon} data-reveal>
                <span><Icon name={icon} size={22} /></span>
                <h3>{title}</h3>
                <p>{description}</p>
              </li>
            ))}
          </ol>
          <Link href="/demo" className="pill primary"><Icon name="play" size={16} /> Try a sample call</Link>
        </section>
      </HomeMotion>
      <footer className={s.footer}><Brand /><a href="#top">Back to top <Icon name="up" size={16} /></a></footer>
    </div>
  );
}
