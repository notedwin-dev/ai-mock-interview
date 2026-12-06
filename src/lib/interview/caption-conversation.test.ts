import { describe, expect, it } from "vitest";
import {
  appendCaptionLine,
  orderedCaptionLines,
  reconcileCaptionHistory,
  type CaptionConversationLine,
} from "@/lib/interview/caption-conversation";

describe("appendCaptionLine dedupe", () => {
  it("keeps two finalized items that carry the same words", () => {
    let lines: CaptionConversationLine[] = [];
    lines = appendCaptionLine(lines, { speaker: "agent", text: "Yes", itemId: "a1" });
    lines = appendCaptionLine(lines, { speaker: "agent", text: "Yes", itemId: "a2" });
    expect(lines.map((line) => line.text)).toEqual(["Yes", "Yes"]);
  });

  it("ignores a repeat of the same item", () => {
    let lines: CaptionConversationLine[] = [];
    lines = appendCaptionLine(lines, { speaker: "agent", text: "Yes", itemId: "a1" });
    lines = appendCaptionLine(lines, { speaker: "agent", text: "Yes", itemId: "a1" });
    expect(lines).toHaveLength(1);
  });

  it("still dedupes item-less frames by speaker and text", () => {
    let lines: CaptionConversationLine[] = [];
    lines = appendCaptionLine(lines, { speaker: "candidate", text: "Mixed interview." });
    lines = appendCaptionLine(lines, { speaker: "candidate", text: "Mixed interview." });
    expect(lines).toHaveLength(1);
  });
});

describe("reconcileCaptionHistory identity", () => {
  const full = "I led the migration of our billing service to a queue based architecture and reduced p99 latency";
  const persisted: CaptionConversationLine[] = [
    { speaker: "candidate", text: `${full} from 900 ms to under 200 ms`, itemId: "cand-7" },
  ];

  it("matches a truncated live caption to its own turn by id", () => {
    const live: CaptionConversationLine[] = [
      { speaker: "candidate", text: full.slice(0, 60), itemId: "cand-7" },
    ];
    const merged = reconcileCaptionHistory(persisted, live);
    // Text no longer matches (transports truncate), the id does.
    expect(merged).toHaveLength(1);
    expect(merged[0]!.text).toContain("under 200 ms");
  });

  it("maps a repeated phrase to the turn it belongs to", () => {
    const history: CaptionConversationLine[] = [
      { speaker: "agent", text: "Yes", itemId: "a1" },
      { speaker: "agent", text: "Yes", itemId: "a2" },
    ];
    const live: CaptionConversationLine[] = [{ speaker: "agent", text: "Yes", itemId: "a2" }];
    // The newest "Yes" already persisted: nothing new is appended.
    expect(reconcileCaptionHistory(history, live)).toHaveLength(2);
  });

  it("still appends a live turn that has no persisted counterpart yet", () => {
    const live: CaptionConversationLine[] = [
      { speaker: "candidate", text: "A brand new answer.", itemId: "cand-9" },
    ];
    const merged = reconcileCaptionHistory(persisted, live);
    expect(merged).toHaveLength(2);
    expect(merged[1]!.text).toBe("A brand new answer.");
  });

  it("falls back to text for turns stored before captions carried ids", () => {
    const legacy: CaptionConversationLine[] = [{ speaker: "candidate", text: "Mixed interview." }];
    const live: CaptionConversationLine[] = [
      { speaker: "candidate", text: "Mixed interview.", itemId: "cand-1" },
    ];
    expect(reconcileCaptionHistory(legacy, live)).toHaveLength(1);
  });
});

describe("orderedCaptionLines projection", () => {
  it("keeps the item id so a long answer reconciles with its persisted turn", () => {
    const answer = "a".repeat(1001);
    const frames = {
      "cand-42": {
        speaker: "candidate" as const,
        text: answer.slice(0, 1000),
        sequence: 1,
      },
    };
    const live = orderedCaptionLines(frames);
    expect(live).toEqual([
      { speaker: "candidate", text: answer.slice(0, 1000), itemId: "cand-42" },
    ]);

    const persisted: CaptionConversationLine[] = [
      { speaker: "candidate", text: answer, itemId: "cand-42" },
    ];
    // Text cannot match (the live caption is truncated), the projection id does.
    expect(reconcileCaptionHistory(persisted, live)).toHaveLength(1);
  });
});