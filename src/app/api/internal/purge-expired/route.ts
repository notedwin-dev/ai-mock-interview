import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { purgeExpiredAccounts } from "@/lib/account/service";
import { purgeExpiredRecordings } from "@/lib/interview/recordings";

/**
 * Scheduled account-deletion sweep (FR-AUTH-009, ADR-0004).
 *
 * Invoked by Vercel Cron, which sends `Authorization: Bearer $CRON_SECRET`
 * when that environment variable exists. The endpoint is intentionally outside
 * `/api/v1` because no signed-in account authorises it.
 *
 * Fails closed: without CRON_SECRET the endpoint answers 503 instead of
 * running unauthenticated, so a missing environment variable cannot be used to
 * trigger mass deletion.
 */

type AuthorizationState = "ok" | "unauthorized" | "unconfigured";

function authorizationState(request: Request): AuthorizationState {
  const secret = process.env["CRON_SECRET"]?.trim();
  if (!secret) return "unconfigured";

  const provided = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  if (provided.length !== expected.length) return "unauthorized";
  return timingSafeEqual(provided, expected) ? "ok" : "unauthorized";
}

/**
 * A single request drains whole batches until the backlog is empty, a batch
 * fails to fill, or the time budget is spent. One daily cron run at 50 rows
 * would otherwise fall permanently behind a steady expiry rate.
 */
const RECORDING_BATCH = 50;
const MAX_RECORDING_BATCHES = 20;
const RECORDING_DRAIN_BUDGET_MS = 45_000;

async function drainExpiredRecordings(): Promise<number> {
  const startedAt = Date.now();
  let purged = 0;
  for (let round = 0; round < MAX_RECORDING_BATCHES; round += 1) {
    const batch = await purgeExpiredRecordings(RECORDING_BATCH);
    purged += batch.purged;
    if (batch.purged < RECORDING_BATCH) break;
    if (Date.now() - startedAt >= RECORDING_DRAIN_BUDGET_MS) break;
  }
  return purged;
}

async function handle(request: Request): Promise<NextResponse> {
  const state = authorizationState(request);
  if (state === "unconfigured") {
    return NextResponse.json(
      { error: { code: "cron_not_configured" } },
      { status: 503 },
    );
  }
  if (state === "unauthorized") {
    return NextResponse.json({ error: { code: "unauthorized" } }, { status: 401 });
  }

  try {
    const [accounts, recordingsPurged] = await Promise.all([
      purgeExpiredAccounts(),
      drainExpiredRecordings(),
    ]);
    return NextResponse.json(
      { ...accounts, recordingsPurged },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return NextResponse.json(
      { error: { code: "internal_error" } },
      { status: 500 },
    );
  }
}

// Vercel Cron issues GET; POST is kept for manual/GitHub Actions triggering.
export const GET = handle;
export const POST = handle;
