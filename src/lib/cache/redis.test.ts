import { describe, expect, it, vi } from "vitest";
import { createRedisStore } from "./redis";

function okResponse(result: unknown) {
  return new Response(JSON.stringify({ result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function fakeFetch(handler: () => Response) {
  return vi.fn(async (..._args: Parameters<typeof fetch>) => {
    void _args;
    return handler();
  });
}

const BASE = { url: "https://redis.example", token: "tkn" };

describe("createRedisStore", () => {
  it("sends GET as a single command array with the bearer token", async () => {
    const fetchImpl = fakeFetch(() => okResponse("value"));
    const store = createRedisStore({ ...BASE, fetchImpl });
    await expect(store.get("k")).resolves.toBe("value");
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://redis.example");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Authorization"]).toBe("Bearer tkn");
    expect(init.body).toBe(JSON.stringify(["GET", "k"]));
  });

  it("returns null for a missing key", async () => {
    const store = createRedisStore({ ...BASE, fetchImpl: fakeFetch(() => okResponse(null)) });
    await expect(store.get("k")).resolves.toBeNull();
  });

  it("sends SET with an expiry and DEL as command arrays", async () => {
    const fetchImpl = fakeFetch(() => okResponse("OK"));
    const store = createRedisStore({ ...BASE, fetchImpl });
    await store.set("k", "v", 60);
    await store.del("k");
    expect(fetchImpl.mock.calls[0]![1]!.body).toBe(JSON.stringify(["SET", "k", "v", "EX", 60]));
    expect(fetchImpl.mock.calls[1]![1]!.body).toBe(JSON.stringify(["DEL", "k"]));
  });

  it("sends EVAL with its key count, keys and arguments", async () => {
    const fetchImpl = fakeFetch(() => okResponse(1));
    const store = createRedisStore({ ...BASE, fetchImpl });
    const script = "return 1";
    await expect(store.eval?.(script, ["k1", "k2"], ["a", 2])).resolves.toBe(1);
    expect(fetchImpl.mock.calls[0]![1]!.body).toBe(
      JSON.stringify(["EVAL", script, 2, "k1", "k2", "a", 2]),
    );
  });

  it("rejects when the service answers with an error status", async () => {
    const store = createRedisStore({
      ...BASE,
      fetchImpl: fakeFetch(() => new Response("nope", { status: 500 })),
    });
    await expect(store.get("k")).rejects.toThrow(/redis/i);
  });

  it("rejects when the command result is a provider error object", async () => {
    const store = createRedisStore({
      ...BASE,
      fetchImpl: fakeFetch(() => new Response(JSON.stringify({ error: "WRONGTYPE" }), { status: 200 })),
    });
    await expect(store.get("k")).rejects.toThrow(/WRONGTYPE/);
  });

  it("rejects after the request deadline", async () => {
    const fetchImpl = vi.fn(
      async (..._args: Parameters<typeof fetch>) =>
        await new Promise<Response>((_resolve, reject) => {
          void _args;
          const signal = _args[1]?.signal;
          signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const store = createRedisStore({ ...BASE, fetchImpl, timeoutMs: 10 });
    await expect(store.get("k")).rejects.toThrow();
  });
});
