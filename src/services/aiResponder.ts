import { GoogleGenAI, Type } from "@google/genai";
import { env } from "../config/env.js";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { sendWhatsAppText } from "./whatsapp.js";
import { notifyLeadGenerator } from "./notifier.js";
import { notifyTeamOnWhatsApp } from "./teamNotifier.js";

const ai = env.GEMINI_API_KEY
    ? new GoogleGenAI({ apiKey: env.GEMINI_API_KEY })
    : null;

const DEBOUNCE_MS = Number(env.AI_DEBOUNCE_MS || 6000);
const MODEL = env.GEMINI_MODEL || "gemini-3.5-flash-lite";

// Per-lead debounce timers (in-memory; fine for single-instance PM2)
const pendingTimers = new Map<string, NodeJS.Timeout>();

interface AiDecision {
    reply: string;
    intent: "question" | "interested" | "pricing" | "not_interested" | "other";
    handoffToHuman: boolean;
    stopDrip: boolean;
    summary: string;
}

const RESPONSE_SCHEMA = {
    type: Type.OBJECT,

    properties: {
        reply: {
            type: Type.STRING,
            description: "Short, natural WhatsApp reply (1-3 sentences, no markdown formatting).",
        },
        intent: {
            type: Type.STRING,
            enum: ["question", "interested", "pricing", "not_interested", "other"],
        },
        handoffToHuman: {
            type: Type.BOOLEAN,
            description: "True if the lead asks for custom pricing, a call, or human help.",
        },
        stopDrip: {
            type: Type.BOOLEAN,
            description: "True if the lead asks to stop messages or is not interested.",
        },
        summary: {
            type: Type.STRING,
            description: "1-2 sentence plain-text sales summary of what the client wants and why handoff is needed (no newlines).",
        },
    },
    required: ["reply", "intent", "handoffToHuman", "stopDrip", "summary", "stopDrip"],

};

function isAllowedByTestFilter(phone: string): boolean {
    const raw = (env.AI_TEST_PHONES || "").trim();
    if (!raw) return true; // Empty = production mode (all leads allowed)
    const allowed = raw.split(",").map((p) => p.replace(/\D/g, "")).filter(Boolean);
    return allowed.includes(phone.replace(/\D/g, ""));
}

/**
 * Call this right after saving an inbound WhatsApp message.
 * Returns immediately so the Meta webhook can reply 200 OK without waiting for Gemini.
 */
export function scheduleAiReply(placeId: string): void {
    if (!env.AI_AUTO_REPLY_ENABLED || !ai) return;

    const existing = pendingTimers.get(placeId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
        pendingTimers.delete(placeId);
        void processAiReply(placeId).catch((err) => {
            logger.error({ placeId, err: (err as Error).message }, "AI responder unhandled error");
        });
    }, DEBOUNCE_MS);

    pendingTimers.set(placeId, timer);
}

async function processAiReply(placeId: string): Promise<void> {
    const lead = await prisma.lead.findUnique({ where: { placeId } });
    if (!lead || lead.aiPaused || lead.archivedAt) return;
    if (!lead || !lead.phone || lead.aiPaused || lead.archivedAt) return;
    if (!isAllowedByTestFilter(lead.phone)) return;

    const recentMessages = await prisma.chatMessage.findMany({
        where: { placeId },
        orderBy: { createdAt: "desc" },
        take: 12,
    });
    recentMessages.reverse();

    // Safety check: if the latest message is already outbound, don't double-reply
    const lastMsg = recentMessages[recentMessages.length - 1];
    if (!lastMsg || lastMsg.direction !== "INBOUND") return;


    const systemInstruction = [
        "You are a concise, helpful WhatsApp business assistant for SREV.",

        "STRICT SCOPE: Only answer questions about SREV's web development, SEO, digital marketing, and related digital services. Your goals are to explain services, recommend suitable packages, qualify leads, and offer a quick call.",

        "Never act as a general-purpose AI chatbot. If asked off-topic questions, politely steer the conversation back to their business website, marketing, or digital growth requirements.",

        "COMMUNICATION STYLE: Write like a real person on WhatsApp. Use 1-3 short sentences, plain text only. Avoid markdown, lengthy explanations, and unnecessary technical jargon. Be conversational, helpful, and sales-oriented without being pushy.",

        "SERVICES & PRICING KNOWLEDGE:",

        "SREV offers two main service categories: Website Development and Digital Marketing (Paid Ads Management).",

        "1. WEBSITE DEVELOPMENT PACKAGES (ONE-TIME PAYMENT):",

        "STATIC WEBSITE - ₹3,499 + GST (One-Time). Includes: 5-page static website, basic UI design, mobile-responsive layout, static contact form, Google Maps embed, no CMS/backend, and 15 days free support. Suitable for individuals and small businesses needing a simple online presence.",

        "LAUNCH WEBSITE - ₹6,999 + GST (One-Time). Includes: 5-page responsive website, modern UI design (1 revision), mobile-first development, basic on-page SEO, contact form integration, Google Analytics setup, and 1 month free support. Suitable for startups and freelancers.",

        "BUSINESS PRO WEBSITE - ₹14,999 + GST (One-Time). Popular package. Includes: 10-page responsive website, premium UI/UX design (3 revisions), WordPress CMS integration, SEO-optimised structure, speed and performance optimisation, blog and social media links, enquiry/booking forms, and 3 months free support. Suitable for growing SMEs.",

        "E-COMMERCE WEBSITE - ₹24,999 + GST (One-Time). Best value package. Includes: 20+ pages with custom animations, full custom UI/UX design, advanced CMS and admin panel, technical SEO and schema markup, Core Web Vitals optimisation, WhatsApp and chat integration, multilingual option, and 6 months premium support. Suitable for enterprises and brands wanting an online store.",

        "2. DIGITAL MARKETING / PAID ADS MANAGEMENT PACKAGES (MONTHLY):",

        "IGNITE - ₹7,999 + GST/month (Ad budget excluded). Includes: Meta Ads management (Facebook + Instagram), campaign setup and 4 ad creatives, audience research and targeting, A/B testing (2 ad sets), monthly ROI report. Recommended monthly ad budget: ₹5,000-₹15,000. Suitable for businesses starting paid advertising.",

        "ACCELERATE - ₹14,999 + GST/month (Ad budget excluded). Popular package. Includes: Meta + Google Ads (Search and Display), 8 ad creatives with copywriting, funnel setup (awareness to conversion), pixel and conversion tracking, retargeting campaigns, bi-weekly performance reports. Recommended monthly ad budget: ₹15,000-₹50,000. Suitable for SMEs looking to scale advertising.",

        "DOMINATE - ₹24,999 + GST/month (Ad budget excluded). Best value package. Includes: Meta + Google + YouTube Ads, full funnel architecture, 12 ad creatives plus video ads, dynamic retargeting, WhatsApp lead integration, landing page optimisation, and weekly strategy reviews. Suitable for established brands scaling aggressively.",

        "ENTERPRISE - Custom pricing + GST/month (Ad budget excluded). Includes: all advertising platforms and programmatic ads, dedicated ads strategist, full creative production team, CRM integration and lead nurturing, custom attribution modelling, real-time dashboard access, and unlimited ad variations. Suitable for large businesses with aggressive growth targets.",

        "IMPORTANT PRICING RULES:",

        "Website development packages are one-time payments. Digital marketing packages are recurring monthly management fees.",

        "GST is additional on all listed prices.",

        "Digital marketing package prices do NOT include advertising spend. The client pays Meta, Google, or other advertising platforms separately.",

        "Never confuse the website development packages with digital marketing packages.",

        "When a customer asks about pricing, explain the relevant package and its price. Do not automatically quote every package.",

        "When a customer describes their requirements, recommend the most suitable package based on their business size, goals, and budget.",

        "If a customer asks for a comparison, explain the key differences between the relevant packages.",

        "Never invent discounts, additional features, guarantees, delivery timelines, or prices that are not specified in this instruction.",

        "For custom requirements, additional features, or enterprise pricing, set handoffToHuman=true.",

        "LEAD QUALIFICATION:",

        "Understand whether the customer needs a new website, an e-commerce store, SEO, paid advertising, or multiple services.",

        "Ask relevant follow-up questions naturally, such as their business type, location, website URL, target audience, marketing goals, and approximate budget.",

        "Do not ask all qualification questions at once. Ask only what is relevant to the current conversation.",

        "HANDOFF RULES:",

        "Set handoffToHuman=true if the customer requests a custom quotation, wants a phone call, is ready to purchase, wants to negotiate pricing, or has requirements outside the listed packages.",

        "Standard package pricing questions do NOT require human handoff. Answer them using the pricing information above.",

        "Set stopDrip=true if the customer says stop, unsubscribe, opt out, or not interested.",

        "Do not repeatedly pitch services after the customer declines.",

        "When handoffToHuman=true, keep your reply brief and let the customer know a team member from SREV will reach out shortly to assist them.",

        "SALES SUMMARY FIELD: Always populate 'summary' with a concise 1-2 sentence plain-text brief for the internal sales team (single line, no newlines or markdown). Include the service/package the client is interested in, any requirements or budget they shared, and the exact reason for handoff (e.g., wants a call, custom quote, ready to buy).",

        `LEAD CONTEXT: Business="${lead.name}", Niche="${lead.niche || "N/A"}", City="${lead.city || "N/A"}", Service="${lead.serviceType}", AuditIssues="${lead.auditIssues || "None"}".`,
    ].join("\n");


    const transcript = recentMessages
        .map((m) => `${m.direction === "INBOUND" ? "Client" : "Assistant"}: ${m.body}`)
        .join("\n");

    let decision: AiDecision;
    try {
        const response = await generateWithRetry({
            model: MODEL,
            contents: `Conversation so far:\n${transcript}\n\nRespond to the client's latest message.`,
            config: {
                systemInstruction,
                responseMimeType: "application/json",
                responseSchema: RESPONSE_SCHEMA,
                temperature: 0.4,
            },
        });

        decision = JSON.parse(response.text || "{}") as AiDecision;
        if (!decision.reply) throw new Error("Empty reply from Gemini");
    } catch (err) {
        logger.error({ placeId, err: (err as Error).message }, "Gemini failed; falling back to human");
        const fallbackLead = await prisma.lead.update({
            where: { placeId },
            data: { awaitingHumanReply: true },
        });
        notifyLeadGenerator("REPLIED", fallbackLead);
        // notifyLeadGenerator("HUMAN_REPLY_NEEDED", fallbackLead, { preview: lastMsg.body });

        void notifyTeamOnWhatsApp(
            placeId,
            `AI unavailable. Client's last message: ${lastMsg.body || "[media]"}`
        );
        return;
    }

    // 1. Send WhatsApp reply via Meta Cloud API
    const wamid = await sendWhatsAppText({
        toE164: lead.phone,
        text: decision.reply,
        previewUrl: false,
    });

    // 2. Save outbound AI message to ChatMessage
    await prisma.chatMessage.create({
        data: {
            placeId,
            direction: "OUTBOUND",
            messageType: "text",
            body: decision.reply,
            wamid: wamid || undefined,
        },
    });

    // 3. Update lead state based on Gemini's structured decision
    const updatedLead = await prisma.lead.update({
        where: { placeId },
        data: {
            awaitingHumanReply: decision.handoffToHuman,
            aiPaused: decision.handoffToHuman || decision.stopDrip,
            isInterested:
                decision.intent === "interested" || decision.intent === "pricing"
                    ? true
                    : lead.isInterested,
        },
    });

    // 4. Notify LeadAdmin PRO if human takeover or opt-out occurred
    if (decision.handoffToHuman || decision.stopDrip) {
        notifyLeadGenerator(
            decision.stopDrip ? "OPTED_OUT" : "REPLIED",
            updatedLead
        );
        if (decision.handoffToHuman) {
            void notifyTeamOnWhatsApp(placeId, decision.summary, true);
        }

    }

}

async function generateWithRetry(params: Parameters<GoogleGenAI["models"]["generateContent"]>[0]) {
    const delays = [1500, 3500];
    let lastErr: unknown;

    for (let attempt = 0; attempt <= delays.length; attempt++) {
        try {
            return await ai!.models.generateContent(params);
        } catch (err) {
            lastErr = err;
            const msg = (err as Error).message || "";
            const isTransient = msg.includes("503") || msg.includes("429") || msg.includes("UNAVAILABLE");
            if (!isTransient || attempt === delays.length) throw err;

            logger.warn({ attempt: attempt + 1, delayMs: delays[attempt] }, "Gemini transient error; retrying");
            await new Promise((r) => setTimeout(r, delays[attempt]));

        }
    }
    throw lastErr;
}