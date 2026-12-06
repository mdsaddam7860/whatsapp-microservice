/**
 * Creates the 15 drip templates via the Meta Graph API. Idempotent: templates that
 * already exist (same name + language) are skipped, never re-created or edited.
 *
 *   npm run templates:create              create the generic set (biz_seq_NN)
 *   npm run templates:create -- --service=ai_automation   (or api_integration; "all" = every non-web set)
 *   (web_development uses the generic set above, so it needs nothing extra)
 *   npm run templates:create -- --dry-run show what would be created
 *   npm run templates:status              list status of all 15 (APPROVED / PENDING / ...)
 *
 * Every template carries 3 buttons: "Get Service Details" and "Not Interested" (quick replies) and
 * "View & Buy Online" (URL -> SERVICE_PURCHASE_URL). Meta never lets you edit an existing template's buttons,
 * and this script skips names that already exist, so templates created earlier with ONE button stay as they are.
 * To roll the new buttons out, set a new TEMPLATE_PREFIX (e.g. biz2) and run this script again.
 */
import { env, templateName } from "../src/config/env.js";
import {
  BODY_EXAMPLES,
  buildBodies,
  buildButtons,
  buildServiceBodies,
  FOOTER_TEXT,
  isServiceType,
  SERVICE_TYPES,
  type ServiceType,
} from "../src/templates/definitions.js";

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const statusOnly = args.has("--status");
const serviceArg = [...args].find((a) => a.startsWith("--service="))?.split("=")[1];

const base = `${env.GRAPH_API_BASE_URL}/${env.GRAPH_API_VERSION}`;
const headers = {
  Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}`,
  "Content-Type": "application/json",
};

interface Existing {
  name: string;
  language: string;
  status: string;
  components?: { type: string; buttons?: { type: string; text: string }[] }[];
}

async function listExisting(): Promise<Existing[]> {
  const out: Existing[] = [];
  let url: string | undefined =
    `${base}/${env.WHATSAPP_WABA_ID}/message_templates?fields=name,language,status,components&limit=100`;
  while (url) {
    const res: Response = await fetch(url, { headers });
    const json = (await res.json()) as {
      data?: Existing[];
      paging?: { next?: string };
      error?: { message: string };
    };
    if (!res.ok) throw new Error(`List templates failed: ${json.error?.message ?? res.statusText}`);
    out.push(...(json.data ?? []));
    url = json.paging?.next; // follow Meta's cursor URL as-is
  }
  return out;
}

function sanitizeForMeta(raw: string): string {
  let text = raw.trim();
  if (/^\{\{\d+\}\}/.test(text)) {
    text = `Hi ${text}`;
  }
  if (/\{\{\d+\}\}[\s.!?,;:]*$/.test(text)) {
    const hasPunct = /[.!?]$/.test(text);
    text = `${text}${hasPunct ? "" : "."} Let us know if you'd like to connect.`;
  }
  return text;
}

async function createTemplate(name: string, body: string): Promise<{ id?: string; status?: string }> {
  const safeBody = sanitizeForMeta(body);
  const res = await fetch(`${base}/${env.WHATSAPP_WABA_ID}/message_templates`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      name,
      language: env.TEMPLATE_LANGUAGE,
      category: "MARKETING",
      components: [
        { type: "BODY", text: safeBody, example: { body_text: [[...BODY_EXAMPLES]] } },
        { type: "FOOTER", text: FOOTER_TEXT },
        // Get Service Details (quick reply), Not Interested (quick reply), View & Buy Online (URL).
        // Meta requires quick replies to be grouped, so the URL button goes last.
        { type: "BUTTONS", buttons: buildButtons(env.SERVICE_PURCHASE_URL) },
      ],
    }),
  });
  const json = (await res.json()) as { id?: string; status?: string; error?: { message: string; error_user_msg?: string } };
  if (!res.ok) throw new Error(json.error?.error_user_msg ?? json.error?.message ?? res.statusText);
  return json;
}

async function main() {
  // Which sets to process: generic by default, or a specific service / all services.
  let sets: { service: ServiceType | null; bodies: string[] }[];
  if (!serviceArg) sets = [{ service: null, bodies: buildBodies(env.SENDER_BUSINESS_NAME) }];
  else if (serviceArg === "all") sets = SERVICE_TYPES.filter((x) => x !== "web_development").map((service) => ({ service, bodies: buildServiceBodies(env.SENDER_BUSINESS_NAME, service) }));
  else if (serviceArg === "web_development") sets = [{ service: null, bodies: buildBodies(env.SENDER_BUSINESS_NAME) }];
  else if (isServiceType(serviceArg)) sets = [{ service: serviceArg, bodies: buildServiceBodies(env.SENDER_BUSINESS_NAME, serviceArg) }];
  else throw new Error(`Unknown --service=${serviceArg}. Use one of: ${SERVICE_TYPES.join(", ")}, all`);

  for (const { service, bodies } of sets) {
    for (const [i, b] of bodies.entries()) {
      if (b.length > 1024) throw new Error(`${service ?? "generic"} template ${i + 1} body exceeds 1024 chars (${b.length})`);
      for (const v of ["{{1}}", "{{2}}", "{{3}}", "{{4}}"]) {
        if (!b.includes(v)) throw new Error(`${service ?? "generic"} template ${i + 1} is missing ${v}`);
      }
    }
  }

  const existing = await listExisting();
  const byName = new Map(existing.filter((e) => e.language === env.TEMPLATE_LANGUAGE).map((e) => [e.name, e]));

  const expectedButtons = buildButtons(env.SERVICE_PURCHASE_URL).length;
  let oldLayoutCount = 0;
  let created = 0, skipped = 0, failed = 0;
  for (const { service, bodies } of sets) {
    for (const [i, body] of bodies.entries()) {
      const name = templateName(i + 1, service);
      const found = byName.get(name);
      if (found) {
        skipped++;
        const buttons = found.components?.find((c) => c.type === "BUTTONS")?.buttons ?? [];
        const oldLayout = found.components !== undefined && buttons.length !== expectedButtons;
        const warn = ["REJECTED", "PAUSED", "DISABLED"].includes(found.status)
          ? "  <-- needs attention"
          : oldLayout
            ? `  <-- has ${buttons.length} button(s), expected ${expectedButtons}: sends will fail; use a new TEMPLATE_PREFIX`
            : "";
        if (oldLayout) oldLayoutCount++;
        console.log(`= ${name}  exists (${found.status})${warn}`);
        continue;
      }
      if (statusOnly) { console.log(`? ${name}  not created yet`); continue; }
      if (dryRun) { console.log(`+ ${name}  would create`); continue; }
      try {
        const r = await createTemplate(name, body);
        created++;
        console.log(`+ ${name}  created (${r.status ?? "PENDING"})`);
      } catch (err) {
        failed++;
        console.error(`! ${name}  FAILED: ${(err as Error).message}`);
      }
      await new Promise((r) => setTimeout(r, 300)); // gentle on template-creation rate limits
    }
  }
  console.log(`\nDone. created=${created} existing=${skipped} failed=${failed}${dryRun ? " (dry run)" : ""}`);
  console.log("Templates must be APPROVED by Meta before the drip can send them.");
  if (oldLayoutCount) {
    console.log(`\n${oldLayoutCount} existing template(s) use the old single-button layout. Meta can't edit templates, so set a new TEMPLATE_PREFIX and re-run to create the 3-button versions.`);
    process.exitCode = 1;
  }
  if (failed) process.exitCode = 1;
}

main().catch((err) => { console.error(err); process.exit(1); });
