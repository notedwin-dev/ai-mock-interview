import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAccount: vi.fn(),
  context: vi.fn(),
  warm: vi.fn(),
  probe: vi.fn(),
}));

vi.mock("@/lib/auth/guard", () => ({
  requireApiAccount: mocks.requireAccount,
}));
vi.mock("@/lib/interview/room-store", () => ({
  createDefaultRoomStore: () => ({ context: mocks.context }),
}));
vi.mock("@/lib/providers/warm", () => ({
  warmInterviewProviders: mocks.warm,
}));
vi.mock("@/lib/providers/probe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers/probe")>();
  return { ...actual, probeProviderConfiguration: mocks.probe };
});

import { POST } from "./route";

const TOKEN = "t".repeat(43);
const ctx = { params: Promise.resolve({ token: TOKEN }) } as never;

function request(): Request {
  return new Request("http://localhost/api/v1/interviews/invitations/token/prepare", {
    method: "POST",
  });
}

function scheduledSession(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: "session-1",
    userId: "owner-1",
    jobRole: "Backend Engineer",
    runtimeMode: "custom",
    status: "scheduled",
    ...overrides,
  };
}

describe("POST .../prepare", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAccount.mockResolvedValue({
      session: { user: { id: "owner-1" } },
      account: { accountRole: "candidate" },
    });
    mocks.context.mockResolvedValue(scheduledSession());
    mocks.warm.mockResolvedValue({
      ok: true,
      warmed: ["resolve:asr", "tts:synthesize"],
      failed: [],
      elapsedMs: 3,
    });
  });

  it("returns 401 for an unauthenticated or non-candidate caller", async () => {
    mocks.requireAccount.mockResolvedValueOnce(null);

    const response = await POST(request(), ctx);

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "unauthenticated" } });
    expect(mocks.requireAccount).toHaveBeenCalledWith({ role: "candidate" });
    expect(mocks.context).not.toHaveBeenCalled();
    expect(mocks.warm).not.toHaveBeenCalled();
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it("returns 404 for an unknown invitation token", async () => {
    mocks.context.mockResolvedValueOnce(null);

    const response = await POST(request(), ctx);

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "invitation_not_found" } });
    expect(mocks.warm).not.toHaveBeenCalled();
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it("returns 404 when the token belongs to another candidate", async () => {
    mocks.context.mockResolvedValueOnce(scheduledSession({ userId: "someone-else" }));

    const response = await POST(request(), ctx);

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "invitation_not_found" } });
    expect(mocks.warm).not.toHaveBeenCalled();
  });

  it("returns 409 when the session is no longer scheduled or active", async () => {
    mocks.context.mockResolvedValueOnce(scheduledSession({ status: "completed" }));

    const response = await POST(request(), ctx);

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "interview_not_open" } });
    expect(mocks.warm).not.toHaveBeenCalled();
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it("warms a scheduled session and returns the report with no-store headers", async () => {
    mocks.context.mockResolvedValueOnce(scheduledSession({ status: "active" }));

    const response = await POST(request(), ctx);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      ok: true,
      warmed: ["resolve:asr", "tts:synthesize"],
      failed: [],
      elapsedMs: 3,
    });
    expect(mocks.context).toHaveBeenCalledWith(TOKEN);
    expect(mocks.warm).toHaveBeenCalledWith({ userId: "owner-1", runtimeMode: "custom" });
  });

  it("warms a preset-realtime session against the realtime mode", async () => {
    mocks.context.mockResolvedValueOnce(
      scheduledSession({ runtimeMode: "preset_realtime" }),
    );

    const response = await POST(request(), ctx);

    expect(response.status).toBe(200);
    expect(mocks.warm).toHaveBeenCalledWith({ userId: "owner-1", runtimeMode: "realtime" });
  });

  it("still returns 200 with ok false when the warm-up itself throws", async () => {
    mocks.warm.mockRejectedValueOnce(new Error("unexpected warm-up bug"));

    const response = await POST(request(), ctx);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      ok: false,
      warmed: [],
      failed: ["warm"],
      elapsedMs: 0,
    });
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it("never calls a provider-status writer", async () => {
    const response = await POST(request(), ctx);

    expect(response.status).toBe(200);
    expect(mocks.probe).not.toHaveBeenCalled();
  });
});
