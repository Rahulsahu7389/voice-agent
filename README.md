# Campus Hostel Service Dispatch Voice Agent

A low-latency Node.js (CommonJS) voice agent built on **Twilio ConversationRelay**, **Groq (`openai/gpt-oss-120b`)**, and **MongoDB Atlas** (native `mongodb` driver) for campus hostel maintenance dispatch.

Supported service categories:
- `electrical` (lights, fans, switches, sockets, MCB/tripping)
- `furniture` (beds, chairs, study tables, cupboards, door hinges/locks)
- `cleaning` (room cleaning, washroom/bathroom cleaning, spills/trash, nearby corridor)

---

## Architecture

```text
Linphone (SIP) / Phone
        |
        v
  Twilio Voice
        |
  POST /voice  -->  <Connect><ConversationRelay url="wss://YOUR_NGROK_DOMAIN/media" />
        |
   WebSocket (/media)
        |
        v
conversation-relay.server.js  <-->  call-session.manager.js (sliding history + AbortController barge-in)
        |
        v
agent.service.js (Groq openai/gpt-oss-120b, streaming, low reasoning, 5 coarse tools, spoken fillers)
        |
        v
dispatch.service.js (atomic single-document ops, 30s staff cache, no transactions)
        |
        v
MongoDB Atlas (pooled native driver: staff, jobs, call_logs)
```

### Active Files

```text
├── scripts/
│   └── seed.js                        # Idempotent staff seed (2 electrical, 1 furniture, 1 inactive cleaning)
├── src/
│   ├── config/
│   │   ├── env.js                     # Env validation & configuration
│   │   └── campus.js                  # Timezone, slots, blocks, room/phone/ticket helpers
│   ├── db/
│   │   ├── mongo.js                   # Single pooled MongoClient singleton
│   │   └── indexes.js                 # Partial unique slot lock & covered indexes
│   ├── routes/
│   │   ├── voice.routes.js            # POST /voice + optional X-Twilio-Signature check
│   │   └── admin.routes.js            # GET /admin/staff & PATCH /admin/staff/:staffId
│   ├── controllers/
│   │   └── voice.controller.js        # TwiML <Connect><ConversationRelay>
│   ├── services/
│   │   ├── agent.service.js           # Groq LLM adapter (prefix-caching friendly + streaming)
│   │   ├── dispatch.service.js        # Atomic booking, availability, lookup, cancel, reschedule
│   │   ├── staff-cache.service.js     # 30-second TTL in-memory staff roster cache
│   │   ├── sms.service.js             # Non-blocking async Twilio SMS & emergency alerts
│   │   └── call-log.service.js        # Fire-and-forget call_logs writer (w: 1)
│   ├── websocket/
│   │   ├── conversation-relay.server.js # setup, prompt, interrupt, dtmf, error handling
│   │   └── call-session.manager.js    # Per-call Map, sliding history, AbortController, metrics
│   ├── utils/logger.js
│   ├── app.js
│   └── server.js
├── .env.example
├── package.json
└── README.md
```

---

## Setup & Deployment

### 1. Install Dependencies

```bash
npm install
```

### 2. Configure Environment (`.env`)

Copy `.env.example` to `.env` and fill in your credentials:

```env
PORT=3000
PUBLIC_WSS_URL=wss://YOUR_NGROK_DOMAIN/media

TWILIO_ACCOUNT_SID=
TWILIO_AUTH_TOKEN=
VALIDATE_TWILIO_SIGNATURE=false

MONGODB_URI=mongodb+srv://<user>:<password>@<cluster>.mongodb.net/?retryWrites=true&w=majority
MONGODB_DB_NAME=hostel_dispatch

GROQ_API_KEY=
GROQ_MODEL=openai/gpt-oss-120b
GROQ_REASONING_EFFORT=low
GROQ_REASONING_FORMAT=hidden

CAMPUS_TIMEZONE=Asia/Kolkata

ENABLE_SMS=false
TWILIO_SMS_FROM=
WARDEN_PHONE=

ADMIN_API_KEY=
```

> **Region & Latency Tip:** For production, deploy this backend and your **MongoDB Atlas cluster in the same cloud region** (for example, AWS `us-east-1`, close to Twilio's US1 voice edge and Groq API) to minimize network round-trip latency.

### 3. Seed Sample Staff

```bash
npm run seed
```

Seeds:
- `STF-ELC-01` Rajesh Verma (`electrical`, `isActive: true`)
- `STF-ELC-02` Amit Sharma (`electrical`, `isActive: true`)
- `STF-FRN-01` Suresh Kumar (`furniture`, `isActive: true`)
- `STF-CLN-01` Meena Devi (`cleaning`, `isActive: false` — ready to test the "no active staff" waitlist flow)

### 4. Start Server & ngrok

```bash
npm run dev
# In another terminal:
ngrok http 3000
```

---

## Admin Staff Availability Endpoint

List staff (excludes internal phone field):

```bash
curl http://localhost:3000/admin/staff -H "X-Admin-Key: YOUR_ADMIN_API_KEY"
```

Toggle staff availability (immediately invalidates the 30-second in-memory cache):

```bash
curl -X PATCH http://localhost:3000/admin/staff/STF-CLN-01 \
  -H "Content-Type: application/json" \
  -H "X-Admin-Key: YOUR_ADMIN_API_KEY" \
  -d '{"isActive": true}'
```

---

## MongoDB Indexes

Created automatically and idempotently on startup by `src/db/indexes.js`:
- `staff`: `{ category: 1, isActive: 1 }`
- `jobs`:
  - `uniq_active_staff_slot` (partial unique): `{ staffId: 1, scheduledDate: 1, slotId: 1 }` where `status: "scheduled"` and `staffId` is a string
  - `uniq_ticket_id` (unique): `{ ticketId: 1 }`
  - `idx_room_status_cat`: `{ hostelBlock: 1, roomNumber: 1, status: 1, category: 1 }`
  - `idx_phone_status` (partial): `{ contactPhone: 1, status: 1 }` where `contactPhone` is a string
  - `idx_avail_covered` (covered index): `{ category: 1, scheduledDate: 1, status: 1, slotId: 1, staffId: 1 }`
- `call_logs`: `{ callSid: 1 }` (unique), `{ startedAt: -1 }`

---

## Quick Linphone Test Scenarios

1. **Standard booking:** *"My tube light in Block B room 204 isn't working. Can someone come tomorrow from 9 to 11 AM?"*
2. **No active staff (waitlist):** *"I need bathroom cleaning in Block B room 204."* (With `STF-CLN-01` seeded inactive, agent explains and offers waitlist.)
3. **Toggle cleaning active & re-test:** `PATCH /admin/staff/STF-CLN-01` with `{"isActive": true}` and ask again.
4. **Duplicate guard:** Try booking a second `electrical` job for Block B room 204.
5. **Cancellation without ticketId:** *"Please cancel my electrical job for Block B room 204, the light started working."* Confirm verbally when read back.
6. **Reschedule:** *"Can you move my booking to tomorrow 2 to 4 PM?"*
7. **Emergency triage:** *"Sparks are coming out of the socket in Block B room 205!"* (Expect immediate safety advice + `escalated` ticket, no future slot prompt.)
8. **Out-of-scope:** *"My hostel Wi-Fi is dVown."* (Expect polite redirect to electrical, furniture, or cleaning.)
9. **Barge-in:** Speak while the assistant is talking; verify `ConversationRelay interrupt received` in logs and immediate stop.

---

## Security Notes

- Always set `VALIDATE_TWILIO_SIGNATURE=true` and `ADMIN_API_KEY` in deployed environments.
- Never pass SIP URIs (`sip:...`) to Twilio SMS; `normalizeE164Phone()` enforces valid E.164 format.
- Never log `MONGODB_URI`, `GROQ_API_KEY`, `TWILIO_AUTH_TOKEN`, or internal staff phone numbers.




