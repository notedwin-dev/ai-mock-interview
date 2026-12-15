import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearPendingQuietGrace,
  createQuietCommitter,
  nextDraftText,
  QUIET_COMMIT_MS,
} from "@/lib/interview/planner/quiet-committer";
import {
  addFailedSpokenAnswer,
  beginTurnDraft,
  clearConsumedCaption,
  computeMicRms,
  createMicSpeakingGate,
  deferBehindQueuedTurns,
  type FailedSpokenAnswer,
  latestFailedSpokenAnswer,
  mergeOpenTurnPartial,
  micRelayActive,
  planMicMute,
  type QueuedTurnSnapshot,
  removeFailedSpokenAnswer,
  shouldPreserveNewerDraft,
  shouldSubmitCaptureWindow,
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

describe("stale open-turn partial", () => {
  it("cannot shrink the draft a newer transcript already extended", () => {
    // Revision N's boundary fixed "Add." as the prefix; the provider then
    // finalizes segment N+1 ("Ted.") while N's decision is still pending, so
    // the client draft is now "Add. Ted.".
    const prefix = "Add.";
    const newerDraft = nextDraftText("Ted.", prefix);
    expect(newerDraft).toBe("Add. Ted.");

    // N's incomplete decision now sends its own segment ("Add.") as an
    // open-turn partial. It resolves to the old prefix, which must not replace
    // the newer draft (that would commit "Add." and drop "Ted.").
    const stalePartial = nextDraftText("Add.", prefix);
    expect(stalePartial).toBe("Add.");
    expect(mergeOpenTurnPartial(newerDraft, stalePartial)).toBe("Add. Ted.");
  });

  it("still accepts a partial that extends or revises the draft", () => {
    // A longer partial extends the draft.
    expect(mergeOpenTurnPartial("Add.", "Add. Ted.")).toBe("Add. Ted.");
    // A provider revision of the same utterance is not a truncation.
    expect(mergeOpenTurnPartial("I have five years", "I have 5 years")).toBe("I have 5 years");
    // The first partial of a turn applies as before.
    expect(mergeOpenTurnPartial("", "Add.")).toBe("Add.");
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

describe("resume after a setup-save failure", () => {
  const queued: QueuedTurnSnapshot = { text: "I led the migration", captureAtQueue: null };
  const newer: QueuedTurnSnapshot = { text: "we cut p95 by 40%", captureAtQueue: 2 };

  it("dispatches the preserved queued answer before a newer turn", () => {
    // The ready result's setup save failed, so the accepted answer is still
    // queued when the candidate speaks again.
    const deferred = deferBehindQueuedTurns([queued], newer);

    // The accepted answer starts now; the newer turn waits behind it.
    expect(deferred).toEqual({ head: queued, remaining: [newer] });

    // The next start is the newer answer, and anything after it stays in order.
    const third: QueuedTurnSnapshot = { text: "then I owned the rollout", captureAtQueue: 3 };
    expect(deferBehindQueuedTurns(deferred!.remaining, third)).toEqual({
      head: newer,
      remaining: [third],
    });
  });

  it("does not defer when nothing was left queued", () => {
    expect(deferBehindQueuedTurns([], newer)).toBeNull();
  });

  it("keeps the reserved head when several batch windows drain in one tick", () => {
    // The planner is idle with accepted answer X still queued after a
    // setup-save failure. Windows B, C and D settle together, so all three are
    // delivered before X's scheduled start can run.
    const x: QueuedTurnSnapshot = { text: "tell me about the migration", captureAtQueue: null };
    const b: QueuedTurnSnapshot = { text: "we cut p95 by 40%", captureAtQueue: 1 };
    const c: QueuedTurnSnapshot = { text: "then I owned the rollout", captureAtQueue: 2 };
    const d: QueuedTurnSnapshot = { text: "and mentored two engineers", captureAtQueue: 3 };

    // The first delivery reserves X as the head to start and queues B behind it.
    const first = deferBehindQueuedTurns([x], b);
    expect(first).toEqual({ head: x, remaining: [b] });

    // C and D drain before X starts. They must extend the queue behind it
    // instead of deferring X again (which would dispatch X, D, B, C).
    const second = deferBehindQueuedTurns(first!.remaining, c, first!.head);
    expect(second).toEqual({ head: null, remaining: [b, c] });
    const third = deferBehindQueuedTurns(second!.remaining, d, first!.head);
    expect(third).toEqual({ head: null, remaining: [b, c, d] });

    // Dispatch is the reserved head first, then the queue in capture order.
    expect([first!.head!.text, ...third!.remaining.map((turn) => turn.text)]).toEqual([
      x.text,
      b.text,
      c.text,
      d.text,
    ]);
  });
});

describe("failed spoken answer retention", () => {
  const first: FailedSpokenAnswer = { id: 1, text: "I led the migration" };
  const second: FailedSpokenAnswer = { id: 2, text: "we cut p95 by 40%" };

  it("keeps two failed answers instead of replacing the earlier one", () => {
    const afterFirst = addFailedSpokenAnswer([], first);
    const afterSecond = addFailedSpokenAnswer(afterFirst, second);

    expect(afterSecond).toEqual([first, second]);
    // The retry control targets the most recent unresolved answer.
    expect(latestFailedSpokenAnswer(afterSecond)).toEqual(second);
  });

  it("keeps the failed answers when an unrelated answer succeeds", () => {
    expect(removeFailedSpokenAnswer([first, second], null)).toEqual([first, second]);
  });

  it("removes only the retried answer when its retry succeeds", () => {
    expect(removeFailedSpokenAnswer([first, second], first.id)).toEqual([second]);
    expect(removeFailedSpokenAnswer([first, second], second.id)).toEqual([first]);
  });

  it("updates the same submission instead of duplicating a failed retry", () => {
    expect(
      addFailedSpokenAnswer([first, second], { ...first, text: "I led the migration." }),
    ).toEqual([{ id: 1, text: "I led the migration." }, second]);
  });

  it("stays clear when there was no failed answer", () => {
    expect(latestFailedSpokenAnswer([])).toBeNull();
    expect(removeFailedSpokenAnswer([], 1)).toEqual([]);
  });
});

describe("microphone speaking detection", () => {
  const window = (amplitude: number, length = 512) => new Float32Array(length).fill(amplitude);

  it("forwards candidate audio only while the interviewer is silent", () => {
    const idle = { relayStopped: false, stale: false, speaking: false };
    expect(micRelayActive(idle)).toBe(true);
    // The interviewer's voice comes out of the speakers; forwarding now would
    // transcribe the interviewer's sentence as the candidate's answer.
    expect(micRelayActive({ ...idle, speaking: true })).toBe(false);
    expect(micRelayActive({ ...idle, relayStopped: true })).toBe(false);
    expect(micRelayActive({ ...idle, stale: true })).toBe(false);
  });
  it("measures the captured window's real level", () => {
    expect(computeMicRms(window(0))).toBe(0);
    expect(computeMicRms(window(0.25))).toBeCloseTo(0.25);
    // An empty window can happen while the analyser is being wired up.
    expect(computeMicRms(new Float32Array(0))).toBe(0);
  });

  it("lights the pulse on the first loud window instead of waiting for a caption", () => {
    const gate = createMicSpeakingGate({ threshold: 0.02, holdMs: 500 });

    // Silence before the candidate starts talking.
    expect(gate.push(computeMicRms(window(0)), 0)).toBe(false);
    // Speech is detected on the same sample that crosses the threshold; no
    // transcript or caption has arrived at this point.
    expect(gate.push(computeMicRms(window(0.2)), 100)).toBe(true);
  });

  it("holds through a natural pause and releases once the decay elapses", () => {
    const gate = createMicSpeakingGate({ threshold: 0.02, holdMs: 500 });

    expect(gate.push(computeMicRms(window(0.2)), 1000)).toBe(true);
    // A 400 ms pause is still speech for the pulse.
    expect(gate.push(computeMicRms(window(0)), 1400)).toBe(true);
    // 500 ms after the last loud window the pulse turns off.
    expect(gate.push(computeMicRms(window(0)), 1500)).toBe(true);
    expect(gate.push(computeMicRms(window(0)), 1501)).toBe(false);
  });

  it("extends the hold when the candidate keeps speaking", () => {
    const gate = createMicSpeakingGate({ threshold: 0.02, holdMs: 500 });

    expect(gate.push(0.3, 0)).toBe(true);
    expect(gate.push(0.3, 450)).toBe(true);
    expect(gate.push(0, 900)).toBe(true);
    expect(gate.push(0, 951)).toBe(false);
  });

  it("never lights for a level below the speech threshold", () => {
    const gate = createMicSpeakingGate({ threshold: 0.02, holdMs: 500 });

    expect(gate.push(0.019, 0)).toBe(false);
  });

  it("clears the pulse when the microphone is released", () => {
    const gate = createMicSpeakingGate({ threshold: 0.02, holdMs: 500 });

    expect(gate.push(0.3, 0)).toBe(true);
    gate.reset();
    expect(gate.push(0, 100)).toBe(false);
    expect(gate.push(0.3, 200)).toBe(true);
  });
});

describe("mute commits what the interviewer already heard", () => {
  it("commits the buffered transcript instead of parking it in the typed field", () => {
    // The provider already transcribed this answer; closing the microphone must
    // not move it to the input or drop it. One submit, no typed draft.
    expect(
      planMicMute({
        armedText: "I led the migration.",
        draftText: "I led the migration",
        committed: false,
      }),
    ).toEqual({ submit: "I led the migration.", typedDraft: null, keepCaption: true });
  });

  it("uses the live caption when the quiet committer has not armed yet", () => {
    expect(
      planMicMute({
        armedText: "",
        draftText: "  I cut p95 by 40%.  ",
        committed: false,
      }),
    ).toEqual({ submit: "I cut p95 by 40%.", typedDraft: null, keepCaption: true });
  });

  it("posts nothing when the microphone heard nothing", () => {
    expect(planMicMute({ armedText: "", draftText: "   ", committed: false })).toEqual({
      submit: null,
      typedDraft: null,
      keepCaption: false,
    });
  });

  it("does not resubmit a caption that was already turned into a conversation line", () => {
    // submitSpoken consumed the draft, so the caption mirror is empty and mute
    // has nothing to retract or send again.
    const caption = clearConsumedCaption("I led the migration.", "I led the migration");
    expect(caption).toBe("");
    expect(planMicMute({ armedText: "", draftText: caption, committed: true })).toEqual({
      submit: null,
      typedDraft: null,
      keepCaption: true,
    });
  });
});

describe("batch capture window submission", () => {
  it("submits a silent-interviewer speech window", () => {
    expect(shouldSubmitCaptureWindow({ stopped: false, hasAudio: true, speaking: false })).toBe(
      true,
    );
  });

  it("drops a window recorded while the interviewer's voice was playing", () => {
    // Batch capture cannot trim a window second by second, so this window is
    // the interviewer's TTS returning through the microphone: echo, not an
    // answer.
    expect(shouldSubmitCaptureWindow({ stopped: false, hasAudio: true, speaking: true })).toBe(
      false,
    );
  });

  it("drops the window that was cut short by mute or unmount", () => {
    expect(shouldSubmitCaptureWindow({ stopped: true, hasAudio: true, speaking: false })).toBe(
      false,
    );
    expect(shouldSubmitCaptureWindow({ stopped: false, hasAudio: false, speaking: false })).toBe(
      false,
    );
  });
});

describe("consumed caption mirror", () => {
  it("clears the submitted answer so muting cannot re-insert it", () => {
    // A quiet commit / decisive submit consumed "I led the migration" and the
    // caption was cleared; the mirror must be cleared too, or muting before the
    // next ASR update parks the stale answer in the now-empty typed field.
    expect(clearConsumedCaption("I led the migration", "I led the migration")).toBe("");
    expect(clearConsumedCaption("  I led the migration  ", "I led the migration")).toBe("");
  });

  it("clears a caption whose only remainder is punctuation", () => {
    // A decisive commit submits the boundary snapshot, so the caption can carry
    // trailing punctuation the committed answer does not.
    expect(clearConsumedCaption("I led the migration.", "I led the migration")).toBe("");
  });

  it("keeps speech that arrived after the consumed answer", () => {
    // Words spoken while the turn was in flight belong to the next utterance
    // and must stay recoverable when the candidate mutes.
    expect(
      clearConsumedCaption("I led the migration we cut p95 by 40%", "I led the migration"),
    ).toBe("I led the migration we cut p95 by 40%");
    expect(clearConsumedCaption("we cut p95 by 40%", "I led the migration")).toBe(
      "we cut p95 by 40%",
    );
  });

  it("clears nothing when there was no caption", () => {
    expect(clearConsumedCaption("", "I led the migration")).toBe("");
  });
});
