import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { getPublicProfileDetail } from "@/lib/profile/service";

export const instant = false;

/**
 * Recruiter profile view (FR-RECRUITER-003): allowlisted fields only, plus
 * resumes the candidate explicitly shared. A profile that stops being public
 * (or whose owner starts deletion) is a 404 here, matching the API. Only a
 * malformed id is treated as missing; an unexpected database failure must
 * surface as an error instead of masquerading as a deleted profile.
 */
export default async function RecruiterProfilePage({
  params,
}: PageProps<"/recruiter/[userId]">) {
  const { userId } = await params;
  if (!z.uuid().safeParse(userId).success) notFound();
  const profile = await getPublicProfileDetail(userId);
  if (!profile) notFound();

  return (
    <main className="mx-auto w-full max-w-4xl flex-1 px-6 py-8 lg:py-12">
      <Link href="/recruiter" className="back-link">
        ← Back to discovery
      </Link>
      <h1 className="page-title">{profile.displayName}</h1>
      <p className="mt-1 text-sm text-ink-muted">
        {profile.headline ?? "No headline provided."}
      </p>

      {profile.skills.length > 0 ? (
        <section className="mt-8 rounded-2xl border border-line bg-surface p-6">
          <h2 className="font-display text-lg font-semibold tracking-tight text-ink">
            Skills
          </h2>
          <ul className="mt-3 flex flex-wrap gap-2">
            {profile.skills.map((skill) => (
              <li
                key={skill}
                className="rounded-full border border-line bg-raised px-3 py-1 text-xs text-ink-soft"
              >
                {skill}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {profile.experience.length > 0 ? (
        <section className="mt-4 rounded-2xl border border-line bg-surface p-6">
          <h2 className="font-display text-lg font-semibold tracking-tight text-ink">
            Experience
          </h2>
          <ul className="mt-3 flex flex-col gap-4">
            {profile.experience.map((entry, index) => (
              <li key={`${entry.organisation}-${index}`} className="text-sm">
                <p className="font-semibold text-ink">
                  {entry.role} · {entry.organisation}
                </p>
                {entry.period ? (
                  <p className="text-xs text-ink-muted">{entry.period}</p>
                ) : null}
                {entry.summary ? (
                  <p className="mt-1 text-ink-soft">{entry.summary}</p>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {profile.education.length > 0 ? (
        <section className="mt-4 rounded-2xl border border-line bg-surface p-6">
          <h2 className="font-display text-lg font-semibold tracking-tight text-ink">
            Education
          </h2>
          <ul className="mt-3 flex flex-col gap-3">
            {profile.education.map((entry, index) => (
              <li key={`${entry.institution}-${index}`} className="text-sm">
                <p className="font-semibold text-ink">{entry.qualification}</p>
                <p className="text-ink-soft">
                  {entry.institution}
                  {entry.period ? ` · ${entry.period}` : ""}
                </p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {profile.portfolioLinks.length > 0 ? (
        <section className="mt-4 rounded-2xl border border-line bg-surface p-6">
          <h2 className="font-display text-lg font-semibold tracking-tight text-ink">
            Links
          </h2>
          <ul className="mt-3 flex flex-col gap-2">
            {profile.portfolioLinks.map((link) => (
              <li key={link}>
                <a
                  href={link}
                  rel="noreferrer noopener"
                  target="_blank"
                  className="break-all text-sm text-emerald-300 underline-offset-4 hover:underline"
                >
                  {link}
                </a>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="mt-4 rounded-2xl border border-line bg-surface p-6">
        <h2 className="font-display text-lg font-semibold tracking-tight text-ink">
          Shared resumes
        </h2>
        {profile.sharedResumes.length === 0 ? (
          <p className="mt-2 text-sm text-ink-muted">
            This candidate has not shared a resume with recruiters.
          </p>
        ) : (
          <ul className="mt-3 flex flex-col gap-3">
            {profile.sharedResumes.map((resume) => (
              <li
                key={resume.resumeId}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-raised/50 px-4 py-3"
              >
                <div>
                  <p className="text-sm font-semibold text-ink">
                    {resume.originalFileName}
                  </p>
                  <p className="text-xs text-ink-muted">
                    Shared {new Date(resume.sharedAt).toLocaleDateString()} ·{" "}
                    {Math.max(1, Math.round(resume.fileSizeBytes / 1024))} KB
                  </p>
                </div>
                <a
                  href={`/api/v1/recruiter/profiles/${userId}/resumes/${resume.resumeId}`}
                  className="inline-flex h-9 items-center rounded-full border border-line px-4 text-sm text-ink outline-none transition-colors hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-emerald-400"
                >
                  Download
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
