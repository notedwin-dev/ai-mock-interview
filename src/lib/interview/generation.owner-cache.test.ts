import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({ findFirst: vi.fn() }));

vi.mock("@/lib/db", () => ({
  db: { interviewGeneration: { findFirst: dbMocks.findFirst } },
}));

import type { CacheStore } from "@/lib/cache/redis";
import { resetOwnerCacheForTests, setOwnerCacheStoreForTests } from "./owner-cache";
import { requireComposedOwnership } from "./generation";

class MemoryCache implements CacheStore {
  readonly map = new Map<string, string>();
  async get(key: string) {
    return this.map.get(key) ?? null;
  }
  async set(key: string, value: string) {
    this.map.set(key, value);
  }
  async del(key: string) {
    this.map.delete(key);
  }
}

const USER = "5a616b23-107a-4ab3-8b6d-a13551909320";
const GEN = "b22d4ea2-b960-4519-9a0d-21b501ab0886";

beforeEach(() => {
  dbMocks.findFirst.mockReset().mockResolvedValue({ id: GEN });
  setOwnerCacheStoreForTests(new MemoryCache());
});

afterEach(() => {
  resetOwnerCacheForTests();
});

describe("requireComposedOwnership", () => {
  it("checks the database once and then answers from the cache", async () => {
    await requireComposedOwnership(USER, GEN);
    await requireComposedOwnership(USER, GEN);
    expect(dbMocks.findFirst).toHaveBeenCalledTimes(1);
  });

  it("rejects a generation the caller does not own", async () => {
    dbMocks.findFirst.mockResolvedValueOnce(null);
    await expect(requireComposedOwnership(USER, GEN)).rejects.toThrow(/not found/i);
  });

  it("does not remember a failed check", async () => {
    dbMocks.findFirst.mockResolvedValueOnce(null);
    await expect(requireComposedOwnership(USER, GEN)).rejects.toThrow();
    await requireComposedOwnership(USER, GEN);
    expect(dbMocks.findFirst).toHaveBeenCalledTimes(2);
  });
});
