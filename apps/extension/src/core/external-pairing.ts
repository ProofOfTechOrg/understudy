import { SERVICE_ORIGINS } from "../service-origin";
import type { PairingOffer } from "./pairing-client";

export function externalPairingOffer(
  message: unknown,
  sender: { url?: string },
  serviceOrigins: readonly string[] = SERVICE_ORIGINS,
): PairingOffer | null {
  if (typeof sender.url !== "string") return null;
  const [pageUrl] = sender.url.split("#", 1);
  const serviceOrigin = serviceOrigins.find(
    (origin) => pageUrl === `${origin}/dashboard/pair`,
  );
  if (serviceOrigin === undefined) return null;
  if (typeof message !== "object" || message === null || Array.isArray(message)) {
    return null;
  }
  const record = message as Record<string, unknown>;
  if (
    Object.keys(record).length !== 2 ||
    record.type !== "understudy_pair_offer" ||
    typeof record.offer !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(record.offer)
  ) {
    return null;
  }
  return { offer: record.offer, serviceOrigin };
}
