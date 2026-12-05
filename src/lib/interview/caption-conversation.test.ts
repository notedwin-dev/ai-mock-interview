import { describe, expect, it } from "vitest";
import { appendCaptionLine, type CaptionConversationLine } from "@/lib/interview/caption-conversation";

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
