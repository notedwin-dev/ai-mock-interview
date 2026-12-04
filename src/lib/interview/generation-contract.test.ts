import { describe, expect, it } from "vitest";
import {
  buildComposedInstructions,
  buildInstructions,
  closingLine,
  GENERATION_FIELDS,
  greeting,
  mapAnswersToConfig,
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

  it("gives the composed planner a JSON contract instead of the realtime tool call", () => {
    const instructions = buildComposedInstructions("Adrian");
    GENERATION_FIELDS.forEach((field, index) => {
      expect(instructions).toContain(`${index + 1}. ${field.description}`);
    });
    expect(instructions).toContain("Return exactly ONE JSON object");
    expect(instructions).toContain("missingFields");
    expect(instructions).toContain("Do not call a tool");
    expect(instructions).not.toContain("submit_interview_config");
    expect(instructions).not.toContain("tool_args");
    expect(instructions).not.toContain("call the submit_interview_config tool");
  });

  it("starts the composed planner with the same greeting as the realtime planner", () => {
    const opening = buildComposedInstructions("Adrian", { opening: true });
    expect(opening).toContain(`Start the call by saying exactly: ${greeting("Adrian")}`);
    expect(opening).toContain("Begin your reply with the exact greeting above");
    // Later turns must not repeat the opening greeting.
    expect(buildComposedInstructions("Adrian")).not.toContain(
      "Start the call by saying exactly",
    );
  });

  it("exposes all six tool fields as required", () => {
    expect(TOOL_PARAMETERS.required).toEqual(GENERATION_FIELDS.map((field) => field.name));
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
