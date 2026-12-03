import { PAIRING_PAGE_PATH, SERVICE_ORIGINS } from "../service-origin";
import type { PairingOffer } from "./pairing-client";

const PAIRING_CODE = /^[A-Za-z0-9_-]{43}$/;

interface ExternalPairingOffer extends PairingOffer {
  expiresAt?: number;
}

export interface ExternalPairingStatusRequest {
  confirmationId: string;
  serviceOrigin: string;
}

export function externalPairingOffer(
  message: unknown,
  sender: { url?: string },
  serviceOrigins: readonly string[] = SERVICE_ORIGINS,
): ExternalPairingOffer | null {
  const record = messageRecord(message);
  if (
    record === null ||
    record.type !== "understudy_pair_offer" ||
    typeof record.offer !== "string" ||
    !PAIRING_CODE.test(record.offer)
  ) {
    return null;
  }
  const serviceOrigin = pairingPageOrigin(sender, serviceOrigins);
  if (serviceOrigin === undefined) return null;
  const keyCount = Object.keys(record).length;
  if (!Object.hasOwn(record, "expiresAt")) {
    return keyCount === 2 ? { offer: record.offer, serviceOrigin } : null;
  }
  if (
    keyCount !== 3 ||
    typeof record.expiresAt !== "number" ||
    !Number.isSafeInteger(record.expiresAt) ||
    record.expiresAt <= 0
  ) {
    return null;
  }
  return { offer: record.offer, serviceOrigin, expiresAt: record.expiresAt };
}

export function externalPairingStatusRequest(
  message: unknown,
  sender: { url?: string },
): ExternalPairingStatusRequest | null {
  const record = messageRecord(message);
  if (
    record === null ||
    Object.keys(record).length !== 2 ||
    record.type !== "understudy_pair_status" ||
    typeof record.confirmationId !== "string" ||
    !PAIRING_CODE.test(record.confirmationId)
  ) {
    return null;
  }
  const serviceOrigin = pairingPageOrigin(sender, SERVICE_ORIGINS);
  return serviceOrigin === undefined
    ? null
    : { confirmationId: record.confirmationId, serviceOrigin };
}

function pairingPageOrigin(
  sender: { url?: string },
  serviceOrigins: readonly string[],
): string | undefined {
  if (typeof sender.url !== "string") return undefined;
  const [pageUrl] = sender.url.split("#", 1);
  return serviceOrigins.find((origin) => pageUrl === `${origin}${PAIRING_PAGE_PATH}`);
}

function messageRecord(message: unknown): Record<string, unknown> | null {
  return typeof message === "object" && message !== null && !Array.isArray(message)
    ? message as Record<string, unknown>
    : null;
}
