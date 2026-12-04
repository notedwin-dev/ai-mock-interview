import { describe, expect, it } from "vitest";
import { canRetryLiveAnswer, interviewTranscriptLines, latestUnitId, messageKindLabel } from "./messages";
import type { TranscriptEntry } from "@/lib/interview/room";

function entry(overrides: Partial<TranscriptEntry>): TranscriptEntry {
  return {
    sequenceNumber: 1,
    speakerType: "interviewer",
    messageKind: "primary_question",
    contentText: "Tell me about yourself",
    assessmentUnitId: null,
    ...overrides,
  };
}

describe("interview transcript labels", () => {
  it("labels candidate turns as answers", () => {
    expect(messageKindLabel(entry({ speakerType: "candidate" }))).toBe("Answer");
  });

  it("labels interviewer primary and follow-up questions", () => {
    expect(messageKindLabel(entry({ messageKind: "primary_question" }))).toBe("Question");
    expect(messageKindLabel(entry({ messageKind: "follow_up_question" }))).toBe("Follow-up");
    expect(messageKindLabel(entry({ messageKind: "opening" }))).toBe("Interviewer");
  });
});

describe("latestUnitId", () => {
  it("returns null before the first assessment unit", () => {
    expect(latestUnitId([])).toBeNull();
    expect(latestUnitId([entry({ assessmentUnitId: null })])).toBeNull();
  });

  it("returns the most recent non-null unit", () => {
    expect(
      latestUnitId([
        entry({ sequenceNumber: 1, assessmentUnitId: "u1" }),
        entry({ sequenceNumber: 2, assessmentUnitId: null }),
        entry({ sequenceNumber: 3, assessmentUnitId: "u2" }),
        entry({ sequenceNumber: 4, assessmentUnitId: null }),
      ]),
    ).toBe("u2");
  });
});

describe("interview panel transcript", () => {
  it("maps roles and appends the live draft, keeping two lines", () => {
    expect(
      interviewTranscriptLines(
        [
          entry({ sequenceNumber: 1, speakerType: "interviewer", contentText: "Question" }),
          entry({ sequenceNumber: 2, speakerType: "candidate", contentText: "Answer" }),
        ],
        "  partial answer  ",
      ),
    ).toEqual([
      { speaker: "You", text: "Answer" },
      { speaker: "You", text: "partial answer" },
    ]);
  });
});

describe("canRetryLiveAnswer", () => {
  const retry = { unitId: "u1", lastSequence: 2 };

  it("allows a retry when the only later turn is a non-question remark", () => {
    expect(
      canRetryLiveAnswer(
        [
          entry({ sequenceNumber: 1, assessmentUnitId: "u1" }),
          entry({ sequenceNumber: 2, assessmentUnitId: "u1" }),
          entry({
            sequenceNumber: 3,
            assessmentUnitId: null,
            messageKind: "opening",
          }),
        ],
        retry,
      ),
    ).toBe(true);
  });

  it("blocks a retry after a later assessment unit opens", () => {
    expect(
      canRetryLiveAnswer(
        [
          entry({ sequenceNumber: 1, assessmentUnitId: "u1" }),
          entry({ sequenceNumber: 2, assessmentUnitId: "u1" }),
          entry({ sequenceNumber: 3, assessmentUnitId: "u2" }),
        ],
        retry,
      ),
    ).toBe(false);
  });

  it("blocks a retry after a newer candidate answer in the same unit", () => {
    expect(
      canRetryLiveAnswer(
        [
          entry({ sequenceNumber: 1, assessmentUnitId: "u1" }),
          entry({ sequenceNumber: 2, assessmentUnitId: "u1", speakerType: "candidate" }),
          entry({
            sequenceNumber: 3,
            assessmentUnitId: "u1",
            speakerType: "candidate",
            messageKind: "answer",
          }),
        ],
        retry,
      ),
    ).toBe(false);
  });

  it("blocks a retry after a same-unit follow-up question", () => {
    expect(
      canRetryLiveAnswer(
        [
          entry({ sequenceNumber: 1, assessmentUnitId: "u1" }),
          entry({ sequenceNumber: 2, assessmentUnitId: "u1", speakerType: "candidate" }),
          entry({
            sequenceNumber: 3,
            assessmentUnitId: "u1",
            messageKind: "follow_up_question",
          }),
        ],
        retry,
      ),
    ).toBe(false);
  });

  it("ignores units that existed before the answer was captured", () => {
    expect(
      canRetryLiveAnswer(
        [
          entry({ sequenceNumber: 1, assessmentUnitId: "u0" }),
          entry({ sequenceNumber: 2, assessmentUnitId: "u1" }),
        ],
        retry,
      ),
    ).toBe(true);
  });
});
