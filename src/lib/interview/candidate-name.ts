import { db } from "@/lib/db";

/**
 * The name both planner pipelines greet the candidate with. The realtime
 * worker receives it in dispatch metadata; the composed planner resolves the
 * same value here so the two pipelines cannot drift.
 */
export async function candidateDisplayName(userId: string): Promise<string> {
  const account = await db.userAccount.findUnique({
    where: { userId },
    select: {
      email: true,
      candidateProfile: { select: { displayName: true } },
    },
  });
  return account?.candidateProfile?.displayName || account?.email.split("@")[0] || "there";
}
