import { afterEach, describe, expect, it, vi } from "vitest";
import { DECISIONS_API_KEY_ENV, getDecisionsApiKey } from "./decisions-env";

describe("admin-configured Decisions key", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns the trimmed platform key when configured", () => {
    vi.stubEnv(DECISIONS_API_KEY_ENV, "  admin-secret  ");
    expect(getDecisionsApiKey()).toBe("admin-secret");
  });

  it("returns null (gate disabled) when unset or blank, never a candidate fallback", () => {
    vi.stubEnv(DECISIONS_API_KEY_ENV, "   ");
    expect(getDecisionsApiKey()).toBeNull();
    vi.stubEnv(DECISIONS_API_KEY_ENV, "");
    expect(getDecisionsApiKey()).toBeNull();
  });
});
