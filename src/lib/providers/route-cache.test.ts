import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CacheStore } from "@/lib/cache/redis";
import type { ProviderRoute } from "./provider-route";
import {
  invalidateProviderCache,
  readCachedRoute,
  readCachedRuntimeMode,
  resetProviderCacheForTests,
  routeSelector,
  setCacheStoreForTests,
  storeCachedRoute,
  storeCachedRuntimeMode,
} from "./route-cache";

class MemoryCache implements CacheStore {
  readonly map = new Map<string, string>();
  failReads = false;
  failWrites = false;
  async get(key: string) {
    if (this.failReads) throw new Error("redis down");
    return this.map.get(key) ?? null;
  }
  async set(key: string, value: string) {
    if (this.failWrites) throw new Error("redis down");
    this.map.set(key, value);
  }
  async del(key: string) {
    this.map.delete(key);
  }
}

const ROUTE: ProviderRoute = {
  providerName: "fish-audio",
  providerType: "preset",
  baseUrl: "https://api.fish.audio",
  modelId: "s2.1-pro-free",
  voiceId: "voice-1",
  apiKey: "sk-do-not-cache-plaintext",
};

let cache: MemoryCache;

beforeEach(() => {
  process.env["PROVIDER_ENCRYPTION_MASTER_KEY"] = randomBytes(32).toString("base64");
  process.env["PROVIDER_ENCRYPTION_KEY_VERSION"] = "vtest";
  cache = new MemoryCache();
  setCacheStoreForTests(cache);
});

afterEach(() => {
  resetProviderCacheForTests();
  delete process.env["PROVIDER_ENCRYPTION_MASTER_KEY"];
  delete process.env["PROVIDER_ENCRYPTION_KEY_VERSION"];
});

describe("route cache", () => {
  it("round-trips a route without writing the key in plaintext", async () => {
    const userId = "user-1";
    const selector = routeSelector("tts", null, true);
    await storeCachedRoute(userId, selector, ROUTE, { mode: undefined });

    const stored = [...cache.map.values()].join("|");
    expect(stored).not.toContain("sk-do-not-cache-plaintext");
    expect(await readCachedRoute(userId, selector)).toEqual(ROUTE);
  });

  it("keeps selectors apart", async () => {
    const userId = "user-1";
    await storeCachedRoute(userId, routeSelector("tts", null, true), ROUTE, {});
    expect(await readCachedRoute(userId, routeSelector("llm", null, true))).toBeNull();
  });

  it("treats a corrupt payload as a miss instead of throwing", async () => {
    const userId = "user-1";
    cache.map.set(`aimis:routes:${userId}`, "not-an-envelope");
    await expect(readCachedRoute(userId, routeSelector("tts", null, true))).resolves.toBeNull();
  });

  it("fails open when the cache is unavailable", async () => {
    cache.failReads = true;
    cache.failWrites = true;
    const userId = "user-1";
    await expect(readCachedRoute(userId, routeSelector("tts", null, true))).resolves.toBeNull();
    await expect(
      storeCachedRoute(userId, routeSelector("tts", null, true), ROUTE, {}),
    ).resolves.toBeUndefined();
  });

  it("remembers the resolved runtime mode and drops it on invalidation", async () => {
    const userId = "user-1";
    await storeCachedRuntimeMode(userId, "custom");
    await expect(readCachedRuntimeMode(userId)).resolves.toBe("custom");
    await invalidateProviderCache(userId);
    await expect(readCachedRuntimeMode(userId)).resolves.toBeUndefined();
  });

  it("keeps a cached null mode distinct from a missing entry", async () => {
    const userId = "user-1";
    await storeCachedRuntimeMode(userId, null);
    await expect(readCachedRuntimeMode(userId)).resolves.toBeNull();
  });
});
