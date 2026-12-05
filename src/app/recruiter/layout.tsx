import Link from "next/link";
import { requireAccount } from "@/lib/auth/guard";
import { signOutAction } from "@/lib/auth/actions";
import { BrandMark } from "@/components/BrandMark";

export const instant = false;

/**
 * Recruiter shell (FR-RECRUITER-001): recruiter-only at the server boundary,
 * with its own navigation because the candidate dashboard is candidate-only.
 */
export default async function RecruiterLayout({
  children,
}: LayoutProps<"/recruiter">) {
  const { account } = await requireAccount({ role: "recruiter" });

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="sticky top-0 z-20 border-b border-line bg-app/80 backdrop-blur">
        <div className="mx-auto flex w-full max-w-[80rem] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 md:h-16 md:flex-nowrap md:px-6 md:py-0 lg:px-10">
          <BrandMark href="/recruiter" />
          <nav aria-label="Primary" className="flex items-center gap-1">
            <Link
              href="/recruiter"
              prefetch={false}
              className="rounded-full bg-raised px-3.5 py-1.5 text-sm font-medium text-ink outline-none transition-colors hover:bg-raised/60 focus-visible:ring-2 focus-visible:ring-emerald-400"
            >
              Discover
            </Link>
          </nav>
          <div className="ml-auto flex items-center gap-3">
            <span className="hidden max-w-52 truncate text-sm text-ink-muted md:block">
              {account.email}
            </span>
            <form action={signOutAction}>
              <button
                type="submit"
                className="cursor-pointer rounded-full px-2 py-1.5 text-sm font-medium text-ink-soft outline-none transition-colors hover:text-ink focus-visible:ring-2 focus-visible:ring-emerald-400"
              >
                Sign out
              </button>
            </form>
          </div>
        </div>
      </header>
      <div className="flex flex-1 flex-col">{children}</div>
    </div>
  );
}
