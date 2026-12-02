import { describe, expect, it } from "vitest";
import { canShowEndedState, endCallPlan } from "./end-call";

describe("endCallPlan", () => {
  it("lets a server endCall finish the closing reply before showing ended", () => {
    const plan = endCallPlan("server");
    expect(plan).toEqual({
      releaseCapture: true,
      stopPlayback: false,
      waitForReply: true,
    });
    // The HIGH regression: the old code stopped playback and invalidated the
    // just-started reply the instant a server endCall arrived.
    expect(canShowEndedState(plan, false)).toBe(false);
    expect(canShowEndedState(plan, true)).toBe(true);
  });

  it("stops capture and playback immediately on a user End", () => {
    const plan = endCallPlan("user");
    expect(plan).toEqual({
      releaseCapture: true,
      stopPlayback: true,
      waitForReply: false,
    });
    expect(canShowEndedState(plan, false)).toBe(true);
  });
});
