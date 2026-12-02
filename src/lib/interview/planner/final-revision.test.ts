import { describe, expect, it } from "vitest";
import { canCommitDecisiveDraft, createFinalRevisionTracker } from "./final-revision";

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

  it("does not let a late decisive reply commit a newer interim draft", () => {
    const tracker = createFinalRevisionTracker();
    tracker.observe(1);
    // A provider-final draft for revision 1 can commit normally.
    expect(canCommitDecisiveDraft(tracker, 1, true)).toBe(true);
    // The quiet timer commits revision 1 while its decision is still pending.
    tracker.markCurrentSubmitted();
    // A genuine interim for newer speech clears draftFinal but leaves the
    // tracker unchanged; the late decisive reply for revision 1 must not
    // submit those newer words.
    expect(canCommitDecisiveDraft(tracker, 1, false)).toBe(false);
    // The next utterance is a new revision and can commit normally.
    tracker.observe(2);
    expect(canCommitDecisiveDraft(tracker, 2, true)).toBe(true);
  });

  it("rejects a decisive reply after a genuine interim replaced the final draft", () => {
    const tracker = createFinalRevisionTracker();
    tracker.observe(1);
    // No quiet commit yet, but newer interim words replaced the provider final.
    expect(canCommitDecisiveDraft(tracker, 1, false)).toBe(false);
    // A fresh provider final for the new utterance can still commit.
    tracker.observe(2);
    expect(canCommitDecisiveDraft(tracker, 2, true)).toBe(true);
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
