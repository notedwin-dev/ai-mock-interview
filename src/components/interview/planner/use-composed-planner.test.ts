import { describe, expect, it } from "vitest";
import { nextDraftText } from "@/lib/interview/planner/quiet-committer";
import { splitDecisiveDraft } from "./use-composed-planner";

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
