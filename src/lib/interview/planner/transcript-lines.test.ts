import { describe, expect, it } from "vitest";
import {
  plannerConversationLines,
  plannerTranscriptLines,
  selectRepeatText,
  spokenAnswerKey,
} from "./transcript-lines";

describe("planner rolling transcript", () => {
  it("keeps the full conversation including the live draft for the overlay", () => {
    const lines = plannerConversationLines(
      [
        { role: "agent", content: "One" },
        { role: "candidate", content: "Two" },
        { role: "agent", content: "Three" },
      ],
      "  Four  ",
      false,
    );
    expect(lines).toEqual([
      { speaker: "Interviewer", text: "One" },
      { speaker: "You", text: "Two" },
      { speaker: "Interviewer", text: "Three" },
      { speaker: "You", text: "Four" },
    ]);
    expect(plannerTranscriptLines(
      [
        { role: "agent", content: "One" },
        { role: "candidate", content: "Two" },
        { role: "agent", content: "Three" },
      ],
      "  Four  ",
      false,
    )).toEqual([
      { speaker: "Interviewer", text: "Three" },
      { speaker: "You", text: "Four" },
    ]);
  });

  it("maps roles and keeps only the two latest lines", () => {
    const lines = plannerTranscriptLines(
      [
        { role: "agent", content: "One" },
        { role: "candidate", content: "Two" },
        { role: "agent", content: "Three" },
      ],
      "",
      false,
    );
    expect(lines).toEqual([
      { speaker: "You", text: "Two" },
      { speaker: "Interviewer", text: "Three" },
    ]);
  });

  it("adds the live draft only while the planner is not thinking", () => {
    const messages = [{ role: "agent" as const, content: "Question" }];
    expect(plannerTranscriptLines(messages, "  My answer  ", false)).toEqual([
      { speaker: "Interviewer", text: "Question" },
      { speaker: "You", text: "My answer" },
    ]);
    expect(plannerTranscriptLines(messages, "My answer", true)).toEqual([
      { speaker: "Interviewer", text: "Question" },
    ]);
    expect(plannerTranscriptLines(messages, "   ", false)).toEqual([
      { speaker: "Interviewer", text: "Question" },
    ]);
  });
});

describe("planner repeat line selection", () => {
  it("prefers the newest planner line, then the stream, then persistence", () => {
    expect(
      selectRepeatText({
        lastPlannerCaption: "latest",
        liveCaption: { speaker: "agent", text: "stream" },
        persistedCaption: { speaker: "agent", text: "persisted" },
      }),
    ).toBe("latest");
    expect(
      selectRepeatText({
        lastPlannerCaption: null,
        liveCaption: { speaker: "agent", text: "stream" },
        persistedCaption: { speaker: "agent", text: "persisted" },
      }),
    ).toBe("stream");
    expect(
      selectRepeatText({
        lastPlannerCaption: null,
        liveCaption: null,
        persistedCaption: { speaker: "agent", text: "persisted" },
      }),
    ).toBe("persisted");
  });

  it("never repeats a candidate caption", () => {
    expect(
      selectRepeatText({
        lastPlannerCaption: null,
        liveCaption: { speaker: "candidate", text: "my answer" },
        persistedCaption: { speaker: "candidate", text: "my answer" },
      }),
    ).toBeNull();
  });
});

describe("spokenAnswerKey", () => {
  it("normalises case and punctuation for duplicate detection", () => {
    expect(spokenAnswerKey("Hello, World!")).toBe("hello world");
    expect(spokenAnswerKey("  Hello   world  ")).toBe("hello world");
    expect(spokenAnswerKey("café — déjà vu")).toBe("café déjà vu");
  });
});
