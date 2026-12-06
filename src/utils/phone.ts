import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js/max";
import { env } from "../config/env.js";

export interface NormalizedPhone {
  e164: string;
  /** True when the number can plausibly have a WhatsApp account (mobile line). */
  isMobile: boolean;
  lineType: string | undefined;
}

const EMPTY = new Set(["", "n/a", "na", "none", "null", "undefined", "-", "--"]);

export function isBlank(value: string | null | undefined): boolean {
  return value == null || EMPTY.has(value.trim().toLowerCase());
}

export function normalizePhone(
  raw: string | null | undefined,
  defaultCountry: string = env.DEFAULT_COUNTRY_CODE,
): NormalizedPhone | null {
  if (isBlank(raw)) return null;
  const parsed = parsePhoneNumberFromString(raw!.trim(), defaultCountry as CountryCode);
  if (!parsed || !parsed.isValid()) return null;
  const lineType = parsed.getType();
  // Some regions can't distinguish mobile from fixed line; treat unknown as usable.
  const isMobile =
    lineType === undefined || lineType === "MOBILE" || lineType === "FIXED_LINE_OR_MOBILE";
  return { e164: parsed.number, isMobile, lineType };
}

/** WhatsApp wa_id (digits only, no '+') -> E.164. */
export function waIdToE164(waId: string): string {
  return waId.startsWith("+") ? waId : `+${waId}`;
}

/** E.164 -> the digits-only form the Cloud API expects in `to`. */
export function e164ToWaId(e164: string): string {
  return e164.replace(/^\+/, "");
}
