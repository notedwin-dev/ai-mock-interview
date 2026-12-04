import { requireApiAccount } from "@/lib/auth/guard";
import { errorResponse, jsonError } from "@/lib/api/respond";
import {
  cancelAccountDeletion,
  getAccountDeletionState,
  requestAccountDeletion,
} from "@/lib/account/service";

export async function GET(): Promise<Response> {
  const account = await requireApiAccount({ allowPendingDeletion: true });
  if (!account) return jsonError(401, "unauthenticated", "Sign in first.");
  try {
    const state = await getAccountDeletionState(account.account.userId);
    if (!state) return jsonError(404, "not_found", "Account not found.");
    return Response.json({ deletion: state });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(): Promise<Response> {
  // A retried request must be able to read its own pending state instead of
  // being rejected as unauthenticated (lost response after a successful POST).
  const account = await requireApiAccount({ allowPendingDeletion: true });
  if (!account) return jsonError(401, "unauthenticated", "Sign in first.");
  try {
    return Response.json({
      deletion: await requestAccountDeletion(account.account.userId),
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(): Promise<Response> {
  const account = await requireApiAccount({ allowPendingDeletion: true });
  if (!account) return jsonError(401, "unauthenticated", "Sign in first.");
  try {
    return Response.json({
      deletion: await cancelAccountDeletion(account.account.userId),
    });
  } catch (error) {
    return errorResponse(error);
  }
}
