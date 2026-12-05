import { describe, expect, it } from "vitest";
import {
  interviewGreeting,
  interviewOpening,
  interviewOpeningInstruction,
} from "./interview-opening.mjs";

describe("shared interview opening", () => {
  it("greets with the role and evaluation mode in one sentence", () => {
    expect(interviewGreeting({ jobRole: "Developer", evaluationMode: "balanced" })).toBe(
      "Welcome to your Developer mock interview. We'll use balanced evaluation mode.",
    );
  });

  it("falls back safely when an opening context is missing", () => {
    expect(interviewGreeting({})).toBe(
      "Welcome to your target role mock interview. We'll use balanced evaluation mode.",
    );
  });

  it("appends the first question to the same greeting", () => {
    expect(
      interviewOpening({
        jobRole: "Developer",
        evaluationMode: "rigorous",
        firstQuestion: "What is a closure?",
      }),
    ).toBe(
      "Welcome to your Developer mock interview. We'll use rigorous evaluation mode. What is a closure?",
    );
  });

  it("tells a model to say the shared greeting and ask first without waiting", () => {
    const instructions = interviewOpeningInstruction({
      jobRole: "Developer",
      evaluationMode: "balanced",
      firstQuestion: "What is a closure?",
    });

    expect(instructions).toContain(
      interviewGreeting({ jobRole: "Developer", evaluationMode: "balanced" }),
    );
    expect(instructions).toContain('Then ask this first question exactly: "What is a closure?"');
    expect(instructions).toMatch(/do not wait for the candidate to speak first/i);
  });
});
