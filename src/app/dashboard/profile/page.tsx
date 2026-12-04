import { Suspense } from "react";
import Link from "next/link";
import { requireAccount } from "@/lib/auth/guard";
import { ProfileManager } from "@/components/dashboard/ProfileManager";
import { getOwnProfile, listOwnResumes } from "@/lib/profile/service";

export const instant = false;

async function ProfileContent() {
  const { account } = await requireAccount({ role: "candidate" });
  const [profile, resumes] = await Promise.all([
    getOwnProfile(account.userId),
    listOwnResumes(account.userId),
  ]);

  return (
    <ProfileManager
      email={account.email}
      initialProfile={profile}
      initialResumes={resumes}
    />
  );
}

export default function ProfilePage() {
  return (
    <main className="mx-auto w-full max-w-4xl flex-1 px-6 py-8 lg:py-12">
      <Link href="/dashboard" className="back-link">
        ← Back to dashboard
      </Link>
      <h1 className="page-title">Profile</h1>
      <p className="mt-1 text-sm text-ink-muted">
        Manage your candidate profile, visibility and shared resumes.
      </p>
      <Suspense fallback={<p className="mt-1 text-sm text-ink-muted">Loading…</p>}>
        <ProfileContent />
      </Suspense>
      <section className="mt-8 rounded-2xl border border-line bg-surface p-6">
        <h2 className="font-display text-lg font-semibold tracking-tight text-ink">
          AI configuration
        </h2>
        <p className="mt-2 max-w-xl text-sm leading-relaxed text-ink-muted">
          Providers, credentials, models and capability readiness live on the
          configuration page.
        </p>
        <div className="mt-4">
          <Link
            href="/dashboard/configuration"
            className="inline-flex h-10 cursor-pointer items-center rounded-full bg-emerald-400 px-5 text-sm font-semibold text-emerald-950 outline-none transition-all hover:bg-emerald-300 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-emerald-400"
          >
            Open AI configuration
          </Link>
        </div>
      </section>
    </main>
  );
}
