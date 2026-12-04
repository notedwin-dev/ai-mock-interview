import Link from "next/link";
import { listPublicProfilesPage } from "@/lib/profile/service";

export const instant = false;

/**
 * Recruiter discovery (FR-RECRUITER-002): alphabetical-by-recency list of
 * candidates who explicitly published their profile. Private profiles are
 * absent by construction; the service enforces the allowlist.
 */
export default async function RecruiterDiscoveryPage({
  searchParams,
}: PageProps<"/recruiter">) {
  const params = await searchParams;
  const rawQuery = params["q"];
  const query = typeof rawQuery === "string" ? rawQuery : undefined;
  const rawPage = params["page"];
  const requestedPage = Number(typeof rawPage === "string" ? rawPage : "1");
  const { profiles, page, totalPages } = await listPublicProfilesPage({
    query,
    page: Number.isFinite(requestedPage) ? requestedPage : 1,
  });
  const pageHref = (target: number) => {
    const search = new URLSearchParams();
    if (query) search.set("q", query);
    search.set("page", String(target));
    return `/recruiter?${search.toString()}`;
  };

  return (
    <main className="mx-auto w-full max-w-4xl flex-1 px-6 py-8 lg:py-12">
      <h1 className="page-title">Discover candidates</h1>
      <p className="mt-1 text-sm text-ink-muted">
        Only candidates who chose to publish their profile appear here. Resumes
        are available only when the candidate shared them with recruiters.
      </p>

      <form method="get" className="mt-6 flex flex-wrap items-center gap-3">
        <label htmlFor="recruiter-search" className="sr-only">
          Search public profiles
        </label>
        <input
          id="recruiter-search"
          name="q"
          type="search"
          defaultValue={query ?? ""}
          placeholder="Search by name or headline"
          className="field h-10 w-full max-w-sm"
        />
        <button
          type="submit"
          className="inline-flex h-10 cursor-pointer items-center rounded-full bg-emerald-400 px-5 text-sm font-semibold text-emerald-950 outline-none transition-all hover:bg-emerald-300 focus-visible:ring-2 focus-visible:ring-emerald-400"
        >
          Search
        </button>
      </form>

      {profiles.length === 0 ? (
        <p className="mt-10 rounded-2xl border border-line bg-surface p-6 text-sm text-ink-muted">
          No public profiles match this search yet.
        </p>
      ) : (
        <ul className="mt-8 grid gap-4 sm:grid-cols-2">
          {profiles.map((profile) => (
            <li key={profile.userId}>
              <Link
                href={`/recruiter/${profile.userId}`}
                prefetch={false}
                className="block h-full rounded-2xl border border-line bg-surface p-6 outline-none transition-colors hover:border-emerald-400/60 focus-visible:ring-2 focus-visible:ring-emerald-400"
              >
                <p className="font-display text-lg font-semibold tracking-tight text-ink">
                  {profile.displayName}
                </p>
                <p className="mt-1 text-sm text-ink-muted">
                  {profile.headline ?? "No headline"}
                </p>
                {profile.skills.length > 0 ? (
                  <p className="mt-3 line-clamp-2 text-xs text-ink-soft">
                    {profile.skills.slice(0, 6).join(" · ")}
                  </p>
                ) : null}
              </Link>
            </li>
          ))}
        </ul>
      )}

      {totalPages > 1 ? (
        <nav
          aria-label="Discovery pages"
          className="mt-8 flex flex-wrap items-center justify-between gap-3 text-sm"
        >
          {page > 1 ? (
            <Link
              href={pageHref(page - 1)}
              prefetch={false}
              className="inline-flex h-9 items-center rounded-full border border-line px-4 text-ink outline-none transition-colors hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-emerald-400"
            >
              Previous
            </Link>
          ) : (
            <span aria-hidden="true" />
          )}
          <span className="text-ink-muted">
            Page {page} of {totalPages}
          </span>
          {page < totalPages ? (
            <Link
              href={pageHref(page + 1)}
              prefetch={false}
              className="inline-flex h-9 items-center rounded-full border border-line px-4 text-ink outline-none transition-colors hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-emerald-400"
            >
              Next
            </Link>
          ) : (
            <span aria-hidden="true" />
          )}
        </nav>
      ) : null}
    </main>
  );
}
