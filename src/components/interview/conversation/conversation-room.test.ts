import { describe, expect, it } from "vitest";
import {
  EMPTY_COMMIT_ORDER,
  completeThenClose,
  nextCommitAction,
  statusAfterCompletion,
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
