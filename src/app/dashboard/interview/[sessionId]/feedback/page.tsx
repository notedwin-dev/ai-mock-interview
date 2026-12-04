import Link from "next/link";
import { notFound } from "next/navigation";
import { after } from "next/server";
import { requireAccount } from "@/lib/auth/guard";
import { FeedbackReport } from "@/components/evaluation/FeedbackReport";
import {
  EvaluationError,
  getEvaluationState,
  runEvaluation,
} from "@/lib/evaluation/service";

export const instant = false;

/** Feedback report for a completed interview, with live status polling. */
export default async function FeedbackPage(
  props: PageProps<"/dashboard/interview/[sessionId]/feedback">,
) {
  const { sessionId } = await props.params;
  const { account } = await requireAccount({ role: "candidate" });

  let state;
  try {
    state = await getEvaluationState(account.userId, sessionId);
  } catch (error) {
    if (error instanceof EvaluationError && error.code === "not_found") notFound();
    throw error;
  }

  if (state.status === "queued" || state.status === "processing") {
    // The page schedules a worker pass; runEvaluation verifies the lease, so an
    // expired processing claim is recovered and a live one is left alone. The
    // client polls the persisted row and survives a navigation away.
    after(() => runEvaluation(sessionId));
  }

  return (
    <main className="mx-auto w-full max-w-4xl flex-1 px-6 py-8 lg:py-12">
      <Link href="/dashboard" className="text-sm text-ink-soft hover:text-ink">
        ← Back to dashboard
      </Link>
      <div className="mt-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold text-ink">Interview feedback</h1>
          <p className="mt-2 text-sm text-ink-muted">
            A coaching report based on your saved transcript. It is not a hiring decision.
          </p>
        </div>
        <Link
          href={`/dashboard/interview/${sessionId}`}
          className="rounded-full border border-line px-4 py-2 text-sm text-ink-soft hover:border-ink-muted"
        >
          View transcript
        </Link>
      </div>

      <div className="mt-6">
        <FeedbackReport sessionId={sessionId} initial={state} />
      </div>

      <div className="mt-8 flex flex-wrap gap-3">
        <Link
          href="/dashboard/interview/generate"
          className="rounded-full border border-line px-5 py-2 text-sm text-ink-soft hover:border-ink-muted"
        >
          Practise another interview
        </Link>
      </div>
    </main>
  );
}
