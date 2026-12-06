/**
 * End-to-end test against a REAL Postgres (DATABASE_URL, migrations already applied)
 * with fake Meta Graph and fake LeadAdmin PRO servers. It wipes the tables first,
 * so point it at a throwaway database:
 *
 *   DATABASE_URL=postgresql://wa:wa@localhost:5432/wa_drip npm run test:e2e
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
const WH_SECRET = "whsec-whsec-whsec-1234";
import http from "node:http";
import type { AddressInfo } from "node:net";

interface Sent { to: string; template: string; params: string[]; payloads: { index: number; payload: string }[] }
interface Text { to: string; body: string; preview: boolean }
const textCalls: Text[] = [];
const graphCalls: Sent[] = [];
const leadAdminEvents: any[] = [];
let graphBehavior: (to: string) => { status: number; body: unknown } = () => ({ status: 200, body: null });
let wamid = 0;

function listen(handler: http.RequestListener): Promise<http.Server> {
  return new Promise((res) => { const s = http.createServer(handler); s.listen(0, "127.0.0.1", () => res(s)); });
}
const readBody = (req: http.IncomingMessage) => new Promise<string>((r) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => r(b)); });

let graph: http.Server, leadAdmin: http.Server;
let app: Awaited<ReturnType<typeof import("../src/app.js").buildApp>>;
let prisma: typeof import("../src/lib/prisma.js").prisma;
let sender: typeof import("../src/services/sender.js");
let flush: () => Promise<void>;

const LEAD_KEY = "lead-key-lead-key!";
const ADMIN_KEY = "admin-key-admin-key";
const L = { "x-api-key": LEAD_KEY };
const A = { "x-api-key": ADMIN_KEY };
const sign = (raw: string) => "sha256=" + createHmac("sha256", "secret").update(raw).digest("hex");

before(async () => {
  graph = await listen(async (req, res) => {
    const body = JSON.parse(await readBody(req));
    if (body.type === "text") {
      textCalls.push({ to: body.to, body: body.text.body, preview: body.text.preview_url });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ messages: [{ id: `wamid.txt${++wamid}` }] }));
      return;
    }
    const comps = body.template.components;
    const call: Sent = {
      to: body.to, template: body.template.name,
      params: comps[0].parameters.map((p: any) => p.text),
      payloads: comps.filter((c: any) => c.type === "button").map((c: any) => ({ index: Number(c.index), payload: c.parameters[0].payload })),
    };
    const forced = graphBehavior(body.to);
    if (forced.status !== 200) {
      res.writeHead(forced.status, { "content-type": "application/json" }).end(JSON.stringify(forced.body));
      return;
    }
    graphCalls.push(call);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ messages: [{ id: `wamid.${++wamid}` }] }));
  });
  leadAdmin = await listen(async (req, res) => {
    const raw = await readBody(req);
    const expected = "sha256=" + createHmac("sha256", WH_SECRET).update(raw).digest("hex");
    leadAdminEvents.push({ key: req.headers["x-api-key"], sigOk: req.headers["x-webhook-signature"] === expected, ...JSON.parse(raw) });
    res.writeHead(200).end("ok");
  });

  Object.assign(process.env, {
    NODE_ENV: "test", LOG_LEVEL: "silent",
    DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://wa:wa@localhost:5432/wa_drip",
    WHATSAPP_ACCESS_TOKEN: "tok", WHATSAPP_PHONE_NUMBER_ID: "555", WHATSAPP_WABA_ID: "777",
    WHATSAPP_APP_SECRET: "secret", WHATSAPP_WEBHOOK_VERIFY_TOKEN: "verify",
    GRAPH_API_BASE_URL: `http://127.0.0.1:${(graph.address() as AddressInfo).port}`,
    LEAD_GENERATOR_WEBHOOK_URL: `http://127.0.0.1:${(leadAdmin.address() as AddressInfo).port}/hook`,
    ADMIN_API_KEY: ADMIN_KEY, LEAD_GENERATOR_API_KEY: LEAD_KEY, LEAD_GENERATOR_WEBHOOK_SECRET: WH_SECRET,
    CRON_ENABLED: "false", SEND_DELAY_MS: "0", DAILY_SEND_LIMIT: "2", SERVICE_PURCHASE_URL: "https://example.com/buy", ENABLED_SERVICE_TYPES: "web_development,ai_automation,api_integration", DEFAULT_COUNTRY_CODE: "IN", SENDER_BUSINESS_NAME: "Acme Studio",
  });
  delete process.env.GOOGLE_PLACES_API_KEY;

  ({ prisma } = await import("../src/lib/prisma.js"));
  sender = await import("../src/services/sender.js");
  flush = (await import("../src/services/notifier.js")).flushNotifications;
  app = (await import("../src/app.js")).buildApp();
  await app.ready();
  for (const t of ["ChatMessage", "SendLog", "WebhookEvent", "RunReport", "ArchivedLead", "Lead"]) {
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE "${t}" CASCADE`);
  }
});

after(async () => {
  await app.close(); await flush(); await prisma.$disconnect();
  graph.close(); leadAdmin.close();
});

const lead = (id: string, phone: string | null, extra: Record<string, unknown> = {}) => ({
  placeId: id, name: `Biz ${id}`, category: "Test Category", phone, subArea: "Sector 9",
  audit: { leadType: "No Website", score: 0, issues: ["No website listed"], hasSsl: false }, ...extra,
});
const events = (placeId: string, event: string) => leadAdminEvents.filter((e) => e.placeId === placeId && e.event === event);

test("import: auth, normalisation, landline/N-A handling, invalid rows, idempotent re-import", async () => {
  const noKey = await app.inject({ method: "POST", url: "/api/integration/import", payload: [] });
  assert.equal(noKey.statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/api/integration/import", headers: { "x-api-key": "wrong-wrong-wrong-wrong" }, payload: [] })).statusCode, 401);

  const res = await app.inject({
    method: "POST", url: "/api/integration/import", headers: L,
    payload: [
      lead("A", "+91 85278 11336"),
      lead("B", "98765 43210", { audit: { leadType: "Expired Domain" } }),
      lead("C", "N/A"),
      lead("D", "+91 11 2345 6789"),            // landline
      { placeId: "bad" },                      // missing name
      lead("A", "+91 85278 11336"),            // duplicate within payload
    ],
  });
  assert.equal(res.statusCode, 200);
  const j = res.json();
  assert.equal(j.success, true);
  assert.equal(j.count, 4);
  assert.equal(j.created, 4);
  assert.equal(j.withoutWhatsAppPhone, 2);
  assert.equal(j.invalid.length, 1);

  const a = await prisma.lead.findUniqueOrThrow({ where: { placeId: "A" } });
  assert.equal(a.phone, "+918527811336");
  assert.equal(a.rawPhone, "+91 85278 11336");
  assert.equal(a.leadType, "NO_WEBSITE");
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { placeId: "B" } })).leadType, "BROKEN_SITE");
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { placeId: "D" } })).phone, null);

  const again = (await app.inject({ method: "POST", url: "/api/integration/import", headers: L, payload: { leads: [lead("A", "+91 85278 11336"), lead("E", "+91 99999 12345")] } })).json();
  assert.equal(again.count, 2);
  assert.equal(again.created, 1);
  assert.equal(again.skippedExisting, 1);
});

test("daily run: sends message 1 once to eligible leads only, with correct template + params", async () => {
  const s = await sender.runDailyDrip("MANUAL");
  assert.equal(s?.sent, 3); // A, B, E (C and D have no WhatsApp phone)
  assert.equal(graphCalls.length, 3);
  const callA = graphCalls.find((c) => c.to === "918527811336")!;
  assert.equal(callA.template, "biz_seq_01");
  assert.deepEqual(callA.params, ["Biz A", "Test Category", "Sector 9", "your Google listing doesn't link to a website"]);
  assert.deepEqual(callA.payloads, [{ index: 0, payload: "GET_SERVICE_DETAILS" }, { index: 1, payload: "NOT_INTERESTED" }]);

  const second = await sender.runDailyDrip("MANUAL");
  assert.equal(second?.sent, 0, "24h gap must prevent a second send");
  assert.equal(graphCalls.length, 3);

  await flush();
  assert.equal(events("A", "MESSAGE_SENT").length, 1);
  assert.equal(events("A", "MESSAGE_SENT")[0].sentMessageNumber, 1);
  assert.equal(events("A", "MESSAGE_SENT")[0].key, LEAD_KEY);
});

test("idempotency: concurrent sends of the same message number produce exactly one send", async () => {
  const before = graphCalls.length;
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => sender.sendNextMessage("E", { force: true })));
  assert.equal(results.filter((r) => r.status === "SENT").length, 1);
  assert.equal(graphCalls.length, before + 1);
  assert.equal(graphCalls.at(-1)!.template, "biz_seq_02");
  const logs = await prisma.sendLog.findMany({ where: { placeId: "E" }, orderBy: { messageNumber: "asc" } });
  assert.deepEqual(logs.map((l) => l.messageNumber), [1, 2]);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { placeId: "E" } })).sentMessageNumber, 2);
});

test("admin: auth, list, send-next override, 404/409 mapping", async () => {
  assert.equal((await app.inject({ url: "/admin/leads" })).statusCode, 401);
  assert.equal((await app.inject({ url: "/admin/leads", headers: L })).statusCode, 401, "integration key must not open admin");
  const list = (await app.inject({ url: "/admin/leads?pageSize=2&page=1", headers: A })).json();
  assert.equal(list.total, 5);
  assert.equal(list.data.length, 2);

  const ok = await app.inject({ method: "POST", url: "/admin/leads/B/send-next", headers: A });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().messageNumber, 2);
  assert.equal((await app.inject({ method: "POST", url: "/admin/leads/nope/send-next", headers: A })).statusCode, 404);
  assert.equal((await app.inject({ method: "POST", url: "/admin/leads/C/send-next", headers: A })).statusCode, 409);
});

test("webhook: verification handshake + signature enforcement", async () => {
  const good = await app.inject({ url: "/webhook?hub.mode=subscribe&hub.verify_token=verify&hub.challenge=12345" });
  assert.equal(good.statusCode, 200);
  assert.equal(good.body, "12345");
  assert.equal((await app.inject({ url: "/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1" })).statusCode, 403);

  const raw = JSON.stringify({ entry: [] });
  const bad = await app.inject({ method: "POST", url: "/webhook", headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=deadbeef" }, payload: raw });
  assert.equal(bad.statusCode, 401);
  const none = await app.inject({ method: "POST", url: "/webhook", headers: { "content-type": "application/json" }, payload: raw });
  assert.equal(none.statusCode, 401);
  const ok = await app.inject({ method: "POST", url: "/webhook", headers: { "content-type": "application/json", "x-hub-signature-256": sign(raw) }, payload: raw });
  assert.equal(ok.statusCode, 200);
});

const post = (value: object) => {
  const raw = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value }] }] });
  return app.inject({ method: "POST", url: "/webhook", headers: { "content-type": "application/json", "x-hub-signature-256": sign(raw) }, payload: raw });
};

test("webhook: human reply flags lead, keeps drip active, notifies, dedupes redelivery", async () => {
  const msg = { id: "wamid.in1", from: "919876543210", type: "text", text: { body: "Yes, tell me more" } };
  await post({ messages: [msg] });
  await post({ messages: [msg] }); // Meta redelivery
  const b = await prisma.lead.findUniqueOrThrow({ where: { placeId: "B" } });
  assert.equal(b.awaitingHumanReply, true);
  assert.equal(b.isInterested, true);
  assert.ok(b.lastInboundAt);
  await flush();
  assert.equal(events("B", "REPLIED").length, 1, "duplicate delivery must not re-notify");
  // still eligible for further drip
  assert.equal((await sender.sendNextMessage("B", { force: true })).status, "SENT");
});

test("webhook: delivery statuses advance forward only", async () => {
  const log = await prisma.sendLog.findFirstOrThrow({ where: { placeId: "A", messageNumber: 1 } });
  await post({ statuses: [{ id: log.waMessageId, status: "read", recipient_id: "918527811336" }] });
  await post({ statuses: [{ id: log.waMessageId, status: "delivered", recipient_id: "918527811336" }] }); // late
  const after = await prisma.sendLog.findUniqueOrThrow({ where: { id: log.id } });
  assert.equal(after.status, "READ");
  assert.ok(after.deliveredAt && after.readAt);
});

test("webhook: quick-reply button opts out, archives, notifies, suppresses re-import", async () => {
  await post({ messages: [{ id: "wamid.in2", from: "918527811336", type: "button", button: { payload: "NOT_INTERESTED", text: "Not interested" } }] });
  const a = await prisma.lead.findUniqueOrThrow({ where: { placeId: "A" } });
  assert.equal(a.isInterested, false);
  assert.ok(a.archivedAt);
  const arch = await prisma.archivedLead.findUniqueOrThrow({ where: { placeId: "A" } });
  assert.equal(arch.reason, "USER_BUTTON");
  await flush();
  assert.equal(events("A", "OPTED_OUT").length, 1);
  assert.equal(events("A", "OPTED_OUT")[0].isInterested, false);

  const status = (await app.inject({ url: "/api/integration/status/A", headers: L })).json();
  assert.equal(status.isInterested, false);
  assert.equal(status.optedOut, true);

  // never sent to again, even with manual override
  const calls = graphCalls.length;
  assert.equal((await sender.sendNextMessage("A", { force: true })).status, "SKIPPED");
  assert.equal(graphCalls.length, calls);

  // same number under a different placeId is suppressed on import
  const re = (await app.inject({ method: "POST", url: "/api/integration/import", headers: L, payload: [lead("A2", "+91 85278 11336")] })).json();
  assert.equal(re.suppressed, 1);
  const a2 = await prisma.lead.findUniqueOrThrow({ where: { placeId: "A2" } });
  assert.equal(a2.isInterested, false);
});

test("webhook: STOP keyword opts out; ordinary words containing 'stop' do not", async () => {
  await post({ messages: [{ id: "wamid.in3", from: "919999912345", type: "text", text: { body: "Hmm what's the price? Don't stop by tomorrow, call me when you can please" } }] });
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { placeId: "E" } })).isInterested, true);
  await post({ messages: [{ id: "wamid.in4", from: "919999912345", type: "text", text: { body: "Stop." } }] });
  const e = await prisma.lead.findUniqueOrThrow({ where: { placeId: "E" } });
  assert.equal(e.isInterested, false);
  assert.equal((await prisma.archivedLead.findUniqueOrThrow({ where: { placeId: "E" } })).reason, "USER_KEYWORD");
});

test("admin PATCH: manual opt-out archives + notifies; re-enabling is rejected", async () => {
  await app.inject({ method: "POST", url: "/api/integration/import", headers: L, payload: [lead("F", "+91 90000 11111")] });
  const bad = await app.inject({ method: "PATCH", url: "/admin/leads/F", headers: A, payload: { isInterested: true } });
  assert.equal(bad.statusCode, 400);
  const ok = await app.inject({ method: "PATCH", url: "/admin/leads/F", headers: A, payload: { isInterested: false } });
  assert.equal(ok.statusCode, 200);
  assert.equal((await prisma.archivedLead.findUniqueOrThrow({ where: { placeId: "F" } })).reason, "ADMIN");
  await flush();
  assert.equal(events("F", "OPTED_OUT").length, 1);
  // second opt-out is a no-op (no duplicate event)
  await app.inject({ method: "PATCH", url: "/admin/leads/F", headers: A, payload: { isInterested: false } });
  await flush();
  assert.equal(events("F", "OPTED_OUT").length, 1);
});

test("sequence: message 15 fires SEQUENCE_COMPLETE and nothing is sent after it", async () => {
  await app.inject({ method: "POST", url: "/api/integration/import", headers: L, payload: [lead("G", "+91 90000 22222")] });
  await prisma.lead.update({ where: { placeId: "G" }, data: { sentMessageNumber: 14, isSent: true, lastSentAt: new Date(Date.now() - 25 * 3_600_000) } });
  const r = await sender.sendNextMessage("G");
  assert.deepEqual({ s: r.status, n: (r as any).messageNumber, c: (r as any).sequenceComplete }, { s: "SENT", n: 15, c: true });
  assert.equal(graphCalls.at(-1)!.template, "biz_seq_15");
  await flush();
  assert.equal(events("G", "SEQUENCE_COMPLETE").length, 1);
  assert.equal((await sender.sendNextMessage("G", { force: true })).status, "SKIPPED");
  const st = (await app.inject({ url: "/api/integration/status/G", headers: L })).json();
  assert.equal(st.sequenceComplete, true);
  assert.equal(st.sentMessageNumber, 15);
});

test("failures: undeliverable number marks lead unreachable; retryable error can be retried; global error aborts run", async () => {
  await app.inject({ method: "POST", url: "/api/integration/import", headers: L, payload: [lead("H", "+91 90000 33333"), lead("I", "+91 90000 44444"), lead("J", "+91 90000 55555")] });

  graphBehavior = (to) => to === "919000033333" ? { status: 400, body: { error: { code: 131026, message: "Message undeliverable" } } } : { status: 200, body: null };
  const h = await sender.sendNextMessage("H");
  assert.equal(h.status, "FAILED");
  const hRow = await prisma.lead.findUniqueOrThrow({ where: { placeId: "H" } });
  assert.equal(hRow.isUnreachable, true);
  assert.equal(hRow.sentMessageNumber, 0);
  await flush();
  assert.equal(events("H", "FAILED").length, 1);
  assert.equal((await sender.sendNextMessage("H")).status, "SKIPPED");

  // retryable (e.g. 131049): slot is released, next attempt succeeds and still uses message #1
  graphBehavior = (to) => to === "919000044444" ? { status: 400, body: { error: { code: 131049, message: "healthy ecosystem" } } } : { status: 200, body: null };
  assert.equal((await sender.sendNextMessage("I")).status, "FAILED");
  assert.equal((await prisma.sendLog.findUniqueOrThrow({ where: { placeId_messageNumber: { placeId: "I", messageNumber: 1 } } })).status, "FAILED");
  graphBehavior = () => ({ status: 200, body: null });
  const retry = await sender.sendNextMessage("I");
  assert.equal(retry.status, "SENT");
  const iRow = await prisma.lead.findUniqueOrThrow({ where: { placeId: "I" } });
  assert.equal(iRow.sentMessageNumber, 1);
  assert.equal(iRow.failedAttempts, 0);
  assert.equal((await prisma.sendLog.findMany({ where: { placeId: "I" } })).length, 1, "one SendLog row, reused");

  // template missing (132001) is classified TEMPLATE: those leads wait, nobody is marked failed, and the
  // run doesn't hammer Meta again for the same template.
  graphBehavior = () => ({ status: 404, body: { error: { code: 132001, message: "Template does not exist" } } });
  const run = await sender.runDailyDrip("MANUAL");
  assert.equal(run?.aborted, false);
  assert.match(run?.abortReason ?? "", /TEMPLATES_PENDING/);
  assert.equal(run?.failed, 0);
  assert.equal(run?.attempted, 1, "only the first lead per template reaches Meta");
  graphBehavior = () => ({ status: 200, body: null });

  // account-level error (e.g. expired token, code 190) aborts the whole run instead of failing every lead
  await prisma.lead.update({ where: { placeId: "J" }, data: { lastSentAt: null } });
  graphBehavior = () => ({ status: 401, body: { error: { code: 190, message: "Token expired" } } });
  const abortRun = await sender.runDailyDrip("MANUAL");
  assert.equal(abortRun?.aborted, true);
  assert.match(abortRun?.abortReason ?? "", /GLOBAL/);
  assert.equal(abortRun?.failed, 1, "stops after the first failing lead");
  graphBehavior = () => ({ status: 200, body: null });
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { placeId: "J" } })).sentMessageNumber, 0);
});

test("status endpoints: single, batch, 404", async () => {
  assert.equal((await app.inject({ url: "/api/integration/status/zzz", headers: L })).statusCode, 404);
  const batch = (await app.inject({ method: "POST", url: "/api/integration/status/batch", headers: L, payload: { placeIds: ["A", "B", "G", "missing"] } })).json();
  assert.equal(batch.statuses.length, 3);
  assert.equal(batch.statuses.find((s: any) => s.placeId === "B").awaitingHumanReply, true);
  assert.equal((await app.inject({ url: "/health" })).json().db, true);
});

test("service types: per-service template set, startMessage, signed callbacks, delivered/read events", async () => {
  const res = (await app.inject({
    method: "POST", url: "/api/integration/import", headers: L,
    payload: [
      lead("S1", "+91 90000 66666", { serviceType: "ai_automation", startMessage: 3 }),
      lead("S2", "+91 90000 77777", { serviceType: "nope" }),
      lead("S3", "+91 90000 88888", { serviceType: "api_integration", startMessage: 16 }),
      lead("S4", "+91 90000 99999", { serviceType: "web_development", audit: { leadType: "BROKEN_WEBSITE" } }),
    ],
  })).json();
  assert.equal(res.created, 2);
  assert.equal(res.invalid.length, 2);

  const out = await sender.sendNextMessage("S1");
  assert.equal(out.status, "SENT");
  assert.equal((out as any).messageNumber, 3);
  const call = graphCalls.at(-1)!;
  assert.equal(call.template, "biz_ai_seq_03");
  assert.match(call.params[3]!, /handled automatically/);

  await sender.sendNextMessage("S4");
  assert.equal(graphCalls.at(-1)!.template, "biz_seq_01", "web_development sends the approved generic templates");
  assert.match(graphCalls.at(-1)!.params[3]!, /couldn't be reached/, "BROKEN_WEBSITE maps to BROKEN_SITE");

  const log = await prisma.sendLog.findFirstOrThrow({ where: { placeId: "S1" } });
  await post({ statuses: [{ id: log.waMessageId, status: "delivered", recipient_id: "919000066666" }] });
  await post({ statuses: [{ id: log.waMessageId, status: "read", recipient_id: "919000066666" }] });
  await flush();
  const sent = events("S1", "MESSAGE_SENT")[0];
  assert.equal(sent.serviceType, "ai_automation");
  assert.equal(sent.messageNumber, 3);
  assert.equal(sent.waMessageId, log.waMessageId);
  assert.equal(events("S1", "MESSAGE_DELIVERED").length, 1);
  assert.equal(events("S1", "MESSAGE_READ").length, 1);
  assert.ok(leadAdminEvents.every((e) => e.sigOk), "every callback must carry a valid HMAC signature");

  const status = (await app.inject({ url: "/api/integration/status/S1", headers: L })).json();
  assert.equal(status.serviceType, "ai_automation");
  const svc = (await app.inject({ url: "/api/integration/services", headers: L })).json();
  assert.deepEqual(svc.services.map((x: any) => x.key), ["web_development", "ai_automation", "api_integration"]);
});

test("runtime config: auth, masking, pause switch blocks every send path", async () => {
  assert.equal((await app.inject({ url: "/admin/config", headers: L })).statusCode, 401);
  const put = await app.inject({ method: "PUT", url: "/admin/config", headers: A, payload: { accessToken: "EAAB-new-token-123456", sendingEnabled: false } });
  assert.equal(put.statusCode, 200);
  assert.equal(put.json().config.accessToken, "••••3456");
  assert.equal(put.json().config.sendingEnabled, false);
  assert.equal((await app.inject({ method: "PUT", url: "/admin/config", headers: A, payload: {} })).statusCode, 400);

  await app.inject({ method: "POST", url: "/api/integration/import", headers: L, payload: [lead("P1", "+91 91111 22222")] });
  const calls = graphCalls.length;
  const forced = await app.inject({ method: "POST", url: "/admin/leads/P1/send-next", headers: A });
  assert.equal(forced.statusCode, 409);
  assert.equal(forced.json().reason, "SENDING_DISABLED");
  assert.equal(await sender.runDailyDrip("MANUAL"), null);
  assert.equal(graphCalls.length, calls);

  await app.inject({ method: "PUT", url: "/admin/config", headers: A, payload: { sendingEnabled: true } });
  assert.equal((await sender.sendNextMessage("P1")).status, "SENT");
  assert.equal(graphCalls.length, calls + 1);
  assert.equal((await app.inject({ method: "PUT", url: "/admin/config", headers: A, payload: { accessToken: "" } })).statusCode, 400, "empty token rejected");
});


// ---------------------------------------------------------------------------
// Multi-service import aliases, batch send, "Get Service Details" auto-reply, chat history
// ---------------------------------------------------------------------------

async function waitForReport(id: string) {
  for (let i = 0; i < 100; i++) {
    const r = await prisma.runReport.findUniqueOrThrow({ where: { id } });
    if (r.finishedAt) return r;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error("batch did not finish");
}
const batch = (payload: unknown, headers: Record<string, string> = L) =>
  app.inject({ method: "POST", url: "/api/integration/send-batch", headers, payload: payload as object });

test("import: CRM serviceType aliases are stored as canonical keys; unknown values are rejected per row", async () => {
  const res = (await app.inject({
    method: "POST", url: "/api/integration/import", headers: L,
    payload: { leads: [
      lead("V1", "+91 90001 10001", { serviceType: "WEB_DEV" }),
      lead("V2", "+91 90001 10002", { serviceType: "AI_AUTOMATION" }),
      lead("V3", "+91 90001 10003", { serviceType: "integration" }),
      lead("V4", "+91 90001 10004", { serviceType: "FOO" }),
    ] },
  })).json();
  assert.equal(res.created, 3);
  assert.equal(res.invalid.length, 1);
  const types = Object.fromEntries((await prisma.lead.findMany({ where: { placeId: { in: ["V1", "V2", "V3"] } } })).map((l) => [l.placeId, l.serviceType]));
  assert.deepEqual(types, { V1: "web_development", V2: "ai_automation", V3: "api_integration" });
  await sender.sendNextMessage("V3", { force: true });
  assert.equal(graphCalls.at(-1)!.template, "biz_api_seq_01");
});

test("send-batch: auth + validation, 202 with report, only selected leads, dedupe, cooldown, DAILY_SEND_LIMIT", async () => {
  await app.inject({ method: "POST", url: "/api/integration/import", headers: L, payload: [
    lead("H1", "+91 90002 20001"), lead("H2", "+91 90002 20002"), lead("H3", "+91 90002 20003"), lead("H4", "+91 90002 20004"),
  ] });

  assert.equal((await batch({ placeIds: ["H1"] }, {})).statusCode, 401);
  assert.equal((await batch({ placeIds: [] })).statusCode, 400);
  assert.equal((await batch({ placeIds: Array.from({ length: 501 }, (_, i) => `x${i}`) })).statusCode, 400);
  assert.equal((await batch({ placeIds: ["H1"], bypassCooldown: "yes" })).statusCode, 400);

  const calls0 = graphCalls.length;
  const res = await batch({ placeIds: ["H1", "H2", "nope", "H1"] });
  assert.equal(res.statusCode, 202);
  const j = res.json();
  assert.equal(j.accepted, true);
  assert.equal(j.count, 3, "duplicates collapsed");
  const rep = await waitForReport(j.runReportId);
  assert.equal(rep.trigger, "BATCH_API");
  assert.equal(rep.sent, 2);
  assert.equal(rep.skipped, 1, "unknown placeId is skipped, not fatal");
  assert.equal(graphCalls.length, calls0 + 2);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { placeId: "H3" } })).sentMessageNumber, 0, "unselected leads untouched");

  // 24h gap applies unless bypassed; UNIQUE(placeId,messageNumber) keeps it to one send per message number.
  const again = await waitForReport((await batch({ placeIds: ["H1"] })).json().runReportId);
  assert.equal(again.sent, 0);
  const bypass = await waitForReport((await batch({ placeIds: ["H1"], bypassCooldown: true })).json().runReportId);
  assert.equal(bypass.sent, 1);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { placeId: "H1" } })).sentMessageNumber, 2);
  assert.deepEqual((await prisma.sendLog.findMany({ where: { placeId: "H1" }, orderBy: { messageNumber: "asc" } })).map((l) => l.messageNumber), [1, 2]);

  // DAILY_SEND_LIMIT=2 for this run: 3 fresh targets -> 2 sent, rest reported as skipped with the reason.
  const capped = await waitForReport((await batch({ placeIds: ["H3", "H4", "V1", "V2"] })).json().runReportId);
  assert.equal(capped.sent, 2);
  assert.equal(capped.skipped, 2);
  assert.match(capped.abortReason ?? "", /DAILY_SEND_LIMIT/);
});

test("auto-reply: Get Service Details replies with purchase link, flags lead, logs both sides, notifies once", async () => {
  await app.inject({ method: "POST", url: "/api/integration/import", headers: L, payload: [lead("I1", "+91 90003 30001"), lead("I2", "+91 90003 30002")] });
  await sender.sendNextMessage("I1");
  await sender.sendNextMessage("I2");

  const tap = { id: "wamid.det1", from: "919000330001", type: "button", button: { payload: "GET_SERVICE_DETAILS", text: "Get Service Details" } };
  const texts0 = textCalls.length;
  assert.equal((await post({ messages: [tap] })).statusCode, 200);
  await post({ messages: [tap] }); // Meta redelivery must not double-reply
  assert.equal(textCalls.length, texts0 + 1);
  const t = textCalls.at(-1)!;
  assert.equal(t.to, "919000330001");
  assert.ok(t.body.includes("https://example.com/buy"));
  assert.equal(t.preview, true);

  const i1 = await prisma.lead.findUniqueOrThrow({ where: { placeId: "I1" } });
  assert.equal(i1.awaitingHumanReply, true);
  assert.ok(i1.lastInboundAt);
  assert.equal(i1.isInterested, true);

  const chat = await prisma.chatMessage.findMany({ where: { placeId: "I1" }, orderBy: { createdAt: "asc" } });
  assert.deepEqual(chat.map((c) => [c.direction, c.messageType]), [["OUTBOUND", "TEMPLATE"], ["INBOUND", "BUTTON"], ["OUTBOUND", "TEXT"]]);
  assert.equal(chat[1]!.body, "Get Service Details");
  assert.equal(chat[1]!.wamid, "wamid.det1");
  assert.equal(chat[2]!.body, t.body);
  assert.ok(chat[0]!.body.includes("Biz I1"), "template body is rendered with the lead's variables");

  await flush();
  assert.equal(events("I1", "HUMAN_REPLY_NEEDED").length, 1);
  assert.equal(events("I1", "REPLIED").length, 0);

  // Typing the words works too.
  await post({ messages: [{ id: "wamid.det2", from: "919000330001", type: "text", text: { body: "get service details" } }] });
  assert.equal(textCalls.length, texts0 + 2);

  // Opted-out numbers never get an auto-reply.
  await post({ messages: [{ id: "wamid.det3", from: "919000330002", type: "button", button: { payload: "NOT_INTERESTED", text: "Not Interested" } }] });
  const before = textCalls.length;
  await post({ messages: [{ id: "wamid.det4", from: "919000330002", type: "button", button: { payload: "GET_SERVICE_DETAILS", text: "Get Service Details" } }] });
  assert.equal(textCalls.length, before);
  assert.equal((await prisma.lead.findUniqueOrThrow({ where: { placeId: "I2" } })).isInterested, false);
});

test("chat API: history (oldest first, paged), manual reply needs an open 24h window and consent", async () => {
  assert.equal((await app.inject({ url: "/api/integration/chat/I1" })).statusCode, 401);
  assert.equal((await app.inject({ url: "/api/integration/chat/ghost", headers: L })).statusCode, 404);

  const hist = (await app.inject({ url: "/api/integration/chat/I1", headers: L })).json();
  assert.equal(hist.success, true);
  assert.ok(hist.messages.length >= 4);
  const times = hist.messages.map((m: any) => +new Date(m.createdAt));
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  const last2 = (await app.inject({ url: "/api/integration/chat/I1?limit=2", headers: L })).json();
  assert.deepEqual(last2.messages.map((m: any) => m.id), hist.messages.slice(-2).map((m: any) => m.id));

  const reply = (id: string, payload: unknown) => app.inject({ method: "POST", url: `/api/integration/chat/${id}/reply`, headers: L, payload: payload as object });
  assert.equal((await reply("I1", { text: "" })).statusCode, 400);
  assert.equal((await reply("ghost", { text: "hi" })).statusCode, 404);
  assert.equal((await reply("H1", { text: "hi" })).statusCode, 409, "lead never wrote to us: window closed");
  assert.equal((await reply("I2", { text: "hi" })).statusCode, 409, "opted out");

  const texts0 = textCalls.length;
  const ok = await reply("I1", { text: "Hi! Happy to walk you through the options." });
  assert.equal(ok.statusCode, 200);
  assert.equal(textCalls.length, texts0 + 1);
  assert.equal(textCalls.at(-1)!.body, "Hi! Happy to walk you through the options.");
  const saved = await prisma.chatMessage.findFirstOrThrow({ where: { placeId: "I1", wamid: ok.json().wamid } });
  assert.equal(saved.direction, "OUTBOUND");

  await prisma.lead.update({ where: { placeId: "I1" }, data: { lastInboundAt: new Date(Date.now() - 25 * 3_600_000) } });
  assert.equal((await reply("I1", { text: "late" })).statusCode, 409, "window expired after 24h");
});
