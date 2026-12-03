import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PARTIAL_RESTORE_DELAY_MS,
  createBargeInController,
  createCapturePostGateQueue,
  createSpeakingReporter,
  createTerminalAnswerSlots,
  isLiveBridgeYield,
  liveAnswerFailureOwnsCaption,
  typedAnswerKeyForDispatch,
  typedTurnRequestBody,
} from "./use-composed-interview";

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

  it("omits the unit field when no unit was open at dispatch", () => {
    const first = typedAnswerKeyForDispatch({
      contentText: "my typed answer",
      pending: null,
      unitId: null,
      createKey: () => "typed-key",
    });
    const body = typedTurnRequestBody("my typed answer", first);

    // An explicit null is rejected by the route while the opening question is
    // still pending; omitting it lets the server bind the answer normally.
    expect(body).toEqual({
      contentText: "my typed answer",
      idempotencyKey: "typed-key",
    });
    expect(body).not.toHaveProperty("expectedUnitId");

    const retry = typedAnswerKeyForDispatch({
      contentText: "my typed answer",
      pending: first,
      unitId: "unit-b",
      createKey: () => "unexpected-new-key",
    });
    expect(typedTurnRequestBody("my typed answer", retry)).not.toHaveProperty(
      "expectedUnitId",
    );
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
    });

    reporter.silence();
    reporter.silence();
    await flushReporter();
    expect(calls).toHaveLength(2);
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      streamId: "stream-1",
      speaking: false,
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
      { streamId: "stream-1", speaking: true },
      { streamId: "stream-1", speaking: false },
    ]);
    expect(bodies.filter((body) => body.streamId === "stream-2")).toEqual([
      { streamId: "stream-2", speaking: true },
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
    });
  });

  it("serializes a delayed true behind a later false", async () => {
    let resolveFirst!: (response: Response) => void;
    const bodies: Array<{ streamId: string; speaking: boolean }> = [];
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
      { streamId: "stream-a", speaking: true },
      { streamId: "stream-a", speaking: false },
    ]);
    expect(bodies.filter((body) => body.streamId === "stream-b")).toEqual([
      { streamId: "stream-b", speaking: true },
    ]);
  });

  it("reports to a healthy bridge while another stream's PUT is stalled", async () => {
    const bodies: Array<{ streamId: string; speaking: boolean }> = [];
    let resolveStalled!: (response: Response) => void;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        streamId: string;
        speaking: boolean;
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

    await new Promise((resolve) => setTimeout(resolve, 10));
    resolveStalled({} as Response);
  });
});
