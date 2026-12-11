import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  interviewGreeting,
  interviewOpeningInstruction,
} from "./interview-opening.mjs";

/** Hermetic tests for the LiveKit agent's pure helpers (no worker connection). */
type Helpers = {
  buildInstructions: (meta: { jobRole?: string; jobDescription?: string | null }) => string;
  buildOpeningPrompt: (meta: {
    jobRole?: string;
    evaluationMode?: string;
  }) => string;
  itemText: (content: unknown) => string;
  parseTypedTurn: (
    payload: unknown,
    participant: { identity?: string } | undefined,
    room?: { localParticipant?: { identity?: string }; remoteParticipants?: Map<string, unknown> } | null,
  ) => string | null;
  parseDiscardSpoken: (
    payload: unknown,
    participant: { identity?: string } | undefined,
    room?: { localParticipant?: { identity?: string }; remoteParticipants?: Map<string, unknown> } | null,
  ) => { itemId: string | null } | null;
  createSupersededCandidates: () => {
    mark: (itemId: unknown) => void;
    drops: (itemId: unknown) => boolean;
  };
  CANDIDATE_FINAL_HOLD_MS: number;
  createCandidateFinalGate: (options: {
    holdMs?: number;
    isSuppressed: (itemId: string) => boolean;
    publishFinal: (itemId: string, text: string) => void;
    persistFinal: (itemId: string, text: string) => void;
    setTimer?: (fn: () => void, ms: number) => unknown;
    clearTimer?: (timer: unknown) => void;
  }) => {
    schedule: (itemId: string, text: string) => void;
    cancel: (itemId: string) => void;
    flush: (itemId: string) => void;
    flushAll: () => void;
  };
  createCandidateFinalFlusher: (options: {
    publishFinal: (itemId: string, text: string) => void;
    persistFinal: (itemId: string, text: string) => Promise<boolean>;
    isSuppressed?: (itemId: string) => boolean;
  }) => {
    notePartial: (itemId: string, text: string) => void;
    flushPending: () => void;
    acceptFinal: (itemId: string, text: string) => Promise<boolean>;
  };
  classifyTypedTopicPacket: (input: {
    payload: unknown;
    participant: { identity?: string } | undefined;
    room?: { localParticipant?: { identity?: string }; remoteParticipants?: Map<string, unknown> } | null;
    complete?: boolean;
    saving?: boolean;
  }) => { kind: "discard"; itemId: string | null } | { kind: "typed"; text: string } | null;
  roleForMetadata: (meta: unknown) => string;
  TYPED_TURN_MAX_CHARS: number;
  REALTIME_INPUT_CONFIG: {
    automaticActivityDetection: { endOfSpeechSensitivity: string; silenceDurationMs: number };
  };
  REALTIME_TRANSCRIPTION_CONFIG: {
    inputAudioTranscription: { mode: string };
    outputAudioTranscription: object;
  };
  TURN_HANDLING: {
    endpointing: { mode: string; minDelay: number; maxDelay: number };
  };
  realtimeProviderConfig: (
    realtime: { providerName?: string; modelId?: string; apiKey?: string; baseURL?: string } | undefined,
    env?: Record<string, string | undefined>,
  ) => { providerName: string; modelId: string; apiKey: string; baseURL?: string };
  realtimeModelFor: (
    instructions: string,
    realtime: { providerName?: string; modelId?: string; apiKey?: string; baseURL?: string } | undefined,
    env?: Record<string, string | undefined>,
  ) => { model: string };
  OPENAI_TURN_DETECTION: {
    type: string;
    silence_duration_ms: number;
    create_response: boolean;
    interrupt_response: boolean;
  };
  ELEVENLABS_REALTIME_BASE_URL: string;
  resolveAppBase: (
    meta: { appBaseUrl?: unknown } | null | undefined,
    env?: Record<string, string | undefined>,
  ) => string;
};
let helpers: Helpers;
beforeAll(async () => {
  vi.stubEnv("AIMIS_AGENT_DISABLE_CLI", "1");
  // Importing the LiveKit SDK is heavy under parallel test workers; give it a
  // bounded but realistic budget instead of the default 10s hook timeout.
  helpers = (await import("../../../scripts/livekit-agent.mjs")) as unknown as Helpers;
}, 30000);

describe("single LiveKit agent routing", () => {
  it("routes generator and interviewer dispatches by metadata role", () => {
    expect(helpers.roleForMetadata({ role: "generator" })).toBe("generator");
    expect(helpers.roleForMetadata({ role: "interviewer" })).toBe("interviewer");
    expect(helpers.roleForMetadata({})).toBe("interviewer");
    expect(helpers.roleForMetadata(null)).toBe("interviewer");
  });
});

describe("one agent, several app origins", () => {
  const env = {
    APP_URL: "https://aimis.notedwin.dev",
    ALLOWED_APP_URLS: "https://aimis.notedwin.dev, https://aimis.staging.notedwin.dev",
  };

  it("posts callbacks to the app that dispatched the job", () => {
    expect(helpers.resolveAppBase({ appBaseUrl: "https://aimis.staging.notedwin.dev" }, env)).toBe(
      "https://aimis.staging.notedwin.dev",
    );
    expect(helpers.resolveAppBase({ appBaseUrl: "https://aimis.notedwin.dev" }, env)).toBe(
      "https://aimis.notedwin.dev",
    );
  });

  it("accepts a local development origin when it is allowlisted", () => {
    expect(
      helpers.resolveAppBase(
        { appBaseUrl: "http://localhost:3000" },
        { APP_URL: "https://aimis.notedwin.dev", ALLOWED_APP_URLS: "http://localhost:3000" },
      ),
    ).toBe("http://localhost:3000");
  });

  it("refuses an origin that is not allowlisted and never trusts a forged host", () => {
    expect(helpers.resolveAppBase({ appBaseUrl: "https://evil.example" }, env)).toBe(
      "https://aimis.notedwin.dev",
    );
    expect(helpers.resolveAppBase({ appBaseUrl: "https://aimis.notedwin.dev.evil.example" }, env)).toBe(
      "https://aimis.notedwin.dev",
    );
  });

  it("falls back to APP_URL when the dispatch carries no origin", () => {
    expect(helpers.resolveAppBase({}, env)).toBe("https://aimis.notedwin.dev");
    expect(helpers.resolveAppBase(null, env)).toBe("https://aimis.notedwin.dev");
    expect(helpers.resolveAppBase({ appBaseUrl: 42 }, env)).toBe("https://aimis.notedwin.dev");
  });

  it("falls back to localhost for a local worker with no configuration", () => {
    expect(helpers.resolveAppBase({}, {})).toBe("http://localhost:3000");
  });

  it("ignores a trailing slash so the same origin compares equal", () => {
    expect(helpers.resolveAppBase({ appBaseUrl: "https://aimis.staging.notedwin.dev/" }, env)).toBe(
      "https://aimis.staging.notedwin.dev",
    );
  });

  it("compares canonical origins, so a default port or uppercase host still matches", () => {
    const loose = {
      APP_URL: "https://aimis.notedwin.dev",
      ALLOWED_APP_URLS: "https://AIMIS.STAGING.notedwin.dev:443",
    };
    expect(helpers.resolveAppBase({ appBaseUrl: "https://aimis.staging.notedwin.dev" }, loose)).toBe(
      "https://aimis.staging.notedwin.dev",
    );
    expect(
      helpers.resolveAppBase(
        { appBaseUrl: "https://aimis.staging.notedwin.dev:443" },
        { APP_URL: "https://aimis.notedwin.dev", ALLOWED_APP_URLS: "https://aimis.staging.notedwin.dev" },
      ),
    ).toBe("https://aimis.staging.notedwin.dev");
  });

  it("rejects an allowlist entry that is not an http(s) origin", () => {
    const env = { APP_URL: "https://aimis.notedwin.dev", ALLOWED_APP_URLS: "file:///etc/passwd" };
    expect(helpers.resolveAppBase({ appBaseUrl: "file:///etc/passwd" }, env)).toBe(
      "https://aimis.notedwin.dev",
    );
  });
});

describe("LiveKit interviewer agent", () => {
  it("uses the interview context in instructions and forbids invented facts", () => {
    const instructions = helpers.buildInstructions({
      jobRole: "Backend Engineer",
      jobDescription: "Design APIs",
    });
    expect(instructions).toContain("Backend Engineer");
    expect(instructions).toContain("Design APIs");
    expect(instructions).toMatch(/never invent/i);
  });

  it("extracts plain text from chat content parts", () => {
    expect(helpers.itemText([{ type: "text", text: "Tell me more." }])).toBe("Tell me more.");
    expect(helpers.itemText("Hello")).toBe("Hello");
    expect(helpers.itemText([])).toBe("");
  });

  it("opens with the shared greeting and first-turn instruction", () => {
    const meta = {
      jobRole: "Backend Engineer",
      jobDescription: "Design APIs",
      evaluationMode: "rigorous",
    };
    const opening = helpers.buildOpeningPrompt(meta);

    expect(opening).toBe(
      interviewOpeningInstruction({
        jobRole: "Backend Engineer",
        evaluationMode: "rigorous",
      }),
    );
    expect(opening).toContain(
      interviewGreeting({ jobRole: "Backend Engineer", evaluationMode: "rigorous" }),
    );
    // The agent config and the opening reply use the same instruction.
    expect(helpers.buildInstructions(meta)).toContain(opening);
  });
});

describe("turn ending patience", () => {
  it("makes both the Gemini Live and non-realtime paths slightly more patient", () => {
    expect(helpers.REALTIME_INPUT_CONFIG).toEqual({
      automaticActivityDetection: {
        endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
        silenceDurationMs: 1200,
      },
    });
    expect(helpers.REALTIME_TRANSCRIPTION_CONFIG).toEqual({
      inputAudioTranscription: { mode: "SMART" },
      outputAudioTranscription: {},
    });
    expect(helpers.TURN_HANDLING).toEqual({
      endpointing: { mode: "fixed", minDelay: 800, maxDelay: 1200 },
    });
    expect(helpers.OPENAI_TURN_DETECTION).toEqual({
      type: "server_vad",
      silence_duration_ms: 1200,
      create_response: true,
      interrupt_response: true,
    });
  });
});

describe("provider-neutral realtime selection", () => {
  it("keeps Google as the default only when no provider is dispatched", () => {
    const config = helpers.realtimeProviderConfig(undefined, {
      GOOGLE_GENERATIVE_AI_API_KEY: "env-google",
    });
    expect(config).toMatchObject({
      providerName: "google",
      modelId: "gemini-3.8-live-extended-thinking",
      apiKey: "env-google",
    });
  });

  it("never borrows another provider's credential", () => {
    expect(() =>
      helpers.realtimeProviderConfig(
        { providerName: "openai", modelId: "gpt-live-1.1", apiKey: "" },
        { GOOGLE_GENERATIVE_AI_API_KEY: "env-google" },
      ),
    ).toThrow(/No openai credential/i);
    expect(() =>
      helpers.realtimeProviderConfig(
        { providerName: "elevenlabs", modelId: "eleven_realtime_v1_mini" },
        { OPENAI_API_KEY: "env-openai" },
      ),
    ).toThrow(/No elevenlabs credential/i);
    expect(() =>
      helpers.realtimeProviderConfig({ providerName: "fish-audio", modelId: "fish-live-3" }),
    ).toThrow(/not supported/i);
    // A malformed dispatch must not silently default to Gemini.
    expect(() =>
      helpers.realtimeProviderConfig({ modelId: "gpt-live-1.1", apiKey: "key" }),
    ).toThrow(/missing its realtime provider/i);
  });

  it("sends ElevenLabs to its compatibility base URL with the client secret", () => {
    const config = helpers.realtimeProviderConfig(
      {
        providerName: "elevenlabs",
        modelId: "eleven_realtime_v1_mini",
        apiKey: "client-secret",
      },
      {},
    );
    expect(config.baseURL).toBe(helpers.ELEVENLABS_REALTIME_BASE_URL);
    const model = helpers.realtimeModelFor("instructions", {
      providerName: "elevenlabs",
      modelId: "eleven_realtime_v1_mini",
      apiKey: "client-secret",
    });
    expect(model.model).toBe("eleven_realtime_v1_mini");
  });

  it("resolves a custom ElevenLabs row by canonical host", () => {
    const config = helpers.realtimeProviderConfig(
      {
        providerName: "my-elevenlabs",
        modelId: "eleven_realtime_v1_mini",
        apiKey: "client-secret",
        baseURL: "https://api.elevenlabs.io/v1/convai/realtime",
      },
      {},
    );
    expect(config.providerName).toBe("elevenlabs");
    expect(config.baseURL).toBe("https://api.elevenlabs.io/v1/convai/realtime");
  });

  it("builds the OpenAI model that matches the exact configured family", () => {
    const live = helpers.realtimeModelFor("instructions", {
      providerName: "openai",
      modelId: "gpt-live-1.1",
      apiKey: "openai-key",
    });
    expect(live.constructor.name).toBe("GPTLiveModel");
    expect(live.model).toBe("gpt-live-1.1");

    const realtime = helpers.realtimeModelFor("instructions", {
      providerName: "openai",
      modelId: "gpt-realtime",
      apiKey: "openai-key",
    });
    expect(realtime.constructor.name).toBe("RealtimeModel");
    expect(realtime.model).toBe("gpt-realtime");
  });

  it("maps the ElevenLabs base URL onto its WebSocket wire without doubling the path", async () => {
    const { processBaseURL } = await import(
      "@livekit/agents/llm/openai_realtime/realtime_model"
    );
    expect(
      processBaseURL({
        baseURL: helpers.ELEVENLABS_REALTIME_BASE_URL,
        model: "eleven_realtime_v1_mini",
        isAzure: false,
        azureDeployment: undefined,
        apiVersion: undefined,
      }),
    ).toBe(
      "wss://api.elevenlabs.io/v1/convai/realtime?model=eleven_realtime_v1_mini",
    );
  });
});

/** Pure data-channel guards; no LiveKit room, worker or network is involved. */
describe("typed planner turns", () => {
  const participant = { identity: "candidate-1a2b3c4d" };
  const room = {
    localParticipant: { identity: "agent" },
    remoteParticipants: new Map([["candidate-1a2b3c4d", {}]]),
  };
  const packet = (text: string) => new TextEncoder().encode(JSON.stringify({ text }));

  it("accepts a well-formed answer from a known candidate participant", () => {
    expect(helpers.parseTypedTurn(packet(" I want a technical interview "), participant, room)).toBe(
      "I want a technical interview",
    );
  });

  it("rejects senders that are not minted candidate participants in the room", () => {
    expect(helpers.parseTypedTurn(packet("hi"), undefined, room)).toBeNull();
    expect(helpers.parseTypedTurn(packet("hi"), {}, room)).toBeNull();
    expect(helpers.parseTypedTurn(packet("hi"), { identity: "agent" }, room)).toBeNull();
    expect(helpers.parseTypedTurn(packet("hi"), { identity: "candidate-other" }, room)).toBeNull();
    // The agent's own identity must never be accepted even if it carries the prefix.
    expect(
      helpers.parseTypedTurn(packet("hi"), participant, {
        localParticipant: { identity: "candidate-1a2b3c4d" },
        remoteParticipants: room.remoteParticipants,
      }),
    ).toBeNull();
  });

  it("rejects malformed, empty and oversized payloads", () => {
    expect(helpers.parseTypedTurn(new Uint8Array(), participant, room)).toBeNull();
    expect(helpers.parseTypedTurn(new TextEncoder().encode("{not json"), participant, room)).toBeNull();
    expect(helpers.parseTypedTurn(new TextEncoder().encode(JSON.stringify({ text: 7 })), participant, room)).toBeNull();
    expect(helpers.parseTypedTurn(packet("   "), participant, room)).toBeNull();
    expect(helpers.parseTypedTurn(packet("x".repeat(helpers.TYPED_TURN_MAX_CHARS + 1)), participant, room)).toBeNull();
    expect(helpers.parseTypedTurn(new Uint8Array(9000), participant, room)).toBeNull();
  });

  it("accepts the discard packet on the typed topic only from a known candidate", () => {
    const discard = (body: Record<string, unknown>) =>
      new TextEncoder().encode(JSON.stringify(body));
    expect(
      helpers.parseDiscardSpoken(
        discard({ type: "discard-spoken", itemId: "candidate-7" }),
        participant,
        room,
      ),
    ).toEqual({ itemId: "candidate-7" });
    // The id is optional: the worker falls back to the caption it last sent.
    expect(
      helpers.parseDiscardSpoken(discard({ type: "discard-spoken" }), participant, room),
    ).toEqual({ itemId: null });
    // A typed answer is not a discard, and an unknown sender is never obeyed.
    expect(helpers.parseDiscardSpoken(packet("An answer"), participant, room)).toBeNull();
    expect(
      helpers.parseDiscardSpoken(
        discard({ type: "discard-spoken" }),
        { identity: "candidate-other" },
        room,
      ),
    ).toBeNull();
    expect(
      helpers.parseDiscardSpoken(
        new TextEncoder().encode("{not json"),
        participant,
        room,
      ),
    ).toBeNull();
  });

  it("drops the superseded spoken utterance and keeps the next one", () => {
    const tracker = helpers.createSupersededCandidates();
    const discard = helpers.parseDiscardSpoken(
      new TextEncoder().encode(
        JSON.stringify({ type: "discard-spoken", itemId: "candidate-7" }),
      ),
      participant,
      room,
    );
    tracker.mark(discard?.itemId ?? null);
    // Replaying the packet is harmless.
    tracker.mark(discard?.itemId ?? null);

    // Partials and the late final of the replaced answer are all suppressed.
    expect(tracker.drops("candidate-7")).toBe(true);
    expect(tracker.drops("candidate-7")).toBe(true);
    // The next spoken answer has a new caption id and commits normally.
    expect(tracker.drops("candidate-8")).toBe(false);
    tracker.mark(undefined);
    expect(tracker.drops(undefined)).toBe(false);
  });
});


describe("candidate final hold", () => {
  function makeGate() {
    const timers = new Map<number, { fn: () => void; ms: number }>();
    let nextId = 0;
    const published: Array<[string, string]> = [];
    const persisted: Array<[string, string]> = [];
    const superseded = helpers.createSupersededCandidates();
    const gate = helpers.createCandidateFinalGate({
      isSuppressed: (itemId) => superseded.drops(itemId),
      publishFinal: (itemId, text) => published.push([itemId, text]),
      persistFinal: (itemId, text) => persisted.push([itemId, text]),
      setTimer: (fn, ms) => {
        const timer = ++nextId;
        timers.set(timer, { fn, ms });
        return timer;
      },
      clearTimer: (timer) => {
        timers.delete(timer as number);
      },
    });
    const run = () => {
      for (const [timer, entry] of [...timers]) {
        timers.delete(timer);
        entry.fn();
      }
    };
    return { gate, superseded, published, persisted, timers, run };
  }

  it("publishes and persists only after the bounded hold", () => {
    const h = makeGate();
    h.gate.schedule("candidate-7", "my spoken answer");

    expect(h.published).toEqual([]);
    expect(h.persisted).toEqual([]);
    expect([...h.timers.values()].map((timer) => timer.ms)).toEqual([
      helpers.CANDIDATE_FINAL_HOLD_MS,
    ]);
    // Quantified cost: candidate finals only, small enough to stay live.
    expect(helpers.CANDIDATE_FINAL_HOLD_MS).toBeGreaterThan(0);
    expect(helpers.CANDIDATE_FINAL_HOLD_MS).toBeLessThanOrEqual(300);

    h.run();
    expect(h.published).toEqual([["candidate-7", "my spoken answer"]]);
    expect(h.persisted).toEqual([["candidate-7", "my spoken answer"]]);
  });

  it("publishes nothing when the discard arrives after the final", () => {
    const h = makeGate();
    h.gate.schedule("candidate-7", "my spoken answer");
    // Final first, discard second: cancel the held timer and mark the id.
    h.gate.cancel("candidate-7");
    h.superseded.mark("candidate-7");

    h.run();
    expect(h.published).toEqual([]);
    expect(h.persisted).toEqual([]);
  });

  it("re-checks suppression when the hold expires", () => {
    const h = makeGate();
    h.gate.schedule("candidate-7", "my spoken answer");
    // Even if the cancel path were missed, the mark alone must still win.
    h.superseded.mark("candidate-7");

    h.run();
    expect(h.published).toEqual([]);
    expect(h.persisted).toEqual([]);
  });

  it("never schedules a final that arrives after its discard", () => {
    const h = makeGate();
    h.superseded.mark("candidate-7");
    h.gate.schedule("candidate-7", "my spoken answer");

    expect(h.timers.size).toBe(0);
    h.run();
    expect(h.published).toEqual([]);
    expect(h.persisted).toEqual([]);

    // The next utterance has a new id and is still published.
    h.gate.schedule("candidate-8", "next answer");
    h.run();
    expect(h.published).toEqual([["candidate-8", "next answer"]]);
  });

  it("flush publishes a held final immediately and the timer stays a no-op", () => {
    const h = makeGate();
    h.gate.schedule("candidate-7", "my spoken answer");
    h.gate.flush("candidate-7");

    expect(h.published).toEqual([["candidate-7", "my spoken answer"]]);
    expect(h.persisted).toEqual([["candidate-7", "my spoken answer"]]);
    expect(h.timers.size).toBe(0);

    h.run();
    expect(h.published).toHaveLength(1);
    expect(h.persisted).toHaveLength(1);
  });

  it("flushAll commits every held final in schedule order and honours suppression", () => {
    const h = makeGate();
    h.gate.schedule("candidate-7", "first");
    h.gate.schedule("candidate-8", "second");
    h.superseded.mark("candidate-8");

    h.gate.flushAll();
    expect(h.published).toEqual([["candidate-7", "first"]]);
    expect(h.persisted).toEqual([["candidate-7", "first"]]);
    expect(h.timers.size).toBe(0);
  });
});

describe("candidate final flush ahead of the reply", () => {
  function makeFlusher() {
    const published: Array<[string, string]> = [];
    const persisted: Array<[string, string]> = [];
    const superseded = helpers.createSupersededCandidates();
    let persistResult = true;
    const flusher = helpers.createCandidateFinalFlusher({
      isSuppressed: (itemId) => superseded.drops(itemId),
      publishFinal: (itemId, text) => {
        published.push([itemId, text]);
      },
      persistFinal: async (itemId, text) => {
        persisted.push([itemId, text]);
        return persistResult;
      },
    });
    return {
      flusher,
      superseded,
      published,
      persisted,
      setPersistResult: (value: boolean) => {
        persistResult = value;
      },
    };
  }

  it("commits the latest partial per utterance in spoken order, once", () => {
    const h = makeFlusher();
    h.flusher.notePartial("candidate-7", "my ans");
    h.flusher.notePartial("candidate-7", "my answer");
    h.flusher.notePartial("candidate-8", "follow up");

    h.flusher.flushPending();
    expect(h.published).toEqual([
      ["candidate-7", "my answer"],
      ["candidate-8", "follow up"],
    ]);
    expect(h.persisted).toEqual([
      ["candidate-7", "my answer"],
      ["candidate-8", "follow up"],
    ]);

    // A second flush (e.g. the next assistant item) has nothing to redo.
    h.flusher.flushPending();
    expect(h.published).toHaveLength(2);
    expect(h.persisted).toHaveLength(2);
  });

  it("lets an unflushed provider final through and clears its pending partial", async () => {
    const h = makeFlusher();
    h.flusher.notePartial("candidate-7", "my answer");

    expect(await h.flusher.acceptFinal("candidate-7", "my answer.")).toBe(true);
    // The caller publishes/persists it; a later flush must not repeat it.
    h.flusher.flushPending();
    expect(h.published).toEqual([]);
    expect(h.persisted).toEqual([]);
  });

  it("drops the provider's late duplicate final after a flush", async () => {
    const h = makeFlusher();
    h.flusher.notePartial("candidate-7", "my answer");
    h.flusher.flushPending();
    // Let the early persist settle before the provider final arrives.
    await Promise.resolve();

    expect(await h.flusher.acceptFinal("candidate-7", "my answer")).toBe(false);
    expect(h.published).toEqual([["candidate-7", "my answer"]]);
    expect(h.persisted).toEqual([["candidate-7", "my answer"]]);
  });

  it("retries a failed early persist when the identical late final arrives", async () => {
    const h = makeFlusher();
    h.setPersistResult(false);
    h.flusher.notePartial("candidate-7", "my answer");
    h.flusher.flushPending();
    // The early persist failed; the identical provider final must not be
    // dropped as a duplicate — it retries the store under the same id.
    h.setPersistResult(true);

    expect(await h.flusher.acceptFinal("candidate-7", "my answer")).toBe(false);
    expect(h.published).toEqual([["candidate-7", "my answer"]]);
    expect(h.persisted).toEqual([
      ["candidate-7", "my answer"],
      ["candidate-7", "my answer"],
    ]);
  });

  it("persists the full extended text when speech continued into the same generation", async () => {
    const h = makeFlusher();
    h.flusher.notePartial("candidate-7", "my answer");
    h.flusher.flushPending();

    // The candidate kept speaking after the reply item: the late final extends
    // the flushed text. Display replaces in place; storage receives the FULL
    // text (the server upserts the original row by caption id), never a
    // suffix fragment stored as its own line.
    expect(await h.flusher.acceptFinal("candidate-7", "my answer and more")).toBe(false);
    expect(h.published).toEqual([
      ["candidate-7", "my answer"],
      ["candidate-7", "my answer and more"],
    ]);
    expect(h.persisted).toEqual([
      ["candidate-7", "my answer"],
      ["candidate-7", "my answer and more"],
    ]);
  });

  it("persists a rewritten late final in full instead of keeping the flushed wording", async () => {
    const h = makeFlusher();
    h.flusher.notePartial("candidate-7", "I used Java");
    h.flusher.flushPending();

    // The provider's final corrects the flushed partial. Both the live
    // caption and storage move to the corrected full text.
    expect(await h.flusher.acceptFinal("candidate-7", "I used Python")).toBe(false);
    expect(h.published).toEqual([
      ["candidate-7", "I used Java"],
      ["candidate-7", "I used Python"],
    ]);
    expect(h.persisted).toEqual([
      ["candidate-7", "I used Java"],
      ["candidate-7", "I used Python"],
    ]);
  });

  it("incorporates an extended partial that arrives after the flush", () => {
    const h = makeFlusher();
    h.flusher.notePartial("candidate-7", "my answer");
    h.flusher.flushPending();

    h.flusher.notePartial("candidate-7", "my answer and more");
    expect(h.published).toEqual([
      ["candidate-7", "my answer"],
      ["candidate-7", "my answer and more"],
    ]);
    // Storage receives the full extended text, never the suffix alone.
    expect(h.persisted).toEqual([
      ["candidate-7", "my answer"],
      ["candidate-7", "my answer and more"],
    ]);
  });

  it("never flushes a superseded utterance, even after it was noted", async () => {
    const h = makeFlusher();
    h.flusher.notePartial("candidate-7", "replaced voice answer");
    h.superseded.mark("candidate-7");

    h.flusher.flushPending();
    expect(h.published).toEqual([]);
    expect(h.persisted).toEqual([]);

    // Its late final is handed back to the caller, whose own suppression
    // check (the planner's final gate) drops it without publishing.
    expect(await h.flusher.acceptFinal("candidate-7", "replaced voice answer")).toBe(true);
    expect(h.published).toEqual([]);
  });
});

describe("typed topic routing under a save", () => {
  const participant = { identity: "candidate-1" };
  const packet = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value));

  it("drops a typed answer while a save is in flight", () => {
    expect(
      helpers.classifyTypedTopicPacket({
        payload: packet({ text: "my typed answer" }),
        participant,
        saving: true,
      }),
    ).toBeNull();
  });

  it("retains a discard that arrives during a save so the retry cannot store the replaced answer", () => {
    const superseded = helpers.createSupersededCandidates();
    const discard = helpers.classifyTypedTopicPacket({
      payload: packet({ type: "discard-spoken", itemId: "candidate-7" }),
      participant,
      saving: true,
    });
    expect(discard).toEqual({ kind: "discard", itemId: "candidate-7" });
    // What the worker handler does with the decision, even mid-save.
    superseded.mark(discard?.kind === "discard" ? discard.itemId : null);

    // The save failed and inFlight cleared; the hook retries the typed answer.
    const typed = helpers.classifyTypedTopicPacket({
      payload: packet({ text: "my typed answer" }),
      participant,
      saving: false,
    });
    expect(typed).toEqual({ kind: "typed", text: "my typed answer" });
    // The paired replacement is accepted and the replaced voice is marked.
    expect(superseded.drops("candidate-7")).toBe(true);
  });

  it("still treats a discard during a save as a discard when it names no id", () => {
    expect(
      helpers.classifyTypedTopicPacket({
        payload: packet({ type: "discard-spoken" }),
        participant,
        saving: true,
      }),
    ).toEqual({ kind: "discard", itemId: null });
  });

  it("applies nothing once the save has completed", () => {
    expect(
      helpers.classifyTypedTopicPacket({
        payload: packet({ type: "discard-spoken", itemId: "candidate-7" }),
        participant,
        complete: true,
      }),
    ).toBeNull();
    expect(
      helpers.classifyTypedTopicPacket({
        payload: packet({ text: "late typed answer" }),
        participant,
        complete: true,
      }),
    ).toBeNull();
  });

  it("ignores a typed packet that is not from the candidate participant", () => {
    expect(
      helpers.classifyTypedTopicPacket({
        payload: packet({ text: "my typed answer" }),
        participant: { identity: "agent-1" },
      }),
    ).toBeNull();
  });
});
