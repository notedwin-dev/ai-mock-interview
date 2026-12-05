import { X_GOOG_API_KEY_HEADER } from "@/lib/utils/constants";
import { withDeadline } from "@/lib/utils/deadline";

/**
 * Semantic end-of-turn decision for the custom/composed planner. Google's
 * Decisions API listens to the last spoken window and answers three `noul`
 * questions in ONE request; the thresholds that turn those
 * scores into a commit decision live HERE, in code, where they are testable.
 *
 * Wire facts (official docs, verified 2026-11-30):
 * - POST https://generativelanguage.googleapis.com/v1beta/decisions
 * - header `x-goog-api-key`, JSON body, exact model id `gemini-decision-1`.
 * - `input` blocks may be `{ type: "audio", data: <base64>, mime_type: ... }`
 *   and `{ type: "text", text: ... }`. We send raw 16 kHz mono 16-bit PCM as
 *   `audio/l16` (no WAV wrapper: the live stream already produces exactly that
 *   format), optionally preceded by the accumulated transcript for context.
 * - `answers.<key>` is `{ type: "noul", noul: 0.01..0.99, confidence: 0..1 }`.
 * - Free tier: 200 RPM / 50,000 TPM / 10,000 RPD. A rate-limit response is a
 *   normal failure here: we return null and the caller keeps its timed-grace
 *   fallback, never a silent provider switch.
 *
 * The installed @google/genai (2.32.0) has no `decisions.create`, so this is a
 * direct REST call with an injectable fetchImpl. The key is admin-configured
 * platform configuration (decisions-env.ts), never a candidate credential, so
 * candidates do not bear the cost. It is used only for this outbound request:
 * no key, response body or transcript is ever logged, and
 * every failure mode returns the SAME fixed result (null) without an error
 * message that could leak provider data to the client.
 */

/** Exact Decisions model id. Never substitute or append an `s`. */
export const DECISIONS_MODEL_ID = "gemini-decision-1";
const DECISIONS_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
/** Exported so stream teardown can bound how long it waits for a decision. */
export const DECISION_TIMEOUT_MS = 10_000;

/** Complete only when all three signals agree. Named so reviews can tune them. */
export const TURN_COMPLETE_MIN = 0.7;
export const THINKING_PAUSE_MAX = 0.4;
export const FILLER_ONLY_MAX = 0.4;

/** Yield the floor only for a confident turn-take that is not a backchannel. */
export const BARGE_IN_MIN = 0.75;
export const BACKCHANNEL_MAX = 0.35;

export type TurnQuestionKey = "is_turn_complete" | "is_thinking_pause" | "is_filler_only";

export type TurnScores = Record<TurnQuestionKey, number>;

export interface TurnDecision {
  /** The combined, thresholded decision. */
  complete: boolean;
  /** Raw `noul` scores, retained for diagnostics that stay server-side. */
  scores: TurnScores;
  /** Injectable clock value, so callers/tests can pin when this was decided. */
  decidedAt: number;
}

export interface TurnDecisionInput {
  apiKey: string;
  /** Base64 of raw 16 kHz mono 16-bit PCM (the ASR stream's window format). */
  pcmBase64: string;
  mimeType: string;
  transcript?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export type BargeInQuestionKey = "is_backchannel" | "is_taking_turn";

export interface BargeInScores {
  is_backchannel: number;
  is_taking_turn: number;
}

export interface BargeInDecision {
  /** True only when the candidate is confidently taking the floor, not backchanneling. */
  yield: boolean;
  /** Raw `noul` scores, retained for diagnostics that stay server-side. */
  scores: BargeInScores;
  /** Injectable clock value, so callers/tests can pin when this was decided. */
  decidedAt: number;
}

export interface BargeInInput {
  apiKey: string;
  /** Base64 of raw 16 kHz mono 16-bit PCM (the ASR stream's window format). */
  pcmBase64: string;
  mimeType: string;
  transcript?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface NoulQuestion {
  type: "noul";
  instructions: string;
  criteria: { true_description: string; false_description: string };
}

const QUESTIONS: Record<TurnQuestionKey, NoulQuestion> = {
  is_turn_complete: {
    type: "noul",
    instructions:
      "Decide whether the candidate has finished their answer to the current interview question. Judge from the audio, using the transcript only as context.",
    criteria: {
      true_description:
        "The answer is finished: the speaker has completed a thought or sentence, with a clear falling intonation or a settled end-of-utterance, and is waiting for the interviewer.",
      false_description:
        "The answer is still in progress: the sentence is grammatically unfinished, speech continues, or the pause is only a breath within the same thought.",
    },
  },
  is_thinking_pause: {
    type: "noul",
    instructions:
      "Decide whether the current quiet stretch is the candidate thinking in the middle of an answer, rather than the end of the answer.",
    criteria: {
      true_description:
        "A mid-answer thinking pause: the candidate has paused to gather or search for words and is likely to continue the same answer shortly.",
      false_description:
        "Not a thinking pause: the candidate has concluded the answer or has stopped speaking altogether.",
    },
  },
  is_filler_only: {
    type: "noul",
    instructions:
      "Decide whether the audible answer contains no substantive content beyond filler or backchannel sounds.",
    criteria: {
      true_description:
        "Only filler or backchannel (for example 'um', 'uh', 'mm-hmm', 'okay', or a brief cough) with no answer to the question.",
      false_description:
        "The candidate said something substantive, even if short, hesitant, or delivered after a filler.",
    },
  },
};

const BARGE_IN_QUESTIONS: Record<BargeInQuestionKey, NoulQuestion> = {
  is_backchannel: {
    type: "noul",
    instructions:
      "Decide whether the candidate audio is only a brief acknowledgement or backchannel while the interviewer is speaking, rather than a substantive contribution.",
    criteria: {
      true_description:
        "Only a brief acknowledgement or backchannel (for example 'uh-huh', 'mm-hm', 'yeah', 'right', 'okay', or a short laugh). It carries no substantive contribution and does not ask the interviewer to stop.",
      false_description:
        "The candidate said something substantive or is trying to take the conversational floor, even if short or hesitant.",
    },
  },
  is_taking_turn: {
    type: "noul",
    instructions:
      "Decide whether the candidate is trying to take the conversational floor while the interviewer is speaking.",
    criteria: {
      true_description:
        "An attempt to take the turn: the candidate interrupts or objects (for example 'wait', 'hold on', 'can I stop you', 'I don't understand') or makes a substantive correction.",
      false_description:
        "Not an attempt to take the turn: the candidate is only acknowledging the interviewer, making a brief backchannel sound, or remaining silent.",
    },
  },
};

const BARGE_IN_CONTEXT =
  "The interviewer is currently speaking. The candidate audio may be a brief backchannel acknowledgement or an attempt to take the conversational floor.";

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

function isValidPcm(pcmBase64: string): boolean {
  if (!pcmBase64 || pcmBase64.length % 4 !== 0 || !BASE64_PATTERN.test(pcmBase64)) {
    return false;
  }
  try {
    return atob(pcmBase64).length % 2 === 0;
  } catch {
    return false;
  }
}

function readScore(answers: unknown, key: string): number | null {
  if (!answers || typeof answers !== "object") return null;
  const answer = (answers as Record<string, unknown>)[key];
  if (!answer || typeof answer !== "object") return null;
  const value = answer as Record<string, unknown>;
  if (value.type !== "noul") return null;
  const noul = value.noul;
  const confidence = value.confidence;
  if (typeof noul !== "number" || !Number.isFinite(noul) || noul < 0.01 || noul > 0.99) return null;
  if (
    typeof confidence !== "number" ||
    !Number.isFinite(confidence) ||
    confidence < 0 ||
    confidence > 1
  ) {
    return null;
  }
  return noul;
}

function readScores(payload: unknown): TurnScores | null {
  if (!payload || typeof payload !== "object") return null;
  const answers = (payload as Record<string, unknown>).answers;
  const complete = readScore(answers, "is_turn_complete");
  const thinking = readScore(answers, "is_thinking_pause");
  const filler = readScore(answers, "is_filler_only");
  if (complete === null || thinking === null || filler === null) return null;
  return {
    is_turn_complete: complete,
    is_thinking_pause: thinking,
    is_filler_only: filler,
  };
}

function readBargeInScores(payload: unknown): BargeInScores | null {
  if (!payload || typeof payload !== "object") return null;
  const answers = (payload as Record<string, unknown>).answers;
  const backchannel = readScore(answers, "is_backchannel");
  const taking = readScore(answers, "is_taking_turn");
  if (backchannel === null || taking === null) return null;
  return { is_backchannel: backchannel, is_taking_turn: taking };
}

/**
 * POST one Decisions request and return the parsed JSON, or null on every
 * failure. ONE deadline covers connect, headers AND body consumption: a
 * provider can acknowledge promptly and then stall mid-body.
 */
async function postDecisions(input: {
  apiKey: string;
  body: string;
  fetchImpl: typeof fetch;
}): Promise<unknown | null> {
  const { apiKey, body, fetchImpl } = input;
  const deadline = AbortSignal.timeout(DECISION_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetchImpl(DECISIONS_URL, {
      method: "POST",
      headers: { [X_GOOG_API_KEY_HEADER]: apiKey, "content-type": "application/json" },
      body,
      signal: deadline,
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;

  try {
    return await withDeadline(response.json(), deadline);
  } catch {
    return null;
  }
}

/**
 * Ask the Decisions API once and combine the three answers with fixed
 * thresholds. Returns null on EVERY failure (timeout, non-2xx, malformed or
 * suspicious response) so the caller can fall back to timed grace + "Done
 * speaking" without ever seeing provider internals.
 */
export async function decideTurnCompletion(
  input: TurnDecisionInput,
): Promise<TurnDecision | null> {
  const { apiKey, pcmBase64, mimeType, transcript, fetchImpl = fetch, now = Date.now } = input;
  if (!apiKey || !mimeType || !isValidPcm(pcmBase64)) {
    return null;
  }

  const text = transcript?.trim();
  const body = JSON.stringify({
    model: DECISIONS_MODEL_ID,
    input: [
      ...(text ? [{ type: "text", text }] : []),
      { type: "audio", data: pcmBase64, mime_type: mimeType },
    ],
    questions: QUESTIONS,
  });

  const payload = await postDecisions({ apiKey, body, fetchImpl });
  if (payload === null) return null;
  const scores = readScores(payload);
  if (!scores) return null;

  return {
    complete:
      scores.is_turn_complete >= TURN_COMPLETE_MIN &&
      scores.is_thinking_pause <= THINKING_PAUSE_MAX &&
      scores.is_filler_only <= FILLER_ONLY_MAX,
    scores,
    decidedAt: now(),
  };
}

/**
 * Early barge-in decision, run on ASR partials while the interviewer is still
 * speaking. A backchannel ("uh-huh") must not stop the interviewer; a real
 * interruption ("wait, hold on") must. Same endpoint, model, deadline and
 * fail-closed contract as `decideTurnCompletion`: any failure yields null and
 * the caller leaves the interviewer playing.
 */
export async function decideBargeIn(
  input: BargeInInput,
): Promise<BargeInDecision | null> {
  const { apiKey, pcmBase64, mimeType, transcript, fetchImpl = fetch, now = Date.now } = input;
  if (!apiKey || !mimeType || !isValidPcm(pcmBase64)) {
    return null;
  }

  const text = transcript?.trim();
  const body = JSON.stringify({
    model: DECISIONS_MODEL_ID,
    input: [
      {
        type: "text",
        text: text ? `${BARGE_IN_CONTEXT} Candidate transcript so far: ${text}` : BARGE_IN_CONTEXT,
      },
      { type: "audio", data: pcmBase64, mime_type: mimeType },
    ],
    questions: BARGE_IN_QUESTIONS,
  });

  const payload = await postDecisions({ apiKey, body, fetchImpl });
  if (payload === null) return null;
  const scores = readBargeInScores(payload);
  if (!scores) return null;

  return {
    yield: scores.is_taking_turn >= BARGE_IN_MIN && scores.is_backchannel <= BACKCHANNEL_MAX,
    scores,
    decidedAt: now(),
  };
}
