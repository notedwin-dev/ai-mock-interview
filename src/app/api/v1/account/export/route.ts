import { requireApiAccount } from "@/lib/auth/guard";
import { errorResponse, jsonError } from "@/lib/api/respond";
import { exportAccountData } from "@/lib/account/service";

export async function GET(): Promise<Response> {
  const account = await requireApiAccount({ allowPendingDeletion: true });
  if (!account) return jsonError(401, "unauthenticated", "Sign in first.");
  try {
    const data = await exportAccountData(account.account.userId);
    return new Response(
      JSON.stringify(
        data,
        (_key, value) => (typeof value === "bigint" ? value.toString() : value),
        2,
      ),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="aimis-account-export-${new Date()
            .toISOString()
            .slice(0, 10)}.json"`,
          "Cache-Control": "no-store",
        },
      },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
