# wa-drip-service

Standalone WhatsApp drip-campaign microservice for **LeadAdmin PRO**. It owns its own Postgres database, never touches LeadAdmin's DB, and talks to it only over REST:

```
LeadAdmin PRO ──POST /api/integration/import──▶  wa-drip-service ──▶ WhatsApp Cloud API (15 templates, 1/day)
      ▲                                              ▲   │
      └────── POST LEAD_GENERATOR_WEBHOOK_URL ◀──────┘   └── POST /webhook ◀── Meta (replies, buttons, delivery status)
```

Stack: Node 20+, TypeScript (strict, ESM), Fastify 5, Prisma 7 + PostgreSQL, zod, pino, node-cron, libphonenumber-js.

## Quick start

```bash
cp .env.example .env          # fill in the values
npm install                   # also runs `prisma generate`
npx prisma migrate deploy     # creates the tables
npm run templates:create      # submits the 15 templates to Meta (idempotent)
npm run dev                   # http://localhost:4000/health
```

Scripts: `dev`, `build`, `start`, `start:prod` (migrate + start), `typecheck`, `test` (unit), `test:e2e` (needs a throwaway Postgres), `templates:create`, `templates:status`.

## Environment

| Variable | Notes |
|---|---|
| `DATABASE_URL` | Postgres for **this** service only |
| `WHATSAPP_ACCESS_TOKEN` | Use a **System User** token (never expires). A 24h test token will break the cron. |
| `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_WABA_ID` | From WhatsApp Manager / API Setup |
| `WHATSAPP_APP_SECRET` | Meta App > Settings > Basic. Used to verify `X-Hub-Signature-256` |
| `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | Any random string you also paste into Meta's webhook config |
| `GRAPH_API_VERSION` | Default `v25.0`. Bump when Meta retires a version |
| `GOOGLE_PLACES_API_KEY` | Optional. Enables phone enrichment (Places API **New** must be enabled) |
| `DEFAULT_COUNTRY_CODE` | Used to parse national-format numbers (default `IN`) |
| `ADMIN_API_KEY` | Protects `/admin/*` (min 16 chars) |
| `LEAD_GENERATOR_API_KEY` | Inbound auth for `/api/integration/*` **and** sent as `X-API-Key` on outbound webhooks (min 16 chars) |
| `CRON_ENABLED`, `CRON_SCHEDULE`, `CRON_TIMEZONE` | Default `0 9 * * *` in `Asia/Kolkata` |
| `MIN_HOURS_BETWEEN_SENDS` | Default 24 (see "1h grace" below) |
| `MAX_SENDS_PER_RUN` | Default 250. Match your WhatsApp messaging tier |
| `SEND_DELAY_MS`, `MAX_FAILED_ATTEMPTS` | Pacing, and retry cap per lead (default 300 ms, 5) |
| `DAILY_SEND_LIMIT` | Default 200. Max successful sends in one `POST /api/integration/send-batch` run (the cron uses `MAX_SENDS_PER_RUN`) |
| `SERVICE_PURCHASE_URL` | **Required.** Target of the "View & Buy Online" template button and the link in the auto-reply |
| `SERVICE_DETAILS_MESSAGE` | Optional. Text sent when a lead taps "Get Service Details" (deliverables, pricing range, timeline). The purchase URL is appended if the text lacks it; `\n` = newline. Default is a generic overview with no prices |
| `STOP_KEYWORDS` | Comma separated; matched case/punctuation-insensitively |
| `SENDER_BUSINESS_NAME`, `TEMPLATE_PREFIX`, `TEMPLATE_LANGUAGE` | Baked into template text / names (`biz_seq_01`…`biz_seq_15`) |
| `LEAD_GENERATOR_WEBHOOK_URL` | Where status events are POSTed. Empty = disabled |

## Templates

`src/templates/definitions.ts` holds the 15 bodies. All use the same variables: `{{1}}` name, `{{2}}` category, `{{3}}` sub-area, `{{4}}` finding, plus a footer ("Reply STOP to opt out") and a **Not interested** quick-reply button. `{{4}}` is generated from the audit (`NO_WEBSITE`, `BROKEN_SITE`, `POOR_SEO` + score, `HEALTHY`) in `src/services/finding.ts`; nothing is niche-specific.

`npm run templates:create` lists existing templates first and only creates the missing ones. It never edits or re-creates existing ones, so re-running is safe. `npm run templates:status` shows the approval state of all 15. **The drip can only send APPROVED templates**; approval is usually minutes to hours. If you change `SENDER_BUSINESS_NAME` or the wording after creation, use a new `TEMPLATE_PREFIX` (Meta doesn't allow reusing a name with different content right away).

### Buttons (3 per template)

Every template now carries: **Get Service Details** (quick reply, payload `GET_SERVICE_DETAILS`), **Not Interested** (quick reply, payload `NOT_INTERESTED`, the existing opt-out flow) and **View & Buy Online** (URL → `SERVICE_PURCHASE_URL`). Meta requires quick replies to be grouped, so the URL button is last; button order also fixes the send-time payload indexes (0 = details, 1 = not interested).

**Rollout:** Meta can't edit a template's buttons and `templates:create` never touches existing names, so templates created before this release still have one button and will fail to send with the new payloads. Set a **new `TEMPLATE_PREFIX`** (e.g. `biz2`) and run `npm run templates:create` (add `-- --service=all` for the other services); wait for APPROVED before switching the running service over. The script flags old-layout templates as `<-- has 1 button(s), expected 3`.

## Connecting LeadAdmin PRO

**Call this service from LeadAdmin's backend, not the browser** — `X-API-Key` would otherwise be visible in the page. CORS is intentionally not enabled.

1. **"Save Filtered to CRM (67)"** → your backend POSTs the filtered leads:

```bash
curl -X POST https://<service>/api/integration/import \
  -H "X-API-Key: $LEAD_GENERATOR_API_KEY" -H "Content-Type: application/json" \
  -d '[{
    "placeId": "ChIJ...", "name": "Example Business", "category": "School",
    "phone": "+91 85278 11336", "subArea": "Sector 44", "city": "Noida",
    "websiteUrl": "http://example.com", "rating": 0,
    "audit": { "leadType": "BROKEN_SITE", "score": 12, "issues": ["Connection failed..."], "hasSsl": false }
  }]'
# -> { "success": true, "count": 67, "created": 61, "skippedExisting": 6, "withoutWhatsAppPhone": 4,
#      "suppressed": 0, "enriched": 3, "invalid": [] }
```

   Body may be an array or `{ "leads": [...] }` (max 1000 per request). The schema is lenient: unknown fields are ignored, `audit.*` can also be flat (`leadType`, `auditScore`, `auditIssues`, `hasSsl`), and "Expired/Parked Domain" maps to `BROKEN_SITE`. If your real export differs, the only place to adjust is `leadSchema` in `src/services/importer.ts`. One bad row never rejects the batch; it's listed in `invalid`.

   Per lead: phone → E.164, non-mobile numbers are rejected (landlines have no WhatsApp), missing/`N/A`/landline phones trigger a Google Places lookup (new leads only, so re-imports cost nothing), existing `placeId`s are left untouched, and numbers that previously opted out are imported as **opted out** instead of being re-activated.

2. **"WA Status" badge**: `GET /api/integration/status/:placeId`, or `POST /api/integration/status/batch` with `{ "placeIds": [...] }` (max 500) to badge a whole list in one call. Fields: `sentMessageNumber` (0–15), `isInterested`, `awaitingHumanReply`, `sequenceComplete`, `unreachable`, `hasWhatsAppPhone`, `lastSentAt`, `lastInboundAt`, `lastError`.

3. **Receive status pushes** at `LEAD_GENERATOR_WEBHOOK_URL`. We POST (3 attempts, `X-API-Key: LEAD_GENERATOR_API_KEY`):

```json
{ "placeId": "ChIJ...", "event": "MESSAGE_SENT", "sentMessageNumber": 3, "isInterested": true,
  "awaitingHumanReply": false, "timestamp": "2026-12-01T10:00:00.000Z" }
```

   `event` is `MESSAGE_SENT`, `MESSAGE_DELIVERED`, `MESSAGE_READ`, `OPTED_OUT`, `SEQUENCE_COMPLETE` (sent right after `MESSAGE_SENT` #15), `FAILED`, `REPLIED` (a lead wrote something that isn't an opt-out; use it to show "needs a human"), or `HUMAN_REPLY_NEEDED` (the lead tapped "Get Service Details": the auto-reply with the purchase link was already sent, `awaitingHumanReply=true`, so someone should follow up in the open 24h window). Extra fields: `serviceType`, `messageNumber`, `waMessageId`, `detail` (on failures). Return any 2xx. Pushes are best-effort: if LeadAdmin is down for all 3 attempts, reconcile with the status endpoints.

## Meta webhook setup

1. Meta App → WhatsApp → Configuration → **Callback URL** `https://<service>/webhook`, **Verify token** = `WHATSAPP_WEBHOOK_VERIFY_TOKEN`.
2. Subscribe to the **`messages`** field (covers replies, button taps and delivery statuses).
3. Make sure the app is subscribed to your WABA. Requests failing the HMAC check get `401`.

Inbound rules:
- **Quick-reply "Not interested"** or a **STOP keyword** → `isInterested=false`, lead archived (do-not-contact record), `OPTED_OUT` pushed. Applies to every lead with that phone. A keyword counts when the whole message is the keyword, or a short message (≤6 words) contains it as whole words ("please stop"). "Don't stop by tomorrow, call me" does not.
- **"Get Service Details"** (button tap, or those words typed, any case) → immediate free-text reply with `SERVICE_DETAILS_MESSAGE` + `SERVICE_PURCHASE_URL`, `lastInboundAt` updated, `awaitingHumanReply=true`, both messages saved to `ChatMessage`, `HUMAN_REPLY_NEEDED` pushed. Numbers that opted out are never auto-replied to. The tap opens WhatsApp's 24h service window, which is what makes the free-text reply possible.
- **Anything else** → `awaitingHumanReply=true`, `lastInboundAt` updated, `REPLIED` pushed. The drip is **not** paused (as specified). Clear the flag with `PATCH /admin/leads/:placeId {"awaitingHumanReply": false}`.
- Delivery receipts update `SendLog` (SENT → DELIVERED → READ, never backwards). A `131026` failure marks the number unreachable and stops further sends to it.
- Meta retries are de-duplicated by message/status id.

## Selected-lead batch send, chat history, manual reply (`X-API-Key: $LEAD_GENERATOR_API_KEY`)

```bash
# "Send to selected": next drip message for ONLY these leads
curl -X POST https://<service>/api/integration/send-batch -H "X-API-Key: $LEAD_GENERATOR_API_KEY" \
  -H "Content-Type: application/json" -d '{ "placeIds": ["ChIJ...","ChIJ..."], "bypassCooldown": false }'
# -> 202 { "accepted": true, "runReportId": "...", "count": 2 }     (progress/results: GET /admin/runs)
```

- Up to 500 `placeIds` (duplicates collapsed). Runs in the background through the normal sender, so opt-outs, the `UNIQUE(placeId, messageNumber)` claim, template-availability handling and error classification all apply. ~120 ms pacing between sends. Stops after `DAILY_SEND_LIMIT` sends (the rest are counted as skipped and the reason is on the report). Account-level errors abort the run. The `RunReport` has `trigger: "BATCH_API"`.
- `bypassCooldown: true` ignores only the minimum gap between messages. It never overrides opt-outs and never sends the same message number twice.
- The limit is per run, not a rolling daily total, and does not count the cron's sends: keep `MAX_SENDS_PER_RUN` + batch usage inside your Meta tier.
- `GET /api/integration/chat/:placeId?limit=50&before=<ISO date>` → `{ success, placeId, messages: [{ id, direction, messageType, body, wamid, createdAt }] }`, oldest first. Includes the rendered template text we sent, inbound replies/button taps, auto-replies and manual replies.
- `POST /api/integration/chat/:placeId/reply` `{ "text": "..." }` → free-text reply. `409` if the lead opted out, has no WhatsApp phone, or the 24h window is closed (the lead must message first); `502` if Meta rejects it.
- **serviceType** on import accepts `WEB_DEV`, `AI_AUTOMATION`, `INTEGRATION` (any case) or the stored keys, and is saved as `web_development` / `ai_automation` / `api_integration`.

## Admin API (`X-API-Key: $ADMIN_API_KEY`)

| Route | Purpose |
|---|---|
| `GET /admin/leads?page=&pageSize=&q=&leadType=&awaitingHumanReply=&includeInactive=` | Paginated active leads (humans-waiting first) |
| `POST /admin/leads/:placeId/send-next` | Send the next message now (ignores the 24h gap, never overrides opt-out). `{"releaseAmbiguous":true}` re-claims a slot stuck after a timeout |
| `PATCH /admin/leads/:placeId` | `{"isInterested": false}` manual opt-out (re-enabling is intentionally impossible) and/or `{"awaitingHumanReply": false}` |
| `POST /admin/run`, `GET /admin/runs` | Trigger the daily batch now; last 20 run reports |
| `GET /health` | Public. DB check |

## Deploying

The service is stateless apart from Postgres, so any host works.

- **Railway**: New project → Postgres + GitHub repo. Set the env vars. Build `npm run build`, start `npm run start:prod` (runs `prisma migrate deploy` first). Use the generated public domain for the Meta webhook.
- **Render**: Postgres + Web Service. Same build/start commands. Use the **internal** DB URL. Free instances sleep, which kills the cron and misses webhooks: use a paid always-on instance.
- **AWS**: ECS Fargate / App Runner (or EC2 + pm2) with RDS Postgres; put it behind an ALB with HTTPS (Meta requires HTTPS).

Run **exactly one instance** while `CRON_ENABLED=true`. More replicas can't double-send (the DB constraint prevents it) but would race over batches. If you scale out, set `CRON_ENABLED=false` on all but one.

## How the guarantees work

- **Never send message N twice**: before calling WhatsApp the sender inserts `SendLog(placeId, messageNumber)` under `UNIQUE(placeId, messageNumber)`. Only the caller that wins the insert may send; losers skip. A definitively failed slot (`FAILED`) is reused for the retry; a sent one never is. If a request times out with no response, the outcome is unknown, so the slot stays `PENDING` and is **never auto-retried**; after checking WhatsApp Manager, release it with `send-next {"releaseAmbiguous": true}`. The same applies if the message was accepted but the DB write failed (the log line includes the `wamid`).
- **Error handling**: lead-level (`131026` undeliverable) → lead marked unreachable. Template-level (missing / not yet approved / paused template) → only the leads that need that template wait; the run continues. Account-level (bad token, rate limit, locked account) → the whole run aborts instead of failing every lead. Anything else → retried on the next run, up to `MAX_FAILED_ATTEMPTS`.
- **1h grace on the 24h gap**: a daily cron runs at the same wall-clock time, but yesterday's sends finished minutes after the cron fired, so a strict `>24h` check would push those leads back a whole day. The effective gap is `MIN_HOURS_BETWEEN_SENDS − 1h`.
- **Ordering**: in-progress sequences are sent before brand-new leads, so a backlog never stalls a running drip.
- **Isolation / niche-agnostic**: no LeadAdmin DB access, and category comes only from the payload.

## Important: WhatsApp policy and your number's health

These leads come from Google Maps, not from people who opted in. Meta's Business Messaging Policy requires opt-in for marketing messages, and 15 messages in 15 days to cold numbers is the pattern that gets quality ratings lowered, messaging limits cut, or the number banned (India's DPDP Act and TRAI rules also apply). This service ships with the safeguards that exist (Not-interested button, STOP footer, automatic opt-out, permanent suppression), but they don't replace consent. Consider a longer `MIN_HOURS_BETWEEN_SENDS`, a lower `MAX_SENDS_PER_RUN` while the number warms up, and watching the quality rating in WhatsApp Manager. Also note Meta may refuse to deliver marketing templates to some users (error `131049`); those are retried on later runs.

## Testing

- `npm test`: unit tests (phone parsing, HMAC, STOP matching, template validity, param sanitising).
- `npm run test:e2e`: runs the real app against a **throwaway** Postgres (it truncates tables) with fake Meta and fake LeadAdmin servers: import, enrichment-free phone handling, idempotent concurrent sends, 24h gap, webhook signature, opt-out, replies, delivery order, suppression, message 15, failure classes, global abort, selected-lead batch send, the "Get Service Details" auto-reply, chat history and manual replies.

## Layout

```
prisma/               schema + migration
src/config/env.ts     zod-validated env
src/services/         importer, sender (+batch run), inbound (webhook logic), optout, notifier, whatsapp, places, finding
src/routes/           integration, webhook, admin, health
src/jobs/dailyDrip.ts node-cron schedule
src/templates/        the 15 template bodies
scripts/createTemplates.ts
```

## Testing before templates are approved

Set these in `.env` (never in production; the service refuses to start with it when `NODE_ENV=production`):

```env
TEST_TEMPLATE_OVERRIDE=hello_world
TEMPLATE_LANGUAGE=en_US
```

Every send then uses Meta's pre-approved `hello_world` template (no variables, no button) instead of `biz_seq_NN`. This tests the whole pipeline (import, send, delivery statuses, status pushes) but not the opt-out button, which only exists in the real templates. With a Meta test number, add your phone under WhatsApp > API Setup > "To" first (max 5 recipients). Remove both lines once your templates show APPROVED.


## CRM integration additions

- **Service types**: `serviceType` on import selects the pitch. `web_development` uses the generic website-audit set `<prefix>_seq_01..15` (the same templates as before, so nothing new to approve); `ai_automation` / `api_integration` use `<prefix>_<ai|api>_seq_01..15`, created with `npm run templates:create -- --service=ai_automation` (or `api_integration`, `all`). Only types listed in `ENABLED_SERVICE_TYPES` (default `web_development`) are accepted; add the others once their 15 templates are APPROVED.
- **`startMessage`** (1-15) on import begins a lead's drip at that message; earlier messages are never sent.
- **Signed callbacks**: when a webhook secret is configured (`LEAD_GENERATOR_WEBHOOK_SECRET` or pushed from the CRM), every callback carries `X-Webhook-Signature: sha256=<HMAC-SHA256 of the exact body>`. Retries re-send identical bytes, so receivers can de-duplicate on a body hash.
- **Runtime config** (`GET/PUT /admin/config`, admin key): Meta access token, phone number ID, WABA ID, Graph version, template language, callback URL/secret and a `sendingEnabled` pause switch can be pushed from the CRM and override env. `sendingEnabled=false` blocks the daily run, `/admin/run` and manual `send-next`. Stored in the `ServiceConfig` table (plain text, like the env vars). Run `npx prisma migrate deploy` to add it.
- `GET /api/integration/services` lists the available service types.
