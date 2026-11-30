import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQuietCommitter, QUIET_COMMIT_MS } from "./ComposedVoiceGenerationRoom";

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
    await vi.advanceTimersByTimeAsync(1000);
    committer.refresh("B"); // a newer interim/final draft restarts the grace
    await vi.advanceTimersByTimeAsync(1000);
    expect(commits).toEqual([]); // 2000 ms elapsed, but only 1000 ms since B
    await vi.advanceTimersByTimeAsync(500);
    expect(commits).toEqual([{ text: "B", id: "g1" }]);
  });

  it("never lets a stale timer submit a superseded draft twice", async () => {
    const { committer, commits } = setup();
    committer.arm("A", "g1");
    await vi.advanceTimersByTimeAsync(1400);
    committer.refresh("B");
    await vi.advanceTimersByTimeAsync(1400);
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

  it("manual Done speaking uses the armed text when the draft was cleared", async () => {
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
});
