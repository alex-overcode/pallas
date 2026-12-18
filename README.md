# Pallas

Pallas listens to phone calls to an older adult, spots signs of a scam, and puts the caller on hold until someone the family trusts decides what to do. Built with Twilio (calls, transcription, SMS), Next.js on Vercel, Upstash Redis, Upstash QStash, Claude, and optional Telegram alerts.

## How a call works

1. Caller (A) dials the Twilio number → `POST /api/voice/incoming`. A joins conference `call-<CallSid>`, hears ringback, and live transcription of A starts.
2. The server dials the protected person (B) into the same conference (`/api/voice/twiml/join`).
3. Twilio posts A’s phrases to `/api/transcription`. Each final phrase runs the risk engine (at most once every 2 s per call).
4. Risk engine: rules (`lib/risk/rules.ts`) + Claude (`lib/risk/claude.ts`, 5 s timeout) → policy (`lib/risk/policy.ts`).
5. On HIGH (once per call): hold A → after Twilio confirms, B hears a private warning and soft music (or, with `PALLAS_ENABLED=true`, talks to the Pallas voice agent — see below) → the caregiver gets an alert with a link to `/d/<token>`.
6. The caregiver chooses **End the call**, **Talk to …**, or **Reconnect**. No answer within 90 s ends the caller’s leg automatically.

The operator page `/operator` (password `OPERATOR_PASSWORD`) shows status, live transcript, risk level with reasons, event log, and four buttons: Hold caller, Warn, Reconnect, End. Statuses change only after Twilio confirms them; errors surface on the page.

The homepage (`/`) introduces Pallas. `/demo` is a scripted sample call that needs no phones or secrets. On Vercel Preview deploys, the header points at `/demo` instead of `/operator`.

## Layout

```
app/
  page.tsx                           Pallas homepage
  demo/                              scripted sample call (no phones)
  operator/page.tsx                  operator dashboard
  d/[token]/page.tsx                 caregiver decision page (mobile)
  api/voice/incoming/route.ts        inbound call → TwiML (conference + transcription), dial B
  api/voice/status/route.ts          conference and leg status; confirms actions
  api/voice/twiml/[action]/route.ts  join, warn, wait, wait-loop, ended, caregiver, pallas, pallas-done, music
  api/transcription/route.ts         Twilio transcript → Redis → risk engine
  api/decision/route.ts              caregiver page: state and decisions
  api/calls/[id]/route.ts            call state for the operator (id=current → latest)
  api/internal/deadline/route.ts     caregiver timeout via QStash (signed)
  api/internal/cleanup/route.ts      30 s after end: both legs closed and confirmed
  api/operator/action/route.ts       operator buttons
  api/telegram/webhook/route.ts      Telegram button presses
  api/pallas/context/route.ts        context for the Pallas voice agent (GET, X-Pallas-Secret)
lib/
  twilio.ts      client, signature check, TwiML
  state.ts       Redis call state (24 h TTL); transition() is the only phase change
  background.ts  work after the response (after() on Vercel)
  calls.ts       hold / warn / reconnect / end
  decision.ts    HIGH action, caregiver decision, timeout
  scheduler.ts   delayed jobs via Upstash QStash (90 s timeout)
  sms.ts         one-time link (128-bit, 15 min) and SMS
  voice.ts       phone prompts (en / de), transcription hints
  notify/        caregiver alert channels (SMS, Telegram)
  risk/          rules, Claude, policy, orchestration
proxy.ts         Basic auth for /operator and its API
instrumentation.ts  required env check on server start
public/audio/    ringback and wait music
public/pallas/   brand assets
tests/risk-cases.json   risk fixture calls (en, de, ru)
scripts/         offline harness, simulate, regression and Telegram tools
```

## Run locally

```bash
npm install
cp .env.example .env.local   # fill in
npm run dev
```

Checks that need no phones or live keys:

```bash
npm run test:risk        # rules + policy on the fixture calls
npm run simulate         # full call path with fakes
npm run test:calls       # regressions: throttle, hold failures, timeout, races, retries
npm run test:frontend    # homepage / demo unit tests
npm run test:risk:live   # also hits Claude (needs ANTHROPIC_API_KEY)
npm run test:redis:live  # Lua transition() and SET NX on real Upstash
npm run typecheck        # next typegen && tsc (works on a clean clone)
npm run test:telegram    # alert channels and Telegram bot (fake Bot API)
npm run check            # typecheck, lint, frontend, risk, simulate, calls, reaudit, telegram
npm run build
```

`simulate` exercises the real route handlers; Twilio and Redis are replaced by recording stubs.

## Deploy and Twilio

1. Import the repo on Vercel, set variables from `.env.example`, and add Upstash Redis and QStash from the Marketplace (QStash provides `QSTASH_TOKEN` and the signing keys). When `QSTASH_TOKEN` is set, both `QSTASH_CURRENT_SIGNING_KEY` and `QSTASH_NEXT_SIGNING_KEY` are required or the server will not start.
2. `PUBLIC_BASE_URL` must be the exact https origin of the deployment (Twilio signature checks use it). Without a valid value the server refuses to start (`instrumentation.ts`), same as other required variables.
3. Twilio → Phone Numbers → your number → Voice Configuration → A call comes in → Webhook `https://<host>/api/voice/incoming`, HTTP POST.
4. Fallback if the app is down (failed deploy, Vercel timeout, answer slower than 15 s): Twilio Console → TwiML Bins → create Bin `pallas-fallback`:

   ```xml
   <?xml version="1.0" encoding="UTF-8"?>
   <Response>
     <!-- Unprotected: A is connected straight to B. Use the same number as PROTECTED_PERSON_PHONE. -->
     <Dial timeout="30" timeLimit="900">+43XXXXXXXXX</Dial>
     <Say language="en-US">The person you are calling is not available. Goodbye.</Say>
   </Response>
   ```

   Then the number → Voice Configuration → **Primary handler fails** → TwiML Bin → `pallas-fallback`. The call still connects, but Pallas is not listening.

The inbound webhook answers quickly: state is written with a 3 s bound, B is dialed after the response (`after()`). If Upstash is down, the app does the same as the Bin: connects A to B directly. Network calls are bounded: Redis 2 s per request (up to 2 quick retries), Twilio REST 5 s, QStash 3 s, Claude 5 s.

## Caregiver alerts: Telegram and SMS

SMS from a US Twilio number into Austria often fails; Ukraine is unreliable. The caregiver can get a Telegram message with buttons **End call**, **Talk to \<name\>**, **Reconnect**, and an **Open details** link to the decision page.

`CAREGIVER_CHANNELS` is a comma list: `telegram`, `sms`, or `telegram,sms`. Default is `sms`. Channels are sent independently: one failure does not block the others, the hold, or the operator link. Each channel’s result (safe codes only, e.g. `TG_403`) shows on the operator page under Alerts.

The message uses fixed text and category labels only — no transcript, no phone numbers. A button carries an opaque short ref `g:<8 chars>:<e|t|r>` mapped to the call on the server; the decision token never goes into Telegram. Presses use the same decision logic as the page (first decision wins, not before a confirmed hold, deadline). The message text updates to the outcome only after Twilio confirms; buttons are removed then.

### Telegram setup

1. In Telegram open **@BotFather** → `/newbot` → name and username (must end in `bot`). The token (`123456789:AA...`) is `TELEGRAM_BOT_TOKEN`. Never commit or print it.
2. The caregiver opens the bot (`t.me/<username>`) and taps **Start**. Without that the bot cannot write to them.
3. Pick a webhook secret: 16–256 characters of `A-Z a-z 0-9 _ -`, e.g. `openssl rand -hex 32` → `TELEGRAM_WEBHOOK_SECRET`.
4. Learn the caregiver chat id (locally, with real env values):

   ```bash
   TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... PUBLIC_BASE_URL=https://<host> npm run telegram:setup
   ```

   The script (a) deletes the webhook and prints chat id and name for everyone who pressed Start; (b) sets webhook `PUBLIC_BASE_URL/api/telegram/webhook` with the secret and `allowed_updates: ["callback_query","message"]`; (c) prints `getWebhookInfo`. It never prints the token. Put the chat id into `TELEGRAM_CAREGIVER_CHAT_ID`.
5. On Vercel set `CAREGIVER_CHANNELS=telegram` (or `telegram,sms`), `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CAREGIVER_CHAT_ID`, `TELEGRAM_WEBHOOK_SECRET`, then redeploy. If `CAREGIVER_CHANNELS` includes `telegram` and any of the three variables is missing (or the chat id is not numeric, or the secret is invalid), the server will not start.
6. Smoke test: `TELEGRAM_BOT_TOKEN=... TELEGRAM_CAREGIVER_CHAT_ID=... npm run telegram:test` — a test message with a **Test button** arrives; pressing it answers “Test button works ✓” when the webhook and secret match.

The webhook always answers 200 (otherwise Telegram retries) but does nothing without a matching `X-Telegram-Bot-Api-Secret-Token` or when the press is not from `TELEGRAM_CAREGIVER_CHAT_ID`. Optional: `TELEGRAM_THREAD_ID` (alerts go to that forum topic; presses from other topics are refused) and `TELEGRAM_ALLOWED_USER_IDS` (comma list; only these users may press). Every refused request logs one line with the reason only — `[telegram] webhook rejected: bad secret` (or `wrong chat`, `wrong thread`, `unknown user`, `unknown or expired callback`, …) — and an accepted press logs `[telegram] webhook accepted: action=end call=<call id>`. No secret, chat id, user id or callback data is logged. If presses do nothing and Vercel shows no such lines at all, the webhook points elsewhere: check `getWebhookInfo`. Re-run `telegram:setup` after changing the deploy URL or secret. While a webhook is set, `getUpdates` does not work — that is why the setup script deletes it first.

## Pallas voice agent (optional)

With `PALLAS_ENABLED=true`, the protected person talks to the Pallas voice agent while the caller is on hold, instead of hearing the recorded warning. Off by default; with `PALLAS_ENABLED=false` (or unset) the flow is exactly as described above.

| Variable | Meaning |
|---|---|
| `PALLAS_ENABLED` | `true` turns the agent on. Default `false`. |
| `PALLAS_DIAL_TARGET` | The agent: an E.164 number (`+43…`, dialled as `<Number>`) or a `sip:` URI (`<Sip>`). |
| `PALLAS_API_SECRET` | Shared secret the agent sends in `X-Pallas-Secret` to read its context. |
| `PALLAS_ANSWER_TIMEOUT_SECONDS` | Ring time for the agent before the recorded warning takes over. Default `10`. |

If `PALLAS_ENABLED=true` but the target or the secret is missing (or the target is neither E.164 nor `sip:`), the server logs `[pallas] … using the recorded warning` at start and on every HIGH call, and uses the recorded warning. It does not refuse to start.

Flow:

1. After a HIGH hold is confirmed, B is redirected to `/api/voice/twiml/pallas`: `<Dial>` the target with `timeout` = `PALLAS_ANSWER_TIMEOUT_SECONDS`, `callerId` = `TWILIO_PHONE_NUMBER`, `hangupOnStar` (B can press `*` to leave), `timeLimit` 600 s, `action` = `/api/voice/twiml/pallas-done`. B's leg is `with_agent`; the operator page, the caregiver page and the Telegram alert show “Maria is talking to Pallas” (the Telegram buttons stay).
2. `/api/voice/twiml/pallas-done`:
   - agent did not answer (`busy`, `no-answer`, `failed`, `canceled`): the recorded warning, then the waiting loop (`Pallas agent unavailable: <status>`);
   - agent answered and the call is over (the agent hung up or B pressed `*`): if nobody has decided yet, B is put through to the caregiver exactly like **Talk to …**, with actor `pallas` (`Pallas agent finished -> connecting caregiver`). The caller is ended — or, if the caller already hung up while B talked to the agent, B is still put through to the caregiver;
   - a decision already exists (caregiver, operator or the timeout's "talk"): that is followed, as in every waiting loop. The first decision wins; repeated callbacks change nothing. B is never reconnected to the caller by the agent's end;
   - caller gone and the agent never answered: B hears that the caller left, as before.
3. The caregiver's End / Talk / Reconnect interrupt the agent: they redirect B's leg, which ends the agent call.
4. The 90 s timeout does **not** interrupt the agent. While B is with the agent it records `talk` (by `timeout`), ends only the caller's leg and leaves B with Pallas; when the agent call ends (answered or not), `pallas-done` follows that decision and B is put through to the caregiver. Telegram, the caregiver page and the operator page say so. Without the waiting loop, the timeout is triggered by the QStash job (scheduled with the alert, as before) and by the operator and caregiver page polls. If `QSTASH_TOKEN` is not set, the call's event log says that the timeout relies on the page polls while B talks to Pallas.

Agent context: `GET /api/pallas/context` with header `X-Pallas-Secret: <PALLAS_API_SECRET>` (compared in constant time; anything else → 401, and one log line with the reason only). Redis only, no Claude or Twilio calls. Answer:

```json
{ "protected_name": "Maria", "caregiver_name": "Anna", "risk_level": "HIGH",
  "risk_summary": "The caller asks to move or hand over money; asks for codes or passwords.",
  "caregiver_decision": "none" }
```

`risk_summary` uses the fixed category labels only — no transcript, no phone numbers. `caregiver_decision` is `none`, `end`, `talk` or `reconnect`. Without a call at the agent the answer is 200 with generic defaults (`risk_level: "unknown"`), so the agent always gets something. There are no POST endpoints.

Tests: `npm run test:pallas` (offline). `scripts/snapshots/high-flow-pallas-off.json` is the HIGH flow recorded before the agent existed; the test checks that `PALLAS_ENABLED=false` still produces exactly that (re-record with `ONLY=P0 SNAPSHOT=write npm run test:pallas` only for an intended change of the flow).

## Design notes

- Call id is the caller’s CallSid.
- Hang-up counts as success only when Twilio reports a final status for the leg (retries + fetch). Operator End without confirmation is 502. After end, a QStash job (30 s) and the operator poll close both legs until Twilio confirms (`legsClosed`).
- Every phase change (engine, operator, caregiver, Twilio) goes through `transition()`: writers for one call queue behind a short lock (`SET NX PX` with an owner token), and the write is a compare-and-set on version in one Lua script. Budget is 12 s including lock wait. Failures are never silent: caregiver decision → 503, timeout → 503 (QStash retries), operator → 5xx, engine retries next round, Twilio/TwiML → `lastError` on the operator page.
- `AMD_ENABLED` (default `true`): voicemail detection on B. A `machine` result is trusted only for B’s own call, within 8 s of B joining, and before HIGH / hold / decision / caregiver talk.
- B’s call uses async AMD so B joins immediately; a later machine/fax result ends B and A hears “not available”.
- A repeated `/api/voice/incoming` with the same CallSid does not dial B twice (`SET NX` claim).
- B is never left in silence after a confirmed hold: warning (HIGH) or “please stay on the line” with music; each music loop also delivers a decision or “caller hung up” if a redirect failed.
- Caregiver timeout 90 s: QStash delayed message to `/api/internal/deadline` (signed only). Waiting-loop (~12 s) and page polls are a second path. Without `QSTASH_TOKEN` only those fire.
- If Claude is slow or missing, rules alone decide: HIGH only with two different HIGH request categories; otherwise at most MEDIUM. Mentions are not requests.
- Prompt injection: Claude may raise risk, not lower it below rules (capped at MEDIUM). Addressing the screening AI floors at MEDIUM.
- Privacy: server logs mask phones and keep only error codes (`lib/redact.ts`). SMS/Telegram use fixed category labels, never free model text. The decision page polls with the token in the POST body; GET with the token in the URL is refused.
- Phone prompts use Twilio Polly; optional `*_AUDIO_URL` MP3s override them.
- Transcription language is `TRANSCRIPTION_LANGUAGE` (default `en-US`). Rules match en, de, and ru together because callers switch languages. SMS and the decision page are English.
