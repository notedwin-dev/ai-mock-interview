import { describe, expect, it } from "vitest";
import {
  liveBridgeStreamToRelease,
  nextLiveBridgeStream,
  parseLiveBridgeEvent,
} from "./live-bridge";

describe("live bridge event parsing", () => {
  it("parses ready events with a stream id", () => {
    expect(parseLiveBridgeEvent(JSON.stringify({ type: "ready", streamId: "s1" }))).toEqual({
      type: "ready",
      streamId: "s1",
    });
    expect(parseLiveBridgeEvent(JSON.stringify({ type: "ready" }))).toEqual({ type: "unknown" });
  });

  it("parses partial and transcript events only with text", () => {
    expect(parseLiveBridgeEvent(JSON.stringify({ type: "partial", text: "Hel" }))).toEqual({
      type: "partial",
      text: "Hel",
    });
    expect(parseLiveBridgeEvent(JSON.stringify({ type: "transcript", text: "Hello" }))).toEqual({
      type: "transcript",
      text: "Hello",
    });
    expect(parseLiveBridgeEvent(JSON.stringify({ type: "transcript", text: "" }))).toEqual({
      type: "unknown",
    });
  });

  it("parses error events and ignores malformed payloads", () => {
    expect(parseLiveBridgeEvent(JSON.stringify({ type: "error", message: "boom" }))).toEqual({
      type: "error",
      message: "boom",
    });
    expect(parseLiveBridgeEvent(JSON.stringify({ type: "error" }))).toEqual({
      type: "error",
      message: undefined,
    });
    expect(parseLiveBridgeEvent("not json")).toEqual({ type: "unknown" });
    expect(parseLiveBridgeEvent(JSON.stringify({ type: "other" }))).toEqual({ type: "unknown" });
  });
});

describe("live bridge stream transitions", () => {
  it("opens without a previous stream on the first ready", () => {
    expect(nextLiveBridgeStream(null, false, "s1")).toEqual({
      previousStreamId: null,
      streamId: "s1",
      reconnected: false,
    });
  });

  it("releases the superseded stream on reconnect", () => {
    const transition = nextLiveBridgeStream("s1", true, "s2");
    expect(transition).toEqual({
      previousStreamId: "s1",
      streamId: "s2",
      reconnected: true,
    });
    // The caller's DELETE decision: exactly s1 is released once.
    expect(liveBridgeStreamToRelease(transition)).toBe("s1");
    // The opening handshake never releases a stream.
    expect(liveBridgeStreamToRelease(nextLiveBridgeStream(null, false, "s1"))).toBeNull();
  });

  it("does not release a stream when the reconnect reuses the same id", () => {
    const transition = nextLiveBridgeStream("s1", true, "s1");
    expect(transition).toEqual({
      previousStreamId: "s1",
      streamId: "s1",
      reconnected: true,
    });
    // No DELETE: s1 is still the active microphone stream.
    expect(liveBridgeStreamToRelease(transition)).toBeNull();
  });
});
