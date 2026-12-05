import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireApiAccount: vi.fn(),
  listPublicProfiles: vi.fn(),
  getPublicProfileDetail: vi.fn(),
  getSharedResumeForRecruiter: vi.fn(),
  getObject: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/auth/guard", () => ({ requireApiAccount: mocks.requireApiAccount }));
vi.mock("@/lib/profile/service", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/profile/service")>(),
  listPublicProfiles: mocks.listPublicProfiles,
  getPublicProfileDetail: mocks.getPublicProfileDetail,
  getSharedResumeForRecruiter: mocks.getSharedResumeForRecruiter,
}));
vi.mock("@/lib/storage", () => ({
  getObjectStore: () => ({ getObject: mocks.getObject }),
}));

import { GET as list } from "./route";
import { GET as detail } from "./[userId]/route";
import { GET as download } from "./[userId]/resumes/[resumeId]/route";

const userId = "33333333-3333-4333-8333-333333333333";
const resumeId = "44444444-4444-4444-8444-444444444444";
const url = "http://localhost/api/v1/recruiter/profiles";
const getDetail = () =>
  detail(new Request(`${url}/${userId}`), { params: Promise.resolve({ userId }) });
const getResume = () =>
  download(new Request(`${url}/${userId}/resumes/${resumeId}`), {
    params: Promise.resolve({ userId, resumeId }),
  });

describe("recruiter profile API", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.requireApiAccount.mockResolvedValue({ account: { accountRole: "recruiter" } });
  });

  it.each([
    { endpoint: "list", get: () => list(new Request(url)), lookup: mocks.listPublicProfiles },
    { endpoint: "detail", get: getDetail, lookup: mocks.getPublicProfileDetail },
    { endpoint: "download", get: getResume, lookup: mocks.getSharedResumeForRecruiter },
  ])("requires a recruiter for $endpoint before looking up data", async ({ get, lookup }) => {
    mocks.requireApiAccount.mockResolvedValue(null);

    const response = await get();

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "unauthenticated" } });
    expect(mocks.requireApiAccount).toHaveBeenCalledWith({ role: "recruiter" });
    expect(lookup).not.toHaveBeenCalled();
    expect(mocks.getObject).not.toHaveBeenCalled();
  });

  it.each([
    ["?q=Platform+Engineer&limit=5", { query: "Platform Engineer", limit: 5 }],
    ["?limit=unknown", { query: undefined, limit: undefined }],
    ["", { query: undefined, limit: undefined }],
  ])("passes discovery parameters and keeps an array response for %s", async (query, options) => {
    const profiles = [{ userId, displayName: "Jamie" }];
    mocks.listPublicProfiles.mockResolvedValue(profiles);

    const response = await list(new Request(url + query));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ profiles });
    expect(mocks.listPublicProfiles).toHaveBeenCalledWith(options);
  });

  it("returns the requested detail with shared resume metadata", async () => {
    const profile = { displayName: "Jamie", sharedResumes: [{ resumeId }] };
    mocks.getPublicProfileDetail.mockResolvedValue(profile);

    const response = await getDetail();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ profile });
    expect(mocks.getPublicProfileDetail).toHaveBeenCalledWith(userId);
  });

  it("returns 404 for unavailable profiles and 500 for lookup failures", async () => {
    mocks.getPublicProfileDetail.mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("private database details"));

    const missing = await getDetail();
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "not_found" } });

    const failed = await getDetail();
    expect(failed.status).toBe(500);
    const body = await failed.json();
    expect(body).toMatchObject({ error: { code: "internal_error" } });
    expect(JSON.stringify(body)).not.toContain("private database details");
  });

  const metadata = {
    originalFileName: 'Jamie"\r\nResume.pdf',
    storageKey: "resumes/shared-document",
    mimeType: "application/pdf",
  };

  it("streams the exact shared bytes as a safe attachment without caching", async () => {
    const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0xff]);
    mocks.getSharedResumeForRecruiter.mockResolvedValue(metadata);
    mocks.getObject.mockResolvedValue(bytes);

    const response = await getResume();

    expect(mocks.getSharedResumeForRecruiter).toHaveBeenCalledWith(userId, resumeId);
    expect(mocks.getObject).toHaveBeenCalledWith(metadata.storageKey);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-length")).toBe(String(bytes.length));
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="JamieResume.pdf"');
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  });

  it("checks consent again on a later request and skips storage after revocation", async () => {
    mocks.getSharedResumeForRecruiter.mockResolvedValueOnce(metadata).mockResolvedValueOnce(null);
    mocks.getObject.mockResolvedValue(Buffer.from("resume contents"));

    expect((await getResume()).status).toBe(200);

    const response = await getResume();
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
    expect(mocks.getObject).toHaveBeenCalledTimes(1);
  });

  it("returns 404 if metadata exists but the stored resume is missing", async () => {
    mocks.getSharedResumeForRecruiter.mockResolvedValue(metadata);
    mocks.getObject.mockResolvedValue(null);

    const response = await getResume();

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
  });
});
