import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptEntry } from "@/lib/interview/room";
import {
  PARTIAL_RESTORE_DELAY_MS,
  createBargeInController,
  createCapturePostGateQueue,
  createSpeakingReporter,
  createTerminalAnswerSlots,
  deferredInterviewerForAudio,
  isLiveBridgeYield,
  liveAnswerFailureOwnsCaption,
  markInterviewerAudioPlayed,
  storedOpeningAudioSequence,
  storedOpeningFallbackSequence,
  storedOpeningNeedingAudio,
  storedOpeningQuestion,
  typedAnswerKeyForDispatch,
  typedTurnRequestBody,
} from "./use-composed-interview";

function transcriptEntry(overrides: Partial<TranscriptEntry>): TranscriptEntry {
  return {
    sequenceNumber: 1,
    speakerType: "interviewer",
    messageKind: "primary_question",
    contentText: "Tell me about yourself",
    assessmentUnitId: null,
    ...overrides,
  };
}

function bargeInActions() {
  return {
    duck: vi.fn(),
    restore: vi.fn(),
    interrupt: vi.fn(),
  };
}

/**
 * Server-driven barge-in policy: a partial may be a backchannel, so it only
 * ducks the interviewer briefly. Only the server's semantic `yield` (or a
 * final transcript as a safety net) cuts the interviewer off.
 */
describe("server-driven barge-in controller", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("ducks on partial without interrupting, then restores after the window", () => {
    const controller = createBargeInController();
    const actions = bargeInActions();

    controller.partial(actions);

    expect(actions.duck).toHaveBeenCalledTimes(1);
    expect(actions.interrupt).not.toHaveBeenCalled();
    expect(actions.restore).not.toHaveBeenCalled();

    vi.advanceTimersByTime(PARTIAL_RESTORE_DELAY_MS - 1);
    expect(actions.restore).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(actions.restore).toHaveBeenCalledTimes(1);
    expect(actions.interrupt).not.toHaveBeenCalled();
  });

  it("refreshes the partial restore window on every partial", () => {
    const controller = createBargeInController();
    const actions = bargeInActions();

    controller.partial(actions);
    vi.advanceTimersByTime(PARTIAL_RESTORE_DELAY_MS - 100);
    controller.partial(actions);

    vi.advanceTimersByTime(PARTIAL_RESTORE_DELAY_MS - 1);
    expect(actions.restore).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(actions.restore).toHaveBeenCalledTimes(1);
  });

  it("yield restores and interrupts, cancelling a pending partial restore", () => {
    const controller = createBargeInController();
    const actions = bargeInActions();

    controller.partial(actions);
    controller.yield(actions);

    expect(actions.restore).toHaveBeenCalledTimes(1);
    expect(actions.interrupt).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(PARTIAL_RESTORE_DELAY_MS);
    // The partial timer was cleared; yield's single restore stands.
    expect(actions.restore).toHaveBeenCalledTimes(1);
  });

  it("keeps the transcript safety-net interrupt", () => {
    const controller = createBargeInController();
    const actions = bargeInActions();

    controller.transcript(actions);

    expect(actions.restore).toHaveBeenCalledTimes(1);
    expect(actions.interrupt).toHaveBeenCalledTimes(1);
  });

  it("reset clears the timer and restores gain", () => {
    const controller = createBargeInController();
    const actions = bargeInActions();

    controller.partial(actions);
    controller.reset(actions);

    expect(actions.restore).toHaveBeenCalledTimes(1);
    expect(actions.interrupt).not.toHaveBeenCalled();

    vi.advanceTimersByTime(PARTIAL_RESTORE_DELAY_MS);
    expect(actions.restore).toHaveBeenCalledTimes(1);
  });
});

describe("isLiveBridgeYield", () => {
  it("recognises only the server yield event", () => {
    expect(isLiveBridgeYield('{"type":"yield"}')).toBe(true);
    expect(isLiveBridgeYield('{"type":"partial","text":"uh-huh"}')).toBe(false);
    expect(isLiveBridgeYield('{"type":"transcript","text":"Hello"}')).toBe(false);
    expect(isLiveBridgeYield("not json")).toBe(false);
    expect(isLiveBridgeYield('{"type":null}')).toBe(false);
  });
});

describe("typed answer dispatch binding", () => {
  it("binds the unit open when a queued answer reaches the POST gate", async () => {
    let release!: () => void;
    const queued = new Promise<void>((resolve) => { release = resolve; });
    let unitId = "unit-a";
    // The typed answer was written while unit A was open; it waits behind a
    // draining spoken answer that opens unit B before the gate releases.
    const binding = (async () => {
      await queued;
      return typedAnswerKeyForDispatch({
        contentText: "my typed answer",
        pending: null,
        unitId,
        createKey: () => "typed-key",
      });
    })();
    unitId = "unit-b";
    release();

    expect(await binding).toEqual({
      text: "my typed answer",
      key: "typed-key",
      unitId: "unit-b",
      reused: false,
    });
  });

  it("replays the key and unit bound by the first attempt on retry", () => {
    const first = typedAnswerKeyForDispatch({
      contentText: "my typed answer",
      pending: null,
      unitId: "unit-b",
      createKey: () => "typed-key",
    });

    expect(typedAnswerKeyForDispatch({
      contentText: "my typed answer",
      pending: first,
      unitId: "unit-c",
      createKey: () => "unexpected-new-key",
    })).toEqual({
      text: "my typed answer",
      key: "typed-key",
      unitId: "unit-b",
      reused: true,
    });
  });

  it("sends the dispatch unit on the first attempt, not only on retry", () => {
    const first = typedAnswerKeyForDispatch({
      contentText: "my typed answer",
      pending: null,
      unitId: "unit-b",
      createKey: () => "typed-key",
    });
    expect(typedTurnRequestBody("my typed answer", first)).toEqual({
      contentText: "my typed answer",
      idempotencyKey: "typed-key",
      expectedUnitId: "unit-b",
    });

    const retry = typedAnswerKeyForDispatch({
      contentText: "my typed answer",
      pending: first,
      unitId: "unit-c",
      createKey: () => "unexpected-new-key",
    });
    expect(typedTurnRequestBody("my typed answer", retry)).toEqual({
      contentText: "my typed answer",
      idempotencyKey: "typed-key",
      expectedUnitId: "unit-b",
    });
  });

  it("omits the unit on a first attempt but binds a no-unit retry explicitly", () => {
    const first = typedAnswerKeyForDispatch({
      contentText: "my typed answer",
      pending: null,
      unitId: null,
      createKey: () => "typed-key",
    });
    const firstBody = typedTurnRequestBody("my typed answer", first);

    // The first attempt omits the field: while the opening question is pending
    // the server may still bind it to the question that lands first.
    expect(firstBody).toEqual({
      contentText: "my typed answer",
      idempotencyKey: "typed-key",
    });
    expect(firstBody).not.toHaveProperty("expectedUnitId");

    const retry = typedAnswerKeyForDispatch({
      contentText: "my typed answer",
      pending: first,
      unitId: "unit-b",
      createKey: () => "unexpected-new-key",
    });
    // The retry binds to the state captured at dispatch. An explicit null is
    // accepted while no unit exists and rejected once one opens, so the answer
    // can never be saved against a question that opened after it was written.
    expect(typedTurnRequestBody("my typed answer", retry)).toEqual({
      contentText: "my typed answer",
      idempotencyKey: "typed-key",
      expectedUnitId: null,
    });
  });

  it("keeps a no-unit retry pending without attaching to the opened question", () => {
    const first = typedAnswerKeyForDispatch({
      contentText: "my typed answer",
      pending: null,
      unitId: null,
      createKey: () => "typed-key",
    });
    const retry = typedAnswerKeyForDispatch({
      contentText: "my typed answer",
      pending: first,
      unitId: "opening-unit",
      createKey: () => "unexpected-new-key",
    });
    // The retry still carries the captured no-unit state even though the client
    // can now see the opening question; it does not silently adopt that unit.
    expect(retry.unitId).toBeNull();
    expect(retry.reused).toBe(true);
    expect(typedTurnRequestBody("my typed answer", retry)).toMatchObject({
      expectedUnitId: null,
    });
  });
});

describe("terminal answer capture order", () => {
  function slots() {
    const queue = createCapturePostGateQueue();
    let nextSequence = 0;
    return createTerminalAnswerSlots({
      issueSequence: () => {
        nextSequence += 1;
        return nextSequence;
      },
      reserveGate: () => queue.reserve(),
    });
  }

  it("posts an earlier bridge's late terminal answer before a newer bridge's", async () => {
    const terminal = slots();
    // Both drains reserve in mic-generation order before either final arrives.
    terminal.reserve(1);
    terminal.reserve(2);
    // The newer bridge's terminal transcript arrives first.
    const newer = terminal.claim(2);
    const earlier = terminal.claim(1);
    // The late transcript still owns the sequence reserved by its own drain.
    expect([earlier.sequence, newer.sequence]).toEqual([1, 2]);

    const order: string[] = [];
    const post = async (slot: typeof earlier, label: string) => {
      await slot.gate.wait();
      order.push(`${label}:posted`);
      terminal.complete(slot, () => order.push(`${label}:applied`));
    };
    await Promise.all([post(newer, "newer"), post(earlier, "earlier")]);

    expect(order).toEqual([
      "earlier:posted",
      "earlier:applied",
      "newer:posted",
      "newer:applied",
    ]);
  });

  it("keeps an ordinary answer's slot ahead of its bridge's terminal slot", async () => {
    const queue = createCapturePostGateQueue();
    let nextSequence = 0;
    const terminal = createTerminalAnswerSlots({
      issueSequence: () => {
        nextSequence += 1;
        return nextSequence;
      },
      reserveGate: () => queue.reserve(),
    });
    // The ordinary transcript arrived while an older bridge was still draining,
    // so it reserves on arrival, before this bridge's mic-off drain starts.
    const ordinaryGate = queue.reserve();
    const ordinarySequence = ++nextSequence;
    terminal.reserve(1);
    const terminalSlot = terminal.claim(1);

    expect(ordinarySequence).toBeLessThan(terminalSlot.sequence);
    let terminalPosted = false;
    const terminalPost = (async () => {
      await terminalSlot.gate.wait();
      terminalPosted = true;
      terminal.complete(terminalSlot, () => undefined);
    })();
    await Promise.resolve();
    await Promise.resolve();
    // The terminal answer arrived first but must wait behind the earlier
    // ordinary answer from the same microphone generation.
    expect(terminalPosted).toBe(false);
    ordinaryGate.release();
    await terminalPost;
    expect(terminalPosted).toBe(true);
  });

  it("abandons a silent bridge's slot so a later terminal answer can post", async () => {
    const terminal = slots();
    terminal.reserve(1);
    terminal.reserve(2);
    const newer = terminal.claim(2);
    let newerPosted = false;
    const newerPost = (async () => {
      await newer.gate.wait();
      newerPosted = true;
      terminal.complete(newer, () => undefined);
    })();

    await Promise.resolve();
    await Promise.resolve();
    // The earlier bridge never produced a terminal answer, so it must not
    // block the newer one forever.
    expect(newerPosted).toBe(false);
    terminal.abandon(1, () => undefined);
    await newerPost;
    expect(newerPosted).toBe(true);
  });

  it("merges split finals into the one authorized terminal POST", () => {
    const terminal = slots();
    terminal.reserve(1);
    const slot = terminal.claim(1);

    expect(terminal.offerText(slot, "my")).toBe("owner");
    // A second final for the same mic generation arrives while the first is
    // still waiting behind an earlier drain/gate.
    expect(terminal.offerText(slot, "answer")).toBe("merged");
    // Exact provider repeats do not duplicate text.
    expect(terminal.offerText(slot, "answer")).toBe("merged");
    expect(slot.state).toBe("merging");

    const merged = terminal.beginPost(slot);
    expect(merged).toBe("my answer");
    expect(slot.state).toBe("posted");
    terminal.complete(slot, () => undefined);
  });

  it("ignores a terminal transcript after the authorized POST dispatched", () => {
    const terminal = slots();
    terminal.reserve(1);
    const slot = terminal.claim(1);

    expect(terminal.offerText(slot, "first")).toBe("owner");
    expect(terminal.beginPost(slot)).toBe("first");
    // A late duplicate can no longer be merged: the single POST is in flight,
    // so starting another request would create a hidden extra server answer.
    expect(terminal.offerText(slot, "second")).toBe("ignored");
    terminal.complete(slot, () => undefined);
  });

  it("keeps a completed slot for late finals until its generation closes", () => {
    const terminal = slots();
    terminal.reserve(1);
    const slot = terminal.claim(1);
    const applied: string[] = [];

    expect(terminal.offerText(slot, "first")).toBe("owner");
    expect(terminal.beginPost(slot)).toBe("first");
    terminal.complete(slot, () => applied.push("posted"));
    expect(slot.state).toBe("settled");

    // The bridge can still deliver a final after the POST settled. The same
    // settled record must come back so offerText ignores it instead of
    // reserving a new sequence/gate and sending a second answer.
    const late = terminal.claim(1);
    expect(late).toBe(slot);
    expect(late.sequence).toBe(slot.sequence);
    expect(terminal.offerText(late, "late second final")).toBe("ignored");
    expect(applied).toEqual(["posted"]);

    // The generation's finalizer closes the record; only from then on may a
    // later claim reserve a new slot.
    terminal.abandon(1, () => applied.push("silent"));
    expect(applied).toEqual(["posted"]);
    const afterClose = terminal.claim(1);
    expect(afterClose).not.toBe(slot);
    expect(afterClose.sequence).toBeGreaterThan(slot.sequence);
  });

  it("closes a silent drain's gate without settling an owned POST twice", async () => {
    const terminal = slots();
    terminal.reserve(1);
    terminal.reserve(2);
    const earlier = terminal.reserve(1);
    const newer = terminal.claim(2);
    let applied = 0;

    // Bridge 1 never produced a terminal answer: its finalizer settles the
    // silent slot and releases the gate the newer bridge is waiting on.
    terminal.abandon(1, () => { applied += 1; });
    expect(applied).toBe(1);

    await newer.gate.wait();
    terminal.complete(newer, () => { applied += 1; });
    terminal.abandon(2, () => { applied += 1; });
    // Closing the already-settled newer slot must not apply it a second time.
    expect(applied).toBe(2);
    expect(earlier.state).toBe("settled");
  });
});

describe("typed answer capture ordering", () => {
  function slots() {
    const queue = createCapturePostGateQueue();
    let nextSequence = 0;
    return {
      queue,
      next: () => {
        nextSequence += 1;
        return nextSequence;
      },
      terminal: createTerminalAnswerSlots({
        issueSequence: () => {
          nextSequence += 1;
          return nextSequence;
        },
        reserveGate: () => queue.reserve(),
      }),
    };
  }

  it("keeps a typed answer captured before mic-off ahead of the later drain", async () => {
    const { queue, next, terminal } = slots();
    // send() reserves its turn order/gate synchronously, before awaiting a
    // draining bridge.
    const typedGate = queue.reserve();
    const typedSequence = next();
    // The microphone turns off after the typed answer was captured, so its
    // terminal slot must not overtake the earlier typed reservation.
    terminal.reserve(1);
    const terminalSlot = terminal.claim(1);
    expect(typedSequence).toBeLessThan(terminalSlot.sequence);

    const order: string[] = [];
    const typedPost = (async () => {
      await typedGate.wait();
      order.push("typed");
      typedGate.release();
    })();
    const terminalPost = (async () => {
      await terminalSlot.gate.wait();
      order.push("terminal");
      terminal.complete(terminalSlot, () => undefined);
    })();
    await Promise.all([typedPost, terminalPost]);

    expect(order).toEqual(["typed", "terminal"]);
  });

  it("releases a typed reservation when send returns before posting", async () => {
    const { queue, next, terminal } = slots();
    // send() reserved, then an early return (room ended/unmounted) released it.
    const typedGate = queue.reserve();
    void next();
    typedGate.release();

    // A later mic-off drain must not wait on the abandoned reservation.
    terminal.reserve(1);
    const slot = terminal.claim(1);
    let posted = false;
    await (async () => {
      await slot.gate.wait();
      posted = true;
      terminal.complete(slot, () => undefined);
    })();

    expect(posted).toBe(true);
  });
});

describe("live answer failure caption ownership", () => {
  it("does not let a stale owner clear a newer session's caption", () => {
    // Bridge A owned the UI when its terminal event arrived, but bridge B has
    // since restarted the microphone.
    expect(liveAnswerFailureOwnsCaption({
      generation: 1,
      currentGeneration: 2,
      serverEnding: false,
    })).toBe(false);
    // The active bridge still owns it, and a closing server endCall still wins.
    expect(liveAnswerFailureOwnsCaption({
      generation: 2,
      currentGeneration: 2,
      serverEnding: false,
    })).toBe(true);
    expect(liveAnswerFailureOwnsCaption({
      generation: 2,
      currentGeneration: 2,
      serverEnding: true,
    })).toBe(false);
  });
});

describe("speaking reporter", () => {
  function fetchSpy() {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return {} as Response;
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }

  async function flushReporter() {
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  }

  it("PUTs speaking true once, then false when playback stops", async () => {
    const { calls, fetchImpl } = fetchSpy();
    const reporter = createSpeakingReporter({
      token: "token-1",
      getStreamId: () => "stream-1",
      fetchImpl,
    });

    reporter.speak();
    reporter.speak();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/api/v1/interviews/invitations/token-1/asr/stream");
    expect(calls[0]?.init?.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      streamId: "stream-1",
      speaking: true,
      sequence: 1,
    });

    reporter.silence();
    reporter.silence();
    await flushReporter();
    expect(calls).toHaveLength(2);
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      streamId: "stream-1",
      speaking: false,
      sequence: 2,
    });
  });

  it("reports again on a new bridge stream even if the last state matched", async () => {
    const { calls, fetchImpl } = fetchSpy();
    let streamId = "stream-1";
    const reporter = createSpeakingReporter({
      token: "token-1",
      getStreamId: () => streamId,
      fetchImpl,
    });

    reporter.speak();
    streamId = "stream-2";
    reporter.speak();
    await flushReporter();

    expect(calls).toHaveLength(2);
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      streamId: "stream-2",
      speaking: true,
      // Each stream owns its sequence: a replacement bridge starts at 1.
      sequence: 1,
    });
  });

  it("does not report before a bridge stream exists", () => {
    const { calls, fetchImpl } = fetchSpy();
    const reporter = createSpeakingReporter({
      token: "token-1",
      getStreamId: () => null,
      fetchImpl,
    });

    reporter.speak();
    reporter.silence();

    expect(calls).toHaveLength(0);
  });

  it("replays playback started without a stream when the bridge becomes ready", async () => {
    const { calls, fetchImpl } = fetchSpy();
    let streamId: string | null = null;
    const reporter = createSpeakingReporter({
      token: "token-1",
      getStreamId: () => streamId,
      fetchImpl,
    });

    // The interviewer started speaking while the mic (and bridge) was off.
    reporter.speak();
    expect(calls).toHaveLength(0);

    streamId = "stream-1";
    reporter.sync();
    await flushReporter();

    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      streamId: "stream-1",
      speaking: true,
      sequence: 1,
    });
  });

  it("keeps playback active across a bridge detach and re-syncs the next stream", async () => {
    const { calls, fetchImpl } = fetchSpy();
    let streamId: string | null = "stream-1";
    const reporter = createSpeakingReporter({
      token: "token-1",
      getStreamId: () => streamId,
      fetchImpl,
    });

    reporter.speak();
    reporter.detach();
    streamId = "stream-2";
    reporter.sync();
    await flushReporter();

    const bodies = calls.map((call) => JSON.parse(String(call.init?.body)));
    // Streams are serialized independently: stream-2's report is not queued
    // behind stream-1's detach, but stream-1's true/false keep their order.
    expect(bodies.filter((body) => body.streamId === "stream-1")).toEqual([
      { streamId: "stream-1", speaking: true, sequence: 1 },
      { streamId: "stream-1", speaking: false, sequence: 2 },
    ]);
    expect(bodies.filter((body) => body.streamId === "stream-2")).toEqual([
      { streamId: "stream-2", speaking: true, sequence: 1 },
    ]);
  });

  it("syncs a stopped playback as false instead of replaying stale true", async () => {
    const { calls, fetchImpl } = fetchSpy();
    let streamId: string | null = null;
    const reporter = createSpeakingReporter({
      token: "token-1",
      getStreamId: () => streamId,
      fetchImpl,
    });

    // A reply that started while detached was superseded before the bridge
    // became ready: only its silence may be replayed.
    reporter.speak();
    reporter.silence();
    streamId = "stream-1";
    reporter.sync();
    await flushReporter();

    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      streamId: "stream-1",
      speaking: false,
      sequence: 1,
    });
  });

  it("serializes a delayed true behind a later false", async () => {
    let resolveFirst!: (response: Response) => void;
    const bodies: Array<{ streamId: string; speaking: boolean; sequence: number }> = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        return await new Promise<Response>((resolve) => { resolveFirst = resolve; });
      }
      return {} as Response;
    }) as unknown as typeof fetch;
    const reporter = createSpeakingReporter({
      token: "token-1",
      getStreamId: () => "stream-1",
      fetchImpl,
    });

    reporter.speak();
    reporter.silence();
    // The second state must not start until the first PUT settles.
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.speaking).toBe(true);

    resolveFirst({} as Response);
    await flushReporter();

    expect(bodies.map((body) => body.speaking)).toEqual([true, false]);
    // The queued false carries the greater sequence even though it only goes
    // out after the first PUT settles.
    expect(bodies.map((body) => body.sequence)).toEqual([1, 2]);
  });

  it("uses a greater sequence for the state queued after a timed-out send", async () => {
    const bodies: Array<{ streamId: string; speaking: boolean; sequence: number }> = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        // Never settles: the reporter must abandon it after timeoutMs.
        return await new Promise<Response>(() => undefined);
      }
      return {} as Response;
    }) as unknown as typeof fetch;
    const reporter = createSpeakingReporter({
      token: "token-1",
      getStreamId: () => "stream-1",
      fetchImpl,
      timeoutMs: 5,
    });

    reporter.speak();
    reporter.silence();
    // The false is queued behind the stalled true, not sent yet.
    expect(bodies).toHaveLength(1);

    await new Promise((resolve) => setTimeout(resolve, 10));
    await flushReporter();

    // The abandoned true keeps sequence 1; the next state is newer and wins.
    expect(bodies.map((body) => [body.speaking, body.sequence])).toEqual([
      [true, 1],
      [false, 2],
    ]);
  });

  it("swallows a failing PUT so playback is never affected", async () => {
    const fetchImpl = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const reporter = createSpeakingReporter({
      token: "token-1",
      getStreamId: () => "stream-1",
      fetchImpl,
    });

    expect(() => reporter.speak()).not.toThrow();
    await Promise.resolve();
  });

  it("detaches only the finalized stream, never a replacement's state", async () => {
    const { calls, fetchImpl } = fetchSpy();
    let streamId = "stream-a";
    const reporter = createSpeakingReporter({
      token: "token-1",
      getStreamId: () => streamId,
      fetchImpl,
    });

    reporter.speak();
    // Bridge B replaces A while A is still draining.
    streamId = "stream-b";
    reporter.sync();
    // A's finalizer carries its own saved stream id, so B stays speaking.
    reporter.detach("stream-a");
    await flushReporter();

    const bodies = calls.map((call) => JSON.parse(String(call.init?.body)));
    expect(bodies.filter((body) => body.streamId === "stream-a")).toEqual([
      { streamId: "stream-a", speaking: true, sequence: 1 },
      { streamId: "stream-a", speaking: false, sequence: 2 },
    ]);
    expect(bodies.filter((body) => body.streamId === "stream-b")).toEqual([
      { streamId: "stream-b", speaking: true, sequence: 1 },
    ]);
  });

  it("reports to a healthy bridge while another stream's PUT is stalled", async () => {
    const bodies: Array<{ streamId: string; speaking: boolean; sequence: number }> = [];
    let resolveStalled!: (response: Response) => void;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        streamId: string;
        speaking: boolean;
        sequence: number;
      };
      bodies.push(body);
      if (body.streamId === "stream-a") {
        return await new Promise<Response>((resolve) => {
          resolveStalled = resolve;
        });
      }
      return {} as Response;
    }) as unknown as typeof fetch;
    let streamId = "stream-a";
    const reporter = createSpeakingReporter({
      token: "token-1",
      getStreamId: () => streamId,
      fetchImpl,
      timeoutMs: 5,
    });

    reporter.speak();
    // A never settles, but B must still learn that the interviewer is speaking.
    streamId = "stream-b";
    reporter.speak();
    await flushReporter();

    expect(bodies.map((body) => [body.streamId, body.speaking])).toEqual([
      ["stream-a", true],
      ["stream-b", true],
    ]);
    // Sequences are per stream: B starts at 1 even though A already used 1.
    expect(bodies.map((body) => [body.streamId, body.sequence])).toEqual([
      ["stream-a", 1],
      ["stream-b", 1],
    ]);

    await new Promise((resolve) => setTimeout(resolve, 10));
    resolveStalled({} as Response);
  });
});

/**
 * Deferred Fish audio is addressed by sequence number and the server will
 * synthesize any persisted interviewer row. The server names the exact reply
 * eligible for deferred playback (`deferredInterviewerSequenceNumber`), and an
 * explicit null suppresses the closing acknowledgement a newer candidate
 * answer superseded. When the field is absent, the legacy latest-row rule
 * still applies.
 */
describe("deferred interviewer audio eligibility", () => {
  it("does not play a closing acknowledgement superseded by a newer candidate answer", () => {
    const messages = [
      transcriptEntry({ sequenceNumber: 1, contentText: "Question?" }),
      transcriptEntry({
        sequenceNumber: 2,
        speakerType: "candidate",
        messageKind: "candidate_response",
        contentText: "My answer",
      }),
      transcriptEntry({
        sequenceNumber: 3,
        messageKind: "acknowledgement",
        contentText: "Thanks for your time.",
      }),
      transcriptEntry({
        sequenceNumber: 4,
        speakerType: "candidate",
        messageKind: "candidate_response",
        contentText: "Actually, one more thing.",
      }),
    ];

    expect(deferredInterviewerForAudio(messages)).toBeNull();
  });

  it("plays the normal latest interviewer question when no later candidate exists", () => {
    const messages = [
      transcriptEntry({ sequenceNumber: 1, speakerType: "candidate", messageKind: "candidate_response" }),
      transcriptEntry({ sequenceNumber: 2, messageKind: "follow_up_question", contentText: "Why that approach?" }),
    ];

    expect(deferredInterviewerForAudio(messages)).toEqual(messages[1]);
  });

  it("selects the newer interviewer message instead of an older superseded acknowledgement", () => {
    const messages = [
      transcriptEntry({ sequenceNumber: 1, speakerType: "candidate", messageKind: "candidate_response" }),
      transcriptEntry({
        sequenceNumber: 2,
        messageKind: "acknowledgement",
        contentText: "Thanks for your time.",
      }),
      transcriptEntry({ sequenceNumber: 3, speakerType: "candidate", messageKind: "candidate_response" }),
      transcriptEntry({ sequenceNumber: 4, messageKind: "primary_question", contentText: "One more question?" }),
    ];

    // The older acknowledgement has a later candidate row, so it is never the
    // deferred target; the actual newest reply is the newer question.
    expect(deferredInterviewerForAudio(messages)).toEqual(messages[3]);
  });

  it("returns null for an empty transcript or a candidate-last transcript", () => {
    expect(deferredInterviewerForAudio([])).toBeNull();
    expect(
      deferredInterviewerForAudio([
        transcriptEntry({ sequenceNumber: 1 }),
        transcriptEntry({ sequenceNumber: 2, speakerType: "candidate", messageKind: "candidate_response" }),
      ]),
    ).toBeNull();
  });

  it("plays the exact server-named interviewer reply even when it is not the latest row", () => {
    const messages = [
      transcriptEntry({ sequenceNumber: 1, messageKind: "primary_question", contentText: "Question?" }),
      transcriptEntry({ sequenceNumber: 2, speakerType: "candidate", messageKind: "candidate_response" }),
      transcriptEntry({ sequenceNumber: 3, messageKind: "follow_up_question", contentText: "Eligible reply?" }),
      transcriptEntry({ sequenceNumber: 4, speakerType: "candidate", messageKind: "candidate_response" }),
    ];

    // The server named row 3 even though row 4 is the newest transcript entry.
    expect(deferredInterviewerForAudio(messages, 3)).toEqual(messages[2]);
  });

  it("suppresses a closing acknowledgement even when it is the latest row", () => {
    const messages = [
      transcriptEntry({
        sequenceNumber: 1,
        speakerType: "candidate",
        messageKind: "candidate_response",
        contentText: "My original answer",
      }),
      transcriptEntry({
        sequenceNumber: 2,
        speakerType: "candidate",
        messageKind: "candidate_response",
        contentText: "Actually, a newer answer",
      }),
      transcriptEntry({
        sequenceNumber: 3,
        messageKind: "acknowledgement",
        contentText: "Thanks for your time.",
      }),
    ];

    // `endCall: false` with no inline audio: the server explicitly says the
    // closing acknowledgement is not eligible, so its latest-row position must
    // not make the client speak the farewell over the still-open room.
    expect(deferredInterviewerForAudio(messages, null)).toBeNull();
    // Without the server field the legacy rule would have selected row 3.
    expect(deferredInterviewerForAudio(messages)?.sequenceNumber).toBe(3);
  });

  it("still plays an eligible successful farewell", () => {
    const messages = [
      transcriptEntry({ sequenceNumber: 1, messageKind: "primary_question", contentText: "Question?" }),
      transcriptEntry({ sequenceNumber: 2, speakerType: "candidate", messageKind: "candidate_response" }),
      transcriptEntry({
        sequenceNumber: 3,
        messageKind: "acknowledgement",
        contentText: "Good luck with your application.",
      }),
    ];

    expect(deferredInterviewerForAudio(messages, 3)).toEqual(messages[2]);
  });

  it("returns null for a stale or unknown server sequence", () => {
    const messages = [
      transcriptEntry({ sequenceNumber: 1 }),
      transcriptEntry({ sequenceNumber: 2, speakerType: "candidate", messageKind: "candidate_response" }),
    ];

    // No row carries the named sequence.
    expect(deferredInterviewerForAudio(messages, 99)).toBeNull();
    // A sequence pointing at a candidate row is never deferred interviewer audio.
    expect(deferredInterviewerForAudio(messages, 2)).toBeNull();
  });
});

/**
 * A lost opening response leaves the persisted primary question silent: the
 * transcript already has Q1, so the old reload path never spoke. Recovery only
 * targets the stored opening while it is still the transcript tail, and a
 * session marker stops a reload from replaying audio this tab already started.
 */
describe("stored opening audio recovery", () => {
  function tabStorage() {
    const values = new Map<string, string>();
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    };
  }

  it("selects the stored primary question when it is still the transcript tail", () => {
    const messages = [
      transcriptEntry({ sequenceNumber: 7, contentText: "Why AIMIS?" }),
    ];

    expect(storedOpeningQuestion(messages)).toBe(messages[0]);
  });

  it("does not replay the opening once a candidate answer or later reply follows", () => {
    const answered = [
      transcriptEntry({ sequenceNumber: 1, contentText: "Question?" }),
      transcriptEntry({
        sequenceNumber: 2,
        speakerType: "candidate",
        messageKind: "candidate_response",
        contentText: "My answer",
      }),
    ];

    expect(storedOpeningQuestion(answered)).toBeNull();
    expect(storedOpeningAudioSequence(answered, 1)).toBeNull();
  });

  it("falls back to the stored opening when a legacy response omits its sequence", () => {
    const messages = [transcriptEntry({ sequenceNumber: 4 })];

    expect(storedOpeningAudioSequence(messages, null)).toBe(4);
    expect(storedOpeningAudioSequence(messages)).toBe(4);
  });

  it("ignores a stale server sequence that does not identify the stored opening", () => {
    const messages = [
      transcriptEntry({
        sequenceNumber: 1,
        speakerType: "candidate",
        messageKind: "candidate_response",
      }),
      transcriptEntry({ sequenceNumber: 2, messageKind: "primary_question" }),
    ];

    // Row 1 is a candidate answer, so it is never the opening audio target.
    expect(storedOpeningAudioSequence(messages, 1)).toBeNull();
    expect(storedOpeningAudioSequence(messages, 2)).toBe(2);
  });

  it("treats the stored opening as needing audio until this tab starts it", () => {
    const messages = [transcriptEntry({ sequenceNumber: 3 })];
    const storage = tabStorage();

    expect(storedOpeningNeedingAudio(messages, "tok-a", storage)).toBe(messages[0]);
    markInterviewerAudioPlayed("tok-a", 3, storage);
    expect(storedOpeningNeedingAudio(messages, "tok-a", storage)).toBeNull();
  });

  it("keys the marker by invitation and sequence", () => {
    const messages = [transcriptEntry({ sequenceNumber: 3 })];
    const storage = tabStorage();
    markInterviewerAudioPlayed("tok-a", 3, storage);

    // Another invitation keeps its own opening audio.
    expect(storedOpeningNeedingAudio(messages, "tok-b", storage)).toBe(messages[0]);
    // An opening persisted under a different sequence is not suppressed.
    expect(
      storedOpeningNeedingAudio(
        [transcriptEntry({ sequenceNumber: 4 })],
        "tok-a",
        storage,
      ),
    ).not.toBeNull();
  });

  it("fails open when storage access throws", () => {
    const messages = [transcriptEntry({ sequenceNumber: 3 })];
    const blocked = {
      getItem: () => {
        throw new Error("storage blocked");
      },
      setItem: () => {
        throw new Error("storage blocked");
      },
    };

    // A blocked marker must not leave Q1 silent forever.
    expect(storedOpeningNeedingAudio(messages, "tok-a", blocked)).toBe(messages[0]);
    expect(() => markInterviewerAudioPlayed("tok-a", 3, blocked)).not.toThrow();
  });

  it("recovers the stored opening after a rejected or non-OK opening POST", () => {
    const openRoom = {
      storedOpeningSequence: 3,
      active: true,
      ended: false,
      mounted: true,
      appliedTurns: 0,
      loadGeneration: 0,
    };

    // A thrown POST is the same failure as an HTTP error: neither may strand Q1.
    expect(storedOpeningFallbackSequence({ ...openRoom, openingFailed: true })).toBe(3);
  });

  it("does not start fallback TTS once the room ended, advanced or unmounted", () => {
    const failed = {
      openingFailed: true,
      storedOpeningSequence: 3,
      active: true,
      ended: false,
      mounted: true,
      appliedTurns: 0,
      loadGeneration: 0,
    };

    // End while the opening POST was pending.
    expect(storedOpeningFallbackSequence({ ...failed, ended: true })).toBeNull();
    // A turn applied and now owns the transcript.
    expect(storedOpeningFallbackSequence({ ...failed, appliedTurns: 1 })).toBeNull();
    // Unmount or a superseded effect run.
    expect(storedOpeningFallbackSequence({ ...failed, mounted: false })).toBeNull();
    expect(storedOpeningFallbackSequence({ ...failed, active: false })).toBeNull();
    // The successful branch still owns playback.
    expect(storedOpeningFallbackSequence({ ...failed, openingFailed: false })).toBeNull();
    // No persisted Q1 to recover.
    expect(storedOpeningFallbackSequence({ ...failed, storedOpeningSequence: null })).toBeNull();
  });
});
