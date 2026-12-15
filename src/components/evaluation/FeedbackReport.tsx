"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Loader2, RefreshCw } from "lucide-react";
import type {
  EvaluationReportDto,
  EvaluationState,
} from "@/lib/evaluation/service";

function modeLabel(mode: string): string {
  return mode.charAt(0).toUpperCase() + mode.slice(1);
}

function StatusNote({
  state,
  retryError,
  onRetry,
}: {
  state: EvaluationState;
  retryError: string | null;
  onRetry: () => void;
}) {
  if (state.status === "failed") {
    return (
      <div className="rounded-2xl border border-red-500/30 bg-red-500/10 p-5">
        <p className="text-sm font-medium text-ink">Feedback could not be generated.</p>
        <p className="mt-1 text-sm text-ink-muted">
          Your interview and transcript are safe. Retry the evaluation, or check the
          feedback scorer in AI configuration.
        </p>
        {retryError ? (
          <p className="mt-2 text-sm text-red-300" role="alert">
            {retryError}
          </p>
        ) : null}
        <div className="mt-4 flex flex-wrap gap-2">
          <button type="button" onClick={onRetry} className="btn-primary">
            <RefreshCw className="h-4 w-4" aria-hidden /> Retry feedback
          </button>
          <Link href="/dashboard/configuration" className="btn-ghost">
            Check AI configuration
          </Link>
        </div>
      </div>
    );
  }
  if (state.status === "unavailable") {
    return (
      <div className="rounded-2xl border border-amber-400/30 bg-amber-400/10 p-5">
        <p className="text-sm font-medium text-ink">
          {state.errorCode === "scorer_not_configured"
            ? "Feedback needs a scorer."
            : "Feedback is not available yet."}
        </p>
        <p className="mt-1 text-sm text-ink-muted">
          {state.errorCode === "scorer_not_configured"
            ? "Configure a validated feedback scorer in AI configuration, then return to this interview."
            : "Complete the interview first; feedback is generated from the saved transcript."}
        </p>
        <Link href="/dashboard/configuration" className="btn-primary mt-4">
          Open AI configuration
        </Link>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-3 rounded-2xl border border-line bg-surface p-5" role="status" aria-live="polite">
      <Loader2 className="h-5 w-5 animate-spin text-emerald-400" aria-hidden />
      <div>
        <p className="text-sm font-medium text-ink">
          {state.status === "processing" ? "Scoring your interview…" : "Preparing your feedback…"}
        </p>
        <p className="mt-1 text-sm text-ink-muted">
          This page updates automatically. You can leave and come back; the report is saved.
        </p>
      </div>
    </div>
  );
}

function Report({ report }: { report: EvaluationReportDto }) {
  return (
    <div className="flex flex-col gap-6">
      <section className="rounded-3xl border border-line bg-surface p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-xs uppercase tracking-wide text-ink-muted">Overall score</p>
            <p className="mt-1 font-display text-4xl font-semibold text-ink">
              {report.overallScore.toFixed(2)}
              <span className="ml-1 text-base font-normal text-ink-muted">/ 5</span>
            </p>
            <p className="mt-1 text-sm text-ink-muted">
              {modeLabel(report.mode)} evaluation · rubric {report.rubricVersion}
            </p>
          </div>
          <div className="rounded-2xl border border-line bg-raised px-4 py-3 text-xs text-ink-muted">
            <p>Scorer: {report.scorer.providerName}</p>
            <p className="mt-1">Model: {report.scorer.modelId}</p>
          </div>
        </div>
        <p className="mt-5 text-sm leading-relaxed text-ink-soft">{report.summary}</p>
      </section>

      <div className="grid gap-4 lg:grid-cols-2">
        <section className="rounded-2xl border border-line bg-surface p-5">
          <h2 className="font-display text-lg font-semibold text-ink">Strengths</h2>
          {report.strengths.length > 0 ? (
            <ul className="mt-3 flex flex-col gap-2 text-sm text-ink-soft">
              {report.strengths.map((strength) => (
                <li key={strength} className="flex gap-2">
                  <span aria-hidden className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
                  {strength}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-3 text-sm text-ink-muted">
              No clear strengths were identified in this interview.
            </p>
          )}
        </section>
        <section className="rounded-2xl border border-line bg-surface p-5">
          <h2 className="font-display text-lg font-semibold text-ink">Improvement areas</h2>
          <ul className="mt-3 flex flex-col gap-2 text-sm text-ink-soft">
            {report.improvementAreas.map((area) => (
              <li key={area} className="flex gap-2">
                <span aria-hidden className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" />
                {area}
              </li>
            ))}
          </ul>
        </section>
      </div>

      <section className="flex flex-col gap-4">
        <h2 className="font-display text-xl font-semibold text-ink">Answer-by-answer feedback</h2>
        {report.units.map((unit) => (
          <article key={unit.unitNumber} className="rounded-3xl border border-line bg-surface p-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <p className="text-xs font-medium uppercase tracking-wide text-ink-muted">
                Assessment unit {unit.unitNumber}
              </p>
              <p className="rounded-full border border-line bg-raised px-3 py-1 text-xs font-medium text-ink-soft">
                {unit.score.toFixed(2)} / 5
              </p>
            </div>
            <p className="mt-3 text-sm font-medium text-ink">{unit.question}</p>
            <p className="mt-2 whitespace-pre-wrap text-sm text-ink-soft">{unit.candidateResponse}</p>
            <p className="mt-4 text-sm leading-relaxed text-ink-soft">{unit.feedback}</p>
            <div className="mt-4 grid gap-4 lg:grid-cols-2">
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-muted">Strengths</h3>
                {unit.strengths.length > 0 ? (
                  <ul className="mt-2 flex flex-col gap-1 text-sm text-ink-soft">
                    {unit.strengths.map((strength) => <li key={strength}>• {strength}</li>)}
                  </ul>
                ) : (
                  <p className="mt-2 text-sm text-ink-muted">No strengths identified for this answer.</p>
                )}
              </div>
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-muted">Improve</h3>
                <ul className="mt-2 flex flex-col gap-1 text-sm text-ink-soft">
                  {unit.improvementAreas.map((area) => <li key={area}>• {area}</li>)}
                </ul>
              </div>
            </div>
            <div className="mt-5 rounded-2xl border border-line bg-raised/60 p-4">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-muted">
                Recommended answer
              </h3>
              <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-ink-soft">
                {unit.recommendedAnswer}
              </p>
            </div>
            <div className="mt-5 grid gap-3 sm:grid-cols-2">
              {unit.criteria.map((criterion) => (
                <div key={criterion.code} className="rounded-2xl border border-line p-3">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-ink">{criterion.label}</span>
                    <span className="text-ink-muted">{criterion.score}/{criterion.maxScore}</span>
                  </div>
                  <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-line">
                    <div
                      className="h-full rounded-full bg-emerald-400"
                      style={{ width: `${(criterion.score / criterion.maxScore) * 100}%` }}
                    />
                  </div>
                  {criterion.evidence ? (
                    <p className="mt-2 text-xs leading-relaxed text-ink-muted">
                      “{criterion.evidence}”
                    </p>
                  ) : null}
                </div>
              ))}
            </div>
          </article>
        ))}
      </section>
    </div>
  );
}

export function FeedbackReport({
  sessionId,
  initial,
}: {
  sessionId: string;
  initial: EvaluationState;
}) {
  const [state, setState] = useState(initial);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);

  useEffect(() => {
    if (state.status !== "queued" && state.status !== "processing") return;
    let active = true;
    let timer: ReturnType<typeof setInterval> | null = null;
    const poll = async () => {
      try {
        const response = await fetch(`/api/v1/interviews/${encodeURIComponent(sessionId)}/evaluation`, {
          cache: "no-store",
        });
        if (!response.ok || !active) return;
        const next = (await response.json()) as EvaluationState;
        if (active) setState(next);
      } catch {
        // Keep the current state; the next poll retries.
      }
    };
    const initialTimer = setTimeout(() => void poll(), 800);
    timer = setInterval(() => void poll(), 3000);
    return () => {
      active = false;
      clearTimeout(initialTimer);
      if (timer) clearInterval(timer);
    };
  }, [sessionId, state.status]);

  async function retry() {
    setRetrying(true);
    setRetryError(null);
    try {
      const response = await fetch(`/api/v1/interviews/${encodeURIComponent(sessionId)}/evaluation/retry`, {
        method: "POST",
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        setRetryError(payload?.error?.message ?? "Feedback could not be retried. Try again.");
        return;
      }
      setState({ status: "queued", errorCode: null, retryable: false, report: null, updatedAt: null });
    } catch {
      setRetryError("Feedback could not be retried. Check your connection and try again.");
    } finally {
      setRetrying(false);
    }
  }

  if (state.report) return <Report report={state.report} />;
  return (
    <StatusNote
      state={state}
      retryError={retryError}
      onRetry={() => {
        if (!retrying) void retry();
      }}
    />
  );
}
