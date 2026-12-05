import { renderToReadableStream } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  interviewSession: { count: vi.fn(), findMany: vi.fn() },
  interviewEvaluation: { count: vi.fn(), aggregate: vi.fn(), findMany: vi.fn() },
  interviewGeneration: { findMany: vi.fn() },
}));

vi.mock("@/lib/db", () => ({ db }));
vi.mock("@/lib/auth/guard", () => ({
  requireAccount: async () => ({ account: { userId: "candidate" } }),
}));
vi.mock("@/lib/providers/config", () => ({
  listProviderConfigurations: async () => [],
  getActiveRuntimeMode: async () => null,
}));
vi.mock("@/components/dashboard/CapabilityStrip", () => ({ ConsoleBanner: () => null }));
vi.mock("@/components/dashboard/UpcomingInterviews", () => ({ UpcomingInterviews: () => null }));
vi.mock("@/components/dashboard/PastInterviews", () => ({
  PastInterviews: ({ sessions }: { sessions: { jobRole: string }[] }) => (
    <ul>{sessions.map(({ jobRole }) => <li key={jobRole}>{jobRole}</li>)}</ul>
  ),
}));

import DashboardPage from "./page";
import InterviewHistoryPage from "./interviews/page";

async function render(page: React.ReactElement) {
  const stream = await renderToReadableStream(page, {
    onError(error) { throw error; },
  });
  await stream.allReady;
  return new Response(stream).text();
}

const session = { sessionId: "session", jobRole: "Platform Engineer" };
beforeEach(() => {
  vi.resetAllMocks();
  db.interviewSession.count.mockResolvedValue(27);
  db.interviewSession.findMany.mockResolvedValue([session]);
  db.interviewGeneration.findMany.mockResolvedValue([]);
  db.interviewEvaluation.count.mockResolvedValue(12);
  db.interviewEvaluation.aggregate.mockResolvedValue({ _avg: { overallScore: 3.7 } });
  db.interviewEvaluation.findMany.mockResolvedValue([{
    overallScore: 5,
    completedAt: new Date("2026-11-30T12:00:00Z"),
    session: { sessionId: "evaluated", jobRole: "Backend Engineer" },
  }]);
});

describe("candidate dashboard performance", () => {
  it("displays lifetime statistics separately from the recent scores", async () => {
    const html = await render(<DashboardPage />);

    expect(html).toMatch(/Evaluated<\/p><p[^>]*>12<\/p>/);
    expect(html).toMatch(/Average<\/p><p[^>]*>3\.7/);
    expect(html).toContain("Backend Engineer");
    expect(db.interviewEvaluation.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 5 }));
  });

  it("still displays interview history when the performance query fails", async () => {
    db.interviewEvaluation.aggregate.mockRejectedValue(new Error("aggregate unavailable"));

    const html = await render(<DashboardPage />);

    expect(html).toContain("Your performance summary could not be loaded");
    expect(html).toContain("Platform Engineer");
    expect(html).not.toContain("Your session list could not be loaded");
  });
});

describe("candidate interview history pagination", () => {
  it.each([
    { requested: "99", page: 2, skip: 20 },
    { requested: "0.5", page: 1, skip: 0 },
  ])("renders page $page when the requested page is $requested", async ({ requested, page, skip }) => {
    const html = await render(<InterviewHistoryPage searchParams={Promise.resolve({ page: requested })} />);

    expect(db.interviewSession.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: "candidate" },
      skip,
      take: 20,
    }));
    expect(html.replaceAll("<!-- -->", "")).toContain(`Page ${page} of 2`);
    expect(html).toContain("Platform Engineer");
  });
});
