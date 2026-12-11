import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { UserProviderConfiguration } from "@/generated/prisma/client";
import {
  probeProviderConfiguration,
  discoverProviderModels,
  discoverCandidateModels,
  elevenLabsFrameVerdict,
  elevenLabsRealtimeFrameVerdict,
  fishAsrFrameVerdict,
  fishTtsFrameVerdict,
  googleLiveFrameVerdict,
  openAiRealtimeFrameVerdict,
  type ProbeDeps,
} from "./probe";
import { encryptApiKey } from "./encryption";
import {
  decodeMsgpack,
  encodeMsgpack,
  probeWebSocketSession,
  type ProbeSocket,
  type ProbeSocketFactory,
} from "./stream-probe";
import { createRealtimeToken, RealtimeTokenError } from "@/lib/interview/realtime-token";
import type { ProviderType } from "./config";

/**
 * Unit tests for the capability probe service (FR-PROVIDER-006). Network
 * access (fetchImpl) and persistence (save) are injected so tests are
 * hermetic and deterministic; each test describes one observable behaviour.
 */

process.env["PROVIDER_ENCRYPTION_MASTER_KEY"] = randomBytes(32).toString("base64");
process.env["PROVIDER_ENCRYPTION_KEY_VERSION"] = "vtest";

const { envelope, encryptionKeyVersion } = encryptApiKey("sk-plaintext-secret");

const USER_ID = "22222222-2222-4222-8222-222222222222";
const CONFIG_ID = "11111111-1111-4111-8111-111111111111";

function jsonFetch(routes: Array<{ match: RegExp; status: number; body: unknown }>) {
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    const route = routes.find((candidate) => candidate.match.test(url));
    if (!route) throw new Error(`unexpected fetch: ${url}`);
    return new Response(JSON.stringify(route.body), {
      status: route.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

function configRow(overrides: Partial<UserProviderConfiguration> = {}): UserProviderConfiguration {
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
    ...overrides,
  } as unknown as UserProviderConfiguration;
}

/** A captured fake socket, with controls for assertions and failure injection. */
interface CapturedSocket extends ProbeSocket {
  url: string;
  headers?: Record<string, string>;
  sent: unknown[];
  emit(type: string, payload?: unknown): void;
  open(): void;
  message(): void;
  fail(message?: string): void;
}

/**
 * Hermetic WebSocket: opens asynchronously (like Node's global WebSocket),
 * accepts a probe frame and emits one server frame. `close`/`terminate` both
 * transition to CLOSED. `failWith` injects a provider error message so the
 * probe taxonomy can be asserted without a real network.
 */
function makeSocketFactory(
  options: { failWith?: string; serverFrame?: unknown; serverFrames?: unknown[] } = {},
) {
  const sockets: CapturedSocket[] = [];
  // Binary frames are passed through untouched so MessagePack classifiers can
  // decode them; text/object frames keep the previous JSON normalisation.
  const serialise = (frame: unknown): unknown =>
    frame === undefined || typeof frame === "string" || frame instanceof Uint8Array
      ? frame
      : JSON.stringify(frame);
  const factory: ProbeSocketFactory = (url, init) => {
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const socket: CapturedSocket = {
      url,
      headers: init?.headers,
      readyState: 0,
      sent: [],
      send(data) {
        this.sent.push(data);
      },
      close() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.emit("close");
      },
      terminate() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.emit("close");
      },
      addEventListener(type, listener) {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
      removeEventListener(type, listener) {
        listeners.set(
          type,
          (listeners.get(type) ?? []).filter((entry) => entry !== listener),
        );
      },
      emit(type, payload) {
        for (const listener of listeners.get(type) ?? []) listener(payload);
      },
      open() {
        this.readyState = 1;
        this.emit("open");
      },
      message() {
        if (options.serverFrames !== undefined) {
          for (const frame of options.serverFrames) this.emit("message", { data: serialise(frame) });
          return;
        }
        this.emit("message", { data: serialise(options.serverFrame) });
      },
      fail(message) {
        this.emit("error", message ? { error: { message } } : undefined);
      },
    };
    sockets.push(socket);
    queueMicrotask(() => {
      if (socket.readyState !== 0) return;
      if (options.failWith !== undefined) {
        socket.fail(options.failWith);
        return;
      }
      socket.open();
      socket.message();
    });
    return socket;
  };
  return { factory, sockets };
}

/** Runs a probe with hermetic defaults; callers override one behaviour each. */
function runProbe(
  row: UserProviderConfiguration,
  fetchImpl: typeof fetch,
  extra: Partial<ProbeDeps> = {},
): ReturnType<typeof probeProviderConfiguration> {
  return probeProviderConfiguration(USER_ID, CONFIG_ID, {
    load: async () => row,
    fetchImpl,
    save: async () => {}, // no-op unless a test asserts on persistence
    invalidateCache: async () => {}, // cache invalidation is asserted in probe.cache.test.ts
    socketFactory: makeSocketFactory().factory,
    ...extra,
  });
}

describe("probeProviderConfiguration (FR-PROVIDER-006)", () => {
  it("validates an LLM capability when the model list and chat endpoint both succeed", async () => {
    const result = await runProbe(configRow(), jsonFetch([
      { match: /\/models$/, status: 200, body: { data: [{ id: "test-model" }, { id: "other-model" }] } },
      { match: /\/chat\/completions$/, status: 200, body: { id: "chatcmpl-ping" } },
    ]));

    expect(result.capabilities).toHaveLength(1);
    const llm = result.capabilities[0]!;
    expect(llm).toMatchObject({ capability: "llm", status: "validated" });
    expect(llm.endpointReachable).toBe(true);
    expect(llm.credentialValid).toBe(true);
    expect(llm.selectedModelAccepted).toBe(true);
    expect(result.credentialStatus).toBe("valid");
  });

  it("distinguishes an authentication rejection from an unreachable endpoint", async () => {
    const result = await runProbe(configRow(), jsonFetch([
      { match: /\/models$/, status: 401, body: { error: { message: "Invalid API key" } } },
    ]));
    expect(result.capabilities[0]).toMatchObject({
      status: "failed",
      errorCode: "authentication_failed",
      endpointReachable: true,
      credentialValid: false,
    });
    // A failed test never validates the configuration (FR-PROVIDER-006).
    expect(result.credentialStatus).toBe("invalid");
  });

  it("reports an unsupported model distinctly when the provider rejects it", async () => {
    const result = await runProbe(configRow(), jsonFetch([
      { match: /\/models$/, status: 200, body: { data: [{ id: "other-model" }] } },
      { match: /\/chat\/completions$/, status: 400, body: { error: { message: "The model `test-model` does not exist" } } },
    ]));
    expect(result.capabilities[0]).toMatchObject({
      status: "failed",
      errorCode: "model_unsupported",
      endpointReachable: true,
      credentialValid: true,
    });
    expect(result.credentialStatus).toBe("invalid");
  });

  it("still validates the capability when the provider has no model-list endpoint", async () => {
    const result = await runProbe(configRow(), jsonFetch([
      { match: /\/models$/, status: 404, body: { error: { message: "Not found" } } },
      { match: /\/chat\/completions$/, status: 200, body: { id: "chatcmpl-ping" } },
    ]));
    expect(result.capabilities[0]).toMatchObject({
      status: "validated",
      endpointReachable: true,
      credentialValid: true,
      modelsDiscovered: null,
      selectedModelAccepted: null,
    });
    expect(result.credentialStatus).toBe("valid");
  });

  it("fails closed on a private Base URL without attempting any connection", async () => {
    let fetchCalled = false;
    const fetchImpl = (async () => {
      fetchCalled = true;
      throw new Error("probe must not touch the network for a blocked URL");
    }) as typeof fetch;

    const result = await runProbe(configRow({ baseUrl: "http://127.0.0.1:8080/v1" }), fetchImpl);
    expect(fetchCalled).toBe(false);
    expect(result.capabilities[0]).toMatchObject({
      status: "failed",
      endpointReachable: false,
      credentialValid: false,
    });
    expect(result.credentialStatus).toBe("invalid");
  });

  it("reports presets without a registered probe wire as skipped and never validates them", async () => {
    // Every ADR-030 preset now has a native wire; an UNREGISTERED preset
    // name (registry drift vs stored data) must fail closed as skipped,
    // never be probed and never be silently "validated".
    const result = await runProbe(
      configRow({ providerType: "preset", providerName: "does-not-exist", baseUrl: null }),
      jsonFetch([]), // must not be called at all
    );
    expect(result.capabilities[0]).toMatchObject({
      capability: "llm",
      status: "skipped",
      endpointReachable: false,
      credentialValid: false,
    });
    // Skipped ≠ validated: the configuration stays unvalidated, never "valid".
    expect(result.credentialStatus).toBe("unvalidated");
  });

  it("validates realtime by minting a short-lived native session without touching chat wires", async () => {
    // The WS-probe/adapter fix: realtime is verified on its native wire with a
    // neutral session config — never a chat wire and never interview content.
    const realtimeToken = vi.fn(async () => ({ token: "auth_short", url: "wss://live.example" }));
    const result = await runProbe(
      configRow({ capabilitiesJson: { realtime: { modelId: "gemini-3.1-flash-live-preview" } } }),
      jsonFetch([]), // must not be called — realtime uses its own native wire
      { realtimeToken },
    );
    expect(result.capabilities[0]).toMatchObject({
      capability: "realtime",
      status: "validated",
      endpointReachable: true,
      credentialValid: true,
    });
    // Our neutral session config is still passed to the native minter.
    expect(realtimeToken).toHaveBeenCalledWith(
      expect.objectContaining({
        modelId: "gemini-3.1-flash-live-preview",
        apiKey: "sk-plaintext-secret",
      }),
      expect.objectContaining({
        sessionConfig: expect.objectContaining({ instructions: expect.stringContaining("Connectivity probe") }),
      }),
    );
    expect(result.credentialStatus).toBe("valid");
  });

  it("admits a custom Google-host realtime row with a non-preset label and mints on that wire", async () => {
    let seenModel: string | null = null;
    const getToken = vi.fn(async (options: { model: string }) => {
      seenModel = options.model;
      return {
        token: "relay-secret",
        url: "wss://generativelanguage.googleapis.com/ws/BidiGenerateContent",
        expiresAt: 1,
      };
    });
    const { factory, sockets } = makeSocketFactory({
      serverFrame: { setupComplete: {} },
    });
    const row = configRow({
      providerType: "custom",
      providerName: "my-google-relay",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      capabilitiesJson: { realtime: { modelId: "gemini-3.1-flash-live-preview" } },
    });

    const result = await runProbe(row, jsonFetch([]), {
      // The injected minter runs the REAL minting decision hermetically: if
      // admission and minting disagreed, this throws unsupported_provider.
      realtimeToken: (route, liveSession) =>
        createRealtimeToken(
          { ...route, providerType: route.providerType as ProviderType },
          liveSession ?? { instructions: "probe", sessionConfig: {} },
          { createProvider: () => ({ experimental_realtime: { getToken } }) },
        ),
      socketFactory: factory,
    });

    expect(result.capabilities[0]).toMatchObject({
      capability: "realtime",
      status: "validated",
      credentialValid: true,
    });
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(seenModel).toBe("gemini-3.1-flash-live-preview");
    // Google's native auth is a query token: the socket shares the mint wire.
    expect(sockets[0]?.url).toContain("access_token=relay-secret");
  });

  it("opens the minted realtime WebSocket and closes it after the probe", async () => {
    const { factory, sockets } = makeSocketFactory();
    const result = await runProbe(
      configRow({ capabilitiesJson: { realtime: { modelId: "gemini-3.1-flash-live-preview" } } }),
      jsonFetch([]),
      {
        realtimeToken: async () => ({ token: "auth_short", url: "wss://live.example/session" }),
        socketFactory: factory,
      },
    );

    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe("wss://live.example/session");
    expect(sockets[0]!.readyState).toBe(3); // never left running
    expect(result.capabilities[0]).toMatchObject({ status: "validated" });
  });

  it("attaches the minted Google realtime token to the socket URL", async () => {
    const { factory, sockets } = makeSocketFactory({
      serverFrame: { setupComplete: {} },
    });
    const token = "auth_tokens/with spaces";
    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "google",
        baseUrl: null,
        capabilitiesJson: { realtime: { modelId: "gemini-3.1-flash-live-preview" } },
      }),
      jsonFetch([]),
      {
        realtimeToken: async () => ({
          token,
          url: "wss://generativelanguage.googleapis.com/ws/BidiGenerateContent",
        }),
        socketFactory: factory,
      },
    );
    expect(sockets).toHaveLength(1);
    // Google authenticates with `access_token` on the URL, not a header.
    expect(sockets[0]!.url).toBe(
      `wss://generativelanguage.googleapis.com/ws/BidiGenerateContent?access_token=${encodeURIComponent(token)}`,
    );
    expect(sockets[0]!.headers).toBeUndefined();
    expect(result.capabilities[0]).toMatchObject({ status: "validated" });
  });

  it("rejects a Google realtime setup error frame instead of validating the credential", async () => {
    const { factory } = makeSocketFactory({
      serverFrame: { error: { code: 400, message: "invalid setup" } },
    });
    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "google",
        baseUrl: null,
        capabilitiesJson: { realtime: { modelId: "gemini-3.1-flash-live-preview" } },
      }),
      jsonFetch([]),
      {
        realtimeToken: async () => ({
          token: "auth_short",
          url: "wss://generativelanguage.googleapis.com/ws/BidiGenerateContent",
        }),
        socketFactory: factory,
      },
    );
    expect(result.capabilities[0]).toMatchObject({
      capability: "realtime",
      status: "failed",
      endpointReachable: true,
      errorCode: "provider_error",
    });
    expect(result.credentialStatus).not.toBe("valid");
  });

  it("fails ElevenLabs realtime when the socket reports an error instead of session.created", async () => {
    for (const [errorType, expectedCode, expectedCredentialValid] of [
      ["auth_error", "authentication_failed", false],
      ["quota_exceeded", "rate_limited", true],
      ["server_error", "provider_error", true],
    ] as const) {
      const { factory } = makeSocketFactory({
        serverFrame: { type: "error", error: { type: errorType } },
      });
      const result = await runProbe(
        configRow({
          providerType: "preset",
          providerName: "elevenlabs",
          baseUrl: null,
          capabilitiesJson: { realtime: { modelId: "eleven_realtime_v1_mini" } },
        }),
        jsonFetch([
          {
            match: /client_secrets/,
            status: 200,
            body: { value: "sk_short_lived_secret", expires_at: 1_700_000_000 },
          },
        ]),
        { socketFactory: factory },
      );
      expect(result.capabilities[0]).toMatchObject({
        status: "failed",
        errorCode: expectedCode,
        credentialValid: expectedCredentialValid,
      });
    }
  });

  it("validates ElevenLabs realtime via the native client-secret wire (no injected token)", async () => {
    const fetchImpl = jsonFetch([
      {
        match: /api\.elevenlabs\.io\/v1\/convai\/realtime\/client_secrets/,
        status: 200,
        body: { value: "sk_short_lived_secret", expires_at: 1_700_000_000 },
      },
    ]);
    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "elevenlabs",
        baseUrl: null,
        capabilitiesJson: { realtime: { modelId: "eleven_realtime_v1_mini" } },
      }),
      fetchImpl,
      // Conversational realtime acknowledges setup with `session.created`.
      { socketFactory: makeSocketFactory({ serverFrame: { type: "session.created" } }).factory },
    );
    expect(result.capabilities[0]).toMatchObject({
      capability: "realtime",
      status: "validated",
      endpointReachable: true,
      credentialValid: true,
    });
    expect(result.credentialStatus).toBe("valid");
    expect(JSON.stringify(result)).not.toContain("sk-plaintext-secret");
  });

  it("fails realtime when the provider rejects the native session, without leaking the key", async () => {
    const result = await runProbe(
      configRow({ capabilitiesJson: { realtime: { modelId: "bad-model" } } }),
      jsonFetch([]),
      { realtimeToken: async () => { throw new Error("provider refused sk-plaintext-secret"); } },
    );
    expect(result.capabilities[0]).toMatchObject({ status: "failed", credentialValid: false });
    expect(JSON.stringify(result)).not.toContain("sk-plaintext-secret");
    expect(result.credentialStatus).toBe("invalid");
  });

  it("never leaks a non-sk_ key echoed by the provider into the probe result", async () => {
    // A non-typed provider error can carry an arbitrary key shape (the config
    // accepts any non-empty key); the probe detail must stay generic.
    const echoedKey = "el_1a2b3c4d5e6f7089";
    const result = await runProbe(
      configRow({ capabilitiesJson: { realtime: { modelId: "realtime-model" } } }),
      jsonFetch([]),
      {
        realtimeToken: async () => {
          throw new Error(`provider rejected key ${echoedKey}`);
        },
      },
    );
    expect(result.capabilities[0]).toMatchObject({
      status: "failed",
      errorCode: "provider_error",
      detail: "The provider rejected the realtime session setup.",
    });
    expect(JSON.stringify(result)).not.toContain(echoedKey);
  });

  it("never leaks a non-sk_ key echoed by the ElevenLabs minter into the probe result", async () => {
    // End-to-end: the typed RealtimeTokenError from the real minter feeds the
    // probe's classification, so both surfaces must omit an echoed key.
    const echoedKey = "el_deadbeefcafebabe";
    const fetchImpl = jsonFetch([
      {
        match: /api\.elevenlabs\.io\/v1\/convai\/realtime\/client_secrets/,
        status: 500,
        body: { message: `upstream failure for key ${echoedKey}` },
      },
    ]);
    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "elevenlabs",
        baseUrl: null,
        capabilitiesJson: { realtime: { modelId: "eleven_realtime_v1_mini" } },
      }),
      fetchImpl,
    );
    expect(result.capabilities[0]).toMatchObject({
      status: "failed",
      errorCode: "provider_error",
      detail: "The provider rejected the realtime session setup.",
    });
    expect(JSON.stringify(result)).not.toContain(echoedKey);
  });

  it("explains a rejected realtime API key instead of hiding the provider reason", async () => {
    const result = await runProbe(
      configRow({ capabilitiesJson: { realtime: { modelId: "gemini-3.8-live-extended-thinking" } } }),
      jsonFetch([]),
      {
        realtimeToken: async () => {
          throw new Error('Google realtime auth token request failed: 400 {"error":{"message":"API key not valid. Please pass a valid API key."}}');
        },
      },
    );
    expect(result.capabilities[0]).toMatchObject({
      status: "failed",
      errorCode: "authentication_failed",
      endpointReachable: true,
      detail: "The provider rejected the API key.",
    });
  });

  it("classifies typed realtime errors by errorCode and status, not message wording", async () => {
    const cases = [
      {
        error: new RealtimeTokenError("elevenlabs", "rate_limited", "Provider rate-limited the request.", 429),
        errorCode: "rate_limited",
        endpointReachable: true,
      },
      {
        error: new RealtimeTokenError("elevenlabs", "authentication_failed", "Credential rejected.", 401),
        errorCode: "authentication_failed",
        endpointReachable: true,
      },
      {
        error: new RealtimeTokenError("openai", "unsupported_provider", "No verified realtime wire."),
        errorCode: "model_unsupported",
        endpointReachable: false,
      },
    ] as const;
    for (const testCase of cases) {
      const result = await runProbe(
        configRow({ capabilitiesJson: { realtime: { modelId: "realtime-model" } } }),
        jsonFetch([]),
        { realtimeToken: async () => { throw testCase.error; } },
      );
      expect(result.capabilities[0]).toMatchObject({
        status: "failed",
        errorCode: testCase.errorCode,
        endpointReachable: testCase.endpointReachable,
      });
    }
  });

  it("probes OpenAI realtime on the native wire and validates the row", async () => {
    const { factory, sockets } = makeSocketFactory({
      serverFrame: { type: "session.created" },
    });
    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "openai",
        baseUrl: null,
        capabilitiesJson: {
          llm: { modelId: "test-model" },
          realtime: { modelId: "gpt-realtime" },
        },
      }),
      jsonFetch([
        { match: /\/models$/, status: 200, body: { data: [{ id: "test-model" }] } },
        { match: /\/chat\/completions$/, status: 200, body: { id: "chatcmpl-ping" } },
      ]),
      { socketFactory: factory },
    );
    const byCapability = new Map(result.capabilities.map((r) => [r.capability, r]));
    expect(byCapability.get("llm")).toMatchObject({ status: "validated" });
    expect(byCapability.get("realtime")).toMatchObject({
      status: "validated",
      credentialValid: true,
    });
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe("wss://api.openai.com/v1/realtime?model=gpt-realtime");
    expect(sockets[0]!.headers?.authorization).toBe("Bearer sk-plaintext-secret");
    expect(sockets[0]!.readyState).toBe(3);
    expect(result.credentialStatus).toBe("valid");
  });

  it("starts a GPT-Live session on /live/sessions with an exact model", async () => {
    const { factory, sockets } = makeSocketFactory({
      serverFrame: { type: "session.started" },
    });
    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "openai",
        baseUrl: null,
        capabilitiesJson: { realtime: { modelId: "gpt-live-1.1" } },
      }),
      jsonFetch([]),
      { socketFactory: factory },
    );
    expect(sockets[0]!.url).toBe("wss://api.openai.com/v1/live/sessions");
    const start = JSON.parse(Buffer.from(sockets[0]!.sent[0] as Uint8Array).toString("utf8"));
    expect(start).toMatchObject({
      type: "session.start",
      session: { model: "gpt-live-1.1" },
    });
    expect(result.capabilities[0]).toMatchObject({ status: "validated" });
  });

  it("probes every enabled capability and validates only when all pass", async () => {
    const result = await runProbe(
      configRow({ capabilitiesJson: { llm: { modelId: "test-model" }, scorer: { modelId: "test-model" } } }),
      jsonFetch([
        { match: /\/models$/, status: 200, body: { data: [{ id: "test-model" }] } },
        { match: /\/chat\/completions$/, status: 200, body: { id: "chatcmpl-ping" } },
      ]),
    );
    expect(result.capabilities.map((r) => r.capability)).toEqual(["llm", "scorer"]);
    expect(result.capabilities.every((r) => r.status === "validated")).toBe(true);
    expect(result.credentialStatus).toBe("valid");
  });

  it("persists the post-probe status: valid, invalid, or untouched when all skipped", async () => {
    const saved: Array<{ status: "valid" | "invalid"; disabled: boolean }> = [];
    const save = async (
      _configurationId: string,
      credentialStatus: "valid" | "invalid",
      disable: boolean,
    ) => {
      saved.push({ status: credentialStatus, disabled: disable });
    };

    // All validated → stored "valid".
    await runProbe(configRow(), jsonFetch([
      { match: /\/models$/, status: 200, body: { data: [{ id: "test-model" }] } },
      { match: /\/chat\/completions$/, status: 200, body: { id: "ping" } },
    ]), { save });
    expect(saved).toEqual([{ status: "valid", disabled: false }]);

    // A failure → stored "invalid".
    await runProbe(configRow(), jsonFetch([
      { match: /\/models$/, status: 401, body: {} },
    ]), { save });
    expect(saved).toEqual([
      { status: "valid", disabled: false },
      { status: "invalid", disabled: true },
    ]);

    // All skipped (preset with no registered probe wire) → no status write.
    await runProbe(
      configRow({ providerType: "preset", providerName: "does-not-exist", baseUrl: null }),
      jsonFetch([]),
      { save },
    );
    expect(saved).toEqual([
      { status: "valid", disabled: false },
      { status: "invalid", disabled: true },
    ]);
  });

  it("sends only synthetic ping content — never real interview material", async () => {
    const seenBodies: Array<{ url: string; method: string; body: string | null }> = [];
    const captureFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = init?.body ?? null;
      seenBodies.push({ url, method: init?.method ?? "GET", body: body === null ? null : String(body) });
      const route = /\/models$/.test(url)
        ? { status: 200, body: { data: [{ id: "test-model" }] } }
        : { status: 200, body: { id: "ping" } };
      return new Response(JSON.stringify(route.body), { status: route.status });
    }) as typeof fetch;

    await runProbe(configRow(), captureFetch);

    const models = seenBodies.find((call) => /\/models$/.test(call.url))!;
    expect(models.method).toBe("GET");
    expect(models.body).toBeNull();

    const ping = seenBodies.find((call) => /\/chat\/completions$/.test(call.url))!;
    const parsed = JSON.parse(ping.body!) as { messages: Array<{ role: string; content: string }>; max_tokens: number };
    expect(parsed.messages).toEqual([{ role: "user", content: "ping" }]);
    expect(parsed.max_tokens).toBe(1);
  });

  it("classifies a rate-limit rejection as rate_limited, not a provider failure", async () => {
    const result = await runProbe(configRow(), jsonFetch([
      { match: /\/models$/, status: 429, body: { error: { message: "Rate limit reached" } } },
    ]));
    expect(result.capabilities[0]).toMatchObject({
      status: "failed",
      errorCode: "rate_limited",
      endpointReachable: true,
      credentialValid: true, // 429 is not a credential rejection
    });
    expect(result.credentialStatus).toBe("invalid");
  });

  it("classifies a provider server error distinctly from client-side failures", async () => {
    const result = await runProbe(configRow(), jsonFetch([
      { match: /\/models$/, status: 200, body: { data: [{ id: "test-model" }] } },
      { match: /\/chat\/completions$/, status: 500, body: { error: { message: "Internal server error" } } },
    ]));
    expect(result.capabilities[0]).toMatchObject({
      status: "failed",
      errorCode: "provider_error",
      endpointReachable: true,
      // The key reached the provider's processing; the failure is the server's.
      credentialValid: true,
    });
    expect(result.credentialStatus).toBe("invalid");
  });

  it("probes the TTS capability against the speech endpoint, not the chat endpoint", async () => {
    const seen: string[] = [];
    const captureFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push(`${init?.method ?? "GET"} ${url}`);
      const body = /\/audio\/speech$/.test(url) ? new Uint8Array([1, 2, 3]) : { data: /\/models$/.test(url) ? [{ id: "tts-1" }] : { id: "ping" } };
      return new Response(JSON.stringify(body ?? {}), { status: 200 });
    }) as typeof fetch;

    const result = await runProbe(
      configRow({ capabilitiesJson: { tts: { modelId: "tts-1" } } }),
      captureFetch,
    );

    expect(seen.some((call) => /\/audio\/speech$/.test(call))).toBe(true);
    expect(seen.some((call) => /\/chat\/completions$/.test(call))).toBe(false);
    expect(result.capabilities[0]).toMatchObject({ capability: "tts", status: "validated" });
  });

  it("probes the ASR capability with a multipart audio ping against the transcription endpoint", async () => {
    let transcriptionForm: FormData | null = null;
    const captureFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (/\/audio\/transcriptions$/.test(url)) {
        transcriptionForm = init?.body instanceof FormData ? init.body : null;
        return new Response(JSON.stringify({ text: "ping" }), { status: 200 });
      }
      return new Response(JSON.stringify(/\/models$/.test(url) ? { data: [{ id: "whisper-1" }] } : { id: "ping" }), { status: 200 });
    }) as typeof fetch;

    const result = await runProbe(
      configRow({ capabilitiesJson: { asr: { modelId: "whisper-1" } } }),
      captureFetch,
    );

    expect(transcriptionForm).toBeInstanceOf(FormData);
    expect(transcriptionForm!.get("model")).toBe("whisper-1"); // the exact selected model
    const file = transcriptionForm!.get("file") as File | null;
    expect(file).toBeInstanceOf(File);
    expect(file!.type).toBe("audio/wav");
    const wavHead = Buffer.from(await file!.arrayBuffer()).subarray(0, 4).toString("ascii");
    expect(wavHead).toBe("RIFF"); // a real, synthesised audio ping — no real content
    expect(result.capabilities[0]).toMatchObject({ capability: "asr", status: "validated" });
    expect(result.credentialStatus).toBe("valid");
  });

  it("probes the fish-audio preset on its native streaming TTS WebSocket with the exact model header", async () => {
    // Documented successful completion: a MessagePack `finish` with reason
    // "stop" (an error reason must NOT validate the streaming wire).
    const { factory, sockets } = makeSocketFactory({
      serverFrames: [
        encodeMsgpack({ event: "start" }), // informational: must not validate
        encodeMsgpack({ event: "finish", reason: "stop" }),
      ],
    });
    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "fish-audio",
        baseUrl: null,
        capabilitiesJson: { tts: { modelId: "s3-pro-free", voiceId: "9a9cf47702da476aa4629e2506d4a857" } },
      }),
      jsonFetch([]), // streaming probe must not touch any HTTP wire
      { socketFactory: factory },
    );

    // Exactly one WSS connection: the native live-TTS wire. No HTTP model
    // list or batch POST (fish-audio has no OpenAI-shaped model list).
    expect(sockets).toHaveLength(1);
    const socket = sockets[0]!;
    expect(socket.url).toBe("wss://api.fish.audio/v1/tts/live");
    expect(socket.headers?.authorization).toBe("Bearer sk-plaintext-secret");
    // The exact configured model id must travel in the connection header:
    // Fish silently serves the PAID s2.1-pro when the header is omitted.
    expect(socket.headers?.model).toBe("s3-pro-free");
    const frames = socket.sent.map((bytes) => decodeMsgpack(bytes as Uint8Array));
    // Fish only synthesises after text + flush, so the probe mirrors the
    // runtime wire instead of sending one lone `start` frame (which never
    // produced a server frame and timed out on the free tier).
    expect(frames.map((frame) => frame?.event)).toEqual(["start", "text", "flush"]);
    expect(frames[0]?.request).toMatchObject({ text: "" });
    // The saved voice travels as `reference_id`, exactly like the runtime
    // wire, so an unknown/deleted voice fails this test instead of validating
    // a configuration the interview cannot use.
    expect(frames[0]?.request).toMatchObject({
      reference_id: "9a9cf47702da476aa4629e2506d4a857",
    });
    expect(frames[1]).toMatchObject({ event: "text", text: "ping" });
    // A probe must not ask the provider to finish a whole sentence.
    expect(frames.some((frame) => frame?.event === "stop")).toBe(false);
    expect(socket.readyState).toBe(3); // connection closed after the probe
    expect(result.capabilities[0]).toMatchObject({
      capability: "tts",
      status: "validated",
      endpointReachable: true,
      credentialValid: true,
      modelsDiscovered: null,
      selectedModelAccepted: null,
    });
    expect(result.credentialStatus).toBe("valid");
  });

  it("probes Fish Audio realtime transcription over WebSocket and closes the session", async () => {
    const { factory, sockets } = makeSocketFactory({
      // Only the documented `session_started` acknowledgement validates.
      serverFrames: [
        encodeMsgpack({ type: "draft", seq: 0 }), // informational: must not validate
        encodeMsgpack({ type: "session_started", seq: 1, session_id: "s_test" }),
      ],
    });
    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "fish-audio",
        baseUrl: null,
        capabilitiesJson: { asr: { modelId: "transcribe-stream-1" } },
      }),
      jsonFetch([]), // no HTTP wire when the socket works
      { socketFactory: factory },
    );

    expect(sockets).toHaveLength(1);
    const socket = sockets[0]!;
    expect(socket.url).toBe("wss://api.fish.audio/v1/asr/realtime");
    expect(socket.headers?.authorization).toBe("Bearer sk-plaintext-secret");
    expect(socket.headers?.model).toBe("transcribe-stream-1");
    const frame = Buffer.from(socket.sent[0] as Uint8Array).toString("utf8");
    expect(frame).toContain("config");
    expect(frame).toContain("pcm_s16le");
    expect(socket.readyState).toBe(3); // connection closed after the probe
    expect(result.capabilities[0]).toMatchObject({ status: "validated", endpointReachable: true });
  });

  it("falls back to the native HTTP TTS wire only when the Fish WebSocket probe fails", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response(new Uint8Array([0xff, 0xfb]), { status: 200 });
    }) as typeof fetch;

    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "fish-audio",
        baseUrl: null,
        capabilitiesJson: { tts: { modelId: "s3-pro-free" } },
      }),
      fetchImpl,
      { socketFactory: makeSocketFactory({ failWith: "socket unavailable" }).factory },
    );

    expect(seen).toEqual(["https://api.fish.audio/v1/tts"]);
    expect(result.capabilities[0]).toMatchObject({ status: "validated" });
    expect(result.capabilities[0]!.detail).toMatch(/HTTP fallback/);
  });

  it("falls back to the native HTTP ASR wire only when Fish realtime WebSocket fails", async () => {
    const seen: Array<{ url: string; headers: Headers }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), headers: new Headers(init?.headers ?? undefined) });
      return new Response(JSON.stringify({ text: "ping" }), { status: 200 });
    }) as typeof fetch;

    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "fish-audio",
        baseUrl: null,
        capabilitiesJson: { asr: { modelId: "transcribe-stream-1" } },
      }),
      fetchImpl,
      { socketFactory: makeSocketFactory({ failWith: "socket unavailable" }).factory },
    );

    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://api.fish.audio/v1/asr");
    expect(seen[0]!.headers.get("model")).toBe("transcribe-stream-1");
    expect(result.capabilities[0]).toMatchObject({ status: "validated" });
    expect(result.capabilities[0]!.detail).toMatch(/HTTP fallback/);
  });

  it("does not validate a Fish TTS finish frame whose reason is error", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response(new Uint8Array([0xff, 0xfb]), { status: 200 });
    }) as typeof fetch;
    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "fish-audio",
        baseUrl: null,
        capabilitiesJson: { tts: { modelId: "s3-pro-free" } },
      }),
      fetchImpl,
      {
        socketFactory: makeSocketFactory({
          serverFrame: encodeMsgpack({ event: "finish", reason: "error" }),
        }).factory,
      },
    );

    // The failed streaming wire must not count as validated; the documented
    // HTTP wire is the fallback and says so in the detail.
    expect(seen).toEqual(["https://api.fish.audio/v1/tts"]);
    expect(result.capabilities[0]).toMatchObject({ status: "validated" });
    expect(result.capabilities[0]!.detail).toMatch(/HTTP fallback/);
  });

  it("does not validate a Fish ASR error frame as session_started", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ text: "ping" }), { status: 200 });
    }) as typeof fetch;

    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "fish-audio",
        baseUrl: null,
        capabilitiesJson: { asr: { modelId: "transcribe-stream-1" } },
      }),
      fetchImpl,
      {
        socketFactory: makeSocketFactory({
          serverFrames: [
            encodeMsgpack({ type: "draft", seq: 0 }),
            encodeMsgpack({ type: "error", error_type: "invalid_config", seq: 1 }),
          ],
        }).factory,
      },
    );

    expect(seen).toEqual(["https://api.fish.audio/v1/asr"]);
    expect(result.capabilities[0]).toMatchObject({ status: "validated" });
    expect(result.capabilities[0]!.detail).toMatch(/HTTP fallback/);
  });

  it("probes ElevenLabs realtime Scribe over WebSocket and closes the session", async () => {
    const { factory, sockets } = makeSocketFactory({
      serverFrame: { message_type: "session_started" },
    });
    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "elevenlabs",
        baseUrl: null,
        capabilitiesJson: { asr: { modelId: "scribe_v2_realtime" } },
      }),
      // ElevenLabs now lists models at GET /v1/models before the WS ping.
      jsonFetch([
        { match: /\/v1\/models$/, status: 200, body: [{ model_id: "scribe_v2_realtime" }] },
      ]),
      { socketFactory: factory },
    );

    expect(sockets).toHaveLength(1);
    const socket = sockets[0]!;
    expect(socket.url).toBe(
      "wss://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v2_realtime",
    );
    expect(socket.headers?.["xi-api-key"]).toBe("sk-plaintext-secret");
    expect(socket.readyState).toBe(3); // closed after the probe
    expect(result.capabilities[0]).toMatchObject({ status: "validated", endpointReachable: true });
  });

  it("probes a custom row on api.elevenlabs.io on the native TTS wire, matching runtime dispatch", async () => {
    const seen: Array<{ url: string; headers: Headers; body: string | null }> = [];
    const captureFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push({
        url,
        headers: new Headers(init?.headers ?? undefined),
        body: typeof init?.body === "string" ? init.body : null,
      });
      if (/\/v1\/models$/.test(url)) {
        return new Response(JSON.stringify([{ model_id: "eleven_v4" }]), { status: 200 });
      }
      if (/\/v1\/text-to-speech\/JBFqnCBsd6RMkjVDRZzb$/.test(url)) {
        return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const result = await runProbe(
      configRow({
        providerType: "custom",
        providerName: "relay",
        baseUrl: "https://api.elevenlabs.io",
        capabilitiesJson: { tts: { modelId: "eleven_v4" } },
      }),
      captureFetch,
    );

    // The canonical host — not the row name — selects the native wires, just
    // as in the runtime TTS adapter: native model list, then native TTS ping.
    expect(seen).toHaveLength(2);
    expect(seen[1]!.url).toBe("https://api.elevenlabs.io/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb");
    expect(seen[1]!.headers.get("xi-api-key")).toBe("sk-plaintext-secret");
    expect(seen[1]!.headers.get("authorization")).toBeNull();
    expect(JSON.parse(seen[1]!.body!)).toMatchObject({ text: "ping", model_id: "eleven_v4" });
    expect(result.capabilities[0]).toMatchObject({
      capability: "tts",
      status: "validated",
      modelsDiscovered: ["eleven_v4"],
      selectedModelAccepted: true,
    });
  });

  it("probes a custom row pointing at fish.audio on the native streaming wire, matching the runtime", async () => {
    const { factory, sockets } = makeSocketFactory({
      serverFrame: encodeMsgpack({ event: "finish", reason: "stop" }),
    });
    const result = await runProbe(
      configRow({
        providerType: "custom",
        providerName: "fish-byok",
        baseUrl: "https://api.fish.audio",
        capabilitiesJson: { tts: { modelId: "s3-pro-free" } },
      }),
      jsonFetch([]), // no HTTP wire for a fish-shaped row
      { socketFactory: factory },
    );

    // A fish-shaped custom row uses the same live WSS wire as the preset.
    expect(sockets).toHaveLength(1);
    const socket = sockets[0]!;
    expect(socket.url).toBe("wss://api.fish.audio/v1/tts/live");
    expect(socket.headers?.model).toBe("s3-pro-free");
    expect(socket.readyState).toBe(3);
    expect(result.capabilities[0]).toMatchObject({ status: "validated" });
    expect(result.credentialStatus).toBe("valid");
  });

  it("probes a custom row on a non-fish host with the OpenAI-shaped TTS wire", async () => {
    const seen: string[] = [];
    const captureFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push(url);
      const body = /\/audio\/speech$/.test(url)
        ? new Uint8Array([1, 2, 3])
        : { data: /\/models$/.test(url) ? [{ id: "tts-1" }] : { id: "ping" } };
      return new Response(JSON.stringify(body ?? {}), { status: 200 });
    }) as typeof fetch;

    const result = await runProbe(
      configRow({ baseUrl: "https://tts.example.com/v1", capabilitiesJson: { tts: { modelId: "tts-1" } } }),
      captureFetch,
    );

    expect(seen).toContain("https://tts.example.com/v1/audio/speech");
    expect(seen.some((url) => /\/v1\/tts$/.test(url))).toBe(false);
    expect(result.capabilities[0]).toMatchObject({ status: "validated" });
  });

  it("probes a custom row on api.elevenlabs.io on the native TTS wire, matching runtime dispatch", async () => {
    const seen: Array<{ url: string; headers: Headers; body: string | null }> = [];
    const captureFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push({
        url,
        headers: new Headers(init?.headers ?? undefined),
        body: typeof init?.body === "string" ? init.body : null,
      });
      if (/\/v1\/models$/.test(url)) {
        return new Response(JSON.stringify([{ model_id: "eleven_v4" }]), { status: 200 });
      }
      if (/\/v1\/text-to-speech\/JBFqnCBsd6RMkjVDRZzb$/.test(url)) {
        return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const result = await runProbe(
      configRow({
        providerType: "custom",
        providerName: "relay",
        baseUrl: "https://api.elevenlabs.io",
        capabilitiesJson: { tts: { modelId: "eleven_v4" } },
      }),
      captureFetch,
    );

    // The canonical host — not the row name — selects the native wires, just
    // as in the runtime TTS adapter: GET /v1/models then the native TTS ping.
    expect(seen).toHaveLength(2);
    expect(seen[0]!.url).toBe("https://api.elevenlabs.io/v1/models");
    const ping = seen[1]!;
    expect(ping.url).toBe("https://api.elevenlabs.io/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb");
    expect(ping.headers.get("xi-api-key")).toBe("sk-plaintext-secret");
    expect(ping.headers.get("authorization")).toBeNull();
    expect(JSON.parse(ping.body!)).toMatchObject({ text: "ping", model_id: "eleven_v4" });
    expect(result.capabilities[0]).toMatchObject({
      capability: "tts",
      status: "validated",
      modelsDiscovered: ["eleven_v4"],
      selectedModelAccepted: true,
    });
  });

  it("probes a custom row on api.anthropic.com on the native Messages wire", async () => {
    const seen: Array<{ url: string; headers: Headers }> = [];
    const captureFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push({ url, headers: new Headers(init?.headers ?? undefined) });
      if (/\/models$/.test(url)) {
        return new Response(JSON.stringify({ error: { message: "Not found" } }), { status: 404 });
      }
      if (/\/v1\/messages$/.test(url)) {
        return new Response(JSON.stringify({ id: "msg_ping" }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const result = await runProbe(
      configRow({
        providerType: "custom",
        providerName: "relay",
        baseUrl: "https://api.anthropic.com",
        capabilitiesJson: { llm: { modelId: "claude-opus-5-5" } },
      }),
      captureFetch,
    );

    expect(seen.map((call) => call.url)).toEqual([
      "https://api.anthropic.com/models",
      "https://api.anthropic.com/v1/messages",
    ]);
    const ping = seen[1]!;
    expect(ping.headers.get("x-api-key")).toBe("sk-plaintext-secret");
    expect(ping.headers.get("authorization")).toBeNull();
    expect(ping.headers.get("anthropic-version")).toBe("2023-06-01");
    expect(result.capabilities[0]).toMatchObject({ capability: "llm", status: "validated" });
  });

  it("classifies a payment-required rejection (402) in the quota family, not as an auth failure", async () => {
    const result = await runProbe(configRow(), jsonFetch([
      { match: /\/models$/, status: 200, body: { data: [{ id: "test-model" }] } },
      { match: /\/chat\/completions$/, status: 402, body: { error: { message: "Insufficient credit" } } },
    ]));
    expect(result.capabilities[0]).toMatchObject({
      status: "failed",
      errorCode: "rate_limited",
      endpointReachable: true,
      // The key authenticated; the account merely lacks credit/quota.
      credentialValid: true,
    });
    expect(result.capabilities[0]!.detail).toMatch(/credit|payment/i);
    expect(result.credentialStatus).toBe("invalid");
  });

  it("classifies a fish-audio credit rejection on its streaming wire in the quota family", async () => {
    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "fish-audio",
        baseUrl: null,
        capabilitiesJson: { tts: { modelId: "s3-pro-free" } },
      }),
      // WS failure now falls back to the native HTTP TTS wire; the 402 is
      // returned there after the socket path is unavailable.
      jsonFetch([{ match: /\/v1\/tts$/, status: 402, body: { message: "No credit" } }]),
      { socketFactory: makeSocketFactory({ failWith: "socket refused" }).factory },
    );
    expect(result.capabilities[0]).toMatchObject({
      capability: "tts",
      status: "failed",
      errorCode: "rate_limited",
      endpointReachable: true,
      // The key authenticated; the account merely lacks credit/quota.
      credentialValid: true,
    });
    expect(result.capabilities[0]!.detail).toMatch(/credit|payment/i);
    expect(result.credentialStatus).toBe("invalid");
  });

  it("probes the google preset ASR on the native interactions wire (x-goog-api-key, models/ shape)", async () => {
    const seen: Array<{ url: string; headers: Headers; body: string | null }> = [];
    const captureFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push({
        url,
        headers: new Headers(init?.headers ?? undefined),
        body: typeof init?.body === "string" ? init.body : null,
      });
      if (/\/v1beta\/interactions$/.test(url)) {
        return new Response(JSON.stringify({ output_text: "ping" }), { status: 200 });
      }
      if (/\/v1beta\/models$/.test(url)) {
        return new Response(JSON.stringify({ models: [{ name: "models/gemini-3.5-transcribe" }] }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "google",
        baseUrl: null,
        capabilitiesJson: { asr: { modelId: "gemini-3.5-transcribe" } },
      }),
      captureFetch,
    );

    // The list call and the capability call use different credential forms on
    // the SAME base — the exact wire the runtime ASR adapter speaks.
    expect(seen.map((call) => call.url)).toEqual([
      "https://generativelanguage.googleapis.com/v1beta/models",
      "https://generativelanguage.googleapis.com/v1beta/interactions",
    ]);
    const ping = seen[1]!;
    expect(ping.headers.get("x-goog-api-key")).toBe("sk-plaintext-secret");
    expect(ping.headers.get("authorization")).toBeNull();
    const parsed = JSON.parse(ping.body!) as {
      model: string;
      input: Array<{ type: string; data: string; mime_type: string }>;
    };
    expect(parsed.model).toBe("models/gemini-3.5-transcribe");
    expect(parsed.input).toHaveLength(1);
    expect(parsed.input[0]!.mime_type).toBe("audio/wav");
    // The inline audio is the synthesised probe WAV, never real content.
    const wavHead = Buffer.from(parseBase64WavHead(parsed.input[0]!.data)).subarray(0, 4).toString("ascii");
    expect(wavHead).toBe("RIFF");
    expect(result.capabilities[0]).toMatchObject({
      capability: "asr",
      status: "validated",
      modelsDiscovered: ["gemini-3.5-transcribe"],
      selectedModelAccepted: true,
    });
    expect(result.credentialStatus).toBe("valid");
  });

  it("probes a Gemini Live transcription model over WebSocket and closes the session", async () => {
    const { factory, sockets } = makeSocketFactory({
      serverFrame: { setupComplete: {} },
    });
    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "google",
        baseUrl: null,
        capabilitiesJson: { asr: { modelId: "gemini-3.5-transcribe-live" } },
      }),
      // The model catalogue is still an HTTP call; the capability itself is WSS.
      jsonFetch([{
        match: /\/v1beta\/models$/,
        status: 200,
        body: { models: [{ name: "models/gemini-3.5-transcribe-live" }] },
      }]),
      { socketFactory: factory },
    );

    expect(sockets).toHaveLength(1);
    const socket = sockets[0]!;
    // Exact documented wire: `GenerativeService.BidiGenerateContent` (dot).
    // A slash here 404s the handshake in production even though a loose
    // `BidiGenerateContent` assertion would still pass.
    expect(socket.url).toContain(
      "GenerativeService.BidiGenerateContent?key=sk-plaintext-secret",
    );
    expect(socket.url).not.toContain("GenerativeService/BidiGenerateContent");
    const frame = socket.sent[0] as string;
    expect(frame).toContain("models/gemini-3.5-transcribe-live");
    expect(socket.readyState).toBe(3);
    expect(result.capabilities[0]).toMatchObject({ status: "validated", endpointReachable: true });
  });

  it("rejects a Gemini Live transcription setup error frame", async () => {
    const { factory } = makeSocketFactory({
      serverFrame: { error: { code: 400, message: "invalid setup" } },
    });
    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "google",
        baseUrl: null,
        capabilitiesJson: { asr: { modelId: "gemini-3.5-transcribe-live" } },
      }),
      jsonFetch([{
        match: /\/v1beta\/models$/,
        status: 200,
        body: { models: [{ name: "models/gemini-3.5-transcribe-live" }] },
      }]),
      { socketFactory: factory },
    );

    expect(result.capabilities[0]).toMatchObject({
      capability: "asr",
      status: "failed",
      endpointReachable: true,
      errorCode: "provider_error",
    });
  });

  it("probes google LLM/scorer on the OpenAI-compatible /v1beta/openai surface with Bearer auth", async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const captureFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push({ url, auth: new Headers(init?.headers ?? undefined).get("authorization") });
      if (/\/v1beta\/openai\/chat\/completions$/.test(url)) {
        return new Response(JSON.stringify({ id: "chatcmpl-ping" }), { status: 200 });
      }
      if (/\/v1beta\/models$/.test(url)) {
        return new Response(JSON.stringify({ models: [{ name: "models/gemini-3.6-flash" }] }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "google",
        baseUrl: null,
        capabilitiesJson: { llm: { modelId: "gemini-3.6-flash" }, scorer: { modelId: "gemini-3.6-flash" } },
      }),
      captureFetch,
    );

    // The model list stays on the native wire (one call per capability, the
    // probe has no cross-capability cache); the chat pings move to the
    // documented OpenAI-compatible base with Bearer auth.
    expect(seen).toEqual([
      { url: "https://generativelanguage.googleapis.com/v1beta/models", auth: null },
      { url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", auth: "Bearer sk-plaintext-secret" },
      { url: "https://generativelanguage.googleapis.com/v1beta/models", auth: null },
      { url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", auth: "Bearer sk-plaintext-secret" },
    ]);
    expect(result.capabilities.map((r) => r.capability)).toEqual(["llm", "scorer"]);
    expect(result.capabilities.every((r) => r.status === "validated")).toBe(true);
    expect(result.capabilities.every((r) => r.selectedModelAccepted === true)).toBe(true);
    expect(result.credentialStatus).toBe("valid");
  });

  it("does not append /v1beta/openai twice for a custom Google row", async () => {
    const seen: string[] = [];
    const captureFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push(url);
      if (/\/v1beta\/openai\/chat\/completions$/.test(url)) {
        return new Response(JSON.stringify({ id: "chatcmpl-ping" }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: { message: "Not found" } }), { status: 404 });
    }) as typeof fetch;

    const result = await runProbe(
      configRow({
        providerType: "custom",
        providerName: "my-google",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        capabilitiesJson: { llm: { modelId: "gemini-3.6-flash" } },
      }),
      captureFetch,
    );

    expect(seen).toEqual([
      "https://generativelanguage.googleapis.com/v1beta/models",
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    ]);
    expect(result.capabilities[0]).toMatchObject({ status: "validated" });
  });

  it("validates the google TTS preset on the native Interactions wire with a fixed voice", async () => {
    const seen: Array<{ url: string; headers: Headers; body: string | null }> = [];
    const captureFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push({
        url,
        headers: new Headers(init?.headers ?? undefined),
        body: typeof init?.body === "string" ? init.body : null,
      });
      if (/\/v1beta\/interactions$/.test(url)) {
        return new Response(
          JSON.stringify({
            steps: [{ type: "model_output", content: [{ type: "audio", data: Buffer.from([1, 2, 3]).toString("base64") }] }],
          }),
          { status: 200 },
        );
      }
      if (/\/v1beta\/models$/.test(url)) {
        return new Response(JSON.stringify({ models: [{ name: "models/gemini-3.8-flash-tts" }] }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "google",
        baseUrl: null,
        capabilitiesJson: { tts: { modelId: "gemini-3.8-flash-tts" } },
      }),
      captureFetch,
    );

    expect(seen.map((call) => call.url)).toEqual([
      "https://generativelanguage.googleapis.com/v1beta/models",
      "https://generativelanguage.googleapis.com/v1beta/interactions",
    ]);
    const synthesis = seen[1]!;
    expect(synthesis.headers.get("x-goog-api-key")).toBe("sk-plaintext-secret");
    const body = JSON.parse(synthesis.body!);
    expect(body.model).toBe("gemini-3.8-flash-tts");
    expect(body.generation_config).toEqual({ speech_config: [{ voice: "Kore" }] });
    expect(body.input[0].content[0].annotations).toEqual([
      { type: "speech_metadata", style: "cheerful and friendly" },
    ]);
    expect(result.capabilities[0]).toMatchObject({
      capability: "tts",
      status: "validated",
      selectedModelAccepted: true,
    });
    expect(result.credentialStatus).toBe("valid");
  });

  it("validates a custom canonical-host Google row on the same native TTS wire the runtime uses", async () => {
    // PR #14: the probe accepted this row as Google-native but the runtime
    // synthesis fell through to /audio/speech. Assert the probe side of the
    // shared selector; tts.test.ts asserts the matching runtime wire.
    const seen: Array<{ url: string; headers: Headers; body: string | null }> = [];
    const captureFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push({
        url,
        headers: new Headers(init?.headers ?? undefined),
        body: typeof init?.body === "string" ? init.body : null,
      });
      if (/\/v1beta\/interactions$/.test(url)) {
        return new Response(
          JSON.stringify({
            steps: [{ content: [{ type: "audio", data: Buffer.from([1, 2, 3]).toString("base64") }] }],
          }),
          { status: 200 },
        );
      }
      if (/\/v1beta\/models$/.test(url)) {
        return new Response(JSON.stringify({ models: [{ name: "models/gemini-3.8-flash-tts" }] }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const result = await runProbe(
      configRow({
        providerType: "custom",
        providerName: "my-google-relay",
        baseUrl: "https://generativelanguage.googleapis.com",
        capabilitiesJson: { tts: { modelId: "gemini-3.8-flash-tts" } },
      }),
      captureFetch,
    );

    expect(seen.map((call) => call.url)).toEqual([
      "https://generativelanguage.googleapis.com/v1beta/models",
      "https://generativelanguage.googleapis.com/v1beta/interactions",
    ]);
    const synthesis = seen[1]!;
    expect(synthesis.headers.get("x-goog-api-key")).toBe("sk-plaintext-secret");
    expect(synthesis.headers.get("authorization")).toBeNull();
    expect(JSON.parse(synthesis.body!)).toMatchObject({
      model: "gemini-3.8-flash-tts",
      response_format: { type: "audio" },
      generation_config: { speech_config: [{ voice: "Kore" }] },
    });
    expect(result.capabilities[0]).toMatchObject({
      capability: "tts",
      status: "validated",
      selectedModelAccepted: true,
    });
  });

  it("fails closed for an unsupported Google TTS model without contacting the provider", async () => {
    const seen: string[] = [];
    const captureFetch = (async (input: string | URL | Request) => {
      seen.push(typeof input === "string" ? input : input.toString());
      throw new Error("no fetch expected");
    }) as typeof fetch;

    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "google",
        baseUrl: null,
        capabilitiesJson: { tts: { modelId: "gemini-tts-2.5-flash-preview" } },
      }),
      captureFetch,
    );

    expect(seen).toEqual([]);
    expect(result.capabilities[0]).toMatchObject({
      capability: "tts",
      status: "failed",
      errorCode: "model_unsupported",
    });
    expect(result.credentialStatus).toBe("invalid");
  });

  it("does not validate Google TTS when the audio response has no audio step", async () => {
    const captureFetch = jsonFetch([
      { match: /\/v1beta\/models$/, status: 200, body: { models: [{ name: "models/gemini-3.8-flash-tts" }] } },
      { match: /\/v1beta\/interactions$/, status: 200, body: { steps: [{ content: [{ type: "text", text: "no audio" }] }] } },
    ]);

    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "google",
        baseUrl: null,
        capabilitiesJson: { tts: { modelId: "gemini-3.8-flash-tts" } },
      }),
      captureFetch,
    );

    expect(result.capabilities[0]).toMatchObject({
      capability: "tts",
      status: "failed",
      errorCode: "provider_error",
    });
  });

  it("bounds a stalled Google TTS audio body with fixed, privacy-safe timeout copy", async () => {
    vi.useFakeTimers();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Timeout", "TimeoutError")), ms);
      return controller.signal;
    });
    const captureFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (/\/v1beta\/models$/.test(url)) {
        return new Response(JSON.stringify({ models: [{ name: "models/gemini-3.8-flash-tts" }] }), { status: 200 });
      }
      if (/\/v1beta\/interactions$/.test(url)) {
        // Headers arrive promptly; the JSON body never settles.
        return new Response(
          new ReadableStream<Uint8Array>({ start() { /* never enqueue or close */ } }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    try {
      const settled = runProbe(
        configRow({
          providerType: "preset",
          providerName: "google",
          baseUrl: null,
          capabilitiesJson: { tts: { modelId: "gemini-3.8-flash-tts" } },
        }),
        captureFetch,
      ).then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
      await vi.advanceTimersByTimeAsync(30_000);
      const outcome = await settled;
      expect(timeoutSpy).toHaveBeenCalledWith(30_000);
      if (!outcome.ok) throw outcome.error;
      expect(outcome.value.capabilities[0]).toMatchObject({
        capability: "tts",
        status: "failed",
        errorCode: "network_unreachable",
      });
      const detail = outcome.value.capabilities[0]!.detail ?? "";
      expect(detail).toBe("The provider did not respond in time.");
      expect(detail).not.toContain("sk-plaintext-secret");
    } finally {
      vi.useRealTimers();
      timeoutSpy.mockRestore();
    }
  });

  it("probes native Gemini TTS at the origin even when a custom Base URL carries the compatibility path", async () => {
    const seen: string[] = [];
    const captureFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push(url);
      if (/\/v1beta\/models$/.test(url)) {
        return new Response(
          JSON.stringify({ models: [{ name: "models/gemini-3.8-flash-tts" }] }),
          { status: 200 },
        );
      }
      if (/\/v1beta\/interactions$/.test(url)) {
        return new Response(
          JSON.stringify({
            steps: [{ content: [{ type: "audio", data: Buffer.from([1, 2, 3]).toString("base64") }] }],
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const result = await runProbe(
      configRow({
        providerType: "custom",
        providerName: "my-google-relay",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        capabilitiesJson: { tts: { modelId: "gemini-3.8-flash-tts" } },
      }),
      captureFetch,
    );

    expect(seen).toEqual([
      "https://generativelanguage.googleapis.com/v1beta/models",
      "https://generativelanguage.googleapis.com/v1beta/interactions",
    ]);
    expect(result.capabilities[0]).toMatchObject({ capability: "tts", status: "validated" });
  });

  it("probes the anthropic preset on the native Messages wire (x-api-key + anthropic-version)", async () => {
    const seen: Array<{ url: string; headers: Headers; body: string | null }> = [];
    const captureFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push({
        url,
        headers: new Headers(init?.headers ?? undefined),
        body: typeof init?.body === "string" ? init.body : null,
      });
      if (/\/models$/.test(url)) {
        // Anthropic has no model-list endpoint: 404 is "when supported".
        return new Response(JSON.stringify({ error: { type: "not_found_error" } }), { status: 404 });
      }
      if (/\/v1\/messages$/.test(url)) {
        return new Response(JSON.stringify({ id: "msg_ping", type: "message" }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "anthropic",
        baseUrl: null,
        capabilitiesJson: { llm: { modelId: "claude-opus-5-5" }, scorer: { modelId: "claude-opus-5-5" } },
      }),
      captureFetch,
    );

    // llm and scorer each run their own list + ping (no cross-capability
    // cache); the list is absent (404 → "when supported"), the ping is on the
    // native Messages wire with x-api-key + anthropic-version.
    expect(seen.map((call) => call.url)).toEqual([
      "https://api.anthropic.com/models",
      "https://api.anthropic.com/v1/messages",
      "https://api.anthropic.com/models",
      "https://api.anthropic.com/v1/messages",
    ]);
    const ping = seen[1]!;
    expect(ping.headers.get("x-api-key")).toBe("sk-plaintext-secret");
    expect(ping.headers.get("authorization")).toBeNull();
    expect(ping.headers.get("anthropic-version")).toBe("2023-06-01");
    const parsed = JSON.parse(ping.body!) as {
      model: string;
      max_tokens: number;
      messages: Array<{ role: string; content: string }>;
    };
    expect(parsed).toEqual({
      model: "claude-opus-5-5",
      max_tokens: 1,
      messages: [{ role: "user", content: "ping" }],
    });
    // No list endpoint → modelsDiscovered stays null and the claim does not
    // overclaim, while the row still validates end to end.
    expect(result.capabilities.every((r) => r.status === "validated")).toBe(true);
    expect(result.capabilities.every((r) => r.modelsDiscovered === null)).toBe(true);
    expect(result.capabilities.every((r) => r.selectedModelAccepted === null)).toBe(true);
    expect(result.credentialStatus).toBe("valid");
  });

  it("maps anthropic error statuses into the probe taxonomy (401 auth, 404 model, 429 rate limit)", async () => {
    const runWithStatus = (status: number, body: unknown) =>
      runProbe(
        configRow({
          providerType: "preset",
          providerName: "anthropic",
          baseUrl: null,
          capabilitiesJson: { llm: { modelId: "claude-opus-5-5" } },
        }),
        jsonFetch([
          { match: /\/models$/, status: 404, body: {} },
          { match: /\/v1\/messages$/, status, body },
        ]),
      );

    const auth = await runWithStatus(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } });
    expect(auth.capabilities[0]).toMatchObject({ status: "failed", errorCode: "authentication_failed", credentialValid: false });
    expect(JSON.stringify(auth)).not.toContain("sk-plaintext-secret");

    const missing = await runWithStatus(404, { type: "error", error: { type: "not_found_error", message: "model:claude-nope" } });
    // Anthropic's /v1/messages endpoint always exists — a 404 there is an
    // unknown model, mapped to model_unsupported (not endpoint_not_found).
    expect(missing.capabilities[0]).toMatchObject({ status: "failed", errorCode: "model_unsupported", credentialValid: true });

    const throttled = await runWithStatus(429, { type: "error", error: { type: "rate_limit_error", message: "over" } });
    expect(throttled.capabilities[0]).toMatchObject({ status: "failed", errorCode: "rate_limited", credentialValid: true });

    for (const result of [auth, missing, throttled]) {
      expect(result.credentialStatus).toBe("invalid");
    }
  });

  it("probes the elevenlabs preset TTS on the native /v1/text-to-speech/{voice_id} wire (xi-api-key)", async () => {
    const seen: Array<{ url: string; headers: Headers; body: string | null }> = [];
    const captureFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push({
        url,
        headers: new Headers(init?.headers ?? undefined),
        body: typeof init?.body === "string" ? init.body : null,
      });
      if (/\/v1\/models$/.test(url)) {
        return new Response(JSON.stringify([{ model_id: "eleven_v4" }]), { status: 200 });
      }
      if (/\/v1\/text-to-speech\/JBFqnCBsd6RMkjVDRZzb$/.test(url)) {
        return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), { status: 200 }); // audio bytes
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "elevenlabs",
        baseUrl: null,
        capabilitiesJson: { tts: { modelId: "eleven_v4" } },
      }),
      captureFetch,
    );

    // Native model list (ElevenLabs GET /v1/models), then the native TTS wire:
    // documented voice ID in the path, xi-api-key credential, no OpenAI-shaped
    // endpoint. The exact model ID stays in the body and is checked against
    // the discovered catalogue.
    expect(seen).toHaveLength(2);
    const ping = seen[1]!;
    expect(ping.url).toBe("https://api.elevenlabs.io/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb");
    expect(ping.headers.get("xi-api-key")).toBe("sk-plaintext-secret");
    expect(ping.headers.get("authorization")).toBeNull();
    expect(JSON.parse(ping.body!)).toMatchObject({ text: "ping", model_id: "eleven_v4" });
    expect(result.capabilities[0]).toMatchObject({
      capability: "tts",
      status: "validated",
      modelsDiscovered: ["eleven_v4"],
      selectedModelAccepted: true,
    });
    expect(result.credentialStatus).toBe("valid");
  });

  it("probes the elevenlabs preset ASR on the native /v1/speech-to-text wire with the synthesised WAV", async () => {
    let sttForm: FormData | null = null;
    const captureFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (/\/v1\/models$/.test(url)) {
        return new Response(JSON.stringify([{ model_id: "scribe_v2" }]), { status: 200 });
      }
      if (/\/v1\/speech-to-text$/.test(url)) {
        sttForm = init?.body instanceof FormData ? init.body : null;
        return new Response(JSON.stringify({ text: "ping" }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "elevenlabs",
        baseUrl: null,
        capabilitiesJson: { asr: { modelId: "scribe_v2" } },
      }),
      captureFetch,
    );

    expect(sttForm).toBeInstanceOf(FormData);
    expect(sttForm!.get("model_id")).toBe("scribe_v2"); // exact selected model
    // ElevenLabs Scribe's documented multipart field is `file`, not `audio`.
    const file = sttForm!.get("file") as File | null;
    expect(file).toBeInstanceOf(File);
    const wav = Buffer.from(await file!.arrayBuffer());
    expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    // The synthetic clip must clear ElevenLabs' 100 ms minimum duration.
    const sampleRate = wav.readUInt32LE(24);
    const dataLength = wav.readUInt32LE(40);
    expect(dataLength / sampleRate).toBeGreaterThanOrEqual(0.1);
    expect(result.capabilities[0]).toMatchObject({
      capability: "asr",
      status: "validated",
      modelsDiscovered: ["scribe_v2"],
      selectedModelAccepted: true,
    });
    expect(result.credentialStatus).toBe("valid");
  });

  it("validates the openai TTS preset on the OpenAI-compatible /audio/speech wire", async () => {
    const seen: Array<{ url: string; body: string | null }> = [];
    const captureFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push({ url, body: typeof init?.body === "string" ? init.body : null });
      const body = /\/audio\/speech$/.test(url)
        ? new Uint8Array([1, 2, 3])
        : { data: /\/models$/.test(url) ? [{ id: "gpt-4o-mini-tts" }] : { id: "ping" } };
      return new Response(JSON.stringify(body ?? {}), { status: 200 });
    }) as typeof fetch;

    const result = await runProbe(
      configRow({
        providerType: "preset",
        providerName: "openai",
        baseUrl: null,
        capabilitiesJson: { tts: { modelId: "gpt-4o-mini-tts" } },
      }),
      captureFetch,
    );

    expect(seen.map((call) => call.url)).toEqual([
      "https://api.openai.com/v1/models",
      "https://api.openai.com/v1/audio/speech",
    ]);
    // The exact configured TTS model id rides the OpenAI-shaped body.
    const speech = seen.find((call) => /\/audio\/speech$/.test(call.url))!;
    expect(JSON.parse(speech.body!)).toMatchObject({ model: "gpt-4o-mini-tts", input: "ping" });
    expect(result.capabilities[0]).toMatchObject({
      capability: "tts",
      status: "validated",
      selectedModelAccepted: true,
    });
    expect(result.credentialStatus).toBe("valid");
  });
});

function parseBase64WavHead(base64: string): ArrayBuffer {
  const binary = Buffer.from(base64, "base64");
  return binary.buffer.slice(binary.byteOffset, binary.byteOffset + binary.byteLength) as ArrayBuffer;
}

describe("discoverProviderModels (FR-PROVIDER-009)", () => {
  it("returns the provider's model list when the provider exposes one", async () => {
    const result = await discoverProviderModels(USER_ID, CONFIG_ID, {
      load: async () => configRow(),
      fetchImpl: jsonFetch([
        { match: /\/models$/, status: 200, body: { data: [{ id: "gpt-4o" }, { id: "gpt-4o-mini" }] } },
      ]),
      cache: new Map(),
    });
    expect(result).toMatchObject({ ok: true, models: ["gpt-4o", "gpt-4o-mini"], source: "provider" });
  });

  it("serves repeated discovery from the in-memory cache until the TTL expires", async () => {
    let fetchCount = 0;
    let clock = 0;
    const fetchImpl = (async () => {
      fetchCount++;
      return new Response(JSON.stringify({ data: [{ id: "gpt-4o" }] }), { status: 200 });
    }) as typeof fetch;
    const deps = {
      load: async () => configRow(),
      fetchImpl,
      cache: new Map(), // fresh cache per test: no cross-test leakage
      now: () => clock,
    };

    await discoverProviderModels(USER_ID, CONFIG_ID, deps);
    const second = await discoverProviderModels(USER_ID, CONFIG_ID, deps);
    expect(second).toMatchObject({ ok: true, models: ["gpt-4o"], source: "cache" });
    expect(fetchCount).toBe(1);

    clock = 61_000; // 61 s later, in ms: past the 60 s TTL → refetch
    const third = await discoverProviderModels(USER_ID, CONFIG_ID, deps);
    expect(third).toMatchObject({ source: "provider" });
    expect(fetchCount).toBe(2);
  });

  it("treats a missing model-list endpoint as models:null, not a failure", async () => {
    const result = await discoverProviderModels(USER_ID, CONFIG_ID, {
      load: async () => configRow(),
      fetchImpl: jsonFetch([{ match: /\/models$/, status: 404, body: {} }]),
      cache: new Map(),
    });
    expect(result).toMatchObject({ ok: true, models: null, source: "provider" });
  });

  it("classifies a network failure during discovery as a taxonomy error, not a crash", async () => {
    const result = await discoverProviderModels(USER_ID, CONFIG_ID, {
      load: async () => configRow(),
      fetchImpl: (async () => {
        throw new Error("getaddrinfo ENOTFOUND api.example.com");
      }) as typeof fetch,
      cache: new Map(),
    });
    expect(result).toMatchObject({ ok: false, errorCode: "network_unreachable" });
  });

  it("bounds a stalled model-discovery body with fixed, privacy-safe timeout copy", async () => {
    vi.useFakeTimers();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Timeout", "TimeoutError")), ms);
      return controller.signal;
    });
    // Headers arrive promptly; the JSON body never settles. The deadline must
    // cover body consumption, not just the fetch headers (PR #14 review).
    const fetchImpl = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({ start() { /* never enqueue or close */ } }),
        { status: 200 },
      )) as typeof fetch;

    try {
      const settled = discoverProviderModels(USER_ID, CONFIG_ID, {
        load: async () => configRow(),
        fetchImpl,
        cache: new Map(),
      }).then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
      await vi.advanceTimersByTimeAsync(30_000);
      const outcome = await settled;
      expect(timeoutSpy).toHaveBeenCalledWith(30_000);
      if (!outcome.ok) throw outcome.error;
      expect(outcome.value).toMatchObject({
        ok: false,
        errorCode: "network_unreachable",
        detail: "The provider did not respond in time.",
      });
      expect(JSON.stringify(outcome.value)).not.toContain("sk-plaintext-secret");
    } finally {
      vi.useRealTimers();
      timeoutSpy.mockRestore();
    }
  });

  it("resolves a preset row's registry Base URL so preset rows are discoverable", async () => {
    const seenUrls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      seenUrls.push(typeof input === "string" ? input : input.toString());
      return new Response(JSON.stringify({ data: [{ id: "gpt-4o" }] }), { status: 200 });
    }) as typeof fetch;

    const result = await discoverProviderModels(USER_ID, CONFIG_ID, {
      load: async () => configRow({ providerType: "preset", providerName: "openai", baseUrl: null }),
      fetchImpl,
      cache: new Map(),
    });

    expect(seenUrls).toEqual(["https://api.openai.com/v1/models"]);
    expect(result).toMatchObject({ ok: true, models: ["gpt-4o"], source: "provider" });
  });

  it("reports fish-audio's missing OpenAI-shaped model list as models:null via its registry Base URL", async () => {
    const seenUrls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      seenUrls.push(typeof input === "string" ? input : input.toString());
      return new Response(JSON.stringify({ error: { message: "Not found" } }), { status: 404 });
    }) as typeof fetch;

    const result = await discoverProviderModels(USER_ID, CONFIG_ID, {
      load: async () => configRow({ providerType: "preset", providerName: "fish-audio", baseUrl: null }),
      fetchImpl,
      cache: new Map(),
    });

    expect(seenUrls).toEqual(["https://api.fish.audio/models"]);
    expect(result).toMatchObject({ ok: true, models: null, source: "provider" });
  });

  it("lists a stored google row through Google's native list wire (x-goog-api-key, models/ prefix stripped)", async () => {
    const seenUrls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      seenUrls.push(typeof input === "string" ? input : input.toString());
      return new Response(JSON.stringify({ models: [{ name: "models/gemini-3.6-flash" }] }), { status: 200 });
    }) as typeof fetch;

    const result = await discoverProviderModels(USER_ID, CONFIG_ID, {
      load: async () => configRow({ providerType: "preset", providerName: "google", baseUrl: null }),
      fetchImpl,
      cache: new Map(),
    });
    expect(seenUrls).toEqual(["https://generativelanguage.googleapis.com/v1beta/models"]);
    expect(result).toMatchObject({ ok: true, models: ["gemini-3.6-flash"], source: "provider" });
  });
});

describe("elevenLabsFrameVerdict (Scribe)", () => {
  it("accepts only the decisive session_started frame via message_type", () => {
    expect(elevenLabsFrameVerdict(JSON.stringify({ message_type: "session_started" }))).toEqual({
      kind: "accepted",
    });
  });

  it("rejects auth and quota error frames and ignores informational frames", () => {
    expect(
      elevenLabsFrameVerdict(
        JSON.stringify({ message_type: "error", error: { type: "auth_error" } }),
      ),
    ).toMatchObject({ kind: "rejected", message: expect.stringContaining("credential") });
    expect(
      elevenLabsFrameVerdict(
        JSON.stringify({ message_type: "error", error: { type: "quota_exceeded" } }),
      ),
    ).toMatchObject({ kind: "rejected", message: expect.stringContaining("rate-limited") });
    expect(elevenLabsFrameVerdict(JSON.stringify({ message_type: "session_update" }))).toEqual({
      kind: "ignored",
    });
    expect(elevenLabsFrameVerdict(null)).toEqual({ kind: "ignored" });
    expect(elevenLabsFrameVerdict("not json")).toEqual({ kind: "ignored" });
  });

  it("maps a generic server_error to provider_error, not authentication_failed", async () => {
    const { factory } = makeSocketFactory({
      serverFrame: { message_type: "error", error: { type: "server_error" } },
    });
    const result = await probeWebSocketSession({
      url: "wss://example.test/v1/speech-to-text/realtime",
      classifyFrame: elevenLabsFrameVerdict,
      awaitServerFrame: true,
      factory,
    });
    expect(result).toMatchObject({
      ok: false,
      errorCode: "provider_error",
      endpointReachable: true,
    });
  });
});

describe("elevenLabsRealtimeFrameVerdict", () => {
  it("accepts session.created and session.updated setup acknowledgements via type", () => {
    for (const type of ["session.created", "session.updated"]) {
      expect(elevenLabsRealtimeFrameVerdict(JSON.stringify({ type, session: {} }))).toEqual({
        kind: "accepted",
      });
    }
  });

  it("rejects explicit errors, stays neutral for generic errors, and ignores informational frames", () => {
    expect(
      elevenLabsRealtimeFrameVerdict(JSON.stringify({ type: "error", error: { type: "auth_error" } })),
    ).toMatchObject({ kind: "rejected", message: expect.stringContaining("credential") });
    expect(
      elevenLabsRealtimeFrameVerdict(JSON.stringify({ type: "error", error: { type: "quota_exceeded" } })),
    ).toMatchObject({ kind: "rejected", message: expect.stringContaining("rate-limited") });
    expect(
      elevenLabsRealtimeFrameVerdict(JSON.stringify({ type: "error", error: { type: "server_error" } })),
    ).toEqual({ kind: "rejected", message: "The streaming session setup did not succeed." });
    expect(elevenLabsRealtimeFrameVerdict(JSON.stringify({ type: "input_text", text: "ping" }))).toEqual({
      kind: "ignored",
    });
    expect(elevenLabsRealtimeFrameVerdict(null)).toEqual({ kind: "ignored" });
    expect(elevenLabsRealtimeFrameVerdict("not json")).toEqual({ kind: "ignored" });
  });
});

describe("openAiRealtimeFrameVerdict", () => {
  it("accepts both native OpenAI setup acknowledgements", () => {
    for (const type of ["session.created", "session.updated", "session.started"]) {
      expect(openAiRealtimeFrameVerdict(JSON.stringify({ type }))).toEqual({
        kind: "accepted",
      });
    }
  });

  it("classifies auth, quota and generic errors without echoing provider text", () => {
    expect(
      openAiRealtimeFrameVerdict(
        JSON.stringify({ type: "error", error: { code: "invalid_api_key" } }),
      ),
    ).toMatchObject({ kind: "rejected", message: expect.stringContaining("credential") });
    expect(
      openAiRealtimeFrameVerdict(
        JSON.stringify({ type: "error", error: { type: "rate_limit_exceeded" } }),
      ),
    ).toMatchObject({ kind: "rejected", message: expect.stringContaining("rate-limited") });
    expect(
      openAiRealtimeFrameVerdict(
        JSON.stringify({ type: "error", error: { message: "sk-secret leaked" } }),
      ),
    ).toEqual({ kind: "rejected", message: "The streaming session setup did not succeed." });
    expect(openAiRealtimeFrameVerdict(JSON.stringify({ type: "response.created" }))).toEqual({
      kind: "ignored",
    });
  });

  it("reads error.type and error.code independently", () => {
    // A generic `invalid_request_error` type used to mask the specific code.
    expect(
      openAiRealtimeFrameVerdict(
        JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", code: "invalid_api_key" },
        }),
      ),
    ).toMatchObject({ kind: "rejected", message: expect.stringContaining("credential") });
    expect(
      openAiRealtimeFrameVerdict(
        JSON.stringify({
          type: "error",
          error: { type: "invalid_request_error", code: "rate_limit_exceeded" },
        }),
      ),
    ).toMatchObject({ kind: "rejected", message: expect.stringContaining("rate-limited") });
  });
});

describe("googleLiveFrameVerdict", () => {
  it("accepts setup acknowledgement and server content, rejects errors", () => {
    expect(googleLiveFrameVerdict(JSON.stringify({ setupComplete: {} }))).toEqual({
      kind: "accepted",
    });
    expect(
      googleLiveFrameVerdict(JSON.stringify({ serverContent: { turnComplete: false } })),
    ).toEqual({ kind: "accepted" });
    expect(
      googleLiveFrameVerdict(
        JSON.stringify({ error: { code: 401, message: "API key not valid" } }),
      ),
    ).toEqual({ kind: "rejected", message: "The streaming session setup did not succeed." });
    expect(googleLiveFrameVerdict(JSON.stringify({}))).toEqual({ kind: "ignored" });
  });
});

describe("Fish Audio MessagePack frame classifiers", () => {
  it("accepts only successful TTS synthesis frames and rejects error finishes", () => {
    expect(fishTtsFrameVerdict(null, encodeMsgpack({ event: "finish", reason: "stop" }))).toEqual({
      kind: "accepted",
    });
    expect(fishTtsFrameVerdict(null, encodeMsgpack({ event: "audio" }))).toEqual({
      kind: "accepted",
    });
    expect(fishTtsFrameVerdict(null, encodeMsgpack({ event: "finish", reason: "error" }))).toEqual({
      kind: "rejected",
      message: "The Fish Audio streaming session setup did not succeed.",
    });
    expect(fishTtsFrameVerdict(null, encodeMsgpack({ event: "error", error: "bad request" }))).toEqual({
      kind: "rejected",
      message: "The Fish Audio streaming session setup did not succeed.",
    });
    expect(fishTtsFrameVerdict(null, encodeMsgpack({ event: "start" }))).toEqual({ kind: "ignored" });
    expect(fishTtsFrameVerdict(null, null)).toEqual({ kind: "ignored" });
    expect(fishTtsFrameVerdict(null, new Uint8Array([0xc1]))).toEqual({ kind: "ignored" });
  });

  it("accepts only ASR session_started and rejects explicit error frames", () => {
    expect(
      fishAsrFrameVerdict(null, encodeMsgpack({ type: "session_started", seq: 0 })),
    ).toEqual({ kind: "accepted" });
    expect(
      fishAsrFrameVerdict(null, encodeMsgpack({ type: "error", error_type: "invalid_config" })),
    ).toEqual({
      kind: "rejected",
      message: "The Fish Audio streaming session setup did not succeed.",
    });
    expect(fishAsrFrameVerdict(null, encodeMsgpack({ type: "error_type_only", error_type: "internal" }))).toEqual({
      kind: "rejected",
      message: "The Fish Audio streaming session setup did not succeed.",
    });
    expect(fishAsrFrameVerdict(null, encodeMsgpack({ type: "draft", seq: 1 }))).toEqual({
      kind: "ignored",
    });
    expect(fishAsrFrameVerdict(null, undefined)).toEqual({ kind: "ignored" });
  });

  it("maps a rejected Fish frame to provider_error without a credential verdict", async () => {
    const { factory } = makeSocketFactory({
      serverFrame: encodeMsgpack({ event: "finish", reason: "error" }),
    });
    const result = await probeWebSocketSession({
      url: "wss://api.fish.audio/v1/tts/live",
      classifyFrame: fishTtsFrameVerdict,
      awaitServerFrame: true,
      factory,
    });
    expect(result).toMatchObject({
      ok: false,
      errorCode: "provider_error",
      endpointReachable: true,
    });
  });
});

describe("discoverCandidateModels (FR-PROVIDER-009, transient pre-create discovery)", () => {
  const candidateInput = {
    providerType: "preset" as const,
    providerName: "openai",
    apiKey: "sk-candidate-key",
  };

  it("lists a preset's models from its documented endpoint without persisting anything", async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push({ url, auth: new Headers(init?.headers ?? undefined).get("authorization") });
      return new Response(JSON.stringify({ data: [{ id: "gpt-6-luna" }] }), { status: 200 });
    }) as typeof fetch;

    const result = await discoverCandidateModels(candidateInput, { fetchImpl });
    expect(seen).toEqual([{ url: "https://api.openai.com/v1/models", auth: "Bearer sk-candidate-key" }]);
    expect(result).toMatchObject({ ok: true, models: ["gpt-6-luna"], source: "provider" });
  });

  it("classifies a rejected candidate key in the probe taxonomy", async () => {
    const result = await discoverCandidateModels(candidateInput, {
      fetchImpl: jsonFetch([{ match: /\/models$/, status: 401, body: {} }]),
    });
    expect(result).toMatchObject({ ok: false, errorCode: "authentication_failed" });
  });

  it("rejects an invalid candidate target before any network call", async () => {
    let fetchCalled = false;
    const fetchImpl = (async () => {
      fetchCalled = true;
      throw new Error("must not fetch");
    }) as typeof fetch;
    await expect(
      discoverCandidateModels({ providerType: "preset", providerName: "does-not-exist", apiKey: "k" }, { fetchImpl }),
    ).rejects.toMatchObject({ code: "unknown_preset" });
    await expect(
      discoverCandidateModels(
        { providerType: "preset", providerName: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "k" },
        { fetchImpl },
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      discoverCandidateModels(
        { providerType: "custom", providerName: "openai", baseUrl: "https://x.example.com", apiKey: "k" },
        { fetchImpl },
      ),
    ).rejects.toMatchObject({ code: "reserved_preset_name" });
    await expect(
      discoverCandidateModels(
        { providerType: "custom", providerName: "gw", baseUrl: "http://127.0.0.1:8080", apiKey: "k" },
        { fetchImpl },
      ),
    ).rejects.toMatchObject({ code: "invalid_base_url" });
    expect(fetchCalled).toBe(false);
  });

  it("speaks Google's native list wire for the google preset (x-goog-api-key, models/ prefix stripped)", async () => {
    const seen: Array<{ url: string; keyHeader: string | null }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push({ url, keyHeader: new Headers(init?.headers ?? undefined).get("x-goog-api-key") });
      return new Response(
        JSON.stringify({ models: [{ name: "models/gemini-3.6-flash" }, { name: "gemini-3.5-transcribe" }] }),
        { status: 200 },
      );
    }) as typeof fetch;

    const result = await discoverCandidateModels(
      { providerType: "preset", providerName: "google", apiKey: "g-key" },
      { fetchImpl },
    );
    expect(seen).toEqual([
      { url: "https://generativelanguage.googleapis.com/v1beta/models", keyHeader: "g-key" },
    ]);
    expect(result).toMatchObject({
      ok: true,
      models: ["gemini-3.6-flash", "gemini-3.5-transcribe"],
      source: "provider",
    });
  });
});
