"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { AccountDeletionState } from "@/lib/account/service";

interface AccountDeletionPanelProps {
  email: string;
  initialDeletion: AccountDeletionState;
}

async function errorMessage(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as
    | { error?: { message?: string } }
    | null;
  return body?.error?.message ?? "Something went wrong. Try again.";
}

function formatDeadline(value: string | null): string {
  if (!value) return "";
  return new Date(value).toLocaleString(undefined, {
    dateStyle: "long",
    timeStyle: "short",
  });
}

export function AccountDeletionPanel({
  email,
  initialDeletion,
}: AccountDeletionPanelProps) {
  const [deletion, setDeletion] = useState(initialDeletion);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();

  const pending = deletion.status === "pending_deletion";

  async function requestDeletion() {
    if (
      !window.confirm(
        "Request account deletion? Your dashboard access is suspended immediately. You have 7 days to cancel, and interview links you already shared stay active until the deadline.",
      )
    ) {
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const response = await fetch("/api/v1/account/deletion", { method: "POST" });
      if (!response.ok) {
        setError(await errorMessage(response));
        return;
      }
      const result = (await response.json()) as { deletion: AccountDeletionState };
      setDeletion(result.deletion);
      router.refresh();
    } catch {
      setError("The deletion request could not be saved. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function cancelDeletion() {
    setError(null);
    setBusy(true);
    try {
      const response = await fetch("/api/v1/account/deletion", { method: "DELETE" });
      if (!response.ok) {
        setError(await errorMessage(response));
        return;
      }
      const result = (await response.json()) as { deletion: AccountDeletionState };
      setDeletion(result.deletion);
      router.refresh();
    } catch {
      setError("The deletion request could not be cancelled. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-8 flex flex-col gap-6">
      <section className="rounded-2xl border border-line bg-surface p-6">
        <h2 className="font-display text-lg font-semibold text-ink">Data export</h2>
        <p className="mt-2 max-w-2xl text-sm text-ink-muted">
          Download a JSON copy of your account details, profile, resume metadata,
          interviews, transcripts and evaluations. Provider credentials are never
          included.
        </p>
        <a
          className="mt-4 inline-flex h-10 cursor-pointer items-center rounded-full border border-line px-5 text-sm text-ink outline-none transition-colors hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-emerald-400"
          href="/api/v1/account/export"
        >
          Download my data
        </a>
      </section>

      <section className="rounded-2xl border border-red-500/40 bg-surface p-6">
        <h2 className="font-display text-lg font-semibold text-ink">
          {pending ? "Account deletion scheduled" : "Delete account"}
        </h2>
        {pending ? (
          <>
            <p className="mt-2 max-w-2xl text-sm text-ink-muted">
              The account for {email} is scheduled for permanent deletion on{" "}
              <strong className="text-ink">{formatDeadline(deletion.deadlineAt)}</strong>.
              You can cancel before then. Until the deadline, you can still sign
              in to export your data or cancel.
            </p>
            <div className="mt-5 flex flex-wrap gap-3">
              <button
                type="button"
                className="inline-flex h-10 cursor-pointer items-center rounded-full bg-emerald-400 px-5 text-sm font-semibold text-emerald-950 outline-none transition-all hover:bg-emerald-300 focus-visible:ring-2 focus-visible:ring-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
                disabled={busy}
                onClick={cancelDeletion}
              >
                {busy ? "Cancelling…" : "Cancel deletion"}
              </button>
              <a
                className="inline-flex h-10 cursor-pointer items-center rounded-full border border-line px-5 text-sm text-ink outline-none transition-colors hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-emerald-400"
                href="/signin"
              >
                Sign in on another device
              </a>
            </div>
          </>
        ) : (
          <>
            <p className="mt-2 max-w-2xl text-sm text-ink-muted">
              Requesting deletion suspends dashboard access immediately and
              permanently deletes the account, profile, resumes, interviews,
              transcripts and evaluations after a 7-day grace period. Interview
              links you already shared stay active until the deadline. You can
              cancel during the grace period.
            </p>
            <button
              type="button"
              className="mt-5 inline-flex h-10 cursor-pointer items-center rounded-full border border-red-500/50 px-5 text-sm font-semibold text-red-300 outline-none transition-colors hover:bg-red-500/10 focus-visible:ring-2 focus-visible:ring-red-400 disabled:cursor-not-allowed disabled:opacity-60"
              disabled={busy}
              onClick={requestDeletion}
            >
              {busy ? "Requesting…" : "Request account deletion"}
            </button>
          </>
        )}
        {error ? (
          <p role="alert" className="mt-4 text-sm text-red-400">
            {error}
          </p>
        ) : null}
      </section>
    </div>
  );
}
