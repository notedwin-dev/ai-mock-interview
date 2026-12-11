import { describe, expect, it, vi } from "vitest";
import {
  buildComposedInstructions,
  closingLine,
  COMPOSED_READY_LINE,
  greeting,
} from "../generation-contract.mjs";
import {
  interviewGreeting,
  interviewOpeningInstruction,
} from "../interview-opening.mjs";
import {
  INTERVIEWER_CLOSING,
  PLANNER_READY_LINE,
  interviewerScript,
  openingInstruction,
  plannerScript,
  scriptForKind,
  type InterviewerScriptOptions,
  type PlannerScriptOptions,
} from "./script";

const noop = async () => {};

describe("planner script", () => {
  it.each(["Adrian", "Ada Lovelace", "  Grace  ", "", null] as const)(
    "greets %s with the shared greeting verbatim",
    (name) => {
      const script = plannerScript({ candidateName: null, complete: noop });
      expect(script.greeting(name)).toBe(greeting(name ?? undefined));
    },
  );

  it("uses the stored candidate name when greeting is called without one", () => {
    const script = plannerScript({ candidateName: "Adrian", complete: noop });
    expect(script.greeting()).toBe(greeting("Adrian"));
    expect(script.greeting()).toBe(
      "Hello, Adrian! Let's prepare your interview. I'll ask you a few questions and generate a perfect interview just for you. Are you ready?",
    );
  });

  it("closes with the exact shared composed ready line", () => {
    const script = plannerScript({ candidateName: "Adrian", complete: noop });
    expect(COMPOSED_READY_LINE).toBe(
      "Your interview plan is ready to review. Thank you for the call.",
    );
    expect(PLANNER_READY_LINE).toBe(COMPOSED_READY_LINE);
    expect(script.closing).toBe(COMPOSED_READY_LINE);
  });

  it("does not gate on a separate ready cue yet", () => {
    expect(plannerScript({ complete: noop }).asksReady).toBe(false);
  });

  it("gives the composed model the shared planner instructions for the first turn", () => {
    const script = plannerScript({ candidateName: "Adrian", complete: noop });
    expect(openingInstruction(script)).toBe(buildComposedInstructions("Adrian", { opening: true }));
    expect(openingInstruction(script)).toContain(greeting("Adrian"));
  });
});

describe("interviewer script", () => {
  it.each([
    ["Backend Engineer", "rigorous"],
    ["Product Manager", "supportive"],
    ["Developer", "balanced"],
  ] as const)("greets with the shared %s / %s line verbatim", (jobRole, evaluationMode) => {
    const script = interviewerScript({ jobRole, evaluationMode, complete: noop });
    expect(script.greeting()).toBe(interviewGreeting({ jobRole, evaluationMode }));
  });

  it("instructs the composed model with the shared opening instruction", () => {
    const script = interviewerScript({
      jobRole: "Backend Engineer",
      evaluationMode: "rigorous",
      complete: noop,
    });
    expect(openingInstruction(script, { firstQuestion: "What is a closure?" })).toBe(
      interviewOpeningInstruction({
        jobRole: "Backend Engineer",
        evaluationMode: "rigorous",
        firstQuestion: "What is a closure?",
      }),
    );
    const instruction = openingInstruction(script, { firstQuestion: "What is a closure?" });
    expect(instruction).toContain(script.greeting());
    expect(instruction).toContain('Then ask this first question exactly: "What is a closure?"');
    expect(instruction).toMatch(/do not wait for the candidate to speak first/i);
  });

  it("closes with the interview room's approved completion line", () => {
    const script = interviewerScript({
      jobRole: "Backend Engineer",
      evaluationMode: "rigorous",
      complete: noop,
    });
    expect(INTERVIEWER_CLOSING).toBe("Thank you for your time. That concludes the interview.");
    expect(script.closing).toBe(INTERVIEWER_CLOSING);
  });

  it("does not reuse the planner's generated-plan line in the interview room", () => {
    // closingLine() announces that the interview has just been generated, which
    // is true for the planner only; the room was generated before the call.
    expect(INTERVIEWER_CLOSING).not.toBe(closingLine());
  });

  it("does not claim a ready pause no transport waits for", () => {
    const script = interviewerScript({
      jobRole: "Developer",
      evaluationMode: "balanced",
      complete: noop,
    });
    expect(script.asksReady).toBe(false);
    // The greeting is the shared opening wording and does not ask the
    // candidate to confirm readiness, so `asksReady` cannot honestly be true.
    expect(script.greeting()).toBe(
      interviewGreeting({ jobRole: "Developer", evaluationMode: "balanced" }),
    );
    expect(script.greeting()).not.toMatch(/ready/i);
  });
});

describe("script selection", () => {
  it("builds the script that matches the kind", () => {
    const planner = scriptForKind("planner", { candidateName: "Adrian", complete: noop });
    const interviewer = scriptForKind("interviewer", {
      jobRole: "Developer",
      evaluationMode: "balanced",
      complete: noop,
    });
    expect(planner.kind).toBe("planner");
    expect(interviewer.kind).toBe("interviewer");
  });

  it("refuses interviewer options for a planner script at runtime", () => {
    const options = {
      jobRole: "Developer",
      evaluationMode: "balanced",
      complete: noop,
    } as unknown as PlannerScriptOptions;
    expect(() => scriptForKind("planner", options)).toThrow(TypeError);
  });

  it("refuses planner options for an interviewer script at runtime", () => {
    const options = { candidateName: "Adrian", complete: noop } as unknown as InterviewerScriptOptions;
    expect(() => scriptForKind("interviewer", options)).toThrow(TypeError);
  });

  it("refuses interviewer options for a planner script at the type level", () => {
    expect(() => {
      // @ts-expect-error a planner script must not accept jobRole/evaluationMode
      scriptForKind("planner", {
        jobRole: "Developer",
        evaluationMode: "balanced",
        complete: noop,
      });
    }).toThrow(TypeError);
  });
});

describe("completion action", () => {
  it("calls the injected complete once when the save succeeds", async () => {
    const complete = vi.fn(async () => {});
    const script = plannerScript({ candidateName: "Adrian", complete });
    await script.complete();
    await script.complete();
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("shares one in-flight save between concurrent complete calls", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const complete = vi.fn(() => gate);
    const script = interviewerScript({
      jobRole: "Developer",
      evaluationMode: "balanced",
      complete,
    });
    const first = script.complete();
    const second = script.complete();
    release?.();
    await Promise.all([first, second]);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("propagates a rejected complete and leaves the save retryable", async () => {
    const failure = new Error("save failed");
    const complete = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(undefined);
    const script = interviewerScript({
      jobRole: "Developer",
      evaluationMode: "balanced",
      complete,
    });

    await expect(script.complete()).rejects.toBe(failure);
    expect(complete).toHaveBeenCalledTimes(1);

    await expect(script.complete()).resolves.toBeUndefined();
    expect(complete).toHaveBeenCalledTimes(2);
  });
});
