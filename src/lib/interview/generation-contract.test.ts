import { describe, expect, it } from "vitest";
import {
  buildInstructions,
  closingLine,
  GENERATION_FIELDS,
  greeting,
  mapAnswersToConfig,
  parseQuestionAmount,
  TOOL_PARAMETERS,
} from "./generation-contract.mjs";

describe("voice generation contract", () => {
  it("uses the approved greeting verbatim", () => {
    expect(greeting("Adrian")).toBe(
      "Hello, Adrian! Let's prepare your interview. I'll ask you a few questions and generate a perfect interview just for you. Are you ready?",
    );
  });

  it("gives the model the complete ordered question list and forbids interviewing", () => {
    const instructions = buildInstructions("Adrian");
    GENERATION_FIELDS.forEach((field, index) => {
      expect(instructions).toContain(`${index + 1}. ${field.description}`);
    });
    expect(instructions).toContain("Ask the following six questions IN ORDER");
    expect(instructions).toContain("Wait for the candidate's answer before asking the next one");
    expect(instructions).toContain("You are NOT conducting the interview itself");
    expect(instructions).toContain("Never skip a question, never reorder them");
    expect(instructions).toContain("Never repeat the candidate's answer back to them");
  });

  it("exposes all six tool fields as required", () => {
    expect(TOOL_PARAMETERS.required).toEqual(GENERATION_FIELDS.map((field) => field.name));
  });

  it("accepts digit and word question counts", () => {
    expect(parseQuestionAmount("5")).toBe(5);
    expect(parseQuestionAmount("5 questions")).toBe(5);
    expect(parseQuestionAmount("five")).toBe(5);
    expect(parseQuestionAmount("twenty five")).toBe(25);
    expect(Number.isNaN(parseQuestionAmount("many"))).toBe(true);
    expect(Number.isNaN(parseQuestionAmount("0"))).toBe(true);
  });

  it("maps the six submitted answers onto the approved agent config", () => {
    expect(
      mapAnswersToConfig({
        role: "Frontend Engineer",
        type: "mixed",
        level: "Senior",
        techstack: "React, TypeScript",
        amount: "5",
        strictness: "Rigorous",
      }),
    ).toEqual({
      purpose: "Prepare a mixed interview for Frontend Engineer.",
      jobRole: "Frontend Engineer",
      jobDescription: "",
      experienceLevel: "Senior",
      techStack: ["React", "TypeScript"],
      questionCount: 5,
      strictness: "rigorous",
      category: "general",
    });
  });

  it("recognises a natural strictness answer and a word count", () => {
    const mapped = mapAnswersToConfig({
      role: "Frontend Engineer",
      type: "mixed",
      level: "Junior",
      techstack: "HTML, CSS, JavaScript",
      amount: "five",
      strictness: "Is still supportive.",
    });
    expect(mapped.strictness).toBe("supportive");
    expect(mapped.questionCount).toBe(5);
  });

  it("closes with the approved line", () => {
    expect(closingLine()).toBe("Your interview has been generated. Thank you for the call.");
  });

  it("lets code own the closing line and permits explaining failures", () => {
    const instructions = buildInstructions("Adrian");
    expect(instructions).toContain("If the save fails, wait for the candidate to confirm the details");
    expect(instructions).toContain("After a successful save, never call it again");
    expect(instructions).toContain("after a SUCCESSFUL save stay silent");
    expect(instructions).not.toContain("after any tool result stay silent");
    // Silence applies only to a successful save; a failure may be explained.
    expect(instructions).toContain("you may explain the failure when the candidate asks");
    expect(instructions).toContain("asks to end the call before all six answers are collected");
    expect(instructions).toContain("never claim it has");
    expect(instructions).toContain("Never refuse to discuss an error");
    // The model must NOT also speak the closing line — the tool does that,
    // otherwise the candidate hears it twice and the call can stall.
    expect(instructions).not.toContain(closingLine());
  });
});
