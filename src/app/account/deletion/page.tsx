import Link from "next/link";
import { requireAccount } from "@/lib/auth/guard";
import { getAccountDeletionState, purgeExpiredAccount } from "@/lib/account/service";
import { AccountDeletionPanel } from "@/components/account/AccountDeletionPanel";
import { redirect } from "next/navigation";

export const instant = false;

export default async function AccountDeletionPage() {
  const { account } = await requireAccount({ allowPendingDeletion: true });

  let purged = false;
  try {
    purged = await purgeExpiredAccount(account.userId);
  } catch {
    // A retryable storage failure must not replace the deletion state with an
    // error page: the account is still pending and the next sweep (or the next
    // visit) retries the purge, while the user can still export data.
    console.error("account deletion page: purge attempt failed");
  }
  if (purged) {
    redirect("/signin");
  }

  const deletion = await getAccountDeletionState(account.userId);
  if (!deletion) redirect("/signin");

  return (
    <main className="mx-auto w-full max-w-3xl flex-1 px-6 py-8 lg:py-12">
      <Link href={deletion.status === "pending_deletion" ? "/signin" : "/dashboard/profile"} className="back-link">
        ← {deletion.status === "pending_deletion" ? "Back to sign in" : "Back to profile"}
      </Link>
      <h1 className="page-title">Account and data</h1>
      <p className="mt-1 text-sm text-ink-muted">
        Export your data or manage the account deletion grace period.
      </p>
      <AccountDeletionPanel email={account.email} initialDeletion={deletion} />
    </main>
  );
}
