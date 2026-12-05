import { describe, expect, it } from "vitest";
import { reduceCumulativeSnapshot, subtractCommittedText } from "./cumulative-transcript";

describe("subtractCommittedText", () => {
  it("returns the whole incoming text when nothing was committed", () => {
    expect(subtractCommittedText("", "I used Vue.")).toBe("I used Vue.");
    expect(subtractCommittedText("   ", "I used Vue.")).toBe("I used Vue.");
  });

  it("returns nothing for a repeated final", () => {
    expect(subtractCommittedText("I used Vue.", "I used Vue.")).toBe("");
  });

  it("returns nothing when only case, spacing or punctuation changed", () => {
    expect(subtractCommittedText("I used frontend.", "I used front end.")).toBe("");
    expect(subtractCommittedText("I used frontend.", "I used front-end.")).toBe("");
    expect(subtractCommittedText("I used Vue.", "i used vue")).toBe("");
  });

  it("strips an exact cumulative prefix", () => {
    expect(
      subtractCommittedText(
        "I used Vue for the frontend.",
        "I used Vue for the frontend. I wrote tests for the components.",
      ),
    ).toBe("I wrote tests for the components.");
  });

  it("ignores case, punctuation and whitespace when aligning", () => {
    expect(
      subtractCommittedText(
        "I used Vue for the frontend.",
        "i used vue for the front end, and then i wrote tests.",
      ),
    ).toBe("and then i wrote tests.");
  });

  it("handles an inserted token such as Vue -> Vue.js", () => {
    expect(
      subtractCommittedText(
        "I used Vue for the frontend.",
        "I used Vue.js for the frontend. I wrote tests.",
      ),
    ).toBe("I wrote tests.");
  });

  it("does not split the last committed token at internal punctuation", () => {
    const incoming = "I used Vue.js. I wrote tests.";
    expect(subtractCommittedText("I used Vue", incoming)).toBe("I wrote tests.");
    expect(subtractCommittedText("I used Vue.", incoming)).toBe("I wrote tests.");
    expect(subtractCommittedText("I used Vue.", "I used Vue. I wrote tests.")).toBe(
      "I wrote tests.",
    );
  });

  it("keeps the whole text when the committed answer was actually rewritten", () => {
    const incoming = "I used React for the frontend and wrote tests.";
    expect(
      subtractCommittedText("I used Vue for the frontend.", incoming),
    ).toBe(incoming);
  });

  it("does not match a rewritten baseline across a sentence boundary", () => {
    const incoming = "I used React. I also used Vue for tests.";
    expect(subtractCommittedText("I used Vue", incoming)).toBe(incoming);
    expect(
      subtractCommittedText("I used Vue for the frontend.", incoming),
    ).toBe(incoming);
  });

  it("allows a boundary the committed span already had", () => {
    expect(
      subtractCommittedText(
        "I used Vue. I wrote tests.",
        "I used Vue. I wrote tests. I deployed it.",
      ),
    ).toBe("I deployed it.");
  });

  it("uses the same tokens for alignment and slicing after Unicode normalization", () => {
    expect(
      subtractCommittedText("Špek used Vue.", "Špek often used Vue. I wrote tests."),
    ).toBe("I wrote tests.");
    expect(
      subtractCommittedText("İpek used Vue.", "İpek often used Vue. I wrote tests."),
    ).toBe("I wrote tests.");
  });

  it("keeps supplementary-plane boundaries in the same units as the origin map", () => {
    expect(subtractCommittedText("𐐀", "𐐀 A B")).toBe("A B");
  });

  it("recognizes a sentence separator even without a following space", () => {
    expect(
      subtractCommittedText("我用了Vue。", "我用了Vue。后来我写了测试。"),
    ).toBe("后来我写了测试。");
    expect(
      subtractCommittedText("我用了Vue", "我用了Vue.js。后来我写了测试。"),
    ).toBe("后来我写了测试。");
    expect(
      subtractCommittedText("I used Vue for tests", "I used Vue.js for tests。I wrote more."),
    ).toBe("I wrote more.");
  });

  it("does not match a rewritten baseline across a separator without a space", () => {
    const incoming = "I used React。I also used Vue wrote tests。";
    expect(subtractCommittedText("I used Vue wrote tests", incoming)).toBe(incoming);
  });

  it("does not strip the start of a longer word", () => {
    expect(subtractCommittedText("the", "theater practice was useful.")).toBe(
      "theater practice was useful.",
    );
  });

  it("treats an em dash in the gap as a segment boundary", () => {
    expect(
      subtractCommittedText("I used Vue", "I used Vue—never, I repeat."),
    ).toBe("never, I repeat.");
    expect(
      subtractCommittedText("I used Vue", "I used Vue.js—never, I repeat."),
    ).toBe("never, I repeat.");
  });

  it("keeps words after an em dash when the token fallback aligns", () => {
    expect(
      subtractCommittedText("I used Vue", "I used a Vue—never, I repeat."),
    ).toBe("never, I repeat.");
  });

  it("keeps a hyphen internal when finding the tail", () => {
    expect(
      subtractCommittedText("I sent an e", "I sent an e-mail. I wrote tests."),
    ).toBe("I wrote tests.");
  });

  it("skips a rejected period run instead of rescanning it", () => {
    const periods = ".".repeat(5_000);
    expect(
      subtractCommittedText("I used Vue", `I used Vue${periods}js I wrote tests.`),
    ).toBe("I wrote tests.");
  });

  it("subtracts only the latest answer across three cumulative finals", () => {
    const first = "I used Vue for the frontend.";
    const second = `${first} I wrote tests for the components.`;
    expect(subtractCommittedText(first, second)).toBe(
      "I wrote tests for the components.",
    );
    expect(
      subtractCommittedText(
        second,
        `${second} I also reviewed pull requests.`,
      ),
    ).toBe("I also reviewed pull requests.");
  });
});

describe("reduceCumulativeSnapshot", () => {
  it("keeps only the new answer when the provider appends the old one", () => {
    expect(
      reduceCumulativeSnapshot("Mixed interview.", "Mixed interview.", "Junior frontend engineer. Mixed interview."),
    ).toEqual({ kind: "tail", delta: "Junior frontend engineer." });
  });

  it("keeps a restarted answer that merely ends with the committed words", () => {
    // "a mixed interview" is one sentence; the repeat is not a separate answer.
    expect(
      reduceCumulativeSnapshot("Mixed interview.", "Mixed interview.", "I prefer a mixed interview."),
    ).toEqual({ kind: "restart", delta: "I prefer a mixed interview." });
    expect(
      reduceCumulativeSnapshot("Software engineer.", "Software engineer.", "I am a software engineer."),
    ).toEqual({ kind: "restart", delta: "I am a software engineer." });
  });

  it("recognises a sentence boundary before a closing quote", () => {
    // The lead ends in `."`, which is still a sentence boundary. Without it the
    // replayed `Mixed interview.` was kept as part of the new answer.
    expect(
      reduceCumulativeSnapshot(
        "Mixed interview.",
        "Mixed interview.",
        'He said "use Vue." Mixed interview.',
      ),
    ).toEqual({ kind: "tail", delta: 'He said "use Vue."' });
  });

  it("keeps a quoted answer whole when the committed answer trails it", () => {
    // The closing quote must not make the boundary look internal: the whole
    // quoted sentence is the new answer, and only the replay is dropped.
    expect(
      reduceCumulativeSnapshot(
        "I also reviewed PRs.",
        "I also reviewed PRs.",
        'He said "I am done." I also reviewed PRs.',
      ),
    ).toEqual({ kind: "tail", delta: 'He said "I am done."' });
  });

  it("keeps the whole snapshot when it only quotes a finished sentence", () => {
    expect(
      reduceCumulativeSnapshot(
        "Mixed interview.",
        "Mixed interview.",
        'He said "I am done." I also reviewed PRs.',
      ),
    ).toEqual({ kind: "restart", delta: 'He said "I am done." I also reviewed PRs.' });
  });

  it("ignores a re-sent older cumulative", () => {
    const committed = "I used Vue for the frontend. I wrote component tests for the design system.";
    expect(
      reduceCumulativeSnapshot(committed, committed, "I used Vue for the frontend."),
    ).toEqual({ kind: "stale" });
  });
});
