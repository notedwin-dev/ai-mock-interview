import { describe, expect, it } from "vitest";
import { shouldReloadRestoredPlanner } from "./page-restore";

describe("shouldReloadRestoredPlanner", () => {
  it("reloads only a finished planner restored from bfcache", () => {
    expect(shouldReloadRestoredPlanner({ persisted: true, finished: true })).toBe(true);
  });

  it("keeps an unfinished planner and its typed draft", () => {
    expect(shouldReloadRestoredPlanner({ persisted: true, finished: false })).toBe(false);
  });

  it("leaves a normal (non-restored) page load alone", () => {
    expect(shouldReloadRestoredPlanner({ persisted: false, finished: false })).toBe(false);
    expect(shouldReloadRestoredPlanner({ persisted: false, finished: true })).toBe(false);
  });
});
