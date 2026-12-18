// Shared test harness: an in-memory Upstash REST emulator and a fake Twilio
// REST client that records every request. Used by scripts/simulate.ts and
// scripts/test-calls.ts. Nothing here talks to Twilio, Upstash or Anthropic.

import http from "node:http";
import type { AddressInfo } from "node:net";

// ---------- In-memory Upstash REST emulator ----------
type Value = string | string[] | Map<string, string>;
const db = new Map<string, Value>();
const expiry = new Map<string, number>();

function alive(key: string) {
  const exp = expiry.get(key);
  if (exp !== undefined && Date.now() > exp) {
    db.delete(key);
    expiry.delete(key);
  }
  return db.has(key);
}

function hash(key: string): Map<string, string> {
  if (!alive(key)) db.set(key, new Map());
  return db.get(key) as Map<string, string>;
}

/** Lua scripts the app sends with EVAL, emulated by name (first line `-- pallas:<name>`). */
const scripts: Record<string, (keys: string[], args: string[]) => unknown> = {};
export function emulateScript(name: string, fn: (keys: string[], args: string[]) => unknown) {
  scripts[name] = fn;
}
export const store = { alive, hash, db, expiry };

// Same contracts as TRANSITION_SCRIPT and UNLOCK_SCRIPT in lib/state.ts (the Lua itself does not run here).
/** How often the transition script refused a write because another writer got there first (-1). */
export const casStats = { conflicts: 0, applied: 0 };
let forceConflict = false;
/** Make every compare-and-set lose (as if another writer always got there first). */
export function setForceConflict(on: boolean) {
  forceConflict = on;
}
emulateScript("transition", ([key, lockKey, opKey], args) => {
  if (forceConflict && alive(key)) return -1;
  const release = () => {
    if (args[1] !== "" && lockKey && alive(lockKey) && db.get(lockKey) === args[1]) db.delete(lockKey);
  };
  if (!alive(key)) {
    release();
    return -2;
  }
  const h = db.get(key) as Map<string, string>;
  if ((h.get("v") ?? "0") !== args[0]) {
    casStats.conflicts++;
    return -1;
  }
  casStats.applied++;
  const n = Number(args[2]);
  for (let i = 0; i < n; i++) h.set(args[3 + i * 2], args[4 + i * 2]);
  for (const field of args.slice(3 + n * 2)) h.delete(field);
  const v = Number(h.get("v") ?? 0) + 1;
  h.set("v", String(v));
  if (opKey) {
    db.set(opKey, "1");
    expiry.set(opKey, Date.now() + 120_000);
  }
  release();
  return v;
});
// Same contract as APPEND_PHRASE_SCRIPT in lib/state.ts.
emulateScript("append-phrase", ([listKey, seqKey, dedupKey], [phrase, ttl]) => {
  if (dedupKey && alive(dedupKey)) return [Number(db.get(dedupKey)), 1];
  if (!alive(listKey)) db.set(listKey, []);
  (db.get(listKey) as string[]).push(phrase);
  expiry.set(listKey, Date.now() + Number(ttl) * 1000);
  const idx = Number(alive(seqKey) ? db.get(seqKey) : 0) + 1;
  db.set(seqKey, String(idx));
  expiry.set(seqKey, Date.now() + Number(ttl) * 1000);
  if (dedupKey) {
    db.set(dedupKey, String(idx));
    expiry.set(dedupKey, Date.now() + Number(ttl) * 1000);
  }
  return [idx, 0];
});
emulateScript("unlock", ([key], [token]) => {
  if (alive(key) && db.get(key) === token) {
    db.delete(key);
    return 1;
  }
  return 0;
});

function run(cmd: (string | number | null)[]): unknown {
  const [name, ...a] = cmd.map((c) => (c === null ? "" : String(c)));
  const key = a[0];
  switch (name.toLowerCase()) {
    case "set": {
      const opts = a.slice(2).map((s) => s.toLowerCase());
      if (opts.includes("nx") && alive(key)) return null;
      if (opts.includes("xx") && !alive(key)) return null;
      const old = alive(key) ? (db.get(key) as string) : null;
      db.set(key, a[1]);
      if (!opts.includes("keepttl")) expiry.delete(key);
      const ex = opts.indexOf("ex");
      const px = opts.indexOf("px");
      if (ex >= 0) expiry.set(key, Date.now() + Number(a[2 + ex + 1]) * 1000);
      if (px >= 0) expiry.set(key, Date.now() + Number(a[2 + px + 1]));
      return opts.includes("get") ? old : "OK";
    }
    case "ping":
      return "PONG";
    case "get":
      return alive(key) ? (db.get(key) as string) : null;
    case "getdel": {
      const v = alive(key) ? (db.get(key) as string) : null;
      db.delete(key);
      return v;
    }
    case "incr": {
      const n = Number(alive(key) ? db.get(key) : 0) + 1;
      db.set(key, String(n));
      return n;
    }
    case "del":
      return a.filter((k) => alive(k) && db.delete(k)).length;
    case "exists":
      return a.filter((k) => alive(k)).length;
    case "expire":
      if (!alive(key)) return 0;
      expiry.set(key, Date.now() + Number(a[1]) * 1000);
      return 1;
    case "pttl": {
      if (!alive(key)) return -2;
      const exp = expiry.get(key);
      return exp === undefined ? -1 : Math.max(0, exp - Date.now());
    }
    case "hset": {
      const h = hash(key);
      for (let i = 1; i < a.length; i += 2) h.set(a[i], a[i + 1]);
      return (a.length - 1) / 2;
    }
    case "hsetnx": {
      const h = hash(key);
      if (h.has(a[1])) return 0;
      h.set(a[1], a[2]);
      return 1;
    }
    case "hget":
      return alive(key) ? ((db.get(key) as Map<string, string>).get(a[1]) ?? null) : null;
    case "hdel": {
      if (!alive(key)) return 0;
      const h = db.get(key) as Map<string, string>;
      return a.slice(1).filter((f) => h.delete(f)).length;
    }
    case "hincrby": {
      const h = hash(key);
      const n = Number(h.get(a[1]) ?? 0) + Number(a[2]);
      h.set(a[1], String(n));
      return n;
    }
    case "hgetall": {
      if (!alive(key)) return [];
      return [...(db.get(key) as Map<string, string>).entries()].flat();
    }
    case "rpush": {
      if (!alive(key)) db.set(key, []);
      const l = db.get(key) as string[];
      l.push(...a.slice(1));
      return l.length;
    }
    case "lrange": {
      if (!alive(key)) return [];
      const l = db.get(key) as string[];
      const n = l.length;
      let start = Number(a[1]);
      let stop = Number(a[2]);
      if (start < 0) start = Math.max(0, n + start);
      if (stop < 0) stop = n + stop;
      return l.slice(start, stop + 1);
    }
    case "ltrim": {
      if (!alive(key)) return "OK";
      const l = db.get(key) as string[];
      const n = l.length;
      let start = Number(a[1]);
      let stop = Number(a[2]);
      if (start < 0) start = Math.max(0, n + start);
      if (stop < 0) stop = n + stop;
      db.set(key, l.slice(start, stop + 1));
      return "OK";
    }
    case "scan": {
      // One pass, cursor "0" at once (allowed by SCAN's contract). MATCH glob: * and ? only.
      const m = a.findIndex((x, i) => i > 0 && x.toLowerCase() === "match");
      const glob = m > 0 ? a[m + 1] : "*";
      const re = new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
      return ["0", [...db.keys()].filter((k) => alive(k) && re.test(k))];
    }
    case "eval": {
      const [script, numKeys, ...rest] = a;
      const n = Number(numKeys);
      const tag = /--\s*pallas:([\w-]+)/.exec(script)?.[1];
      const fn = tag ? scripts[tag] : undefined;
      if (!fn) throw new Error(`emulator: unknown script ${tag ?? script.slice(0, 40)}`);
      return fn(rest.slice(0, n), rest.slice(n));
    }
    default:
      throw new Error(`emulator: unsupported command ${name}`);
  }
}

let redisMode: "ok" | "error" | "hang" = "ok";
/** Simulate an Upstash outage: every request fails, or never answers. */
export function setRedisMode(mode: "ok" | "error" | "hang") {
  redisMode = mode;
}

type CmdPredicate = (cmd: string[]) => boolean;
const faults: { pred: CmdPredicate; times: number; kind: "drop" | "fail" }[] = [];
/**
 * Run the next `times` matching commands but drop the HTTP answer (the socket
 * closes), like a lost response: the client retries a write that already happened.
 */
export function dropResponse(pred: CmdPredicate, times = 1) {
  faults.push({ pred, times, kind: "drop" });
}
/** Answer the next `times` requests containing a matching command with 503 (nothing executed). */
export function failRedis(pred: CmdPredicate, times = 1) {
  faults.push({ pred, times, kind: "fail" });
}
/** Remove every pending injected Redis fault. */
export function clearRedisFaults() {
  faults.length = 0;
}
/** Matches a command by name and an argument substring, e.g. cmdMatch("eval", "highAt"). */
export const cmdMatch = (name: string, needle?: string): CmdPredicate => (cmd) =>
  cmd[0]?.toLowerCase() === name && (!needle || cmd.slice(1).some((a) => String(a).includes(needle)));
function takeFault(cmds: string[][]): "drop" | "fail" | null {
  const f = faults.find((x) => x.times > 0 && cmds.some((c) => x.pred(c)));
  if (!f) return null;
  f.times--;
  return f.kind;
}

let latency = { ms: 0, jitter: 0 };
/**
 * Simulate the network to a real Upstash region: each request waits half of
 * `ms` (+ up to `jitter`) before it runs and half before its answer, like a
 * round trip. 0 = in-process speed (the default).
 */
export function setRedisLatency(ms: number, jitter = 0) {
  latency = { ms, jitter };
}
const halfTrip = () => new Promise((r) => setTimeout(r, (latency.ms + Math.random() * latency.jitter) / 2));

const server = http.createServer(async (req, res) => {
  if (redisMode === "hang") return; // never answers: the client's own timeout must fire
  if (latency.ms) await halfTrip();
  if (redisMode === "error") {
    res.statusCode = 503;
    res.end(JSON.stringify({ error: "Service unavailable" }));
    return;
  }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    res.setHeader("Content-Type", "application/json");
    try {
      const parsed = JSON.parse(body);
      const multi = req.url?.startsWith("/pipeline") || req.url?.startsWith("/multi-exec");
      const cmds = (multi ? parsed : [parsed]) as (string | number | null)[][];
      const fault = takeFault(cmds.map((c) => c.map((x) => (x === null ? "" : String(x)))));
      if (fault === "fail") {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: "Service unavailable (injected)" }));
        return;
      }
      const out = multi ? cmds.map((c) => ({ result: run(c) })) : { result: run(cmds[0]) };
      if (fault === "drop") {
        req.socket.destroy(); // executed, answer lost
        return;
      }
      if (latency.ms) await halfTrip();
      res.end(JSON.stringify(out));
    } catch (e) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: String(e) }));
    }
  });
});

/** A SID of the real shape (prefix + 32 hex digits), e.g. sid("CA", 7). */
export function sid(prefix: "CA" | "CF", n: number): string {
  return `${prefix}${n.toString(16).padStart(32, "0")}`;
}
export const CONF = sid("CF", 1);

// ---------- Fake Twilio REST client ----------
/** Every Twilio request that succeeded, as one readable line. */
export const requests: string[] = [];
/** Requests the fake rejected on purpose (failure injection). */
export const failed: string[] = [];
/** Call status as Twilio would report it from calls(sid).fetch(). */
export const callStatus = new Map<string, string>();

interface FailRule {
  pattern: RegExp;
  times: number;
  /** applied: Twilio performed the request, only the answer failed (counted in `requests`). */
  error: { message: string; code?: number; status?: number; applied?: boolean };
}
const failRules: FailRule[] = [];

/** Make the next `times` requests matching `pattern` fail like a Twilio API error. */
export function failNext(pattern: RegExp, times = 1, error: FailRule["error"] = { message: "Injected failure", code: 20500, status: 500 }) {
  failRules.push({ pattern, times, error });
}
export function clearFailures() {
  failRules.length = 0;
}

let delayMs = 0;
/** Slow down every Twilio request (to test timeouts). */
export function setTwilioDelay(ms: number) {
  delayMs = ms;
}

const afterHooks: { pattern: RegExp; fn: () => void; once: boolean }[] = [];
/** Run `fn` right after the first (or every) successful Twilio request matching `pattern`. */
export function afterTwilio(pattern: RegExp, fn: () => void, once = true) {
  afterHooks.push({ pattern, fn, once });
}

async function record(line: string): Promise<void> {
  if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  const rule = failRules.find((r) => r.times > 0 && r.pattern.test(line));
  if (rule) {
    rule.times--;
    failed.push(line);
    if (rule.error.applied) requests.push(line);
    throw Object.assign(new Error(rule.error.message), rule.error);
  }
  requests.push(line);
  for (const h of [...afterHooks]) {
    if (!h.pattern.test(line)) continue;
    if (h.once) afterHooks.splice(afterHooks.indexOf(h), 1);
    h.fn();
  }
}

/** Participant hold state as Twilio would report it. */
export const participantHold = new Map<string, boolean>();
let holdEcho = { update: false, fetch: false };
/**
 * Mirror real Twilio: participants.update answers with `hold`, participants.fetch reports it.
 * Off by default, so tests that confirm holds through the participant-hold callback keep that path.
 */
export function setParticipantHoldEcho(on: boolean, which: { update?: boolean; fetch?: boolean } = {}) {
  holdEcho = { update: on && (which.update ?? true), fetch: on && (which.fetch ?? true) };
}

let outboundSeq = 0;
const TERMINAL = ["completed", "canceled", "failed", "busy", "no-answer"];
export const fakeTwilio = {
  calls: Object.assign(
    (sid: string) => ({
      update: async (opts: Record<string, unknown>) => {
        await record(`calls(${sid}).update ${JSON.stringify(opts)}`);
        if (typeof opts.status === "string") callStatus.set(sid, opts.status);
        return { sid, status: callStatus.get(sid) ?? "in-progress" };
      },
      fetch: async () => {
        await record(`calls(${sid}).fetch`);
        return { sid, status: callStatus.get(sid) ?? "in-progress" };
      },
    }),
    {
      create: async (opts: Record<string, unknown>) => {
        await record(`calls.create to=${opts.to} url=${opts.url}${opts.machineDetection ? ` amd=${opts.machineDetection}` : ""}${opts.asyncAmd ? ` async=${opts.asyncAmd} amdCallback=${opts.asyncAmdStatusCallback}` : ""}`);
        const created = sid("CA", 0xb0000 + ++outboundSeq);
        callStatus.set(created, "queued");
        return { sid: created };
      },
    },
  ),
  conferences: Object.assign(
    (sid: string) => ({
      update: async (opts: Record<string, unknown>) => {
        await record(`conferences(${sid}).update ${JSON.stringify(opts)}`);
        return {};
      },
      participants: (p: string) => ({
        update: async (opts: Record<string, unknown>) => {
          try {
            await record(`conferences(${sid}).participants(${p}).update ${JSON.stringify(opts)}`);
          } catch (err) {
            // "applied" failures: Twilio did it, only the answer got lost (e.g. a timeout).
            if ((err as { applied?: boolean }).applied && typeof opts.hold === "boolean") participantHold.set(p, opts.hold);
            throw err;
          }
          if (typeof opts.hold === "boolean") participantHold.set(p, opts.hold);
          // Real Twilio answers with the participant, hold included; the default fake says nothing.
          return holdEcho.update && typeof opts.hold === "boolean" ? { hold: opts.hold } : {};
        },
        fetch: async () => {
          await record(`conferences(${sid}).participants(${p}).fetch`);
          return holdEcho.fetch ? { hold: participantHold.get(p) ?? false } : {};
        },
      }),
    }),
    { list: async () => [{ sid: CONF }] },
  ),
  messages: {
    create: async (opts: { to: string; body: string }) => {
      await record(`messages.create to=${opts.to} body=${opts.body}`);
      return { sid: "SMfake" };
    },
  },
};
export const isTerminal = (s: string | undefined) => !!s && TERMINAL.includes(s);

/** Fake QStash: records delayed messages instead of sending them. */
export const scheduled: { url: string; body: unknown; delay: number }[] = [];
let publishFailures = 0;
/** Make the next `n` QStash publishes fail. */
export function failNextPublish(n = 1) {
  publishFailures = n;
}
export const fakeScheduler = {
  async publish(url: string, body: unknown, delaySeconds: number) {
    if (publishFailures > 0) {
      publishFailures--;
      throw Object.assign(new Error("QStash publish failed"), { status: 500 });
    }
    scheduled.push({ url, body, delay: delaySeconds });
  },
};

// ---------- Checks ----------
let failures = 0;
export function check(ok: boolean, label: string, detail?: unknown) {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${!ok && detail !== undefined ? `\n       got: ${JSON.stringify(detail)}` : ""}`);
}
export const took = (pattern: RegExp) => requests.some((r) => pattern.test(r));
export const count = (pattern: RegExp) => requests.filter((r) => pattern.test(r)).length;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const BASE = "https://pallas.example";
export const TEST_ENV = {
  PUBLIC_BASE_URL: BASE,
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test-auth-token",
  TWILIO_PHONE_NUMBER: "+15555550100",
  PROTECTED_PERSON_PHONE: "+43660000001",
  CAREGIVER_PHONE: "+43660000002",
  PROTECTED_PERSON_NAME: "Maria",
  CAREGIVER_NAME: "Anna",
  TRANSCRIPTION_LANGUAGE: "en-US",
  KV_REST_API_TOKEN: "test",
  CAREGIVER_TIMEOUT_SECONDS: "90",
  QSTASH_CURRENT_SIGNING_KEY: "sig_current_test_key",
  QSTASH_NEXT_SIGNING_KEY: "sig_next_test_key",
};

/** Starts the emulator and points the app at it. Call before importing app modules. */
export async function start(opts: { skipSignature?: boolean } = {}): Promise<void> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  Object.assign(process.env, TEST_ENV, { KV_REST_API_URL: `http://127.0.0.1:${port}` });
  if (opts.skipSignature !== false) process.env.SKIP_TWILIO_SIGNATURE = "1";
  else delete process.env.SKIP_TWILIO_SIGNATURE;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.QSTASH_TOKEN;
}

/** A request signed the way QStash signs it (HS256 JWT over the URL and the body hash). */
export async function qstashRequest(path: string, body: string, opts: { key?: string; url?: string } = {}) {
  const { SignJWT } = await import("jose");
  const { createHash } = await import("node:crypto");
  const target = opts.url ?? `${BASE}${path}`;
  const jwt = await new SignJWT({ body: createHash("sha256").update(body).digest("base64url") })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer("Upstash")
    .setSubject(target)
    .setIssuedAt()
    .setNotBefore(Math.floor(Date.now() / 1000) - 1)
    .setExpirationTime("5m")
    .setJti(`msg_${Math.random().toString(36).slice(2)}`)
    .sign(new TextEncoder().encode(opts.key ?? TEST_ENV.QSTASH_CURRENT_SIGNING_KEY));
  return new Request(`${BASE}${path}`, { method: "POST", body, headers: { "upstash-signature": jwt } });
}

export function finish(label: string): never {
  console.log(`\n${failures === 0 ? `All ${label} checks passed` : `${failures} check(s) failed`}`);
  server.close();
  process.exit(failures ? 1 : 0);
}

export function twilioPost(path: string, params: Record<string, string>, headers: Record<string, string> = {}) {
  return new Request(`${BASE}${path}`, { method: "POST", body: new URLSearchParams(params), headers });
}
