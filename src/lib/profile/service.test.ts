import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  candidateProfile: { count: vi.fn(), findMany: vi.fn(), findUnique: vi.fn() },
  candidateResume: { findFirst: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db }));

import { getPublicProfileDetail, getSharedResumeForRecruiter, listPublicProfilesPage } from "./service";

const userId = "33333333-3333-4333-8333-333333333333";
const resumeId = "44444444-4444-4444-8444-444444444444";
const timestamp = new Date("2026-11-30T12:00:00Z");
const profile = {
  userId,
  displayName: "Jamie",
  headline: "Backend engineer",
  professionalSummary: "Private summary",
  targetRole: "Private target role",
  skillsJson: ["TypeScript"],
  educationJson: [],
  experienceJson: [],
  portfolioLinksJson: [],
  visibility: "public",
  user: { accountStatus: "active" },
  updatedAt: timestamp,
};
const resume = {
  resumeId,
  originalFileName: "cv.pdf",
  mimeType: "application/pdf",
  fileSizeBytes: 123n,
  storageKey: "resumes/private-key",
  isSharedWithRecruiters: true,
  sharingConsentedAt: timestamp,
  sharingConsentVersion: "v1",
  sharingRevokedAt: null,
};

beforeEach(() => vi.resetAllMocks());

describe("paginated recruiter discovery", () => {
  it("fetches the last available page using the same public search for the count and results", async () => {
    db.candidateProfile.count.mockResolvedValue(51);
    db.candidateProfile.findMany.mockResolvedValue([profile]);
    const query = "x".repeat(100);
    const where = {
      visibility: "public",
      user: { accountStatus: "active" },
      OR: [
        { displayName: { contains: query, mode: "insensitive" } },
        { headline: { contains: query, mode: "insensitive" } },
      ],
    };

    const page = await listPublicProfilesPage({ page: 99, pageSize: 100, query: `  ${query}extra  ` });

    expect(page).toEqual({
      total: 51,
      totalPages: 2,
      page: 2,
      profiles: [{
        userId,
        displayName: "Jamie",
        headline: "Backend engineer",
        skills: ["TypeScript"],
        education: [],
        experience: [],
        portfolioLinks: [],
      }],
    });
    expect(db.candidateProfile.count).toHaveBeenCalledWith({ where });
    expect(db.candidateProfile.findMany).toHaveBeenCalledWith({
      where,
      skip: 50,
      take: 50,
      orderBy: [{ updatedAt: "desc" }, { userId: "asc" }],
    });
  });

  it.each([0.5, -1, Number.NaN, 5])("returns page one for an empty result at page %s", async (page) => {
    db.candidateProfile.count.mockResolvedValue(0);
    db.candidateProfile.findMany.mockResolvedValue([]);

    await expect(listPublicProfilesPage({ page, pageSize: 0, query: "   " })).resolves.toEqual({
      profiles: [], total: 0, page: 1, totalPages: 1,
    });
    expect(db.candidateProfile.findMany).toHaveBeenCalledWith(expect.objectContaining({
      skip: 0,
      take: 1,
      where: { visibility: "public", user: { accountStatus: "active" } },
    }));
  });
});

describe("recruiter resume consent", () => {
  it.each([
    { sharingConsentedAt: null },
    { sharingConsentVersion: null },
    { sharingRevokedAt: timestamp },
    { isSharedWithRecruiters: false },
  ])("fails closed on incomplete or revoked consent (%j)", async (override) => {
    const ineligibleResume = { ...resume, ...override };
    db.candidateProfile.findUnique.mockResolvedValue({ ...profile, resumes: [ineligibleResume] });
    db.candidateResume.findFirst.mockResolvedValue(ineligibleResume);

    expect((await getPublicProfileDetail(userId))?.sharedResumes).toEqual([]);
    await expect(getSharedResumeForRecruiter(userId, resumeId)).resolves.toBeNull();
  });

  it("exposes only public resume metadata in profile detail and scopes download to that profile", async () => {
    db.candidateProfile.findUnique.mockResolvedValue({ ...profile, resumes: [resume] });
    db.candidateResume.findFirst.mockResolvedValue(resume);

    expect((await getPublicProfileDetail(userId))?.sharedResumes).toEqual([{
      resumeId,
      originalFileName: "cv.pdf",
      mimeType: "application/pdf",
      fileSizeBytes: 123,
      sharedAt: timestamp.toISOString(),
    }]);
    await expect(getSharedResumeForRecruiter(userId, resumeId)).resolves.toEqual({
      storageKey: resume.storageKey,
      mimeType: resume.mimeType,
      originalFileName: resume.originalFileName,
    });
    expect(db.candidateResume.findFirst).toHaveBeenCalledWith({
      where: {
        resumeId,
        profileUserId: userId,
        isSharedWithRecruiters: true,
        sharingRevokedAt: null,
        profile: { visibility: "public", user: { accountStatus: "active" } },
      },
    });
  });
});
