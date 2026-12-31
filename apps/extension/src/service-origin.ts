import deploymentTargets from "../../../deployment-targets.json";
import { NOMIX_BRAND } from "./brand";

export const SERVICE_ORIGIN =
  typeof __UNDERSTUDY_SERVICE_ORIGIN__ === "string"
    ? __UNDERSTUDY_SERVICE_ORIGIN__
    : deploymentTargets.production.origin;

export const SERVICE_ORIGINS: readonly string[] =
  !NOMIX_BRAND && (typeof __UNDERSTUDY_STORE__ === "undefined" || __UNDERSTUDY_STORE__)
    ? [SERVICE_ORIGIN, ...deploymentTargets.production.additionalServiceOrigins]
    : [SERVICE_ORIGIN];

export function isServiceOrigin(value: unknown): value is string {
  return typeof value === "string" && SERVICE_ORIGINS.includes(value);
}

export const DASHBOARD_URL = `${SERVICE_ORIGIN}/dashboard`;
export const PAIRING_PAGE_PATH = "/dashboard/pair";
export const PRIVACY_URL = `${SERVICE_ORIGIN}/privacy`;

export function pairingManagementUrl(serviceOrigin: string): string {
  return serviceOrigin !== SERVICE_ORIGIN && isServiceOrigin(serviceOrigin)
    ? `${serviceOrigin}${PAIRING_PAGE_PATH}`
    : `${serviceOrigin}/dashboard`;
}
