import { describe, expect, it } from "vitest";
import { createFinalRevisionTracker } from "./final-revision";

describe("decisive final revision binding", () => {
  it("commits a matching revision", () => {
    const tracker = createFinalRevisionTracker();
    tracker.observe(1);
    expect(tracker.canCommit(1)).toBe(true);
    tracker.markSubmitted(1);
  });

  it("ignores a decisive reply for a stale revision", () => {
    const tracker = createFinalRevisionTracker();
    tracker.observe(1);
    tracker.observe(2); // a later provider final superseded it
    expect(tracker.canCommit(1)).toBe(false);
    expect(tracker.canCommit(2)).toBe(true);
  });

  it("ignores a duplicate decisive reply for an already-submitted revision", () => {
    const tracker = createFinalRevisionTracker();
    tracker.observe(1);
    tracker.markSubmitted(1);
    expect(tracker.canCommit(1)).toBe(false);
  });

  it("accepts a later utterance even when it repeats the previous answer", () => {
    // Utterance identity is the stream revision, never the answer text: a
    // second "Yes" answering a different question must commit.
    const tracker = createFinalRevisionTracker();
    tracker.observe(1);
    tracker.markSubmitted(1);
    tracker.observe(2);
    expect(tracker.canCommit(2)).toBe(true);
  });

  it("starts clean when a new server stream resets revisions", () => {
    const tracker = createFinalRevisionTracker();
    tracker.observe(4);
    tracker.markSubmitted(4);
    tracker.reset();
    tracker.observe(4);
    expect(tracker.canCommit(4)).toBe(true);
  });
});
