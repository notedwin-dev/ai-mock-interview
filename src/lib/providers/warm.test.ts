import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  defaultResolve: vi.fn(),
  defaultTts: vi.fn(),
  defaultLlm: vi.fn(),
  probe: vi.fn(),
}));

vi.mock("@/lib/providers/config", () => ({
  resolveForOutboundCall: mocks.defaultResolve,
  runtimeModeForSession: (value: string | null | undefined) =>
    value === "preset_realtime" ? "realtime" : "custom",
}));
vi.mock("@/lib/ai/tts", () => ({ synthesizeSpeech: mocks.defaultTts }));
vi.mock("@/lib/ai/llm", () => ({ generateJson: mocks.defaultLlm }));
vi.mock("@/lib/providers/probe", () => ({
  probeProviderConfiguration: mocks.probe,
}));

import { warmInterviewProviders, type WarmDeps } from "./warm";
import type { ProviderRoute } from "@/lib/providers/provider-route";
import type { Capability } from "@/lib/providers/registry";

const ROUTES = {
  asr: {
    providerName: "openai",
    providerType: "preset",
    baseUrl: "https://api.openai.com/v1",
    modelId: "gpt-4o-mini-transcribe",
    apiKey: "asr-key",
  },
  llm: {
    providerName: "openai",
    providerType: "preset",
    baseUrl: "https://api.openai.com/v1",
    modelId: "gpt-4o-mini",
    apiKey: "llm-key",
  },
  tts: {
    providerName: "openai",
    providerType: "preset",
    baseUrl: "https://api.openai.com/v1",
    modelId: "gpt-4o-mini-tts",
    apiKey: "tts-key",
  },
  realtime: {
    providerName: "google",
    providerType: "preset",
    baseUrl: "https://generativelanguage.googleapis.com",
    modelId: "gemini-3.8-live",
    apiKey: "realtime-key",
  },
} as const;

function makeDeps(overrides: Partial<WarmDeps> = {}): {
  deps: WarmDeps;
  resolve: ReturnType<typeof vi.fn>;
  tts: ReturnType<typeof vi.fn>;
  llm: ReturnType<typeof vi.fn>;
} {
  const resolve = vi.fn<(capability: Capability) => Promise<ProviderRoute>>(
    async (capability) => {
      const route = ROUTES[capability as keyof typeof ROUTES];
      if (!route) throw new Error(`unexpected capability ${capability}`);
      return route;
    },
  );
  const tts = vi.fn(async () => ({ bytes: new Uint8Array(), mimeType: "audio/mpeg" }));
  const llm = vi.fn(async () => ({ ok: true }));
  return { deps: { resolve, tts, llm, ...overrides }, resolve, tts, llm };
}

describe("warmInterviewProviders", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.defaultResolve.mockImplementation(
      async (_userId: string, capability: keyof typeof ROUTES) => ROUTES[capability],
    );
    mocks.defaultTts.mockResolvedValue({ bytes: new Uint8Array(), mimeType: "audio/mpeg" });
    mocks.defaultLlm.mockResolvedValue({ ok: true });
  });

  it("warms custom sessions with route resolution, a tiny TTS call and a tiny LLM call", async () => {
    const { deps, resolve, tts, llm } = makeDeps();

    const result = await warmInterviewProviders({
      userId: "user-1",
      runtimeMode: "custom",
      deps,
    });

    expect(resolve.mock.calls.map((call) => call[0]).sort()).toEqual(["asr", "llm", "tts"]);
    expect(tts).toHaveBeenCalledTimes(1);
    expect(tts).toHaveBeenCalledWith(ROUTES.tts, "ok");
    expect(llm).toHaveBeenCalledTimes(1);
    expect(llm).toHaveBeenCalledWith(ROUTES.llm, expect.any(String));
    expect(result.ok).toBe(true);
    expect(result.failed).toEqual([]);
    expect([...result.warmed].sort()).toEqual(
      ["resolve:asr", "resolve:llm", "resolve:tts", "tts:synthesize", "llm:generate"].sort(),
    );
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it("records a rejected capability in failed without throwing and still warms the others", async () => {
    const { deps, resolve, tts } = makeDeps();
    resolve.mockImplementationOnce(async () => {
      throw new Error("asr row is broken");
    });

    const result = await warmInterviewProviders({
      userId: "user-1",
      runtimeMode: "custom",
      deps,
    });

    expect(result.ok).toBe(false);
    expect(result.failed).toEqual(["resolve:asr"]);
    expect(result.warmed).toEqual(
      expect.arrayContaining(["resolve:llm", "resolve:tts", "tts:synthesize", "llm:generate"]),
    );
    expect(tts).toHaveBeenCalledTimes(1);
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it("records a failed TTS synthesis without throwing", async () => {
    const { deps, tts } = makeDeps();
    tts.mockRejectedValueOnce(new Error("tts provider rejected the warm-up"));

    const result = await warmInterviewProviders({
      userId: "user-1",
      runtimeMode: "custom",
      deps,
    });

    expect(result.ok).toBe(false);
    expect(result.failed).toEqual(["tts:synthesize"]);
    expect(result.warmed).toEqual(expect.arrayContaining(["resolve:tts", "llm:generate"]));
  });

  it("keeps the request successful when the tiny LLM call fails", async () => {
    const { deps, llm } = makeDeps();
    llm.mockRejectedValueOnce(new Error("llm provider rejected the warm-up"));

    const result = await warmInterviewProviders({
      userId: "user-1",
      runtimeMode: "custom",
      deps,
    });

    expect(result.ok).toBe(false);
    expect(result.failed).toEqual(["llm:generate"]);
    expect(result.warmed).toContain("tts:synthesize");
  });

  it("only resolves realtime for a preset-realtime session", async () => {
    const { deps, resolve, tts, llm } = makeDeps();
    resolve.mockImplementation(async (capability) => {
      if (capability === "tts") throw new Error("realtime sessions need no TTS row");
      return ROUTES[capability as keyof typeof ROUTES]!;
    });

    const result = await warmInterviewProviders({
      userId: "user-1",
      runtimeMode: "realtime",
      deps,
    });

    expect(resolve.mock.calls.map((call) => call[0]).sort()).toEqual(["realtime", "tts"]);
    expect(tts).not.toHaveBeenCalled();
    expect(llm).not.toHaveBeenCalled();
    expect(result.ok).toBe(true);
    expect(result.warmed).toEqual(["resolve:realtime"]);
    expect(result.failed).toEqual([]);
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it("lists an optional realtime TTS resolution when one exists", async () => {
    const { deps } = makeDeps();

    const result = await warmInterviewProviders({
      userId: "user-1",
      runtimeMode: "realtime",
      deps,
    });

    expect(result.ok).toBe(true);
    expect(result.warmed).toEqual(["resolve:realtime", "resolve:tts"]);
    expect(result.failed).toEqual([]);
  });

  it("does not throw or call providers for an unknown runtime mode", async () => {
    const { deps, resolve, tts, llm } = makeDeps();

    const result = await warmInterviewProviders({
      userId: "user-1",
      runtimeMode: "future_mode",
      deps,
    });

    expect(resolve).not.toHaveBeenCalled();
    expect(tts).not.toHaveBeenCalled();
    expect(llm).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, warmed: [], failed: [] });
  });

  it("default deps resolve the session mode and synthesise the literal text ok", async () => {
    const result = await warmInterviewProviders({ userId: "user-1", runtimeMode: "custom" });

    expect(mocks.defaultResolve).toHaveBeenCalledWith("user-1", "asr", { mode: "custom" });
    expect(mocks.defaultResolve).toHaveBeenCalledWith("user-1", "llm", { mode: "custom" });
    expect(mocks.defaultResolve).toHaveBeenCalledWith("user-1", "tts", { mode: "custom" });
    expect(mocks.defaultTts).toHaveBeenCalledWith(ROUTES.tts, "ok");
    expect(mocks.defaultLlm).toHaveBeenCalledWith(
      ROUTES.llm,
      expect.objectContaining({ prompt: expect.any(String) }),
    );
    expect(result.ok).toBe(true);
  });
});
