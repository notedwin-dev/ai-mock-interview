import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CacheStore } from "@/lib/cache/redis";
import type { ProviderRoute } from "./provider-route";
import {
  invalidateProviderCache,
  readCachedRoute,
  readCachedRuntimeMode,
  readProviderCacheGeneration,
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
  /**
   * Minimal interpreter for the two scripts the route cache sends: the test
   * only needs the same atomic compare-and-set / bump-and-delete semantics.
   */
  async eval(script: string, keys: string[], args: Array<string | number>) {
    if (this.failReads || this.failWrites) throw new Error("redis down");
    if (script.includes("aimis:mint-generation")) {
      if (this.map.has(keys[0]!)) return 0;
      this.map.set(keys[0]!, String(args[0]));
      return 1;
    }
    if (script.includes("aimis:bump-generation")) {
      const token = String(args[0]);
      this.map.set(keys[0]!, token);
      this.map.delete(keys[1]!);
      return 1;
    }
    if (script.includes("aimis:conditional-set")) {
      const current = this.map.get(keys[0]!) ?? "0";
      if (current !== String(args[0])) return 0;
      this.map.set(keys[1]!, String(args[1]));
      return 1;
    }
    throw new Error(`unexpected script: ${script}`);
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
  vi.useRealTimers();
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

  it("rejects a publish whose generation an invalidation already superseded", async () => {
    const userId = "user-1";
    const selector = routeSelector("tts", null, true);
    // Read the generation before the (simulated) database read.
    const staleGeneration = await readProviderCacheGeneration(userId);
    expect(staleGeneration).not.toBeNull();

    // A concurrent write disables the provider and invalidates the user.
    await invalidateProviderCache(userId);

    await storeCachedRoute(userId, selector, ROUTE, { generation: staleGeneration });
    await expect(readCachedRoute(userId, selector)).resolves.toBeNull();
  });

  it("publishes a route when its generation is still current", async () => {
    const userId = "user-1";
    const selector = routeSelector("tts", null, true);
    const generation = await readProviderCacheGeneration(userId);
    await storeCachedRoute(userId, selector, ROUTE, { generation });
    await expect(readCachedRoute(userId, selector)).resolves.toEqual(ROUTE);
  });

  it("does not reuse a generation value after the fence key expires", async () => {
    const userId = "user-1";
    const selector = routeSelector("tts", null, true);
    const beforeExpiry = await readProviderCacheGeneration(userId);
    expect(beforeExpiry).not.toBeNull();

    // The fence key expires, then an invalidation runs. A counter would be
    // recreated at 1 here, matching the value the resolver already holds; a
    // fresh random token must not.
    await cache.del(`aimis:routes:gen:${userId}`);
    await invalidateProviderCache(userId);

    await storeCachedRoute(userId, selector, ROUTE, { generation: beforeExpiry });
    await expect(readCachedRoute(userId, selector)).resolves.toBeNull();
  });

  it("expires each route from when it was cached instead of refreshing the map", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const userId = "user-1";
    const ttsSelector = routeSelector("tts", null, true);
    const llmSelector = routeSelector("llm", null, true);

    await storeCachedRoute(userId, ttsSelector, ROUTE, {});
    vi.advanceTimersByTime(299_000);
    await storeCachedRoute(userId, llmSelector, ROUTE, {});

    // t0 + 301s: the TTS entry is older than its own 300s window even though
    // the map key was re-SET when the scorer was cached at t0 + 299s.
    vi.advanceTimersByTime(2_000);
    await expect(readCachedRoute(userId, ttsSelector)).resolves.toBeNull();
    await expect(readCachedRoute(userId, llmSelector)).resolves.toEqual(ROUTE);
  });

  it("expires the cached runtime mode independently of route writes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const userId = "user-1";

    await storeCachedRuntimeMode(userId, "custom");
    vi.advanceTimersByTime(299_000);
    // Re-SETting the map for a route must not extend the mode's expiry.
    await storeCachedRoute(userId, routeSelector("tts", null, true), ROUTE, {});

    vi.advanceTimersByTime(2_000);
    await expect(readCachedRuntimeMode(userId)).resolves.toBeUndefined();
  });
});
