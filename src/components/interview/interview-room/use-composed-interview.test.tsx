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

  it("PUTs speaking true once, then false when playback stops", () => {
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
    expect(calls).toHaveLength(2);
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      streamId: "stream-1",
      speaking: false,
    });
  });

  it("reports again on a new bridge stream even if the last state matched", () => {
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
});
