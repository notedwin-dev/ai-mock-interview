import { redirect } from "next/navigation";
import { requireAccount } from "@/lib/auth/guard";

export const instant = false;

/**
 * Post-auth landing: send each role to the surface it owns. Keeps sign-in and
 * registration redirects role-agnostic while the authoritative role is read
 * from the database by the guard.
 */
export default async function StartPage() {
  const { account } = await requireAccount();
  if (account.accountRole === "candidate") redirect("/dashboard");
  if (account.accountRole === "recruiter") redirect("/recruiter");
  redirect("/");
}
