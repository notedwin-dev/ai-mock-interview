import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createQuietCommitter,
  nextDraftText,
  QUIET_COMMIT_MS,
} from "@/lib/interview/planner/quiet-committer";
import {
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
    const queued: QueuedTurnSnapshot = { text: "I led the migration", draftAtQueue: "" };

    // While A is still in flight, the candidate speaks a newer segment C.
    const newerDraft = nextDraftText("we cut p95 by 40%", queued.text);
    committer.arm(newerDraft, "gen");

    // A returns non-final and B starts. C is not the queued snapshot, so the
    // start must not clear it or cancel its timer.
    expect(shouldPreserveNewerDraft(newerDraft, queued)).toBe(true);
    expect(committer.isArmed()).toBe(true);
    expect(committer.armedText()).toBe(newerDraft);

    // C is still available for the next utterance and submits normally.
    vi.advanceTimersByTime(QUIET_COMMIT_MS);
    expect(commits).toEqual([newerDraft]);
  });

  it("keeps the existing cleanup when the queued start owns the draft", () => {
    // No newer draft: the queued snapshot may clear as before.
    expect(shouldPreserveNewerDraft("", { text: "I led the migration", draftAtQueue: "" })).toBe(
      false,
    );
    // A draft captured when the answer was queued is not newer than it.
    expect(
      shouldPreserveNewerDraft("same answer", {
        text: "same answer",
        draftAtQueue: "same answer",
      }),
    ).toBe(false);
    // A duplicate final of the answer being submitted is that answer, not a
    // newer draft.
    expect(
      shouldPreserveNewerDraft("I led the migration", {
        text: "I led the migration",
        draftAtQueue: "",
      }),
    ).toBe(false);
    // A direct (non-queued) submission always clears its own draft.
    expect(shouldPreserveNewerDraft("newer words", null)).toBe(false);
  });
});
