import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireApiAccount: vi.fn(),
  retryEvaluation: vi.fn(),
  runEvaluation: vi.fn(),
  after: vi.fn((task: () => unknown) => void task),
}));

vi.mock("@/lib/auth/guard", () => ({ requireApiAccount: mocks.requireApiAccount }));
vi.mock("next/server", () => ({ after: mocks.after }));
vi.mock("@/lib/evaluation/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/evaluation/service")>();
  return {
    ...actual,
    retryEvaluation: mocks.retryEvaluation,
    runEvaluation: mocks.runEvaluation,
  };
});

import { POST } from "./route";

const USER_ID = "33333333-3333-4333-8333-333333333333";
const SESSION_ID = "44444444-4444-4444-8444-444444444444";
const context = { params: Promise.resolve({ sessionId: SESSION_ID }) } as never;

function request() {
  return new Request("http://localhost/api/v1/interviews/session/evaluation/retry", {
    method: "POST",
  });
}

describe("POST /api/v1/interviews/[sessionId]/evaluation/retry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiAccount.mockResolvedValue({ account: { userId: USER_ID } });
  });

  it("requires the owning candidate", async () => {
    mocks.requireApiAccount.mockResolvedValue(null);
    const response = await POST(request(), context);
    expect(response.status).toBe(401);
    expect(mocks.retryEvaluation).not.toHaveBeenCalled();
  });

  it("acknowledges queued only when the failed row was transitioned", async () => {
    mocks.retryEvaluation.mockResolvedValueOnce(true);
    const response = await POST(request(), context);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ queued: true });
    expect(mocks.retryEvaluation).toHaveBeenCalledWith(USER_ID, SESSION_ID);
    expect(mocks.after).toHaveBeenCalledTimes(1);
    const task = mocks.after.mock.calls[0]![0];
    task();
    expect(mocks.runEvaluation).toHaveBeenCalledWith(SESSION_ID);
  });

  it("returns a conflict instead of queued when no retry was accepted", async () => {
    mocks.retryEvaluation.mockResolvedValueOnce(false);
    const response = await POST(request(), context);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_state" } });
    expect(mocks.after).not.toHaveBeenCalled();
  });
});
