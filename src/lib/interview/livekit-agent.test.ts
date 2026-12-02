import { beforeAll, describe, expect, it, vi } from "vitest";

/** Hermetic tests for the LiveKit agent's pure helpers (no worker connection). */
type Helpers = {
  buildInstructions: (meta: { jobRole?: string; jobDescription?: string | null }) => string;
  itemText: (content: unknown) => string;
  parseTypedTurn: (
    payload: unknown,
    participant: { identity?: string } | undefined,
    room?: { localParticipant?: { identity?: string }; remoteParticipants?: Map<string, unknown> } | null,
  ) => string | null;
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
});

