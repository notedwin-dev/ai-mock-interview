/**
 * Platform configuration for the semantic turn-detection gate (owner decision
 * 2026-11-30). The Decisions API key is ADMIN-CONFIGURED and server-side only:
 * candidates must never supply it or bear its cost, even on the free tier.
 *
 * This is the interim source while the Admin Portal is deferred (FYP-7). The
 * portal will later manage the Decisions provider, model and ZDR filter in
 * trusted admin-managed database configuration; this function is then the
 * single seam to replace. No key value is ever logged or sent to the browser.
 */

/** Name kept in sync with `.env.example` and the deployment environment. */
export const DECISIONS_API_KEY_ENV = "DECISIONS_API_KEY";

/**
 * Read the admin-configured key lazily, so builds and unit tests do not
 * require a secret to be present. Returns null when unset/blank: the caller
 * then disables the semantic gate and keeps the timed-grace + "Done speaking"
 * fallback. Missing config is never an excuse to use a candidate's own key.
 */
export function getDecisionsApiKey(): string | null {
  const value = process.env[DECISIONS_API_KEY_ENV]?.trim();
  return value ? value : null;
}
