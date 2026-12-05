import Link from "next/link";
import { requireAccount } from "@/lib/auth/guard";
import { getActiveRuntimeMode, listProviderConfigurations } from "@/lib/providers/config";
import { plannerRuntimeMode, selectRuntime } from "@/lib/interview/runtime";
import { PlannerRoom } from "@/components/interview/PlannerRoom";

// Auth uses connection(); keep this per-request so the Suspense stream settles.
export const instant = false;

/** Voice-first interview generation on the active runtime. */
export default async function GeneratePage() {
  const { account } = await requireAccount({ role: "candidate" });
  const activeMode = await getActiveRuntimeMode(account.userId);
  // Custom mode composes the caller's speech, interviewer and voice providers;
  // realtime mode keeps the LiveKit + Gemini Live room below. Both launch gates
  // use selectRuntime().ready — all three custom capabilities must be validated.
  const runtime = selectRuntime(
    await listProviderConfigurations(account.userId),
    activeMode,
  );

  if (!runtime.ready) {
    return (
      <main className="mx-auto w-full max-w-3xl flex-1 px-6 py-8 lg:py-12">
        <Link href="/dashboard" className="text-sm text-ink-soft hover:text-ink">← Back to dashboard</Link>
        <h1 className="mt-4 font-display text-2xl font-semibold text-ink">Interview generation</h1>
        <p className="mt-3 text-sm text-ink-muted">
          {activeMode === "custom" || runtime.mode === "custom"
            ? "Configure and validate all three capabilities — speech recognition, AI interviewer and voice output — in AI configuration before starting interview generation."
            : "Set up a validated realtime agent in AI configuration first — interview generation needs a working connection before it can create your interview."}
        </p>
      </main>
    );
  }

  // Branch on the RESOLVED runtime, not the raw account column: a legacy
  // account with activeRuntimeMode = null and validated custom rows resolves to
  // custom, and must get the composed planner regardless of the stored value.
  const plannerMode = plannerRuntimeMode(runtime.mode);
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-6 lg:px-8">
      <PlannerRoom mode={plannerMode} />
    </main>
  );
}
