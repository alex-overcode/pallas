// Live check of the Redis parts the test emulator only imitates: the Lua
// compare-and-set behind transition() (lib/state.ts), the per-call state lock
// and the SET NX claims.
//   UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... npm run test:redis:live
//
// Runs against a real Upstash database. Every key it writes contains
// "livetest-<run id>" and is deleted at the end, also on failure (including the
// op:<id>:<op id> markers transition() writes, listed with SCAN). It never
// touches calls:current or any real call. Every step runs even if an earlier
// one failed; each is reported. Not part of `npm run check` / CI.

import { randomBytes } from "node:crypto";

const url = process.env.UPSTASH_REDIS_REST_URL;
const token = process.env.UPSTASH_REDIS_REST_TOKEN;
if (!url || !token) {
  console.error("Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN to run the live Redis check.");
  process.exit(2);
}
// lib/state.ts prefers KV_REST_API_*: point those at the same database for this run.
process.env.KV_REST_API_URL = url;
process.env.KV_REST_API_TOKEN = token;

let failures = 0;
function check(ok: boolean, label: string, detail?: unknown) {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${!ok && detail !== undefined ? `\n       got: ${JSON.stringify(detail)}` : ""}`);
}
/** One step: an exception fails this step only, the run goes on. */
async function step(name: string, body: () => Promise<void>) {
  try {
    await body();
  } catch (err) {
    failures++;
    console.log(`  FAIL ${name}: unexpected error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function main() {
  const state = await import("../lib/state");
  const r = state.redis();
  const run = `livetest-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
  const keys = new Set<string>();
  /** A test call hash written directly (createCall would move calls:current). */
  async function testCall(name: string, fields: Record<string, unknown> = {}): Promise<string> {
    const id = `${run}-${name}`;
    for (const k of [`call:${id}`, `call:${id}:log`, `lock:${id}:state`, `lock:${id}:livetest`]) keys.add(k);
    await r.hset(`call:${id}`, { id, caller: "connected", protected: "connected", callerSid: id, conferenceName: `call-${id}`, ...fields });
    await r.expire(`call:${id}`, 600);
    return id;
  }
  /** Every key matching a SCAN pattern (all cursor pages). */
  async function scanKeys(pattern: string): Promise<string[]> {
    const found = new Set<string>();
    let cursor = "0";
    do {
      const [next, batch] = await r.scan(cursor, { match: pattern, count: 1000 });
      for (const k of batch) found.add(k);
      cursor = String(next);
    } while (cursor !== "0");
    return [...found];
  }
  const t0 = Date.now();
  await r.ping();
  console.log(`Live Redis check, key prefix ${run} (one round trip ~${Date.now() - t0} ms)`);

  try {
    console.log("Atomic transition (Lua compare-and-set + state lock)");
    const id = await testCall("call");

    await step("first transition", async () => {
      const res = await state.transition(id, () => ({ caller: "held", heldAt: 123 }));
      check(res?.changed === true && res.after.v === 1, "first transition applied, version 0 -> 1", res?.after.v);
      const call = await state.getCall(id);
      check(call?.caller === "held" && Number(call.heldAt) === 123 && Number(call.v) === 1, "fields stored by the script", call);
      check((await r.exists(`lock:${id}:state`)) === 0, "state lock released by the script");
    });

    await step("delete and JSON", async () => {
      await state.transition(id, () => ({ heldAt: null, decision: { action: "end", by: "caregiver", at: 1, status: "sending" } }));
      const call = await state.getCall(id);
      check(call?.heldAt === undefined && call?.decision?.status === "sending", "null deletes a field (HDEL), objects round-trip as JSON", call);
    });

    await step("stale version", async () => {
      const v = Number((await state.getCall(id))?.v);
      const stale = await r.eval<unknown[], number>(state.TRANSITION_SCRIPT, [`call:${id}`, `lock:${id}:state`], [String(v - 1), "", 1, "caller", "connected"]);
      check(stale === -1, "stale version: script refuses the write (-1)", stale);
      check((await state.getCall(id))?.caller === "held", "refused write changed nothing");
    });

    await step("lock ownership", async () => {
      await r.set(`lock:${id}:state`, "someone-else", { px: 5_000 });
      const v = Number((await state.getCall(id))?.v);
      const ok = await r.eval<unknown[], number>(state.TRANSITION_SCRIPT, [`call:${id}`, `lock:${id}:state`], [String(v), "not-the-owner", 1, "partial", "x"]);
      check(ok === v + 1 && (await r.get(`lock:${id}:state`)) === "someone-else", "a write never releases a lock it does not own");
      const unlocked = await r.eval<unknown[], number>(state.UNLOCK_SCRIPT, [`lock:${id}:state`], ["not-the-owner"]);
      check(unlocked === 0 && (await r.exists(`lock:${id}:state`)) === 1, "unlock with the wrong token does nothing");
      await r.eval(state.UNLOCK_SCRIPT, [`lock:${id}:state`], ["someone-else"]);
      check((await r.exists(`lock:${id}:state`)) === 0, "unlock with the owner's token releases");
    });

    await step("missing call", async () => {
      keys.add(`call:${run}-missing`).add(`lock:${run}-missing:state`);
      const missing = await state.transition(`${run}-missing`, () => ({ caller: "held" }));
      check(missing === null && (await r.exists(`call:${run}-missing`)) === 0, "missing call: no write, key not created (-2)");
      check((await r.exists(`lock:${run}-missing:state`)) === 0, "missing call: lock released");
    });

    await step("updateCall version", async () => {
      const v = Number((await state.getCall(id))?.v);
      await state.updateCall(id, { lastError: "bump" });
      check(Number((await state.getCall(id))?.v) === v + 1, "updateCall also bumps the version");
    });

    await step("20 parallel writers", async () => {
      const c = await testCall("twenty", { endedAt: 0 });
      const start = Date.now();
      const results = await Promise.allSettled(
        Array.from({ length: 20 }, () => state.transition(c, (x) => ({ endedAt: Number(x.endedAt ?? 0) + 1 }))),
      );
      const failed = results.filter((x) => x.status === "rejected");
      const call = await state.getCall(c);
      check(failed.length === 0, `20 parallel transitions over the network: none fails (${Date.now() - start} ms)`, failed.map((f) => (f as PromiseRejectedResult).reason?.message));
      check(Number(call?.endedAt) === 20 - failed.length && Number(call?.v) === 20 - failed.length, "none lost, version advanced once per transition", call);
      check((await r.exists(`lock:${c}:state`)) === 0, "state lock released after the burst");
    });

    // A real HIGH burst on one call: the status callback, the transcription (engine HIGH claim),
    // the operator, the caregiver and the deadline all write at the same moment. Five rounds.
    for (let round = 1; round <= 5; round++) {
      await step(`HIGH burst ${round}`, async () => {
        const c = await testCall(`burst${round}`, { deadlineAt: 1 });
        const start = Date.now();
        const decision = (by: "caregiver" | "timeout") => (x: { decision?: unknown }) =>
          x.decision ? null : { decision: { action: "end" as const, by, at: Date.now(), status: "sending" as const } };
        const results = await Promise.allSettled([
          state.transition(c, () => ({ caller: "held", confSeq: 7, warnAfterHold: null })), // status callback
          state.transition(c, (x) => (x.highAt ? null : { highAt: Date.now() })), // transcription -> engine HIGH
          state.transition(c, () => ({ pending: { action: "warn", at: Date.now(), by: "operator" } })), // operator
          state.transition(c, decision("caregiver")), // caregiver
          state.transition(c, decision("timeout")), // deadline
        ]);
        const failed = results.filter((x) => x.status === "rejected");
        const call = await state.getCall(c);
        const decided = results.filter((x, i) => i >= 3 && x.status === "fulfilled" && x.value?.changed).length;
        check(failed.length === 0, `HIGH burst ${round}: all 5 writers went through (${Date.now() - start} ms)`, failed.map((f) => (f as PromiseRejectedResult).reason?.message));
        check(
          call?.caller === "held" && Number(call.confSeq) === 7 && !!call.highAt && call.pending?.action === "warn",
          `HIGH burst ${round}: every writer's fields are there`,
          call,
        );
        check(decided === 1 && (call?.decision?.by === "caregiver" || call?.decision?.by === "timeout"), `HIGH burst ${round}: exactly one decision (${call?.decision?.by})`, decided);
        check(Number(call?.v) === 4, `HIGH burst ${round}: version +4 (the losing decision wrote nothing)`, call?.v);
        check((await r.exists(`lock:${c}:state`)) === 0, `HIGH burst ${round}: state lock released`);
      });
    }

    console.log("SET NX claims");
    const sid = `${run}-sid`;
    const seen = `${run}-seen`;
    keys.add(`incoming:${sid}`).add(`seen:${seen}`);
    await step("incoming claim", async () => {
      check((await state.claimIncoming(sid)) === true, "first incoming claim wins");
      check((await state.claimIncoming(sid)) === false, "second incoming claim loses");
      await state.saveIncomingTwiml(sid, "<Response><Hangup/></Response>");
      check((await state.incomingTwiml(sid)) === "<Response><Hangup/></Response>", "stored TwiML read back as a string");
    });
    await step("firstTime", async () => {
      const claims = await Promise.all([1, 2, 3, 4, 5].map(() => state.firstTime(seen)));
      check(claims.filter(Boolean).length === 1, "5 parallel firstTime claims: exactly one wins", claims);
    });
    await step("lock", async () => {
      check((await state.lock(id, "livetest", 5_000)) === true && (await state.lock(id, "livetest", 5_000)) === false, "lock is exclusive");
      const ttl = await state.lockTtl(id, "livetest");
      check(ttl > 0 && ttl <= 5_000, "lock expires (PTTL)", ttl);
    });
  } finally {
    // transition() leaves an op:<call id>:<op id> marker per applied change (PX 120 s).
    // The ids are random, so list them by the run prefix and delete them too.
    let markers: string[] = [];
    try {
      markers = await scanKeys(`op:${run}-*`);
      check(markers.length > 0, `cleanup: listed ${markers.length} op: marker keys written by transition()`);
    } catch (err) {
      check(false, "cleanup: list op: marker keys", err instanceof Error ? err.message : String(err));
    }
    const all = [...keys, ...markers];
    for (let i = 0; i < all.length; i += 500) await r.del(...all.slice(i, i + 500)).catch(() => undefined);
    let left = 0;
    for (let i = 0; i < all.length; i += 500) left += await r.exists(...all.slice(i, i + 500)).catch(() => 1);
    check(left === 0, `cleanup: none of the ${all.length} test keys left (${markers.length} op: markers)`, left);
    const stray = await scanKeys(`*${run}*`).catch((err) => [`scan failed: ${err instanceof Error ? err.message : String(err)}`]);
    check(stray.length === 0, "cleanup: no key with this run's id left anywhere", stray.slice(0, 5));
  }

  console.log(`\n${failures === 0 ? "All live Redis checks passed" : `${failures} check(s) failed`}`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
