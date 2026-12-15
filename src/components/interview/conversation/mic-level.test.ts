import { describe, expect, it } from "vitest";
import {
  MIC_SPEAKING_HOLD_MS,
  MIC_SPEAKING_RMS,
  computeMicRms,
  createMicSpeakingGate,
  micRelayActive,
  planMicToggle,
} from "./mic-level";

describe("computeMicRms", () => {
  it("returns zero for an empty window", () => {
    expect(computeMicRms(new Float32Array([]))).toBe(0);
  });

  it("computes the root-mean-square of the samples", () => {
    expect(computeMicRms(new Float32Array([0.5, -0.5, 0.5, -0.5]))).toBeCloseTo(0.5);
    expect(computeMicRms(new Float32Array([0, 0, 0]))).toBe(0);
  });
});

describe("createMicSpeakingGate", () => {
  it("lights at or above the threshold and holds through a pause", () => {
    const gate = createMicSpeakingGate();
    expect(gate.push(MIC_SPEAKING_RMS / 2, 0)).toBe(false);
    expect(gate.push(MIC_SPEAKING_RMS, 100)).toBe(true);
    expect(gate.push(0, 100 + MIC_SPEAKING_HOLD_MS)).toBe(true);
    expect(gate.push(0, 101 + MIC_SPEAKING_HOLD_MS)).toBe(false);
  });

  it("forgets the last loud window on reset", () => {
    const gate = createMicSpeakingGate();
    expect(gate.push(1, 0)).toBe(true);
    gate.reset();
    expect(gate.push(0, 1)).toBe(false);
  });
});

describe("micRelayActive", () => {
  it("forwards microphone audio only while live, current and silent", () => {
    expect(micRelayActive({ relayStopped: false, stale: false, speaking: false })).toBe(true);
    expect(micRelayActive({ relayStopped: true, stale: false, speaking: false })).toBe(false);
    expect(micRelayActive({ relayStopped: false, stale: true, speaking: false })).toBe(false);
    expect(micRelayActive({ relayStopped: false, stale: false, speaking: true })).toBe(false);
  });
});

describe("planMicToggle", () => {
  it("starts capture when the microphone is off", () => {
    expect(planMicToggle({ micOn: false, bufferedCaption: "" })).toEqual({ kind: "start" });
    expect(planMicToggle({ micOn: false, bufferedCaption: "hello" })).toEqual({ kind: "start" });
  });

  it("stops capture without a flush when the buffer is empty", () => {
    expect(planMicToggle({ micOn: true, bufferedCaption: "" })).toEqual({
      kind: "stop",
      flush: false,
    });
    expect(planMicToggle({ micOn: true, bufferedCaption: "   " })).toEqual({
      kind: "stop",
      flush: false,
    });
  });

  it("flushes before stopping when words are buffered", () => {
    expect(planMicToggle({ micOn: true, bufferedCaption: "I would start by" })).toEqual({
      kind: "stop",
      flush: true,
    });
  });
});
