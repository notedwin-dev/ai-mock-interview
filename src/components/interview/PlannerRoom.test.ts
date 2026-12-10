import { describe, expect, it } from "vitest";
import type { ConfirmableConfig } from "@/components/interview/GenerationConfirmation";
import { readPlanReviewResponse, shouldAbortPlanPoll } from "./PlannerRoom";

const config: ConfirmableConfig = {
  jobRole: "Backend Engineer",
  jobDescription: "Build and operate the interview service.",
  strictness: "balanced",
  category: "technical",
};

function responseWith(payload: unknown, bodyGate?: Promise<void>): Response {
  return {
    ok: true,
    json: async () => {
      if (bodyGate) await bodyGate;
      return payload;
    },
  } as unknown as Response;
}

describe("readPlanReviewResponse", () => {
  it("drops a plan body that arrives after rejoin cancelled the old poll", async () => {
    let releaseBody: () => void = () => undefined;
    const bodyGate = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    let cancelled = false;

    const pending = readPlanReviewResponse(
      responseWith({ status: "completed", config }, bodyGate),
      "generation-old",
      () => cancelled,
    );

    // The rejoin clears the review state while the old response body is still
    // arriving. The pre-fix code applied this body after the await and blocked
    // the new generation's poll with the old config.
    cancelled = true;
    releaseBody();

    await expect(pending).resolves.toBeNull();
  });

  it("keeps the generation id paired with the config it came from", async () => {
    await expect(
      readPlanReviewResponse(
        responseWith({ status: "completed", config }),
        "generation-1",
        () => false,
      ),
    ).resolves.toEqual({ generationId: "generation-1", config });
  });

  it("ignores a body that is not completed or carries no config", async () => {
    await expect(
      readPlanReviewResponse(
        responseWith({ status: "pending", config }),
        "generation-1",
        () => false,
      ),
    ).resolves.toBeNull();
    await expect(
      readPlanReviewResponse(
        responseWith({ status: "completed", config: null }),
        "generation-1",
        () => false,
      ),
    ).resolves.toBeNull();
  });
});

describe("shouldAbortPlanPoll", () => {
  it("stops a realtime poll when the room errored before minting an id", () => {
    // A failed live-room token request leaves no generation record, so polling
    // could only exhaust the tick budget and falsely claim a save.
    expect(
      shouldAbortPlanPoll({
        mode: "realtime",
        status: "error",
        generationId: null,
      }),
    ).toBe(true);
  });

  it("keeps waiting while the realtime room is still connecting", () => {
    expect(
      shouldAbortPlanPoll({
        mode: "realtime",
        status: "connecting",
        generationId: null,
      }),
    ).toBe(false);
    expect(
      shouldAbortPlanPoll({
        mode: "realtime",
        status: "ready",
        generationId: null,
      }),
    ).toBe(false);
  });

  it("keeps polling once the generation id exists", () => {
    expect(
      shouldAbortPlanPoll({
        mode: "realtime",
        status: "error",
        generationId: "generation-1",
      }),
    ).toBe(false);
    expect(
      shouldAbortPlanPoll({
        mode: "realtime",
        status: "ready",
        generationId: "generation-1",
      }),
    ).toBe(false);
  });

  it("does not change composed planning, which never uses the live poll", () => {
    expect(
      shouldAbortPlanPoll({
        mode: "custom",
        status: "error",
        generationId: null,
      }),
    ).toBe(false);
  });
});
