import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearPendingQuietGrace,
  createQuietCommitter,
  nextDraftText,
  QUIET_COMMIT_MS,
} from "@/lib/interview/planner/quiet-committer";
import {
  beginTurnDraft,
  failedSpokenAfterSuccess,
  type QueuedTurnSnapshot,
  shouldPreserveNewerDraft,
  splitDecisiveDraft,
} from "./use-composed-planner";

describe("decisive draft snapshot binding", () => {
  it("commits revision N's snapshot when the next segment arrives first", () => {
    // Revision N's boundary captured draft A; its decision is still pending.
    const snapshot = "I led the migration";
    // The candidate keeps speaking, and the provider finalizes the next
    // segment before the decisive reply for revision N arrives.
    const newerDraft = nextDraftText("we cut p95 by 40%", snapshot);
    expect(newerDraft).toBe("I led the migration we cut p95 by 40%");

    expect(splitDecisiveDraft(newerDraft, snapshot)).toEqual({
      commit: "I led the migration",
      leftover: "we cut p95 by 40%",
    });
  });

  it("keeps cumulative next-segment punctuation out of the committed answer", () => {
    const snapshot = "I led the migration";
    const newerDraft = nextDraftText("I led the migration. We cut p95 by 40%.", snapshot);

    expect(splitDecisiveDraft(newerDraft, snapshot)).toEqual({
      commit: "I led the migration",
      leftover: "We cut p95 by 40%.",
    });
  });

  it("leaves the newer transcript available for the next revision", () => {
    const snapshot = "I led the migration";
    const { leftover } = splitDecisiveDraft(
      nextDraftText("we cut p95 by 40%", snapshot),
      snapshot,
    );

    // The next revision's boundary captures this leftover as its own draft and
    // its decisive reply may submit it normally.
    expect(splitDecisiveDraft(leftover, leftover)).toEqual({
      commit: "we cut p95 by 40%",
      leftover: "",
    });
  });

  it("commits the unchanged snapshot when no newer speech arrived", () => {
    expect(splitDecisiveDraft("I led the migration", "I led the migration")).toEqual({
      commit: "I led the migration",
      leftover: "",
    });
  });

  it("treats a punctuation-only refinement as the same answer", () => {
    const snapshot = "I led the migration";
    expect(splitDecisiveDraft("I led the migration.", snapshot)).toEqual({
      commit: "I led the migration",
      leftover: "",
    });
  });

  it("never submits a post-boundary transcript when no snapshot was captured", () => {
    // A decision with no boundary draft cannot claim words spoken afterwards.
    expect(splitDecisiveDraft("we cut p95 by 40%", null)).toEqual({
      commit: "",
      leftover: "we cut p95 by 40%",
    });
  });
});

describe("queued answer start", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps a newer draft and its grace timer when the queued snapshot starts", () => {
    const commits: string[] = [];
    const committer = createQuietCommitter((text) => commits.push(text));

    // Answer A is in flight, so B's commit is queued. Nothing was on screen
    // when B was queued, so the queued start owns no live draft.
    const queued: QueuedTurnSnapshot = { text: "I led the migration", captureAtQueue: null };

    // While A is still in flight, the candidate speaks a newer segment C.
    const newerDraft = nextDraftText("we cut p95 by 40%", queued.text);
    committer.arm(newerDraft, "gen");

    // A returns non-final and B starts. C is a later capture, so the start must
    // not clear it or cancel its timer.
    expect(shouldPreserveNewerDraft(newerDraft, 1, queued)).toBe(true);
    expect(committer.isArmed()).toBe(true);
    expect(committer.armedText()).toBe(newerDraft);

    // C is still available for the next utterance and submits normally.
    vi.advanceTimersByTime(QUIET_COMMIT_MS);
    expect(commits).toEqual([newerDraft]);
  });

  it("keeps the newer draft's grace through the queued-start policy", () => {
    const commits: string[] = [];
    const committer = createQuietCommitter((text) => commits.push(text));

    const queued: QueuedTurnSnapshot = { text: "I led the migration", captureAtQueue: null };
    const newerDraft = nextDraftText("we cut p95 by 40%", queued.text);
    committer.arm(newerDraft, "gen");

    // B's queued start applies this policy (the same one runTurn calls) when A
    // settles. It must not cancel C's timer.
    const preserved = beginTurnDraft({
      liveDraft: newerDraft,
      liveCapture: 1,
      queued,
      cancelGrace: () => clearPendingQuietGrace(committer),
    });

    expect(preserved).toBe(true);
    expect(committer.isArmed()).toBe(true);
    // C reaches the turn handler exactly once and is not lost behind B.
    vi.advanceTimersByTime(QUIET_COMMIT_MS);
    expect(commits).toEqual([newerDraft]);
  });

  it("keeps a repeated identical answer as the next utterance", () => {
    // B is "Yes" and waited while no draft was live. The candidate then answers
    // "Yes" again: same text, different capture, so B's start must not clear it.
    const commits: string[] = [];
    const committer = createQuietCommitter((text) => commits.push(text));
    const queued: QueuedTurnSnapshot = { text: "Yes", captureAtQueue: null };
    committer.arm("Yes", "gen");

    const preserved = beginTurnDraft({
      liveDraft: "Yes",
      liveCapture: 2,
      queued,
      cancelGrace: () => clearPendingQuietGrace(committer),
    });

    expect(preserved).toBe(true);
    vi.advanceTimersByTime(QUIET_COMMIT_MS);
    expect(commits).toEqual(["Yes"]);

    // A draft from the capture seen when B was queued is still B's own draft.
    expect(shouldPreserveNewerDraft("Yes", 2, { text: "Yes", captureAtQueue: 2 })).toBe(
      false,
    );
  });

  it("keeps the existing cleanup when the queued start owns the draft", () => {
    // No newer draft: the queued snapshot may clear as before.
    expect(shouldPreserveNewerDraft("", 0, { text: "I led the migration", captureAtQueue: null })).toBe(
      false,
    );
    // The capture that was live when the answer was queued is not newer.
    expect(
      shouldPreserveNewerDraft("same answer", 3, {
        text: "same answer",
        captureAtQueue: 3,
      }),
    ).toBe(false);
    // A direct (non-queued) submission always clears its own draft.
    expect(shouldPreserveNewerDraft("newer words", 3, null)).toBe(false);
  });
});

describe("failed spoken answer retention", () => {
  it("keeps a failed answer when an unrelated answer succeeds", () => {
    expect(failedSpokenAfterSuccess("I led the migration", false)).toBe("I led the migration");
  });

  it("clears the failed answer when its own retry succeeds", () => {
    expect(failedSpokenAfterSuccess("I led the migration", true)).toBeNull();
  });

  it("stays clear when there was no failed answer", () => {
    expect(failedSpokenAfterSuccess(null, false)).toBeNull();
    expect(failedSpokenAfterSuccess(null, true)).toBeNull();
  });
});
