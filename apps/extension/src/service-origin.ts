import deploymentTargets from "../../../deployment-targets.json";

export const SERVICE_ORIGIN =
  typeof __UNDERSTUDY_SERVICE_ORIGIN__ === "string"
    ? __UNDERSTUDY_SERVICE_ORIGIN__
    : deploymentTargets.production.origin;

export const SERVICE_ORIGINS: readonly string[] =
  typeof __UNDERSTUDY_STORE__ === "undefined" || __UNDERSTUDY_STORE__
    ? [SERVICE_ORIGIN, ...deploymentTargets.production.additionalServiceOrigins]
    : [SERVICE_ORIGIN];

export function isServiceOrigin(value: unknown): value is string {
  return typeof value === "string" && SERVICE_ORIGINS.includes(value);
}

export const DASHBOARD_URL = `${SERVICE_ORIGIN}/dashboard`;
export const PRIVACY_URL = `${SERVICE_ORIGIN}/privacy`;
