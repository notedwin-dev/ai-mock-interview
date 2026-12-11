/**
 * Small Redis (Upstash REST) client used as a shared cache between serverless
 * instances. Commands are single HTTP POSTs with a command array, so no TCP
 * connection is held between invocations.
 *
 * Callers treat the cache as optional: `getSharedCacheStore()` returns null
 * when no credentials are configured (local dev, CI) and every read/write is
 * allowed to fail. Cache failures must never fail a request.
 */
export interface CacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  /**
   * Optional atomic command used for compare-and-set publishes and
   * generation bumps. Stores without it can still be used, but the route
   * cache then degrades to a best-effort non-atomic check.
   */
  eval?(script: string, keys: string[], args: Array<string | number>): Promise<unknown>;
}

export interface RedisStoreOptions {
  url: string;
  token: string;
  fetchImpl?: typeof fetch;
  /** Hard deadline for one command; the cache is never worth a slow request. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 100;

export class CacheError extends Error {
  constructor(message: string) {
    super(`redis cache unavailable: ${message}`);
    this.name = "CacheError";
  }
}

export function createRedisStore(options: RedisStoreOptions): CacheStore {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function command(args: Array<string | number>): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(options.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(args),
        signal: controller.signal,
        cache: "no-store",
      });
      if (!response.ok) {
        throw new CacheError(`command answered ${response.status}`);
      }
      const body = (await response.json()) as { result?: unknown; error?: unknown };
      if (body && typeof body === "object" && "error" in body && body.error) {
        throw new CacheError(String(body.error));
      }
      return body?.result ?? null;
    } catch (error) {
      if (error instanceof CacheError) throw error;
      throw new CacheError(error instanceof Error ? error.message : "command failed");
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async get(key) {
      const result = await command(["GET", key]);
      return typeof result === "string" ? result : null;
    },
    async set(key, value, ttlSeconds) {
      await command(["SET", key, value, "EX", Math.max(1, Math.floor(ttlSeconds))]);
    },
    async del(key) {
      await command(["DEL", key]);
    },
    async eval(script, keys, args) {
      return await command(["EVAL", script, keys.length, ...keys, ...args]);
    },
  };
}

let shared: CacheStore | null | undefined;

/** Credentials the Vercel Marketplace/Upstash integration injects. */
export function getSharedCacheStore(): CacheStore | null {
  if (shared !== undefined) return shared;
  const env = process.env;
  const url = env["KV_REST_API_URL"]?.trim() || env["UPSTASH_REDIS_REST_URL"]?.trim();
  const token = env["KV_REST_API_TOKEN"]?.trim() || env["UPSTASH_REDIS_REST_TOKEN"]?.trim();
  shared = url && token ? createRedisStore({ url, token }) : null;
  return shared;
}

/** Tests inject a fake store; `undefined` restores lazy environment lookup. */
export function setSharedCacheStoreForTests(store: CacheStore | null | undefined): void {
  shared = store;
}
