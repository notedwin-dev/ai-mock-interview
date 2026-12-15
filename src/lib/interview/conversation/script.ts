/**
 * Conversation scripts: the content of each surface and the completion action.
 *
 * This module is intentionally pure content. It imports the shared prompt
 * modules (which are plain ESM) and nothing else: no React, no provider
 * configuration, no transport, no fetch and no database. A script cannot change
 * how a conversation behaves; it only decides what is said and what to save
 * when the conversation is complete.
 */

import {
  buildComposedInstructions,
  COMPOSED_READY_LINE,
  greeting,
} from "@/lib/interview/generation-contract.mjs";
import {
  interviewGreeting,
  interviewOpeningInstruction,
} from "@/lib/interview/interview-opening.mjs";
import type { ConversationKind, ConversationScript } from "./contract";

/**
 * The planner's completion line, spoken only after the plan has been saved.
 *
 * Imported from the shared prompt module so the instruction the model receives
 * and the sentence the candidate hears are one string. The interview room uses
 * its own closing on purpose (see INTERVIEWER_CLOSING below).
 */
export const PLANNER_READY_LINE = COMPOSED_READY_LINE;

/**
 * The interview room's completion line, spoken only after the evaluation has
 * been saved.
 *
 * This deliberately differs from `closingLine()` in `generation-contract.mjs`
 * ("Your interview has been generated..."), which belongs to the planner and
 * announces that a plan now exists. In the interview room the interview was
 * generated before the call; repeating that line would be false. This sentence
 * is the approved terminal wording already used by the room
 * (`src/lib/interview/room.ts`, the over-budget close), so the unification
 * keeps the words the candidate already hears instead of inventing a new one.
 */
export const INTERVIEWER_CLOSING =
  "Thank you for your time. That concludes the interview.";

export interface PlannerScriptOptions {
  /** Default name for `greeting()`; `greeting()` may still override it. */
  candidateName?: string | null;
  /** Persists the plan. Called once for a successful completion. */
  complete: () => Promise<void>;
}

export interface InterviewerScriptOptions {
  jobRole: string;
  evaluationMode: string;
  /**
   * Carried for parity with the planner. The approved interview greeting names
   * the role and evaluation mode, not the candidate, so this is not spoken.
   */
  candidateName?: string | null;
  /** Persists the evaluation. Called once for a successful completion. */
  complete: () => Promise<void>;
}

/** Options for the composed model's first interviewer turn. */
export interface InterviewerOpeningOptions {
  /** The confirmed first question. When absent the model asks its own. */
  firstQuestion?: string;
}

export interface PlannerScript extends ConversationScript {
  readonly kind: "planner";
  readonly candidateName: string | null;
  /** The realtime planner's greeting already asks "Are you ready?" itself. */
  readonly asksReady: false;
  readonly closing: typeof PLANNER_READY_LINE;
  greeting(candidateName?: string | null): string;
}

export interface InterviewerScript extends ConversationScript {
  readonly kind: "interviewer";
  readonly jobRole: string;
  readonly evaluationMode: string;
  readonly candidateName: string | null;
  /**
   * No transport gates the first question on a ready cue: the composed
   * transport returns the greeting and the first question from the same
   * opening request, and the realtime worker speaks both from its opening
   * instruction. The greeting does not ask whether the candidate is ready, so
   * claiming a ready pause here would be false.
   */
  readonly asksReady: false;
  readonly closing: typeof INTERVIEWER_CLOSING;
  greeting(): string;
}

function normalizeName(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Runs the completion action once, but never turns a failure into a dead end:
 * concurrent calls share the in-flight save, a successful save is final, and a
 * rejected save may be retried. The hook owns when to call it; the script owns
 * that a persisted conversation is never saved twice and a failed one is not
 * reported as complete.
 */
function singleFlight(action: () => Promise<void>): () => Promise<void> {
  let pending: Promise<void> | null = null;
  let saved = false;

  return async () => {
    if (saved) return;
    if (!pending) {
      pending = action().then(
        () => {
          saved = true;
        },
        (error: unknown) => {
          pending = null;
          throw error;
        },
      );
    }
    return pending;
  };
}

export function plannerScript(options: PlannerScriptOptions): PlannerScript {
  const candidateName = normalizeName(options.candidateName);
  return {
    kind: "planner",
    candidateName,
    // The shared greeting is the single source: the same words the realtime
    // worker speaks and the composed prompt quotes verbatim.
    greeting: (name = candidateName) => greeting(name ?? undefined),
    // The realtime planner's greeting already ends with "Are you ready?", so
    // the transport does not gate on a separate ready cue yet. The flag is the
    // switch: flip it to true once both transports deliver the pause, and no
    // provider branch needs to change.
    asksReady: false,
    closing: PLANNER_READY_LINE,
    complete: singleFlight(options.complete),
  };
}

export function interviewerScript(options: InterviewerScriptOptions): InterviewerScript {
  return {
    kind: "interviewer",
    jobRole: options.jobRole,
    evaluationMode: options.evaluationMode,
    candidateName: normalizeName(options.candidateName),
    // Same approved opening line as the composed room and the realtime worker.
    greeting: () =>
      interviewGreeting({ jobRole: options.jobRole, evaluationMode: options.evaluationMode }),
    // The opening line is followed by the first question in the same turn; no
    // transport waits for a separate ready cue, so the script must not claim
    // one. The shared opening wording stays single-sourced in
    // interview-opening.mjs and generation-contract.mjs.
    asksReady: false,
    closing: INTERVIEWER_CLOSING,
    complete: singleFlight(options.complete),
  };
}

export function scriptForKind(kind: "planner", options: PlannerScriptOptions): PlannerScript;
export function scriptForKind(
  kind: "interviewer",
  options: InterviewerScriptOptions,
): InterviewerScript;
export function scriptForKind(
  kind: ConversationKind,
  options: PlannerScriptOptions | InterviewerScriptOptions,
): PlannerScript | InterviewerScript {
  switch (kind) {
    case "planner":
      if ("jobRole" in options || "evaluationMode" in options) {
        throw new TypeError(
          "A planner script does not accept interviewer options (jobRole/evaluationMode).",
        );
      }
      return plannerScript(options);
    case "interviewer":
      if (!("jobRole" in options) || !("evaluationMode" in options)) {
        throw new TypeError(
          "An interviewer script requires interviewer options (jobRole/evaluationMode).",
        );
      }
      return interviewerScript(options);
    default: {
      const unknown: never = kind;
      throw new TypeError(`Unknown conversation kind: ${String(unknown)}`);
    }
  }
}

/**
 * The exact first-turn instruction a composed model must receive, so no caller
 * writes its own opening prompt.
 *
 * The planner uses the same composed instruction set as the existing composed
 * planner, including the opening turn; the interviewer uses the shared
 * first-turn instruction so the model says the greeting and asks the first
 * question without waiting for the candidate to speak.
 */
export function openingInstruction(script: PlannerScript): string;
export function openingInstruction(
  script: InterviewerScript,
  options?: InterviewerOpeningOptions,
): string;
export function openingInstruction(
  script: PlannerScript | InterviewerScript,
  options: InterviewerOpeningOptions = {},
): string {
  if (script.kind === "planner") {
    return buildComposedInstructions(script.candidateName ?? undefined, { opening: true });
  }
  return interviewOpeningInstruction({
    jobRole: script.jobRole,
    evaluationMode: script.evaluationMode,
    firstQuestion: options.firstQuestion,
  });
}
