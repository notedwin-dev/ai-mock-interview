import { describe, expect, it, vi } from "vitest";
import { createS3Store } from "./s3";

function fakeClient(handler: (command: unknown) => Promise<unknown>) {
  return { send: vi.fn(handler) };
}

describe("createS3Store", () => {
  it("writes bytes with the configured bucket and key", async () => {
    const client = fakeClient(async () => ({}));
    const store = createS3Store({ bucket: "aimis-storage", region: "us-east-1" }, client);

    await store.putObject("resumes/user-1/file-1", new Uint8Array([1, 2, 3]));

    expect(client.send).toHaveBeenCalledTimes(1);
    const command = client.send.mock.calls[0]![0] as { input: Record<string, unknown> };
    expect(command.input["Bucket"]).toBe("aimis-storage");
    expect(command.input["Key"]).toBe("resumes/user-1/file-1");
    expect(command.input["Body"]).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("returns stored bytes", async () => {
    const client = fakeClient(async () => ({
      Body: { transformToByteArray: async () => new Uint8Array([9, 8, 7]) },
    }));
    const store = createS3Store({ bucket: "b", region: "us-east-1" }, client);

    expect(await store.getObject("resumes/u/f")).toEqual(new Uint8Array([9, 8, 7]));
  });

  it("treats a missing object as null", async () => {
    const noSuchKey = fakeClient(async () => {
      const error = new Error("missing") as Error & { name: string };
      error.name = "NoSuchKey";
      throw error;
    });
    const notFound = fakeClient(async () => {
      const error = new Error("missing") as Error & {
        name: string;
        $metadata: { httpStatusCode: number };
      };
      error.name = "S3ServiceException";
      error.$metadata = { httpStatusCode: 404 };
      throw error;
    });

    expect(await createS3Store({ bucket: "b", region: "r" }, noSuchKey).getObject("k")).toBeNull();
    expect(await createS3Store({ bucket: "b", region: "r" }, notFound).getObject("k")).toBeNull();
  });

  it("rethrows a non-missing read failure", async () => {
    const client = fakeClient(async () => {
      throw new Error("access denied");
    });
    const store = createS3Store({ bucket: "b", region: "r" }, client);

    await expect(store.getObject("k")).rejects.toThrow("access denied");
  });

  it("deletes idempotently", async () => {
    const ok = fakeClient(async () => ({}));
    await expect(
      createS3Store({ bucket: "b", region: "r" }, ok).deleteObject("resumes/u/f"),
    ).resolves.toBeUndefined();
    const command = ok.send.mock.calls[0]![0] as { input: Record<string, unknown> };
    expect(command.input["Key"]).toBe("resumes/u/f");

    const missing = fakeClient(async () => {
      const error = new Error("gone") as Error & { name: string };
      error.name = "NoSuchKey";
      throw error;
    });
    await expect(
      createS3Store({ bucket: "b", region: "r" }, missing).deleteObject("k"),
    ).resolves.toBeUndefined();

    const denied = fakeClient(async () => {
      throw new Error("denied");
    });
    await expect(createS3Store({ bucket: "b", region: "r" }, denied).deleteObject("k")).rejects.toThrow(
      "denied",
    );
  });

  it.each([
    "",
    " leading",
    "resumes\\u\\f",
    "/absolute/key",
    "resumes//empty",
    "resumes/../escape",
    "resumes/./dot",
    "resumes/u/f\n",
  ])("rejects invalid key %j before calling the backend", async (key) => {
    const client = fakeClient(async () => ({}));
    const store = createS3Store({ bucket: "b", region: "r" }, client);

    await expect(store.putObject(key, new Uint8Array([1]))).rejects.toThrow("Invalid storage key.");
    await expect(store.getObject(key)).rejects.toThrow("Invalid storage key.");
    await expect(store.deleteObject(key)).rejects.toThrow("Invalid storage key.");
    expect(client.send).not.toHaveBeenCalled();
  });
});
