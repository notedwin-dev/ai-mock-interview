"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export function DeleteInterviewButton({ sessionId }: { sessionId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    if (!window.confirm("Delete this interview and its report? This cannot be undone.")) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/v1/interviews/${sessionId}`, { method: "DELETE" });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as
          | { error?: { message?: string } }
          | null;
        setError(body?.error?.message ?? "The interview could not be deleted.");
        return;
      }
      router.refresh();
    } catch {
      setError("The interview could not be deleted. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="inline-flex flex-col gap-1">
      <button
        type="button"
        className="inline-flex h-9 items-center justify-center rounded-full border border-red-500/40 px-4 text-xs font-semibold text-red-300 transition-colors hover:bg-red-500/10 disabled:cursor-not-allowed disabled:opacity-60"
        disabled={busy}
        onClick={remove}
      >
        {busy ? "Deleting…" : "Delete"}
      </button>
      {error ? (
        <span role="alert" className="max-w-48 text-xs text-red-400">
          {error}
        </span>
      ) : null}
    </span>
  );
}
