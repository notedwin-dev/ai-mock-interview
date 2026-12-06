import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmRoute } from "@/lib/ai/llm";
import {
  AGENT_FIELDS,
  agentLlmOutputSchema,
  agentTurnInputSchema,
  COMPOSED_READY_REPLY,
  createInterviewFromAgentConfig,
  runAgentTurn,
  type AgentLlmOutput,
} from "./agent";
import {
  buildComposedInstructions,
  buildInstructions,
  GENERATION_FIELDS,
  mapAnswersToConfig,
  questionForField,
} from "./generation-contract.mjs";

// The planner must create the session in the account's ACTIVE runtime. Provider
// resolution is stubbed so these tests never touch Prisma.
const providerMocks = vi.hoisted(() => ({
  activeMode: vi.fn(),
  listRows: vi.fn(),
}));

vi.mock("@/lib/providers/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers/config")>();
  return {
    ...actual,
    getActiveRuntimeMode: providerMocks.activeMode,
    listProviderConfigurations: providerMocks.listRows,
  };
});

const CUSTOM_ROWS = [
  {
    providerName: "google",
    providerType: "preset",
    baseUrl: null,
    isEnabled: true,
    credentialStatus: "valid",
    capabilities: { asr: { modelId: "a" }, llm: { modelId: "l" }, tts: { modelId: "t" } },
  },
] as never;

const REALTIME_ROWS = [
  {
    providerName: "google",
    providerType: "preset",
    baseUrl: null,
    isEnabled: true,
    credentialStatus: "valid",
    capabilities: { realtime: { modelId: "r" } },
  },
] as never;

/**
 * Hermetic tests for the AI Interview Agent (FR-SETUP-006). The LLM and the
 * provider-route resolver are replaced at the public seams; no network and
 * no database are involved. Category codes and modes are the approved ones
 * from the seeded reference data and evaluation design.
 */
const USER_ID = "33333333-3333-4333-8333-333333333333";
const route: LlmRoute = {
  providerName: "openai",
  providerType: "preset",
  baseUrl: "https://api.example.com/v1",
  modelId: "exact-agent-model",
  apiKey: "sk-secret",
};

const llmOutput: AgentLlmOutput = {
  reply: "Which role are you preparing for?",
  missingFields: ["role"],
  type: "technical",
  level: "Mid",
  techstack: "Node.js",
  amount: "5",
  strictness: "Balanced",
};

const fullAnswers = {
  role: "Frontend Engineer",
  type: "mixed",
  level: "Senior",
  techstack: "React, TypeScript",
  amount: "5",
  strictness: "Rigorous",
};

describe("planner prompt and schema alignment", () => {
  it("uses the six-field Gemini Live prompt verbatim", () => {
    const instructions = buildInstructions();
    for (const field of GENERATION_FIELDS) {
      expect(instructions).toContain(field.description);
    }
    expect(AGENT_FIELDS).toEqual(GENERATION_FIELDS.map((field) => field.name));
  });

  it("explains the three feedback modes in one natural strictness question", () => {
    const instructions = buildInstructions();
    expect(instructions).toContain("I can give feedback three ways");
    expect(instructions).toContain("Supportive, if you want encouragement and gentle corrections");
    expect(instructions).toContain("Balanced, for a realistic mix of strengths and improvements");
    expect(instructions).toContain("Rigorous, for a demanding, evidence-focused critique");
    expect(instructions).toContain("Which would you like?");
    expect(instructions).toContain("do not read it as a bulleted list");
    expect(instructions).not.toContain("Do not wait to be asked before explaining the options");
  });

  it("asks the same six questions and strictness explanation as the realtime prompt", () => {
    const instructions = buildComposedInstructions("Adrian", { opening: false });
    for (const field of GENERATION_FIELDS) {
      expect(instructions).toContain(field.description);
      // The deterministic repair question must be the realtime wording, not a
      // paraphrase that only the composed path would ever speak.
      expect(questionForField(field.name)).toBe(field.description);
    }
    expect(instructions).toContain("I can give feedback three ways");
    expect(instructions).toContain("Which would you like?");
    expect(instructions).toContain("do not read it as a bulleted list");
    // The closing sentence is duplicated in agent.ts; this keeps it in sync.
    expect(instructions).toContain(COMPOSED_READY_REPLY);
  });

  it("records every answer and accepts several details in one sentence", () => {
    const instructions = buildComposedInstructions("Adrian", { opening: false });
    expect(instructions).toContain("include every answer the candidate has given so far");
    expect(instructions).toContain("One sentence may answer several fields");
    expect(instructions).toContain("never ask again for a detail that is already answered");
  });

  it("accepts follow-up turns beyond the old 13-message cap", () => {
    const messages = Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 === 0 ? ("candidate" as const) : ("agent" as const),
      content: `message ${i}`,
    }));
    expect(agentTurnInputSchema.safeParse({ messages }).success).toBe(true);
  });

  it("carries reply, missingFields and the six answers — never a model-supplied config", () => {
    expect(Object.keys(agentLlmOutputSchema.shape)).toEqual([
      "reply",
      "missingFields",
      ...AGENT_FIELDS,
    ]);
    expect(agentLlmOutputSchema.safeParse({ ...llmOutput, config: {} }).success).toBe(false);
  });
});

describe("runAgentTurn", () => {
  it("uses the composed JSON prompt and returns the validated conversational reply", async () => {
    const resolveRoute = vi.fn(async () => route);
    const generate = vi.fn(async (_route: LlmRoute, options: { instructions: string; prompt: string }) => {
      expect(options.instructions).toBe(
        buildComposedInstructions("Adrian", { opening: true }),
      );
      expect(options.instructions).toContain("Ask the following six questions IN ORDER");
      expect(options.instructions).toContain("Begin your reply with the exact greeting above");
      expect(options.instructions).toContain("missingFields");
      expect(options.instructions).not.toContain("submit_interview_config");
      expect(options.instructions).not.toContain("tool_args");
      expect(options.prompt).toContain("I want interview practice");
      return llmOutput;
    });

    const result = await runAgentTurn(
      USER_ID,
      { messages: [{ role: "candidate", content: "I want interview practice" }] },
      {
        resolveRoute,
        resolveUserName: async () => "Adrian",
        generate: generate as never,
      },
    );

    expect(resolveRoute).toHaveBeenCalledWith(USER_ID);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(result.reply).toBe("Which role are you preparing for?");
    expect(result.missingFields).toEqual(["role"]);
    expect(result.config).toBeNull();
  });

  it("maps a complete six-field turn through mapAnswersToConfig", async () => {
    const generate = vi.fn(async () => ({ reply: "Your plan is ready.", missingFields: [], ...fullAnswers }));
    const result = await runAgentTurn(USER_ID, { messages: [{ role: "candidate", content: "done" }] }, {
      resolveRoute: async () => route,
      resolveUserName: async () => "Adrian",
      generate: generate as never,
    });

    expect(result.ready).toBe(true);
    expect(result.config).toEqual(mapAnswersToConfig(fullAnswers));
    // The closing intent is the shared deterministic sentence, not whatever the
    // model chose to say on the turn that completed the gather.
    expect(result.reply).toBe(COMPOSED_READY_REPLY);
    expect(result.reply).not.toContain("?");
  });

  it.each([
    { amount: "0", ready: false },
    { amount: "51", ready: false },
    { amount: "not-a-number", ready: false },
    { amount: "five or six", ready: false },
    { amount: "five", ready: true, questionCount: 5 },
    { amount: "ten", ready: true, questionCount: 10 },
    { amount: "ten questions", ready: true, questionCount: 10 },
    { amount: "twenty five", ready: true, questionCount: 25 },
    { amount: "5", ready: true, questionCount: 5 },
  ])("validates the question budget $amount before declaring ready", async ({ amount, ready, questionCount }) => {
    const generate = vi.fn(async () => ({
      reply: "Your plan is ready.",
      missingFields: [],
      ...fullAnswers,
      amount,
    }));
    const result = await runAgentTurn(USER_ID, { messages: [{ role: "candidate", content: "done" }] }, {
      resolveRoute: async () => route,
      resolveUserName: async () => "Adrian",
      generate: generate as never,
    });

    if (ready) {
      expect(result.ready).toBe(true);
      expect(result.missingFields).not.toContain("amount");
      expect(result.config?.questionCount).toBe(questionCount);
    } else {
      expect(result.ready).toBe(false);
      expect(result.missingFields).toContain("amount");
      expect(result.config).toBeNull();
    }
  });

  it("re-asks the first outstanding field when the model only acknowledges it", async () => {
    const generate = vi.fn(async () => ({
      reply: "Got it!",
      missingFields: [],
      ...fullAnswers,
      amount: "not-a-number",
    }));
    const result = await runAgentTurn(USER_ID, { messages: [{ role: "candidate", content: "five" }] }, {
      resolveRoute: async () => route,
      resolveUserName: async () => "Adrian",
      generate: generate as never,
    });

    expect(result.ready).toBe(false);
    expect(result.missingFields).toContain("amount");
    expect(result.reply).toContain("How many questions");
  });

  it("asks the first outstanding field in the required order, not the model's order", async () => {
    const generate = vi.fn(async () => ({
      reply: "Got it!",
      missingFields: ["strictness"],
      ...fullAnswers,
      amount: "not-a-number",
    }));
    const result = await runAgentTurn(
      USER_ID,
      { messages: [{ role: "candidate", content: "five, I think" }] },
      {
        resolveRoute: async () => route,
        resolveUserName: async () => "Adrian",
        generate: generate as never,
      },
    );

    expect(result.ready).toBe(false);
    expect(result.missingFields).toEqual(["amount"]);
    // Amount comes first in the shared required field order, and the model's
    // stale strictness entry is dropped because the value is already valid.
    expect(result.reply).toContain("How many questions");
    expect(result.reply).not.toContain("feedback mode");
  });

  it("lets the opening turn record setup details already present in the first message", async () => {
    const generate = vi.fn(
      async (_route: LlmRoute, options: { instructions: string }) => {
        expect(options.instructions).toContain("This is the first turn");
        expect(options.instructions).not.toContain("not an interview answer");
        expect(options.instructions).toContain("ask only for the fields that are still missing");
        return {
          reply: "Which feedback mode would you prefer?",
          missingFields: ["strictness"],
          role: "Frontend Engineer",
          type: "technical",
          level: "Mid",
          techstack: "React, TypeScript",
          amount: "5",
        };
      },
    );

    const result = await runAgentTurn(
      USER_ID,
      {
        messages: [
          {
            role: "candidate",
            content:
              "I'm a mid-level frontend engineer; give me 5 technical React and TypeScript questions.",
          },
        ],
      },
      {
        resolveRoute: async () => route,
        resolveUserName: async () => "Adrian",
        generate: generate as never,
      },
    );

    expect(result.missingFields).toEqual(["strictness"]);
    expect(result.reply).toBe("Which feedback mode would you prefer?");
  });

  it("accepts a natural strictness answer instead of re-asking a normalised value", async () => {
    const generate = vi.fn(async () => ({
      reply: "Got it!",
      missingFields: [],
      ...fullAnswers,
      strictness: "Is still supportive.",
    }));
    const result = await runAgentTurn(USER_ID, { messages: [{ role: "candidate", content: "supportive" }] }, {
      resolveRoute: async () => route,
      resolveUserName: async () => "Adrian",
      generate: generate as never,
    });

    expect(result.ready).toBe(true);
    expect(result.config?.strictness).toBe("supportive");
    expect(result.missingFields).not.toContain("strictness");
  });

  it("re-asks a genuinely ambiguous strictness answer instead of guessing", async () => {
    const generate = vi.fn(async () => ({
      reply: "Got it!",
      missingFields: [],
      ...fullAnswers,
      strictness: "not sure",
    }));
    const result = await runAgentTurn(USER_ID, { messages: [{ role: "candidate", content: "not sure" }] }, {
      resolveRoute: async () => route,
      resolveUserName: async () => "Adrian",
      generate: generate as never,
    });

    expect(result.ready).toBe(false);
    expect(result.missingFields).toContain("strictness");
    expect(result.reply).toContain("How strict should the feedback be");
  });

  it("counts empty answers as missing even when the model reports none", async () => {
    const generate = vi.fn(async () => ({
      reply: "What technologies should the interview cover?",
      missingFields: [],
      ...fullAnswers,
      techstack: "",
    }));
    const result = await runAgentTurn(USER_ID, { messages: [{ role: "candidate", content: "go" }] }, {
      resolveRoute: async () => route,
      resolveUserName: async () => "Adrian",
      generate: generate as never,
    });

    expect(result.ready).toBe(false);
    expect(result.config).toBeNull();
    expect(result.missingFields).toEqual(["techstack"]);
  });

  it("keeps a free-text field missing when the model flags it as ambiguous", async () => {
    // A non-empty value is not proof the answer addresses the question. For
    // free-text fields only the model can judge that, so its signal is kept.
    const generate = vi.fn(async () => ({
      reply: "Could you tell me which role in your own words?",
      missingFields: ["role"],
      ...fullAnswers,
    }));

    const result = await runAgentTurn(USER_ID, { messages: [{ role: "candidate", content: "hi" }] }, {
      resolveRoute: async () => route,
      resolveUserName: async () => "Adrian",
      generate: generate as never,
    });

    expect(result.ready).toBe(false);
    expect(result.config).toBeNull();
    expect(result.missingFields).toEqual(["role"]);
  });

  it("does not re-ask a canonical field the model mistakenly flagged as missing", async () => {
    // The model normalised strictness to "Rigorous" but still listed it as
    // missing. Re-asking here made the candidate answer the same question twice.
    const generate = vi.fn(async () => ({
      reply: "How strict should the feedback be?",
      missingFields: ["strictness"],
      ...fullAnswers,
    }));

    const result = await runAgentTurn(USER_ID, { messages: [{ role: "candidate", content: "rigorous" }] }, {
      resolveRoute: async () => route,
      resolveUserName: async () => "Adrian",
      generate: generate as never,
    });

    expect(result.ready).toBe(true);
    expect(result.config?.strictness).toBe("rigorous");
    expect(result.missingFields).toEqual([]);
  });

  it.each([
    { field: "type", value: "Mix", expected: "general" },
    { field: "type", value: "technical and behavioral", expected: "general" },
    { field: "type", value: "Behavioural", expected: "behavioral" },
    { field: "strictness", value: "still supportive", expected: "supportive" },
    { field: "strictness", value: "Strict", expected: "rigorous" },
  ] as const)("normalises $field '$value' without re-asking", async ({ field, value, expected }) => {
    const generate = vi.fn(async () => ({
      reply: "Got it!",
      missingFields: [],
      ...fullAnswers,
      [field]: value,
    }));
    const result = await runAgentTurn(USER_ID, { messages: [{ role: "candidate", content: value }] }, {
      resolveRoute: async () => route,
      resolveUserName: async () => "Adrian",
      generate: generate as never,
    });

    expect(result.ready).toBe(true);
    expect(result.missingFields).not.toContain(field);
    if (field === "type") expect(result.config?.category).toBe(expected);
    if (field === "strictness") expect(result.config?.strictness).toBe(expected);
  });

  it("accepts several fields answered in one follow-up sentence", async () => {
    const generate = vi.fn(
      async (_route: LlmRoute, options: { instructions: string; prompt: string }) => {
        // This is a follow-up, not the opening turn.
        expect(options.instructions).not.toContain("This is the first turn");
        expect(options.prompt).toContain(
          "candidate: I am a senior backend engineer, give me 8 rigorous Node.js questions",
        );
        return { reply: "Got it!", missingFields: [], ...fullAnswers, level: "Senior", amount: "8" };
      },
    );

    const result = await runAgentTurn(
      USER_ID,
      {
        messages: [
          { role: "agent", content: "What role would you like to train for?" },
          {
            role: "candidate",
            content: "I am a senior backend engineer, give me 8 rigorous Node.js questions",
          },
        ],
      },
      {
        resolveRoute: async () => route,
        resolveUserName: async () => "Adrian",
        generate: generate as never,
      },
    );

    expect(result.ready).toBe(true);
    expect(result.config?.questionCount).toBe(8);
    expect(result.missingFields).toEqual([]);
  });

  it("fails explicitly when the model claims submission but no config is produced", async () => {
    // A tech-stack token above the config limit passes the JSON schema (the
    // whole field is valid text) but cannot become a saved plan. The turn must
    // not end silently with `ready: false`.
    const generate = vi.fn(async () => ({
      reply: "I have submitted your interview.",
      missingFields: [],
      ...fullAnswers,
      techstack: "x".repeat(100),
    }));

    await expect(
      runAgentTurn(USER_ID, { messages: [{ role: "candidate", content: "done" }] }, {
        resolveRoute: async () => route,
        resolveUserName: async () => "Adrian",
        generate: generate as never,
      }),
    ).rejects.toMatchObject({
      code: "generation_failed",
      message: expect.stringContaining("nothing was saved"),
    });
  });

  it("corrects a false completion claim while fields are still outstanding", async () => {
    const generate = vi.fn(async () => ({
      reply: "I have submitted your interview.",
      missingFields: ["role"],
      ...fullAnswers,
      role: "",
    }));

    const result = await runAgentTurn(USER_ID, { messages: [{ role: "candidate", content: "hi" }] }, {
      resolveRoute: async () => route,
      resolveUserName: async () => "Adrian",
      generate: generate as never,
    });

    expect(result.ready).toBe(false);
    expect(result.reply).toContain("I have not created the interview yet.");
    expect(result.reply).toContain("What role would you like to train for?");
    expect(result.reply).not.toContain("I have submitted");
  });

  it("rejects malformed conversation input before calling the provider", async () => {
    // An empty conversation is the server-initiated opening turn: the
    // interviewer speaks first, so no candidate message exists yet.
    expect(() => agentTurnInputSchema.parse({ messages: [] })).not.toThrow();
    // Follow-up questions are allowed: no conversation-length cap.
    expect(() =>
      agentTurnInputSchema.parse({
        messages: Array.from({ length: 14 }, () => ({ role: "candidate", content: "x" })),
      }),
    ).not.toThrow();
    expect(() =>
      agentTurnInputSchema.parse({ messages: [{ role: "system", content: "x" }] }),
    ).toThrow();
    expect(() =>
      agentTurnInputSchema.parse({ messages: [{ role: "candidate", content: "x".repeat(5001) }] }),
    ).toThrow();
    expect(() => agentTurnInputSchema.parse({ messages: [{}] })).toThrow();
  });

  it("opens the call without a candidate message and instructs the greeting", async () => {
    const generate = vi.fn(
      async (_route: LlmRoute, options: { instructions: string; prompt: string }) => {
        expect(options.instructions).toContain("This is the first turn");
        expect(options.instructions).toContain("Begin your reply with the exact greeting above");
        expect(options.prompt).toBe("Begin the call now.");
        return llmOutput;
      },
    );

    const result = await runAgentTurn(
      USER_ID,
      { messages: [] },
      {
        resolveRoute: async () => route,
        resolveUserName: async () => "Adrian",
        generate: generate as never,
      },
    );

    expect(generate).toHaveBeenCalledTimes(1);
    expect(result.reply).toBe(llmOutput.reply);
  });
});

describe("createInterviewFromAgentConfig", () => {
  const config = {
    purpose: "practice technical screens",
    jobRole: "Backend Engineer",
    jobDescription: "Design APIs in Node.js",
    strictness: "rigorous",
    category: "technical",
  } as const;

  beforeEach(() => {
    providerMocks.activeMode.mockReset();
    providerMocks.listRows.mockReset();
    providerMocks.activeMode.mockResolvedValue("custom");
    providerMocks.listRows.mockResolvedValue(CUSTOM_ROWS);
  });

  it("maps strictness and category onto the existing session creation contract", async () => {
    const createSession = vi.fn(async () => ({ sessionId: "new-session" }) as never);
    const findCategory = vi.fn(async () => ({ categoryId: "category-uuid" }));

    const session = await createInterviewFromAgentConfig(
      USER_ID,
      { config, missingFields: [] },
      { findCategory, createSession },
    );

    expect(findCategory).toHaveBeenCalledWith("technical");
    expect(createSession).toHaveBeenCalledWith(USER_ID, {
      jobRole: "Backend Engineer",
      jobDescription: "Design APIs in Node.js",
      categoryId: "category-uuid",
      evaluationMode: "rigorous",
      runtimeMode: "custom",
    }, undefined);
    expect(session).toMatchObject({ sessionId: "new-session" });
  });

  it("creates a realtime session when the account's active runtime is realtime", async () => {
    providerMocks.activeMode.mockResolvedValue("realtime");
    providerMocks.listRows.mockResolvedValue(REALTIME_ROWS);
    const createSession = vi.fn(async () => ({ sessionId: "new-session" }) as never);
    const findCategory = vi.fn(async () => ({ categoryId: "category-uuid" }));

    await createInterviewFromAgentConfig(
      USER_ID,
      { config, missingFields: [] },
      { findCategory, createSession },
    );

    expect(createSession).toHaveBeenCalledWith(
      USER_ID,
      expect.objectContaining({ runtimeMode: "preset_realtime" }),
      undefined,
    );
  });

  it("keeps a custom account's choice when its rows are incomplete", async () => {
    // selectRuntime returns "none" when a custom account has no usable rows.
    // That unconfigured state must stay custom instead of becoming realtime.
    providerMocks.activeMode.mockResolvedValue("custom");
    providerMocks.listRows.mockResolvedValue([]);
    const createSession = vi.fn(async () => ({ sessionId: "new-session" }) as never);
    const findCategory = vi.fn(async () => ({ categoryId: "category-uuid" }));

    await createInterviewFromAgentConfig(
      USER_ID,
      { config, missingFields: [] },
      { findCategory, createSession },
    );

    expect(createSession).toHaveBeenCalledWith(
      USER_ID,
      expect.objectContaining({ runtimeMode: "custom" }),
      undefined,
    );
  });

  it("replays an existing session before checking category availability", async () => {
    const existing = {
      sessionId: "existing-session",
      invitation: { token: "token", path: "/i/token" },
    };
    const findExisting = vi.fn(async () => existing as never);
    const findCategory = vi.fn(async () => null);
    const createSession = vi.fn(async () => ({ sessionId: "should-not-exist" }) as never);

    const session = await createInterviewFromAgentConfig(
      USER_ID,
      { config, missingFields: [], idempotencyKey: "create-1" },
      { findExisting, findCategory, createSession },
    );

    expect(findExisting).toHaveBeenCalledWith(USER_ID, "create-1");
    expect(findCategory).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(session).toBe(existing);
  });

  it("checks the category and creates when no session matches the key", async () => {
    const findExisting = vi.fn(async () => null);
    const findCategory = vi.fn(async () => ({ categoryId: "category-uuid" }));
    const createSession = vi.fn(async () => ({ sessionId: "new-session" }) as never);

    await createInterviewFromAgentConfig(
      USER_ID,
      { config, missingFields: [], idempotencyKey: "create-2" },
      { findExisting, findCategory, createSession },
    );

    expect(findExisting).toHaveBeenCalledWith(USER_ID, "create-2");
    expect(findCategory).toHaveBeenCalledWith("technical");
    expect(createSession).toHaveBeenCalledWith(USER_ID, expect.anything(), "create-2");
  });

  it("refuses to create anything while fields are missing", async () => {
    const createSession = vi.fn(async () => ({ sessionId: "should-not-exist" }) as never);

    await expect(
      createInterviewFromAgentConfig(
        USER_ID,
        { config, missingFields: ["strictness"] },
        { findCategory: async () => ({ categoryId: "category-uuid" }), createSession },
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(createSession).not.toHaveBeenCalled();
  });

  it("fails closed when the category is inactive or unknown", async () => {
    const createSession = vi.fn(async () => ({ sessionId: "should-not-exist" }) as never);

    await expect(
      createInterviewFromAgentConfig(
        USER_ID,
        { config, missingFields: [] },
        { findCategory: async () => null, createSession },
      ),
    ).rejects.toMatchObject({ code: "category_unavailable" });
    expect(createSession).not.toHaveBeenCalled();
  });
});
