import { afterEach, describe, expect, it, vi } from "vitest";
import {
  completeComposedGeneration,
  OPENING,
  postComposedTurn,
  postJson,
  startComposedGeneration,
  type AgentResult,
} from "./composed-turn";

function reply(body: unknown, ok = true) {
  return {
    ok,
    json: async () => body,
  } as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("composed planner turn client", () => {
  it("keeps the opening turn text stable", () => {
    expect(OPENING).toBe("Let's start planning my interview.");
  });

  it("posts a turn to the token-scoped composed-generation endpoint", async () => {
    const fetchMock = vi.fn(async () => reply({ result: { reply: "Hi", missingFields: [], config: null, ready: false } }));
    vi.stubGlobal("fetch", fetchMock);

    const messages = [{ role: "candidate" as const, content: "Hello" }];
    const result = await postComposedTurn("gen/1", messages);

    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/interviews/composed-generation/gen%2F1/turn",
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages }),
      }),
    );
  });

  it("starts a generation and completes it with the ready result", async () => {
    const fetchMock = vi.fn(async () => reply({ id: "g1", invitationPath: "/i/tok" }));
    vi.stubGlobal("fetch", fetchMock);

    await startComposedGeneration();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/interviews/composed-generation",
      expect.objectContaining({ method: "POST" }),
    );

    const config = {
      purpose: "practice",
      jobRole: "Engineer",
      jobDescription: "Build",
      strictness: "balanced" as const,
      category: "technical" as const,
    };
    const result: AgentResult = { reply: "Ready", missingFields: [], config, ready: true };
    await completeComposedGeneration("g1", result);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/v1/interviews/composed-generation/g1/complete",
      expect.objectContaining({
        body: JSON.stringify({ config, missingFields: [] }),
      }),
    );
  });

  it("uses the planner-specific fallback when starting without a server message", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({}, false)));
    await expect(startComposedGeneration()).resolves.toEqual({
      ok: false,
      message: "Interview generation could not start.",
      code: undefined,
    });
  });

  it("surfaces the server error message and code", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply({ error: { code: "provider_failed", message: "No provider" } }, false)),
    );
    const result = await postJson("/api/test", {});
    expect(result).toEqual({ ok: false, message: "No provider", code: "provider_failed" });
  });

  it("falls back when the server body is not JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, json: async () => { throw new Error("bad json"); } } as unknown as Response)),
    );
    const result = await postJson("/api/test", {});
    expect(result).toEqual({ ok: false, message: "The request could not be completed.", code: undefined });
  });

  it("fails a successful response whose body cannot be read", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => { throw new Error("body stalled"); } } as unknown as Response)),
    );
    const result = await postJson("/api/test", {});
    expect(result).toEqual({ ok: false, message: "The request could not be completed.", code: undefined });
  });

  it("uses the planner-specific fallback when an unreadable body follows a successful start", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => { throw new Error("body stalled"); } } as unknown as Response)),
    );
    await expect(startComposedGeneration()).resolves.toEqual({
      ok: false,
      message: "Interview generation could not start.",
    });
  });

  it("reports an unreachable server", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    const result = await postJson("/api/test", {});
    expect(result).toEqual({ ok: false, message: "The request could not reach the server." });
  });
});
