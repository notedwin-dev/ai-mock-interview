/**
 * Shared opening script for the interview room.
 *
 * Kept as plain ESM so the Next.js composed room and the standalone LiveKit
 * worker import the SAME greeting and first-turn instructions. The runtimes
 * differ under the hood (a composed turn engine versus a native realtime
 * model), but the candidate's first exchange must not: the interviewer speaks
 * first, greets the candidate, names the evaluation mode in one sentence and
 * asks the first interview question immediately.
 *
 * The realtime agent is the reference behaviour. This module only fixes the
 * opening wording; the role context, question plan, categories and evaluation
 * rules remain owned by the callers.
 */

const FALLBACK_JOB_ROLE = "target role";
const FALLBACK_EVALUATION_MODE = "balanced";

function cleanText(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** The single welcome line both runtimes use before the first question. */
export function interviewGreeting({ jobRole, evaluationMode } = {}) {
  const role = cleanText(jobRole) || FALLBACK_JOB_ROLE;
  const mode = cleanText(evaluationMode) || FALLBACK_EVALUATION_MODE;
  return `Welcome to your ${role} mock interview. We'll use ${mode} evaluation mode.`;
}

/**
 * The complete first interviewer line: the shared greeting followed by the
 * first question. Used by the composed runtime when the first question is
 * already confirmed and needs no model call.
 */
export function interviewOpening({ jobRole, evaluationMode, firstQuestion } = {}) {
  const greeting = interviewGreeting({ jobRole, evaluationMode });
  const question = cleanText(firstQuestion);
  return question ? `${greeting} ${question}` : greeting;
}

/**
 * First-turn instructions for a model that speaks the opening itself (the
 * realtime worker and the composed model fallback). They name the shared
 * greeting verbatim so both paths start with the same words, and they ask the
 * candidate not to wait so the interviewer always opens the exchange.
 */
export function interviewOpeningInstruction({
  jobRole,
  evaluationMode,
  firstQuestion,
} = {}) {
  const greeting = interviewGreeting({ jobRole, evaluationMode });
  const question = cleanText(firstQuestion);
  return [
    "This is the first turn.",
    `Greet the candidate by saying exactly: "${greeting}"`,
    question
      ? `Then ask this first question exactly: "${question}"`
      : "Then ask the first interview question.",
    "Do not wait for the candidate to speak first.",
  ].join(" ");
}
