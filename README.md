# Real-Time Voice Transcription (Twilio Media Streams + Deepgram Nova-3)

A minimal, production-minded Node.js backend that receives live phone-call audio from Twilio Media Streams over WebSockets and transcribes speech in real time using Deepgram Nova-3.

---

## 1. Project Purpose and Architecture

This service connects an incoming Twilio phone call directly to a dedicated Deepgram live transcription session without intermediate audio transcoding, queues, or databases.

```text
                 User's Phone
                      |
                      | Incoming Call
                      v
                Twilio Number
                      |
                      v
              Express HTTP Server
                POST /voice
                      |
                      v
                TwiML Response
              <Connect><Stream>
                      |
                      v
             Twilio Media Streams
                      |
               WebSocket (WSS)
                      |
                      v
              Node.js WebSocket
                   /media
                      |
        Extract Base64 mulaw Payload
                      |
                      v
              Deepgram WebSocket
               (One per call)
                      |
                      v
             Interim / Final Results
                      |
                      v
                Terminal Logs
```

### Project Layout

```text
├── src/
│   ├── config/env.js                  # Validates and exposes environment configuration
│   ├── routes/voice.routes.js         # POST /voice route + Twilio signature validation
│   ├── controllers/voice.controller.js# Generates TwiML <Connect><Stream>
│   ├── services/deepgram.service.js   # Deepgram Nova-3 live connection & transcripts
│   ├── websocket/
│   │   ├── media-stream.server.js     # /media WebSocket server for Twilio events
│   │   └── call-session.manager.js    # Per-call session Map, backpressure, cleanup
│   ├── utils/logger.js                # Structured logs + transcript formatting
│   ├── app.js                         # Express app configuration
│   └── server.js                      # HTTP + WS startup and graceful shutdown
├── .env.example
├── .gitignore
├── package.json
└── README.md
```

---

## 2. Prerequisites

- **Node.js LTS** (v18+ or v20+/v22+) and **npm**
- A **Twilio account** with an active voice-capable phone number
- A **Deepgram account** and API key with access to `nova-3`
- **ngrok** (or another TLS tunneling tool) to expose your local server over `https://` and `wss://`

---

## 3. Installation

```bash
npm install
```

---

## 4. Environment Configuration

Copy `.env.example` to `.env`:

```bash
cp .env.example .env
```

On Windows PowerShell:

```powershell
Copy-Item .env.example .env
```

Fill in `.env`:

```env
PORT=3000

PUBLIC_WSS_URL=wss://YOUR_NGROK_DOMAIN/media

TWILIO_ACCOUNT_SID=ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
TWILIO_AUTH_TOKEN=your_twilio_auth_token

DEEPGRAM_API_KEY=your_deepgram_api_key

VALIDATE_TWILIO_SIGNATURE=false
```

### Environment Variables

| Variable | Required | Description |
| --- | --- | --- |
| `PORT` | Yes (default `3000`) | HTTP and WebSocket server port |
| `PUBLIC_WSS_URL` | Yes | Public `wss://` WebSocket endpoint returned inside TwiML `<Stream>` |
| `TWILIO_ACCOUNT_SID` | Recommended | Your Twilio Account SID |
| `TWILIO_AUTH_TOKEN` | Required if `VALIDATE_TWILIO_SIGNATURE=true` | Twilio Auth Token used to verify `X-Twilio-Signature` |
| `DEEPGRAM_API_KEY` | Yes | Deepgram API key |
| `VALIDATE_TWILIO_SIGNATURE` | No (default `false`) | Set to `true` to enforce Twilio webhook signature validation |

---

## 5. How to Start the Backend

Development mode (auto-reloads on file changes):

```bash
npm run dev
```

Production mode:

```bash
npm start
```

Startup validates all required environment variables before binding the port.

---

## 6. How to Start ngrok

Expose local port `3000` (matching `PORT` in `.env`):

```bash
ngrok http 3000
```

Copy the HTTPS forwarding domain shown by ngrok (for example `abcd-12-34-56-78.ngrok-free.app`), and update `PUBLIC_WSS_URL` in `.env`:

```env
PUBLIC_WSS_URL=wss://abcd-12-34-56-78.ngrok-free.app/media
```

Restart the Node.js backend whenever `.env` changes.

> **Note:** The `<Stream url="...">` inside TwiML **must** use `wss://` (TLS WebSocket). Twilio rejects insecure `ws://` URLs.

---

## 7. Configure the Twilio Incoming Voice Webhook

1. Open the **Twilio Console** -> **Phone Numbers** -> **Manage** -> **Active numbers**.
2. Select your Twilio phone number.
3. Under **Voice Configuration** -> **A call comes in**:
   - **Configure with**: `Webhook, TwiML Bin, Function, Studio Flow, Proxy Service`
   - **Event**: `Incoming Call`
   - **URL**: `https://YOUR_NGROK_DOMAIN/voice`
   - **HTTP Method**: `POST`
4. Click **Save configuration**.

---

## 8. How to Make a Test Call (and Manual Verification)

### Step A: Verify the Webhook Locally

```bash
curl -X POST http://localhost:3000/voice \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -d "CallSid=CA1234567890abcdef&CallStatus=ringing"
```

Expected XML response (`Content-Type: text/xml`):

```xml
<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="wss://YOUR_NGROK_DOMAIN/media"><Parameter name="callId" value="CA1234567890abcdef"/></Stream></Connect></Response>
```

### Step B: Place a Live Call

1. Ensure both `ngrok` and the backend server are running.
2. Call your Twilio phone number from your mobile phone.
3. Speak several clear sentences with brief pauses.
4. Hang up to verify clean session teardown.
5. (Concurrency test) Place two simultaneous calls from different phones and verify separate `callSid` logs and independent cleanup.

---

## 9. Expected Terminal Output

```text
[2026-12-23T05:55:00.100Z] [INFO] HTTP server listening | port=3000 voiceWebhookPath=/voice
[2026-12-23T05:55:00.102Z] [INFO] WebSocket Media Stream server listening | port=3000 mediaPath=/media publicWssUrl=wss://abcd.ngrok-free.app/media
[2026-12-23T05:55:10.210Z] [INFO] [callSid=CA123] Incoming Twilio voice webhook received | callStatus=ringing streamUrl=wss://abcd.ngrok-free.app/media
[2026-12-23T05:55:10.450Z] [INFO] Twilio WebSocket connection established
[2026-12-23T05:55:10.451Z] [INFO] Twilio Media Stream connected event received | protocol=Call version=1.0.0
[2026-12-23T05:55:10.460Z] [INFO] [callSid=CA123 streamSid=MZ456] Twilio Start event received | tracks=["inbound"] mediaFormat={"encoding":"audio/x-mulaw","sampleRate":8000,"channels":1}
[2026-12-23T05:55:10.461Z] [INFO] [callSid=CA123 streamSid=MZ456] Call session created | activeSessions=1
[2026-12-23T05:55:10.520Z] [INFO] [callSid=CA123 streamSid=MZ456] First inbound audio chunk received from Twilio | bytes=160
[2026-12-23T05:55:10.520Z] [INFO] [callSid=CA123 streamSid=MZ456] First inbound audio timing | firstAudioDelayMs=60
[2026-12-23T05:55:10.710Z] [INFO] [callSid=CA123 streamSid=MZ456] Deepgram live connection opened
[2026-12-23T05:55:10.710Z] [INFO] [callSid=CA123 streamSid=MZ456] Deepgram handshake timing | deepgramHandshakeMs=250 queuedChunks=9
[2026-12-23T05:55:11.120Z] [INFO] [callSid=CA123 streamSid=MZ456] First interim transcript received | firstInterimLatencyMs=600 note=includes_pre_speech_silence

[CALL CA123]
[INTERIM] Hello, I want to book (speech_final=false, confidence=0.890, callElapsedMs=600)

[2026-12-23T05:55:11.940Z] [INFO] [callSid=CA123 streamSid=MZ456] First final transcript received | firstFinalLatencyMs=1420 speechFinal=true confidence=0.985 note=includes_pre_speech_silence

[CALL CA123]
[FINAL] Hello, I want to book a table. (speech_final=true, confidence=0.985, callElapsedMs=1420)
```

---

## 10. How Sessions Are Managed

- **Session key (`callSid`)**: `src/websocket/call-session.manager.js` stores active calls in an in-memory JavaScript `Map` keyed by `callSid`. Using `callSid` correlates HTTP webhook logs, WebSocket events, Deepgram sessions, and terminal transcripts under one identifier per phone call.
- **Per-call isolation**: Each `Start` event creates a dedicated `ListenLiveClient` WebSocket connection to Deepgram (`nova-3`, `mulaw`, `8000` Hz, `1` channel). Connections are never shared across calls.
- **Audio forwarding and backpressure**:
  - Twilio sends raw 8 kHz μ-law bytes Base64-encoded inside `media` events (`track: "inbound"`). The backend decodes each payload directly into a `Buffer` without transcoding.
  - While Deepgram is completing its WebSocket handshake (`initializing` state), up to `125` early chunks (~2.5 s) are held in a bounded FIFO queue and flushed in order once `Open` fires. Excess chunks beyond that bound are tracked as `droppedStartupChunks` with a throttled warning.
  - If Deepgram's WebSocket `bufferedAmount` exceeds `256 KB` (`droppedBackpressureChunks`) or the socket closes (`droppedClosedChunks`), chunks are dropped and counted separately instead of buffering indefinitely in memory.
- **Idempotent cleanup**: On Twilio `stop` or WebSocket `close`/`error`, the manager stops accepting new audio, calls Deepgram `finalize()` + `requestClose()` (with a 2-second safety disconnect timeout) so trailing final transcripts flush, and removes the session from the `Map`.

---

## 11. Troubleshooting

- **Missing or invalid env error on startup**: Verify `.env` exists and `PUBLIC_WSS_URL` (`wss://...`) and `DEEPGRAM_API_KEY` are set.
- **Twilio plays an application error message**: Confirm ngrok is running, `POST https://YOUR_NGROK_DOMAIN/voice` is configured in Twilio, and `PUBLIC_WSS_URL` uses `wss://` with the current ngrok domain.
- **403 Invalid Twilio signature**: Ensure `TWILIO_AUTH_TOKEN` matches your Twilio Console and your reverse proxy forwards `X-Forwarded-Proto` (`https`) and `X-Forwarded-Host` / `Host` matching the exact webhook URL configured in Twilio.
- **No transcripts appear**:
  - Confirm `DEEPGRAM_API_KEY` is valid and funded/enabled for `nova-3`.
  - Confirm Twilio `Start` event logs `encoding: "audio/x-mulaw"`, `sampleRate: 8000`, `channels: 1`.
  - Speak into the caller microphone (`inbound` track); muted calls transmit silence and produce no non-empty transcripts.

---

## 12. Security Notes for Deployment

- **Always enable Twilio signature validation** in staging and production:
  ```env
  VALIDATE_TWILIO_SIGNATURE=true
  TWILIO_AUTH_TOKEN=your_real_auth_token
  ```
- Keep Express `trust proxy` enabled behind TLS-terminating reverse proxies (or terminate TLS directly) so `X-Twilio-Signature` validation computes the exact external `https://...` URL.
- Never commit `.env` or log `DEEPGRAM_API_KEY`, `TWILIO_AUTH_TOKEN`, `X-Twilio-Signature`, or raw audio buffers.
