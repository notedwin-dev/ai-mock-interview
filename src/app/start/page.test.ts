import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAccount: vi.fn(),
  redirect: vi.fn((path: string) => { throw new Error(`Redirected to ${path}`); }),
}));
vi.mock("@/lib/auth/guard", () => ({ requireAccount: mocks.requireAccount }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));

import StartPage from "./page";

describe("post-auth landing", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["candidate", "/dashboard"],
    ["recruiter", "/recruiter"],
    ["admin", "/"],
  ])("sends the authenticated %s to %s", async (accountRole, path) => {
    mocks.requireAccount.mockResolvedValue({ account: { accountRole } });

    await expect(StartPage()).rejects.toThrow(`Redirected to ${path}`);

    expect(mocks.requireAccount).toHaveBeenCalledBefore(mocks.redirect);
    expect(mocks.redirect).toHaveBeenCalledExactlyOnceWith(path);
  });
});
