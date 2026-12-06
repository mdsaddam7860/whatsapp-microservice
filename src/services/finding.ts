import type { Lead } from "../generated/prisma/client.js";

/**
 * Builds the {{4}} template variable: a short clause that reads naturally after
 * "we noticed that". Based on the audit result only, never on the niche.
 */
export function buildFinding(
  lead: Pick<Lead, "leadType" | "auditScore" | "hasSsl">,
  serviceType?: string | null,
): string {
  // Non-web pitches don't depend on the website audit; keep the observation general, not a claim about the lead.
  if (serviceType === "ai_automation") {
    return "repetitive enquiries, bookings and follow-ups can usually be handled automatically";
  }
  if (serviceType === "api_integration") {
    return "your booking, billing and CRM tools can usually be connected so nobody has to re-type data";
  }
  switch (lead.leadType) {
    case "NO_WEBSITE":
      return "your Google listing doesn't link to a website";
    case "BROKEN_SITE":
      return "your website couldn't be reached when we checked";
    case "POOR_SEO":
      return lead.auditScore != null
        ? `your website scored ${lead.auditScore}/100 in our quick search-visibility check`
        : "your website has some search-visibility issues";
    case "HEALTHY":
      return "your online presence looks solid, with a few ways to grow it further";
    default:
      return "there are a few quick wins for your online presence";
  }
}

const MAX_PARAM_LEN = 120;

/** Meta rejects template params with newlines/tabs or 4+ consecutive spaces. */
export function cleanParam(value: string | null | undefined, fallback: string): string {
  const cleaned = (value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim()
    .slice(0, MAX_PARAM_LEN)
    .trim();
  return cleaned || fallback;
}

export function buildTemplateParams(
  lead: Pick<Lead, "name" | "category" | "subArea" | "city" | "leadType" | "auditScore" | "hasSsl">,
  serviceType?: string | null,
): [string, string, string, string] {
  return [
    cleanParam(lead.name, "there"),
    cleanParam(lead.category, "business"),
    cleanParam(lead.subArea ?? lead.city, "your area"),
    cleanParam(buildFinding(lead, serviceType), "there are a few quick wins for your online presence"),
  ];
}
