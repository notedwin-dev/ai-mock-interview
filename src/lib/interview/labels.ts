/**
 * Interview-facing UI copy shared by the candidate rooms and the room APIs.
 *
 * The speech-recognition notices live here because every room and route that
 * can start a microphone reports the same failure, and duplicated literals
 * drift apart between copy-edits.
 */

/**
 * Custom-mode microphone entry requires a speech-recognition provider. The
 * inline typed answer stays available; the notice must ask for setup rather
 * than offering voice as an optional extra.
 */
export const ASR_SETUP_REQUIRED =
  "Speech recognition is not configured for this interview. Set up speech recognition in AI configuration before using the microphone; you can still type your answer.";

/** Speech recognition is configured, but no enabled provider serves it. */
export const ASR_UNAVAILABLE =
  "Speech recognition is not available for this interview. Configure a validated speech-recognition provider in AI configuration; you can still type your answer.";

/** Requirement-facing names are Supportive / Balanced / Rigorous. */
export function evaluationModeLabel(mode: string): string {
  return mode ? mode.charAt(0).toUpperCase() + mode.slice(1) : mode;
}
