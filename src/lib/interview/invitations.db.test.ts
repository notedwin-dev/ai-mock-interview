import { randomBytes } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import { hashInvitationToken } from "./invitation-token";
import { issueInvitation, resolveInvitation, revokeInvitation } from "./invitations";
import { runRoomTurn } from "./room";

/**
 * Integration tests for revocable invitation links (TT-21, FR-SETUP-008)
 * against the dedicated TEST_DATABASE_URL database (docs/TESTING.md).
 */
const TEST_DATABASE_URL = process.env["TEST_DATABASE_URL"];
const d = describe.skipIf(!TEST_DATABASE_URL);

const TABLES = ['"interview_session"', '"interview_category"', '"user_account"'];
let db: PrismaClient;
let ownerId: string;
let otherId: string;
let categoryId: string;

beforeAll(() => {
  db = new PrismaClient({ adapter: new PrismaPg({ connectionString: TEST_DATABASE_URL! }) });
});
afterAll(async () => { await db.$disconnect(); });
beforeEach(async () => {
  await db.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.join(", ")} CASCADE`);
  const suffix = randomBytes(6).toString("hex");
  const owner = await db.userAccount.create({
    data: { email: `owner-${suffix}@example.com`, passwordHash: "hash", accountRole: "candidate" },
  });
  const other = await db.userAccount.create({
    data: { email: `other-${suffix}@example.com`, passwordHash: "hash", accountRole: "candidate" },
  });
  const category = await db.interviewCategory.create({
    data: { categoryCode: `general_${suffix}`, categoryName: "General" },
  });
  ownerId = owner.userId; otherId = other.userId; categoryId = category.categoryId;
  process.env["PROVIDER_ENCRYPTION_MASTER_KEY"] = randomBytes(32).toString("base64");
  process.env["PROVIDER_ENCRYPTION_KEY_VERSION"] = "vtest";
});
afterEach(async () => {
  await db.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.join(", ")} CASCADE`);
});

/** Typed seed fixture — overrides stay checked against the Prisma input type. */
type SessionSeed = Prisma.InterviewSessionUncheckedCreateInput;

async function makeSession(overrides: Partial<SessionSeed> = {}) {
  const data: SessionSeed = {
    userId: ownerId,
    categoryId,
    jobRole: "Backend Engineer",
    jobDescription: "Design APIs",
    categoryCodeSnapshot: "general",
    categoryNameSnapshot: "General",
    evaluationMode: "balanced",
    runtimeMode: "custom",
    providerRouteSnapshot: {},
    interviewerPromptVersion: "v1",
    ...overrides,
  };
  return db.interviewSession.create({ data });
}

d("invitation links (TT-21)", () => {
  it("issues a link, stores only its hash, and marks the interview scheduled", async () => {
    const session = await makeSession();
    const issued = await issueInvitation(ownerId, session.sessionId);

    expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(issued.path).toBe(`/interview/${issued.token}`);
    const stored = await db.interviewSession.findUniqueOrThrow({ where: { sessionId: session.sessionId } });
    expect(stored.invitationTokenHash).toBe(hashInvitationToken(issued.token));
    expect(stored.invitationTokenHash).not.toContain(issued.token);
    expect(stored.status).toBe("scheduled");
  });

  it("resolves only that interview's minimal confirmation details", async () => {
    const session = await makeSession();
    const issued = await issueInvitation(ownerId, session.sessionId);

    const view = await resolveInvitation(issued.token);
    expect(view).toEqual({
      sessionId: session.sessionId,
      jobRole: "Backend Engineer",
      jobDescription: "Design APIs",
      experienceLevel: null,
      techStack: [],
      questionCount: null,
      categoryNameSnapshot: "General",
      evaluationMode: "balanced",
      runtimeMode: "custom",
      status: "scheduled",
      scheduledAt: null,
    });
    expect(await resolveInvitation(createToken())).toBeNull(); // unknown link
    expect(await resolveInvitation("not-a-token")).toBeNull();
  });

  it("revocation invalidates future access and is idempotent", async () => {
    const session = await makeSession();
    const issued = await issueInvitation(ownerId, session.sessionId);
    await db.interviewGeneration.create({
      data: {
        userId: ownerId,
        roomName: `room-${randomBytes(4).toString("hex")}`,
        workerTokenHash: randomBytes(32).toString("hex"),
        sessionId: session.sessionId,
        invitationPath: issued.path,
      },
    });
    await revokeInvitation(ownerId, session.sessionId);
    await revokeInvitation(ownerId, session.sessionId);

    expect(await resolveInvitation(issued.token)).toBeNull();
    const stored = await db.interviewSession.findUniqueOrThrow({ where: { sessionId: session.sessionId } });
    expect(stored.invitationTokenHash).toBeNull();
    expect(stored.invitationRevokedAt).not.toBeNull();
    // The history card must stop linking a dead invitation path.
    const generation = await db.interviewGeneration.findFirstOrThrow({
      where: { sessionId: session.sessionId },
    });
    expect(generation.invitationPath).toBeNull();
  });

  it("reissuing replaces the old link", async () => {
    const session = await makeSession();
    const first = await issueInvitation(ownerId, session.sessionId);
    const second = await issueInvitation(ownerId, session.sessionId);

    expect(second.token).not.toBe(first.token);
    expect(await resolveInvitation(first.token)).toBeNull();
    expect((await resolveInvitation(second.token))?.sessionId).toBe(session.sessionId);
  });

  it("reopens a running interview for its owner without resetting its status", async () => {
    const session = await makeSession({ status: "active", startedAt: new Date() });

    await expect(issueInvitation(ownerId, session.sessionId)).rejects.toMatchObject({
      code: "invalid_state",
    });

    const issued = await issueInvitation(ownerId, session.sessionId, { allowActive: true });
    const resolved = await resolveInvitation(issued.token);
    expect(resolved?.status).toBe("active");
    expect(resolved?.sessionId).toBe(session.sessionId);
    const stored = await db.interviewSession.findUniqueOrThrow({
      where: { sessionId: session.sessionId },
    });
    expect(stored.status).toBe("active");
  });

  it("reuses the running link and keeps the transcript when reopening an interview", async () => {
    const session = await makeSession();
    const issued = await issueInvitation(ownerId, session.sessionId);
    await db.interviewGeneration.create({
      data: {
        userId: ownerId,
        roomName: `room-${randomBytes(4).toString("hex")}`,
        workerTokenHash: randomBytes(32).toString("hex"),
        sessionId: session.sessionId,
        invitationPath: issued.path,
      },
    });
    // The candidate has already started talking through this token.
    await db.interviewSession.update({
      where: { sessionId: session.sessionId },
      data: { status: "active", startedAt: new Date() },
    });
    await db.conversationMessage.create({
      data: {
        sessionId: session.sessionId,
        sequenceNumber: 1,
        speakerType: "candidate",
        messageKind: "candidate_response",
        contentText: "An answer already on the record.",
      },
    });

    const reopened = await issueInvitation(ownerId, session.sessionId, { allowActive: true });

    // Rotating here would 404 the agent's transcript writes: same token, same path.
    expect(reopened.token).toBe(issued.token);
    expect(reopened.path).toBe(issued.path);
    expect(await resolveInvitation(reopened.token)).not.toBeNull();
    expect(
      await db.conversationMessage.count({ where: { sessionId: session.sessionId } }),
    ).toBe(1);
  });

  it("scopes issue and revoke to the owning candidate", async () => {
    const session = await makeSession();
    await expect(issueInvitation(otherId, session.sessionId)).rejects.toMatchObject({ code: "not_found" });
    await expect(revokeInvitation(otherId, session.sessionId)).rejects.toMatchObject({ code: "not_found" });
  });

  it("persists realtime messages in approved kinds and is idempotent on client ids", async () => {
    // A live line never starts an interview (only a typed turn does), so the
    // fixture is already running.
    const session = await makeSession({ status: "active", startedAt: new Date() });
    const store = (await import("./room-store")).createDefaultRoomStore();
    const first = await store.appendRealtimeMessage(session.sessionId, {
      speaker: "candidate", contentText: "my answer", clientId: "evt-c",
    });
    const question = await store.appendRealtimeMessage(session.sessionId, {
      speaker: "interviewer", contentText: "Tell me about a system you designed.", clientId: "evt-i",
    });
    const ack = await store.appendRealtimeMessage(session.sessionId, {
      speaker: "interviewer", contentText: "Thanks, that is helpful.", clientId: "evt-a",
    });
    const replay = await store.appendRealtimeMessage(session.sessionId, {
      speaker: "candidate", contentText: "my answer", clientId: "evt-c",
    });

    expect(first.messageKind).toBe("candidate_response");
    expect(question.messageKind).toBe("primary_question");
    // A conversational acknowledgement is never stored as a question and is
    // not independently evaluated, so it carries no assessment unit.
    expect(ack.messageKind).toBe("acknowledgement");
    expect(ack.assessmentUnitId).toBeNull();
    expect(replay.sequenceNumber).toBe(first.sequenceNumber);
    expect(await db.conversationMessage.count({ where: { sessionId: session.sessionId } })).toBe(3);
    expect(await db.interviewAssessmentUnit.count({ where: { sessionId: session.sessionId } })).toBe(1);
  });

  it("stores the caption frame id so a live caption can match its own turn", async () => {
    const session = await makeSession({ status: "active", startedAt: new Date() });
    const store = (await import("./room-store")).createDefaultRoomStore();
    const saved = await store.appendRealtimeMessage(session.sessionId, {
      speaker: "candidate",
      contentText: "I led the migration.",
      clientId: "evt-caption",
      captionItemId: "candidate-item-7",
    });
    // The turn and its live caption reconcile by identity, not by text, so a
    // truncated caption still matches the full persisted answer.
    expect(saved.captionItemId).toBe("candidate-item-7");
    const listed = await store.messages(session.sessionId);
    expect(listed.at(-1)?.captionItemId).toBe("candidate-item-7");
  });

  it("updates a flushed candidate answer in place when the provider final corrects it", async () => {
    const session = await makeSession({ status: "active", startedAt: new Date() });
    const store = (await import("./room-store")).createDefaultRoomStore();
    const question = await store.appendRealtimeMessage(session.sessionId, {
      speaker: "interviewer",
      contentText: "Which languages have you used?",
      clientId: "evt-q-cap",
    });
    // The agent flushes the latest partial ahead of the reply, then the
    // provider's final arrives corrected, under the same caption id.
    const flushed = await store.appendRealtimeMessage(session.sessionId, {
      speaker: "candidate",
      contentText: "I used Java",
      clientId: "lk-candidate-cap-1",
      captionItemId: "candidate-cap-1",
    });
    const reply = await store.appendRealtimeMessage(session.sessionId, {
      speaker: "interviewer",
      contentText: "What did you build with it?",
      clientId: "evt-r-cap",
    });
    const corrected = await store.appendRealtimeMessage(session.sessionId, {
      speaker: "candidate",
      contentText: "I used Python",
      clientId: "lk-candidate-cap-1",
      captionItemId: "candidate-cap-1",
    });

    // One row, corrected in place: same sequence and unit as the flush.
    expect(corrected.sequenceNumber).toBe(flushed.sequenceNumber);
    expect(corrected.assessmentUnitId).toBe(flushed.assessmentUnitId);
    expect(corrected.contentText).toBe("I used Python");
    expect(await db.conversationMessage.count({ where: { sessionId: session.sessionId } })).toBe(3);
    const listed = await store.messages(session.sessionId);
    expect(listed.map((m) => m.sequenceNumber)).toEqual([
      question.sequenceNumber,
      flushed.sequenceNumber,
      reply.sequenceNumber,
    ]);
    expect(listed[1]?.contentText).toBe("I used Python");

    // An extended correction (speech continued) also updates in place.
    const extended = await store.appendRealtimeMessage(session.sessionId, {
      speaker: "candidate",
      contentText: "I used Python and TypeScript",
      clientId: "lk-candidate-cap-1",
      captionItemId: "candidate-cap-1",
    });
    expect(extended.sequenceNumber).toBe(flushed.sequenceNumber);
    expect(extended.contentText).toBe("I used Python and TypeScript");
    expect(await db.conversationMessage.count({ where: { sessionId: session.sessionId } })).toBe(3);
  });

  it("groups realtime follow-ups into the active unit and opens a unit per new question", async () => {
    // A live line never starts an interview: keep the fixture running.
    const session = await makeSession({ status: "active", startedAt: new Date() });
    const store = (await import("./room-store")).createDefaultRoomStore();
    const append = (speaker: "candidate" | "interviewer", contentText: string, clientId: string) =>
      store.appendRealtimeMessage(session.sessionId, { speaker, contentText, clientId });

    const q1 = await append("interviewer", "Tell me about your last role.", "lk-1");
    const a1 = await append("candidate", "I built a payments API.", "lk-2");
    const followUp = await append("interviewer", "You mentioned payments — how did you handle retries?", "lk-3");
    const a2 = await append("candidate", "With an idempotency key.", "lk-4");
    const q2 = await append("interviewer", "Describe a system you designed end to end.", "lk-5");

    expect(q1.messageKind).toBe("primary_question");
    expect(q1.assessmentUnitId).not.toBeNull();
    expect(a1.assessmentUnitId).toBe(q1.assessmentUnitId);
    expect(followUp.messageKind).toBe("follow_up_question");
    expect(followUp.assessmentUnitId).toBe(q1.assessmentUnitId);
    expect(a2.assessmentUnitId).toBe(q1.assessmentUnitId);
    expect(q2.assessmentUnitId).not.toBe(q1.assessmentUnitId);

    const units = await db.interviewAssessmentUnit.findMany({
      where: { sessionId: session.sessionId },
      orderBy: { unitNumber: "asc" },
    });
    expect(units.map((unit) => unit.status)).toEqual(["closed", "open"]);
    // The transcript keeps every message in chronological order regardless of
    // grouping (FR-TRANSCRIPT-005).
    const transcript = await store.messages(session.sessionId);
    expect(transcript.map((message) => message.sequenceNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(transcript.map((message) => message.contentText)).toEqual([
      "Tell me about your last role.",
      "I built a payments API.",
      "You mentioned payments — how did you handle retries?",
      "With an idempotency key.",
      "Describe a system you designed end to end.",
    ]);
  });

  it("allocates unique sequence numbers under concurrent realtime appends", async () => {
    // Same admission rule as a single live line: the interview must be running.
    const session = await makeSession({ status: "active", startedAt: new Date() });
    const store = (await import("./room-store")).createDefaultRoomStore();
    const total = 8;

    // Finalized audio lines arrive as independent HTTP requests, so they can
    // race. MAX(sequence_number) + 1 without a lock loses the loser to P2002.
    const results = await Promise.all(
      Array.from({ length: total }, (_, index) =>
        store.appendRealtimeMessage(session.sessionId, {
          speaker: "candidate",
          contentText: `answer ${index}`,
          clientId: `race-${index}`,
        }),
      ),
    );

    const sequences = results.map((entry) => entry.sequenceNumber).sort((a, b) => a - b);
    expect(new Set(sequences).size).toBe(total);
    expect(sequences).toEqual(Array.from({ length: total }, (_, index) => index + 1));

    const stored = await store.messages(session.sessionId);
    expect(stored).toHaveLength(total);
    expect(new Set(stored.map((message) => message.contentText)).size).toBe(total);
  });

  it("assigns a candidate answer to the unit opened by an earlier interviewer line", async () => {
    // The live outbox reserves the question's position before an answer can be
    // finalized. Storing them in that order is what puts the answer in an
    // assessment unit — the answer alone cannot open one.
    const session = await makeSession({ status: "active", startedAt: new Date() });
    const store = (await import("./room-store")).createDefaultRoomStore();
    const question = await store.appendRealtimeMessage(
      session.sessionId, "interviewer", "first question", "evt-q",
    );
    const answer = await store.appendRealtimeMessage(
      session.sessionId, "candidate", "my answer", "evt-a",
    );

    expect(question.messageKind).toBe("primary_question");
    expect(question.assessmentUnitId).not.toBeNull();
    expect(answer.messageKind).toBe("candidate_response");
    expect(answer.assessmentUnitId).toBe(question.assessmentUnitId);
  });

  it("rejects a reused client id carrying different content or a different speaker", async () => {
    const session = await makeSession({ status: "active", startedAt: new Date() });
    const store = (await import("./room-store")).createDefaultRoomStore();
    const first = await store.appendRealtimeMessage(session.sessionId, "candidate", "original answer", "evt-dup");

    await expect(
      store.appendRealtimeMessage(session.sessionId, "candidate", "a different answer", "evt-dup"),
    ).rejects.toMatchObject({ code: "client_id_conflict" });
    await expect(
      store.appendRealtimeMessage(session.sessionId, "interviewer", "original answer", "evt-dup"),
    ).rejects.toMatchObject({ code: "client_id_conflict" });

    // An identical replay is still idempotent (no duplicate row).
    const replay = await store.appendRealtimeMessage(session.sessionId, "candidate", "original answer", "evt-dup");
    expect(replay.sequenceNumber).toBe(first.sequenceNumber);
    expect(await db.conversationMessage.count({ where: { sessionId: session.sessionId } })).toBe(1);
  });

  it("only appends live lines to a running interview (a live line never starts one)", async () => {
    const store = (await import("./room-store")).createDefaultRoomStore();
    const active = await makeSession({ status: "active", startedAt: new Date() });

    await expect(
      store.appendRealtimeMessage(active.sessionId, "candidate", "live answer", "evt-live"),
    ).resolves.toMatchObject({ speakerType: "candidate", messageKind: "candidate_response" });

    const cleared = await db.interviewSession.update({
      where: { sessionId: active.sessionId },
      data: { status: "completed", completedAt: new Date() },
    });
    expect(cleared.status).toBe("completed");

    await expect(
      store.appendRealtimeMessage(active.sessionId, "candidate", "late line", "evt-late"),
    ).rejects.toMatchObject({ code: "invalid_state" });
    expect(await db.conversationMessage.count({ where: { sessionId: active.sessionId } })).toBe(1);
  });

  it("allocates concurrent live lines without gaps or duplicate sequences", async () => {
    const store = (await import("./room-store")).createDefaultRoomStore();
    const session = await makeSession({ status: "active", startedAt: new Date() });

    const entries = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        store.appendRealtimeMessage(session.sessionId, "candidate", `line ${index}`, `evt-${index}`),
      ),
    );
    expect(entries.map((entry) => entry.sequenceNumber).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("runs a token-scoped turn against the real store: transcript, unit and active state", async () => {
    const session = await makeSession();
    const invitation = await issueInvitation(ownerId, session.sessionId);

    const result = await runRoomTurn(
      invitation.token,
      { contentText: "Here is my answer", idempotencyKey: "turn-1" },
      {
        // Provider seam only — persistence is the real default store.
        resolveRoute: async () => ({
          providerName: "openai", providerType: "preset", baseUrl: "https://x/v1",
          modelId: "m", apiKey: "k",
        }),
        generate: async () => ({
          interviewerText: "Tell me about a challenging problem you solved.",
          messageKind: "primary_question",
          endCall: false,
        }),
        // Custom mode requires a working TTS route; audio is part of the turn.
        tts: {
          resolveRoute: async () => ({
            providerName: "fish-audio", providerType: "preset", baseUrl: "https://api.fish.audio",
            modelId: "s3-pro-free", apiKey: "k",
          }),
          synthesize: async () => ({ bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/mpeg" as const }),
        },
      },
    );

    expect(result.created).toBe(true);
    expect(result.audioMimeType).toBe("audio/mpeg");
    expect(result.messages.map((m) => m.speakerType)).toEqual(["candidate", "interviewer"]);
    expect(await db.conversationMessage.count({ where: { sessionId: session.sessionId } })).toBe(2);
    expect(await db.interviewAssessmentUnit.count({ where: { sessionId: session.sessionId } })).toBe(1);
    const stored = await db.interviewSession.findUniqueOrThrow({ where: { sessionId: session.sessionId } });
    expect(stored.status).toBe("active");
    expect(stored.startedAt).not.toBeNull();
  });
});

function createToken(): string {
  return randomBytes(32).toString("base64url");
}
