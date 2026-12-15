import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  purgeExpiredAccounts: vi.fn(),
  purgeExpiredRecordings: vi.fn(),
}));

vi.mock("@/lib/account/service", () => ({
  purgeExpiredAccounts: mocks.purgeExpiredAccounts,
}));
vi.mock("@/lib/interview/recordings", () => ({
  purgeExpiredRecordings: mocks.purgeExpiredRecordings,
}));

import { GET, POST } from "./route";

function request(authorization?: string): Request {
  return new Request("http://localhost/api/internal/purge-expired", {
    method: "GET",
    headers: authorization ? { authorization } : undefined,
  });
}

describe("/api/internal/purge-expired", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("CRON_SECRET", "test-cron-secret");
    mocks.purgeExpiredAccounts.mockResolvedValue({
      scanned: 2,
      purged: 2,
      failed: 0,
    });
    mocks.purgeExpiredRecordings.mockResolvedValue({
      scanned: 3,
      purged: 1,
      failed: 0,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("fails closed with 503 when CRON_SECRET is not configured", async () => {
    vi.stubEnv("CRON_SECRET", "");

    const response = await GET(request("Bearer anything"));

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: { code: "cron_not_configured" },
    });
    expect(mocks.purgeExpiredAccounts).not.toHaveBeenCalled();
  });

  it("rejects a missing or wrong bearer token with 401", async () => {
    await expect(GET(request()).then((r) => r.status)).resolves.toBe(401);
    await expect(
      GET(request("Bearer wrong-secret")).then((r) => r.status),
    ).resolves.toBe(401);
    expect(mocks.purgeExpiredAccounts).not.toHaveBeenCalled();
  });

  it("runs the sweep for the configured bearer token", async () => {
    const response = await GET(request("Bearer test-cron-secret"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      scanned: 2,
      purged: 2,
      failed: 0,
      recordingsPurged: 1,
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.purgeExpiredAccounts).toHaveBeenCalledTimes(1);
    expect(mocks.purgeExpiredRecordings).toHaveBeenCalledTimes(1);
  });

  it("drains every full batch instead of only the first", async () => {
    mocks.purgeExpiredRecordings
      .mockResolvedValueOnce({ scanned: 50, purged: 50, failed: 0 })
      .mockResolvedValueOnce({ scanned: 10, purged: 10, failed: 0 });

    const response = await GET(request("Bearer test-cron-secret"));

    expect(await response.json()).toMatchObject({ recordingsPurged: 60 });
    expect(mocks.purgeExpiredRecordings).toHaveBeenCalledTimes(2);
  });

  it("also accepts POST for manual or GitHub Actions triggering", async () => {
    const response = await POST(request("Bearer test-cron-secret"));

    expect(response.status).toBe(200);
    expect(mocks.purgeExpiredAccounts).toHaveBeenCalledTimes(1);
  });

  it("answers 500 without leaking the failure when the sweep throws", async () => {
    mocks.purgeExpiredAccounts.mockRejectedValue(
      new Error("connection refused for user 123"),
    );

    const response = await GET(request("Bearer test-cron-secret"));

    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("connection");
  });
});
