import { describe, expect, it } from "vitest";

import { shouldRebuildOnRestore } from "./restore-room";

describe("shouldRebuildOnRestore", () => {
  it("ignores a normal load", () => {
    expect(
      shouldRebuildOnRestore({
        persisted: false,
        status: "listening",
        isPresetRealtime: false,
        joinRequested: false,
      }),
    ).toBe(false);
  });

  it("rebuilds a composed room that was interrupted mid-conversation", () => {
    expect(
      shouldRebuildOnRestore({
        persisted: true,
        status: "listening",
        isPresetRealtime: false,
        joinRequested: false,
      }),
    ).toBe(true);
  });

  it("rebuilds a realtime room the candidate had already joined", () => {
    expect(
      shouldRebuildOnRestore({
        persisted: true,
        status: "listening",
        isPresetRealtime: true,
        joinRequested: true,
      }),
    ).toBe(true);
  });

  it("does not open a realtime room the candidate never joined", () => {
    expect(
      shouldRebuildOnRestore({
        persisted: true,
        status: "idle",
        isPresetRealtime: true,
        joinRequested: false,
      }),
    ).toBe(false);
  });

  it("does not rebuild a finished room", () => {
    expect(
      shouldRebuildOnRestore({
        persisted: true,
        status: "done",
        isPresetRealtime: true,
        joinRequested: true,
      }),
    ).toBe(false);
  });
});
