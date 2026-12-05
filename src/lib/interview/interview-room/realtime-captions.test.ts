import { describe, expect, it } from "vitest";
import {
  applyCaptionFrame,
  createTranscriptPollGuard,
  latestCaption,
  parseCaptionFramePacket,
  type CaptionFrameInput,
} from "./realtime-captions";

function frame(overrides: Partial<CaptionFrameInput> & { itemId: string }): CaptionFrameInput {
  return {
    speaker: "agent",
    text: "hello",
    isFinal: false,
    ...overrides,
  };
}

describe("realtime interview caption parsing", () => {
  it("accepts a complete packet and normalises its revision", () => {
    expect(
      parseCaptionFramePacket({
        speaker: "candidate",
        itemId: "i1",
        text: "hello",
        isFinal: true,
        revision: 2,
      }),
    ).toEqual({
      speaker: "candidate",
      itemId: "i1",
      text: "hello",
      isFinal: true,
      revision: 2,
    });
  });

  it("rejects malformed packets instead of clearing a caption", () => {
    expect(parseCaptionFramePacket(null)).toBeNull();
    expect(parseCaptionFramePacket({ speaker: "ai", itemId: "i", text: "x", isFinal: true })).toBeNull();
    expect(parseCaptionFramePacket({ speaker: "agent", itemId: "", text: "x", isFinal: true })).toBeNull();
    expect(parseCaptionFramePacket({ speaker: "agent", itemId: "i", text: "x" })).toBeNull();
  });
});

describe("realtime interview caption reduction", () => {
  it("keeps a final against a late draft", () => {
    const final = applyCaptionFrame({}, frame({ itemId: "i1", text: "Done", isFinal: true }), 1);
    expect(applyCaptionFrame(final, frame({ itemId: "i1", text: "Done more" }), 2)).toBe(final);
  });

  it("rejects stale revisions and shorter drafts without a newer revision", () => {
    const base = applyCaptionFrame(
      {},
      frame({ itemId: "i1", text: "Hello there", revision: 5 }),
      1,
    );
    expect(
      applyCaptionFrame(base, frame({ itemId: "i1", text: "Hello there!", revision: 4 }), 2),
    ).toBe(base);
    expect(
      applyCaptionFrame(base, frame({ itemId: "i1", text: "Hello", revision: 5 }), 3),
    ).toBe(base);
    expect(
      applyCaptionFrame(base, frame({ itemId: "i1", text: "Hello", revision: 6 }), 4).i1?.text,
    ).toBe("Hello");
  });

  it("returns the newest line per speaker", () => {
    const captions = {
      a: { ...frame({ itemId: "a", text: "agent old" }), sequence: 1 },
      b: { ...frame({ itemId: "b", text: "agent new" }), sequence: 2 },
      c: { ...frame({ itemId: "c", speaker: "candidate", text: "answer" }), sequence: 3 },
    };
    expect(latestCaption(captions, "agent")).toBe("agent new");
    expect(latestCaption(captions, "candidate")).toBe("answer");
    expect(latestCaption({}, "candidate")).toBe("");
  });
});

describe("transcript poll guard", () => {
  it("allows only one request in flight", () => {
    const guard = createTranscriptPollGuard();
    const first = guard.begin();
    expect(first).toBe(1);
    expect(guard.begin()).toBeNull();
    guard.end();
    expect(guard.begin()).toBe(2);
  });

  it("accepts only the newest request's response", () => {
    const guard = createTranscriptPollGuard();
    const first = guard.begin()!;
    guard.end();
    const second = guard.begin()!;
    expect(guard.isLatest(first)).toBe(false);
    expect(guard.isLatest(second)).toBe(true);
  });
});
