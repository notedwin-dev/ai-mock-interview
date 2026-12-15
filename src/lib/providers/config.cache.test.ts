import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  findUnique: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    userProviderConfiguration: { findMany: dbMocks.findMany },
    userAccount: { findUnique: dbMocks.findUnique },
  },
}));

import type { CacheStore } from "@/lib/cache/redis";
import { encryptApiKey } from "./encryption";
import { resolveForOutboundCall } from "./config";
import {
  invalidateProviderCache,
  readCachedRoute,
  routeSelector,
  setCacheStoreForTests,
} from "./route-cache";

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
  async eval(script: string, keys: string[], args: Array<string | number>) {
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

/** A cache that is configured but unreachable, like a Redis outage. */
class UnavailableCache implements CacheStore {
  async get(): Promise<string | null> {
    throw new Error("redis down");
  }
  async set(): Promise<void> {
    throw new Error("redis down");
  }
  async del(): Promise<void> {
    throw new Error("redis down");
  }
  async eval(): Promise<unknown> {
    throw new Error("redis down");
  }
}

const USER = "5a616b23-107a-4ab3-8b6d-a13551909320";

function row() {
  const { envelope } = encryptApiKey("sk-test-key");
  return {
    providerName: "fish-audio",
    providerType: "preset",
    baseUrl: null,
    capabilitiesJson: { tts: { modelId: "s2.1-pro-free", voiceId: "voice-1" } },
    encryptedApiKey: new TextEncoder().encode(envelope),
    encryptionKeyVersion: "vtest",
    credentialStatus: "valid",
    isEnabled: true,
    updatedAt: new Date(),
  };
}

beforeEach(() => {
  process.env["PROVIDER_ENCRYPTION_MASTER_KEY"] = randomBytes(32).toString("base64");
  process.env["PROVIDER_ENCRYPTION_KEY_VERSION"] = "vtest";
  dbMocks.findMany.mockReset().mockResolvedValue([row()]);
  dbMocks.findUnique.mockReset().mockResolvedValue({ activeRuntimeMode: "custom" });
  setCacheStoreForTests(new MemoryCache());
});

afterEach(() => {
  // Leave the shared store explicitly disabled instead of restoring environment
  // discovery: a developer machine with real Redis credentials in .env must
  // never turn a hermetic test into a live cache call.
  setCacheStoreForTests(null);
  delete process.env["PROVIDER_ENCRYPTION_MASTER_KEY"];
  delete process.env["PROVIDER_ENCRYPTION_KEY_VERSION"];
});

const options = { ignoreActiveMode: true, requireValidated: true } as const;

describe("resolveForOutboundCall with a shared cache", () => {
  it("answers the second identical lookup without a database read", async () => {
    const first = await resolveForOutboundCall(USER, "tts", options);
    const second = await resolveForOutboundCall(USER, "tts", options);
    expect(second).toEqual(first);
    expect(second.apiKey).toBe("sk-test-key");
    expect(dbMocks.findMany).toHaveBeenCalledTimes(1);
  });

  it("returns to the database after the user's cache is invalidated", async () => {
    await resolveForOutboundCall(USER, "tts", options);
    await invalidateProviderCache(USER);
    await resolveForOutboundCall(USER, "tts", options);
    expect(dbMocks.findMany).toHaveBeenCalledTimes(2);
  });

  it("caches the account runtime mode for mode-scoped lookups", async () => {
    await resolveForOutboundCall(USER, "tts");
    await resolveForOutboundCall(USER, "tts");
    expect(dbMocks.findUnique).toHaveBeenCalledTimes(1);
    expect(dbMocks.findMany).toHaveBeenCalledTimes(1);
  });

  it("still queries the database when no cache is configured", async () => {
    setCacheStoreForTests(null);
    await resolveForOutboundCall(USER, "tts", options);
    await resolveForOutboundCall(USER, "tts", options);
    expect(dbMocks.findMany).toHaveBeenCalledTimes(2);
  });

  it("falls back to the database without throwing when Redis is unavailable", async () => {
    setCacheStoreForTests(new UnavailableCache());
    const route = await resolveForOutboundCall(USER, "tts", options);
    expect(route.apiKey).toBe("sk-test-key");
    await expect(resolveForOutboundCall(USER, "tts", options)).resolves.toEqual(route);
    expect(dbMocks.findMany).toHaveBeenCalledTimes(2);
  });

  it("does not repopulate a route invalidated while the database read was running", async () => {
    // The resolver reads the generation, then the database read blocks while a
    // concurrent request disables the provider and invalidates the cache.
    dbMocks.findMany.mockImplementation(async () => {
      await invalidateProviderCache(USER);
      return [row()];
    });

    const route = await resolveForOutboundCall(USER, "tts", options);
    expect(route.apiKey).toBe("sk-test-key");
    await expect(
      readCachedRoute(USER, routeSelector("tts", null, true)),
    ).resolves.toBeNull();

    // The next lookup must still consult the database: nothing stale remains.
    await resolveForOutboundCall(USER, "tts", options);
    expect(dbMocks.findMany).toHaveBeenCalledTimes(2);
  });
});
