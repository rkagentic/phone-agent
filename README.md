# phone-agent

A real-time voice AI agent that answers phone calls for a fictional bike repair shop, Northgate Cycle Works. Twilio streams the caller's audio over a WebSocket. The server transcribes it with Deepgram's streaming speech-to-text and answers with Claude, which streams its reply and calls tools for opening hours, free slots, bookings and a hand-off stub. Deepgram Aura speaks the reply one sentence at a time, in the 8 kHz μ-law format Twilio plays, so the server never resamples audio. If the caller talks over the agent, playback stops, the in-flight LLM and TTS requests are cancelled, and the model is told what the caller actually heard. Each call is stored in MongoDB with its transcript, tool calls, interruptions and a per-turn latency breakdown. An Angular dashboard shows calls live as they happen. The stack is MongoDB, Express, Angular and Node, all in TypeScript.

> **What was verified, and what was not.** The pipeline, barge-in, tools, persistence, dashboard and Docker stack were exercised with fake providers and a fake Twilio client (see [Testing](#testing)). **No live Twilio, Deepgram or Claude call was made during development or verification**: no accounts or API keys were used. The Twilio message schema and the Deepgram STT and Aura API shapes were taken from the official documentation (linked in comments in `server/src/twilio/` and `server/src/providers/`). The Claude adapter is tested against the real `@anthropic-ai/sdk` with a stubbed HTTP layer. To run a real call, follow [Live call](#live-call-twilio--deepgram--claude).

## Audio pipeline

```mermaid
flowchart LR
  caller([Caller]) <-->|phone network| twilio[Twilio Voice]
  twilio -.->|"call setup: POST /twilio/voice"| webhook["TwiML webhook<br/>Connect + Stream"]
  twilio -->|"media, mark echoes<br/>(WebSocket, μ-law 8 kHz)"| ws["Media stream<br/>handler"]
  ws -->|caller audio| stt[Deepgram live STT]
  stt -->|"utterance end,<br/>caller speech"| session["CallSession<br/>turn state machine"]
  session -->|utterance| llm["Claude<br/>streamed, tool use"]
  llm <-->|tool_use / tool_result| tools[Tools]
  tools <--> mongo[(MongoDB)]
  llm -->|text deltas| chunker[Sentence chunker]
  chunker -->|sentences| tts["Deepgram Aura<br/>μ-law 8 kHz out"]
  tts -->|audio bytes| framer["20 ms framer<br/>+ marks"]
  framer -->|"media, mark, clear"| twilio
  session -->|"transcript, tool calls,<br/>turn metrics"| mongo
  session -.->|SSE| dashboard[Angular dashboard]
```

## One turn, with a barge-in

```mermaid
sequenceDiagram
  participant C as Caller
  participant T as Twilio
  participant S as Server
  participant D as Deepgram STT
  participant L as Claude
  participant A as Deepgram Aura

  C->>T: "Any tune-up slots tomorrow?"
  T->>S: media frames (μ-law)
  S->>D: audio
  D-->>S: speech_final (or UtteranceEnd): t0
  Note over S: listening → thinking
  S->>L: messages.stream(history + utterance)
  L-->>S: first text delta (llmFirstTokenMs)
  L-->>S: tool_use find_available_slots
  S->>S: run tool (MongoDB)
  S->>L: tool_result, continue streaming
  S->>A: POST /v1/speak (first sentence)
  A-->>S: first audio bytes (ttsFirstByteMs)
  Note over S: thinking → speaking
  S->>T: media frames (firstAudioSentMs), mark t1-s0
  S->>A: next sentence
  S->>T: media frames, mark t1-s1
  T-->>S: mark t1-s0 (sentence 1 has played)
  C->>T: caller talks over the agent
  T->>S: media frames
  S->>D: audio
  D-->>S: interim transcript with words
  Note over S: speaking → interrupted
  S->>T: clear
  S--xL: abort stream
  S--xA: abort request
  Note over S: heard = sentences whose marks came back (t1-s0)<br/>record interruption, interrupted → listening
  T-->>S: mark t1-s1 (echoed by the clear, ignored)
  D-->>S: speech_final: the next turn starts
```

## How it works

**Answering a call.** Twilio POSTs to `/twilio/voice`. The server replies with `<Connect><Stream url="wss://…/twilio/media">`, which turns the call into a bidirectional Media Stream. Stream URLs cannot carry a query string, so the per-call values go in `<Parameter>`s: an HMAC token bound to the CallSid, plus the caller's numbers. The WebSocket handler checks the token on the `start` message and closes the socket with code 1008 if it is wrong. When `TWILIO_AUTH_TOKEN` is set, the webhook also requires a valid `X-Twilio-Signature`.

**Hearing the caller.** Inbound `media` frames carry base64 μ-law at 8 kHz, and they go to Deepgram's live endpoint unchanged (`encoding=mulaw&sample_rate=8000`). Turn-taking follows Deepgram's documented recipe:
- Finalised segments are buffered until `speech_final`.
- An `UtteranceEnd` with no preceding `speech_final` also ends the utterance, which covers noisy lines where endpointing never fires.
- The first interim transcript with at least `BARGE_IN_MIN_WORDS` words counts as "caller started speaking". Deepgram's raw voice-activity event is not used, so a cough or line noise does not cut the agent off.

**Thinking.** Each call has one Claude conversation, streamed with the official SDK.
- The system prompt is short and written for speech: one to three sentences, no markdown, times said aloud, and "let me check" before using a tool. It is built once per call and never changed, and the history is append-only, so the prompt-cached prefix stays valid across turns.
- Tool inputs are validated with Zod before anything runs. Invalid input goes back to the model as an error `tool_result`.
- A reply gets at most four model rounds, and each round can call tools. If a response hit `max_tokens`, its tool calls are not run.
- On a `refusal` stop, the partial output is dropped and a fixed line is spoken.

**Speaking.** Text deltas feed a sentence chunker:
- It knows about abbreviations, initials and decimals.
- It force-splits long runs at a comma or space.
- It strips markdown that would be read aloud.

Each sentence becomes one Aura request with `encoding=mulaw&sample_rate=8000&container=none`. The response body is streamed straight into a 20 ms framer (160 bytes per frame), so audio starts before synthesis finishes. Sentences are synthesised in order. The next request starts as soon as the previous one has finished streaming, while Twilio is still playing it. After each sentence the server sends a Twilio `mark` (`t{turn}-s{n}`), and after the reply it sends `t{turn}-end`. Twilio echoes a mark once the audio before it has played. The final mark moves the state machine from `speaking` back to `listening`.

**Barge-in.** If the caller speaks while the agent is `thinking` or `speaking`, the server:
- sends Twilio `clear`
- aborts the LLM stream and any TTS request through a shared `AbortController`
- works out what the caller heard: the sentences whose marks Twilio had already echoed
- stores that in the interruption record, together with everything that was generated
- tells the model about it, by prepending a note to the next user message

Any `tool_use` blocks left unanswered by the abort get error results, so the conversation stays valid.

**Turn state machine.** `listening → thinking → speaking → listening`, with `interrupted` reachable from `thinking` and `speaking`, and `ended` from anywhere. It is a pure transition table (`server/src/call/turn-state.ts`). Events that do not apply in the current state are ignored, which is what makes late marks and late STT events harmless.

**Tools.** All four run against the same shop configuration (`server/src/business/shop.ts`):
- `get_opening_hours`
- `find_available_slots`
- `book_appointment`
- `transfer_to_human`

Bookings use a 30-minute grid with two mechanics ("bays"). A booking claims every 30-minute block it covers by inserting deterministic `_id`s (`date|bay|block`) into `slot_claims`. A duplicate-key error means another booking won that block: the server releases the blocks it already claimed and tries the next bay. Concurrent bookings therefore cannot double-book, without needing a replica set or transactions. `transfer_to_human` is a stub: it records the request on the call and nothing more.

**Metrics.** Each turn stores three timestamps, in milliseconds from `t0`:
- `llmFirstTokenMs`: the first text delta from the LLM
- `ttsFirstByteMs`: the first audio byte from TTS
- `firstAudioSentMs`: the first media frame written to the Twilio socket

For caller turns, `t0` is when the STT end-of-utterance event arrived. For the greeting, it is when the greeting started.

**Persistence and live view.** Each call is one MongoDB document (`calls`). The server keeps it in memory during the call, writes it back with coalesced `replaceOne`s, and publishes every change on an in-process event bus. The dashboard API serves list and detail views, and two Server-Sent Events streams (`/api/calls/stream`, `/api/calls/:id/stream`), coalesced to at most one event per call every 100 ms.

**Fake providers.** `PROVIDER_MODE=fake` replaces Deepgram and Claude with in-process fakes:
- STT: energy-based detection of loud audio that "hears" lines from a script.
- LLM: a keyword-rule model that calls the real tools.
- TTS: a tone whose length depends on the text.

Fake mode exists for tests, CI and offline demos. To make sure it cannot be mistaken for production:
- It must be chosen explicitly; the default is `live`, which refuses to start without `DEEPGRAM_API_KEY`.
- The server logs a warning at startup.
- `/api/health` reports `providerMode: "fake"`.
- Every call stores `providerMode`.
- The dashboard shows a banner and per-call labels.
- `npm run fake-call` refuses to run against a server that is not in fake mode.

## Quickstart

Requirements: Docker with Compose v2, and Node 24 to run the smoke script. The stack uses host ports **27119** (MongoDB), **4200** (server) and **4201** (dashboard).

### Offline demo (fake providers, no accounts)

```bash
PROVIDER_MODE=fake docker compose up -d --build --wait
cd server && npm ci && npm run fake-call -- --url http://localhost:4200
cd .. && docker compose down -v     # when done
```

Open http://localhost:4201 (before `down`) to see the call just placed, with its latency breakdown.

`fake-call` dials the server the way Twilio would:
- POSTs the webhook and opens the media stream.
- Sends tone "speech" and simulates playback, echoing marks.
- Barges in on the second answer.
- Checks what was stored, then prints the per-turn timings.

With fake providers those timings measure only this server's pipeline, not any real STT, LLM or TTS.

### Local development

From the repo root, in three terminals:

```bash
docker compose up -d mongo                         # MongoDB on localhost:27119
cd server && npm ci && PROVIDER_MODE=fake npm run dev   # API + media stream on :4200
cd web && npm ci && npm start                           # dashboard on :4201, proxies /api to :4200
```

### Live call (Twilio + Deepgram + Claude)

Not exercised by the author (see the note at the top). The steps:

1. **Accounts.**
   - A Twilio account with a voice-capable phone number.
   - A Deepgram API key.
   - Anthropic credentials: when you run the server directly, `ant auth login` (Claude Console sign-in) or `ANTHROPIC_API_KEY`; inside Docker, `ANTHROPIC_API_KEY`.
2. **Configure.**
   ```bash
   cp .env.example .env
   ```
   Then edit `.env`:
   - Set `DEEPGRAM_API_KEY` and `ANTHROPIC_API_KEY`.
   - Keep `PROVIDER_MODE=live`.
   - Set `TWILIO_AUTH_TOKEN` to your account's auth token, to verify webhook signatures.
3. **Start the stack.** `docker compose up -d --build --wait`. The server refuses to start in live mode without `DEEPGRAM_API_KEY`.
4. **Expose port 4200 over HTTPS.** Twilio needs a public `https`/`wss` URL, for example `ngrok http 4200`. Put the forwarding URL in `.env` as `PUBLIC_URL=https://<id>.ngrok-free.app`, then `docker compose up -d server` to apply it. `PUBLIC_URL` builds the `wss://` stream URL, and it is the URL Twilio signs, so it must be exactly what Twilio calls.
5. **Point the number at the server.** In the Twilio console, open Phone Numbers, then your number, then Voice Configuration, and set "A call comes in" to Webhook `https://<id>.ngrok-free.app/twilio/voice`, method `HTTP POST`.
6. **Call the number.** Watch the call at http://localhost:4201. Server logs: `docker compose logs -f server`.

## Configuration

All settings are environment variables read by the server (`server/src/config.ts`). Docker Compose reads `.env` from the repo root; `npm run dev` reads `server/.env`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PROVIDER_MODE` | `live` | `live`: Deepgram + Claude. `fake`: scripted in-process fakes for tests and demos. |
| `PUBLIC_URL` | derived from request | Public `https` base URL that Twilio reaches. Used for the `wss://` stream URL and signature checks. |
| `ANTHROPIC_API_KEY` | none | Claude credentials, read by the SDK. Without it, the SDK falls back to other configured credentials such as an `ant auth login` profile. |
| `ANTHROPIC_MODEL` | `claude-opus-5-5` | Model ID. See [Design decisions](#design-decisions-and-trade-offs). |
| `ANTHROPIC_EFFORT` | `low` | `output_config.effort`: `low`, `medium`, `high`, `xhigh` or `max`. |
| `ANTHROPIC_MAX_TOKENS` | `16000` | Per-request output cap, which includes thinking. |
| `ANTHROPIC_REFUSAL_FALLBACK` | on for supported models | `default` sends `fallbacks: "default"` (beta `server-side-fallback-2026-07-01`); `off` disables it. |
| `DEEPGRAM_API_KEY` | none | Required in `live` mode. |
| `DEEPGRAM_STT_MODEL` | `nova-3` | Streaming STT model. |
| `DEEPGRAM_ENDPOINTING_MS` | `300` | Silence that ends a phrase (`endpointing`). |
| `DEEPGRAM_UTTERANCE_END_MS` | `1000` | Word gap for `UtteranceEnd`. Deepgram's minimum is 1000. |
| `DEEPGRAM_TTS_MODEL` | `aura-2-thalia-en` | Aura voice. |
| `BARGE_IN_MIN_WORDS` | `1` | Words in an interim transcript before caller speech interrupts the agent. |
| `TWILIO_AUTH_TOKEN` | none | When set, `/twilio/voice` requires a valid `X-Twilio-Signature`. |
| `STREAM_TOKEN_SECRET` | random per process | HMAC key for the per-call stream token. Set it if the webhook and the stream could hit different server processes. |
| `DASHBOARD_BASIC_AUTH` | none | `user:password`. When set, `/api/*` (except `/api/health`) requires HTTP basic auth. |
| `BUSINESS_TIMEZONE` | `America/New_York` | Shop time zone for hours and bookings. |
| `MONGODB_URI` | `mongodb://localhost:27119/phone_agent` | Compose overrides it to the `mongo` service. |
| `PORT` / `HOST` | `4200` / `0.0.0.0` | HTTP and WebSocket listener. |
| `LOG_LEVEL` | `info` | pino level. |

## Viewing latency metrics

- **Dashboard.** Open a call at http://localhost:4201. "Latency per turn" draws one stacked bar per turn: LLM first token, then first sentence + TTS, then framing + send. It shows the median time to first audio over completed caller turns, and a table with the exact cumulative values.
- **API.** `GET /api/calls/:id` returns `turns[].metrics` with `llmFirstTokenMs`, `ttsFirstByteMs`, `firstAudioSentMs` and `endOfSpeechAt`.
- **MongoDB.** `mongosh mongodb://localhost:27119/phone_agent --eval 'db.calls.find({}, {"turns.index": 1, "turns.metrics": 1}).sort({startedAt: -1}).limit(1)'`.

These numbers start when the STT end-of-utterance event arrives. They do not include the endpointing silence before it (`DEEPGRAM_ENDPOINTING_MS`), the network path from Twilio, or Twilio's own playback buffering. A caller's perceived latency is larger.

## Testing

```bash
cd server
npm run lint && npm run typecheck && npm run format:check
npm run test:unit            # no external services
docker compose up -d mongo   # from the repo root; integration tests use localhost:27119 (or MONGODB_URI)
npm run test:integration

cd ../web
npm run lint && npm test && npm run build   # Vitest + jsdom, headless
```

**Server unit tests** (`server/test/unit`):
- μ-law encode/decode, framing and silence padding.
- The sentence chunker.
- The turn state machine, including every barge-in transition.
- Tool argument validation.
- Booking rules and conflicts.
- Deepgram URL building and utterance tracking.
- Twilio TwiML, signatures and message parsing.
- The Claude adapter, driven through the real SDK with canned SSE responses. It covers request shape, append-only history, abort, `max_tokens` and refusal.
- `CallSession`, including barge-in while speaking and while thinking.

**Server integration tests** (`server/test/integration`) use a real MongoDB:
- A fake Twilio client drives a complete call over the WebSocket against the real HTTP server, with fake STT, LLM and TTS. It asserts:
  - outbound media frames and marks
  - exactly one `clear` on barge-in, and no end mark for the cut-off turn
  - the persisted transcript, including what the caller heard
  - tool results, and the appointment written to MongoDB
  - per-turn outcomes and the ordering of the metrics
  - live SSE updates
- Other tests cover concurrent bookings racing for the same slot, forged stream tokens, signature checks and basic auth.

**Dashboard tests** (`web/src/**/*.spec.ts`): the latency chart and its table, the call list (live upserts, reconnect, refetch), the call detail page (following an in-progress call over SSE until it ends, 404s), and the fake-provider banner.

**CI** (`.github/workflows/ci.yml`):
- Runs all of the above.
- Runs integration tests against a `mongo:8.0.38` service.
- Builds both images.
- Runs a compose smoke test: `PROVIDER_MODE=fake docker compose up --wait` followed by `npm run fake-call`.

CodeQL and Dependabot (weekly, grouped) are configured in `.github/`.

## Design decisions and trade-offs

- **μ-law end to end.** Twilio sends and plays 8 kHz μ-law, Deepgram STT accepts it, and Aura can produce it (`container=none` for raw samples). Nothing is resampled or transcoded on the hot path; the live path only cuts bytes into 20 ms frames. The μ-law encoder and decoder in `server/src/audio/mulaw.ts` are used only by the fakes and the tests.
- **Aura over REST, one request per sentence, not the TTS WebSocket.** The WebSocket allows 20 `Flush` messages per 60 s, and flushing every sentence could exceed that on a busy call. A REST request per sentence also cancels cleanly with an `AbortSignal`. The cost is a request per sentence. Sentences are synthesised sequentially, and the next one is fetched while the current one plays.
- **Sentence-sized TTS chunks.** Smaller chunks would reach first audio sooner but sound choppier. Whole replies would sound smoother but add latency. Sentence chunks also let marks track exactly which sentences the caller heard.
- **"Heard" means fully played sentences.** A sentence cut off halfway counts as not heard. The model is told the caller heard less than they may have, which errs towards repeating rather than skipping.
- **Default model: `claude-opus-5-5` at `effort: low`.** This is Anthropic's current most capable model. Low effort keeps its always-on thinking short, which matters for time to first token on a phone line. Voice replies are short, so the extra capability goes into judgement (tool use, confirming bookings) rather than long outputs. Set `ANTHROPIC_MODEL=claude-haiku-5-5` for lower latency and cost. No live latency comparison between the two was run for this repository. The server-side refusal fallback is on by default for models that support it, and off for others such as Haiku.
- **Append-only history and a frozen system prompt**, so top-level prompt caching reuses the prefix on every turn. The current date and time are frozen at call start.
- **Atomic slot claims instead of transactions.** Unique `_id`s per 30-minute block and bay make conflicting bookings fail on insert. This works on a standalone `mongod`.
- **SSE for the dashboard, not WebSockets.** Updates only flow one way, and SSE reconnects by itself. After a reconnect, the call list refetches in case it missed updates.
- **The call document is the unit of persistence.** One document per call keeps the detail view a single read. The trade-off is that very long calls grow one document; MongoDB's 16 MB limit is far beyond a phone call.
- **Dependency install scripts are denied, on purpose.** npm 11 does not run a dependency's install scripts unless `allowScripts` in `package.json` approves them. That is npm's default, not an `.npmrc` setting. Each project records an explicit decision for every such package. Its `.npmrc` sets `strict-allow-scripts=true`, so a new dependency with an unreviewed install script makes `npm ci` fail instead of being skipped silently. CI pins Node 24.23.0, the version in the Dockerfiles, so CI and the image builds apply the same policy. None of the denied scripts is needed:
  - `esbuild` (server and web): the script checks that the platform binary package is present, downloading it if not, and swaps the `bin/esbuild` JS shim for the native binary. `npm ci` installs the platform package from the lockfile. tsx and the Angular build call esbuild's JS API, which runs that binary directly. The shim swap only speeds up the `esbuild` command line, which nothing here uses.
  - `lmdb` and `msgpackr-extract` (Angular build cache): the script checks for a prebuilt binary and compiles from source only if none fits. The prebuilt binaries come from per-platform optional packages and load at runtime without the script.
  - `@parcel/watcher` (dev-server file watching): the script compiles from source only when `npm_config_build_from_source=true`.
  - `fsevents` (macOS only): ships a prebuilt binary; the script would only rebuild it.

## Limitations

- **No live calls were made.** Real-world latency, Deepgram's endpointing on phone audio, Aura voice quality and Claude's behaviour on this prompt are all untested here.
- **Latency starts at the STT event**, not at the true end of speech. Endpointing silence and network time are not included.
- **Barge-in depends on STT.** Background talkers or TV can interrupt the agent. `BARGE_IN_MIN_WORDS` raises the bar. There is no acoustic echo handling beyond what the phone network does.
- **The hand-off is a stub.** It records the request but does not dial or transfer. A real version would use Twilio `<Dial>` or a call update.
- **The fake STT is a tone detector** that replays a script. It does not understand audio. Fake-mode calls show how the pipeline behaves, not how good speech recognition is.
- **Single process.** Sessions and the SSE event bus live in memory. Running more than one server instance would need a shared bus and a fixed `STREAM_TOKEN_SECRET`.
- **The dashboard has no authentication unless `DASHBOARD_BASIC_AUTH` is set**, and then only HTTP basic auth. It is meant for local or private use. Basic auth was tested at the API level; the browser's credential prompt was not tested.
- **Booking is minimal:** no cancellation or rescheduling, no phone-number verification, and dates must be within 60 days.

## Project layout

```
server/
  src/
    twilio/      TwiML webhook, Media Streams message schemas, WebSocket handler
    call/        CallSession (one call), turn state machine, speech queue, system prompt
    providers/   SpeechToText / LanguageModel / TextToSpeech interfaces, Deepgram + Anthropic adapters, fakes
    tools/       tool schemas (Zod -> JSON Schema), validation, handlers
    business/    shop hours, services, booking rules, time zone helpers
    db/          MongoDB connection, call recorder, appointment repository
    http/        Express app, dashboard API, SSE
    audio/ text/ μ-law codec and framer, sentence chunker
  scripts/       fake Twilio client and the fake-call smoke script
  test/          unit and integration tests
web/             Angular dashboard (standalone components, signals)
docker-compose.yml, server/Dockerfile, web/Dockerfile, web/nginx.conf
```

## License

[MIT](LICENSE)
