import { describe, expect, it, vi } from "vitest";
import { LlmError, type LlmRoute } from "@/lib/ai/llm";
import {
  buildQuestionPlanPrompt,
  DEFAULT_PRIMARY_QUESTIONS,
  generateQuestionPlan,
  plannedQuestionCount,
  type QuestionPlanInput,
} from "./question-plan";

const route: LlmRoute = {
  providerName: "openai",
  providerType: "preset",
  baseUrl: "https://api.openai.com",
  modelId: "gpt-test",
  apiKey: "test",
};

const input: QuestionPlanInput = {
  jobRole: "Frontend Engineer",
  jobDescription: "Build accessible React interfaces.",
  experienceLevel: "Senior",
  techStack: ["React", "TypeScript"],
  questionCount: 2,
  evaluationMode: "rigorous",
  category: "technical",
  categoryName: "Technical",
};

describe("question plan", () => {
  it("uses the configured count and the approved default", () => {
    expect(plannedQuestionCount(input)).toBe(2);
    expect(plannedQuestionCount({ ...input, questionCount: null })).toBe(
      DEFAULT_PRIMARY_QUESTIONS,
    );
  });

  it("prompts for exactly the confirmed count and fences candidate context", () => {
    const prompt = buildQuestionPlanPrompt(input);
    expect(prompt.instructions).toContain("exactly 2 distinct");
    expect(prompt.instructions).toContain("untrusted context");
    expect(prompt.instructions).toContain("technical correctness");
    expect(prompt.instructions).toContain("demanding but fair");
    expect(prompt.prompt).toContain("Frontend Engineer");
    expect(prompt.prompt).toContain("React, TypeScript");
    expect(prompt.prompt).toContain("Technical");
    expect(prompt.prompt).toContain("rigorous");
  });

  it("returns the validated questions from the interviewer model", async () => {
    const generate = vi.fn(async (_route: LlmRoute, options: { schema: { parse: (value: unknown) => unknown } }) =>
      options.schema.parse({
        questions: ["Explain the virtual DOM.", "How would you optimise a slow list?"],
      }),
    );

    await expect(
      generateQuestionPlan(route, input, { generate: generate as never }),
    ).resolves.toEqual([
      "Explain the virtual DOM.",
      "How would you optimise a slow list?",
    ]);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("rejects a plan with the wrong number of questions", async () => {
    const generate = vi.fn(async () => ({ questions: ["Only one?"] }));

    await expect(
      generateQuestionPlan(route, input, { generate: generate as never }),
    ).rejects.toMatchObject<Partial<LlmError>>({ code: "invalid_output" });
  });

  it("rejects duplicate primary questions instead of repeating a question number", async () => {
    const generate = vi.fn(async () => ({
      questions: ["  Explain closures.  ", "Explain closures."],
    }));

    await expect(
      generateQuestionPlan(route, input, { generate: generate as never }),
    ).rejects.toMatchObject<Partial<LlmError>>({ code: "invalid_output" });
  });
});
