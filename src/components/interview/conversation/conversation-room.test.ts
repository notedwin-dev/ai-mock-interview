import { describe, expect, it } from "vitest";
import {
  COMPLETION_FLUSH_TIMEOUT_MS,
  COMPLETION_RELEASE_TIMEOUT_MS,
  EMPTY_COMMIT_ORDER,
  allowsFencedEvent,
  applyRetract,
  captionAfterDroppedFinal,
  captionAfterFinal,
  captionAfterTurnCommitted,
  captureDeadAfterError,
  commitRejectionEffect,
  commitRejectionRecovery,
  committedCandidateLine,
  completeThenClose,
  completionAfterFlushWait,
  consumeSubmittedCaption,
  createMicOperationQueue,
  createStartGate,
  discardFailureState,
  discardOwnsRestart,
  discardRestartDecision,
  discardSupersededAnswer,
  flushRejectionRecovery,
  flushThenReleaseCapture,
  forgetSubmittedCaption,
  isStaleAnswer,
  isStartupFailureStatus,
  isSupersededVoice,
  isTurnCancelled,
  MAX_SUBMITTED_CAPTIONS,
  micDuringCaptureRelease,
  micEnableFailureState,
  micStateAfterRestart,
  micTapAction,
  micTapAllowed,
  micTapSettlement,
  micViewAfterRestartFailure,
  muteAfterSettle,
  muteFlushFailure,
  nextCommitAction,
  nextMicAction,
  noteSubmittedCaption,
  ownsSubmittedCaption,
  answerDraftAfterError,
  unsavedAnswerNotice,
  micStartState,
  releaseCaptureForCompletion,
  requiresRejoin,
  retryActionAfterAdapterError,
  settleInFlightFlush,
  shouldAutoEnableMic,
  shouldDispatchCommit,
  staleEnableStopsCapture,
  statusAfterCompletion,
  typedSubmitAllowed,
  upsertConversationLine,
  type CommitOrderState,
} from "./use-conversation-room";

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/** Let the queue's microtask chain settle without depending on timers. */
async function flushMicrotasks(times = 6) {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}

describe("nextCommitAction", () => {
  it("refuses an empty or whitespace-only typed answer", () => {
    expect(nextCommitAction(EMPTY_COMMIT_ORDER, { type: "typed", text: "  " }).submit).toBeNull();
    expect(nextCommitAction(EMPTY_COMMIT_ORDER, { type: "typed", text: "" }).submit).toBeNull();
  });

  it("trims and commits a typed answer exactly once", () => {
    const result = nextCommitAction(EMPTY_COMMIT_ORDER, {
      type: "typed",
      text: "  my answer  ",
    });
    expect(result.submit).toEqual({ text: "my answer", source: "typed" });
    expect(result.superseded).toBeNull();
  });

  it("drops a buffered voice final after a typed answer superseded it", () => {
    const typed = nextCommitAction(EMPTY_COMMIT_ORDER, {
      type: "typed",
      text: "typed version",
      buffered: { text: "spoken version", itemId: "item-1" },
    });
    expect(typed.submit).toEqual({ text: "typed version", source: "typed" });
    expect(typed.superseded).toEqual({ text: "spoken version", itemId: "item-1" });

    const lateVoice = nextCommitAction(typed.state, {
      type: "voiceFinal",
      text: "spoken version",
      itemId: "item-1",
    });
    expect(lateVoice.submit).toBeNull();
    expect(lateVoice.dropped).toBe("superseded");
    expect(lateVoice.state.supersededVoice).toBeNull();
  });

  it("still commits a genuinely newer voice answer after a typed answer", () => {
    const typed = nextCommitAction(EMPTY_COMMIT_ORDER, {
      type: "typed",
      text: "first",
      buffered: { text: "buffered", itemId: "item-1" },
    });
    const next = nextCommitAction(typed.state, {
      type: "voiceFinal",
      text: "second",
      itemId: "item-2",
    });
    expect(next.submit).toEqual({ text: "second", source: "voice" });
    expect(next.dropped).toBeNull();
  });

  it("drops a replayed final but keeps the same words from a distinct item", () => {
    const first = nextCommitAction(EMPTY_COMMIT_ORDER, {
      type: "voiceFinal",
      text: "yes",
      itemId: "item-1",
    });
    expect(first.submit).toEqual({ text: "yes", source: "voice" });

    const replay = nextCommitAction(first.state, {
      type: "voiceFinal",
      text: "yes",
      itemId: "item-1",
    });
    expect(replay.submit).toBeNull();
    expect(replay.dropped).toBe("replayed");

    const distinct = nextCommitAction(first.state, {
      type: "voiceFinal",
      text: "yes",
      itemId: "item-2",
    });
    expect(distinct.submit).toEqual({ text: "yes", source: "voice" });
  });

  it("lets a repeated answer commit again after its turn was committed", () => {
    const first = nextCommitAction(EMPTY_COMMIT_ORDER, {
      type: "voiceFinal",
      text: "yes",
    });
    const duplicate = nextCommitAction(first.state, {
      type: "voiceFinal",
      text: "yes",
    });
    expect(duplicate.dropped).toBe("replayed");

    const committed = nextCommitAction(duplicate.state, {
      type: "turnCommitted",
      text: "yes",
    });
    expect(committed.state.pendingVoice).toBeNull();

    const second = nextCommitAction(committed.state, {
      type: "voiceFinal",
      text: "yes",
    });
    expect(second.submit).toEqual({ text: "yes", source: "voice" });
  });

  it("uses a prefix as buffered identity when the transport has no item id", () => {
    const typed = nextCommitAction(EMPTY_COMMIT_ORDER, {
      type: "typed",
      text: "typed version",
      buffered: { text: "I think" },
    });
    const lateVoice = nextCommitAction(typed.state, {
      type: "voiceFinal",
      text: "I think yes",
    });
    expect(lateVoice.dropped).toBe("superseded");
  });

  it("never merges a later voice answer into an earlier unposted one", () => {
    const first = nextCommitAction(EMPTY_COMMIT_ORDER, {
      type: "voiceFinal",
      text: "first answer",
      itemId: "item-1",
    });
    const second = nextCommitAction(first.state as CommitOrderState, {
      type: "voiceFinal",
      text: "second answer",
      itemId: "item-2",
    });
    expect(first.submit?.text).toBe("first answer");
    expect(second.submit?.text).toBe("second answer");
    expect(second.state.pendingVoice).toEqual({ text: "second answer", itemId: "item-2" });
  });

  it("keeps a superseded item id suppressed across a matching commit and replay", () => {
    const typed = nextCommitAction(EMPTY_COMMIT_ORDER, {
      type: "typed",
      text: "typed answer",
      buffered: { text: "spoken answer", itemId: "item-1" },
    });
    const committed = nextCommitAction(typed.state, {
      type: "turnCommitted",
      text: "spoken answer",
    });
    const late = nextCommitAction(committed.state, {
      type: "voiceFinal",
      text: "spoken answer",
      itemId: "item-1",
    });
    expect(late.submit).toBeNull();
    expect(late.dropped).toBe("superseded");

    const replay = nextCommitAction(late.state, {
      type: "voiceFinal",
      text: "spoken answer",
      itemId: "item-1",
    });
    expect(replay.submit).toBeNull();
    expect(replay.dropped).toBe("superseded");
  });

  it("still submits the same words from a different item after a typed answer", () => {
    const typed = nextCommitAction(EMPTY_COMMIT_ORDER, {
      type: "typed",
      text: "yes",
      buffered: { text: "yes", itemId: "item-1" },
    });
    const distinct = nextCommitAction(typed.state, {
      type: "voiceFinal",
      text: "yes",
      itemId: "item-2",
    });
    expect(distinct.submit).toEqual({ text: "yes", source: "voice" });
  });

  it("submits a later final that is shorter than the buffered partial", () => {
    const typed = nextCommitAction(EMPTY_COMMIT_ORDER, {
      type: "typed",
      text: "typed version",
      buffered: { text: "I think yes" },
    });
    const lateVoice = nextCommitAction(typed.state, {
      type: "voiceFinal",
      text: "I think",
    });
    expect(lateVoice.submit).toEqual({ text: "I think", source: "voice" });
    expect(lateVoice.dropped).toBeNull();
  });
});

describe("isSupersededVoice", () => {
  it("keeps a queued voice answer suppressed after its typed replacement", () => {
    const typed = nextCommitAction(EMPTY_COMMIT_ORDER, {
      type: "typed",
      text: "typed",
      buffered: { text: "spoken", itemId: "item-1" },
    });
    expect(
      isSupersededVoice(typed.state, { text: "spoken", itemId: "item-1" }),
    ).toBe(true);
    expect(
      isSupersededVoice(typed.state, { text: "spoken", itemId: "item-2" }),
    ).toBe(false);
  });

  it("does not suppress a genuinely different queued answer", () => {
    const typed = nextCommitAction(EMPTY_COMMIT_ORDER, {
      type: "typed",
      text: "typed",
      buffered: { text: "I think", itemId: "item-1" },
    });
    expect(
      isSupersededVoice(typed.state, { text: "a new answer", itemId: "item-2" }),
    ).toBe(false);
  });
});

describe("shouldDispatchCommit", () => {
  const ready = {
    mounted: true,
    generation: 2,
    currentGeneration: 2,
    adapterOwned: true,
    completing: false,
    closed: false,
    persisted: false,
    voiceSuperseded: false,
  };

  it("dispatches an owned, current, incomplete answer", () => {
    expect(shouldDispatchCommit(ready)).toBe(true);
  });

  it("does not dispatch after completion starts or the room closes", () => {
    expect(shouldDispatchCommit({ ...ready, completing: true })).toBe(false);
    expect(shouldDispatchCommit({ ...ready, closed: true })).toBe(false);
    expect(shouldDispatchCommit({ ...ready, persisted: true })).toBe(false);
  });

  it("does not dispatch an answer owned by a replaced adapter", () => {
    expect(shouldDispatchCommit({ ...ready, generation: 1 })).toBe(false);
    expect(shouldDispatchCommit({ ...ready, adapterOwned: false })).toBe(false);
  });

  it("does not dispatch a voice answer a typed answer replaced", () => {
    expect(shouldDispatchCommit({ ...ready, voiceSuperseded: true })).toBe(false);
  });

  it("does not dispatch while unmounted", () => {
    expect(shouldDispatchCommit({ ...ready, mounted: false })).toBe(false);
  });
});

describe("createStartGate", () => {
  it("reconnects on retry after the first start already resolved", async () => {
    let starts = 0;
    const gate = createStartGate({
      adapter: {},
      start: () => {
        starts += 1;
        return Promise.resolve();
      },
      onFailure: () => undefined,
    });

    await gate.ensure();
    expect(starts).toBe(1);

    // Ordinary calls keep reusing the settled attempt.
    await gate.ensure();
    expect(starts).toBe(1);

    await gate.retry();
    expect(starts).toBe(2);
  });

  it("does not double-start while the first attempt is in flight", async () => {
    let starts = 0;
    let resolveStart: () => void = () => undefined;
    const gate = createStartGate({
      adapter: {},
      start: () => {
        starts += 1;
        return new Promise<void>((resolve) => {
          resolveStart = resolve;
        });
      },
      onFailure: () => undefined,
    });

    const first = gate.ensure();
    const second = gate.ensure();
    const retried = gate.retry();

    expect(starts).toBe(1);
    expect(second).toBe(first);
    expect(retried).toBe(first);

    resolveStart();
    await first;
    expect(starts).toBe(1);
  });

  it("reports a failed start and retries on the next call", async () => {
    let starts = 0;
    const failures: unknown[] = [];
    const gate = createStartGate({
      adapter: {},
      start: () => {
        starts += 1;
        return starts === 1
          ? Promise.reject(new Error("connect failed"))
          : Promise.resolve();
      },
      onFailure: (cause) => {
        failures.push(cause);
      },
    });

    await gate.ensure();
    expect(failures).toHaveLength(1);

    await gate.ensure();
    expect(starts).toBe(2);
  });
});

describe("nextMicAction", () => {
  it("keeps a plain mute submitting what was said", () => {
    expect(
      nextMicAction({
        micOn: true,
        bufferedCaption: "  my answer  ",
      }),
    ).toEqual({ kind: "stop", flush: true });
  });

  it("does not flush an empty caption on a plain mute", () => {
    expect(
      nextMicAction({
        micOn: true,
        bufferedCaption: "   ",
      }),
    ).toEqual({ kind: "stop", flush: false });
  });

  it("starts capture when the microphone is off", () => {
    expect(
      nextMicAction({
        micOn: false,
        bufferedCaption: "leftover words",
      }),
    ).toEqual({ kind: "start", flush: false });
  });
});

describe("typed answer superseding buffered voice", () => {
  it("drops only the replaced utterance at typing time; a later mute submits the later speech", async () => {
    const calls: string[] = [];
    const typed = nextCommitAction(EMPTY_COMMIT_ORDER, {
      type: "typed",
      text: "typed answer",
      buffered: { text: "spoken answer", itemId: "item-1" },
    });

    // At the moment of typing the adapter is told to drop what it had buffered,
    // which leaves capture open. Nothing is deferred to the mute.
    const outcome = await discardSupersededAnswer({
      superseded: typed.superseded,
      discardSpoken: async () => {
        calls.push("discard");
        return { resumed: true };
      },
    });
    expect(outcome).toEqual({ error: null, resumed: true });
    expect(calls).toEqual(["discard"]);

    // Speech the candidate starts after typing is a new answer: the mute plan
    // flushes and submits it, and it is not discarded.
    const laterSpeech = nextCommitAction(typed.state, {
      type: "voiceFinal",
      text: "spoken after typing",
      itemId: "item-2",
    });
    expect(laterSpeech.submit).toEqual({
      text: "spoken after typing",
      source: "voice",
    });
    expect(
      nextMicAction({
        micOn: true,
        bufferedCaption: "spoken after typing",
      }),
    ).toEqual({ kind: "stop", flush: true });
    expect(calls).toEqual(["discard"]);
  });

  it("does not call the adapter when nothing was replaced", async () => {
    let calls = 0;
    const outcome = await discardSupersededAnswer({
      superseded: null,
      discardSpoken: async () => {
        calls += 1;
        return { resumed: true };
      },
    });
    expect(outcome).toEqual({ error: null, resumed: false });
    expect(calls).toBe(0);
  });

  it("returns a discard failure instead of throwing it", async () => {
    const failure = new Error("discard failed");
    await expect(
      discardSupersededAnswer({
        superseded: { text: "spoken", itemId: "item-1" },
        discardSpoken: async () => {
          throw failure;
        },
      }),
    ).resolves.toEqual({ error: failure, resumed: false });
  });

  it("uses the adapter's restart result instead of an error-code allowlist", async () => {
    // A transport that loses its connection while re-opening capture resolves
    // discardSpoken with resumed:false. The microphone is off, so the next tap
    // starts capture rather than muting.
    const outcome = await discardSupersededAnswer({
      superseded: { text: "spoken", itemId: "item-1" },
      discardSpoken: async () => ({ resumed: false }),
    });
    expect(outcome).toEqual({ error: null, resumed: false });
    expect(micTapAction({ micOn: false })).toBe(
      "start",
    );
  });

  it("passes the visible utterance id, not whatever the adapter calls latest", async () => {
    // The hook holds a newer partial on screen while an older final settles. The
    // adapter must drop the line the candidate can see, so the id travels with
    // the discard instead of letting the adapter pick its own latest caption.
    const calls: Array<[string?]> = [];
    const outcome = await discardSupersededAnswer({
      superseded: { text: "newer partial", itemId: "item-b" },
      discardSpoken: async (...args: [string?]) => {
        calls.push(args);
        return { resumed: true };
      },
    });
    expect(outcome).toEqual({ error: null, resumed: true });
    expect(calls).toEqual([["item-b"]]);
  });

  it("calls the adapter with no id when the replaced line has none", async () => {
    // Without an id the adapter's own fallback must decide, so the hook passes
    // no argument at all rather than an empty or guessed identity.
    const calls: Array<[string?]> = [];
    const outcome = await discardSupersededAnswer({
      superseded: { text: "newer partial" },
      discardSpoken: async (...args: [string?]) => {
        calls.push(args);
        return { resumed: true };
      },
    });
    expect(outcome).toEqual({ error: null, resumed: true });
    expect(calls).toEqual([[]]);
  });

  it("ends a discarded line without an id the same way as an identified one", async () => {
    const identified = await discardSupersededAnswer({
      superseded: { text: "spoken", itemId: "item-1" },
      discardSpoken: async () => ({ resumed: false }),
    });
    const anonymous = await discardSupersededAnswer({
      superseded: { text: "spoken" },
      discardSpoken: async () => ({ resumed: false }),
    });
    expect(anonymous).toEqual(identified);
    // The transport lost capture while restarting; the next tap starts it
    // instead of muting, exactly as for an identified discard.
    expect(micTapAction({ micOn: false })).toBe(
      "start",
    );
  });
});

describe("completeThenClose", () => {
  it("does not close until the save resolves", async () => {
    const save = deferred();
    const calls: string[] = [];
    const result = completeThenClose({
      complete: async () => {
        calls.push("complete");
        await save.promise;
      },
      close: async () => {
        calls.push("close");
      },
    });

    await Promise.resolve();
    expect(calls).toEqual(["complete"]);

    save.resolve();
    await expect(result).resolves.toEqual({ ok: true });
    expect(calls).toEqual(["complete", "close"]);
  });

  it("never closes when the save rejects", async () => {
    const calls: string[] = [];
    const failure = new Error("save failed");
    const outcome = await completeThenClose({
      complete: async () => {
        calls.push("complete");
        throw failure;
      },
      close: async () => {
        calls.push("close");
      },
    });

    expect(outcome).toEqual({ ok: false, step: "complete", error: failure });
    expect(calls).toEqual(["complete"]);
  });

  it("reports a close failure after a successful save", async () => {
    const calls: string[] = [];
    const failure = new Error("close failed");
    const outcome = await completeThenClose({
      complete: async () => {
        calls.push("complete");
      },
      close: async () => {
        calls.push("close");
        throw failure;
      },
    });

    expect(outcome).toEqual({ ok: false, step: "close", error: failure });
    expect(calls).toEqual(["complete", "close"]);
  });
});

describe("statusAfterCompletion", () => {
  it("mirrors the adapter while no completion is running", () => {
    expect(
      statusAfterCompletion({
        adapterStatus: "listening",
        completion: "idle",
        adapterDone: false,
      }),
    ).toBe("listening");
  });

  it("keeps an adapter done claim in finishing until the save resolves", () => {
    expect(
      statusAfterCompletion({
        adapterStatus: "done",
        completion: "idle",
        adapterDone: true,
      }),
    ).toBe("finishing");
    expect(
      statusAfterCompletion({
        adapterStatus: "done",
        completion: "running",
        adapterDone: true,
      }),
    ).toBe("finishing");
  });

  it("is done only after the save succeeds and error after it fails", () => {
    expect(
      statusAfterCompletion({
        adapterStatus: "ready",
        completion: "complete",
        adapterDone: true,
      }),
    ).toBe("done");
    expect(
      statusAfterCompletion({
        adapterStatus: "done",
        completion: "failed",
        adapterDone: true,
      }),
    ).toBe("error");
  });
});

describe("releaseCaptureForCompletion", () => {
  it("stops provider capture with the stop-only operation", async () => {
    const calls: string[] = [];
    const stop = deferred();
    let settled = false;
    const releasing = releaseCaptureForCompletion(
      {
        stopCapture: async () => {
          calls.push("stopCapture");
          await stop.promise;
        },
      },
      true,
    ).then(() => {
      settled = true;
    });

    expect(calls).toEqual(["stopCapture"]);
    await Promise.resolve();
    expect(settled).toBe(false);

    stop.resolve();
    await releasing;
    expect(settled).toBe(true);
  });

  it("never uses the submitting mute path during completion", async () => {
    const calls: string[] = [];
    const adapter = {
      setMic: async () => {
        calls.push("setMic");
      },
      stopCapture: async () => {
        calls.push("stopCapture");
      },
    };
    await releaseCaptureForCompletion(adapter, true);
    // A setMic call here could post or retry a turn after completion started.
    expect(calls).toEqual(["stopCapture"]);
  });

  it("does not touch an adapter whose microphone is already off", async () => {
    const calls: string[] = [];
    await releaseCaptureForCompletion(
      {
        stopCapture: async () => {
          calls.push("stopCapture");
        },
      },
      false,
    );
    expect(calls).toEqual([]);
  });

  it("queues the stop behind a discard restart even while the view says off", async () => {
    // Typing over a partial restarts capture with micOn already false. A save
    // that starts before that restart settles must still stop capture, after
    // the restart, or provider capture keeps forwarding audio.
    const calls: string[] = [];
    const restart = deferred();
    const stop = deferred();
    const releasing = releaseCaptureForCompletion(
      {
        stopCapture: async () => {
          calls.push("stopCapture");
          await stop.promise;
        },
      },
      false,
      { pendingRestart: restart.promise },
    );

    await Promise.resolve();
    expect(calls).toEqual([]);
    restart.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(["stopCapture"]);
    stop.resolve();
    await releasing;
  });

  it("stops capture after a discard restart that rejected", async () => {
    const calls: string[] = [];
    const restart = deferred();
    const releasing = releaseCaptureForCompletion(
      {
        stopCapture: async () => {
          calls.push("stopCapture");
        },
      },
      false,
      { pendingRestart: restart.promise },
    );

    restart.reject(new Error("discard restart failed"));
    await expect(releasing).resolves.toBeUndefined();
    expect(calls).toEqual(["stopCapture"]);
  });

  it("still lets completion run when stopping capture fails", async () => {
    await expect(
      releaseCaptureForCompletion(
        {
          stopCapture: async () => {
            throw new Error("capture stop failed");
          },
        },
        true,
      ),
    ).resolves.toBeUndefined();
  });

  it("bounds the save when a capture stop never settles", async () => {
    // The empty-caption mute path runs its upload inside setMic(false); the
    // adapter's stopCapture queues behind it. Completion must not wait forever.
    const stop = deferred();
    let timedOut = false;
    let requestedMs = 0;
    const released = releaseCaptureForCompletion(
      { stopCapture: () => stop.promise },
      true,
      {
        scheduleTimeout: (ms) => {
          requestedMs = ms;
          timedOut = true;
          return Promise.resolve();
        },
      },
    );
    const outcome = await Promise.race([
      released.then(() => "released" as const),
      new Promise<"blocked">((resolve) => {
        setTimeout(() => resolve("blocked"), 100);
      }),
    ]);
    expect(outcome).toBe("released");
    expect(timedOut).toBe(true);
    expect(requestedMs).toBe(COMPLETION_RELEASE_TIMEOUT_MS);
    stop.resolve();
  });

  it("queues the stop behind a setMic(true) that has not settled yet", async () => {
    // Completion starts while the enable still waits for permission or provider
    // startup, so micOn is honestly false. The capture it opens would forward
    // audio after the save, so the stop waits for it and still runs.
    const calls: string[] = [];
    const enable = deferred();
    const releasing = releaseCaptureForCompletion(
      {
        stopCapture: async () => {
          calls.push("stopCapture");
        },
      },
      false,
      { pendingEnable: enable.promise },
    );

    await Promise.resolve();
    expect(calls).toEqual([]);
    enable.resolve();
    await releasing;
    expect(calls).toEqual(["stopCapture"]);
  });

  it("stops capture after an enable that rejected", async () => {
    const calls: string[] = [];
    const enable = deferred();
    const releasing = releaseCaptureForCompletion(
      {
        stopCapture: async () => {
          calls.push("stopCapture");
        },
      },
      false,
      { pendingEnable: enable.promise },
    );

    // A rejected enable can still have opened a provider session, so the stop
    // runs rather than being skipped.
    enable.reject(new Error("microphone permission denied"));
    await expect(releasing).resolves.toBeUndefined();
    expect(calls).toEqual(["stopCapture"]);
  });
});

describe("hydrated candidate answers", () => {
  it("never submits a restored answer echoed as a caption after its commit", () => {
    // The adapter emits restored history as turnCommitted; if a final caption
    // for the same item follows, the hook must not queue it as a new turn.
    const committed = nextCommitAction(EMPTY_COMMIT_ORDER, {
      type: "turnCommitted",
      text: "saved answer",
      id: "item-1",
    });
    const echo = nextCommitAction(committed.state, {
      type: "voiceFinal",
      text: "saved answer",
      itemId: "item-1",
    });
    expect(echo.submit).toBeNull();
    expect(echo.dropped).toBe("committed");
    expect(echo.state.submittedItemIds).toEqual([]);
  });

  it("still submits a genuinely new candidate answer after hydration", () => {
    const committed = nextCommitAction(EMPTY_COMMIT_ORDER, {
      type: "turnCommitted",
      text: "saved answer",
      id: "item-1",
    });
    const fresh = nextCommitAction(committed.state, {
      type: "voiceFinal",
      text: "a new answer",
      itemId: "item-2",
    });
    expect(fresh.submit).toEqual({ text: "a new answer", source: "voice" });
    expect(fresh.dropped).toBeNull();
  });

  it("keeps the restored item suppressed on a later replay", () => {
    const committed = nextCommitAction(EMPTY_COMMIT_ORDER, {
      type: "turnCommitted",
      text: "saved answer",
      id: "item-1",
    });
    const echo = nextCommitAction(committed.state, {
      type: "voiceFinal",
      text: "saved answer",
      itemId: "item-1",
    });
    const replay = nextCommitAction(echo.state, {
      type: "voiceFinal",
      text: "saved answer",
      itemId: "item-1",
    });
    expect(replay.submit).toBeNull();
    expect(replay.dropped).toBe("committed");
  });
});

describe("committedCandidateLine", () => {
  it("keys a committed answer by its submission id", () => {
    expect(committedCandidateLine({ text: "  Yes  ", id: "T7" })).toEqual({
      speaker: "candidate",
      text: "Yes",
      final: true,
      itemId: "T7",
    });
  });

  it("drops a blank committed answer", () => {
    expect(committedCandidateLine({ text: "   ", id: "T7" })).toBeNull();
  });
});

describe("upsertConversationLine", () => {
  it("replaces a replayed commit instead of appending it", () => {
    const line = committedCandidateLine({ text: "Yes", id: "T7" });
    if (!line) throw new Error("expected a committed line");
    const once = upsertConversationLine([], line);
    const replay = upsertConversationLine(once, line);
    expect(replay).toHaveLength(1);
    expect(replay[0]).toEqual(line);
  });

  it("keeps a genuine repeat with a different submission id", () => {
    const first = committedCandidateLine({ text: "Yes", id: "T7" });
    const second = committedCandidateLine({ text: "Yes", id: "T8" });
    if (!first || !second) throw new Error("expected committed lines");
    const lines = upsertConversationLine(upsertConversationLine([], first), second);
    expect(lines).toHaveLength(2);
  });
});

describe("applyRetract", () => {
  const lines = [
    {
      speaker: "candidate" as const,
      text: "draft answer",
      itemId: "c1",
      final: true,
    },
    {
      speaker: "interviewer" as const,
      text: "question",
      itemId: "q1",
      final: true,
    },
  ];

  it("clears the active candidate caption only when it is the retracted item", () => {
    const result = applyRetract(
      { lines, activeCandidateItemId: "c1" },
      { speaker: "candidate", itemId: "c1" },
    );
    expect(result.clearedActiveCaption).toBe(true);
    expect(result.activeCandidateItemId).toBeNull();
    expect(result.lines).toEqual([lines[1]]);
  });

  it("removes the line without clearing an unrelated live caption", () => {
    const result = applyRetract(
      { lines, activeCandidateItemId: "c2" },
      { speaker: "candidate", itemId: "c1" },
    );
    expect(result.clearedActiveCaption).toBe(false);
    expect(result.activeCandidateItemId).toBe("c2");
    expect(result.lines).toEqual([lines[1]]);
  });

  it("removes an interviewer line without touching the candidate caption", () => {
    const result = applyRetract(
      { lines, activeCandidateItemId: "c1" },
      { speaker: "interviewer", itemId: "q1" },
    );
    expect(result.clearedActiveCaption).toBe(false);
    expect(result.activeCandidateItemId).toBe("c1");
    expect(result.lines).toEqual([lines[0]]);
  });
});

describe("held candidate final", () => {
  it("keeps the newer partial when the held final is released and dropped", () => {
    // Final A was spoken first and is held by the worker. Partial B belongs to
    // the next utterance and is already on screen when A's hold expires.
    const afterB = { text: "a newer answer", itemId: "item-b" };
    const releasedA = captionAfterFinal({
      active: afterB,
      final: { text: "the held answer", itemId: "item-a" },
    });
    expect(releasedA).toEqual({
      text: "a newer answer",
      itemId: "item-b",
      active: false,
    });

    const dropped = captionAfterDroppedFinal(releasedA);
    expect(dropped).toEqual({
      text: "a newer answer",
      itemId: "item-b",
      clear: false,
    });
  });

  it("still displays and clears a final that owns the active caption", () => {
    const shown = captionAfterFinal({
      active: { text: "I built", itemId: "item-1" },
      final: { text: "I built an API", itemId: "item-1" },
    });
    expect(shown).toEqual({
      text: "I built an API",
      itemId: "item-1",
      active: true,
    });
    expect(captionAfterDroppedFinal(shown)).toEqual({
      text: "",
      itemId: null,
      clear: true,
    });
  });

  it("only lets an empty final clear the caption it owns", () => {
    // An older held turn settling with no text must not wipe a newer partial.
    const newer = captionAfterFinal({
      active: { text: "a newer answer", itemId: "item-b" },
      final: { text: "", itemId: "item-a" },
    });
    expect(newer).toEqual({
      text: "a newer answer",
      itemId: "item-b",
      active: false,
    });

    expect(
      captionAfterFinal({
        active: { text: "the held answer", itemId: "item-a" },
        final: { text: "", itemId: "item-a" },
      }).active,
    ).toBe(true);
  });

  it("recognises a no-id final that extends the visible partial", () => {
    expect(
      captionAfterFinal({
        active: { text: "I built", itemId: null },
        final: { text: "I built an API" },
      }),
    ).toEqual({ text: "I built an API", itemId: null, active: true });

    // A partial that the final does not extend belongs to a newer utterance.
    expect(
      captionAfterFinal({
        active: { text: "yesterday I built it", itemId: null },
        final: { text: "yes" },
      }),
    ).toEqual({ text: "yesterday I built it", itemId: null, active: false });
  });
});

describe("captionAfterTurnCommitted", () => {
  it("does not clear a newer partial that happens to share the committed words", () => {
    // Final A ("yes") was spoken first and held by the worker. Partial B ("yes")
    // belongs to the next utterance and is on screen when A commits. Equal text
    // is not identity: B stays visible and keeps its discard target.
    expect(
      captionAfterTurnCommitted({
        active: { text: "yes", itemId: "item-b" },
        committed: { text: "yes", itemId: "item-a" },
      }),
    ).toEqual({ text: "yes", itemId: "item-b", clear: false });
  });

  it("clears the caption when the committed turn is the active one", () => {
    expect(
      captionAfterTurnCommitted({
        active: { text: "I built an API", itemId: "item-a" },
        committed: { text: "I built an API", itemId: "item-a" },
      }),
    ).toEqual({ text: "", itemId: null, clear: true });
  });

  it("leaves a different caption alone", () => {
    expect(
      captionAfterTurnCommitted({
        active: { text: "a newer answer", itemId: "item-b" },
        committed: { text: "the held answer", itemId: "item-a" },
      }),
    ).toEqual({ text: "a newer answer", itemId: "item-b", clear: false });
  });

  it("falls back to text when either identity is unavailable", () => {
    // An unkeyed caption can only be matched by its words.
    expect(
      captionAfterTurnCommitted({
        active: { text: "yes", itemId: null },
        committed: { text: "yes", itemId: "item-a" },
      }).clear,
    ).toBe(true);
    // An unkeyed turn can only be matched by its words.
    expect(
      captionAfterTurnCommitted({
        active: { text: "yes", itemId: "item-b" },
        committed: { text: "yes" },
      }).clear,
    ).toBe(true);
    expect(
      captionAfterTurnCommitted({
        active: { text: "yes", itemId: "item-b" },
        committed: { text: "no" },
      }).clear,
    ).toBe(false);
  });

  it("does not clear an empty caption", () => {
    expect(
      captionAfterTurnCommitted({
        active: { text: "  ", itemId: "item-b" },
        committed: { text: "yes", itemId: "item-b" },
      }),
    ).toEqual({ text: "  ", itemId: "item-b", clear: false });
  });
});

describe("answerDraftAfterError (unsaved words are kept, never resent)", () => {
  it("puts the transcribed answer in the draft when nothing is typed", () => {
    expect(
      answerDraftAfterError({ unsavedText: "  I built the billing service.  ", currentDraft: "" }),
    ).toEqual({ draft: "I built the billing service.", unsavedText: null });
  });

  it("keeps the typed words and surfaces the voice answer separately", () => {
    expect(
      answerDraftAfterError({ unsavedText: "I built the billing service.", currentDraft: "Actually" }),
    ).toEqual({ draft: "Actually", unsavedText: "I built the billing service." });
    expect(
      unsavedAnswerNotice("I built the billing service.", "Your spoken answer was not saved."),
    ).toBe(
      'Your spoken answer was not saved. Your spoken answer was not saved: "I built the billing service."',
    );
  });

  it("leaves the draft alone when the failure carried no transcript", () => {
    expect(answerDraftAfterError({ unsavedText: null, currentDraft: "typed" })).toEqual({
      draft: "typed",
      unsavedText: null,
    });
    expect(answerDraftAfterError({ unsavedText: "   ", currentDraft: "" })).toEqual({
      draft: "",
      unsavedText: null,
    });
    expect(unsavedAnswerNotice(null, "  Your typed answer was not saved.  ")).toBe(
      "Your typed answer was not saved.",
    );
  });
});

describe("micStartState (a tap never hides a pending save)", () => {
  const save = { type: "complete" } as const;

  it("keeps a save-only retry visible while the microphone turns on", () => {
    expect(
      micStartState({ lastAction: save, failedAction: save, error: "Mute failed." }),
    ).toEqual({ saveAction: save, error: "Mute failed.", retryable: true });
  });

  it("clears an ordinary microphone error", () => {
    expect(
      micStartState({
        lastAction: { type: "setMic", on: true },
        failedAction: null,
        error: "Microphone off.",
      }),
    ).toEqual({ saveAction: null, error: null, retryable: false });
  });
});

describe("ownsSubmittedCaption (mute submission clears its own caption)", () => {
  // A mute submits the live caption the candidate can see. The adapter may
  // finalize more words than that caption held, so the shorter line must clear
  // once the commit lands - without wiping a newer utterance.
  it("clears the caption it submitted when the item ids match", () => {
    expect(
      ownsSubmittedCaption({
        active: { text: "I built", itemId: "asr-7" },
        submitted: { text: "I built", itemId: "asr-7" },
        committed: { text: "I built an API" },
      }),
    ).toBe(true);
  });

  it("clears a shorter same-utterance caption when ids are absent", () => {
    // Without ids the visible prefix is the only identity a short caption has.
    expect(
      ownsSubmittedCaption({
        active: { text: "I built", itemId: null },
        submitted: { text: "I built", itemId: null },
        committed: { text: "I built an API" },
      }),
    ).toBe(true);
  });

  it("keeps a different item id even when its text is a prefix of the commit", () => {
    // A newer partial can be a prefix of an older answer's finalized text. Its
    // own id proves it is a different caption, so the older commit must not wipe
    // it (and with it the discard target the candidate can see).
    expect(
      ownsSubmittedCaption({
        active: { text: "I built", itemId: "asr-8" },
        submitted: { text: "I built", itemId: "asr-7" },
        committed: { text: "I built an API" },
      }),
    ).toBe(false);
  });

  it("keeps equal text from a different item id", () => {
    expect(
      ownsSubmittedCaption({
        active: { text: "Frontend engineer", itemId: "asr-8" },
        submitted: { text: "Frontend engineer", itemId: "asr-7" },
        committed: { text: "  Frontend engineer  " },
      }),
    ).toBe(false);
  });

  it("keeps a newer partial that arrives before the commit settles", () => {
    expect(
      ownsSubmittedCaption({
        active: { text: "Frontend engineer. And also backend.", itemId: "asr-8" },
        submitted: { text: "Frontend engineer", itemId: "asr-7" },
        committed: { text: "Frontend engineer" },
      }),
    ).toBe(false);
  });

  it("keeps shorter unrelated text from a newer utterance", () => {
    expect(
      ownsSubmittedCaption({
        active: { text: "So the", itemId: "asr-8" },
        submitted: { text: "I built", itemId: "asr-7" },
        committed: { text: "I built an API" },
      }),
    ).toBe(false);
  });

  it("matches by text when the caption has no item id", () => {
    expect(
      ownsSubmittedCaption({
        active: { text: "Frontend engineer", itemId: null },
        submitted: { text: "Frontend engineer", itemId: null },
        committed: { text: "Frontend engineer" },
      }),
    ).toBe(true);
    expect(
      ownsSubmittedCaption({
        active: { text: "Backend engineer", itemId: null },
        submitted: { text: "Frontend engineer", itemId: null },
        committed: { text: "Frontend engineer" },
      }),
    ).toBe(false);
  });

  it("never clears when nothing was submitted or the caption is empty", () => {
    expect(
      ownsSubmittedCaption({
        active: { text: "Frontend engineer", itemId: "asr-7" },
        submitted: null,
        committed: { text: "Frontend engineer" },
      }),
    ).toBe(false);
    expect(
      ownsSubmittedCaption({
        active: { text: "", itemId: null },
        submitted: { text: "Frontend engineer", itemId: "asr-7" },
        committed: { text: "Frontend engineer" },
      }),
    ).toBe(false);
  });
});

describe("submitted caption ledger (one record per submission)", () => {
  it("clears only the caption of the submission that committed", () => {
    // Submission A is still posting when the candidate mutes on newer partial B.
    // B gets its own record, so A's commit cannot consume or clear it.
    let records = noteSubmittedCaption([], {
      text: "I built an API",
      itemId: "item-a",
    });
    records = noteSubmittedCaption(records, {
      text: "So the",
      itemId: "item-b",
    });

    const commitA = consumeSubmittedCaption({
      records,
      active: { text: "So the", itemId: "item-b" },
      committed: { text: "I built an API", id: "turn-a" },
    });
    expect(commitA.owned).toBe(false);
    expect(commitA.remaining).toEqual([{ text: "So the", itemId: "item-b" }]);

    const commitB = consumeSubmittedCaption({
      records: commitA.remaining,
      active: { text: "So the", itemId: "item-b" },
      committed: { text: "So the answer", id: "turn-b" },
    });
    expect(commitB.owned).toBe(true);
    expect(commitB.remaining).toEqual([]);
  });

  it("clears a single pending mute when its own turn commits", () => {
    const records = noteSubmittedCaption([], {
      text: "Frontend engineer",
      itemId: "asr-7",
    });
    const consumed = consumeSubmittedCaption({
      records,
      active: { text: "Frontend engineer", itemId: "asr-7" },
      committed: { text: "Frontend engineer", id: "turn-1" },
    });
    expect(consumed.owned).toBe(true);
    expect(consumed.remaining).toEqual([]);
  });

  it("does not clear a newer different-id partial that happens to be a prefix", () => {
    const records = noteSubmittedCaption([], {
      text: "I built",
      itemId: "item-a",
    });
    const consumed = consumeSubmittedCaption({
      records,
      active: { text: "I", itemId: "item-b" },
      committed: { text: "I built an API", id: "turn-a" },
    });
    expect(consumed.owned).toBe(false);
    expect(consumed.remaining).toEqual([]);
  });

  it("consumes nothing for a commit that matches no submission", () => {
    const records = noteSubmittedCaption([], {
      text: "I built an API",
      itemId: "item-a",
    });
    const consumed = consumeSubmittedCaption({
      records,
      active: { text: "So the", itemId: "item-b" },
      committed: { text: "A typed answer", id: "turn-typed" },
    });
    expect(consumed.owned).toBe(false);
    expect(consumed.remaining).toEqual(records);
  });

  it("bounds the ledger and forgets a submission that will never commit", () => {
    let records: ReturnType<typeof noteSubmittedCaption> = [];
    for (let index = 0; index < MAX_SUBMITTED_CAPTIONS + 1; index += 1) {
      records = noteSubmittedCaption(records, {
        text: `answer ${index}`,
        itemId: `item-${index}`,
      });
    }
    expect(records).toHaveLength(MAX_SUBMITTED_CAPTIONS);
    expect(records[0].itemId).toBe("item-1");

    const forgotten = forgetSubmittedCaption(records, {
      text: "answer 3",
      itemId: "item-3",
    });
    expect(forgotten).toHaveLength(MAX_SUBMITTED_CAPTIONS - 1);
    expect(forgotten.some((record) => record.itemId === "item-3")).toBe(false);
  });
});

describe("flushThenReleaseCapture (mute owns the flush, release only after it settles)", () => {
  it("flushes the buffered answer before stopping capture", async () => {
    const calls: string[] = [];
    const outcome = await flushThenReleaseCapture({
      flushSpoken: async () => {
        calls.push("flush");
      },
      stopCapture: async () => {
        calls.push("stop");
      },
    });
    expect(outcome).toEqual({ flushError: null, stopError: null });
    expect(calls).toEqual(["flush", "stop"]);
  });

  it("does not stop capture when the flush failed", async () => {
    let stops = 0;
    const outcome = await flushThenReleaseCapture({
      flushSpoken: async () => {
        throw new Error("upload failed");
      },
      stopCapture: async () => {
        stops += 1;
      },
    });
    expect(outcome.flushError).toBeInstanceOf(Error);
    expect(outcome.stopError).toBeNull();
    // stopCapture discards the retained tail; the hook releases it itself
    // after reporting the loss, never as part of a replay.
    expect(stops).toBe(0);
  });

  it("reports a stop failure after the answer itself was flushed", async () => {
    let flushes = 0;
    const outcome = await flushThenReleaseCapture({
      flushSpoken: async () => {
        flushes += 1;
      },
      stopCapture: async () => {
        throw new Error("stop failed");
      },
    });
    expect(outcome.flushError).toBeNull();
    expect(outcome.stopError).toBeInstanceOf(Error);
    expect(flushes).toBe(1);
  });
});

describe("muteFlushFailure", () => {
  it("reports a stale answer without offering a retry", () => {
    // The interview advanced before the mute uploaded; the adapter cleared the
    // retained answer, so a flush retry would resubmit something it no longer
    // holds.
    const stale = muteFlushFailure({ code: "stale_answer", message: "stale" });
    expect(stale.action).toBeNull();
    expect(stale.retryable).toBe(false);
    expect(stale.message).toBe(
      "Your answer was not saved because the interview has moved on.",
    );
    expect(isStaleAnswer({ code: "stale_answer" })).toBe(true);
  });

  it("recognises a sanitized adapter rejection that carries the code in info", () => {
    expect(
      isStaleAnswer({ info: { code: "stale_answer", message: "moved on" } }),
    ).toBe(true);
    expect(muteFlushFailure({ info: { code: "stale_answer" } }).action).toBeNull();
  });

  it("reports a transient flush failure as not saved without a retry", () => {
    const transient = muteFlushFailure(new Error("upload failed"));
    expect(transient.action).toBeNull();
    expect(transient.retryable).toBe(false);
    expect(transient.message).toBe("Your answer was not saved.");
  });

  it("does not treat another failure code as stale", () => {
    const transient = muteFlushFailure({ code: "network_error", message: "offline" });
    expect(transient.action).toBeNull();
    expect(transient.retryable).toBe(false);
    expect(isStaleAnswer({ code: "invalid_state" })).toBe(false);
    expect(isStaleAnswer(null)).toBe(false);
  });
});

describe("discardFailureState", () => {
  it("keeps an active typed-answer retry visible", () => {
    const decision = discardFailureState({
      activeRetry: true,
      message: "discard failed",
    });
    expect(decision.action).toBe("keep");
    expect(decision.error).toBeNull();
    expect(decision.retryable).toBe(true);
  });

  it("reports a discard failure alone without offering a typed retry", () => {
    const decision = discardFailureState({
      activeRetry: false,
      message: "discard failed",
    });
    expect(decision).toEqual({
      action: "report",
      error: "discard failed",
      retryable: false,
    });
  });
});

describe("micStateAfterRestart", () => {
  it("reports the relay restart as busy and not on", () => {
    const state = micStateAfterRestart({
      micWasOn: true,
      outcome: "pending",
    });
    expect(state).toEqual({ micOn: false, micBusy: true });
    // This is exactly what the shell renders as micStarting.
    expect(state.micBusy && !state.micOn).toBe(true);
  });

  it("turns the microphone back on only when capture resumed", () => {
    expect(
      micStateAfterRestart({ micWasOn: true, outcome: "resumed" }),
    ).toEqual({ micOn: true, micBusy: false });
    expect(
      micStateAfterRestart({ micWasOn: true, outcome: "failed" }),
    ).toEqual({ micOn: false, micBusy: false });
  });

  it("still submits the new answer on a mute after the resume", () => {
    const resumed = micStateAfterRestart({
      micWasOn: true,
      outcome: "resumed",
    });
    expect(
      nextMicAction({ micOn: resumed.micOn, bufferedCaption: "new words" }),
    ).toEqual({ kind: "stop", flush: true });
  });
});

describe("discardOwnsRestart", () => {
  it("lets a discard own the microphone only while no mute is settling", () => {
    expect(discardOwnsRestart({ micOn: true, mutePending: false })).toBe(true);
    // A mute tapped while the partial caption was visible still owns the
    // microphone: resolving the discard must not report it on again.
    expect(discardOwnsRestart({ micOn: true, mutePending: true })).toBe(false);
    expect(discardOwnsRestart({ micOn: false, mutePending: false })).toBe(false);
  });

  it("still restores mic-on for a discard that owns the restart", () => {
    const owns = discardOwnsRestart({ micOn: true, mutePending: false });
    expect(
      micStateAfterRestart({ micWasOn: owns, outcome: "resumed" }),
    ).toEqual({ micOn: true, micBusy: false });
  });
});

describe("discardRestartDecision (submitTyped's settle path)", () => {
  const active = {
    micWasOn: true,
    muteOwnedAtSubmit: false,
    mutePending: false,
    roomActive: true,
  };

  it("keeps the microphone off when a mute is still pending", () => {
    expect(
      discardRestartDecision({
        ...active,
        mutePending: true,
        outcome: "resumed",
      }),
    ).toEqual({ kind: "none" });
  });

  it("keeps the microphone off when the mute was pending at submit and settled since", () => {
    // The mute marker may be gone by the time the discard resolves; the mute
    // that overlapped the submit still owns the microphone.
    expect(
      discardRestartDecision({
        ...active,
        muteOwnedAtSubmit: true,
        outcome: "resumed",
      }),
    ).toEqual({ kind: "none" });
  });

  it("restores mic-on when the discard owns a successful restart", () => {
    expect(
      discardRestartDecision({ ...active, outcome: "resumed" }),
    ).toEqual({ kind: "restore", micOn: true, micBusy: false });
  });

  it("does not clean up a failed discard while a mute owns the microphone", () => {
    expect(
      discardRestartDecision({
        ...active,
        mutePending: true,
        outcome: "failed",
      }),
    ).toEqual({ kind: "none" });
  });

  it("cleans up a failed discard that owns the restart", () => {
    expect(
      discardRestartDecision({ ...active, outcome: "failed" }),
    ).toEqual({ kind: "terminal" });
  });

  it("does not restore mic-on after completion owns the room", () => {
    expect(
      discardRestartDecision({
        ...active,
        roomActive: false,
        outcome: "resumed",
      }),
    ).toEqual({ kind: "none" });
  });

  it("has nothing to decide when the microphone was already off", () => {
    expect(
      discardRestartDecision({
        ...active,
        micWasOn: false,
        outcome: "resumed",
      }),
    ).toEqual({ kind: "none" });
  });
});

describe("muteAfterSettle", () => {
  it("lets the mute that set the marker clear it", () => {
    expect(muteAfterSettle({ ownerEpoch: 3, settlingEpoch: 3 })).toEqual({
      ownerEpoch: null,
      pending: false,
    });
  });

  it("does not let a superseded mute clear a newer marker", () => {
    expect(muteAfterSettle({ ownerEpoch: 4, settlingEpoch: 3 })).toEqual({
      ownerEpoch: 4,
      pending: true,
    });
  });

  it("reports no pending mute when no marker is owned", () => {
    expect(muteAfterSettle({ ownerEpoch: null, settlingEpoch: 3 })).toEqual({
      ownerEpoch: null,
      pending: false,
    });
  });
});

describe("micViewAfterRestartFailure", () => {
  it("clears the microphone samples when the restart is terminal", () => {
    expect(micViewAfterRestartFailure()).toEqual({
      micOn: false,
      micBusy: false,
      micLevel: 0,
      isUserSpeaking: false,
    });
  });
});

describe("retryActionAfterAdapterError", () => {
  const stopMicAction = { type: "setMic" as const, on: false };

  it.each(["capture_failed", "mic_failed", "bridge_failed"])(
    "opens the microphone again after %s instead of resending an answer",
    (errorCode) => {
      expect(
        retryActionAfterAdapterError({
          retryable: true,
          startupFailed: false,
          errorCode,
          lastAction: stopMicAction,
        }),
      ).toEqual({ type: "setMic", on: true });
    },
  );

  it("still restarts a failed startup", () => {
    expect(
      retryActionAfterAdapterError({
        retryable: true,
        startupFailed: true,
        errorCode: "open_failed",
        lastAction: stopMicAction,
      }),
    ).toEqual({ type: "start" });
  });

  it.each(["turn_failed", "provider_rejected", "invalid_state"])(
    "replays only a microphone action for an ordinary turn failure like %s",
    (errorCode) => {
      expect(
        retryActionAfterAdapterError({
          retryable: true,
          startupFailed: false,
          errorCode,
          lastAction: stopMicAction,
        }),
      ).toBe(stopMicAction);
    },
  );

  it("offers no retry for a non-retryable stale answer", () => {
    expect(
      retryActionAfterAdapterError({
        retryable: false,
        startupFailed: false,
        errorCode: "stale_answer",
        lastAction: stopMicAction,
      }),
    ).toBeNull();
  });
});

describe("captureDeadAfterError", () => {
  it.each(["capture_failed", "mic_failed", "bridge_failed"])(
    "treats %s as a dead provider capture",
    (errorCode) => {
      expect(
        captureDeadAfterError({
          retryable: true,
          startupFailed: false,
          errorCode,
        }),
      ).toBe(true);
    },
  );

  it("keeps a retryable transcription failure on the retained-answer path", () => {
    for (const errorCode of [
      "network_error",
      "timeout",
      "bad_response",
      "provider_rejected",
      "http_500",
    ]) {
      expect(
        captureDeadAfterError({
          retryable: true,
          startupFailed: false,
          errorCode,
        }),
      ).toBe(false);
    }
  });

  it("does not treat a startup failure or a stale answer as a dead capture", () => {
    expect(
      captureDeadAfterError({
        retryable: true,
        startupFailed: true,
        errorCode: "mic_failed",
      }),
    ).toBe(false);
    expect(
      captureDeadAfterError({
        retryable: true,
        startupFailed: false,
        errorCode: "stale_answer",
      }),
    ).toBe(false);
    expect(
      captureDeadAfterError({
        retryable: false,
        startupFailed: false,
        errorCode: "capture_failed",
      }),
    ).toBe(false);
  });
});

describe("commit rejection", () => {
  it("recognises a cancelled turn by its code, not its class", () => {
    const cause = {
      code: "turn_cancelled",
      message: "Your answer was not sent because the interview connection closed.",
      retryable: false,
    };
    expect(isTurnCancelled(cause)).toBe(true);
    expect(isTurnCancelled(new Error("network failed"))).toBe(false);
    expect(isTurnCancelled({ code: "other" })).toBe(false);
  });

  it("restores the typed draft without a retry or an overwritten disconnect error", () => {
    const effect = commitRejectionEffect({ source: "typed", cancelled: true });
    expect(effect).toEqual({
      restoreTypedDraft: true,
      restoreCaption: false,
    });

    // The room already reported the disconnect; the cancellation must not
    // replace its message or its retryable flag.
    const before = {
      typedDraft: "",
      error: "The interview connection closed.",
      retryable: true,
    };
    const after = {
      typedDraft: effect.restoreTypedDraft ? "my typed answer" : before.typedDraft,
      error: before.error,
      retryable: before.retryable,
    };
    expect(after).toEqual({
      typedDraft: "my typed answer",
      error: "The interview connection closed.",
      retryable: true,
    });
  });

  it("restores the typed draft after an ordinary rejection and never retries", () => {
    expect(commitRejectionEffect({ source: "typed", cancelled: false })).toEqual({
      restoreTypedDraft: true,
      restoreCaption: false,
    });
  });

  it("restores a stale typed answer and never retries", () => {
    const cause = { code: "stale_answer" };
    expect(isStaleAnswer(cause)).toBe(true);
    expect(
      commitRejectionEffect({
        source: "typed",
        cancelled: isTurnCancelled(cause),
      }),
    ).toEqual({ restoreTypedDraft: true, restoreCaption: false });
  });

  it("restores the caption after an ordinary voice rejection and never retries", () => {
    expect(commitRejectionEffect({ source: "voice", cancelled: false })).toEqual({
      restoreTypedDraft: false,
      restoreCaption: true,
    });
  });

  it("does not restore a voice caption for a cancelled turn", () => {
    expect(commitRejectionEffect({ source: "voice", cancelled: true })).toEqual({
      restoreTypedDraft: false,
      restoreCaption: false,
    });
  });
});

describe("completionAfterFlushWait", () => {
  it("keeps the room open with the retained-answer retry when the flush rejects", () => {
    expect(completionAfterFlushWait("rejected")).toEqual({
      save: false,
      retainAnswer: true,
      fence: false,
    });
  });

  it("fences only a flush that genuinely timed out", () => {
    expect(completionAfterFlushWait("timeout")).toEqual({
      save: true,
      retainAnswer: false,
      fence: true,
    });
    expect(completionAfterFlushWait("settled")).toEqual({
      save: true,
      retainAnswer: false,
      fence: false,
    });
    expect(completionAfterFlushWait("idle")).toEqual({
      save: true,
      retainAnswer: false,
      fence: false,
    });
  });
  it("goes straight to completion after a successful flush", () => {
    // A successful flush keeps its answer, so the save proceeds without any
    // recovery action and nothing is retained or fenced.
    expect(completionAfterFlushWait("settled")).toEqual({
      save: true,
      retainAnswer: false,
      fence: false,
    });
    expect(flushRejectionRecovery({ planReady: true }).action).toEqual({
      type: "complete",
    });
  });
});

describe("flushRejectionRecovery (failed mute during planner completion)", () => {
  it("offers a completion-only save action for a ready plan, never an answer retry", () => {
    const recovery = flushRejectionRecovery({ planReady: true });
    expect(recovery).toEqual({
      action: { type: "complete" },
      retryable: true,
    });
    // The retry runs `beginCompletion()`; it must not resubmit or replay audio.
    expect(recovery.action?.type).not.toBe("setMic");
    expect(recovery.action?.type).not.toBe("start");
  });

  it("offers no retry when the plan was not ready to save", () => {
    expect(flushRejectionRecovery({ planReady: false })).toEqual({
      action: null,
      retryable: false,
    });
  });
});

describe("commitRejectionRecovery (typed answer during failed startup)", () => {
  const failedStartup = {
    adapterStatus: "connecting" as const,
    roomRetryable: true,
    failedAction: { type: "start" as const },
    openingSettled: false,
  };

  it("keeps the start retry visible when the room never opened", () => {
    expect(
      commitRejectionRecovery({ cancelled: false, ...failedStartup }),
    ).toEqual({ report: true, retryable: true, retryStart: true });
  });

  it("keeps the start retry when the adapter errored before opening", () => {
    expect(
      commitRejectionRecovery({
        cancelled: false,
        adapterStatus: "error",
        roomRetryable: false,
        failedAction: null,
        openingSettled: false,
      }),
    ).toEqual({ report: true, retryable: true, retryStart: true });
  });

  it("reports an ordinary answer rejection without a retry after the room opened", () => {
    expect(
      commitRejectionRecovery({
        cancelled: false,
        adapterStatus: "listening",
        roomRetryable: false,
        failedAction: null,
        openingSettled: true,
      }),
    ).toEqual({ report: true, retryable: false, retryStart: false });
  });

  it("does not arm a start retry before any startup failure", () => {
    const recovery = commitRejectionRecovery({
      cancelled: false,
      adapterStatus: "connecting",
      roomRetryable: false,
      failedAction: null,
      openingSettled: false,
    });
    expect(recovery.retryStart).toBe(false);
    expect(recovery.retryable).toBe(false);
  });

  it("leaves a cancelled turn's disconnect error alone", () => {
    expect(
      commitRejectionRecovery({ cancelled: true, ...failedStartup }),
    ).toEqual({ report: false, retryable: false, retryStart: false });
  });

  it("recognises the startup states and stops recognising them once open", () => {
    expect(isStartupFailureStatus("idle")).toBe(true);
    expect(isStartupFailureStatus("connecting")).toBe(true);
    expect(isStartupFailureStatus("ready")).toBe(false);
    expect(isStartupFailureStatus("listening")).toBe(false);
  });
});

describe("allowsFencedEvent", () => {
  it("applies every event when no flush was abandoned", () => {
    expect(allowsFencedEvent(false, { type: "turnCommitted" })).toBe(true);
    expect(
      allowsFencedEvent(false, { type: "caption", speaker: "candidate" }),
    ).toBe(true);
  });

  it("drops a timed-out flush's late candidate turn, caption and retraction", () => {
    expect(allowsFencedEvent(true, { type: "turnCommitted" })).toBe(false);
    expect(
      allowsFencedEvent(true, { type: "caption", speaker: "candidate" }),
    ).toBe(false);
    expect(
      allowsFencedEvent(true, { type: "retract", speaker: "candidate" }),
    ).toBe(false);
  });

  it("still lets interviewer output and lifecycle events through", () => {
    expect(
      allowsFencedEvent(true, { type: "caption", speaker: "interviewer" }),
    ).toBe(true);
    expect(
      allowsFencedEvent(true, { type: "retract", speaker: "interviewer" }),
    ).toBe(true);
    expect(allowsFencedEvent(true, { type: "reply" })).toBe(true);
    expect(allowsFencedEvent(true, { type: "status" })).toBe(true);
    expect(allowsFencedEvent(true, { type: "done" })).toBe(true);
    expect(allowsFencedEvent(true, { type: "error" })).toBe(true);
  });
});

describe("typedSubmitAllowed", () => {
  const listening = {
    typedLocked: false,
    closed: false,
    persisted: false,
    completionRunning: false,
    completionFailed: false,
  };

  it("accepts typing while the room is listening", () => {
    expect(typedSubmitAllowed(listening)).toBe(true);
  });

  it("refuses typing while the plan is saving or locked", () => {
    expect(typedSubmitAllowed({ ...listening, typedLocked: true })).toBe(false);
  });

  it("refuses typing once the room is closed, persisted or finishing", () => {
    expect(typedSubmitAllowed({ ...listening, closed: true })).toBe(false);
    expect(typedSubmitAllowed({ ...listening, persisted: true })).toBe(false);
    expect(typedSubmitAllowed({ ...listening, completionRunning: true })).toBe(false);
    expect(typedSubmitAllowed({ ...listening, completionFailed: true })).toBe(false);
  });
});

describe("micTapAction", () => {
  it("only stops a live microphone or starts a fresh one", () => {
    expect(micTapAction({ micOn: true })).toBe("stop");
    expect(micTapAction({ micOn: false })).toBe("start");
  });
});

describe("instant microphone toggle", () => {
  it("shows the new state before the provider call resolves", async () => {
    const queue = createMicOperationQueue();
    const provider = deferred();
    let visible = false;
    let adapterOpened = false;

    // startMic() publishes the visible state synchronously and only then
    // queues the provider call; the queue must not gate the button.
    visible = true;
    queue.run({
      kind: "enable",
      run: async () => {
        await provider.promise;
        adapterOpened = true;
      },
    });

    await flushMicrotasks();
    expect(visible).toBe(true);
    expect(adapterOpened).toBe(false);
    expect(queue.running).toBe(true);

    provider.resolve();
    await flushMicrotasks();
    expect(adapterOpened).toBe(true);
  });

  it("ends in the last requested state when taps race a slow enable", async () => {
    const queue = createMicOperationQueue();
    const first = deferred();
    const calls: string[] = [];

    queue.run({
      kind: "enable",
      run: async () => {
        calls.push("enable-1");
        await first.promise;
      },
    });
    await flushMicrotasks();

    queue.run({
      kind: "enable",
      run: async () => {
        calls.push("enable-2");
      },
    });
    queue.run({
      kind: "enable",
      run: async () => {
        calls.push("enable-3");
      },
    });
    // Only the newest waiting enable survives: the taps in between describe
    // states the candidate already left.
    expect(queue.pendingCount).toBe(1);
    expect(calls).toEqual(["enable-1"]);

    first.resolve();
    await flushMicrotasks();
    expect(calls).toEqual(["enable-1", "enable-3"]);
    expect(queue.running).toBe(false);
  });

  it("releases the tap-time level resources of a replaced enable", async () => {
    const queue = createMicOperationQueue();
    const first = deferred();
    let discarded = 0;

    queue.run({ kind: "enable", run: () => first.promise });
    await flushMicrotasks();
    queue.run({
      kind: "enable",
      run: async () => undefined,
      discard: () => {
        discarded += 1;
      },
    });
    queue.run({ kind: "enable", run: async () => undefined });
    expect(discarded).toBe(1);

    first.resolve();
    await flushMicrotasks();
    expect(queue.pendingCount).toBe(0);
  });

  it("still submits a mute queued behind a slow enable, and a later enable cannot drop it", async () => {
    const queue = createMicOperationQueue();
    const hold = deferred();
    const order: string[] = [];
    let submissions = 0;

    queue.run({
      kind: "enable",
      run: async () => {
        order.push("enable");
        await hold.promise;
      },
    });
    await flushMicrotasks();

    queue.run({
      kind: "mute",
      run: async () => {
        submissions += 1;
        order.push("mute");
      },
    });
    queue.run({
      kind: "enable",
      run: async () => {
        order.push("enable-after-mute");
      },
    });


    hold.resolve();
    await flushMicrotasks();

    // The mute is not coalesced away by the enable the candidate tapped after
    // it: it is the submit gesture, and it runs exactly once.
    expect(submissions).toBe(1);
    expect(order).toEqual(["enable", "mute", "enable-after-mute"]);
  });

  it("reverts the visible state and reports a failed enable", () => {
    expect(
      micEnableFailureState({
        tapEpoch: 2,
        currentEpoch: 2,
        mounted: true,
        message: "Microphone access was denied.",
      }),
    ).toEqual({
      micOn: false,
      retryable: true,
      error: "Microphone access was denied.",
    });
  });

  it("leaves a superseded enable's state alone", () => {
    expect(
      micEnableFailureState({
        tapEpoch: 2,
        currentEpoch: 3,
        mounted: true,
        message: "denied",
      }),
    ).toBeNull();
    expect(
      micEnableFailureState({
        tapEpoch: 2,
        currentEpoch: 2,
        mounted: false,
        message: "denied",
      }),
    ).toBeNull();
    expect(micTapSettlement({ tapEpoch: 2, currentEpoch: 2, mounted: true })).toBe(
      "applied",
    );
    expect(micTapSettlement({ tapEpoch: 2, currentEpoch: 3, mounted: true })).toBe(
      "superseded",
    );
  });

  it("never opens capture for an enable a completion invalidated", async () => {
    const queue = createMicOperationQueue();
    const hold = deferred();
    let currentEpoch = 1;
    let opened = 0;

    queue.run({
      kind: "enable",
      run: async () => {
        await hold.promise;
      },
    });
    await flushMicrotasks();

    queue.run({
      kind: "enable",
      run: async () => {
        if (
          micTapSettlement({ tapEpoch: 1, currentEpoch, mounted: true }) ===
          "applied"
        ) {
          opened += 1;
        }
      },
    });

    // Completion bumps the epoch and stops capture itself; the queued enable
    // must not reopen it afterwards.
    currentEpoch += 1;
    hold.resolve();
    await flushMicrotasks();
    expect(opened).toBe(0);
  });

  it("leaves a mute pending in the queue to flush before stopping capture", () => {
    // The mute that superseded an enable flushes the words the provider heard,
    // so the enable must not close capture underneath that flush.
    expect(staleEnableStopsCapture({ mutePending: true })).toBe(false);
  });

  it("stops the capture a superseded enable opened when no mute owns it", () => {
    // Completion, unmount and a newer enable do not flush, so the stale
    // continuation is the only thing that can close this capture.
    expect(staleEnableStopsCapture({ mutePending: false })).toBe(true);
  });
});

describe("initial microphone preference", () => {
  const readyRoom = {
    initialMicOn: true,
    userTapped: false,
    alreadyApplied: false,
    roomReady: true,
    roomClosed: false,
    completionRunning: false,
    completionFailed: false,
  };

  it("enables capture once the room is ready", () => {
    expect(shouldAutoEnableMic(readyRoom)).toBe(true);
  });

  it("stays muted by default and waits for readiness", () => {
    expect(shouldAutoEnableMic({ ...readyRoom, initialMicOn: false })).toBe(
      false,
    );
    expect(shouldAutoEnableMic({ ...readyRoom, roomReady: false })).toBe(false);
  });

  it("lets an explicit tap win over the stored preference", () => {
    expect(shouldAutoEnableMic({ ...readyRoom, userTapped: true })).toBe(false);
  });

  it("never applies after completion, a closed room or a failed rejoin", () => {
    expect(shouldAutoEnableMic({ ...readyRoom, alreadyApplied: true })).toBe(
      false,
    );
    expect(shouldAutoEnableMic({ ...readyRoom, completionRunning: true })).toBe(
      false,
    );
    expect(shouldAutoEnableMic({ ...readyRoom, completionFailed: true })).toBe(
      false,
    );
    expect(shouldAutoEnableMic({ ...readyRoom, roomClosed: true })).toBe(false);
  });
});

describe("release-only retry microphone ownership", () => {
  const roomActive = {
    roomClosed: false,
    persisted: false,
    completionRunning: false,
    completionFailed: false,
  };

  it("holds the microphone for the whole stop wait", () => {
    const pending = micDuringCaptureRelease("pending");
    expect(pending).toEqual({ micOn: false, micBusy: true });

    // A tap would ask for capture here. The busy flag is what makes
    // onToggleMute inert, so that intent never reaches startMic() and cannot
    // queue setMic(true) behind the stop.
    expect(micTapAction({ micOn: pending.micOn })).toBe(
      "start",
    );
    expect(micTapAllowed({ ...roomActive, micBusy: pending.micBusy })).toBe(false);

    // The release never claims capture is listening while it is stopping.
    expect(pending.micOn).toBe(false);
  });

  it("releases ownership when the stop resolves", () => {
    const released = micDuringCaptureRelease("released");
    expect(released).toEqual({ micOn: false, micBusy: false });
    // Completion's release may be skipped only because this stop already
    // stopped capture; the control works again for a later tap.
    expect(micTapAllowed({ ...roomActive, micBusy: released.micBusy })).toBe(true);
  });

  it("releases ownership when the stop rejects and keeps the retry usable", () => {
    const failed = micDuringCaptureRelease("failed");
    expect(failed).toEqual({ micOn: false, micBusy: false });
    // The microphone is off because a rejected stop is no proof that the relay
    // was released, and the release-only Retry is offered again.
    expect(failed.micOn).toBe(false);
    expect(micTapAllowed({ ...roomActive, micBusy: failed.micBusy })).toBe(true);
  });

  it("keeps a settled release inert once the room is finishing or closed", () => {
    const released = micDuringCaptureRelease("released");
    const allowed = { micBusy: released.micBusy };
    expect(
      micTapAllowed({ ...roomActive, ...allowed, completionRunning: true }),
    ).toBe(false);
    expect(
      micTapAllowed({ ...roomActive, ...allowed, completionFailed: true }),
    ).toBe(false);
    expect(micTapAllowed({ ...roomActive, ...allowed, persisted: true })).toBe(
      false,
    );
    expect(micTapAllowed({ ...roomActive, ...allowed, roomClosed: true })).toBe(
      false,
    );
  });
});

describe("settleInFlightFlush", () => {
  it("is idle when no flush is in flight", async () => {
    const outcome = await settleInFlightFlush({
      inFlight: null,
      timeoutMs: COMPLETION_FLUSH_TIMEOUT_MS,
      scheduleTimeout: async () => undefined,
    });
    expect(outcome).toBe("idle");
  });

  it("waits for the in-flight mute flush before completion may save", async () => {
    const flush = deferred();
    const timeout = deferred();
    let settled = false;
    const waiting = settleInFlightFlush({
      inFlight: flush.promise,
      timeoutMs: COMPLETION_FLUSH_TIMEOUT_MS,
      scheduleTimeout: () => timeout.promise,
    }).then((outcome) => {
      settled = true;
      return outcome;
    });

    await Promise.resolve();
    expect(settled).toBe(false);
    flush.resolve();
    expect(await waiting).toBe("settled");
    expect(settled).toBe(true);
  });

  it("bounds the wait so a stalled provider cannot block the save", async () => {
    const flush = deferred();
    const timeout = deferred();
    const waiting = settleInFlightFlush({
      inFlight: flush.promise,
      timeoutMs: 5,
      scheduleTimeout: () => timeout.promise,
    });
    timeout.resolve();
    expect(await waiting).toBe("timeout");
    flush.resolve();
  });

  it("reports a flush that rejects before the deadline as rejected", async () => {
    const flush = deferred();
    const timeout = deferred();
    const waiting = settleInFlightFlush({
      inFlight: flush.promise,
      timeoutMs: COMPLETION_FLUSH_TIMEOUT_MS,
      scheduleTimeout: () => timeout.promise,
    });
    flush.reject(new Error("upload failed"));
    expect(await waiting).toBe("rejected");
    // Completion must not treat this as a flush that is safe to save over.
    expect(completionAfterFlushWait("rejected").retainAnswer).toBe(true);
    timeout.resolve();
  });
});

describe("requiresRejoin (a dead room needs a new adapter)", () => {
  it("offers a rejoin for a disposed or missing conversation", () => {
    expect(requiresRejoin({ code: "disposed", retryable: false })).toBe(true);
    expect(requiresRejoin({ code: "not_found", retryable: false })).toBe(true);
  });

  it("keeps retryable connection failures on the rejoin path", () => {
    expect(requiresRejoin({ code: "room_disconnected", retryable: true })).toBe(
      true,
    );
    expect(requiresRejoin({ code: "worker_silent", retryable: true })).toBe(
      true,
    );
  });

  it("does not rebuild the room for an ordinary answer failure", () => {
    expect(requiresRejoin({ code: "turn_failed", retryable: true })).toBe(false);
    expect(requiresRejoin({ code: "stale_answer", retryable: false })).toBe(
      false,
    );
  });
});
