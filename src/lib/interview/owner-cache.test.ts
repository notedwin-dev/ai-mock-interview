import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CacheStore } from "@/lib/cache/redis";
import {
  forgetGenerationOwner,
  isGenerationOwnerCached,
  rememberGenerationOwner,
  resetOwnerCacheForTests,
  setOwnerCacheStoreForTests,
} from "./owner-cache";

class MemoryCache implements CacheStore {
  readonly map = new Map<string, string>();
  fail = false;
  async get(key: string) {
    if (this.fail) throw new Error("down");
    return this.map.get(key) ?? null;
  }
  async set(key: string, value: string) {
    if (this.fail) throw new Error("down");
    this.map.set(key, value);
  }
  async del(key: string) {
    this.map.delete(key);
  }
}

let cache: MemoryCache;

beforeEach(() => {
  cache = new MemoryCache();
  setOwnerCacheStoreForTests(cache);
});

afterEach(() => {
  resetOwnerCacheForTests();
});

describe("generation owner cache", () => {
  it("reports a remembered owner without touching the database", async () => {
    await rememberGenerationOwner("user-1", "gen-1");
    await expect(isGenerationOwnerCached("user-1", "gen-1")).resolves.toBe(true);
  });

  it("keeps users and generations apart", async () => {
    await rememberGenerationOwner("user-1", "gen-1");
    await expect(isGenerationOwnerCached("user-2", "gen-1")).resolves.toBe(false);
    await expect(isGenerationOwnerCached("user-1", "gen-2")).resolves.toBe(false);
  });

  it("forgets an entry when asked", async () => {
    await rememberGenerationOwner("user-1", "gen-1");
    await forgetGenerationOwner("user-1", "gen-1");
    await expect(isGenerationOwnerCached("user-1", "gen-1")).resolves.toBe(false);
  });

  it("fails closed to the database when the cache is unavailable", async () => {
    await rememberGenerationOwner("user-1", "gen-1");
    cache.fail = true;
    await expect(isGenerationOwnerCached("user-1", "gen-1")).resolves.toBe(false);
  });
});
