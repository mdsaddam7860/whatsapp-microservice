/**
 * Template copy.
 *
 * Legacy generic set (no serviceType): `<prefix>_seq_01..15`, `buildBodies()`.
 * Per-service sets: `<prefix>_<slug>_seq_01..15`, `buildServiceBodies()`.
 *
 * Variables are identical everywhere:
 *   {{1}} business name  {{2}} category  {{3}} sub-area  {{4}} finding / observation
 * Keep all four in every body and each body under 1024 characters (Meta's limit).
 * SENDER_BUSINESS_NAME is baked into the text when a template is created.
 */
export const BODY_EXAMPLES = [
  "Acme Business",
  "Local Business",
  "Downtown",
  "your Google listing doesn't link to a website",
] as const;

export const FOOTER_TEXT = "Reply STOP to opt out";

// Buttons. Meta requires quick replies to be grouped (they can't be split by a URL button), so the
// order is: Get Service Details, Not Interested, View & Buy Online. The first two are quick replies
// whose payloads we set at send time (index = position in this list); the URL button is static.
export const DETAILS_BUTTON_TEXT = "Get Service Details";
export const DETAILS_BUTTON_PAYLOAD = "GET_SERVICE_DETAILS";
export const DETAILS_BUTTON_INDEX = 0;
export const BUTTON_TEXT = "Not Interested";
export const BUTTON_PAYLOAD = "NOT_INTERESTED";
export const NOT_INTERESTED_BUTTON_INDEX = 1;
export const URL_BUTTON_TEXT = "View & Buy Online";

export type TemplateButton =
  | { type: "QUICK_REPLY"; text: string }
  | { type: "URL"; text: string; url: string };

export function buildButtons(purchaseUrl: string): TemplateButton[] {
  return [
    { type: "QUICK_REPLY", text: DETAILS_BUTTON_TEXT },
    { type: "QUICK_REPLY", text: BUTTON_TEXT },
    { type: "URL", text: URL_BUTTON_TEXT, url: purchaseUrl },
  ];
}

export interface ServiceDef {
  slug: string; // used in template names
  label: string;
  offer: string; // noun phrase after "help with" / "for"
  benefit: string; // verb phrase after "can"
}

export const SERVICES = {
  web_development: {
    slug: "web",
    label: "Web Development",
    offer: "a fast, mobile-friendly website",
    benefit: "turn more online searches into calls and visits",
  },
  ai_automation: {
    slug: "ai",
    label: "AI Automation",
    offer: "AI automation for enquiries, follow-ups and bookings",
    benefit: "save hours every week on repetitive work",
  },
  api_integration: {
    slug: "api",
    label: "API Integration",
    offer: "API integrations that connect your existing tools",
    benefit: "stop re-typing data between your tools",
  },
} as const satisfies Record<string, ServiceDef>;

export type ServiceType = keyof typeof SERVICES;
export const SERVICE_TYPES = Object.keys(SERVICES) as ServiceType[];
export const isServiceType = (v: unknown): v is ServiceType =>
  typeof v === "string" && Object.prototype.hasOwnProperty.call(SERVICES, v);

const SERVICE_ALIASES: Record<string, ServiceType> = {
  WEB_DEV: "web_development",
  WEB_DEVELOPMENT: "web_development",
  AI_AUTOMATION: "ai_automation",
  AI_AUTO: "ai_automation",
  INTEGRATION: "api_integration",
  API_INTEGRATION: "api_integration",
};

/** Accepts the CRM's WEB_DEV / AI_AUTOMATION / INTEGRATION (any case) as well as the stored keys. */
export function normalizeServiceType(raw: unknown): ServiceType | null {
  if (typeof raw !== "string") return null;
  return SERVICE_ALIASES[raw.trim().toUpperCase().replace(/[\s-]+/g, "_")] ?? null;
}

/** Fills {{1}}..{{4}} so the chat history shows what the lead actually received. */
export function renderTemplateBody(body: string, params: readonly string[]): string {
  return body.replace(/\{\{(\d+)\}\}/g, (m, n: string) => params[Number(n) - 1] ?? m);
}

export function bodyForMessage(senderName: string, messageNumber: number, service?: string | null): string | undefined {
  const bodies = isServiceType(service) && service !== "web_development" ? buildServiceBodies(senderName, service) : buildBodies(senderName);
  return bodies[messageNumber - 1];
}

/** Legacy generic set (website-audit flavoured). Unchanged so existing approvals stay valid. */
export function buildBodies(senderName: string): string[] {
  const S = senderName;
  return [
    `Hi {{1}} team 👋\n\nThis is ${S}. While reviewing {{2}} listings around {{3}}, we noticed that {{4}}.\n\nWould you like a short, free breakdown of what that could mean for new customers finding you online?`,
    `Hello {{1}}, ${S} here again.\n\nQuick follow-up on our earlier note: for a {{2}} in {{3}}, most people check Google before they call or visit, and we noticed that {{4}}.\n\nHappy to share a free, no-obligation summary. Interested?`,
    `Hi {{1}} 👋 A short note from ${S}.\n\nBusinesses in {{3}} can lose enquiries to competitors simply because of what shows up online. In your case, we noticed that {{4}}.\n\nWant us to send a simple, plain-language action list for your {{2}}?`,
    `Hello {{1}},\n\n${S} here. Running a {{2}} is busy work, so we put together a quick review for you. Our review found that {{4}}.\n\nShall we send it over for {{3}}?`,
    `Hi {{1}}, it's ${S}.\n\nIn a few minutes we can show you how a {{2}} in {{3}} can turn more online searches into calls and visits. Our review noted that {{4}}.\n\nShould we set up a quick chat, or send the details here?`,
    `Hello {{1}} 👋\n\nA gentle reminder from ${S}. Fixing the basics usually comes first: {{4}}. For a {{2}} serving {{3}}, that is often the easiest win.\n\nWant the free checklist?`,
    `Hi {{1}}, ${S} here.\n\nWe can help your {{2}} stand out in {{3}} with a clear, mobile-friendly online presence. Quick recap of what we saw: {{4}}.\n\nReply YES and we'll share a few ideas, with no commitment.`,
    `Hello {{1}},\n\nStill thinking about it? No pressure at all. We just don't want customers in {{3}} to miss your {{2}} online, and right now {{4}}.\n\nA 10-minute call is all it takes to walk through the options. - ${S}`,
    `Hi {{1}} 👋 ${S} checking in.\n\nWe keep an eye on local {{2}} listings in {{3}}, and yours came up again: {{4}}.\n\nIf timing is the issue, tell us when to reach out and we'll fit around you.`,
    `Hello {{1}},\n\n${S} here with one practical tip for a {{2}} in {{3}}: keep your contact details, services and website consistent everywhere customers look. We noticed that {{4}}.\n\nWant help sorting that out?`,
    `Hi {{1}}, it's ${S}.\n\nWe'd love to give {{1}} a free mini-audit covering the points customers in {{3}} notice first. So far, we noticed that {{4}}.\n\nShall we go ahead for your {{2}}?`,
    `Hello {{1}} 👋\n\nA quick question from ${S}: who looks after the online side of your {{2}} in {{3}}? We noticed that {{4}}, and we'd be glad to point you in the right direction.\n\nA short reply is all we need.`,
    `Hi {{1}}, ${S} here.\n\nWe don't want to clutter your WhatsApp. If improving how your {{2}} appears online in {{3}} is on your list, we can help, starting with the fact that {{4}}.\n\nOtherwise, just tap the button below and we'll stop.`,
    `Hello {{1}},\n\nThis is our second-to-last note from ${S}. Your {{2}} in {{3}} still has room to be easier to find online, because {{4}}.\n\nReply anytime if you'd like a free walkthrough.`,
    `Hi {{1}}, final message from ${S} 🙏\n\nWe'll stop reaching out after this. If you'd ever like help with your {{2}}'s online presence in {{3}}, including the point that {{4}}, just message us here.\n\nWishing you all the best!`,
  ];
}

/** Service-specific set. {{4}} is introduced with neutral lead-ins ("One observation:") so any service reads naturally. */
export function buildServiceBodies(senderName: string, service: ServiceType): string[] {
  const S = senderName;
  const { offer, benefit } = SERVICES[service];
  return [
    `Hi {{1}} team 👋\n\nThis is ${S}. We help {{2}} businesses around {{3}} with ${offer}. Worth a look for you: {{4}}.\n\nWould you like a short, free overview of how this could work for you?`,
    `Hello {{1}}, ${S} here again.\n\nFollowing up on our earlier note. For a {{2}} in {{3}}, ${offer} can ${benefit}. Worth a look: {{4}}.\n\nHappy to share a free, no-obligation overview. Interested?`,
    `Hi {{1}} 👋 A short note from ${S}.\n\nWe thought of your {{2}} in {{3}} while looking at ${offer}. One observation: {{4}}.\n\nWant us to send a simple, plain-language action list?`,
    `Hello {{1}},\n\n${S} here. Running a {{2}} is busy work, so we keep things simple: a short, free review of ${offer} for your business in {{3}}. Starting point: {{4}}.\n\nShall we send it over?`,
    `Hi {{1}}, it's ${S}.\n\nIn a few minutes we can show how ${offer} could help a {{2}} in {{3}} ${benefit}. For context: {{4}}.\n\nShould we set up a quick chat, or send the details here?`,
    `Hello {{1}} 👋\n\nA gentle reminder from ${S}. Getting the basics right comes first, and for a {{2}} serving {{3}} here is one: {{4}}.\n\nWant the free checklist for ${offer}?`,
    `Hi {{1}}, ${S} here.\n\nWe'd love to help your {{2}} in {{3}} with ${offer}. Quick recap of the idea: {{4}}.\n\nReply YES and we'll share a few ideas, with no commitment.`,
    `Hello {{1}},\n\nStill thinking about it? No pressure at all. If ${offer} is on your mind for your {{2}} in {{3}}, a 10-minute call is all it takes. Reminder: {{4}}.\n\n- ${S}`,
    `Hi {{1}} 👋 ${S} checking in.\n\nYour {{2}} in {{3}} came up again as we were reviewing ${offer}: {{4}}.\n\nIf timing is the issue, tell us when to reach out and we'll fit around you.`,
    `Hello {{1}},\n\n${S} here with one practical tip for a {{2}} in {{3}}: start with the single task that costs you the most time or customers. For ${offer}, a good example is this: {{4}}.\n\nWant help sorting that out?`,
    `Hi {{1}}, it's ${S}.\n\nWe'd be glad to give your {{2}} a free mini-review of ${offer}, covering what matters most in {{3}}. Starting point: {{4}}.\n\nShall we go ahead?`,
    `Hello {{1}} 👋\n\nA quick question from ${S}: who looks after this side of your {{2}} in {{3}}? We'd point you in the right direction on ${offer}. Context: {{4}}.\n\nA short reply is all we need.`,
    `Hi {{1}}, ${S} here.\n\nWe don't want to clutter your WhatsApp. If ${offer} is on your list for your {{2}} in {{3}}, we can help, starting with this: {{4}}.\n\nOtherwise, just tap the button below and we'll stop.`,
    `Hello {{1}},\n\nThis is our second-to-last note from ${S}. If ${offer} could help your {{2}} in {{3}}, here is the idea in one line: {{4}}.\n\nReply anytime if you'd like a free walkthrough.`,
    `Hi {{1}}, final message from ${S} 🙏\n\nWe'll stop reaching out after this. If you'd ever like help with ${offer} for your {{2}} in {{3}}, including this point: {{4}}, just message us here.\n\nWishing you all the best!`,
  ];
}
