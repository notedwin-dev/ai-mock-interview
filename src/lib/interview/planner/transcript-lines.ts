/**
 * Pure transcript and repeat-line helpers for the planner adapters.
 */

export interface PlannerMessage {
  role: "agent" | "candidate";
  content: string;
}

export interface PlannerTranscriptLine {
  speaker: string;
  text: string;
}

/**
 * Full planner conversation, including the live interim draft while the
 * candidate speaks. The overlay renders every line; the panels render the last
 * two via `plannerTranscriptLines`.
 */
export function plannerConversationLines(
  messages: readonly PlannerMessage[],
  liveDraft: string,
  busy: boolean,
): PlannerTranscriptLine[] {
  const lines: PlannerTranscriptLine[] = messages.map((message) => ({
    speaker: message.role === "agent" ? "Interviewer" : "You",
    text: message.content,
  }));
  const draft = liveDraft.trim();
  if (draft && !busy) lines.push({ speaker: "You", text: draft });
  return lines;
}

/**
 * Rolling two-line transcript: the live interim draft is active while the
 * candidate speaks; once the planner replies its line becomes the last one.
 */
export function plannerTranscriptLines(
  messages: readonly PlannerMessage[],
  liveDraft: string,
  busy: boolean,
): PlannerTranscriptLine[] {
  return plannerConversationLines(messages, liveDraft, busy).slice(-2);
}

export interface PlannerCaption {
  speaker: "agent" | "candidate";
  text: string;
}

/**
 * Repeat planner speech only. The persisted caption may be a candidate answer,
 * and the live transcription stream can hold the only planner line before
 * persistence catches up; never fall back to candidate text.
 */
export function selectRepeatText(input: {
  lastPlannerCaption: string | null;
  liveCaption: PlannerCaption | null;
  persistedCaption: PlannerCaption | null;
}): string | null {
  const streamText = input.liveCaption?.speaker === "agent" ? input.liveCaption.text : null;
  const persisted = input.persistedCaption?.speaker === "agent" ? input.persistedCaption.text : null;
  return input.lastPlannerCaption ?? streamText ?? persisted;
}

/** Normalised key used to discard a duplicate decisive utterance within 10s. */
export function spokenAnswerKey(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
