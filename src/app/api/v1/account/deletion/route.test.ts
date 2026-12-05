import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireApiAccount: vi.fn(),
  requestAccountDeletion: vi.fn(),
  cancelAccountDeletion: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/auth/guard", () => ({ requireApiAccount: mocks.requireApiAccount }));
vi.mock("@/lib/account/service", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/account/service")>(),
  requestAccountDeletion: mocks.requestAccountDeletion,
  cancelAccountDeletion: mocks.cancelAccountDeletion,
}));

import { AccountDeletionError } from "@/lib/account/service";
import { DELETE, POST } from "./route";

const userId = "owner";

describe("account deletion API", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireApiAccount.mockResolvedValue({ account: { userId } });
  });

  it("accepts a retried POST from an account whose deletion is already pending", async () => {
    mocks.requireApiAccount.mockImplementation(async (options) =>
      options?.allowPendingDeletion ? { account: { userId, accountStatus: "pending_deletion" } } : null,
    );
    const state = {
      status: "pending_deletion",
      requestedAt: "2026-12-01T00:00:00Z",
      deadlineAt: "2026-12-08T00:00:00Z",
    };
    mocks.requestAccountDeletion.mockResolvedValue(state);

    const response = await POST();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deletion: state });
    expect(mocks.requestAccountDeletion).toHaveBeenCalledExactlyOnceWith(userId);
  });

  it("does not request deletion for an unauthenticated caller", async () => {
    mocks.requireApiAccount.mockResolvedValue(null);

    expect((await POST()).status).toBe(401);
    expect(mocks.requestAccountDeletion).not.toHaveBeenCalled();
  });

  it.each([
    ["not_found", 404],
    ["deletion_expired", 409],
  ] as const)("maps a cancellation failure (%s) to %i", async (code, status) => {
    mocks.cancelAccountDeletion.mockRejectedValue(new AccountDeletionError(code, "Cannot cancel deletion."));

    const response = await DELETE();

    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: { code, message: "Cannot cancel deletion." } });
  });
});
