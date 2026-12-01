import { Suspense } from "react";
import Link from "next/link";
import { requireAccount } from "@/lib/auth/guard";
import {
  getActiveRuntimeMode,
  listProviderConfigurations,
  type ProviderConfigSummary,
  type RuntimeMode,
} from "@/lib/providers/config";
import { ProviderConfigurator } from "@/components/dashboard/ProviderConfigurator";

// Opt out of instant-navigation validation so this segment is allowed to
// block on the server while the auth guard (connection()-based) resolves —
// the documented auth migration pattern (instant.md "Disabling instant";
// authentication-with-cache-components.md "Migrating an existing app").
// Sibling navigation under the dashboard layout is still validated, so each
// page states its own opt-out.
export const instant = false;

/**
 * AI configuration page: the dedicated configuration experience for the two
 * interview runtime options — pre-configured realtime agents and the custom
 * speech-recognition, interviewer, speech-output and scorer providers. Keys
 * are stored encrypted and never shown again; the server page only loads
 * credential-free summaries, and every mutation and probe goes through
 * /api/v1/providers/configurations.
 *
 * The dynamic account + data access sits inside a Suspense boundary (this
 * Next.js version streams dynamic routes; same pattern as the dashboard).
 */

async function ConfigurationContent() {
  const { account } = await requireAccount({ role: "candidate" });

  let configurations: ProviderConfigSummary[] = [];
  let activeMode: RuntimeMode | null = null;
  let loadFailed = false;
  try {
    [configurations, activeMode] = await Promise.all([
      listProviderConfigurations(account.userId),
      getActiveRuntimeMode(account.userId),
    ]);
  } catch {
    loadFailed = true;
  }

  return loadFailed ? (
    <p className="mt-6 rounded-2xl border border-dashed border-line bg-surface/50 p-6 text-sm text-ink-muted">
      Configurations could not be loaded. Try again in a moment.
    </p>
  ) : (
    <ProviderConfigurator
      initialConfigurations={configurations}
      initialActiveMode={activeMode}
    />
  );
}

export default function ConfigurationPage() {
  return (
    <main className="mx-auto w-full max-w-4xl flex-1 px-6 py-8 lg:py-12">
      <Link
        href="/dashboard"
        className="back-link"
      >
        ← Back to dashboard
      </Link>
      <h1 className="page-title">
        AI configuration
      </h1>
      <p className="page-lede">
        Choose how your interviews run: a pre-configured realtime agent that
        handles voice, understanding and speech natively — or a custom pipeline
        where you pick the provider, API key and exact model for each
        capability yourself. Keys are stored encrypted and never shown again
        after saving.
      </p>
      <div className="mt-6">
        <Suspense fallback={<p className="text-sm text-ink-muted">Loading…</p>}>
          <ConfigurationContent />
        </Suspense>
      </div>
    </main>
  );
}
