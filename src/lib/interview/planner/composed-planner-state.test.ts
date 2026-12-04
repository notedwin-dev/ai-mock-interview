import { describe, expect, it } from "vitest";
import {
  keepFailedAnswer,
  shouldSubmitBatchWindow,
} from "./composed-planner-state";

describe("batch recorder window submission", () => {
  it("submits a window that ended on its own schedule", () => {
    expect(shouldSubmitBatchWindow({ stopped: false, hasAudio: true })).toBe(true);
  });

  it("discards the partial window left by mic-off or unmount", () => {
    expect(shouldSubmitBatchWindow({ stopped: true, hasAudio: true })).toBe(false);
  });

  it("does not submit an empty window", () => {
    expect(shouldSubmitBatchWindow({ stopped: false, hasAudio: false })).toBe(false);
  });
});

describe("failed spoken answer retention", () => {
  it("restores the answer into an empty typed field", () => {
    expect(keepFailedAnswer({ failedText: "My answer", typedDraft: "" })).toEqual({
      typedDraft: "My answer",
      retryText: null,
    });
  });

  it("keeps a newer draft and retains the failed answer for retry", () => {
    expect(keepFailedAnswer({ failedText: "My answer", typedDraft: "New draft" })).toEqual({
      typedDraft: "New draft",
      retryText: "My answer",
    });
  });

  it("trims the failed answer before retaining it", () => {
    expect(keepFailedAnswer({ failedText: "  My answer  ", typedDraft: "New" })).toEqual({
      typedDraft: "New",
      retryText: "My answer",
    });
  });

  it("leaves the draft untouched when there is no failed text", () => {
    expect(keepFailedAnswer({ failedText: "   ", typedDraft: "New" })).toEqual({
      typedDraft: "New",
      retryText: null,
    });
  });
});
