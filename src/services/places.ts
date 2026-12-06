import { env } from "../config/env.js";
import { logger } from "../lib/logger.js";

/**
 * Looks up a phone number for a Google place via the Places API (New).
 * Returns the international-format number (e.g. "+91 85278 11336") or null.
 */
export async function fetchPlacePhone(placeId: string): Promise<string | null> {
  if (!env.GOOGLE_PLACES_API_KEY) return null;
  try {
    const res = await fetch(
      `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`,
      {
        headers: {
          "X-Goog-Api-Key": env.GOOGLE_PLACES_API_KEY,
          "X-Goog-FieldMask": "internationalPhoneNumber,nationalPhoneNumber",
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) {
      logger.warn({ placeId, status: res.status }, "Places enrichment failed");
      return null;
    }
    const data = (await res.json()) as {
      internationalPhoneNumber?: string;
      nationalPhoneNumber?: string;
    };
    return data.internationalPhoneNumber ?? data.nationalPhoneNumber ?? null;
  } catch (err) {
    logger.warn({ placeId, err: (err as Error).message }, "Places enrichment error");
    return null;
  }
}
