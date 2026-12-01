import { describe, expect, it, vi } from "vitest";
import type { RoomDeps, RoomStore, TranscriptEntry } from "./room";
import { runOpeningTurn } from "./room";

function transcript(contentText: string): TranscriptEntry {
  return {
    sequenceNumber: 1,
    speakerType: "interviewer",
    messageKind: "primary_question",
    contentText,
    assessmentUnitId: "unit-1",
  };
}

describe("interview opening turn", () => {
  it("asks the model to greet and ask first, then persists one primary question", async () => {
    const messages: TranscriptEntry[] = [];
    const store = {
      async context() {
        return {
          sessionId: "00000000-0000-4000-8000-000000000001",
          userId: "00000000-0000-4000-8000-000000000002",
          jobRole: "Developer",
          jobDescription: null,
          experienceLevel: "Junior",
          techStack: ["React"],
          questionCount: 3,
          evaluationMode: "balanced",
          runtimeMode: "custom",
          status: "scheduled",
        };
      },
      async messages() {
        return messages;
      },
      async activate() {
        return "activated";
      },
      async appendInterviewerWithNewUnit(_sessionId: string, contentText: string) {
        const entry = transcript(contentText);
        messages.push(entry);
        return entry;
      },
      async complete() {},
    } as unknown as RoomStore;

    const generate = vi.fn(
      async (route: unknown, options: { instructions: string }) => {
        expect(route).toBeTruthy();
        expect(options.instructions).toContain("This is the first turn");
        expect(options.instructions).toContain("Do not wait for the candidate to speak first");
        return {
          interviewerText: "Hello, and welcome. In balanced mode, let's start with React: what is JSX?",
          messageKind: "primary_question" as const,
          endCall: false,
        };
      },
    );

    const result = await runOpeningTurn("token", {
      store,
      generate: generate as unknown as RoomDeps["generate"],
      resolveRoute: async () => ({
        providerName: "openai",
        providerType: "preset",
        baseUrl: "https://api.openai.com",
        modelId: "gpt-4o-mini",
        apiKey: "test",
      }),
      tts: {
        resolveRoute: async () => ({
          providerName: "openai",
          providerType: "preset",
          baseUrl: "https://api.openai.com",
          modelId: "tts-1",
          apiKey: "test",
        }),
        synthesize: async () => ({ bytes: new Uint8Array([1]), mimeType: "audio/mpeg" }),
      },
    });

    expect(generate).toHaveBeenCalledTimes(1);
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]?.messageKind).toBe("primary_question");
  });

  it("asks the first confirmed question without a model call", async () => {
    const messages: TranscriptEntry[] = [];
    const store = {
      async context() {
        return {
          sessionId: "00000000-0000-4000-8000-000000000001",
          userId: "00000000-0000-4000-8000-000000000002",
          jobRole: "Developer",
          jobDescription: null,
          experienceLevel: "Junior",
          techStack: ["React"],
          questionCount: 3,
          evaluationMode: "balanced",
          runtimeMode: "custom",
          status: "scheduled",
          plannedQuestions: ["Planned first question?", "Planned second question?"],
        };
      },
      async messages() {
        return messages;
      },
      async activate() {
        return "activated";
      },
      async appendInterviewerWithNewUnit(_sessionId: string, contentText: string) {
        const entry = transcript(contentText);
        messages.push(entry);
        return entry;
      },
      async complete() {},
    } as unknown as RoomStore;

    const generate = vi.fn();
    const result = await runOpeningTurn("token", {
      store,
      generate: generate as unknown as RoomDeps["generate"],
      tts: {
        resolveRoute: async () => ({
          providerName: "openai",
          providerType: "preset",
          baseUrl: "https://api.openai.com",
          modelId: "tts-1",
          apiKey: "test",
        }),
        synthesize: async () => ({ bytes: new Uint8Array([1]), mimeType: "audio/mpeg" }),
      },
    });

    expect(generate).not.toHaveBeenCalled();
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]?.messageKind).toBe("primary_question");
    expect(result.messages[0]?.contentText).toContain("Welcome to your Developer mock interview");
    expect(result.messages[0]?.contentText).toContain("Planned first question?");
  });

  it("returns the stored transcript without another model call", async () => {
    const messages = [transcript("Stored opening question")];
    const store = {
      async context() {
        return {
          sessionId: "00000000-0000-4000-8000-000000000001",
          userId: "00000000-0000-4000-8000-000000000002",
          jobRole: "Developer",
          jobDescription: null,
          experienceLevel: "Junior",
          techStack: ["React"],
          questionCount: 3,
          evaluationMode: "balanced",
          runtimeMode: "custom",
          status: "active",
        };
      },
      async messages() {
        return messages;
      },
    } as unknown as RoomStore;
    const generate = vi.fn();

    const result = await runOpeningTurn("token", { store, generate });

    expect(generate).not.toHaveBeenCalled();
    expect(result.messages).toEqual(messages);
    expect(result.created).toBe(false);
  });
});
