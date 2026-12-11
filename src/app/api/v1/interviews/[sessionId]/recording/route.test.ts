import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  RECORDING_CONSENT_VERSION,
  RECORDING_MAX_BYTES,
  RecordingError,
} from "@/lib/interview/recording-policy";

const mocks = vi.hoisted(() => ({
  requireApiAccount: vi.fn(),
  saveRecording: vi.fn(),
  readOwnRecording: vi.fn(),
  findOwnRecordingKey: vi.fn(),
  presignRecordingDownload: vi.fn(),
}));

vi.mock("@/lib/auth/guard", () => ({
  requireApiAccount: mocks.requireApiAccount,
}));
vi.mock("@/lib/interview/recordings", () => ({
  saveRecording: mocks.saveRecording,
  readOwnRecording: mocks.readOwnRecording,
  findOwnRecordingKey: mocks.findOwnRecordingKey,
}));
vi.mock("@/lib/storage/presign", () => ({
  presignRecordingDownload: mocks.presignRecordingDownload,
}));

import { GET, POST } from "./route";

const USER_ID = "33333333-3333-4333-8333-333333333333";
const SESSION_ID = "44444444-4444-4444-8444-444444444444";
const context = { params: Promise.resolve({ sessionId: SESSION_ID }) } as never;

function uploadRequest(overrides: {
  file?: File;
  mimeType?: string;
  consentVersion?: string;
  consentedAt?: string;
} = {}) {
  const form = new FormData();
  form.set(
    "file",
    overrides.file ??
      new File([new Uint8Array([1, 2, 3])], "recording.webm", {
        type: "video/webm",
      }),
  );
  form.set("mimeType", overrides.mimeType ?? "video/webm");
  form.set(
    "consentVersion",
    overrides.consentVersion ?? RECORDING_CONSENT_VERSION,
  );
  form.set("consentedAt", overrides.consentedAt ?? new Date().toISOString());
  return new Request(
    `http://localhost/api/v1/interviews/${SESSION_ID}/recording`,
    { method: "POST", body: form },
  );
}

describe("/api/v1/interviews/[sessionId]/recording", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiAccount.mockResolvedValue({ account: { userId: USER_ID } });
    mocks.presignRecordingDownload.mockResolvedValue(null);
  });

  it("requires a signed-in candidate for upload and download", async () => {
    mocks.requireApiAccount.mockResolvedValue(null);

    await expect(POST(uploadRequest(), context).then((r) => r.status)).resolves.toBe(
      401,
    );
    await expect(GET(new Request("http://localhost"), context).then((r) => r.status))
      .resolves.toBe(401);
    expect(mocks.saveRecording).not.toHaveBeenCalled();
    expect(mocks.readOwnRecording).not.toHaveBeenCalled();
  });

  it("saves the candidate's recording with the consent fields", async () => {
    mocks.saveRecording.mockResolvedValue({ recordingId: "rec-1" });
    const consentedAt = new Date().toISOString();

    const response = await POST(uploadRequest({ consentedAt }), context);

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ recordingId: "rec-1" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.saveRecording).toHaveBeenCalledWith(
      USER_ID,
      SESSION_ID,
      expect.objectContaining({
        mimeType: "video/webm",
        consentVersion: RECORDING_CONSENT_VERSION,
        consentedAt: new Date(consentedAt),
      }),
    );
    expect(mocks.saveRecording.mock.calls[0]?.[2].bytes).toBeInstanceOf(Uint8Array);
  });

  it("reports a foreign or unknown session as 404", async () => {
    mocks.saveRecording.mockRejectedValue(
      new RecordingError("not_found", "Interview session not found."),
    );

    const response = await POST(uploadRequest(), context);

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
  });

  it("rejects a file over the 15 MB cap before reading it", async () => {
    const response = await POST(
      uploadRequest({
        file: new File(
          [new Uint8Array(RECORDING_MAX_BYTES + 1)],
          "too-large.webm",
          { type: "video/webm" },
        ),
      }),
      context,
    );

    expect(response.status).toBe(413);
    expect(mocks.saveRecording).not.toHaveBeenCalled();
  });

  it("rejects audio or unknown mime types", async () => {
    const response = await POST(
      uploadRequest({
        file: new File([new Uint8Array([1])], "audio.webm", {
          type: "audio/webm",
        }),
        mimeType: "audio/webm",
      }),
      context,
    );

    expect(response.status).toBe(415);
    expect(mocks.saveRecording).not.toHaveBeenCalled();
  });

  it("rejects stale or missing consent", async () => {
    const stale = await POST(
      uploadRequest({ consentVersion: "2020-01-01" }),
      context,
    );
    expect(stale.status).toBe(400);

    const future = await POST(
      uploadRequest({
        consentedAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      }),
      context,
    );
    expect(future.status).toBe(400);
    expect(mocks.saveRecording).not.toHaveBeenCalled();
  });

  it("streams the owner's recording with no-store", async () => {
    mocks.findOwnRecordingKey.mockResolvedValue({
      storageKey: `recordings/${USER_ID}/${SESSION_ID}/rec-1`,
      mimeType: "video/webm",
    });
    mocks.presignRecordingDownload.mockResolvedValue(null);
    mocks.readOwnRecording.mockResolvedValue({
      recordingId: "rec-1",
      sessionId: SESSION_ID,
      mimeType: "video/webm",
      fileSizeBytes: 3,
      consentedAt: new Date(),
      consentVersion: RECORDING_CONSENT_VERSION,
      recordingStartedAt: new Date(),
      recordingCompletedAt: new Date(),
      expiresAt: new Date(Date.now() + 1_000),
      createdAt: new Date(),
      storageKey: `recordings/${USER_ID}/${SESSION_ID}/rec-1`,
      bytes: new Uint8Array([1, 2, 3]),
    });

    const response = await GET(new Request("http://localhost"), context);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("video/webm");
    expect(response.headers.get("content-length")).toBe("3");
    expect(response.headers.get("content-disposition")).toContain("inline");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  });

  it("answers 404 when no recording is available", async () => {
    mocks.findOwnRecordingKey.mockResolvedValue(null);
    mocks.readOwnRecording.mockResolvedValue(null);

    const response = await GET(new Request("http://localhost"), context);

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
  });

  it("redirects playback to a short-lived bucket URL when one is configured", async () => {
    mocks.findOwnRecordingKey.mockResolvedValue({
      storageKey: `recordings/${USER_ID}/${SESSION_ID}/rec-1`,
      mimeType: "video/webm",
    });
    mocks.presignRecordingDownload.mockResolvedValue(
      "https://bucket.example/signed-get",
    );

    const response = await GET(new Request("http://localhost"), context);

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://bucket.example/signed-get",
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.readOwnRecording).not.toHaveBeenCalled();
  });
});
