import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearPendingQuietGrace,
  createFinalRevisionTracker,
  createQuietCommitter,
  nextDraftText,
  QUIET_COMMIT_MS,
} from "./ComposedVoiceGenerationRoom";

interface Commit {
  text: string;
  id: string;
}

function setup() {
  const commits: Commit[] = [];
  const committer = createQuietCommitter((text, id) => commits.push({ text, id }));
  return { committer, commits };
}

describe("composed stream quiet-commit grace", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("commits only after the grace window expires", async () => {
    const { committer, commits } = setup();
    committer.arm("  My answer  ", "g1");
    expect(committer.isArmed()).toBe(true);
    expect(committer.armedText()).toBe("My answer");

    await vi.advanceTimersByTimeAsync(QUIET_COMMIT_MS - 1);
    expect(commits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(commits).toEqual([{ text: "My answer", id: "g1" }]);
    expect(committer.isArmed()).toBe(false);
  });

  it("auto-extends the timer with the NEW text on every partial/transcript", async () => {
    const { committer, commits } = setup();
    committer.arm("A", "g1");
    await vi.advanceTimersByTimeAsync(QUIET_COMMIT_MS - 200);
    committer.refresh("B"); // a newer interim/final draft restarts the grace
    await vi.advanceTimersByTimeAsync(QUIET_COMMIT_MS - 100);
    expect(commits).toEqual([]); // elapsed total is larger, but B's grace is live
    await vi.advanceTimersByTimeAsync(100);
    expect(commits).toEqual([{ text: "B", id: "g1" }]);
  });

  it("never lets a stale timer submit a superseded draft twice", async () => {
    const { committer, commits } = setup();
    committer.arm("A", "g1");
    await vi.advanceTimersByTimeAsync(QUIET_COMMIT_MS - 100);
    committer.refresh("B");
    await vi.advanceTimersByTimeAsync(QUIET_COMMIT_MS - 100);
    committer.refresh("C");
    await vi.advanceTimersByTimeAsync(QUIET_COMMIT_MS);
    expect(commits).toEqual([{ text: "C", id: "g1" }]);
    await vi.advanceTimersByTimeAsync(QUIET_COMMIT_MS * 2);
    expect(commits).toEqual([{ text: "C", id: "g1" }]);
  });

  it("commits immediately on a decisive event and cancels the pending timer", async () => {
    const { committer, commits } = setup();
    committer.arm("Old draft", "g1");
    committer.commitNow("Decisive answer", "g1");
    expect(commits).toEqual([{ text: "Decisive answer", id: "g1" }]);
    await vi.advanceTimersByTimeAsync(QUIET_COMMIT_MS * 2);
    expect(commits).toEqual([{ text: "Decisive answer", id: "g1" }]);
  });

  it("manual commit uses the armed text when the draft was cleared", async () => {
    const { committer, commits } = setup();
    committer.arm("A", "g1");
    // A non-decisive final keeps the text in the quiet timer, not the caption.
    committer.commitNow();
    expect(commits).toEqual([{ text: "A", id: "g1" }]);
  });

  it("cancel (mic-off / error / unmount) never submits", async () => {
    const { committer, commits } = setup();
    committer.arm("A", "g1");
    committer.cancel();
    expect(committer.isArmed()).toBe(false);
    await vi.advanceTimersByTimeAsync(QUIET_COMMIT_MS * 2);
    expect(commits).toEqual([]);
  });

  it("ignores empty drafts, missing ids and refreshes without an armed timer", async () => {
    const { committer, commits } = setup();
    committer.arm("   ", "g1");
    committer.arm("A", "");
    committer.refresh("B"); // no timer is armed yet
    expect(committer.isArmed()).toBe(false);
    await vi.advanceTimersByTimeAsync(QUIET_COMMIT_MS * 2);
    expect(commits).toEqual([]);
  });

  it("a replacement answer disarms the pending grace before submitting", async () => {
    const { committer, commits } = setup();
    committer.arm("Earlier spoken draft", "g1");
    expect(committer.isArmed()).toBe(true);
    // runTurn calls this on every accepted replacement answer, before it
    // clears the draft refs. Timer-originated calls are already disarmed.
    clearPendingQuietGrace(committer);
    commits.push({ text: "Typed replacement", id: "g1" });
    await vi.advanceTimersByTimeAsync(QUIET_COMMIT_MS * 2);
    expect(commits).toEqual([{ text: "Typed replacement", id: "g1" }]);
  });

  it("combines a boundary continuation with the armed draft and refreshes the timer", async () => {
    const { committer, commits } = setup();
    committer.arm("First segment", "g1");
    // The room captures the prefix ONCE at the boundary. Every later provider
    // update is cumulative for the new segment and must not extend the prefix.
    const boundaryPrefix = committer.armedText();
    await vi.advanceTimersByTimeAsync(QUIET_COMMIT_MS - 100);

    const firstUpdate = nextDraftText("Second", boundaryPrefix);
    expect(firstUpdate).toBe("First segment Second");
    committer.refresh(firstUpdate);
    await vi.advanceTimersByTimeAsync(100);

    const secondUpdate = nextDraftText("Second segment", boundaryPrefix);
    expect(secondUpdate).toBe("First segment Second segment");
    committer.refresh(secondUpdate);
    await vi.advanceTimersByTimeAsync(QUIET_COMMIT_MS - 100);
    expect(commits).toEqual([]); // grace re-armed, not left to expire
    await vi.advanceTimersByTimeAsync(100);
    expect(commits).toEqual([{ text: "First segment Second segment", id: "g1" }]);
  });

  it("does not repeat a segment when the provider keeps sending cumulative updates", () => {
    // Feeding the combined draft back as the prefix is what duplicated text:
    // "First Second" + cumulative "Second segment" became "First Second Second segment".
    const boundaryPrefix = "First segment";
    expect(nextDraftText("Second", boundaryPrefix)).toBe("First segment Second");
    expect(nextDraftText("Second segment", boundaryPrefix)).toBe(
      "First segment Second segment",
    );
  });

  it("does not duplicate cumulative text and replaces normally with no timer", () => {
    expect(nextDraftText("First Second", "First")).toBe("First Second");
    expect(nextDraftText("Second", null)).toBe("Second");
    expect(nextDraftText("  Second  ", "")).toBe("Second");
  });
});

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

  it("starts clean when a new server stream resets revisions", () => {
    const tracker = createFinalRevisionTracker();
    tracker.observe(4);
    tracker.markSubmitted(4);
    tracker.reset();
    tracker.observe(4);
    expect(tracker.canCommit(4)).toBe(true);
  });
});
