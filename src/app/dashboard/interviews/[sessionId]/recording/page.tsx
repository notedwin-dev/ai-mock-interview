import Link from "next/link";
import { notFound } from "next/navigation";
import { requireAccount } from "@/lib/auth/guard";
import { RECORDING_RETENTION_HOURS } from "@/lib/interview/recording-policy";
import { listOwnRecording } from "@/lib/interview/recordings";

export const instant = false;

/**
 * Candidate-only playback of the camera recording made in the interview.
 * Ownership is enforced twice: the page resolves the recording through the
 * signed-in account, and the stream route re-checks it.
 */
export default async function InterviewRecordingPage({
  params,
}: PageProps<"/dashboard/interviews/[sessionId]/recording">) {
  const { account } = await requireAccount({ role: "candidate" });
  const { sessionId } = await params;
  const recording = await listOwnRecording(account.userId, sessionId);
  if (!recording) notFound();

  return (
    <main className="mx-auto w-full max-w-[56rem] flex-1 px-6 py-8 lg:px-10 lg:py-10">
      <Link href="/dashboard/interviews" className="back-link">
        ← Back to interview history
      </Link>
      <h1 className="page-title">Your interview recording</h1>
      <p className="mt-1 text-sm text-ink-muted">
        Only you can watch this. It was never sent to the AI interviewer.
      </p>
      <div className="mt-8 overflow-hidden rounded-2xl border border-line bg-black">
        <video
          controls
          preload="metadata"
          playsInline
          className="aspect-video w-full"
          src={`/api/v1/interviews/${encodeURIComponent(sessionId)}/recording`}
        >
          Your browser cannot play this recording.
        </video>
      </div>
      <p className="mt-4 text-xs text-ink-muted">
        Deleted automatically after {RECORDING_RETENTION_HOURS} hours.
      </p>
    </main>
  );
}
