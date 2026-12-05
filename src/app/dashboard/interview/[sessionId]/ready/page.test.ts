import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findGeneration: vi.fn(),
  notFound: vi.fn(() => { throw new Error("Not found"); }),
}));
vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));
vi.mock("@/lib/auth/guard", () => ({
  requireAccount: async () => ({ account: { userId: "owner" } }),
}));
vi.mock("@/lib/db", () => ({
  db: { interviewGeneration: { findFirst: mocks.findGeneration } },
}));
vi.mock("@/lib/interview/service", () => ({
  getOwnInterviewTranscript: async () => ({ session: { sessionId: "session", status: "scheduled" } }),
}));
vi.mock("@/components/interview/InterviewReady", () => ({
  InterviewReady: ({ invitationPath }: { invitationPath: string | null }) =>
    invitationPath === null ? "Invitation recovery" : invitationPath,
}));

import Page from "./page";

const props = () => ({
  params: Promise.resolve({ sessionId: "session" }),
  searchParams: Promise.resolve({}),
});

describe("interview ready page after link revocation", () => {
  beforeEach(() => vi.clearAllMocks());

  it("still renders the ready component with a missing invitation path", async () => {
    mocks.findGeneration.mockResolvedValue({ invitationPath: null });

    const page = await Page(props());

    expect(renderToStaticMarkup(page)).toContain("Invitation recovery");
    expect(mocks.notFound).not.toHaveBeenCalled();
  });

  it("still responds with not found if the interview has no generation row", async () => {
    mocks.findGeneration.mockResolvedValue(null);

    await expect(Page(props())).rejects.toThrow("Not found");
    expect(mocks.notFound).toHaveBeenCalledTimes(1);
  });
});
