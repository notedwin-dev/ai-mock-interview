/**
 * Candidate-facing wording and assessment-unit lookup for the interview
 * transcript. Storage-level message kinds never reach the UI directly.
 */
import type { TranscriptEntry } from "@/lib/interview/room";

export function messageKindLabel(message: TranscriptEntry): string {
  if (message.speakerType === "candidate") return "Answer";
  if (message.messageKind === "primary_question") return "Question";
  if (message.messageKind === "follow_up_question") return "Follow-up";
  return "Interviewer";
}

/**
 * The latest assessment unit present in a transcript, or null before the first
 * unit opens. Used to keep a retried answer in the unit it actually answered.
 */
export function latestUnitId(messages: TranscriptEntry[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].assessmentUnitId) return messages[i].assessmentUnitId;
  }
  return null;
}

/**
 * Rolling two-line transcript for the interview panels: persisted turns plus
 * the live ASR draft while it is non-empty.
 */
export function interviewTranscriptLines(
  messages: readonly TranscriptEntry[],
  liveCaption: string,
): { speaker: string; text: string }[] {
  const lines = messages.map((message) => ({
    speaker: message.speakerType === "candidate" ? "You" : "Interviewer",
    text: message.contentText,
  }));
  const draft = liveCaption.trim();
  if (draft) lines.push({ speaker: "You", text: draft });
  return lines.slice(-2);
}

/**
 * A live-answer retry must still describe the newest thing in the transcript.
 * A later assessment unit means the original unit was closed, and any later
 * candidate turn or interviewer question (even in the same unit) means the room
 * has moved on, so replaying the old answer would create an out-of-order turn.
 */
export function canRetryLiveAnswer(
  messages: readonly TranscriptEntry[],
  retry: { unitId: string | null; lastSequence: number },
): boolean {
  return !messages.some((message) => {
    if (message.sequenceNumber <= retry.lastSequence) return false;
    // A different non-null unit was opened after the answer was captured.
    if (
      Boolean(message.assessmentUnitId) &&
      message.assessmentUnitId !== retry.unitId
    ) {
      return true;
    }
    // Same-unit follow-ups and newer candidate answers make the old answer
    // stale even though the assessment unit id has not changed.
    if (message.speakerType === "candidate") return true;
    return (
      message.speakerType === "interviewer" &&
      (message.messageKind === "primary_question" ||
        message.messageKind === "follow_up_question")
    );
  });
}
