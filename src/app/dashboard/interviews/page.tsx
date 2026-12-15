import Link from "next/link";
import { Suspense } from "react";
import { requireAccount } from "@/lib/auth/guard";
import { db } from "@/lib/db";
import { PastInterviews } from "@/components/dashboard/PastInterviews";

export const instant = false;

const PAGE_SIZE = 20;

async function HistoryContent({
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>;
}) {
  const { account } = await requireAccount({ role: "candidate" });
  const rawPage = Number((await searchParams).page ?? "1");
  const requestedPage =
    Number.isFinite(rawPage) && rawPage > 0 ? Math.max(1, Math.floor(rawPage)) : 1;

  // Count first so an out-of-range URL (e.g. the last item on page 2 was
  // deleted) lands on the last real page instead of showing "No interviews".
  const total = await db.interviewSession.count({ where: { userId: account.userId } });
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(requestedPage, totalPages);

  const sessions = await db.interviewSession.findMany({
    where: { userId: account.userId },
    orderBy: { createdAt: "desc" },
    skip: (page - 1) * PAGE_SIZE,
    take: PAGE_SIZE,
    select: {
      sessionId: true,
      jobRole: true,
      categoryNameSnapshot: true,
      evaluationMode: true,
      status: true,
      scheduledAt: true,
      createdAt: true,
      completedAt: true,
      recordings: {
        where: {
          deletionStatus: "pending",
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
        orderBy: { createdAt: "desc" },
        take: 1,
        select: { recordingId: true },
      },
    },
  });

  const generationRows =
    sessions.length === 0
      ? []
      : await db.interviewGeneration.findMany({
          where: { sessionId: { in: sessions.map((session) => session.sessionId) } },
          select: { sessionId: true, invitationPath: true },
        });
  const invitationPaths = new Map<string, string | null>();
  for (const row of generationRows) {
    if (row.sessionId) invitationPaths.set(row.sessionId, row.invitationPath ?? null);
  }

  return (
    <>
      <PastInterviews
        allowDelete
        sessions={sessions.map(({ recordings, ...session }) => ({
          ...session,
          scheduledAt: session.scheduledAt?.toISOString() ?? null,
          invitationPath: invitationPaths.get(session.sessionId) ?? null,
          hasRecording: recordings.length > 0,
        }))}
      />
      {totalPages > 1 ? (
        <nav className="mt-8 flex items-center justify-between" aria-label="History pages">
          <Link
            href={`/dashboard/interviews?page=${Math.max(1, page - 1)}`}
            className={`inline-flex h-10 items-center rounded-full border border-line px-5 text-sm ${
              page <= 1 ? "pointer-events-none opacity-40" : "hover:bg-surface-muted"
            }`}
          >
            Previous
          </Link>
          <span className="text-sm text-ink-muted">
            Page {page} of {totalPages}
          </span>
          <Link
            href={`/dashboard/interviews?page=${Math.min(totalPages, page + 1)}`}
            className={`inline-flex h-10 items-center rounded-full border border-line px-5 text-sm ${
              page >= totalPages ? "pointer-events-none opacity-40" : "hover:bg-surface-muted"
            }`}
          >
            Next
          </Link>
        </nav>
      ) : null}
    </>
  );
}

export default function InterviewHistoryPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>;
}) {
  return (
    <main className="mx-auto w-full max-w-[80rem] flex-1 px-6 py-8 lg:px-10 lg:py-10">
      <Link href="/dashboard" className="back-link">
        ← Back to dashboard
      </Link>
      <h1 className="page-title">Interview history</h1>
      <p className="mt-1 text-sm text-ink-muted">
        Every interview you have created, with reports, transcripts and deletion.
      </p>
      <div className="mt-8">
        <Suspense fallback={<p className="text-sm text-ink-muted">Loading…</p>}>
          <HistoryContent searchParams={searchParams} />
        </Suspense>
      </div>
    </main>
  );
}
