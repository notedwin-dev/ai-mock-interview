/**
 * One deployed LiveKit agent serves every deployment (production, staging and a
 * developer machine), so each job has to tell the worker which app it belongs
 * to. The dispatching app therefore publishes its own origin in the dispatch
 * metadata; the worker only honours origins it is configured to trust.
 *
 * The value is configuration, never a request header: a spoofed `Host` would
 * otherwise be able to point worker callbacks (which carry worker credentials)
 * at an attacker-controlled host.
 */
export function getAppBaseUrl(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const raw = env["APP_PUBLIC_URL"]?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    // Origin only: the worker appends its own paths and compares exact origins.
    return url.origin;
  } catch {
    return null;
  }
}
