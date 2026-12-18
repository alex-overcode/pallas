// What the phones hear. English for the jury, German for Austria;
// chosen by TRANSCRIPTION_LANGUAGE. If an MP3 is set in the matching
// *_AUDIO_URL variable, it is played instead of text-to-speech
// (the plan recommends pre-recorded MP3s to avoid delays).

import { env } from "./env";
import { url, type TwimlDoc } from "./twilio";

type Say = { text: string; language: "en-US" | "de-DE"; voice: string };

const TEXT = {
  en: {
    warning: (caregiver: string) =>
      `This call may be unsafe. We have paused the caller. Do not share codes or move money. ${caregiver} has been notified.`,
    wait: (caregiver: string) => `We have notified ${caregiver}. Please wait.`,
    pleaseHold: () => `Please stay on the line. We are checking this call.`,
    ended: (caregiver: string) => `We have ended the call. ${caregiver} will call you back.`,
    endedTimeout: (caregiver: string) => `We have ended the call to keep you safe. ${caregiver} will call you back.`,
    connectingCaregiver: (caregiver: string) => `Connecting you to ${caregiver}.`,
    caregiverUnreachable: (caregiver: string) => `We could not reach ${caregiver}. Please call them yourself. Goodbye.`,
    callerLeft: () => `The caller has hung up. You can hang up now.`,
    unavailable: () => `The person you are calling is not available. Goodbye.`,
    notConfigured: () => `Pallas is not configured yet.`,
  },
  de: {
    warning: (caregiver: string) =>
      `Dieser Anruf ist möglicherweise nicht sicher. Wir haben den Anrufer in die Warteschleife gesetzt. Geben Sie keine Codes weiter und überweisen Sie kein Geld. ${caregiver} wurde benachrichtigt.`,
    wait: (caregiver: string) => `Wir haben ${caregiver} benachrichtigt. Bitte warten Sie.`,
    pleaseHold: () => `Bitte bleiben Sie dran. Wir prüfen diesen Anruf.`,
    ended: (caregiver: string) => `Wir haben den Anruf beendet. ${caregiver} ruft Sie zurück.`,
    endedTimeout: (caregiver: string) =>
      `Wir haben den Anruf zu Ihrer Sicherheit beendet. ${caregiver} ruft Sie zurück.`,
    connectingCaregiver: (caregiver: string) => `Wir verbinden Sie mit ${caregiver}.`,
    caregiverUnreachable: (caregiver: string) =>
      `Wir konnten ${caregiver} nicht erreichen. Bitte rufen Sie selbst an. Auf Wiederhören.`,
    callerLeft: () => `Der Anrufer hat aufgelegt. Sie können jetzt auflegen.`,
    unavailable: () => `Die angerufene Person ist nicht erreichbar. Auf Wiederhören.`,
    notConfigured: () => `Pallas ist noch nicht eingerichtet.`,
  },
} as const;

export type Prompt = keyof (typeof TEXT)["en"];

/** Optional pre-recorded MP3 per prompt, e.g. WARNING_AUDIO_URL=/audio/warning-en.mp3 */
const AUDIO_ENV: Partial<Record<Prompt, string>> = {
  warning: "WARNING_AUDIO_URL",
  wait: "WAIT_AUDIO_URL",
  ended: "ENDED_AUDIO_URL",
};

export function prompt(name: Prompt): { play?: string; say?: Say } {
  const audio = AUDIO_ENV[name] && process.env[AUDIO_ENV[name]!];
  if (audio) return { play: audio.startsWith("http") ? audio : url(audio) };
  const lang = env.lang;
  return {
    say: {
      text: TEXT[lang][name](env.caregiverName),
      language: lang === "de" ? "de-DE" : "en-US",
      voice: lang === "de" ? "Polly.Vicki-Neural" : "Polly.Joanna-Neural",
    },
  };
}

/** Adds the prompt to a TwiML response as <Play> or <Say>. */
type SayAttributes = Exclude<Parameters<TwimlDoc["say"]>[0], string | undefined>;

export function speak(twiml: TwimlDoc, name: Prompt): void {
  const p = prompt(name);
  if (p.play) twiml.play(p.play);
  else if (p.say) twiml.say({ voice: p.say.voice, language: p.say.language } as SayAttributes, p.say.text);
}

/** Hints help speech recognition with scam vocabulary. */
export function transcriptionHints(): string {
  return env.lang === "de"
    ? "sicheres Konto, Überweisung, TAN, PIN, Bestätigungscode, Kriminalpolizei, Bankmitarbeiter, Sicherheitsabteilung, AnyDesk, Kaution"
    : "safe account, transfer, verification code, TAN, PIN, bank security, gift card, AnyDesk, TeamViewer, bail";
}

export const WAIT_MUSIC = "/audio/wait-music.mp3";
export const RINGBACK = "/audio/ringback.mp3";
