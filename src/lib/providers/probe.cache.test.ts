import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  update: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    userProviderConfiguration: { update: dbMocks.update },
  },
}));

import type { UserProviderConfiguration } from "@/generated/prisma/client";
import type { CacheStore } from "@/lib/cache/redis";
import { encryptApiKey } from "./encryption";
import { probeProviderConfiguration } from "./probe";
import type { ProviderRoute } from "./provider-route";
import {
  readCachedRoute,
  routeSelector,
  setCacheStoreForTests,
  storeCachedRoute,
} from "./route-cache";

/**
 * A successful probe status write must invalidate every cached route for the
 * user (the row may have been disabled); a failed write must leave the cache
 * untouched. Persistence is the real default (the database) so the ordering
 * "write, then invalidate" is what these tests pin.
 */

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

process.env["PROVIDER_ENCRYPTION_MASTER_KEY"] = randomBytes(32).toString("base64");
process.env["PROVIDER_ENCRYPTION_KEY_VERSION"] = "vtest";

const { envelope, encryptionKeyVersion } = encryptApiKey("sk-plaintext-secret");

const USER_ID = "22222222-2222-4222-8222-222222222222";
const CONFIG_ID = "11111111-1111-4111-8111-111111111111";

const ROUTE: ProviderRoute = {
  providerName: "my-endpoint",
  providerType: "custom",
  baseUrl: "https://api.example.com/v1",
  modelId: "test-model",
  apiKey: "sk-cached-secret",
};

function row(): UserProviderConfiguration {
  return {
    userProviderConfigurationId: CONFIG_ID,
    userId: USER_ID,
    providerType: "custom",
    providerName: "my-endpoint",
    baseUrl: "https://api.example.com/v1",
    encryptedApiKey: Buffer.from(envelope, "utf8"),
    encryptionKeyVersion,
    capabilitiesJson: { llm: { modelId: "test-model" } },
    credentialStatus: "unvalidated",
    isEnabled: true,
    configurationVersion: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as UserProviderConfiguration;
}

function successfulFetch() {
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    if (/\/models$/.test(url)) {
      return new Response(
        JSON.stringify({ data: [{ id: "test-model" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (/\/chat\/completions$/.test(url)) {
      return new Response(
        JSON.stringify({ id: "chatcmpl-ping" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
}

function failingFetch() {
  return (async () =>
    new Response(JSON.stringify({ error: { message: "bad key" } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
}

const SELECTOR = routeSelector("llm", null, false);

let cache: MemoryCache;

beforeEach(async () => {
  cache = new MemoryCache();
  setCacheStoreForTests(cache);
  dbMocks.update.mockReset();
  await storeCachedRoute(USER_ID, SELECTOR, ROUTE, {});
});

afterEach(() => {
  setCacheStoreForTests(null);
});

describe("probe status writes invalidate the shared route cache", () => {
  it("invalidates the user's cached routes after a successful status write", async () => {
    dbMocks.update.mockResolvedValue({});

    const result = await probeProviderConfiguration(USER_ID, CONFIG_ID, {
      load: async () => row(),
      fetchImpl: successfulFetch(),
    });

    expect(result.credentialStatus).toBe("valid");
    expect(dbMocks.update).toHaveBeenCalledTimes(1);
    await expect(readCachedRoute(USER_ID, SELECTOR)).resolves.toBeNull();
  });

  it("does not invalidate the cache when the status write fails", async () => {
    dbMocks.update.mockRejectedValue(new Error("write failed"));

    await expect(
      probeProviderConfiguration(USER_ID, CONFIG_ID, {
        load: async () => row(),
        fetchImpl: successfulFetch(),
      }),
    ).rejects.toThrow(/changed while it was being tested/);

    expect(dbMocks.update).toHaveBeenCalledTimes(1);
    await expect(readCachedRoute(USER_ID, SELECTOR)).resolves.toEqual(ROUTE);
  });

  it("invalidates after an invalid status write that disables the row", async () => {
    dbMocks.update.mockResolvedValue({});

    const result = await probeProviderConfiguration(USER_ID, CONFIG_ID, {
      load: async () => row(),
      fetchImpl: failingFetch(),
    });

    expect(result.credentialStatus).toBe("invalid");
    expect(dbMocks.update).toHaveBeenCalledTimes(1);
    expect(dbMocks.update.mock.calls[0]?.[0]).toMatchObject({
      data: { credentialStatus: "invalid", isEnabled: false },
    });
    await expect(readCachedRoute(USER_ID, SELECTOR)).resolves.toBeNull();
  });
});
