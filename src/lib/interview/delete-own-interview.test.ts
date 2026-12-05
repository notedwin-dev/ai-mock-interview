import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findSession: vi.fn(),
  findRecordings: vi.fn(),
  deleteSession: vi.fn(),
  deleteObject: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    interviewSession: { findUnique: mocks.findSession, delete: mocks.deleteSession },
    mediaRecording: { findMany: mocks.findRecordings },
  },
}));
vi.mock("@/lib/storage", () => ({
  getObjectStore: () => ({ deleteObject: mocks.deleteObject }),
}));

import { deleteOwnInterview } from "./service";

const sessionId = "33333333-3333-4333-8333-333333333333";
const userId = "owner";
const recordings = ["recordings/first", "recordings/second"];

describe("interview deletion", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.findSession.mockResolvedValue({ sessionId, userId });
    mocks.findRecordings.mockResolvedValue(recordings.map((storageKey) => ({ storageKey })));
  });

  it("removes recording objects before deleting the session", async () => {
    await deleteOwnInterview(userId, sessionId);

    expect(mocks.findRecordings).toHaveBeenCalledWith(expect.objectContaining({ where: { sessionId } }));
    expect(mocks.deleteObject.mock.calls).toEqual(recordings.map((key) => [key]));
    expect(mocks.deleteSession).toHaveBeenCalledWith({ where: { sessionId } });
    expect(mocks.deleteSession).toHaveBeenCalledAfter(mocks.deleteObject);
  });

  it("keeps the session when deleting a later object fails, allowing a retry", async () => {
    const failure = new Error("storage unavailable");
    mocks.deleteObject.mockResolvedValueOnce(undefined).mockRejectedValueOnce(failure);

    await expect(deleteOwnInterview(userId, sessionId)).rejects.toBe(failure);
    expect(mocks.deleteSession).not.toHaveBeenCalled();

    await deleteOwnInterview(userId, sessionId);

    expect(mocks.deleteObject.mock.calls).toEqual([...recordings, ...recordings].map((key) => [key]));
    expect(mocks.deleteSession).toHaveBeenCalledExactlyOnceWith({ where: { sessionId } });
  });
});
