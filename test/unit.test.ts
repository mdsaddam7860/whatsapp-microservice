import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

// Env must be set before any src module is imported.
process.env.DATABASE_URL = "postgresql://x:x@localhost:5432/x";
process.env.WHATSAPP_ACCESS_TOKEN = "t";
process.env.WHATSAPP_PHONE_NUMBER_ID = "1";
process.env.WHATSAPP_WABA_ID = "2";
process.env.WHATSAPP_APP_SECRET = "secret";
process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = "verify";
process.env.ADMIN_API_KEY = "admin-key-admin-key";
process.env.LEAD_GENERATOR_API_KEY = "lead-key-lead-key!";
process.env.DEFAULT_COUNTRY_CODE = "IN";
process.env.SENDER_BUSINESS_NAME = "Acme Studio";
process.env.SERVICE_PURCHASE_URL = "https://example.com/buy";

const { normalizePhone } = await import("../src/utils/phone.js");
const { verifyMetaSignature } = await import("../src/utils/security.js");
const { matchesStopKeyword, classifyMessage } = await import("../src/services/inbound.js");
const { buildBodies, buildServiceBodies, SERVICE_TYPES, normalizeServiceType, buildButtons, renderTemplateBody } = await import("../src/templates/definitions.js");
const { serviceDetailsText } = await import("../src/services/chat.js");
const { env } = await import("../src/config/env.js");
const { buildTemplateParams, cleanParam } = await import("../src/services/finding.js");
const { normalizeLeadType } = await import("../src/services/importer.js");
const { templateName, isServiceEnabled } = await import("../src/config/env.js");

test("phone: normalises Indian mobile from the export format", () => {
  const p = normalizePhone("+91 85278 11336");
  assert.equal(p?.e164, "+918527811336");
  assert.equal(p?.isMobile, true);
});
test("phone: national format uses DEFAULT_COUNTRY_CODE", () => {
  assert.equal(normalizePhone("098765 43210")?.e164, "+919876543210");
});
test("phone: N/A and junk return null", () => {
  for (const v of ["N/A", "", null, undefined, "12"]) assert.equal(normalizePhone(v as string), null);
});
test("phone: Indian landline is not WhatsApp-capable", () => {
  const p = normalizePhone("+91 11 2345 6789");
  assert.equal(p?.isMobile, false);
});

test("signature: valid and invalid", () => {
  const body = Buffer.from('{"a":1}');
  const good = "sha256=" + createHmac("sha256", "secret").update(body).digest("hex");
  assert.equal(verifyMetaSignature(body, good, "secret"), true);
  assert.equal(verifyMetaSignature(body, good.slice(0, -1) + "0", "secret"), false);
  assert.equal(verifyMetaSignature(body, undefined, "secret"), false);
  assert.equal(verifyMetaSignature(Buffer.from("tampered"), good, "secret"), false);
});

test("stop keywords: exact, punctuation, curly apostrophe, short sentences", () => {
  for (const t of ["STOP", "stop", "Stop.", "Not interested", "opt out", "Don’t message", "do not message me", "please stop"]) {
    assert.equal(matchesStopKeyword(t), true, t);
  }
});
test("stop keywords: long or unrelated messages are NOT opt-outs", () => {
  for (const t of ["Yes please send details", "How much does it cost?", "bus stop is near our office and we can talk tomorrow ok", "unstoppable"]) {
    assert.equal(matchesStopKeyword(t), false, t);
  }
});

test("classify: quick-reply payload, keyword, other text, unsupported", () => {
  assert.equal(classifyMessage({ id: "1", from: "9", type: "button", button: { payload: "NOT_INTERESTED", text: "Not interested" } }), "OPT_OUT_BUTTON");
  assert.equal(classifyMessage({ id: "2", from: "9", type: "text", text: { body: "STOP" } }), "OPT_OUT_KEYWORD");
  assert.equal(classifyMessage({ id: "3", from: "9", type: "text", text: { body: "Tell me more" } }), "HUMAN_REPLY");
  assert.equal(classifyMessage({ id: "4", from: "9", type: "image" }), "HUMAN_REPLY");
  assert.equal(classifyMessage({ id: "5", from: "9", type: "unsupported" }), "IGNORE");
});

test("templates: 15 bodies, each has {{1}}-{{4}}, <=1024 chars, none start/end with a variable", () => {
  const bodies = buildBodies("Acme Studio");
  assert.equal(bodies.length, 15);
  for (const [i, b] of bodies.entries()) {
    for (const v of ["{{1}}", "{{2}}", "{{3}}", "{{4}}"]) assert.ok(b.includes(v), `#${i + 1} missing ${v}`);
    assert.ok(b.length <= 1024, `#${i + 1} too long`);
    assert.ok(!b.startsWith("{{") && !/\{\{\d\}\}$/.test(b), `#${i + 1} starts/ends with variable`);
    assert.ok(!/\{\{[5-9]\}\}/.test(b), `#${i + 1} has unexpected variable`);
  }
  assert.equal(new Set(bodies).size, 15);
});
test("templates: names", () => {
  assert.equal(templateName(1), "biz_seq_01");
  assert.equal(templateName(15), "biz_seq_15");
});

test("params: sanitised, niche-agnostic, with fallbacks", () => {
  const params = buildTemplateParams({
    name: "Foo\n  Bar\tBaz", category: null, subArea: null, city: "Noida",
    leadType: "NO_WEBSITE", auditScore: null, hasSsl: null,
  });
  assert.equal(params[0], "Foo Bar Baz");
  assert.equal(params[1], "business");
  assert.equal(params[2], "Noida");
  assert.match(params[3], /doesn't link to a website/);
  assert.equal(cleanParam("   ", "x"), "x");
});

test("leadType: Expired/Parked map to BROKEN_SITE", () => {
  assert.equal(normalizeLeadType("Expired Domain"), "BROKEN_SITE");
  assert.equal(normalizeLeadType("no-website"), "NO_WEBSITE");
  assert.equal(normalizeLeadType("poor seo"), "POOR_SEO");
  assert.equal(normalizeLeadType("HEALTHY"), "HEALTHY");
});

test("service template sets: 3 x 15 valid bodies, distinct names", () => {
  const names = new Set<string>();
  for (const svc of SERVICE_TYPES) {
    const bodies = buildServiceBodies("Acme Studio", svc);
    assert.equal(bodies.length, 15);
    assert.equal(new Set(bodies).size, 15);
    for (const [i, b] of bodies.entries()) {
      for (const v of ["{{1}}", "{{2}}", "{{3}}", "{{4}}"]) assert.ok(b.includes(v), `${svc} #${i + 1} missing ${v}`);
      assert.ok(b.length <= 1024, `${svc} #${i + 1} too long`);
      assert.ok(!b.startsWith("{{") && !/\{\{\d\}\}$/.test(b), `${svc} #${i + 1} starts/ends with variable`);
      assert.ok(!/\{\{[5-9]\}\}/.test(b));
      names.add(templateName(i + 1, svc));
    }
  }
  // web_development shares the generic set, so only ai + api add new names (15 + 15 + 15 shared with generic)
  assert.equal(names.size, 45); // web = generic biz_seq_NN, plus biz_ai_seq_NN and biz_api_seq_NN
  assert.equal(templateName(3, "web_development"), "biz_seq_03", "web_development uses the approved generic set");
  assert.equal(templateName(3, "ai_automation"), "biz_ai_seq_03");
  assert.equal(templateName(3, "unknown"), "biz_seq_03");
  assert.equal(templateName(3, null), "biz_seq_03");
});

test("service enablement: only web_development is on by default", () => {
  assert.equal(isServiceEnabled("web_development"), true);
  assert.equal(isServiceEnabled("ai_automation"), false);
  assert.equal(isServiceEnabled("api_integration"), false);
  assert.equal(isServiceEnabled("nope"), false);
});


test("classify: Get Service Details by payload, button text or typed words; opt-outs still win", () => {
  const tap = { id: "1", from: "9", type: "button", button: { payload: "GET_SERVICE_DETAILS", text: "Get Service Details" } };
  assert.equal(classifyMessage(tap), "SERVICE_DETAILS");
  assert.equal(classifyMessage({ id: "2", from: "9", type: "button", button: { text: "get service details" } }), "SERVICE_DETAILS");
  assert.equal(classifyMessage({ id: "3", from: "9", type: "text", text: { body: "  GET   service details! " } }), "SERVICE_DETAILS");
  assert.equal(classifyMessage({ id: "4", from: "9", type: "interactive", interactive: { button_reply: { id: "GET_SERVICE_DETAILS", title: "x" } } }), "SERVICE_DETAILS");
  assert.equal(classifyMessage({ id: "5", from: "9", type: "text", text: { body: "Can I get service details for AI?" } }), "HUMAN_REPLY");
  assert.equal(classifyMessage({ id: "6", from: "9", type: "button", button: { payload: "NOT_INTERESTED", text: "Not Interested" } }), "OPT_OUT_BUTTON");
});

test("buttons: 3 buttons, quick replies grouped (Meta rule), URL points at SERVICE_PURCHASE_URL", () => {
  const b = buildButtons(env.SERVICE_PURCHASE_URL);
  assert.deepEqual(b.map((x) => x.text), ["Get Service Details", "Not Interested", "View & Buy Online"]);
  assert.deepEqual(b.map((x) => x.type), ["QUICK_REPLY", "QUICK_REPLY", "URL"]);
  assert.equal((b[2] as { url: string }).url, "https://example.com/buy");
  assert.ok(b.every((x) => x.text.length <= 25));
});

test("serviceType: CRM aliases map to stored keys", () => {
  assert.equal(normalizeServiceType("WEB_DEV"), "web_development");
  assert.equal(normalizeServiceType("ai_automation"), "ai_automation");
  assert.equal(normalizeServiceType("AI Automation"), "ai_automation");
  assert.equal(normalizeServiceType("INTEGRATION"), "api_integration");
  assert.equal(normalizeServiceType("api_integration"), "api_integration");
  assert.equal(normalizeServiceType("nope"), null);
  assert.equal(normalizeServiceType(undefined), null);
});

test("service details text always contains the purchase URL; defaults are sane", () => {
  assert.ok(serviceDetailsText().includes("https://example.com/buy"));
  assert.equal(env.DAILY_SEND_LIMIT, 200);
});

test("renderTemplateBody fills {{n}} and leaves unknown ones", () => {
  assert.equal(renderTemplateBody("Hi {{1}} from {{2}} {{9}}", ["A", "B"]), "Hi A from B {{9}}");
});
