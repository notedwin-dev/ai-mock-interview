import { describe, expect, it } from "vitest";
import { subtractCommittedText } from "./cumulative-transcript";

describe("subtractCommittedText", () => {
  it("returns the whole incoming text when nothing was committed", () => {
    expect(subtractCommittedText("", "I used Vue.")).toBe("I used Vue.");
    expect(subtractCommittedText("   ", "I used Vue.")).toBe("I used Vue.");
  });

  it("returns nothing for a repeated final", () => {
    expect(subtractCommittedText("I used Vue.", "I used Vue.")).toBe("");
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

  it("keeps the whole text when the committed answer was actually rewritten", () => {
    const incoming = "I used React for the frontend and wrote tests.";
    expect(
      subtractCommittedText("I used Vue for the frontend.", incoming),
    ).toBe(incoming);
  });

  it("does not strip the start of a longer word", () => {
    expect(subtractCommittedText("the", "theater practice was useful.")).toBe(
      "theater practice was useful.",
    );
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
