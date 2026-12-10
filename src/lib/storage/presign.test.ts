import { afterEach, describe, expect, it, vi } from "vitest";

const presign = vi.hoisted(() => vi.fn());

vi.mock("@neon/sdk", () => ({
  createNeonClient: () => ({ storage: { objects: { presign } } }),
}));

const ENV_KEYS = [
  "NEON_API_KEY",
  "NEON_PROJECT_ID",
  "NEON_BRANCH_ID",
  "STORAGE_S3_BUCKET",
  "STORAGE_S3_ENDPOINT",
  "AWS_ENDPOINT_URL_S3",
] as const;

const saved = new Map<string, string | undefined>();

function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
  for (const key of ENV_KEYS) {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(values)) {
    process.env[key] = value;
  }
}

async function load() {
  vi.resetModules();
  return import("./presign");
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
  presign.mockReset();
});

describe("neon recording presign", () => {
  it("presigns an upload against the bucket's branch and keeps signed headers", async () => {
    setEnv({
      NEON_API_KEY: "key",
      NEON_PROJECT_ID: "long-fire-85573366",
      STORAGE_S3_BUCKET: "aimis-storage",
      STORAGE_S3_ENDPOINT:
        "https://br-billowing-smoke-bcjotigz.storage.c-16.us-east-1.aws.neon.tech",
    });
    presign.mockResolvedValue({
      data: {
        url: "https://signed.example/put",
        method: "PUT",
        headers: { "content-type": "video/webm" },
      },
    });

    const { presignRecordingUpload } = await load();
    const result = await presignRecordingUpload("recordings/u/s/a", "video/webm");

    expect(presign).toHaveBeenCalledWith({
      projectId: "long-fire-85573366",
      branchId: "br-billowing-smoke-bcjotigz",
      bucketName: "aimis-storage",
      objectKey: "recordings/u/s/a",
      operation: "upload",
      content_type: "video/webm",
      expires_in_seconds: 900,
    });
    expect(result).toEqual({
      url: "https://signed.example/put",
      method: "PUT",
      headers: { "content-type": "video/webm" },
      expiresIn: 900,
    });
  });

  it("presigns a download URL", async () => {
    setEnv({
      NEON_API_KEY: "key",
      NEON_PROJECT_ID: "project",
      NEON_BRANCH_ID: "br-explicit",
      STORAGE_S3_BUCKET: "b",
    });
    presign.mockResolvedValue({
      url: "https://signed.example/get",
      method: "GET",
      headers: {},
    });

    const { presignRecordingDownload } = await load();
    await expect(presignRecordingDownload("recordings/u/s/a", "a.webm")).resolves.toBe(
      "https://signed.example/get",
    );
    expect(presign.mock.calls[0]?.[0]).toMatchObject({
      branchId: "br-explicit",
      operation: "download",
    });
  });

  it("returns null without an API key so the single request is used", async () => {
    setEnv({
      NEON_PROJECT_ID: "project",
      NEON_BRANCH_ID: "br-explicit",
      STORAGE_S3_BUCKET: "b",
    });
    const { presignRecordingUpload } = await load();
    await expect(presignRecordingUpload("k", "video/webm")).resolves.toBeNull();
    expect(presign).not.toHaveBeenCalled();
  });

  it("returns null when the API rejects the presign", async () => {
    setEnv({
      NEON_API_KEY: "key",
      NEON_PROJECT_ID: "project",
      NEON_BRANCH_ID: "br-explicit",
      STORAGE_S3_BUCKET: "b",
    });
    presign.mockResolvedValue({ data: null, error: { message: "no" } });
    const { presignRecordingUpload } = await load();
    await expect(presignRecordingUpload("k", "video/webm")).resolves.toBeNull();
  });
});
