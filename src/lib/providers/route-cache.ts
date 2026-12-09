/**
 * Shared cache for resolved provider routes and the account runtime mode.
 *
 * One Redis key per user holds every cached selector, so a configuration
 * change is invalidated with a single DEL and no scanning. Values are sealed
 * with the same AES-256-GCM master key that protects credentials in Postgres:
 * Redis only ever holds ciphertext, never a plaintext API key (ADR-0005).
 *
 * The cache is optional. Without credentials, on a malformed payload, on an
 * unknown key version or on any transport error, callers fall through to the
 * database. A cache failure can only make a request slower, never wrong.
 */
import { getSharedCacheStore, setSharedCacheStoreForTests, type CacheStore } from "@/lib/cache/redis";
import type { RuntimeMode } from "./config";
import type { Capability } from "./registry";
import { decryptApiKey, encryptApiKey } from "./encryption";
import type { ProviderRoute } from "./provider-route";

const KEY_PREFIX = "aimis:routes:";
const TTL_SECONDS = 300;
const MAX_SELECTORS = 32;

interface CachedRoutes {
  mode?: RuntimeMode | null;
  routes: Record<string, string>;
}

export function routeSelector(
  capability: Capability,
  mode: RuntimeMode | null,
  requireValidated: boolean,
): string {
  return `${capability}|${mode ?? "none"}|${requireValidated ? "valid" : "any"}`;
}

function cacheKey(userId: string): string {
  return `${KEY_PREFIX}${userId}`;
}

function store(): CacheStore | null {
  return getSharedCacheStore();
}

function seal(route: ProviderRoute): string {
  return encryptApiKey(JSON.stringify(route)).envelope;
}

function unseal(envelope: string): ProviderRoute | null {
  try {
    const parsed = JSON.parse(decryptApiKey(envelope)) as Partial<ProviderRoute> | null;
    if (
      !parsed ||
      typeof parsed.providerName !== "string" ||
      typeof parsed.baseUrl !== "string" ||
      typeof parsed.modelId !== "string" ||
      typeof parsed.apiKey !== "string" ||
      (parsed.providerType !== "preset" && parsed.providerType !== "custom")
    ) {
      return null;
    }
    return {
      providerName: parsed.providerName,
      providerType: parsed.providerType,
      baseUrl: parsed.baseUrl,
      modelId: parsed.modelId,
      apiKey: parsed.apiKey,
      ...(typeof parsed.voiceId === "string" ? { voiceId: parsed.voiceId } : {}),
    };
  } catch {
    return null;
  }
}

async function readMap(userId: string): Promise<CachedRoutes | null> {
  const cache = store();
  if (!cache) return null;
  try {
    const raw = await cache.get(cacheKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { sealed?: unknown };
    if (typeof parsed.sealed !== "string") return null;
    const plain = decryptApiKey(parsed.sealed);
    const map = JSON.parse(plain) as CachedRoutes | null;
    if (!map || typeof map !== "object" || typeof map.routes !== "object" || !map.routes) {
      return null;
    }
    return map;
  } catch {
    return null;
  }
}

async function writeMap(userId: string, map: CachedRoutes): Promise<void> {
  const cache = store();
  if (!cache) return;
  try {
    const sealed = encryptApiKey(JSON.stringify(map)).envelope;
    await cache.set(cacheKey(userId), JSON.stringify({ sealed }), TTL_SECONDS);
  } catch {
    // Fail open: the database remains the source of truth.
  }
}

export async function readCachedRoute(
  userId: string,
  selector: string,
): Promise<ProviderRoute | null> {
  const map = await readMap(userId);
  const envelope = map?.routes?.[selector];
  if (typeof envelope !== "string") return null;
  return unseal(envelope);
}

export async function storeCachedRoute(
  userId: string,
  selector: string,
  route: ProviderRoute,
  options: { mode?: RuntimeMode | null } = {},
): Promise<void> {
  const map = (await readMap(userId)) ?? { routes: {} };
  map.routes[selector] = seal(route);
  const selectors = Object.keys(map.routes);
  if (selectors.length > MAX_SELECTORS) {
    for (const stale of selectors.slice(0, selectors.length - MAX_SELECTORS)) {
      delete map.routes[stale];
    }
  }
  if (options.mode !== undefined) map.mode = options.mode;
  await writeMap(userId, map);
}

/** `undefined` means "not cached"; `null` is a cached "no mode configured". */
export async function readCachedRuntimeMode(
  userId: string,
): Promise<RuntimeMode | null | undefined> {
  const map = await readMap(userId);
  if (!map || !("mode" in map)) return undefined;
  return map.mode ?? null;
}

export async function storeCachedRuntimeMode(
  userId: string,
  mode: RuntimeMode | null,
): Promise<void> {
  const map = (await readMap(userId)) ?? { routes: {} };
  map.mode = mode;
  await writeMap(userId, map);
}

/** One DEL drops every selector for this user across all instances. */
export async function invalidateProviderCache(userId: string): Promise<void> {
  const cache = store();
  if (!cache) return;
  try {
    await cache.del(cacheKey(userId));
  } catch {
    // Fail open; the short TTL still bounds staleness.
  }
}

export function setCacheStoreForTests(cache: CacheStore | null): void {
  setSharedCacheStoreForTests(cache);
}

export function resetProviderCacheForTests(): void {
  setSharedCacheStoreForTests(undefined);
}
