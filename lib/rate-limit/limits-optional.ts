import { isBillingConfigured } from "@/lib/auth/entitlements";

/**
 * Whether a missing Redis means "no limits" instead of a refused request. True
 * in local development, and on a personal install that asks for it with
 * SELF_HOSTED_UNLIMITED=true. A deployment that sells plans always needs Redis.
 */
export const areRateLimitsOptional = (): boolean =>
  process.env.NODE_ENV !== "production" ||
  (process.env.SELF_HOSTED_UNLIMITED === "true" && !isBillingConfigured());
