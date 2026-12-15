/**
 * Ownership check for composed generations, cached in Redis.
 *
 * Ownership never changes for a generation, so a hit is safe to trust for the
 * TTL. A miss or any cache failure falls through to the database, which keeps
 * the check fail-closed: no cached "yes" without having seen the row at least
 * once, and no request failure when Redis is down.
 */
import { getSharedCacheStore, setSharedCacheStoreForTests, type CacheStore } from "@/lib/cache/redis";

const KEY_PREFIX = "aimis:owner:";
const TTL_SECONDS = 600;

function key(userId: string, generationId: string): string {
  return `${KEY_PREFIX}${userId}:${generationId}`;
}

function store(): CacheStore | null {
  return getSharedCacheStore();
}

export async function isGenerationOwnerCached(
  userId: string,
  generationId: string,
): Promise<boolean> {
  const cache = store();
  if (!cache) return false;
  try {
    return (await cache.get(key(userId, generationId))) === "1";
  } catch {
    return false;
  }
}

export async function rememberGenerationOwner(
  userId: string,
  generationId: string,
): Promise<void> {
  const cache = store();
  if (!cache) return;
  try {
    await cache.set(key(userId, generationId), "1", TTL_SECONDS);
  } catch {
    // Fail open; the database check is authoritative.
  }
}

export async function forgetGenerationOwner(
  userId: string,
  generationId: string,
): Promise<void> {
  const cache = store();
  if (!cache) return;
  try {
    await cache.del(key(userId, generationId));
  } catch {
    // Fail open; the short TTL still bounds staleness.
  }
}

export function setOwnerCacheStoreForTests(cache: CacheStore | null): void {
  setSharedCacheStoreForTests(cache);
}

export function resetOwnerCacheForTests(): void {
  setSharedCacheStoreForTests(undefined);
}
