import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EvaluationState } from "@/lib/evaluation/service";

const mocks = vi.hoisted(() => ({
  requireApiAccount: vi.fn(),
  getEvaluationState: vi.fn(),
  runEvaluation: vi.fn(),
  after: vi.fn((task: () => unknown) => void task),
}));

vi.mock("@/lib/auth/guard", () => ({ requireApiAccount: mocks.requireApiAccount }));
vi.mock("next/server", () => ({ after: mocks.after }));
vi.mock("@/lib/evaluation/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/evaluation/service")>();
  return {
    ...actual,
    getEvaluationState: mocks.getEvaluationState,
    runEvaluation: mocks.runEvaluation,
  };
});

import { GET } from "./route";

const USER_ID = "33333333-3333-4333-8333-333333333333";
const SESSION_ID = "44444444-4444-4444-8444-444444444444";
const context = { params: Promise.resolve({ sessionId: SESSION_ID }) } as never;

function state(status: EvaluationState["status"]): EvaluationState {
  return { status, errorCode: null, retryable: false, report: null, updatedAt: null };
}

describe("GET /api/v1/interviews/[sessionId]/evaluation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiAccount.mockResolvedValue({ account: { userId: USER_ID } });
  });

  it("requires the owning candidate", async () => {
    mocks.requireApiAccount.mockResolvedValue(null);
    const response = await GET(new Request("http://localhost/api/v1/evaluation"), context);
    expect(response.status).toBe(401);
    expect(mocks.getEvaluationState).not.toHaveBeenCalled();
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it.each(["queued", "processing"] as const)(
    "schedules a worker pass for a %s evaluation",
    async (status) => {
      mocks.getEvaluationState.mockResolvedValueOnce(state(status));
      const response = await GET(new Request("http://localhost/api/v1/evaluation"), context);

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(mocks.getEvaluationState).toHaveBeenCalledWith(USER_ID, SESSION_ID);
      expect(mocks.after).toHaveBeenCalledTimes(1);
      const task = mocks.after.mock.calls[0]![0];
      task();
      expect(mocks.runEvaluation).toHaveBeenCalledWith(SESSION_ID);
    },
  );

  it.each(["completed", "failed", "unavailable"] as const)(
    "does not schedule a worker pass for a %s evaluation",
    async (status) => {
      mocks.getEvaluationState.mockResolvedValueOnce(state(status));
      const response = await GET(new Request("http://localhost/api/v1/evaluation"), context);

      expect(response.status).toBe(200);
      expect(mocks.after).not.toHaveBeenCalled();
    },
  );
});
