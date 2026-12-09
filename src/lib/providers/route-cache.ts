/**
 * Shared cache for resolved provider routes and the account runtime mode.
 *
 * One Redis key per user holds every cached selector, so a configuration
 * change is invalidated with a single DEL and no scanning. Values are sealed
 * with the same AES-256-GCM master key that protects credentials in Postgres:
 * Redis only ever holds ciphertext, never a plaintext API key (ADR-0005).
 *
 * Two correctness rules shape the stored payload:
 * - Every route and the runtime mode carry their OWN absolute expiry. Merging
 *   a new selector into the map preserves the existing expiries, so an old
 *   entry can never have its age refreshed by a later write.
 * - A per-user generation token fences publishes. The resolver reads the
 *   generation before its database read; the map is only written if the
 *   generation still matches, atomically (Lua). An invalidation bumps the
 *   generation and deletes the map, so an in-flight resolver that read the
 *   pre-invalidation state cannot serve a disabled provider.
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
const GENERATION_PREFIX = "aimis:routes:gen:";
const TTL_SECONDS = 300;
/**
 * The fence token is a fresh random value per invalidation, never a counter.
 * A counter that expires can be recreated at a value an in-flight resolver
 * already observed, which would let that resolver publish a stale route.
 * The token only has to outlive a resolver request; a week is generous.
 */
const GENERATION_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_SELECTORS = 32;

function freshGenerationToken(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

interface CachedRouteEntry {
  envelope: string;
  expiresAt: number;
}

interface CachedModeEntry {
  value: RuntimeMode | null;
  expiresAt: number;
}

interface CachedRoutes {
  routes: Record<string, CachedRouteEntry>;
  mode?: CachedModeEntry;
}

/**
 * Compare the stored generation and publish only when it is unchanged.
 * KEYS: generation, map. ARGV: expected generation, payload, ttl seconds.
 */
const CONDITIONAL_PUBLISH_SCRIPT = `-- aimis:conditional-set
local current = redis.call('GET', KEYS[1])
if current == false then current = '0' end
if current ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'EX', tonumber(ARGV[3]))
return 1`;

/**
 * Replace the fence token with a fresh random value and drop the map in one
 * atomic step, so no reader can observe a new token next to the old map (or
 * vice versa) and no later invalidation can reuse a token a resolver already
 * observed.
 * KEYS: generation, map. ARGV: fresh token, ttl seconds.
 */
const INVALIDATE_SCRIPT = `-- aimis:bump-generation
redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2]))
redis.call('DEL', KEYS[2])
return 1`;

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

function generationKey(userId: string): string {
  return `${GENERATION_PREFIX}${userId}`;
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

function isRouteEntry(value: unknown): value is CachedRouteEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<CachedRouteEntry>;
  return typeof entry.envelope === "string" && typeof entry.expiresAt === "number";
}

function isModeEntry(value: unknown): value is CachedModeEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<CachedModeEntry>;
  return (
    typeof entry.expiresAt === "number" &&
    (entry.value === null || entry.value === "realtime" || entry.value === "custom")
  );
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
    const decoded = JSON.parse(plain) as { routes?: unknown; mode?: unknown } | null;
    if (!decoded || typeof decoded !== "object") return null;
    const routes: Record<string, CachedRouteEntry> = {};
    if (decoded.routes && typeof decoded.routes === "object") {
      for (const [selector, entry] of Object.entries(decoded.routes)) {
        // A legacy string entry carries no expiry; treat it as a miss once
        // rather than serving it with an unbounded age.
        if (isRouteEntry(entry)) routes[selector] = entry;
      }
    }
    const map: CachedRoutes = { routes };
    if (isModeEntry(decoded.mode)) map.mode = decoded.mode;
    return map;
  } catch {
    return null;
  }
}

function pruneExpired(map: CachedRoutes, now: number): void {
  for (const [selector, entry] of Object.entries(map.routes)) {
    if (entry.expiresAt <= now) delete map.routes[selector];
  }
  if (map.mode && map.mode.expiresAt <= now) delete map.mode;
}

async function readGeneration(cache: CacheStore, userId: string): Promise<string | null> {
  try {
    const key = generationKey(userId);
    const current = await cache.get(key);
    if (current) return current;
    // The token can legitimately be absent (expiry, first use). Mint one and
    // read back whatever won, so every resolver in this window shares a token
    // and a later invalidation cannot collide with a token already read.
    const token = freshGenerationToken();
    if (cache.eval) {
      // SET NX so a concurrent mint (or an invalidation) wins; the read-back
      // below returns whichever token actually landed.
      await cache.eval(
        "-- aimis:mint-generation\nif redis.call('SET', KEYS[1], ARGV[1], 'NX', 'EX', tonumber(ARGV[2])) then return 1 else return 0 end",
        [key],
        [token, GENERATION_TTL_SECONDS],
      );
    } else {
      await cache.set(key, token, GENERATION_TTL_SECONDS);
    }
    return (await cache.get(key)) ?? token;
  } catch {
    return null;
  }
}

/**
 * Generation token used to fence a publish. Null means the cache is absent or
 * unreadable; callers then leave the cache to the database.
 */
export async function readProviderCacheGeneration(userId: string): Promise<string | null> {
  const cache = store();
  if (!cache) return null;
  return readGeneration(cache, userId);
}

async function publishMap(
  userId: string,
  map: CachedRoutes,
  generation: string | null,
): Promise<void> {
  const cache = store();
  // A null generation means "do not fence" only when it came from an absent
  // store (the write is then a no-op too). A failed generation read also maps
  // to null, which is safe: skip the publish rather than risk a stale write.
  if (!cache || generation === null) return;
  try {
    const sealed = encryptApiKey(JSON.stringify(map)).envelope;
    const payload = JSON.stringify({ sealed });
    if (cache.eval) {
      await cache.eval(
        CONDITIONAL_PUBLISH_SCRIPT,
        [generationKey(userId), cacheKey(userId)],
        [generation, payload, TTL_SECONDS],
      );
      return;
    }
    // Best effort for stores without EVAL: re-check, then write. Redis always
    // takes the atomic path above.
    const current = await cache.get(generationKey(userId));
    if (!current || current !== generation) return;
    await cache.set(cacheKey(userId), payload, TTL_SECONDS);
  } catch {
    // Fail open: the database remains the source of truth.
  }
}

export async function readCachedRoute(
  userId: string,
  selector: string,
): Promise<ProviderRoute | null> {
  const map = await readMap(userId);
  const entry = map?.routes?.[selector];
  if (!entry || entry.expiresAt <= Date.now()) return null;
  return unseal(entry.envelope);
}

export async function storeCachedRoute(
  userId: string,
  selector: string,
  route: ProviderRoute,
  options: { mode?: RuntimeMode | null; generation?: string | null } = {},
): Promise<void> {
  const cache = store();
  if (!cache) return;
  // Reading the generation at the START of the write makes a direct call safe
  // too; the resolver passes the value it read before its database query.
  const generation =
    options.generation === undefined ? await readGeneration(cache, userId) : options.generation;
  const now = Date.now();
  const map = (await readMap(userId)) ?? { routes: {} };
  pruneExpired(map, now);
  map.routes[selector] = {
    envelope: seal(route),
    expiresAt: now + TTL_SECONDS * 1000,
  };
  const selectors = Object.keys(map.routes);
  if (selectors.length > MAX_SELECTORS) {
    for (const stale of selectors.slice(0, selectors.length - MAX_SELECTORS)) {
      delete map.routes[stale];
    }
  }
  if (options.mode !== undefined) {
    map.mode = { value: options.mode, expiresAt: now + TTL_SECONDS * 1000 };
  }
  await publishMap(userId, map, generation);
}

/** `undefined` means "not cached"; `null` is a cached "no mode configured". */
export async function readCachedRuntimeMode(
  userId: string,
): Promise<RuntimeMode | null | undefined> {
  const map = await readMap(userId);
  if (!map?.mode) return undefined;
  if (map.mode.expiresAt <= Date.now()) return undefined;
  return map.mode.value;
}

export async function storeCachedRuntimeMode(
  userId: string,
  mode: RuntimeMode | null,
  options: { generation?: string | null } = {},
): Promise<void> {
  const cache = store();
  if (!cache) return;
  const generation =
    options.generation === undefined ? await readGeneration(cache, userId) : options.generation;
  const now = Date.now();
  const map = (await readMap(userId)) ?? { routes: {} };
  pruneExpired(map, now);
  map.mode = { value: mode, expiresAt: now + TTL_SECONDS * 1000 };
  await publishMap(userId, map, generation);
}

/**
 * One atomic bump-and-delete drops every selector for this user across all
 * instances and fences any resolver that read the pre-invalidation state.
 */
export async function invalidateProviderCache(userId: string): Promise<void> {
  const cache = store();
  if (!cache) return;
  try {
    if (cache.eval) {
      await cache.eval(
        INVALIDATE_SCRIPT,
        [generationKey(userId), cacheKey(userId)],
        [freshGenerationToken(), GENERATION_TTL_SECONDS],
      );
      return;
    }
    await cache.set(generationKey(userId), freshGenerationToken(), GENERATION_TTL_SECONDS);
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
