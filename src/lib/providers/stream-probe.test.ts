import { describe, expect, it, vi } from "vitest";
import {
  decodeMsgpack,
  encodeMsgpack,
  probeWebSocketSession,
  type ProbeSocket,
  type ProbeSocketFactory,
} from "./stream-probe";

/**
 * Unit tests for the bounded WebSocket probe (owner directive 2026-11-26):
 * streaming-capable capabilities are probed over WSS and the connection must
 * never be left running after the probe finishes. All sockets here are fakes.
 */
class FakeSocket implements ProbeSocket {
  readyState = 0;
  sent: unknown[] = [];
  closedWith: "close" | "terminate" | null = null;
  /** When set, close() stays in CLOSING until a delayed ack (or terminate). */
  closeAckDelayMs: number | null = null;
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  send(data: string | ArrayBuffer | Uint8Array) {
    this.sent.push(data);
  }

  close() {
    if (this.readyState === 3) return;
    if (this.closeAckDelayMs === null) {
      this.readyState = 3;
      this.closedWith = "close";
      this.emit("close");
      return;
    }
    // Real `ws` sockets remain CLOSING until the peer acknowledges.
    this.readyState = 2;
    this.closedWith = "close";
    const delay = this.closeAckDelayMs;
    setTimeout(() => {
      if (this.readyState === 2) {
        this.readyState = 3;
        this.emit("close");
      }
    }, delay).unref?.();
  }

  terminate() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closedWith = "terminate";
    this.emit("close");
  }

  addEventListener(type: string, listener: (event: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((entry) => entry !== listener),
    );
  }

  emit(type: string, payload?: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener(payload);
  }

  open() {
    this.readyState = 1;
    this.emit("open");
  }

  message(payload?: unknown) {
    this.emit("message", payload === undefined ? undefined : { data: payload });
  }

  error(payload?: unknown) {
    this.emit("error", payload);
  }
}

describe("probeWebSocketSession", () => {
  it("validates a streaming session and closes the socket before returning", async () => {
    const socket = new FakeSocket();
    const factory: ProbeSocketFactory = () => socket;
    queueMicrotask(() => {
      socket.open();
      socket.message();
    });

    const result = await probeWebSocketSession({
      url: "wss://provider.example/stream",
      headers: { Authorization: "Bearer probe-key", model: "exact-model" },
      factory,
    });

    expect(result).toMatchObject({ ok: true });
    expect(socket.readyState).toBe(3);
    expect(socket.closedWith).toBe("close");
  });

  it("sends the caller's probe frame once the socket opens", async () => {
    const socket = new FakeSocket();
    queueMicrotask(() => {
      socket.open();
      socket.message();
    });

    await probeWebSocketSession({
      url: "wss://provider.example/stream",
      openFrame: '{"setup":{"model":"models/exact"}}',
      factory: () => socket,
    });

    expect(socket.sent).toEqual(['{"setup":{"model":"models/exact"}}']);
  });

  it("sends an ordered frame list when a wire needs more than one open frame", async () => {
    const socket = new FakeSocket();
    queueMicrotask(() => {
      socket.open();
      socket.message();
    });

    await probeWebSocketSession({
      url: "wss://provider.example/stream",
      openFrames: ["start", "text", "flush"],
      factory: () => socket,
    });

    expect(socket.sent).toEqual(["start", "text", "flush"]);
  });

  it("keeps openFrame ahead of openFrames when both are supplied", async () => {
    const socket = new FakeSocket();
    queueMicrotask(() => {
      socket.open();
      socket.message();
    });

    await probeWebSocketSession({
      url: "wss://provider.example/stream",
      openFrame: "setup",
      openFrames: ["text", "flush"],
      factory: () => socket,
    });

    expect(socket.sent).toEqual(["setup", "text", "flush"]);
  });

  it("closes the socket when the provider never answers, with a bounded timeout", async () => {
    const socket = new FakeSocket();
    queueMicrotask(() => socket.open());

    const result = await probeWebSocketSession({
      url: "wss://provider.example/stream",
      awaitServerFrame: true,
      timeoutMs: 25,
      factory: () => socket,
    });

    expect(result).toMatchObject({ ok: false, errorCode: "network_unreachable" });
    expect(socket.readyState).toBe(3);
    expect(socket.closedWith).toBe("close");
  });

  it("terminates a connection that never completes the handshake", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      const result = probeWebSocketSession({
        url: "wss://provider.example/stream",
        timeoutMs: 25,
        factory: () => socket,
      });

      await vi.advanceTimersByTimeAsync(25);

      await expect(result).resolves.toMatchObject({
        ok: false,
        errorCode: "network_unreachable",
        endpointReachable: false,
      });
      expect(socket.closedWith).toBe("terminate");
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes an open socket if sending the probe frame throws", async () => {
    const socket = new FakeSocket();
    vi.spyOn(socket, "send").mockImplementation(() => {
      throw new Error("transport closed during send");
    });
    const result = probeWebSocketSession({
      url: "wss://provider.example/stream",
      openFrame: "probe",
      factory: () => socket,
    });

    socket.open();

    await expect(result).resolves.toMatchObject({ ok: false, endpointReachable: true });
    expect(socket.closedWith).toBe("close");
  });

  it("terminates a socket that fails while still connecting", async () => {
    const socket = new FakeSocket();
    queueMicrotask(() => socket.error());

    const result = await probeWebSocketSession({
      url: "wss://provider.example/stream",
      factory: () => socket,
    });

    expect(result).toMatchObject({ ok: false, errorCode: "authentication_failed" });
    expect(socket.readyState).toBe(3);
    expect(socket.closedWith).toBe("terminate");
  });

  it("maps an early provider close to a failed probe and leaves the socket closed", async () => {
    const socket = new FakeSocket();
    queueMicrotask(() => socket.close());

    const result = await probeWebSocketSession({
      url: "wss://provider.example/stream",
      factory: () => socket,
    });

    expect(result).toMatchObject({ ok: false, errorCode: "provider_error" });
    expect(socket.readyState).toBe(3);
  });

  it("waits for the provider's decisive frame and ignores informational ones", async () => {
    const socket = new FakeSocket();
    queueMicrotask(() => {
      socket.open();
      socket.message(JSON.stringify({ type: "session_update" }));
      socket.message(JSON.stringify({ type: "session_started" }));
    });

    const result = await probeWebSocketSession({
      url: "wss://provider.example/stream",
      awaitServerFrame: true,
      classifyFrame: (frame) => {
        const type = frame ? (JSON.parse(frame) as { type?: string }).type ?? "" : "";
        return type === "session_started" ? { kind: "accepted" } : { kind: "ignored" };
      },
      factory: () => socket,
    });

    expect(result).toMatchObject({ ok: true });
  });

  it("fails the probe when the provider's decisive frame is an error", async () => {
    const socket = new FakeSocket();
    queueMicrotask(() => {
      socket.open();
      socket.message(JSON.stringify({ type: "error", error: { type: "quota_exceeded" } }));
    });

    const result = await probeWebSocketSession({
      url: "wss://provider.example/stream",
      awaitServerFrame: true,
      classifyFrame: (frame) => {
        const type = frame ? (JSON.parse(frame) as { type?: string }).type ?? "" : "";
        return type === "error"
          ? { kind: "rejected", message: "The provider rate-limited the streaming session." }
          : { kind: "ignored" };
      },
      factory: () => socket,
    });

    expect(result).toMatchObject({ ok: false, errorCode: "rate_limited" });
    expect(socket.readyState).toBe(3);
  });

  it("passes undecoded binary bytes to a MessagePack classifier", async () => {
    const socket = new FakeSocket();
    const frame = encodeMsgpack({ event: "finish", reason: "error" });
    queueMicrotask(() => {
      socket.open();
      socket.message(frame);
    });
    let decoded: Record<string, unknown> | null = null;

    const result = await probeWebSocketSession({
      url: "wss://provider.example/stream",
      awaitServerFrame: true,
      classifyFrame: (_text, raw) => {
        decoded = decodeMsgpack(raw ?? new Uint8Array());
        return { kind: "ignored" }; // let the bounded timeout settle the wait
      },
      timeoutMs: 10,
      factory: () => socket,
    });

    expect(result).toMatchObject({ ok: false, errorCode: "network_unreachable" });
    expect(decoded).toEqual({ event: "finish", reason: "error" });
  });

  it("classifies an Unexpected server response 429 as rate_limited", async () => {
    const socket = new FakeSocket();
    queueMicrotask(() => socket.error({ error: { message: "Unexpected server response: 429" } }));

    const result = await probeWebSocketSession({
      url: "wss://provider.example/stream",
      factory: () => socket,
    });

    expect(result).toMatchObject({ ok: false, errorCode: "rate_limited" });
  });

  it("awaits a delayed close acknowledgement before returning", async () => {
    const socket = new FakeSocket();
    socket.closeAckDelayMs = 20;
    queueMicrotask(() => {
      socket.open();
      socket.message();
    });

    const result = await probeWebSocketSession({
      url: "wss://provider.example/stream",
      closeGraceMs: 200,
      factory: () => socket,
    });

    expect(result).toMatchObject({ ok: true });
    expect(socket.readyState).toBe(3);
    expect(socket.closedWith).toBe("close");
  });

  it("terminates a socket that never acknowledges close, within the grace period", async () => {
    const socket = new FakeSocket();
    socket.closeAckDelayMs = 60_000;
    queueMicrotask(() => {
      socket.open();
      socket.message();
    });

    const result = await probeWebSocketSession({
      url: "wss://provider.example/stream",
      closeGraceMs: 10,
      factory: () => socket,
    });

    expect(result).toMatchObject({ ok: true });
    expect(socket.readyState).toBe(3);
    expect(socket.closedWith).toBe("terminate");
  });
});

describe("encodeMsgpack", () => {
  it("encodes the Fish Audio start frame as a MessagePack map of strings", () => {
    const frame = encodeMsgpack({ event: "start", request: { text: "ping", format: "mp3" } });
    expect(Array.from(frame.slice(0, 6))).toEqual([
      0x82, 0xa5, 0x65, 0x76, 0x65, 0x6e,
    ]); // fixmap(2), fixstr(5), "e","v","e","n"
    expect(Buffer.from(frame).toString("hex")).toContain(
      Buffer.from("start", "utf8").toString("hex"),
    );
  });
});

describe("decodeMsgpack", () => {
  it("round-trips the nested string/int/bool frames Fish sends", () => {
    const frame = {
      type: "session_started",
      seq: 7,
      config: { sample_rate: 16000, drafts: true, model: "transcribe-stream-1" },
    };
    expect(decodeMsgpack(encodeMsgpack(frame))).toEqual(frame);
    expect(decodeMsgpack(encodeMsgpack({ event: "finish", reason: "error" }))).toEqual({
      event: "finish",
      reason: "error",
    });
  });

  it("rejects truncated or unknown frames instead of returning partial data", () => {
    expect(() => decodeMsgpack(encodeMsgpack({ event: "start" }).subarray(0, 2))).toThrow();
    expect(() => decodeMsgpack(new Uint8Array([0xc1]))).toThrow();
  });
});
