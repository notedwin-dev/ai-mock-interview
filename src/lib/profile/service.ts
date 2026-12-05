import { z } from "zod";
import type { CandidateProfile, CandidateResume, Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { resolveConsentWrite, type ConsentAction, type ConsentState } from "./consent";
import { toPublicProjection, type ProfileSummary, type PublicProfileProjection } from "./projection";
import {
  CONSENT_VERSION_PATTERN,
  profileInputSchema,
  profileVisibilitySchema,
  type ProfileInput,
  type ProfileVisibility,
} from "./validation";

/**
 * Candidate profile + resume consent service (approved component → module
 * home, docs/ARCHITECTURE.md §3). Profile rows are created on first save and
 * are private by default (FR-PROFILE-002). The public projection is the
 * single allowlist point for recruiter access (FR-PROFILE-003): everything
 * not listed there stays private, and this module is the only place that
 * builds it.
 *
 * Resume functions are storage-agnostic: they own consent state and metadata
 * only. File bytes go through src/lib/storage (slice 3b); deleting a row
 * returns the storage key so the caller can remove the file idempotently.
 */

export type ProfileErrorCode =
  | "not_found"
  | "invalid_input"
  | "profile_required";

export class ProfileError extends Error {
  readonly code: ProfileErrorCode;

  constructor(code: ProfileErrorCode, message: string) {
    super(message);
    this.name = "ProfileError";
    this.code = code;
  }
}

/** The candidate's own complete view (private fields included). */
export type { ProfileSummary, PublicProfileProjection } from "./projection";

function toSummary(row: CandidateProfile): ProfileSummary {
  return {
    displayName: row.displayName,
    headline: row.headline,
    professionalSummary: row.professionalSummary,
    targetRole: row.targetRole,
    skills: row.skillsJson as ProfileSummary["skills"],
    education: row.educationJson as ProfileSummary["education"],
    experience: row.experienceJson as ProfileSummary["experience"],
    portfolioLinks: row.portfolioLinksJson as ProfileSummary["portfolioLinks"],
    visibility: row.visibility as ProfileVisibility,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Resume metadata visible to its owner (consent state included). */
export interface ResumeSummary {
  resumeId: string;
  originalFileName: string;
  mimeType: string;
  fileSizeBytes: number;
  isSharedWithRecruiters: boolean;
  sharingConsentedAt: string | null;
  sharingConsentVersion: string | null;
  sharingRevokedAt: string | null;
  createdAt: string;
}

function toResumeSummary(row: CandidateResume): ResumeSummary {
  return {
    resumeId: row.resumeId,
    originalFileName: row.originalFileName,
    mimeType: row.mimeType,
    fileSizeBytes: Number(row.fileSizeBytes),
    isSharedWithRecruiters: row.isSharedWithRecruiters,
    sharingConsentedAt: row.sharingConsentedAt?.toISOString() ?? null,
    sharingConsentVersion: row.sharingConsentVersion,
    sharingRevokedAt: row.sharingRevokedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** The candidate's profile, or null when they have not saved one yet. */
export async function getOwnProfile(userId: string): Promise<ProfileSummary | null> {
  z.uuid().parse(userId);
  const row = await db.candidateProfile.findUnique({ where: { userId } });
  return row ? toSummary(row) : null;
}

/**
 * Creates the profile on first save (private by default) and updates it
 * afterwards; visibility is never changed as a side effect of saving career
 * fields (FR-PROFILE-002 keeps that an explicit action).
 */
export async function saveOwnProfile(userId: string, input: unknown): Promise<ProfileSummary> {
  z.uuid().parse(userId);

  let parsed: ProfileInput;
  try {
    parsed = profileInputSchema.parse(input);
  } catch (error) {
    throw new ProfileError(
      "invalid_input",
      error instanceof Error ? error.message : "Invalid profile input.",
    );
  }

  const data = {
    displayName: parsed.displayName,
    // PUT replaces the profile: clearing an optional field must clear it
    // rather than leave the previous value behind (undefined is a no-op for
    // Prisma updates).
    headline: parsed.headline ?? null,
    professionalSummary: parsed.professionalSummary ?? null,
    targetRole: parsed.targetRole ?? null,
    // The zod contract guarantees JSON-serialisable payloads; the boundary
    // cast satisfies Prisma's InputJsonValue typing without loosening
    // runtime validation.
    skillsJson: parsed.skills as unknown as Prisma.InputJsonValue,
    educationJson: parsed.education as unknown as Prisma.InputJsonValue,
    experienceJson: parsed.experience as unknown as Prisma.InputJsonValue,
    portfolioLinksJson: parsed.portfolioLinks as unknown as Prisma.InputJsonValue,
  };

  const row = await db.candidateProfile.upsert({
    where: { userId },
    create: { userId, ...data },
    update: data,
  });
  return toSummary(row);
}

/**
 * Explicit publish/hide action (FR-PROFILE-002). The profile must exist:
 * there is nothing to publish before the first save.
 */
export async function setProfileVisibility(
  userId: string,
  visibility: unknown,
): Promise<ProfileSummary> {
  z.uuid().parse(userId);
  const parsed = profileVisibilitySchema.safeParse(visibility);
  if (!parsed.success) {
    throw new ProfileError("invalid_input", "Visibility must be 'private' or 'public'.");
  }

  const existing = await db.candidateProfile.findUnique({ where: { userId } });
  if (!existing) {
    throw new ProfileError("not_found", "Save your profile before changing visibility.");
  }

  const row = await db.candidateProfile.update({
    where: { userId },
    data: { visibility: parsed.data },
  });
  return toSummary(row);
}

/**
 * Recruiter-facing projection (FR-PROFILE-003): null when the profile does
 * not exist, is private, or its owner is no longer active (a deletion request
 * removes the profile from discovery during the grace period). Callers must
 * additionally enforce recruiter role at the route boundary.
 */
export async function getPublicProfile(userId: string): Promise<PublicProfileProjection | null> {
  z.uuid().parse(userId);
  const row = await db.candidateProfile.findUnique({
    where: { userId },
    include: { user: { select: { accountStatus: true } } },
  });
  if (!row || row.visibility !== "public" || row.user.accountStatus !== "active") {
    return null;
  }
  return toPublicProjection(toSummary(row));
}

/** One public-discovery card: allowlisted fields plus the profile's public id. */
export interface PublicProfileSummary extends PublicProfileProjection {
  userId: string;
}

/** A resume the owner explicitly shared, as seen by a recruiter. */
export interface SharedResumeSummary {
  resumeId: string;
  originalFileName: string;
  mimeType: string;
  fileSizeBytes: number;
  sharedAt: string;
}

export interface PublicProfileDetail extends PublicProfileProjection {
  sharedResumes: SharedResumeSummary[];
}

const PUBLIC_DISCOVERY_LIMIT = 50;

/**
 * The structural consent invariant, re-checked at read time rather than
 * trusted from the row flag alone (FR-PROFILE-006, FR-RECRUITER-004).
 */
function isResumeShared(row: CandidateResume): boolean {
  return (
    row.isSharedWithRecruiters &&
    row.sharingConsentedAt !== null &&
    row.sharingConsentVersion !== null &&
    row.sharingRevokedAt === null
  );
}

function toSharedResumeSummary(row: CandidateResume): SharedResumeSummary {
  return {
    resumeId: row.resumeId,
    originalFileName: row.originalFileName,
    mimeType: row.mimeType,
    fileSizeBytes: Number(row.fileSizeBytes),
    sharedAt: (row.sharingConsentedAt ?? row.createdAt).toISOString(),
  };
}

/**
 * Recruiter discovery (FR-RECRUITER-002): only profiles explicitly published
 * (`visibility = "public"`) whose owner account is active. Private profiles
 * and accounts in the deletion grace period never enter the result set.
 */
export async function listPublicProfiles(
  input: { query?: string; limit?: number } = {},
): Promise<PublicProfileSummary[]> {
  const { where, limit } = publicProfileQuery(input);
  const rows = await db.candidateProfile.findMany({
    where,
    orderBy: [{ updatedAt: "desc" }, { userId: "asc" }],
    take: limit,
  });
  return rows.map(toPublicProfileSummary);
}

function publicProfileQuery(input: { query?: string; limit?: number }) {
  const query = (input.query ?? "").trim().slice(0, 100);
  const limit = Math.min(Math.max(input.limit ?? 20, 1), PUBLIC_DISCOVERY_LIMIT);
  return {
    limit,
    where: {
      visibility: "public" as const,
      user: { accountStatus: "active" },
      ...(query
        ? {
            OR: [
              { displayName: { contains: query, mode: "insensitive" as const } },
              { headline: { contains: query, mode: "insensitive" as const } },
            ],
          }
        : {}),
    },
  };
}

function toPublicProfileSummary(row: Parameters<typeof toSummary>[0]): PublicProfileSummary {
  return {
    userId: row.userId,
    ...toPublicProjection(toSummary(row)),
  };
}

export interface PublicProfilePage {
  profiles: PublicProfileSummary[];
  total: number;
  page: number;
  totalPages: number;
}

/**
 * Paginated discovery for the recruiter page: the same consent allowlist as
 * `listPublicProfiles`, plus a total so an empty page is never shown instead
 * of the last real page.
 */
export async function listPublicProfilesPage(input: {
  query?: string;
  page?: number;
  pageSize?: number;
}): Promise<PublicProfilePage> {
  const { where, limit } = publicProfileQuery({
    query: input.query,
    limit: input.pageSize ?? 20,
  });
  const total = await db.candidateProfile.count({ where });
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(Math.max(Math.floor(input.page ?? 1) || 1, 1), totalPages);
  const rows = await db.candidateProfile.findMany({
    where,
    orderBy: [{ updatedAt: "desc" }, { userId: "asc" }],
    skip: (page - 1) * limit,
    take: limit,
  });
  return {
    profiles: rows.map(toPublicProfileSummary),
    total,
    page,
    totalPages,
  };
}

/**
 * Recruiter profile detail: the same allowlist as discovery plus the metadata
 * of resumes the candidate explicitly shared. Not-shared or revoked resumes
 * are excluded in the query, so their existence is never revealed.
 */
export async function getPublicProfileDetail(
  userId: string,
): Promise<PublicProfileDetail | null> {
  z.uuid().parse(userId);
  const row = await db.candidateProfile.findUnique({
    where: { userId },
    include: {
      user: { select: { accountStatus: true } },
      resumes: {
        where: { isSharedWithRecruiters: true, sharingRevokedAt: null },
        orderBy: { createdAt: "desc" },
      },
    },
  });
  if (!row || row.visibility !== "public" || row.user.accountStatus !== "active") {
    return null;
  }
  return {
    ...toPublicProjection(toSummary(row)),
    sharedResumes: row.resumes.filter(isResumeShared).map(toSharedResumeSummary),
  };
}

/**
 * Consent-gated recruiter download (FR-RECRUITER-004): the profile must still
 * be public, the owner active and the resume still shared at request time.
 * Revocation takes effect on the next request. Returns null for every
 * non-eligible combination so callers cannot distinguish private from missing.
 */
export async function getSharedResumeForRecruiter(
  profileUserId: string,
  resumeId: string,
): Promise<Pick<CandidateResume, "storageKey" | "mimeType" | "originalFileName"> | null> {
  z.uuid().parse(profileUserId);
  const parsedResumeId = z.uuid().parse(resumeId);
  const row = await db.candidateResume.findFirst({
    where: {
      resumeId: parsedResumeId,
      profileUserId,
      isSharedWithRecruiters: true,
      sharingRevokedAt: null,
      profile: {
        visibility: "public",
        user: { accountStatus: "active" },
      },
    },
  });
  if (!row || !isResumeShared(row)) return null;
  return {
    storageKey: row.storageKey,
    mimeType: row.mimeType,
    originalFileName: row.originalFileName,
  };
}

/** The owner's resume list, newest first. */
export async function listOwnResumes(userId: string): Promise<ResumeSummary[]> {
  z.uuid().parse(userId);
  const rows = await db.candidateResume.findMany({
    where: { profileUserId: userId },
    orderBy: { createdAt: "desc" },
  });
  return rows.map(toResumeSummary);
}

/**
 * Registers a resume upload's metadata with its consent decision
 * (FR-PROFILE-005): sharing is unchecked by default, so consent exists only
 * when the caller explicitly passes it. The storage key is supplied by the
 * storage layer (slice 3b) — this function never sees file bytes.
 */
export async function registerResumeUpload(
  userId: string,
  input: unknown,
): Promise<ResumeSummary> {
  z.uuid().parse(userId);

  const inputSchema = z
    .object({
      originalFileName: z.string().trim().min(1).max(255),
      mimeType: z.string().trim().min(1).max(100),
      fileSizeBytes: z.number().int().positive(),
      storageKey: z.string().trim().min(1).max(500),
      shareWithRecruiters: z.boolean().default(false),
      consentVersion: z.string().optional(),
    })
    .strict();

  let parsed: {
    originalFileName: string;
    mimeType: string;
    fileSizeBytes: number;
    storageKey: string;
    shareWithRecruiters: boolean;
    consentVersion?: string;
  };
  try {
    parsed = inputSchema.parse(input);
  } catch (error) {
    throw new ProfileError(
      "invalid_input",
      error instanceof Error ? error.message : "Invalid resume metadata.",
    );
  }

  if (parsed.shareWithRecruiters && !parsed.consentVersion) {
    throw new ProfileError(
      "invalid_input",
      "Sharing consent requires a consent version.",
    );
  }

  // candidate_resume.profile_user_id is an FK to candidate_profile: a resume
  // belongs to a profile. Surface that as a domain rule instead of leaking
  // the database constraint error.
  const profile = await db.candidateProfile.findUnique({ where: { userId } });
  if (!profile) {
    throw new ProfileError(
      "profile_required",
      "Save your profile before uploading a resume.",
    );
  }

  const now = new Date();
  const row = await db.candidateResume.create({
    data: {
      profileUserId: userId,
      originalFileName: parsed.originalFileName,
      mimeType: parsed.mimeType,
      fileSizeBytes: BigInt(parsed.fileSizeBytes),
      storageKey: parsed.storageKey,
      // Unchecked by default: absent consent keeps the resume private
      // (candidate_resume_consent_chk: shared ⇒ timestamp + version present).
      isSharedWithRecruiters: parsed.shareWithRecruiters,
      sharingConsentedAt: parsed.shareWithRecruiters ? now : null,
      sharingConsentVersion: parsed.shareWithRecruiters ? parsed.consentVersion! : null,
    },
  });
  return toResumeSummary(row);
}

async function loadOwnedResume(userId: string, resumeId: string): Promise<CandidateResume> {
  const parsedId = z.uuid().parse(resumeId);
  const row = await db.candidateResume.findUnique({ where: { resumeId: parsedId } });
  if (!row || row.profileUserId !== userId) {
    // Ownership scoping: foreign resumes look exactly like missing ones.
    throw new ProfileError("not_found", "Resume not found.");
  }
  return row;
}

/**
 * Explicit consent change on one owned resume (FR-PROFILE-006). Revocation
 * takes effect immediately (the row flips to not-shared in this transaction);
 * renewed sharing requires a fresh affirmative grant with a consent version.
 */
export async function updateResumeSharing(
  userId: string,
  resumeId: string,
  action: unknown,
): Promise<ResumeSummary> {
  const row = await loadOwnedResume(userId, resumeId);

  const actionSchema = z.discriminatedUnion("type", [
    z.object({ type: z.literal("grant"), consentVersion: z.string().trim() }),
    z.object({ type: z.literal("revoke") }),
  ]);
  const parsedAction = actionSchema.safeParse(action);
  if (!parsedAction.success) {
    throw new ProfileError("invalid_input", "Consent action must be a grant or a revoke.");
  }
  if (parsedAction.data.type === "grant") {
    if (!CONSENT_VERSION_PATTERN.test(parsedAction.data.consentVersion)) {
      throw new ProfileError("invalid_input", "A valid consent version is required.");
    }
  }

  const current: ConsentState = {
    isSharedWithRecruiters: row.isSharedWithRecruiters,
    sharingConsentedAt: row.sharingConsentedAt,
    sharingConsentVersion: row.sharingConsentVersion,
    sharingRevokedAt: row.sharingRevokedAt,
  };
  const write = resolveConsentWrite(
    current,
    parsedAction.data as ConsentAction,
    new Date(),
  );
  if (Object.keys(write).length === 0) {
    return toResumeSummary(row); // idempotent revoke on an already-private resume
  }

  const updated = await db.candidateResume.update({
    where: { resumeId: row.resumeId },
    data: write,
  });
  return toResumeSummary(updated);
}

/**
 * Download metadata for an owned resume (any consent state — the candidate
 * may always retrieve their own file); the caller reads bytes through the
 * storage layer with the returned key.
 */
export async function getOwnResumeForDownload(
  userId: string,
  resumeId: string,
): Promise<Pick<CandidateResume, "storageKey" | "mimeType" | "originalFileName">> {
  const row = await loadOwnedResume(userId, resumeId);
  return {
    storageKey: row.storageKey,
    mimeType: row.mimeType,
    originalFileName: row.originalFileName,
  };
}

/**
 * Deletes an owned resume row and returns its storage key so the caller can
 * remove the stored file idempotently (slice 3b wires the storage call).
 */
export async function deleteOwnResume(
  userId: string,
  resumeId: string,
): Promise<{ storageKey: string }> {
  const row = await loadOwnedResume(userId, resumeId);
  await db.candidateResume.delete({ where: { resumeId: row.resumeId } });
  return { storageKey: row.storageKey };
}
