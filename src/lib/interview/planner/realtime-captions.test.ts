import { describe, expect, it } from "vitest";
import {
  applyTrackedCaption,
  latestPlannerCaption,
  latestTrackedCaption,
  normalizeCaptionRevision,
  parseCaptionPacket,
  selectLiveCaption,
  type TrackedCaption,
} from "./realtime-captions";

function frame(overrides: Partial<TrackedCaption> & { sequence: number }): TrackedCaption {
  return {
    speaker: "agent",
    text: "hello",
    isFinal: false,
    ...overrides,
  };
}

describe("realtime planner caption parsing", () => {
  it("recognises done and rejects malformed packets", () => {
    expect(parseCaptionPacket({ done: true })).toEqual({ kind: "done" });
    expect(parseCaptionPacket({ speaker: "system", text: "x" })).toEqual({ kind: "invalid" });
    expect(parseCaptionPacket({ speaker: "agent" })).toEqual({ kind: "invalid" });
    expect(parseCaptionPacket(null)).toEqual({ kind: "invalid" });
  });

  it("normalises revisions and keeps legacy item-less packets", () => {
    expect(normalizeCaptionRevision(3)).toBe(3);
    expect(normalizeCaptionRevision(-1)).toBeUndefined();
    expect(normalizeCaptionRevision(1.5)).toBeUndefined();
    expect(normalizeCaptionRevision("2")).toBeUndefined();

    const parsed = parseCaptionPacket({
      speaker: "candidate",
      text: "answer",
      isFinal: true,
      revision: 4,
    });
    expect(parsed).toEqual({
      kind: "caption",
      packet: { speaker: "candidate", text: "answer", isFinal: true, revision: 4, itemId: null },
    });
  });
});

describe("realtime planner tracked captions", () => {
  it("replaces a draft with newer text but never with a late draft after a final", () => {
    const first = applyTrackedCaption({}, {
      speaker: "agent",
      itemId: "i1",
      text: "Hel",
      isFinal: false,
      sequence: 1,
    });
    const second = applyTrackedCaption(first, {
      speaker: "agent",
      itemId: "i1",
      text: "Hello",
      isFinal: true,
      sequence: 2,
    });
    expect(second.i1?.text).toBe("Hello");
    expect(second.i1?.isFinal).toBe(true);

    const late = applyTrackedCaption(second, {
      speaker: "agent",
      itemId: "i1",
      text: "Hello there",
      isFinal: false,
      sequence: 3,
    });
    expect(late).toBe(second);
  });

  it("rejects stale revisions and shorter corrections without a newer revision", () => {
    const base = applyTrackedCaption({}, {
      speaker: "agent",
      itemId: "i1",
      text: "Hello there",
      isFinal: false,
      revision: 5,
      sequence: 1,
    });
    const stale = applyTrackedCaption(base, {
      speaker: "agent",
      itemId: "i1",
      text: "Hello there!",
      isFinal: false,
      revision: 4,
      sequence: 2,
    });
    expect(stale).toBe(base);

    const shorter = applyTrackedCaption(base, {
      speaker: "agent",
      itemId: "i1",
      text: "Hello",
      isFinal: false,
      revision: 5,
      sequence: 3,
    });
    expect(shorter).toBe(base);

    const corrected = applyTrackedCaption(base, {
      speaker: "agent",
      itemId: "i1",
      text: "Hello",
      isFinal: false,
      revision: 6,
      sequence: 4,
    });
    expect(corrected.i1?.text).toBe("Hello");
  });

  it("selects the newest item and newest planner line", () => {
    const items = {
      i1: frame({ text: "old", sequence: 1 }),
      i2: frame({ text: "new", sequence: 2 }),
      i3: frame({ speaker: "candidate", text: "answer", sequence: 3 }),
    };
    expect(latestTrackedCaption(items)).toEqual({ id: "i3", frame: items.i3 });
    expect(latestPlannerCaption(items)).toBe("new");
    expect(latestPlannerCaption({ i1: frame({ text: "", sequence: 1 }) })).toBeNull();
  });

  it("tracks an item whose id shadows an Object prototype property", () => {
    // "constructor" resolves to the inherited Object member on a plain record;
    // an unguarded lookup throws while reading its text length.
    const draft = applyTrackedCaption({}, {
      speaker: "agent",
      itemId: "constructor",
      text: "Hel",
      isFinal: false,
      revision: 1,
      sequence: 1,
    });
    expect(draft.constructor).toMatchObject({ text: "Hel", isFinal: false });

    const stale = applyTrackedCaption(draft, {
      speaker: "agent",
      itemId: "constructor",
      text: "Hello there",
      isFinal: false,
      revision: 0,
      sequence: 2,
    });
    expect(stale).toBe(draft);

    const final = applyTrackedCaption(draft, {
      speaker: "agent",
      itemId: "constructor",
      text: "Hello",
      isFinal: true,
      revision: 2,
      sequence: 3,
    });
    expect(final.constructor).toMatchObject({ text: "Hello", isFinal: true });
    expect(latestPlannerCaption(final)).toBe("Hello");
  });
});

describe("realtime planner live caption selection", () => {
  const items = {
    i1: frame({ speaker: "agent", text: "item line", sequence: 1 }),
  } as Record<string, TrackedCaption>;

  it("keeps a native caption owned by the native stream", () => {
    const selection = selectLiveCaption({
      items,
      liveOwner: "native:agent:1",
      nativeCaption: { owner: "native:agent:1", speaker: "agent", text: "native line" },
      legacyCaption: null,
    });
    expect(selection).toEqual({
      owner: "native:agent:1",
      caption: { speaker: "agent", text: "native line" },
    });
  });

  it("falls back to the newest remaining item after an empty final retracts the owner", () => {
    // The room's worker retracts an abandoned draft by sending an empty final
    // for an item that already exists, so apply it through the reducer first.
    const withDraft: Record<string, TrackedCaption> = {
      i1: frame({ speaker: "agent", text: "item line", sequence: 1 }),
      draft: frame({ speaker: "agent", text: "abandoned draft", sequence: 2 }),
    };
    const retracted = applyTrackedCaption(withDraft, {
      speaker: "agent",
      itemId: "draft",
      text: "",
      isFinal: true,
      sequence: 3,
    });
    expect(retracted.draft?.text).toBe("");
    // A reducer that ignores the retraction would let the abandoned draft win.
    expect(latestPlannerCaption(retracted)).toBe("item line");

    const selection = selectLiveCaption({
      items: retracted,
      liveOwner: "item:draft",
      nativeCaption: { owner: "native:1", speaker: "agent", text: "native" },
      legacyCaption: null,
    });
    expect(selection).toEqual({
      owner: "item:i1",
      caption: { speaker: "agent", text: "item line" },
    });
  });

  it("uses legacy captions and clears when nothing remains", () => {
    expect(
      selectLiveCaption({
        items: {},
        liveOwner: "legacy",
        nativeCaption: null,
        legacyCaption: { speaker: "candidate", text: "legacy line" },
      }),
    ).toEqual({ owner: "legacy", caption: { speaker: "candidate", text: "legacy line" } });

    expect(
      selectLiveCaption({ items: {}, liveOwner: "item:gone", nativeCaption: null, legacyCaption: null }),
    ).toEqual({ owner: null, caption: null });
  });
});
