"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export function ResumeInterviewButton({
  sessionId,
  active,
  className,
}: {
  sessionId: string;
  active: boolean;
  className: string;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function open() {
    setPending(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/v1/interviews/${encodeURIComponent(sessionId)}/invitation`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "reissue" }),
        },
      );
      const body = (await response.json().catch(() => null)) as
        | { invitation?: { path?: string; status?: string }; error?: { message?: string } }
        | null;
      if (response.ok && body?.invitation?.path) {
        // Use the status the server just reported: an interview may have
        // started or finished since this page rendered.
        const started = body.invitation.status === "active";
        router.push(`${body.invitation.path}${started ? "/room" : "/waiting"}`);
        return;
      }
      setError(
        body?.error?.message ??
          "The interview link could not be reopened. Try again.",
      );
    } catch {
      setError("Could not reach the server. Try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <button
        type="button"
        onClick={() => void open()}
        disabled={pending}
        className={className}
      >
        {pending ? "Opening..." : active ? "Return to interview" : "Open waiting room"}
      </button>
      {error ? <p className="text-xs text-red-400">{error}</p> : null}
    </div>
  );
}
