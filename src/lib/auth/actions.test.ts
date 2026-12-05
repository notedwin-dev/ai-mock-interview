import { beforeEach, describe, expect, it, vi } from "vitest";

type CreateArgs = { data: Record<string, unknown> };

const mocks = vi.hoisted(() => {
  const userCreate = vi.fn(async (args: CreateArgs) => ({ userId: "u1", ...args.data }));
  const candidateCreate = vi.fn(async () => ({}));
  const tx = {
    userAccount: { create: userCreate },
    candidateProfile: { create: candidateCreate },
  };
  return {
    userCreate,
    candidateCreate,
    tx,
    transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    hashPassword: vi.fn().mockResolvedValue("hashed-password"),
    signIn: vi.fn().mockResolvedValue(undefined),
    signOut: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("next-auth", () => ({ AuthError: class AuthError extends Error {} }));
vi.mock("@/generated/prisma/client", () => ({
  Prisma: { PrismaClientKnownRequestError: class PrismaClientKnownRequestError extends Error {} },
}));
vi.mock("@/lib/db", () => ({
  db: {
    $transaction: (fn: (client: typeof mocks.tx) => Promise<unknown>) => mocks.transaction(fn),
  },
}));
vi.mock("./index", () => ({
  signIn: (...args: unknown[]) => mocks.signIn(...args),
  signOut: (...args: unknown[]) => mocks.signOut(...args),
}));
vi.mock("./password", () => ({
  hashPassword: (password: string) => mocks.hashPassword(password),
}));

import { authenticateAction, registerAction } from "./actions";

function formData(role: string, withConsent: boolean): FormData {
  const data = new FormData();
  data.set("email", "Recruiter@Example.com");
  data.set("password", "password1");
  data.set("displayName", "Jamie Doe");
  data.set("role", role);
  // A real browser omits the checkbox field entirely for recruiters, so
  // FormData.get("audioConsent") is null, not "on" or undefined.
  if (withConsent) data.set("audioConsent", "on");
  return data;
}

describe("registerAction consent handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("registers a recruiter whose FormData has no audioConsent field", async () => {
    const state = await registerAction({}, formData("recruiter", false));

    expect(state).toEqual({});
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.userCreate).toHaveBeenCalledTimes(1);
    expect(mocks.userCreate.mock.calls[0]![0].data).toMatchObject({
      email: "recruiter@example.com",
      passwordHash: "hashed-password",
      accountRole: "recruiter",
    });
    expect(mocks.userCreate.mock.calls[0]![0].data).not.toHaveProperty(
      "audioProcessingConsentAt",
    );
    expect(mocks.candidateCreate).not.toHaveBeenCalled();
    expect(mocks.signIn).toHaveBeenCalledWith(
      "credentials",
      expect.objectContaining({ email: "recruiter@example.com", redirectTo: "/start" }),
    );
  });

  it("still rejects a candidate with no consent before writing to the database", async () => {
    const state = await registerAction({}, formData("candidate", false));

    expect(state.error).toMatch(/acknowledge the audio processing notice/);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.hashPassword).not.toHaveBeenCalled();
    expect(mocks.signIn).not.toHaveBeenCalled();
  });

  it("records the notice version for a consenting candidate", async () => {
    const state = await registerAction({}, formData("candidate", true));

    expect(state).toEqual({});
    expect(mocks.userCreate.mock.calls[0]![0].data).toMatchObject({
      accountRole: "candidate",
      audioProcessingNoticeVersion: expect.any(String),
    });
    expect(mocks.userCreate.mock.calls[0]![0].data.audioProcessingConsentAt).toBeInstanceOf(
      Date,
    );
    expect(mocks.candidateCreate).toHaveBeenCalledTimes(1);
  });
});

it("sends a successful sign-in through the role-based landing page", async () => {
  mocks.signIn.mockClear();
  const input = formData("recruiter", false);

  await authenticateAction({}, input);

  expect(mocks.signIn).toHaveBeenCalledExactlyOnceWith("credentials", {
    email: input.get("email"),
    password: input.get("password"),
    redirectTo: "/start",
  });
});
