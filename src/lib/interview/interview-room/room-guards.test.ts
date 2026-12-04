import { describe, expect, it } from "vitest";
import {
  canAcceptLiveBridgeEvent,
  canPostLiveTranscript,
  liveBridgeEventOwnsUi,
  liveTranscriptAdmission,
  loadedTranscriptStillApplies,
  shouldClearSpeakingAfterPlaybackFailure,
  typedAnswerForm,
} from "./room-guards";

const currentLoad = {
  active: true,
  ended: false,
  mounted: true,
  appliedTurns: 3,
  loadGeneration: 3,
};

describe("loaded transcript guards", () => {
  it("applies an initial load when no turn settled while the body decoded", () => {
    expect(loadedTranscriptStillApplies(currentLoad)).toBe(true);
    expect(
      loadedTranscriptStillApplies({ ...currentLoad, appliedTurns: 0, loadGeneration: 0 }),
    ).toBe(true);
  });

  it("discards a stale initial body after a turn applied during decoding", () => {
    expect(loadedTranscriptStillApplies({ ...currentLoad, appliedTurns: 4 })).toBe(false);
  });

  it("discards an opening or initial reply after unmount, End or effect cleanup", () => {
    expect(loadedTranscriptStillApplies({ ...currentLoad, mounted: false })).toBe(false);
    expect(loadedTranscriptStillApplies({ ...currentLoad, ended: true })).toBe(false);
    expect(loadedTranscriptStillApplies({ ...currentLoad, active: false })).toBe(false);
  });
});

describe("live transcript post guards", () => {
  const base = {
    mounted: true,
    ended: false,
    serverEnding: false,
    generation: 2,
    currentGeneration: 2,
    isRetry: false,
    isDraining: false,
  };

  it("posts a current capture into an open, mounted room", () => {
    expect(canPostLiveTranscript(base)).toBe(true);
  });

  it("rejects a capture from a replaced microphone generation", () => {
    expect(canPostLiveTranscript({ ...base, currentGeneration: 3 })).toBe(false);
  });

  it("keeps an explicit retry after a mic restart in the same mounted room", () => {
    expect(
      canPostLiveTranscript({ ...base, currentGeneration: 3, isRetry: true }),
    ).toBe(true);
  });

  it("admits a terminal transcript received while draining after mic-on restarts the generation", () => {
    // Mic-off: the bridge is draining but still its own generation.
    expect(
      canPostLiveTranscript({ ...base, isDraining: true }),
    ).toBe(true);
    // Mic-on before the drain barrier settles changes the generation; the
    // transcript was still received while its generation was draining.
    expect(
      canPostLiveTranscript({ ...base, currentGeneration: 3, isDraining: true }),
    ).toBe(true);
    expect(
      canPostLiveTranscript({ ...base, currentGeneration: 3, isDraining: false }),
    ).toBe(false);
  });

  it("blocks retries and draining transcripts after unmount, End or server endCall", () => {
    for (const isRetry of [false, true]) {
      for (const isDraining of [false, true]) {
        expect(
          canPostLiveTranscript({ ...base, mounted: false, isRetry, isDraining }),
        ).toBe(false);
        expect(
          canPostLiveTranscript({ ...base, ended: true, isRetry, isDraining }),
        ).toBe(false);
        expect(
          canPostLiveTranscript({ ...base, serverEnding: true, isRetry, isDraining }),
        ).toBe(false);
      }
    }
  });
});

describe("live bridge event guards", () => {
  const base = {
    ended: false,
    generation: 1,
    currentGeneration: 1,
    draining: false,
  };

  it("accepts the active generation and a draining generation", () => {
    expect(canAcceptLiveBridgeEvent(base)).toBe(true);
    expect(
      canAcceptLiveBridgeEvent({ ...base, generation: 1, currentGeneration: 2, draining: true }),
    ).toBe(true);
  });

  it("rejects a superseded generation that is not draining", () => {
    expect(
      canAcceptLiveBridgeEvent({ ...base, generation: 1, currentGeneration: 2 }),
    ).toBe(false);
  });

  it("rejects every event after the room closes", () => {
    expect(canAcceptLiveBridgeEvent({ ...base, ended: true })).toBe(false);
    expect(
      canAcceptLiveBridgeEvent({ ...base, ended: true, currentGeneration: 2, draining: true }),
    ).toBe(false);
  });
});

describe("live transcript admission order", () => {
  it("reserves the draining terminal answer before the barrier", () => {
    expect(liveTranscriptAdmission({ draining: true })).toBe("reserve-before-drain");
  });

  it("makes typed, retried and later live answers wait for the drain first", () => {
    expect(liveTranscriptAdmission({ draining: false })).toBe("wait-for-drain");
  });
});

describe("live bridge UI ownership", () => {
  it("lets only the current, open microphone session change caption and playback", () => {
    expect(liveBridgeEventOwnsUi({ current: true, serverEnding: false })).toBe(true);
  });

  it("keeps a draining bridge or a closing reply in control of the UI", () => {
    expect(liveBridgeEventOwnsUi({ current: false, serverEnding: false })).toBe(false);
    expect(liveBridgeEventOwnsUi({ current: true, serverEnding: true })).toBe(false);
    expect(liveBridgeEventOwnsUi({ current: false, serverEnding: true })).toBe(false);
  });
});

describe("playback failure state", () => {
  const base = { aborted: false, ended: false, mounted: true, playbackCurrent: true };

  it("returns a current failed reply to listening", () => {
    expect(shouldClearSpeakingAfterPlaybackFailure(base)).toBe(true);
  });

  it("leaves newer playback alone after barge-in, teardown or a superseded reply", () => {
    expect(shouldClearSpeakingAfterPlaybackFailure({ ...base, aborted: true })).toBe(false);
    expect(shouldClearSpeakingAfterPlaybackFailure({ ...base, ended: true })).toBe(false);
    expect(shouldClearSpeakingAfterPlaybackFailure({ ...base, mounted: false })).toBe(false);
    expect(shouldClearSpeakingAfterPlaybackFailure({ ...base, playbackCurrent: false })).toBe(false);
  });
});

describe("typed answer form lock", () => {
  const base = { thinking: false, typedPending: false, draft: "answer", serverEnding: false };

  it("unlocks a non-empty draft only when neither the room nor the request is pending", () => {
    expect(typedAnswerForm(base)).toEqual({
      locked: false,
      canSubmit: true,
      submitPending: false,
    });
    expect(typedAnswerForm({ ...base, draft: "   " }).canSubmit).toBe(false);
  });

  it("stays locked while a typed request is pending even if playback moved to speaking", () => {
    expect(typedAnswerForm({ ...base, typedPending: true })).toEqual({
      locked: true,
      canSubmit: false,
      submitPending: true,
    });
  });

  it("stays locked while the room is thinking or a server endCall is closing it", () => {
    expect(typedAnswerForm({ ...base, thinking: true }).canSubmit).toBe(false);
    expect(typedAnswerForm({ ...base, serverEnding: true }).canSubmit).toBe(false);
  });
});
