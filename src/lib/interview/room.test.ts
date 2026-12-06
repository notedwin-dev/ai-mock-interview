import { describe, expect, it, vi } from "vitest";
import {
  RoomError,
  runOpeningTurn,
  runRoomTurn,
  type RealtimeTranscriptMessage,
  type RoomContext,
  type RoomStore,
  type TranscriptEntry,
} from "./room";
import type { ProviderRoute } from "@/lib/providers/provider-route";
import { replyIdempotencyKey } from "./reply-key";
import { InterviewError } from "./service";
import {
  CandidateRolledBackError,
  TurnLeaseLostError,
  UnitConflictError,
} from "./unit-conflict";

// The default typed-turn resolver is exercised once below; every other test
// injects its own route. Mocking only the outbound resolver keeps that path
// hermetic while proving which selection options it passes.
const configMocks = vi.hoisted(() => ({ resolveForOutboundCall: vi.fn() }));
vi.mock("@/lib/providers/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers/config")>();
  return { ...actual, resolveForOutboundCall: configMocks.resolveForOutboundCall };
});

/**
 * Hermetic tests for the token-scoped interview room (FR-INTERVIEW-002/004,
 * FR-SETUP-008). The persistence seam and the LLM are faked; no network or
 * database is involved. The default store has separate DB-backed tests.
 */
const TOKEN = "t".repeat(43);
const context: RoomContext = {
  sessionId: "session-1",
  userId: "owner-1",
  jobRole: "Backend Engineer",
  jobDescription: "Design APIs",
  experienceLevel: null,
  techStack: [],
  questionCount: null,
  evaluationMode: "balanced",
  status: "scheduled",
};

let fakeSessionSequence = 0;

function fakeStore(initial: RoomContext = context) {
  // A unique id per fake room keeps in-process per-session state (turn claims,
  // stored reply decisions) from leaking between tests.
  const current = { ...initial, sessionId: `${initial.sessionId}-${++fakeSessionSequence}` };
  let seq = 0;
  let unitSeq = 0;
  // UUID-shaped unit ids so request validation accepts them as expected units.
  const nextUnitId = () =>
    `00000000-0000-4000-8000-${String(++unitSeq).padStart(12, "0")}`;
  const messages: TranscriptEntry[] = [];
  const units: Array<{ id: string; status: string }> = [];
  // Idempotency ledger keyed by (session, key) — mirrors the DB's partial
  // unique index: the KEY deduplicates, not the message text.
  const byKey = new Map<string, TranscriptEntry>();
  // Interviewer replies keyed by their derived durable reply key, mirroring the
  // message idempotencyKey association persisted by the real store.
  const repliesByKey = new Map<string, TranscriptEntry>();
  // DB-backed turn lease stand-in: a live token blocks a second turn, an
  // expired one is taken over, and a stale token's writes are refused.
  let lease: { token: string; startedAt: number } | null = null;
  let leaseSeq = 0;
  const claimLease = () => {
    lease = { token: `lease-${++leaseSeq}`, startedAt: Date.now() };
    return lease.token;
  };
  const assertLease = (token: string) => {
    if (lease?.token !== token) throw new TurnLeaseLostError();
  };
  const store: RoomStore = {
    async context() { return { ...current }; },
    async messages() { return [...messages]; },
    async findCandidateByKey(sessionId, idempotencyKey) {
      return byKey.get(`${sessionId}:${idempotencyKey}`) ?? null;
    },
    async findReplyByKey(sessionId, idempotencyKey) {
      return repliesByKey.get(`${sessionId}:${idempotencyKey}`) ?? null;
    },
    async activate() {
      if (current.status === "completed") return "rejected" as const;
      if (current.status === "active") return "already_active" as const;
      current.status = "active";
      return "activated" as const;
    },
    async claimTurnLease() {
      if (lease && Date.now() - lease.startedAt < 120_000) return null;
      return claimLease();
    },
    async assertTurnLease(_sessionId, token) {
      assertLease(token);
      // Renew like the real lease, so the TTL only guards a stalled turn.
      if (lease) lease.startedAt = Date.now();
    },
    async releaseTurnLease(_sessionId, token) {
      if (lease?.token === token) lease = null;
    },
    async appendCandidate(sessionId, contentText, idempotencyKey, assessmentUnitId, options) {
      if (options?.turnToken !== undefined) assertLease(options.turnToken);
      if (idempotencyKey) {
        const found = byKey.get(`${sessionId}:${idempotencyKey}`);
        if (found) return { entry: found, created: false };
      }
      const entry = {
        sequenceNumber: ++seq,
        speakerType: "candidate",
        messageKind: "candidate_response",
        contentText,
        assessmentUnitId,
        hasIdempotencyKey: idempotencyKey !== undefined && idempotencyKey !== null,
      };
      messages.push(entry);
      if (idempotencyKey) byKey.set(`${sessionId}:${idempotencyKey}`, entry);
      return { entry, created: true };
    },
    async appendInterviewer(
      sessionId,
      contentText,
      messageKind,
      assessmentUnitId,
      idempotencyKey,
      expectedOpenUnitId,
      options,
    ) {
      const key = idempotencyKey ? `${sessionId}:${idempotencyKey}` : null;
      if (key) {
        const found = repliesByKey.get(key);
        if (found) return { entry: found, created: false };
      }
      if (options?.turnToken !== undefined) assertLease(options.turnToken);
      if (
        options?.candidateIdempotencyKey !== undefined &&
        !byKey.has(`${sessionId}:${options.candidateIdempotencyKey}`)
      ) {
        throw new CandidateRolledBackError();
      }
      // Mirror the store's locked unit check: the expected unit must exist and
      // still be open. A newer unit that opened after the caller's transcript
      // read must not receive a follow-up for the old one.
      if (expectedOpenUnitId !== undefined && expectedOpenUnitId !== null) {
        const open = units.find((u) => u.status === "open");
        if (!open || open.id !== expectedOpenUnitId) {
          throw new UnitConflictError();
        }
      }
      const entry = {
        sequenceNumber: ++seq,
        speakerType: "interviewer",
        messageKind,
        contentText,
        assessmentUnitId,
        hasIdempotencyKey: key !== null,
        terminalDecision: options?.terminalDecision ?? null,
      };
      messages.push(entry);
      if (key) repliesByKey.set(key, entry);
      return { entry, created: true };
    },
    async appendInterviewerWithNewUnit(
      sessionId,
      contentText,
      expectedPrimaryCount,
      idempotencyKey,
      options,
    ) {
      const key = idempotencyKey ? `${sessionId}:${idempotencyKey}` : null;
      if (key) {
        const found = repliesByKey.get(key);
        if (found) return { entry: found, created: false };
      }
      if (options?.turnToken !== undefined) assertLease(options.turnToken);
      if (
        options?.candidateIdempotencyKey !== undefined &&
        !byKey.has(`${sessionId}:${options.candidateIdempotencyKey}`)
      ) {
        throw new CandidateRolledBackError();
      }
      // Mirror the store's conditional write: a caller that generated from a
      // stale primary-question snapshot loses the race instead of duplicating.
      const storedPrimaryCount = messages.filter(
        (message) => message.messageKind === "primary_question",
      ).length;
      if (expectedPrimaryCount !== undefined && storedPrimaryCount !== expectedPrimaryCount) {
        throw new UnitConflictError();
      }
      units.filter((u) => u.status === "open").forEach((u) => { u.status = "closed"; });
      const id = nextUnitId();
      units.push({ id, status: "open" });
      const entry = {
        sequenceNumber: ++seq,
        speakerType: "interviewer",
        messageKind: "primary_question",
        contentText,
        assessmentUnitId: id,
        hasIdempotencyKey: key !== null,
        terminalDecision: options?.terminalDecision ?? null,
      };
      messages.push(entry);
      if (key) repliesByKey.set(key, entry);
      return { entry, created: true };
    },
    async activeUnit() { return units.find((u) => u.status === "open")?.id ?? null; },
    // Both sides combined: explicit unit rollback hooks from our review fixes
    // plus the runtime batch's atomic appendInterviewerWithNewUnit.
    async openUnit() {
      units.filter((u) => u.status === "open").forEach((u) => { u.status = "closed"; });
      const id = nextUnitId();
      units.push({ id, status: "open" });
      return id;
    },
    async closeUnit(id) { const unit = units.find((u) => u.id === id); if (unit) unit.status = "closed"; },
    async rollbackUnit(id) { const index = units.findIndex((u) => u.id === id); if (index >= 0) units.splice(index, 1); },
    async complete(_sessionId, options) {
      if (current.status === "completed") return "already_completed" as const;
      if (current.status !== "active") return "not_active" as const;
      if (options?.turnToken !== undefined) assertLease(options.turnToken);
      if (options?.afterCandidateSequence !== undefined) {
        const newerMessage = messages.some(
          (message) =>
            message.sequenceNumber > options.afterCandidateSequence! &&
            (message.messageKind === "primary_question" ||
              message.messageKind === "follow_up_question" ||
              message.speakerType === "candidate"),
        );
        if (newerMessage) return "superseded" as const;
      }
      current.status = "completed";
      return "completed" as const;
    },
    async rollbackCandidate(sessionId, idempotencyKey, options) {
      // Mirror the locked real store: this turn's lease must still own the
      // session, then a reply already stored under this turn's derived key
      // wins and the answered candidate is preserved.
      if (options?.turnToken !== undefined) assertLease(options.turnToken);
      if (
        options?.unlessReplyKey &&
        repliesByKey.has(`${sessionId}:${options.unlessReplyKey}`)
      ) {
        return false;
      }
      const key = `${sessionId}:${idempotencyKey}`;
      const entry = byKey.get(key);
      if (!entry) return false;
      byKey.delete(key);
      const index = messages.indexOf(entry);
      if (index >= 0) messages.splice(index, 1);
      return true;
    },
    // Minimal stand-in: content-aware realtime unit rules have DB-backed tests
    // in invitations.db.test.ts. Accept both call shapes used across the tree.
    async appendRealtimeMessage(
      _sessionId,
      messageOrSpeaker: RealtimeTranscriptMessage | "candidate" | "interviewer",
      positionalContent?: string,
    ) {
      const speaker = typeof messageOrSpeaker === "string" ? messageOrSpeaker : messageOrSpeaker.speaker;
      const contentText = typeof messageOrSpeaker === "string" ? (positionalContent ?? "") : messageOrSpeaker.contentText;
      const entry: TranscriptEntry = {
        sequenceNumber: ++seq,
        speakerType: speaker,
        messageKind: speaker === "candidate" ? "candidate_response" : "primary_question",
        contentText,
        assessmentUnitId: null,
        hasIdempotencyKey: true,
      };
      messages.push(entry);
      return entry;
    },
  };
  return { store, messages, units, state: () => current, stealTurnLease: claimLease };
}

const llmRoute: ProviderRoute = {
  providerName: "openai", providerType: "preset", baseUrl: "https://x/v1", modelId: "m", apiKey: "k",
};

describe("runRoomTurn", () => {
  it("activates on first turn and persists candidate then interviewer in one unit", async () => {
    const { store, messages, units, state } = fakeStore();
    const generate = vi.fn(async () => ({
      interviewerText: "Tell me about a hard bug you fixed.",
      messageKind: "primary_question" as const,
      endCall: false,
    }));

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "I am ready" },
      { store, resolveRoute: async () => llmRoute, generate },
    );

    expect(state().status).toBe("active");
    expect(result.created).toBe(true);
    expect(result.messages.map((m) => `${m.speakerType}:${m.messageKind}`)).toEqual([
      "candidate:candidate_response",
      "interviewer:primary_question",
    ]);
    // The first candidate message precedes any question and is deliberately
    // outside an assessment unit; the interviewer's primary question opens one.
    expect(messages[0]?.assessmentUnitId).toBeNull();
    expect(messages[1]?.assessmentUnitId).toBe(units[0]?.id);
    expect(units).toHaveLength(1);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("keeps a follow-up in the active unit and closes it for a new primary question", async () => {
    const { store, units, messages } = fakeStore();
    const outputs = [
      { interviewerText: "Q1?", messageKind: "primary_question" as const, endCall: false },
      { interviewerText: "Why?", messageKind: "follow_up_question" as const, endCall: false },
      { interviewerText: "Q2?", messageKind: "primary_question" as const, endCall: false },
    ];
    let call = 0;
    const deps = { store, resolveRoute: async () => llmRoute, generate: async () => outputs[call++]! };

    await runRoomTurn(TOKEN, { contentText: "a1" }, deps);
    await runRoomTurn(TOKEN, { contentText: "a2" }, deps);
    await runRoomTurn(TOKEN, { contentText: "a3" }, deps);

    expect(units.map((u) => u.status)).toEqual(["closed", "open"]);
    expect(messages.filter((m) => m.messageKind === "follow_up_question")[0]?.assessmentUnitId).toBe(units[0]?.id);
    expect(messages.filter((m) => m.messageKind === "primary_question").map((m) => m.assessmentUnitId)).toEqual(units.map((u) => u.id));
  });

  it("is idempotent on the candidate key: no duplicate reply or extra generation", async () => {
    const { store } = fakeStore();
    const generate = vi.fn(async () => ({
      interviewerText: "Q1?", messageKind: "primary_question" as const, endCall: false,
    }));
    const deps = { store, resolveRoute: async () => llmRoute, generate };
    const first = await runRoomTurn(TOKEN, { contentText: "hello", idempotencyKey: "turn-1" }, deps);
    const retry = await runRoomTurn(TOKEN, { contentText: "hello", idempotencyKey: "turn-1" }, deps);

    expect(retry.created).toBe(false);
    expect(retry.messages).toEqual(first.messages);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("deduplicates by idempotency key, not by message text", async () => {
    const { store, messages } = fakeStore();
    let call = 0;
    const outputs = [
      { interviewerText: "Q1?", messageKind: "primary_question" as const, endCall: false },
      { interviewerText: "Q2?", messageKind: "primary_question" as const, endCall: false },
      { interviewerText: "Q3?", messageKind: "primary_question" as const, endCall: false },
    ];
    const deps = { store, resolveRoute: async () => llmRoute, generate: async () => outputs[call++]! };

    // Identical text under different keys: both turns are accepted.
    await runRoomTurn(TOKEN, { contentText: "same answer", idempotencyKey: "turn-a" }, deps);
    await runRoomTurn(TOKEN, { contentText: "same answer", idempotencyKey: "turn-b" }, deps);

    // Changed text under the same key: replayed, no third candidate message.
    const replay = await runRoomTurn(TOKEN, { contentText: "changed answer", idempotencyKey: "turn-a" }, deps);

    expect(replay.created).toBe(false);
    const candidateCount = messages.filter((m) => m.speakerType === "candidate").length;
    expect(candidateCount).toBe(2);
  });

  it("replays a completed interview only for a known idempotency key", async () => {
    const { store } = fakeStore({ ...context, status: "completed" });
    const messages = [
      { sequenceNumber: 1, speakerType: "candidate", messageKind: "candidate_response", contentText: "a", assessmentUnitId: null },
      { sequenceNumber: 2, speakerType: "interviewer", messageKind: "primary_question", contentText: "Q", assessmentUnitId: "u1" },
    ];
    const knownKey = "turn-1";
    const finalizedDeps = {
      store: {
        ...store,
        messages: async () => messages,
        findCandidateByKey: async (_sessionId: string, idempotencyKey: string) =>
          idempotencyKey === knownKey
            ? {
                sequenceNumber: 1, speakerType: "candidate", messageKind: "candidate_response", contentText: "a", assessmentUnitId: null,
              }
            : null,
      },
      resolveRoute: async () => llmRoute,
      generate: async () => { throw new Error("must not generate for a replay"); },
    };
    const replay = await runRoomTurn(TOKEN, { contentText: "a", idempotencyKey: knownKey }, finalizedDeps);
    expect(replay).toMatchObject({ endCall: true, created: false });

    await expect(
      runRoomTurn(TOKEN, { contentText: "new work", idempotencyKey: "brand-new-key" }, finalizedDeps),
    ).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("rolls the candidate message back when a concurrent turn wins the unit race", async () => {
    const { store, messages } = fakeStore();
    const deps = {
      store: {
        ...store,
        // Primary questions now use the atomic open+append seam; the unit
        // race is simulated there instead of on the legacy openUnit seam.
        appendInterviewerWithNewUnit: async () => {
          throw new UnitConflictError();
        },
      },
      resolveRoute: async () => llmRoute,
      generate: async () => ({ interviewerText: "Q?", messageKind: "primary_question" as const, endCall: false }),
    };

    await expect(
      runRoomTurn(TOKEN, { contentText: "answer", idempotencyKey: "turn-1" }, deps),
    ).rejects.toMatchObject({ code: "invalid_state" });
    // The persisted candidate message was rolled back — nothing is left
    // unanswered in the transcript.
    expect(messages.filter((m) => m.speakerType === "candidate")).toHaveLength(0);
  });

  it("removes the candidate row of a keyless turn that loses the primary-question race", async () => {
    const { store, messages } = fakeStore();
    const appendWithUnit = vi.fn(async () => {
      throw new UnitConflictError();
    });

    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "keyless answer" },
        {
          store: { ...store, appendInterviewerWithNewUnit: appendWithUnit },
          resolveRoute: async () => llmRoute,
          generate: async () => ({
            interviewerText: "Q?",
            messageKind: "primary_question" as const,
            endCall: false,
          }),
        },
      ),
    ).rejects.toMatchObject({ code: "invalid_state" });

    expect(appendWithUnit).toHaveBeenCalledTimes(1);
    // The row inserted by this attempt is identified by its generated key and
    // removed, so a retry cannot accumulate duplicate unanswered answers.
    expect(messages.filter((m) => m.speakerType === "candidate")).toHaveLength(0);
  });

  it("asks the sixth primary question and completes once it is answered", async () => {
    const { store, messages, units, state } = fakeStore();
    let call = 0;
    const generate = async () => {
      call += 1;
      return call <= 6
        ? { interviewerText: `Q${call}?`, messageKind: "primary_question" as const, endCall: false }
        : { interviewerText: "Thanks — that's everything.", messageKind: "transition" as const, endCall: false };
    };
    const deps = { store, resolveRoute: async () => llmRoute, generate };

    for (let turn = 0; turn < 6; turn++) {
      const result = await runRoomTurn(
        TOKEN,
        { contentText: `answer ${turn}`, idempotencyKey: `turn-${turn}` },
        deps,
      );
      expect(result.endCall).toBe(false);
    }
    // Six primary questions, each in its own unit, and still open.
    expect(messages.filter((m) => m.messageKind === "primary_question")).toHaveLength(6);
    expect(units).toHaveLength(6);
    expect(state().status).toBe("active");

    const closing = await runRoomTurn(
      TOKEN,
      { contentText: "answer 6", idempotencyKey: "turn-6" },
      deps,
    );
    expect(closing.endCall).toBe(true);
    expect(state().status).toBe("completed");
  });

  it("keeps a probing follow-up to the final answer open for the candidate", async () => {
    const { store, state } = fakeStore({
      ...context,
      questionCount: 1,
      plannedQuestions: ["Only planned question?"],
    });
    const opening = await runOpeningTurn(TOKEN, { store });
    expect(opening.messages).toHaveLength(1);
    expect(opening.messages[0]?.contentText).toContain("Only planned question?");

    // The model probes the brief answer instead of closing. The candidate must
    // be able to answer that probe, so the turn stays open.
    const probe = await runRoomTurn(
      TOKEN,
      { contentText: "A brief answer", idempotencyKey: "answer-1" },
      {
        store,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "Can you give a concrete example?",
          messageKind: "follow_up_question" as const,
          endCall: false,
        }),
      },
    );
    expect(probe.endCall).toBe(false);
    expect(probe.messages.at(-1)?.messageKind).toBe("follow_up_question");
    expect(state().status).toBe("active");

    // Answering the probe lets a compliant model close the interview; the
    // terminal follow-up is stored as an acknowledgement.
    const closing = await runRoomTurn(
      TOKEN,
      { contentText: "Here is an example", idempotencyKey: "answer-2" },
      {
        store,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "Thanks — that's everything.",
          messageKind: "follow_up_question" as const,
          endCall: true,
        }),
      },
    );
    expect(closing.endCall).toBe(true);
    expect(closing.messages.at(-1)?.messageKind).toBe("acknowledgement");
    expect(state().status).toBe("completed");
  });

  it("keeps a substituted planned primary question open even when the model marks it terminal", async () => {
    const { store, messages, state } = fakeStore({
      ...context,
      questionCount: 2,
      plannedQuestions: ["Planned one?", "Planned two?"],
    });
    await runOpeningTurn(TOKEN, { store });

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "answer one", idempotencyKey: "turn-1" },
      {
        store,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "Model closing?",
          messageKind: "primary_question" as const,
          endCall: true,
        }),
      },
    );

    // Q2 is asked, so the candidate must get a chance to answer it: the stored
    // primary question and completion are mutually exclusive.
    expect(result.endCall).toBe(false);
    expect(state().status).toBe("active");
    expect(messages.at(-1)?.messageKind).toBe("primary_question");
    expect(messages.at(-1)?.contentText).toBe("Planned two?");
    expect(messages.filter((m) => m.messageKind === "primary_question")).toHaveLength(2);
  });

  it("stores a closing acknowledgement instead of an unanswerable primary when the budget is exhausted", async () => {
    const { store, messages, state } = fakeStore({
      ...context,
      status: "active",
      questionCount: 1,
    });
    // Seed the single allowed primary question; no plan, so the legacy budget
    // branch is the only guard against an extra primary.
    await store.appendInterviewerWithNewUnit(state().sessionId, "Only question?");

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "answer one", idempotencyKey: "turn-1" },
      {
        store,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "One more question?",
          messageKind: "primary_question" as const,
          endCall: true,
        }),
      },
    );

    // No primary slot is left: honor the end instead of storing a question the
    // candidate can never answer.
    expect(result.endCall).toBe(true);
    expect(state().status).toBe("completed");
    expect(messages.filter((m) => m.messageKind === "primary_question")).toHaveLength(1);
    expect(messages.at(-1)?.messageKind).toBe("acknowledgement");
  });

  it("closes gracefully when the model tries a seventh primary question", async () => {
    const { store, messages } = fakeStore();
    let call = 0;
    const generate = async () => {
      call += 1;
      return {
        interviewerText: `Q${call}?`,
        messageKind: "primary_question" as const,
        endCall: false,
      };
    };
    const deps = { store, resolveRoute: async () => llmRoute, generate };

    for (let turn = 0; turn < 6; turn++) {
      await runRoomTurn(
        TOKEN,
        { contentText: `answer ${turn}`, idempotencyKey: `turn-${turn}` },
        deps,
      );
    }

    const closing = await runRoomTurn(
      TOKEN,
      { contentText: "answer 6", idempotencyKey: "turn-6" },
      deps,
    );
    expect(closing.endCall).toBe(true);
    // The candidate's answer is valid, so it stays in the transcript; the
    // extra primary is replaced by a closing acknowledgement and no unit.
    expect(messages.filter((m) => m.speakerType === "candidate")).toHaveLength(7);
    expect(messages.filter((m) => m.messageKind === "primary_question")).toHaveLength(6);
    expect(messages.at(-1)?.messageKind).toBe("acknowledgement");
    expect(messages.at(-1)?.contentText).toContain("concludes the interview");
    expect(closing.messages.at(-1)?.assessmentUnitId).toBeNull();
  });

  it("asks the confirmed plan in order and never uses the model's primary text", async () => {
    const { store, messages } = fakeStore({
      ...context,
      plannedQuestions: ["Planned one?", "Planned two?"],
    });
    let call = 0;
    const generate = vi.fn(
      async (_route: unknown, options: { instructions: string }) => {
        call += 1;
        expect(options.instructions).toContain("primary questions are fixed");
        if (call === 1) {
          expect(options.instructions).toContain("Planned one?");
          return {
            interviewerText: "Model invented one?",
            messageKind: "primary_question" as const,
            endCall: false,
          };
        }
        if (call === 2) {
          return {
            interviewerText: "Tell me more.",
            messageKind: "follow_up_question" as const,
            endCall: false,
          };
        }
        expect(options.instructions).toContain("Planned two?");
        return {
          interviewerText: "Model invented two?",
          messageKind: "primary_question" as const,
          endCall: false,
        };
      },
    );
    const deps = { store, resolveRoute: async () => llmRoute, generate };

    await runRoomTurn(TOKEN, { contentText: "answer 1", idempotencyKey: "turn-1" }, deps);
    expect(messages.filter((m) => m.messageKind === "primary_question")).toHaveLength(1);
    expect(messages.find((m) => m.messageKind === "primary_question")?.contentText).toBe(
      "Planned one?",
    );

    await runRoomTurn(TOKEN, { contentText: "answer 2", idempotencyKey: "turn-2" }, deps);
    expect(messages.filter((m) => m.messageKind === "primary_question")).toHaveLength(1);
    expect(messages.at(-1)?.contentText).toBe("Tell me more.");

    await runRoomTurn(TOKEN, { contentText: "answer 3", idempotencyKey: "turn-3" }, deps);
    expect(messages.filter((m) => m.messageKind === "primary_question")).toHaveLength(2);
    expect(messages.at(-1)?.contentText).toBe("Planned two?");
  });

  it("asks the edited plan when an edit lands between the context read and activation", async () => {
    const base = fakeStore({
      ...context,
      questionCount: 2,
      plannedQuestions: ["Original one?", "Original two?"],
    });
    const store = {
      ...base.store,
      async activate(sessionId: string) {
        const admitted = await base.store.activate(sessionId);
        // Details stay editable until activation completes, so this edit
        // replaces the plan after runRoomTurn's initial context read.
        base.state().plannedQuestions = ["Edited one?", "Edited two?"];
        return admitted;
      },
    };
    let instructions = "";
    const generate = vi.fn(
      async (_route: unknown, options: { instructions: string }) => {
        instructions = options.instructions;
        return {
          interviewerText: "Model primary?",
          messageKind: "primary_question" as const,
          endCall: false,
        };
      },
    );

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "first answer" },
      { store, resolveRoute: async () => llmRoute, generate },
    );

    // The reload after activation means both the prompt and the stored question
    // come from the final plan, not the snapshot read before activation.
    expect(instructions).toContain("Edited one?");
    expect(instructions).not.toContain("Original one?");
    const asked = result.messages.find((message) => message.messageKind === "primary_question");
    expect(asked?.contentText).toBe("Edited one?");
    expect(result.messages.some((message) => message.contentText === "Original one?")).toBe(false);
  });

  it("never prepends model primary text to the planned question", async () => {
    const { store, messages } = fakeStore({
      ...context,
      plannedQuestions: ["Planned one?", "Planned two?"],
    });
    const generate = vi.fn(async () => ({
      // Short and punctuation-free, so the old length/punctuation heuristic
      // treated it as a safe transition even though it is a real question.
      interviewerText: "Explain how a hash table handles collisions.",
      messageKind: "primary_question" as const,
      endCall: false,
    }));

    await runRoomTurn(
      TOKEN,
      { contentText: "answer 1", idempotencyKey: "turn-1" },
      { store, resolveRoute: async () => llmRoute, generate },
    );

    const asked = messages.filter((m) => m.messageKind === "primary_question");
    expect(asked).toHaveLength(1);
    expect(asked[0]?.contentText).toBe("Planned one?");
    expect(asked[0]?.contentText).not.toContain("hash table");
  });

  it("does not turn an earlier nonterminal reply terminal after a later question", async () => {
    const { store, state } = fakeStore({
      ...context,
      questionCount: 2,
      plannedQuestions: ["Planned one?", "Planned two?"],
    });
    const complete = vi.fn(store.complete);
    const storeWithSpy = { ...store, complete };
    const opening = await runOpeningTurn(TOKEN, { store: storeWithSpy });
    expect(opening.messages).toHaveLength(1);

    // Answer Q1 with a nonterminal transition stored as an acknowledgement.
    const first = await runRoomTurn(
      TOKEN,
      { contentText: "answer one", idempotencyKey: "turn-1" },
      {
        store: storeWithSpy,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "Thanks, noted.",
          messageKind: "transition" as const,
          endCall: false,
        }),
      },
    );
    expect(first.endCall).toBe(false);

    // A later turn asks Q2, making the CURRENT primary count reach the limit.
    const second = await runRoomTurn(
      TOKEN,
      { contentText: "answer two", idempotencyKey: "turn-2" },
      {
        store: storeWithSpy,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "Model invented two?",
          messageKind: "primary_question" as const,
          endCall: false,
        }),
      },
    );
    expect(second.endCall).toBe(false);

    // Retrying the earlier answer must replay its nonterminal decision: Q2 is
    // still unanswered, so the room must not close.
    const replay = await runRoomTurn(
      TOKEN,
      { contentText: "answer one", idempotencyKey: "turn-1" },
      {
        store: storeWithSpy,
        resolveRoute: async () => llmRoute,
        generate: async () => {
          throw new Error("must not generate for a stored reply");
        },
      },
    );
    expect(replay).toMatchObject({ endCall: false, created: false });
    expect(complete).not.toHaveBeenCalled();
    expect(state().status).toBe("active");
    expect(replay.messages.filter((m) => m.messageKind === "primary_question")).toHaveLength(2);
  });

  it("keeps a stored nonterminal acknowledgement nonterminal after a later question", async () => {
    // No in-process decision survives (e.g. another instance): the durable
    // fallback must use the count AT the reply, not the current total.
    const { store, state } = fakeStore({
      ...context,
      status: "active",
      questionCount: 2,
      plannedQuestions: ["Planned one?", "Planned two?"],
    });
    const candidate: TranscriptEntry = {
      sequenceNumber: 2,
      speakerType: "candidate",
      messageKind: "candidate_response",
      contentText: "answer one",
      assessmentUnitId: "unit-1",
    };
    const history: TranscriptEntry[] = [
      {
        sequenceNumber: 1,
        speakerType: "interviewer",
        messageKind: "primary_question",
        contentText: "Planned one?",
        assessmentUnitId: "unit-1",
      },
      candidate,
      {
        sequenceNumber: 3,
        speakerType: "interviewer",
        messageKind: "acknowledgement",
        contentText: "Thanks, noted.",
        assessmentUnitId: null,
      },
      {
        sequenceNumber: 4,
        speakerType: "candidate",
        messageKind: "candidate_response",
        contentText: "answer two",
        assessmentUnitId: "unit-2",
      },
      {
        sequenceNumber: 5,
        speakerType: "interviewer",
        messageKind: "primary_question",
        contentText: "Planned two?",
        assessmentUnitId: "unit-2",
      },
    ];
    const complete = vi.fn(store.complete);
    const deps = {
      store: {
        ...store,
        messages: async () => history,
        findCandidateByKey: async () => candidate,
        // No in-process decision survives, but the stored reply is durably
        // associated with the retry key.
        findReplyByKey: async () => history[2]!,
        appendCandidate: async () => ({ entry: candidate, created: false }),
        complete,
      },
      resolveRoute: async () => llmRoute,
      generate: async () => {
        throw new Error("must not generate for a stored reply");
      },
    };

    const replay = await runRoomTurn(
      TOKEN,
      { contentText: "answer one", idempotencyKey: "turn-1" },
      deps,
    );

    expect(replay).toMatchObject({ endCall: false, created: false });
    expect(complete).not.toHaveBeenCalled();
    expect(state().status).toBe("active");
  });

  it("replays the stored terminal decision of a mid-budget closing reply", async () => {
    const { store, state } = fakeStore({
      ...context,
      questionCount: 2,
      plannedQuestions: ["Planned one?", "Planned two?"],
    });
    let failComplete = true;
    const complete = vi.fn(async () => {
      if (failComplete) {
        failComplete = false;
        throw new Error("completion write failed");
      }
      return store.complete(state().sessionId);
    });
    const storeWithSpy = { ...store, complete };
    await runOpeningTurn(TOKEN, { store: storeWithSpy });

    // A terminal reply that is not a budget ending: the reply is stored and its
    // decision recorded before completion fails.
    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "answer one", idempotencyKey: "turn-1" },
        {
          store: storeWithSpy,
          resolveRoute: async () => llmRoute,
          generate: async () => ({
            interviewerText: "Thanks for your time.",
            messageKind: "transition" as const,
            endCall: true,
          }),
        },
      ),
    ).rejects.toThrow("completion write failed");
    expect(state().status).toBe("active");

    // The inferred count at the reply is below the limit, so only the stored
    // decision can keep this retry terminal.
    const replay = await runRoomTurn(
      TOKEN,
      { contentText: "answer one", idempotencyKey: "turn-1" },
      {
        store: storeWithSpy,
        resolveRoute: async () => llmRoute,
        generate: async () => {
          throw new Error("must not generate for a stored reply");
        },
      },
    );
    expect(replay).toMatchObject({ endCall: true, created: false });
    expect(state().status).toBe("completed");
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("does not replay a terminal decision onto a different later interviewer message", async () => {
    const { store, messages, state } = fakeStore({
      ...context,
      questionCount: 2,
      plannedQuestions: ["Planned one?", "Planned two?"],
    });
    let failComplete = true;
    const complete = vi.fn(async () => {
      if (failComplete) {
        failComplete = false;
        throw new Error("completion write failed");
      }
      return store.complete(state().sessionId);
    });
    const storeWithSpy = { ...store, complete };
    await runOpeningTurn(TOKEN, { store: storeWithSpy });

    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "answer one", idempotencyKey: "turn-1" },
        {
          store: storeWithSpy,
          resolveRoute: async () => llmRoute,
          generate: async () => ({
            interviewerText: "Thanks for your time.",
            messageKind: "transition" as const,
            endCall: true,
          }),
        },
      ),
    ).rejects.toThrow("completion write failed");

    // A different interviewer message now follows the candidate row, for
    // example another writer's question when this turn's reply write failed.
    // The cached terminal decision belongs only to the reply recorded above.
    const storedReply = messages.find((message) => message.messageKind === "acknowledgement");
    expect(storedReply).toBeDefined();
    storedReply!.contentText = "A different question entirely?";

    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "answer one", idempotencyKey: "turn-1" },
        {
          // Model a legacy reply with no durable association: adjacency plus the
          // exact cached decision is the only accepted identity.
          store: { ...storeWithSpy, findReplyByKey: async () => null },
          resolveRoute: async () => llmRoute,
          generate: async () => {
            throw new Error("must not generate for a non-matching reply");
          },
        },
      ),
    ).rejects.toMatchObject({ code: "invalid_state" });

    expect(state().status).toBe("active");
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("replays a reply durably saved by another instance's retry", async () => {
    const base = fakeStore({
      ...context,
      status: "active",
      plannedQuestions: ["Q1?"],
    });
    const sessionId = base.state().sessionId;
    await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0);
    const first = await runRoomTurn(
      TOKEN,
      { contentText: "answer A", idempotencyKey: "turn-a" },
      {
        store: base.store,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "Can you give an example?",
          messageKind: "follow_up_question" as const,
          endCall: false,
        }),
      },
    );
    expect(first.created).toBe(true);
    const reply = base.messages.find(
      (message) => message.messageKind === "follow_up_question",
    );
    expect(reply).toBeDefined();
    // This instance's cached decision still names the first reply. Another
    // instance persisted a different valid reply for the same retry key.
    reply!.contentText = "What did you measure?";

    const generate = vi.fn(async () => {
      throw new Error("must not generate for an associated reply");
    });
    const retry = await runRoomTurn(
      TOKEN,
      { contentText: "answer A", idempotencyKey: "turn-a" },
      {
        store: base.store,
        resolveRoute: async () => llmRoute,
        generate,
      },
    );

    expect(generate).not.toHaveBeenCalled();
    expect(retry).toMatchObject({ created: false, endCall: false });
    expect(
      retry.messages.filter((message) => message.messageKind === "follow_up_question"),
    ).toHaveLength(1);
    expect(
      retry.messages.find((message) => message.messageKind === "follow_up_question")
        ?.contentText,
    ).toBe("What did you measure?");
  });

  it("replays an adjacent legacy follow-up that has no durable association", async () => {
    const base = fakeStore({
      ...context,
      status: "active",
      plannedQuestions: ["Q1?"],
    });
    const sessionId = base.state().sessionId;
    await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0);
    await base.store.appendCandidate(sessionId, "legacy answer", "turn-legacy", null);
    await base.store.appendInterviewer(
      sessionId,
      "What did you measure?",
      "follow_up_question",
      "unit-1",
    );
    const generate = vi.fn(async () => {
      throw new Error("must not generate for a stored legacy reply");
    });

    const replay = await runRoomTurn(
      TOKEN,
      { contentText: "legacy answer", idempotencyKey: "turn-legacy" },
      {
        store: base.store,
        resolveRoute: async () => llmRoute,
        generate,
      },
    );

    // A reply written before reply keys existed has no association, but it is
    // still this turn's saved follow-up: return it nonterminal without a model
    // call or completion.
    expect(generate).not.toHaveBeenCalled();
    expect(replay).toMatchObject({ created: false, endCall: false });
    expect(replay.messages).toHaveLength(3);
    expect(replay.messages.at(-1)?.contentText).toBe("What did you measure?");
    expect(base.state().status).toBe("active");
  });

  it("does not replay a newer keyed follow-up as this answer's legacy reply", async () => {
    const base = fakeStore({
      ...context,
      status: "active",
      plannedQuestions: ["Q1?"],
    });
    const sessionId = base.state().sessionId;
    const q1 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0);
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");
    await base.store.appendCandidate(sessionId, "answer A", "turn-a", unitId);
    // Turn B started before A saved, then stored its own keyed follow-up right
    // after A's answer while A's generation failed.
    await base.store.appendInterviewer(
      sessionId,
      "Follow-up for another turn",
      "follow_up_question",
      unitId,
      "reply-b",
    );
    const generate = vi.fn(async () => ({
      interviewerText: "A's follow-up",
      messageKind: "follow_up_question" as const,
      endCall: false,
    }));

    // The durable lookup for A's reply key misses: B's adjacent row has its own
    // reply key, so position alone must not claim it as A's saved reply.
    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "answer A", idempotencyKey: "turn-a" },
        {
          store: {
            ...base.store,
            findReplyByKey: async () => null,
          },
          resolveRoute: async () => llmRoute,
          generate,
        },
      ),
    ).rejects.toMatchObject({ code: "invalid_state" });

    expect(generate).not.toHaveBeenCalled();
    expect(base.messages.some((m) => m.contentText === "A's follow-up")).toBe(false);
    expect(base.messages.some((m) => m.contentText === "Follow-up for another turn")).toBe(true);
  });

  it("replays a legacy keyless follow-up after later transcript rows without completing", async () => {
    const base = fakeStore({ ...context, status: "active", plannedQuestions: ["Q1?"] });
    const sessionId = base.state().sessionId;
    const q1 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");
    await base.store.appendCandidate(sessionId, "answer A", "turn-a", unitId);
    // Pre-prefix reply: a keyless follow-up immediately after A's answer.
    await base.store.appendInterviewer(
      sessionId,
      "What did you measure?",
      "follow_up_question",
      unitId,
    );
    // A later turn has already stored candidate B after the legacy reply.
    await base.store.appendCandidate(sessionId, "answer B", "turn-b", unitId);
    const generate = vi.fn(async () => {
      throw new Error("must not generate for a stored legacy reply");
    });

    const replay = await runRoomTurn(
      TOKEN,
      { contentText: "answer A", idempotencyKey: "turn-a" },
      { store: base.store, resolveRoute: async () => llmRoute, generate },
    );

    expect(generate).not.toHaveBeenCalled();
    expect(replay).toMatchObject({ created: false, endCall: false });
    // The saved legacy reply is replayed and the newer transcript is included.
    expect(replay.messages.map((message) => message.contentText)).toEqual([
      "Q1?",
      "answer A",
      "What did you measure?",
      "answer B",
    ]);
    // It is no longer the tail, so it must not play as deferred audio.
    expect(replay.deferredInterviewerSequenceNumber).toBeNull();
    expect(base.state().status).toBe("active");
  });

  it("does not replay an adjacent keyless primary question once the transcript advanced", async () => {
    const base = fakeStore({ ...context, status: "active" });
    const sessionId = base.state().sessionId;
    const q1 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0);
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");
    await base.store.appendCandidate(sessionId, "answer A", "turn-a", unitId);
    // A later opening lands immediately after A's answer, followed by B. It must
    // not be mistaken for A's saved legacy reply once the transcript advanced.
    const q2 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q2?", 1);
    await base.store.appendCandidate(
      sessionId,
      "answer B",
      "turn-b",
      q2.entry.assessmentUnitId,
    );
    const generate = vi.fn(async () => {
      throw new Error("must not generate for a superseded answer");
    });

    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "answer A", idempotencyKey: "turn-a" },
        { store: base.store, resolveRoute: async () => llmRoute, generate },
      ),
    ).rejects.toMatchObject({ code: "invalid_state" });

    expect(generate).not.toHaveBeenCalled();
    // The newer keyless opening is not swallowed as A's reply.
    expect(base.messages.some((message) => message.contentText === "Q2?")).toBe(true);
  });

  it("replays the stored follow-up when a keyed append reuses another instance's reply", async () => {
    const base = fakeStore({
      ...context,
      status: "active",
      plannedQuestions: ["Q1?"],
    });
    const ttsRoute: ProviderRoute = {
      providerName: "openai",
      providerType: "preset",
      baseUrl: "https://x/v1",
      modelId: "tts-1",
      apiKey: "k",
    };
    const synthesize = vi.fn(async () => {
      throw new Error("must not synthesize an unsaved reply");
    });
    const complete = vi.fn(base.store.complete);
    const store = {
      ...base.store,
      complete,
      async appendInterviewer(
        sessionId: string,
        _contentText: string,
        _messageKind: "primary_question" | "follow_up_question" | "acknowledgement",
        unitId: string | null,
        idempotencyKey?: string | null,
        expectedOpenUnitId?: string | null,
      ) {
        // Another instance stored its nonterminal follow-up for this key while
        // this turn was generating a terminal closing reply.
        const appended = await base.store.appendInterviewer(
          sessionId,
          "What did you measure?",
          "follow_up_question",
          unitId,
          idempotencyKey,
          expectedOpenUnitId,
        );
        return { entry: appended.entry, created: false };
      },
    };

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "answer A", idempotencyKey: "turn-a" },
      {
        store,
        resolveRoute: async () => llmRoute,
        tts: { resolveRoute: async () => ttsRoute, synthesize },
        generate: async () => ({
          interviewerText: "Thanks for your time.",
          messageKind: "transition" as const,
          endCall: true,
        }),
      },
    );

    // The generated closing text and terminal decision were never saved, so
    // they must not close the room or produce audio.
    expect(result).toMatchObject({
      created: false,
      endCall: false,
      audioBase64: null,
      audioMimeType: null,
    });
    expect(synthesize).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(base.state().status).toBe("active");
    expect(result.messages.at(-1)?.contentText).toBe("What did you measure?");
    expect(
      result.messages.filter((message) => message.messageKind === "acknowledgement"),
    ).toHaveLength(0);
  });

  it("replays a saved reply and keeps the candidate when the unit closes during the append", async () => {
    const base = fakeStore({
      ...context,
      status: "active",
      plannedQuestions: ["Q1?"],
    });
    const sessionId = base.state().sessionId;
    const q1 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0);
    const answerUnitId = q1.entry.assessmentUnitId;
    if (!answerUnitId) throw new Error("expected an assessment unit");
    const store = {
      ...base.store,
      async appendInterviewer(
        sessionId: string,
        _contentText: string,
        messageKind: "primary_question" | "follow_up_question" | "acknowledgement",
        unitId: string | null,
        idempotencyKey?: string | null,
        expectedOpenUnitId?: string | null,
      ) {
        // Another instance already saved this turn's reply under its key, then a
        // realtime writer opened Q2 and closed the unit the reply belongs to.
        await base.store.appendInterviewer(
          sessionId,
          "Saved by another instance",
          messageKind,
          unitId,
          idempotencyKey,
          expectedOpenUnitId,
        );
        await base.store.appendInterviewerWithNewUnit(sessionId, "Q2?", 1);
        throw new UnitConflictError();
      },
    };

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "answer A", idempotencyKey: "turn-a" },
      {
        store,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "This turn's unsaved follow-up",
          messageKind: "follow_up_question" as const,
          endCall: false,
        }),
      },
    );

    // The conflict handler must not roll back an answer that already has a
    // saved reply: replay the stored row and keep the candidate.
    expect(result.created).toBe(false);
    expect(result.endCall).toBe(false);
    expect(result.messages.some((m) => m.contentText === "answer A")).toBe(true);
    expect(result.messages.some((m) => m.contentText === "Saved by another instance")).toBe(true);
    expect(result.messages.some((m) => m.contentText === "This turn's unsaved follow-up")).toBe(
      false,
    );
  });

  it("replays the stored primary question when a keyed append reuses another instance's write", async () => {
    const base = fakeStore({ ...context, status: "active" });
    const ttsRouteForOpening: ProviderRoute = {
      providerName: "openai",
      providerType: "preset",
      baseUrl: "https://x/v1",
      modelId: "tts-1",
      apiKey: "k",
    };
    const synthesize = vi.fn(async () => {
      throw new Error("must not synthesize an unsaved question");
    });
    const complete = vi.fn(base.store.complete);
    const store = {
      ...base.store,
      complete,
      async appendInterviewerWithNewUnit(
        sessionId: string,
        _contentText: string,
        expectedPrimaryCount?: number,
        idempotencyKey?: string | null,
      ) {
        const appended = await base.store.appendInterviewerWithNewUnit(
          sessionId,
          "Stored Q1?",
          expectedPrimaryCount,
          idempotencyKey,
        );
        return { entry: appended.entry, created: false };
      },
    };

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "answer A", idempotencyKey: "turn-a" },
      {
        store,
        resolveRoute: async () => llmRoute,
        tts: { resolveRoute: async () => ttsRouteForOpening, synthesize },
        generate: async () => ({
          interviewerText: "Generated Q1?",
          messageKind: "primary_question" as const,
          endCall: false,
        }),
      },
    );

    expect(result).toMatchObject({ created: false, endCall: false, audioBase64: null });
    expect(synthesize).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(
      result.messages.filter((message) => message.messageKind === "primary_question"),
    ).toHaveLength(1);
    expect(result.messages.at(-1)?.contentText).toBe("Stored Q1?");
    expect(result.messages.some((message) => message.contentText === "Generated Q1?")).toBe(
      false,
    );
  });

  it("does not complete when a newer candidate answer follows the closing reply", async () => {
    const base = fakeStore();
    const complete = vi.fn(base.store.complete);
    const store = {
      ...base.store,
      complete,
      async appendInterviewer(
        sessionId: string,
        contentText: string,
        messageKind: "primary_question" | "follow_up_question" | "acknowledgement",
        unitId: string | null,
        idempotencyKey?: string | null,
        expectedOpenUnitId?: string | null,
      ) {
        const appended = await base.store.appendInterviewer(
          sessionId,
          contentText,
          messageKind,
          unitId,
          idempotencyKey,
          expectedOpenUnitId,
        );
        // A newer turn's answer lands after the acknowledgement but before the
        // locked completion check.
        await base.store.appendCandidate(sessionId, "newer answer", "turn-2", null);
        return appended;
      },
    };

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "answer", idempotencyKey: "turn-1" },
      {
        store,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "Thanks for your time.",
          messageKind: "transition" as const,
          endCall: true,
        }),
      },
    );

    expect(result.endCall).toBe(false);
    expect(base.state().status).toBe("active");
    expect(base.messages.at(-1)?.contentText).toBe("newer answer");
  });

  it("does not store a follow-up when a newer unit opens during the locked append", async () => {
    const base = fakeStore({ ...context, status: "active" });
    const sessionId = base.state().sessionId;
    const q1 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0);
    const answerUnitId = q1.entry.assessmentUnitId;
    if (!answerUnitId) throw new Error("expected an assessment unit");
    const store = {
      ...base.store,
      async appendInterviewer(
        sessionId: string,
        contentText: string,
        messageKind: "primary_question" | "follow_up_question" | "acknowledgement",
        unitId: string | null,
        idempotencyKey?: string | null,
        expectedOpenUnitId?: string | null,
      ) {
        // Q2 commits after this turn's last transcript read, immediately before
        // the append's locked unit validation.
        await base.store.appendInterviewerWithNewUnit(sessionId, "Q2?", 1);
        return base.store.appendInterviewer(
          sessionId,
          contentText,
          messageKind,
          unitId,
          idempotencyKey,
          expectedOpenUnitId,
        );
      },
    };
    const generate = vi.fn(async () => ({
      interviewerText: "Late follow-up?",
      messageKind: "follow_up_question" as const,
      endCall: false,
    }));

    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "answer in the closed unit", idempotencyKey: "turn-1" },
        { store, resolveRoute: async () => llmRoute, generate },
      ),
    ).rejects.toMatchObject({ code: "invalid_state" });

    // The follow-up is not persisted and this attempt's candidate is rolled
    // back, leaving the newer question as the room's tail.
    expect(base.messages.map((message) => message.contentText)).toEqual(["Q1?", "Q2?"]);
    expect(
      base.messages.filter((message) => message.messageKind === "follow_up_question"),
    ).toHaveLength(0);
    expect(base.messages.filter((message) => message.speakerType === "candidate")).toHaveLength(
      0,
    );
  });

  it("rejects an expected unit that does not exist in the fake store", async () => {
    const base = fakeStore({ ...context, status: "active" });
    await expect(
      base.store.appendInterviewer(
        base.state().sessionId,
        "orphan follow-up",
        "follow_up_question",
        null,
        undefined,
        "99999999-9999-4999-8999-999999999999",
      ),
    ).rejects.toBeInstanceOf(UnitConflictError);
  });

  it("never stores the first planned question twice when opening and typed turns race", async () => {
    const { store, messages } = fakeStore({
      ...context,
      plannedQuestions: ["Planned one?", "Planned two?"],
    });
    let releaseTyped!: () => void;
    const typedGate = new Promise<void>((resolve) => { releaseTyped = resolve; });
    let signalTyped!: () => void;
    const typedStarted = new Promise<void>((resolve) => { signalTyped = resolve; });
    const typedGenerate = vi.fn(async () => {
      // The typed turn has already read a zero-primary history snapshot here.
      signalTyped();
      await typedGate;
      return {
        interviewerText: "Model invented opening?",
        messageKind: "primary_question" as const,
        endCall: false,
      };
    });

    const typed = runRoomTurn(
      TOKEN,
      { contentText: "hello", idempotencyKey: "turn-1" },
      { store, resolveRoute: async () => llmRoute, generate: typedGenerate },
    );
    await typedStarted;

    // The opening finishes first, still choosing the first planned question.
    const opening = await runOpeningTurn(TOKEN, { store });
    const storedOpening = opening.messages.filter(
      (m) => m.messageKind === "primary_question",
    );
    expect(storedOpening).toHaveLength(1);
    expect(storedOpening[0]?.contentText).toContain("Planned one?");

    // The stale typed turn loses the conditional write: its candidate row is
    // rolled back and it can be retried instead of duplicating the question.
    releaseTyped();
    await expect(typed).rejects.toMatchObject({ code: "invalid_state" });
    expect(messages.filter((m) => m.messageKind === "primary_question")).toHaveLength(1);
    expect(messages.filter((m) => m.speakerType === "candidate")).toHaveLength(0);

    const retry = await runRoomTurn(
      TOKEN,
      { contentText: "hello", idempotencyKey: "turn-1" },
      {
        store,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "Model invented second?",
          messageKind: "primary_question" as const,
          endCall: false,
        }),
      },
    );
    expect(
      retry.messages
        .filter((m) => m.messageKind === "primary_question")
        .map((m) => m.contentText),
    ).toEqual([storedOpening[0]!.contentText, "Planned two?"]);
  });

  it("returns the stored opening when a typed turn stores Q1 before the opening reads history", async () => {
    const base = fakeStore({
      ...context,
      plannedQuestions: ["Planned one?", "Planned two?"],
    });
    const stored: TranscriptEntry = {
      sequenceNumber: 1,
      speakerType: "interviewer",
      messageKind: "primary_question",
      contentText: "Welcome. Planned one?",
      assessmentUnitId: "unit-1",
    };
    let reads = 0;
    const appendWithUnit = vi.fn(base.store.appendInterviewerWithNewUnit);
    const store = {
      ...base.store,
      // First two reads are the opening's pre-claim/re-check snapshots; the
      // third is completeTurn's history read, after the typed turn stored Q1.
      async messages() {
        reads += 1;
        return reads < 3 ? [] : [stored];
      },
      appendInterviewerWithNewUnit: appendWithUnit,
    };

    const result = await runOpeningTurn(TOKEN, { store });

    // The stored opening wins; the opening turn must not write a duplicate Q1
    // bound to the typed turn's count snapshot.
    expect(result.created).toBe(false);
    expect(result.messages).toEqual([stored]);
    expect(result.deferredInterviewerSequenceNumber).toBe(stored.sequenceNumber);
    expect(appendWithUnit).not.toHaveBeenCalled();
  });

  it("does not stream the stored opening once a later row follows Q1", async () => {
    const base = fakeStore({
      ...context,
      status: "active",
      plannedQuestions: ["Planned one?"],
    });
    const sessionId = base.state().sessionId;
    const q1 = await base.store.appendInterviewerWithNewUnit(
      sessionId,
      "Planned one?",
      0,
      "reply-q1",
    );
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");
    // The candidate already answered Q1 on another surface before the opening
    // re-read history. Q1 is no longer the tail, so it is not this response's
    // new question and must not be streamed as deferred audio.
    await base.store.appendCandidate(sessionId, "already answered", "turn-1", unitId, {});
    const generate = vi.fn();

    const result = await runOpeningTurn(TOKEN, { store: base.store, generate });

    expect(generate).not.toHaveBeenCalled();
    expect(result.created).toBe(false);
    expect(result.deferredInterviewerSequenceNumber).toBeNull();
  });

  it("binds the opening write to zero primary questions", async () => {
    const base = fakeStore({
      ...context,
      plannedQuestions: ["Planned one?", "Planned two?"],
    });
    const stored: TranscriptEntry = {
      sequenceNumber: 1,
      speakerType: "interviewer",
      messageKind: "primary_question",
      contentText: "Planned one?",
      assessmentUnitId: "unit-1",
    };
    const appendWithUnit = vi.fn(
      async (_sessionId: string, _contentText: string, expectedPrimaryCount?: number) => {
        expect(expectedPrimaryCount).toBe(0);
        // A typed turn wins between the opening's read and its conditional write.
        base.messages.push(stored);
        throw new UnitConflictError();
      },
    );
    const store = { ...base.store, appendInterviewerWithNewUnit: appendWithUnit };

    const result = await runOpeningTurn(TOKEN, { store });

    expect(appendWithUnit).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      0,
      undefined,
      {
        turnToken: undefined,
        candidateIdempotencyKey: undefined,
        terminalDecision: false,
      },
    );
    expect(result.created).toBe(false);
    expect(
      result.messages.filter((m) => m.messageKind === "primary_question"),
    ).toEqual([stored]);
    expect(result.deferredInterviewerSequenceNumber).toBe(stored.sequenceNumber);
  });

  it("returns the stored primary question for an unplanned opening", async () => {
    const base = fakeStore({ ...context, plannedQuestions: [] });
    const stored: TranscriptEntry = {
      sequenceNumber: 1,
      speakerType: "interviewer",
      messageKind: "primary_question",
      contentText: "The typed turn's question?",
      assessmentUnitId: "unit-1",
    };
    let reads = 0;
    const appendWithUnit = vi.fn(base.store.appendInterviewerWithNewUnit);
    const generate = vi.fn(async () => ({
      interviewerText: "A second question?",
      messageKind: "primary_question" as const,
      endCall: false,
    }));
    const store = {
      ...base.store,
      async messages() {
        reads += 1;
        return reads < 3 ? [] : [stored];
      },
      appendInterviewerWithNewUnit: appendWithUnit,
    };

    const result = await runOpeningTurn(TOKEN, {
      store,
      resolveRoute: async () => llmRoute,
      generate,
    });

    // An opening without a planned first question must not open a second one
    // when a typed turn has already stored Q1.
    expect(result).toMatchObject({ created: false, endCall: false });
    expect(result.messages).toEqual([stored]);
    expect(result.deferredInterviewerSequenceNumber).toBe(stored.sequenceNumber);
    expect(generate).not.toHaveBeenCalled();
    expect(appendWithUnit).not.toHaveBeenCalled();
  });

  it("rejects a closing-only opening without storing or completing", async () => {
    const base = fakeStore({ ...context, plannedQuestions: [] });
    const complete = vi.fn(base.store.complete);
    const generate = vi.fn(async () => ({
      interviewerText: "Thanks for your time.",
      messageKind: "transition" as const,
      endCall: true,
    }));

    await expect(
      runOpeningTurn(TOKEN, {
        store: { ...base.store, complete },
        resolveRoute: async () => llmRoute,
        generate,
      }),
    ).rejects.toMatchObject({ code: "opening_unavailable" });

    // The closing remark is neither stored nor allowed to complete the room.
    expect(generate).toHaveBeenCalledTimes(1);
    expect(base.messages).toHaveLength(0);
    expect(complete).not.toHaveBeenCalled();
    expect(base.state().status).toBe("active");
  });

  it("resumes a pending turn after the reply fails and removes its orphaned unit", async () => {
    const { store, messages, units } = fakeStore();
    let failAppend = true;
    const appendWithUnit = store.appendInterviewerWithNewUnit;
    const deps = {
      store: {
        ...store,
        // The first reply write fails after the unit was opened; the fake's
        // atomic seam rolls that unit back before surfacing the failure.
        appendInterviewerWithNewUnit: async (
          ...args: Parameters<RoomStore["appendInterviewerWithNewUnit"]>
        ) => {
          if (failAppend) {
            failAppend = false;
            throw new Error("reply write failed");
          }
          return appendWithUnit(...args);
        },
      },
      resolveRoute: async () => llmRoute,
      generate: async () => ({
        interviewerText: "Q1?",
        messageKind: "primary_question" as const,
        endCall: false,
      }),
    };

    await expect(
      runRoomTurn(TOKEN, { contentText: "hello", idempotencyKey: "turn-1" }, deps),
    ).rejects.toThrow("reply write failed");
    // The candidate message is kept for the retry, but the empty unit is not.
    expect(messages.filter((m) => m.speakerType === "candidate")).toHaveLength(1);
    expect(units).toHaveLength(0);

    const retry = await runRoomTurn(
      TOKEN,
      { contentText: "hello", idempotencyKey: "turn-1" },
      deps,
    );
    expect(retry.created).toBe(false);
    expect(retry.messages.map((m) => `${m.speakerType}:${m.messageKind}`)).toEqual([
      "candidate:candidate_response",
      "interviewer:primary_question",
    ]);
    expect(units).toHaveLength(1);
  });

  it("re-asserts completion when replaying a budget-ending acknowledgement whose completion failed", async () => {
    const { store } = fakeStore({ ...context, status: "active" });
    const candidate: TranscriptEntry = {
      sequenceNumber: 7,
      speakerType: "candidate",
      messageKind: "candidate_response",
      contentText: "answer",
      assessmentUnitId: "unit-6",
    };
    const history: TranscriptEntry[] = [
      ...Array.from({ length: 6 }, (_, index) => ({
        sequenceNumber: index + 1,
        speakerType: "interviewer",
        messageKind: "primary_question",
        contentText: `Q${index + 1}?`,
        assessmentUnitId: `unit-${index + 1}`,
      })),
      candidate,
      {
        sequenceNumber: 8,
        speakerType: "interviewer",
        // The over-budget closing reply is stored as an acknowledgement.
        messageKind: "acknowledgement",
        contentText: "Thank you for your time. That concludes the interview.",
        assessmentUnitId: null,
      },
    ];
    const complete = vi.fn(store.complete);
    const deps = {
      store: {
        ...store,
        messages: async () => history,
        findCandidateByKey: async () => candidate,
        findReplyByKey: async () => history[7]!,
        appendCandidate: async () => ({ entry: candidate, created: false }),
        complete,
      },
      resolveRoute: async () => llmRoute,
      generate: async () => {
        throw new Error("must not generate for a finalized reply");
      },
    };

    const replay = await runRoomTurn(
      TOKEN,
      { contentText: "answer", idempotencyKey: "turn-6" },
      deps,
    );
    expect(replay).toMatchObject({ endCall: true, created: false });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("does not close an unanswered probe when replaying its stored reply", async () => {
    const { store } = fakeStore({ ...context, status: "active" });
    const candidate: TranscriptEntry = {
      sequenceNumber: 7,
      speakerType: "candidate",
      messageKind: "candidate_response",
      contentText: "a brief answer",
      assessmentUnitId: "unit-6",
    };
    const history: TranscriptEntry[] = [
      ...Array.from({ length: 6 }, (_, index) => ({
        sequenceNumber: index + 1,
        speakerType: "interviewer",
        messageKind: "primary_question",
        contentText: `Q${index + 1}?`,
        assessmentUnitId: `unit-${index + 1}`,
      })),
      candidate,
      {
        sequenceNumber: 8,
        speakerType: "interviewer",
        messageKind: "follow_up_question",
        contentText: "Can you give a concrete example?",
        assessmentUnitId: "unit-6",
      },
    ];
    const complete = vi.fn(store.complete);
    const deps = {
      store: {
        ...store,
        messages: async () => history,
        findCandidateByKey: async () => candidate,
        findReplyByKey: async () => history[7]!,
        appendCandidate: async () => ({ entry: candidate, created: false }),
        complete,
      },
      resolveRoute: async () => llmRoute,
      generate: async () => {
        throw new Error("must not generate for a stored reply");
      },
    };

    const replay = await runRoomTurn(
      TOKEN,
      { contentText: "a brief answer", idempotencyKey: "turn-6" },
      deps,
    );
    // The probe is a real question the candidate can still answer, so the retry
    // must not report a terminal interview.
    expect(replay).toMatchObject({ endCall: false, created: false });
    // The stored probe is eligible for deferred playback by the client.
    expect(replay.deferredInterviewerSequenceNumber).toBe(8);
    expect(complete).not.toHaveBeenCalled();
  });

  it("does not stream a superseded non-closing reply over a newer question", async () => {
    const { store } = fakeStore({ ...context, status: "active" });
    const candidate: TranscriptEntry = {
      sequenceNumber: 2,
      speakerType: "candidate",
      messageKind: "candidate_response",
      contentText: "answer one",
      assessmentUnitId: "unit-1",
    };
    const history: TranscriptEntry[] = [
      {
        sequenceNumber: 1,
        speakerType: "interviewer",
        messageKind: "primary_question",
        contentText: "Question one?",
        assessmentUnitId: "unit-1",
      },
      candidate,
      {
        sequenceNumber: 3,
        speakerType: "interviewer",
        messageKind: "follow_up_question",
        contentText: "Can you give an example?",
        assessmentUnitId: "unit-1",
      },
      // A newer turn answered a later question while this reply was in flight.
      {
        sequenceNumber: 4,
        speakerType: "candidate",
        messageKind: "candidate_response",
        contentText: "answer two",
        assessmentUnitId: "unit-2",
      },
      {
        sequenceNumber: 5,
        speakerType: "interviewer",
        messageKind: "primary_question",
        contentText: "Question two?",
        assessmentUnitId: "unit-2",
      },
    ];
    const deps = {
      store: {
        ...store,
        messages: async () => history,
        findCandidateByKey: async () => candidate,
        findReplyByKey: async () => history[2]!,
        appendCandidate: async () => ({ entry: candidate, created: false }),
        complete: vi.fn(store.complete),
      },
      resolveRoute: async () => llmRoute,
      generate: async () => {
        throw new Error("must not generate for a stored reply");
      },
    };

    const replay = await runRoomTurn(
      TOKEN,
      { contentText: "answer one", idempotencyKey: "turn-1" },
      deps,
    );

    // The stale follow-up must not auto-play over the newer question.
    expect(replay).toMatchObject({ endCall: false, created: false });
    expect(replay.deferredInterviewerSequenceNumber).toBeNull();
  });

  it("does not complete a superseded terminal reply after a newer question is stored", async () => {
    const { store } = fakeStore({
      ...context,
      status: "active",
      questionCount: 1,
      plannedQuestions: ["Only planned question?"],
    });
    const answered: TranscriptEntry = {
      sequenceNumber: 2,
      speakerType: "candidate",
      messageKind: "candidate_response",
      contentText: "answer one",
      assessmentUnitId: "unit-1",
    };
    const history: TranscriptEntry[] = [
      {
        sequenceNumber: 1,
        speakerType: "interviewer",
        messageKind: "primary_question",
        contentText: "Only planned question?",
        assessmentUnitId: "unit-1",
      },
      answered,
      {
        sequenceNumber: 3,
        speakerType: "interviewer",
        messageKind: "acknowledgement",
        contentText: "Thanks for your time.",
        assessmentUnitId: null,
      },
      // A newer turn stored its answer and the next question after the terminal
      // reply was persisted but before completion ran.
      {
        sequenceNumber: 4,
        speakerType: "candidate",
        messageKind: "candidate_response",
        contentText: "answer two",
        assessmentUnitId: "unit-2",
      },
      {
        sequenceNumber: 5,
        speakerType: "interviewer",
        messageKind: "primary_question",
        contentText: "Only planned question?",
        assessmentUnitId: "unit-2",
      },
    ];
    const complete = vi.fn(store.complete);
    const deps = {
      store: {
        ...store,
        messages: async () => history,
        findCandidateByKey: async () => answered,
        findReplyByKey: async () => history[2]!,
        appendCandidate: async () => ({ entry: answered, created: false }),
        complete,
      },
      resolveRoute: async () => llmRoute,
      generate: async () => {
        throw new Error("must not generate for a stored reply");
      },
    };

    const replay = await runRoomTurn(
      TOKEN,
      { contentText: "answer one", idempotencyKey: "turn-1" },
      deps,
    );

    // The newer question is still unanswered, so replaying the earlier terminal
    // decision must not close the room.
    expect(replay).toMatchObject({ endCall: false, created: false });
    // A superseded farewell is not streamed as deferred audio.
    expect(replay.deferredInterviewerSequenceNumber).toBeNull();
    expect(complete).not.toHaveBeenCalled();
  });

  it("rejects a same-key retry while request A is still generating", async () => {
    const { store, messages } = fakeStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const generate = vi.fn(async () => {
      signalStarted();
      await gate;
      return { interviewerText: "Q1?", messageKind: "primary_question" as const, endCall: false };
    });
    const deps = { store, resolveRoute: async () => llmRoute, generate };

    const first = runRoomTurn(TOKEN, { contentText: "answer", idempotencyKey: "same" }, deps);
    await started;
    await expect(
      runRoomTurn(TOKEN, { contentText: "answer", idempotencyKey: "same" }, deps),
    ).rejects.toMatchObject({ code: "turn_pending" });
    release();
    await first;

    // A single interviewer reply was persisted; the retry never generated.
    expect(generate).toHaveBeenCalledTimes(1);
    expect(messages.filter((m) => m.speakerType === "interviewer")).toHaveLength(1);
  });

  it("admits one new turn per session so a timed-out earlier answer stays first", async () => {
    const { store, messages } = fakeStore();
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    let signalA!: () => void;
    const startedA = new Promise<void>((resolve) => { signalA = resolve; });
    const generateA = vi.fn(async () => {
      signalA();
      await gateA;
      return { interviewerText: "Reply to A", messageKind: "follow_up_question" as const, endCall: false };
    });
    const generateB = vi.fn(async () => ({
      interviewerText: "Reply to B",
      messageKind: "follow_up_question" as const,
      endCall: false,
    }));
    const depsB = { store, resolveRoute: async () => llmRoute, generate: generateB };

    // Turn A is still between admission and appending its candidate row when
    // its client gives up on the deadline and the later answer B arrives.
    const turnA = runRoomTurn(
      TOKEN,
      { contentText: "answer A", idempotencyKey: "turn-1" },
      { store, resolveRoute: async () => llmRoute, generate: generateA },
    );
    await startedA;

    await expect(
      runRoomTurn(TOKEN, { contentText: "answer B", idempotencyKey: "turn-2" }, depsB),
    ).rejects.toMatchObject({ code: "turn_pending" });
    expect(generateB).not.toHaveBeenCalled();

    releaseA();
    await turnA;

    // The retry is admitted only after A settles, so the transcript keeps
    // capture order instead of committing B before A.
    await runRoomTurn(TOKEN, { contentText: "answer B", idempotencyKey: "turn-2" }, depsB);
    expect(messages.map((m) => `${m.speakerType}:${m.contentText}`)).toEqual([
      "candidate:answer A",
      "interviewer:Reply to A",
      "candidate:answer B",
      "interviewer:Reply to B",
    ]);
  });

  it("rejects a stale turn's reply after a newer turn takes over its expired lease", async () => {
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const { store, messages } = fakeStore();
      let releaseA!: () => void;
      const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
      let signalA!: () => void;
      const startedA = new Promise<void>((resolve) => { signalA = resolve; });
      const generateA = vi.fn(async () => {
        signalA();
        await gateA;
        return {
          interviewerText: "Stale reply to A",
          messageKind: "follow_up_question" as const,
          endCall: false,
        };
      });

      const turnA = runRoomTurn(
        TOKEN,
        { contentText: "answer A", idempotencyKey: "turn-1" },
        { store, resolveRoute: async () => llmRoute, generate: generateA },
      );
      await startedA;

      // A's 120-second lease expires while it is still generating; a later
      // answer takes the session over and finishes first.
      now += 121_000;
      await runRoomTurn(
        TOKEN,
        { contentText: "answer B", idempotencyKey: "turn-2" },
        {
          store,
          resolveRoute: async () => llmRoute,
          generate: async () => ({
            interviewerText: "Reply to B",
            messageKind: "follow_up_question" as const,
            endCall: false,
          }),
        },
      );

      releaseA();
      await expect(turnA).rejects.toMatchObject({ code: "turn_pending" });
      expect(messages.filter((m) => m.contentText === "Stale reply to A")).toHaveLength(0);
      expect(messages.filter((m) => m.speakerType === "interviewer")).toHaveLength(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("preserves a takeover's decision when a stalled append later reuses its reply", async () => {
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const base = fakeStore({
        ...context,
        status: "active",
        plannedQuestions: ["Q1?", "Q2?"],
      });
      const sessionId = base.state().sessionId;
      await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0);

      let releaseAppend!: () => void;
      const appendGate = new Promise<void>((resolve) => { releaseAppend = resolve; });
      let signalAppend!: () => void;
      const appendStarted = new Promise<void>((resolve) => { signalAppend = resolve; });
      let completeFailures = 1;
      const complete = vi.fn(async (id: string, options = {}) => {
        if (completeFailures > 0) {
          completeFailures -= 1;
          throw new Error("takeover completion failed");
        }
        return base.store.complete(id, options);
      });
      const store = {
        ...base.store,
        complete,
        async appendInterviewer(
          sessionId: string,
          contentText: string,
          messageKind: "primary_question" | "follow_up_question" | "acknowledgement",
          unitId: string | null,
          idempotencyKey?: string | null,
          expectedOpenUnitId?: string | null,
          options?: { candidateIdempotencyKey?: string; turnToken?: string },
        ) {
          if (contentText === "Stalled closing") {
            signalAppend();
            await appendGate;
          }
          // Mirror the real store: a key that already has a stored reply is
          // reused rather than written twice.
          if (idempotencyKey) {
            const existing = await base.store.findReplyByKey(sessionId, idempotencyKey);
            if (existing) return { entry: existing, created: false };
          }
          return base.store.appendInterviewer(
            sessionId,
            contentText,
            messageKind,
            unitId,
            idempotencyKey,
            expectedOpenUnitId,
            options,
          );
        },
      };
      const stalledGenerate = async () => ({
        interviewerText: "Stalled closing",
        messageKind: "transition" as const,
        endCall: true,
      });
      const takeoverGenerate = async () => ({
        interviewerText: "Takeover closing",
        messageKind: "transition" as const,
        endCall: true,
      });

      // A writes its optimistic terminal decision, then stalls in the keyed
      // append before the reply is stored.
      const turnA = runRoomTurn(
        TOKEN,
        { contentText: "answer A", idempotencyKey: "turn-1" },
        { store, resolveRoute: async () => llmRoute, generate: stalledGenerate },
      );
      await appendStarted;

      // The lease expires; B takes the turn over and stores its own terminal
      // reply and decision, then fails before completing the interview.
      now += 121_000;
      await expect(
        runRoomTurn(
          TOKEN,
          { contentText: "answer A", idempotencyKey: "turn-1" },
          { store, resolveRoute: async () => llmRoute, generate: takeoverGenerate },
        ),
      ).rejects.toThrow("takeover completion failed");

      // B's reply must have persisted its terminal decision; releasing A's
      // stalled append must not reset it to null.
      expect(
        base.messages.find((m) => m.contentText === "Takeover closing")?.terminalDecision,
      ).toBe(true);

      // A's append now finds B's stored reply and reuses it. Restoring A's
      // pre-write (null) decision here would delete the takeover's decision.
      releaseAppend();
      await expect(turnA).rejects.toMatchObject({ code: "turn_pending" });

      // A later retry must still see the stored terminal decision and repair
      // completion instead of treating the reply as an open-ended follow-up.
      const retry = await runRoomTurn(
        TOKEN,
        { contentText: "answer A", idempotencyKey: "turn-1" },
        {
          store,
          resolveRoute: async () => llmRoute,
          generate: vi.fn(async () => {
            throw new Error("must not generate for a stored reply");
          }),
        },
      );
      expect(retry).toMatchObject({ created: false, endCall: true });
      expect(complete).toHaveBeenCalledTimes(2);
      expect(base.state().status).toBe("completed");
      expect(base.messages.some((m) => m.contentText === "Takeover closing")).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("does not complete from a turn whose lease was taken over during synthesis", async () => {
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const { store, messages, state } = fakeStore();
      const complete = vi.fn(store.complete);
      const storeWithSpy = { ...store, complete };
      let releaseTts!: () => void;
      const ttsGate = new Promise<void>((resolve) => { releaseTts = resolve; });
      let signalTts!: () => void;
      const ttsStarted = new Promise<void>((resolve) => { signalTts = resolve; });
      const ttsRoute: ProviderRoute = {
        providerName: "openai",
        providerType: "preset",
        baseUrl: "https://x/v1",
        modelId: "tts-1",
        apiKey: "k",
      };

      const turnA = runRoomTurn(
        TOKEN,
        { contentText: "answer A", idempotencyKey: "turn-1" },
        {
          store: storeWithSpy,
          resolveRoute: async () => llmRoute,
          tts: {
            resolveRoute: async () => ttsRoute,
            synthesize: async (_route, text) => {
              if (text.includes("closing A")) {
                signalTts();
                await ttsGate;
              }
              return { bytes: new Uint8Array([1]), mimeType: "audio/mpeg" as const };
            },
          },
          generate: async () => ({
            interviewerText: "closing A",
            messageKind: "transition" as const,
            endCall: true,
          }),
        },
      );
      await ttsStarted;

      // The terminal reply is already stored; A's lease expires during TTS and
      // a newer answer takes over. A must not complete the interview afterwards.
      now += 121_000;
      await runRoomTurn(
        TOKEN,
        { contentText: "answer B", idempotencyKey: "turn-2" },
        {
          store: storeWithSpy,
          resolveRoute: async () => llmRoute,
          tts: {
            resolveRoute: async () => ttsRoute,
            synthesize: async () => ({ bytes: new Uint8Array([2]), mimeType: "audio/mpeg" as const }),
          },
          generate: async () => ({
            interviewerText: "Reply to B",
            messageKind: "follow_up_question" as const,
            endCall: false,
          }),
        },
      );

      releaseTts();
      await expect(turnA).rejects.toMatchObject({ code: "turn_pending" });
      expect(complete).not.toHaveBeenCalled();
      expect(state().status).toBe("active");
      expect(messages.some((m) => m.contentText === "closing A")).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("rejects an unseen answer whose captured unit is no longer the active one", async () => {
    const { store, messages } = fakeStore();
    const activeUnitId = "11111111-1111-4111-8111-111111111111";
    const capturedUnitId = "22222222-2222-4222-8222-222222222222";
    const generate = vi.fn(async () => ({
      interviewerText: "Follow up?",
      messageKind: "follow_up_question" as const,
      endCall: false,
    }));

    await expect(
      runRoomTurn(
        TOKEN,
        {
          contentText: "old answer",
          idempotencyKey: "turn-old",
          expectedUnitId: capturedUnitId,
        },
        {
          store: { ...store, activeUnit: async () => activeUnitId },
          resolveRoute: async () => llmRoute,
          generate,
        },
      ),
    ).rejects.toMatchObject({
      code: "invalid_state",
      message: "That answer no longer belongs to the current question and was not saved.",
    });
    expect(messages).toHaveLength(0);
    expect(generate).not.toHaveBeenCalled();
  });

  it("accepts an unseen answer captured in the active unit", async () => {
    const base = fakeStore();
    const sessionId = base.state().sessionId;
    const q1 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0);
    const activeUnitId = q1.entry.assessmentUnitId;
    if (!activeUnitId) throw new Error("expected an assessment unit");

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "new answer", idempotencyKey: "turn-new", expectedUnitId: activeUnitId },
      {
        store: base.store,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "Follow up?",
          messageKind: "follow_up_question" as const,
          endCall: false,
        }),
      },
    );

    expect(result.created).toBe(true);
    expect(base.messages.map((m) => `${m.speakerType}:${m.messageKind}`)).toEqual([
      "interviewer:primary_question",
      "candidate:candidate_response",
      "interviewer:follow_up_question",
    ]);
    expect(
      base.messages.find((m) => m.messageKind === "follow_up_question")?.assessmentUnitId,
    ).toBe(activeUnitId);
  });

  it("rolls back a keyless answer when a new unit opens between the read and the insert", async () => {
    const base = fakeStore();
    const capturedUnitId = "11111111-1111-4111-8111-111111111111";
    const newerUnitId = "22222222-2222-4222-8222-222222222222";
    let activeReads = 0;
    const generate = vi.fn(async () => ({
      interviewerText: "Should not be asked?",
      messageKind: "follow_up_question" as const,
      endCall: false,
    }));
    const store = {
      ...base.store,
      async activeUnit() {
        activeReads += 1;
        return activeReads === 1 ? capturedUnitId : newerUnitId;
      },
      async appendCandidate(
        sessionId: string,
        contentText: string,
        idempotencyKey: string | undefined,
        assessmentUnitId: string | null,
      ) {
        // The newer question wins the unit slot between runRoomTurn's read and
        // this locked insert; the answer would land in the closed unit.
        if (base.messages.length === 0) {
          await base.store.appendInterviewerWithNewUnit(sessionId, "Newer question?");
        }
        return base.store.appendCandidate(
          sessionId,
          contentText,
          idempotencyKey,
          assessmentUnitId,
        );
      },
    };

    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "stale answer", expectedUnitId: capturedUnitId },
        { store, resolveRoute: async () => llmRoute, generate },
      ),
    ).rejects.toMatchObject({ code: "invalid_state" });

    expect(generate).not.toHaveBeenCalled();
    expect(base.messages.filter((m) => m.speakerType === "candidate")).toHaveLength(0);
    expect(base.messages.filter((m) => m.messageKind === "primary_question")).toHaveLength(1);
  });

  it("keeps an answer when its own unit is the latest primary question before it", async () => {
    const base = fakeStore();
    const sessionId = base.state().sessionId;
    const q1 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0);
    const q2 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q2?", 1);
    expect(q1.entry.assessmentUnitId).not.toBeNull();
    const answerUnitId = q2.entry.assessmentUnitId;
    if (!answerUnitId) throw new Error("expected an assessment unit");
    const generate = vi.fn(async () => ({
      interviewerText: "Follow up?",
      messageKind: "follow_up_question" as const,
      endCall: false,
    }));

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "valid answer", expectedUnitId: answerUnitId },
      { store: base.store, resolveRoute: async () => llmRoute, generate },
    );

    expect(result.created).toBe(true);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(
      base.messages.filter((message) => message.speakerType === "candidate"),
    ).toHaveLength(1);
    expect(base.messages.some((message) => message.contentText === "valid answer")).toBe(true);
    expect(
      base.messages.find((message) => message.messageKind === "follow_up_question")
        ?.assessmentUnitId,
    ).toBe(answerUnitId);
  });

  it("rolls back a follow-up reply when a newer primary question opens after the answer", async () => {
    const base = fakeStore();
    const answerUnitId = "11111111-1111-4111-8111-111111111111";
    const newerUnitId = "22222222-2222-4222-8222-222222222222";
    const generate = vi.fn(async () => ({
      interviewerText: "Follow up?",
      messageKind: "follow_up_question" as const,
      endCall: false,
    }));
    const store = {
      ...base.store,
      activeUnit: async () => answerUnitId,
      async appendCandidate(
        sessionId: string,
        contentText: string,
        idempotencyKey: string | undefined,
        assessmentUnitId: string | null,
      ) {
        // A realtime interviewer line opens a newer unit between the answer's
        // locked insert and this turn's reply.
        await base.store.appendInterviewer(sessionId, "Q1?", "primary_question", answerUnitId);
        const candidate = await base.store.appendCandidate(
          sessionId,
          contentText,
          idempotencyKey,
          assessmentUnitId,
        );
        await base.store.appendInterviewer(sessionId, "Q2?", "primary_question", newerUnitId);
        return candidate;
      },
    };

    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "answer in the closed unit", expectedUnitId: answerUnitId },
        { store, resolveRoute: async () => llmRoute, generate },
      ),
    ).rejects.toMatchObject({ code: "invalid_state" });

    // The follow-up would attach to the unit the interviewer already left.
    expect(generate).toHaveBeenCalledTimes(1);
    expect(base.messages.filter((message) => message.speakerType === "candidate")).toHaveLength(0);
    expect(
      base.messages.filter((message) => message.messageKind === "follow_up_question"),
    ).toHaveLength(0);
    expect(
      base.messages.filter((message) => message.messageKind === "primary_question"),
    ).toHaveLength(2);
    expect(base.state().status).toBe("active");
  });

  it("does not complete when a newer primary question opens after the answer", async () => {
    const base = fakeStore();
    const answerUnitId = "11111111-1111-4111-8111-111111111111";
    const newerUnitId = "22222222-2222-4222-8222-222222222222";
    const complete = vi.fn(base.store.complete);
    const store = {
      ...base.store,
      complete,
      activeUnit: async () => answerUnitId,
      async appendCandidate(
        sessionId: string,
        contentText: string,
        idempotencyKey: string | undefined,
        assessmentUnitId: string | null,
      ) {
        await base.store.appendInterviewer(sessionId, "Q1?", "primary_question", answerUnitId);
        const candidate = await base.store.appendCandidate(
          sessionId,
          contentText,
          idempotencyKey,
          assessmentUnitId,
        );
        await base.store.appendInterviewer(sessionId, "Q2?", "primary_question", newerUnitId);
        return candidate;
      },
    };

    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "answer in the closed unit", expectedUnitId: answerUnitId },
        {
          store,
          resolveRoute: async () => llmRoute,
          generate: async () => ({
            interviewerText: "That is everything — thanks for your time.",
            messageKind: "transition" as const,
            endCall: true,
          }),
        },
      ),
    ).rejects.toMatchObject({ code: "invalid_state" });

    // The terminal decision must not end an interview whose newer question is
    // still unanswered, and the acknowledgement must not be stored at all.
    expect(complete).not.toHaveBeenCalled();
    expect(
      base.messages.filter((message) => message.messageKind === "acknowledgement"),
    ).toHaveLength(0);
    expect(base.state().status).toBe("active");
  });

  it("does not complete when a newer primary question opens after the closing reply is stored", async () => {
    const base = fakeStore();
    const answerUnitId = "11111111-1111-4111-8111-111111111111";
    const newerUnitId = "22222222-2222-4222-8222-222222222222";
    const complete = vi.fn(base.store.complete);
    const store = {
      ...base.store,
      complete,
      activeUnit: async () => answerUnitId,
      async appendCandidate(
        sessionId: string,
        contentText: string,
        idempotencyKey: string | undefined,
        assessmentUnitId: string | null,
      ) {
        await base.store.appendInterviewer(sessionId, "Q1?", "primary_question", answerUnitId);
        return base.store.appendCandidate(
          sessionId,
          contentText,
          idempotencyKey,
          assessmentUnitId,
        );
      },
      async appendInterviewer(
        sessionId: string,
        contentText: string,
        messageKind: "primary_question" | "follow_up_question" | "acknowledgement",
        unitId: string | null,
        idempotencyKey?: string | null,
        expectedOpenUnitId?: string | null,
      ) {
        const appended = await base.store.appendInterviewer(
          sessionId,
          contentText,
          messageKind,
          unitId,
          idempotencyKey,
          expectedOpenUnitId,
        );
        // A realtime line lands after the acknowledgement write but before the
        // session completes.
        await base.store.appendInterviewer(sessionId, "Q2?", "primary_question", newerUnitId);
        return appended;
      },
    };

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "answer in the closed unit", expectedUnitId: answerUnitId },
      {
        store,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "That is everything — thanks for your time.",
          messageKind: "transition" as const,
          endCall: true,
        }),
      },
    );

    // The acknowledgment is already durable, but the newer question is still
    // unanswered: the locked completion sees it and leaves the interview active.
    expect(result.endCall).toBe(false);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith(base.state().sessionId, {
      afterCandidateSequence: 2,
      turnToken: expect.any(String),
    });
    expect(base.state().status).toBe("active");
    expect(
      base.messages.filter((message) => message.messageKind === "acknowledgement"),
    ).toHaveLength(1);
  });

  it("returns no farewell audio when a newer question supersedes the closing reply", async () => {
    const base = fakeStore();
    const complete = vi.fn(base.store.complete);
    const ttsRoute: ProviderRoute = {
      providerName: "openai",
      providerType: "preset",
      baseUrl: "https://x/v1",
      modelId: "tts-1",
      apiKey: "k",
    };
    const synthesize = vi.fn(async () => {
      // A realtime question lands after the acknowledgement write while the
      // closing reply's audio is being synthesized.
      await base.store.appendInterviewerWithNewUnit(
        base.state().sessionId,
        "Actually, one more question?",
        0,
      );
      return {
        bytes: new Uint8Array([1, 2]),
        mimeType: "audio/mpeg" as const,
      };
    });

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "answer one" },
      {
        store: { ...base.store, complete },
        resolveRoute: async () => llmRoute,
        tts: {
          resolveRoute: async () => ttsRoute,
          synthesize,
        },
        generate: async () => ({
          interviewerText: "Thanks for your time.",
          messageKind: "transition" as const,
          endCall: true,
        }),
      },
    );

    // Synthesis really ran and produced audio before the newer question landed.
    expect(synthesize).toHaveBeenCalledTimes(1);
    // The room did not close, so its farewell must not play over the newer
    // question; the client falls back to the latest interviewer message.
    expect(result.endCall).toBe(false);
    expect(result.audioBase64).toBeNull();
    expect(result.audioMimeType).toBeNull();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(base.state().status).toBe("active");
    expect(
      base.messages.some((message) => message.contentText === "Actually, one more question?"),
    ).toBe(true);
  });

  it("re-checks the turn claim after the supersession read before rolling back", async () => {
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const base = fakeStore();
      const complete = vi.fn(base.store.complete);
      let reads = 0;
      const store: RoomStore = {
        ...base.store,
        complete,
        async messages() {
          reads += 1;
          if (reads === 2) {
            // A's lease expires while completeTurn reads the transcript. B
            // takes the session over and opens a newer question first.
            now += 121_000;
            await runRoomTurn(
              TOKEN,
              { contentText: "answer B", idempotencyKey: "turn-2" },
              {
                store: base.store,
                resolveRoute: async () => llmRoute,
                generate: async () => ({
                  interviewerText: "Newer question?",
                  messageKind: "primary_question" as const,
                  endCall: false,
                }),
              },
            );
          }
          return base.store.messages(base.state().sessionId);
        },
      };

      await expect(
        runRoomTurn(
          TOKEN,
          { contentText: "answer A", idempotencyKey: "turn-1" },
          {
            store,
            resolveRoute: async () => llmRoute,
            generate: async () => ({
              interviewerText: "Follow up to A?",
              messageKind: "follow_up_question" as const,
              endCall: false,
            }),
          },
        ),
      ).rejects.toMatchObject({ code: "turn_pending" });

      // A lost its claim, so it must not roll back the candidate row that the
      // newer turn may already be answering.
      expect(base.messages.some((message) => message.contentText === "answer A")).toBe(true);
      expect(complete).not.toHaveBeenCalled();
      expect(base.state().status).toBe("active");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("does not complete after the turn claim is taken over during synthesis", async () => {
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const ttsRoute: ProviderRoute = {
      providerName: "openai",
      providerType: "preset",
      baseUrl: "https://x/v1",
      modelId: "tts-1",
      apiKey: "k",
    };
    try {
      const base = fakeStore();
      const complete = vi.fn(base.store.complete);
      const store: RoomStore = { ...base.store, complete };

      await expect(
        runRoomTurn(
          TOKEN,
          { contentText: "answer A", idempotencyKey: "turn-1" },
          {
            store,
            resolveRoute: async () => llmRoute,
            tts: {
              resolveRoute: async () => ttsRoute,
              synthesize: async () => {
                // A's lease expires while the closing reply is synthesized; B
                // takes over and asks a newer question before A can close.
                now += 121_000;
                await runRoomTurn(
                  TOKEN,
                  { contentText: "answer B", idempotencyKey: "turn-2" },
                  {
                    store: base.store,
                    resolveRoute: async () => llmRoute,
                    generate: async () => ({
                      interviewerText: "Newer question?",
                      messageKind: "primary_question" as const,
                      endCall: false,
                    }),
                  },
                );
                return {
                  bytes: new Uint8Array([1]),
                  mimeType: "audio/mpeg" as const,
                };
              },
            },
            generate: async () => ({
              interviewerText: "Thanks for your time.",
              messageKind: "transition" as const,
              endCall: true,
            }),
          },
        ),
      ).rejects.toMatchObject({ code: "turn_pending" });

      expect(complete).not.toHaveBeenCalled();
      expect(base.state().status).toBe("active");
      expect(
        base.messages.some((message) => message.contentText === "Thanks for your time."),
      ).toBe(true);
      expect(
        base.messages.some((message) => message.contentText === "Newer question?"),
      ).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("rejects resuming a stored answer that a newer unit has superseded", async () => {
    const base = fakeStore({
      ...context,
      status: "active",
      plannedQuestions: ["Q1?"],
    });
    const sessionId = base.state().sessionId;
    const q1 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0);
    // Seed the question and the keyed answer through the SAME store the turn
    // uses, so a regression rollback would actually remove "answer A".
    await base.store.appendCandidate(
      sessionId,
      "answer A",
      "turn-a",
      q1.entry.assessmentUnitId,
    );
    // A newer turn's opening carries its own reply key (current code).
    await base.store.appendInterviewerWithNewUnit(sessionId, "Q2?", 1, "reply-q2");
    const generate = vi.fn(async () => ({
      interviewerText: "Late reply",
      messageKind: "follow_up_question" as const,
      endCall: false,
    }));

    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "answer A", idempotencyKey: "turn-a" },
        {
          store: base.store,
          resolveRoute: async () => llmRoute,
          generate,
        },
      ),
    ).rejects.toMatchObject({ code: "invalid_state" });

    // The old answer is not the tail of the transcript anymore; generating here
    // would attach its follow-up to Q2's unit. Keep the answer for retry and
    // write no follow-up.
    expect(generate).not.toHaveBeenCalled();
    expect(base.messages.map((message) => message.contentText)).toEqual([
      "Q1?",
      "answer A",
      "Q2?",
    ]);
    expect(
      base.messages.filter((message) => message.messageKind === "follow_up_question"),
    ).toHaveLength(0);
  });

  it("replays a legacy keyless primary question that follows a keyed answer", async () => {
    const base = fakeStore({ ...context, status: "active" });
    const sessionId = base.state().sessionId;
    await base.store.appendCandidate(sessionId, "answer A", "turn-a", null);
    // Rows written before reply keys existed: the answer's stored reply is a
    // keyless primary question from the previous deployment. It is still the
    // answer's reply, not a newer turn's opening.
    await base.store.appendInterviewerWithNewUnit(sessionId, "Legacy Q2?");
    const generate = vi.fn(async () => {
      throw new Error("must not generate for a stored legacy reply");
    });

    const replay = await runRoomTurn(
      TOKEN,
      { contentText: "answer A", idempotencyKey: "turn-a" },
      { store: base.store, resolveRoute: async () => llmRoute, generate },
    );

    expect(generate).not.toHaveBeenCalled();
    expect(replay).toMatchObject({ created: false, endCall: false });
    expect(replay.messages.map((message) => message.contentText)).toEqual([
      "answer A",
      "Legacy Q2?",
    ]);
    expect(replay.deferredInterviewerSequenceNumber).toBe(2);
    expect(base.state().status).toBe("active");
  });

  it("keeps an answered candidate when its reply lands between the conflict lookup and rollback", async () => {
    const base = fakeStore({ ...context, status: "active", plannedQuestions: ["Q1?"] });
    const sessionId = base.state().sessionId;
    const q1 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");

    let lookups = 0;
    const store: RoomStore = {
      ...base.store,
      // Another instance wins the race for this turn's reply write.
      async appendInterviewer() {
        throw new UnitConflictError();
      },
      async findReplyByKey(sessionId, idempotencyKey) {
        lookups += 1;
        if (lookups === 1) {
          // The reply is stored immediately AFTER the pre-rollback lookup
          // misses it, but before the rollback takes the session-row lock.
          await base.store.appendInterviewer(
            sessionId,
            "Stored reply",
            "follow_up_question",
            unitId,
            idempotencyKey,
          );
          return null;
        }
        return base.store.findReplyByKey(sessionId, idempotencyKey);
      },
    };

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "answer A", idempotencyKey: "turn-1" },
      {
        store,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "Generated reply",
          messageKind: "follow_up_question" as const,
          endCall: false,
        }),
      },
    );

    expect(lookups).toBeGreaterThanOrEqual(2);
    expect(result).toMatchObject({ created: false, endCall: false });
    // The answered candidate survives; the stored reply is replayed instead of
    // deleting the answer and rejecting the turn.
    expect(base.messages.map((message) => message.contentText)).toEqual([
      "Q1?",
      "answer A",
      "Stored reply",
    ]);
    expect(result.messages.at(-1)?.contentText).toBe("Stored reply");
  });

  it("returns endCall when another request completed the room before this terminal turn", async () => {
    const base = fakeStore({ ...context, status: "active" });
    const sessionId = base.state().sessionId;
    await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const complete = vi.fn(base.store.complete);
    const store: RoomStore = {
      ...base.store,
      complete,
      async appendInterviewer(sessionId, contentText, messageKind, unitId, idempotencyKey, expectedOpenUnitId) {
        const appended = await base.store.appendInterviewer(
          sessionId,
          contentText,
          messageKind,
          unitId,
          idempotencyKey,
          expectedOpenUnitId,
        );
        // Another request completes the room before this turn's own completion.
        await base.store.complete(sessionId);
        return appended;
      },
    };

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "answer A", idempotencyKey: "turn-1" },
      {
        store,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "That concludes the interview.",
          messageKind: "transition" as const,
          endCall: true,
        }),
      },
    );

    expect(result.endCall).toBe(true);
    expect(result.deferredInterviewerSequenceNumber).toBe(
      result.messages.at(-1)?.sequenceNumber,
    );
    expect(complete).toHaveBeenCalledTimes(1);
    expect(base.state().status).toBe("completed");
  });

  it("reports the stored reply sequence eligible for deferred audio", async () => {
    const followUp = fakeStore({
      ...context,
      status: "active",
      plannedQuestions: ["Q1?", "Q2?"],
    });
    const followUpSessionId = followUp.state().sessionId;
    const q1 = await followUp.store.appendInterviewerWithNewUnit(
      followUpSessionId,
      "Q1?",
      0,
      "reply-q1",
    );
    const followUpResult = await runRoomTurn(
      TOKEN,
      { contentText: "my answer" },
      {
        store: followUp.store,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "Tell me more.",
          messageKind: "follow_up_question" as const,
          endCall: false,
        }),
      },
    );
    const storedFollowUp = followUpResult.messages.at(-1);
    expect(storedFollowUp).toMatchObject({
      speakerType: "interviewer",
      messageKind: "follow_up_question",
      contentText: "Tell me more.",
      assessmentUnitId: q1.entry.assessmentUnitId,
    });
    expect(followUpResult.audioBase64).toBeNull();
    expect(followUpResult.deferredInterviewerSequenceNumber).toBe(
      storedFollowUp?.sequenceNumber,
    );

    const farewell = fakeStore();
    const farewellResult = await runRoomTurn(
      TOKEN,
      { contentText: "Thanks for the interview." },
      {
        store: farewell.store,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "That concludes the interview.",
          messageKind: "transition" as const,
          endCall: true,
        }),
      },
    );
    expect(farewellResult.endCall).toBe(true);
    expect(farewellResult.deferredInterviewerSequenceNumber).toBe(
      farewellResult.messages.at(-1)?.sequenceNumber,
    );
  });

  it("requires the stored candidate's unit to equal the active unit, null included", async () => {
    const base = fakeStore({ ...context, status: "active", plannedQuestions: ["Q1?"] });
    const sessionId = base.state().sessionId;
    const q1 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    expect(q1.entry.assessmentUnitId).toBeTruthy();
    // A candidate stored without a unit is stale once Q1 has opened; the old
    // null-means-open shortcut would wrongly resume it against Q1.
    await base.store.appendCandidate(sessionId, "answer with no unit", "turn-null", null);
    const generate = vi.fn(async () => ({
      interviewerText: "Must not be generated",
      messageKind: "follow_up_question" as const,
      endCall: false,
    }));

    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "answer with no unit", idempotencyKey: "turn-null" },
        { store: base.store, resolveRoute: async () => llmRoute, generate },
      ),
    ).rejects.toMatchObject({ code: "invalid_state" });
    expect(generate).not.toHaveBeenCalled();

    // An already-saved reply still replays even when its unit no longer matches;
    // the resumability guard only gates NEW generation.
    const replayBase = fakeStore({ ...context, status: "active", plannedQuestions: ["Q1?"] });
    const replaySessionId = replayBase.state().sessionId;
    const replayQ1 = await replayBase.store.appendInterviewerWithNewUnit(
      replaySessionId,
      "Q1?",
      0,
      "reply-q1",
    );
    await replayBase.store.appendCandidate(
      replaySessionId,
      "answered with no unit",
      "turn-null-reply",
      null,
    );
    await replayBase.store.appendInterviewer(
      replaySessionId,
      "Stored reply",
      "follow_up_question",
      replayQ1.entry.assessmentUnitId,
      replyIdempotencyKey("turn-null-reply"),
      replayQ1.entry.assessmentUnitId,
      { candidateIdempotencyKey: "turn-null-reply", terminalDecision: false },
    );
    const replayGenerate = vi.fn(async () => {
      throw new Error("must replay the stored reply");
    });
    const replay = await runRoomTurn(
      TOKEN,
      { contentText: "answered with no unit", idempotencyKey: "turn-null-reply" },
      { store: replayBase.store, resolveRoute: async () => llmRoute, generate: replayGenerate },
    );
    expect(replayGenerate).not.toHaveBeenCalled();
    expect(replay.messages.at(-1)?.contentText).toBe("Stored reply");
    expect(replay).toMatchObject({ created: false, endCall: false });
  });

  it("rejects a resumed answer when a newer question opens while its reply generates", async () => {
    const base = fakeStore({
      ...context,
      status: "active",
      plannedQuestions: ["Q1?"],
    });
    const sessionId = base.state().sessionId;
    const q1 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0);
    await base.store.appendCandidate(
      sessionId,
      "answer A",
      "turn-a",
      q1.entry.assessmentUnitId,
    );
    const generate = vi.fn(async () => {
      // A realtime question lands after the resumability check.
      await base.store.appendInterviewerWithNewUnit(sessionId, "Q2?", 1);
      return {
        interviewerText: "Late follow-up?",
        messageKind: "follow_up_question" as const,
        endCall: false,
      };
    });

    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "answer A", idempotencyKey: "turn-a" },
        {
          store: base.store,
          resolveRoute: async () => llmRoute,
          generate,
        },
      ),
    ).rejects.toMatchObject({ code: "invalid_state" });

    expect(generate).toHaveBeenCalledTimes(1);
    // The row belongs to the earlier attempt, so this attempt must retain it
    // for retry instead of rolling it back, and must not store the stale reply.
    expect(base.messages.map((message) => message.contentText)).toEqual([
      "Q1?",
      "answer A",
      "Q2?",
    ]);
    expect(
      base.messages.filter((message) => message.messageKind === "follow_up_question"),
    ).toHaveLength(0);
  });

  it("does not complete a resumed answer superseded after its closing reply is stored", async () => {
    const { store, state } = fakeStore({ ...context, status: "active" });
    const seeded = await store.appendInterviewerWithNewUnit(state().sessionId, "Q1?", 0);
    await store.appendCandidate(
      state().sessionId,
      "answer A",
      "turn-1",
      seeded.entry.assessmentUnitId,
    );
    const complete = vi.fn(store.complete);
    const storeWithSpy = {
      ...store,
      complete,
      async appendInterviewer(
        sessionId: string,
        contentText: string,
        messageKind: "primary_question" | "follow_up_question" | "acknowledgement",
        unitId: string | null,
        idempotencyKey?: string | null,
        expectedOpenUnitId?: string | null,
      ) {
        const appended = await store.appendInterviewer(
          sessionId,
          contentText,
          messageKind,
          unitId,
          idempotencyKey,
          expectedOpenUnitId,
        );
        // A realtime question lands after the acknowledgement write but before
        // the resumed turn's locked completion check.
        await store.appendInterviewerWithNewUnit(sessionId, "Q2?", 1);
        return appended;
      },
    };

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "answer A", idempotencyKey: "turn-1" },
      {
        store: storeWithSpy,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "Thanks for your time.",
          messageKind: "transition" as const,
          endCall: true,
        }),
      },
    );

    // The resumed row is superseded by an unanswered question, so the locked
    // completion returns "superseded" and leaves the room active.
    expect(result.endCall).toBe(false);
    // The farewell was rejected as superseded: the client must suppress it.
    expect(result.deferredInterviewerSequenceNumber).toBeNull();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith(state().sessionId, {
      afterCandidateSequence: 2,
      turnToken: expect.any(String),
    });
    expect(state().status).toBe("active");
    expect(
      (await store.messages(state().sessionId)).some(
        (message) => message.contentText === "answer A",
      ),
    ).toBe(true);
  });

  it("does not complete when a realtime follow-up lands after the closing reply", async () => {
    const { store, state } = fakeStore({
      ...context,
      status: "active",
      plannedQuestions: ["Q1?"],
    });
    const seeded = await store.appendInterviewerWithNewUnit(state().sessionId, "Q1?", 0);
    const unitId = seeded.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");
    const answer = await store.appendCandidate(
      state().sessionId,
      "answer A",
      "turn-1",
      unitId,
    );
    const complete = vi.fn(store.complete);
    const storeWithSpy = {
      ...store,
      complete,
      async appendInterviewer(
        sessionId: string,
        contentText: string,
        messageKind: "primary_question" | "follow_up_question" | "acknowledgement",
        assessmentUnitId: string | null,
        idempotencyKey?: string | null,
        expectedOpenUnitId?: string | null,
        options?: {
          turnToken?: string;
          candidateIdempotencyKey?: string;
          terminalDecision?: boolean;
        },
      ) {
        const appended = await store.appendInterviewer(
          sessionId,
          contentText,
          messageKind,
          assessmentUnitId,
          idempotencyKey,
          expectedOpenUnitId,
          options,
        );
        // A realtime follow-up lands after the closing acknowledgement write but
        // before the resumed turn's locked completion check.
        await store.appendInterviewer(
          sessionId,
          "One more example?",
          "follow_up_question",
          unitId,
        );
        return appended;
      },
    };

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "answer A", idempotencyKey: "turn-1" },
      {
        store: storeWithSpy,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "Thanks for your time.",
          messageKind: "transition" as const,
          endCall: true,
        }),
      },
    );

    // The follow-up is unanswered, so the closing acknowledgement is superseded:
    // the room stays active and the farewell is neither inline nor deferred.
    expect(result.endCall).toBe(false);
    expect(result.messages.some((message) => message.contentText === "One more example?")).toBe(
      true,
    );
    expect(result.deferredInterviewerSequenceNumber).toBeNull();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith(state().sessionId, {
      afterCandidateSequence: answer.entry.sequenceNumber,
      turnToken: expect.any(String),
    });
    expect(state().status).toBe("active");
  });

  it("ignores expectedUnitId when a stored key is replayed", async () => {
    const { store, state } = fakeStore({
      ...context,
      questionCount: 2,
      plannedQuestions: ["Planned one?", "Planned two?"],
    });
    await runOpeningTurn(TOKEN, { store });
    const first = await runRoomTurn(
      TOKEN,
      { contentText: "saved answer", idempotencyKey: "turn-1" },
      {
        store,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "Follow up?",
          messageKind: "follow_up_question" as const,
          endCall: false,
        }),
      },
    );
    expect(first.created).toBe(true);

    // A later question moves the room to the next unit.
    await store.appendInterviewerWithNewUnit(state().sessionId, "Planned two?");

    // The retry carries a hint, but the stored key already owns its candidate
    // row and must replay instead of being re-checked against the new unit.
    const replay = await runRoomTurn(
      TOKEN,
      {
        contentText: "saved answer",
        idempotencyKey: "turn-1",
        expectedUnitId: "44444444-4444-4444-8444-444444444444",
      },
      {
        store,
        resolveRoute: async () => {
          throw new Error("must not resolve the LLM for a stored key");
        },
        generate: async () => {
          throw new Error("must not generate for a stored key");
        },
      },
    );

    expect(replay).toMatchObject({ created: false, endCall: false });
    expect(replay.messages.map((m) => m.contentText).slice(-3)).toEqual([
      "saved answer",
      "Follow up?",
      "Planned two?",
    ]);
  });

  it("maps a completion-won candidate rejection to invalid_state", async () => {
    const { store } = fakeStore();
    const deps = {
      store: {
        ...store,
        appendCandidate: async () => {
          throw new InterviewError("invalid_state", "This interview is not accepting turns.");
        },
      },
      resolveRoute: async () => llmRoute,
      generate: async () => {
        throw new Error("must not generate after completion wins");
      },
    };

    await expect(
      runRoomTurn(TOKEN, { contentText: "late", idempotencyKey: "late-turn" }, deps),
    ).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("attaches interviewer audio and never lets a voice failure break the turn", async () => {
    const { store } = fakeStore();
    const base = {
      store,
      resolveRoute: async () => llmRoute,
      generate: async () => ({ interviewerText: "Tell me more.", messageKind: "follow_up_question" as const, endCall: false }),
    };
    const ttsRoute: ProviderRoute = { providerName: "fish-audio", providerType: "preset", baseUrl: "https://api.fish.audio", modelId: "s3-pro-free", apiKey: "k" };

    const withAudio = await runRoomTurn(TOKEN, { contentText: "my answer" }, {
      ...base,
      tts: {
        resolveRoute: async () => ttsRoute,
        synthesize: async () => ({ bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/mpeg" as const }),
      },
    });
    expect(withAudio.audioBase64).toBe(Buffer.from([1, 2, 3]).toString("base64"));
    expect(withAudio.audioMimeType).toBe("audio/mpeg");
    expect(withAudio.messages).toHaveLength(2);

    const failedVoice = await runRoomTurn(TOKEN, { contentText: "another answer" }, {
      ...base,
      tts: { resolveRoute: async () => ttsRoute, synthesize: async () => { throw new Error("voice down"); } },
    });
    expect(failedVoice.audioBase64).toBeNull();
    expect(failedVoice.audioMimeType).toBeNull();
    expect(failedVoice.messages).toHaveLength(4); // turn text still persisted
  });

  it("suppresses audio when a later question lands before the reply is returned", async () => {
    const base = fakeStore({
      ...context,
      status: "active",
      plannedQuestions: ["Q1?", "Q2?"],
    });
    const sessionId = base.state().sessionId;
    const q1 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");
    await base.store.appendCandidate(sessionId, "answer A", "turn-1", unitId);
    const ttsRoute: ProviderRoute = {
      providerName: "openai",
      providerType: "preset",
      baseUrl: "https://x/v1",
      modelId: "tts-1",
      apiKey: "k",
    };
    const synthesize = vi.fn(async () => {
      // A newer primary question is stored after this reply during synthesis.
      await base.store.appendInterviewerWithNewUnit(sessionId, "Q2?", 1, "reply-q2");
      return { bytes: new Uint8Array([9]), mimeType: "audio/mpeg" as const };
    });

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "answer A", idempotencyKey: "turn-1" },
      {
        store: base.store,
        resolveRoute: async () => llmRoute,
        tts: { resolveRoute: async () => ttsRoute, synthesize },
        generate: async () => ({
          interviewerText: "Follow up?",
          messageKind: "follow_up_question" as const,
          endCall: false,
        }),
      },
    );

    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(result.messages.some((message) => message.contentText === "Q2?")).toBe(true);
    // The reply is no longer the transcript tail: neither inline nor deferred
    // audio may play over the newer question the client receives.
    expect(result.audioBase64).toBeNull();
    expect(result.audioMimeType).toBeNull();
    expect(result.deferredInterviewerSequenceNumber).toBeNull();
  });

  it("rejects a custom-mode turn with no TTS deps before persisting anything", async () => {
    const { store, messages } = fakeStore({ ...context, runtimeMode: "custom" });
    const generate = vi.fn(async () => ({
      interviewerText: "Q1?", messageKind: "primary_question" as const, endCall: false,
    }));

    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "hello", idempotencyKey: "turn-1" },
        { store, resolveRoute: async () => llmRoute, generate },
      ),
    ).rejects.toMatchObject({
      code: "tts_unavailable",
      message: expect.stringContaining("Speech output is not configured"),
    });
    expect(messages).toHaveLength(0);
    expect(generate).not.toHaveBeenCalled();
  });

  it("rejects a custom-mode turn when TTS resolution returns null", async () => {
    const { store, messages } = fakeStore({ ...context, runtimeMode: "custom" });
    const generate = vi.fn(async () => ({
      interviewerText: "Q1?", messageKind: "primary_question" as const, endCall: false,
    }));

    await expect(
      runRoomTurn(TOKEN, { contentText: "hello", idempotencyKey: "turn-1" }, {
        store,
        resolveRoute: async () => llmRoute,
        generate,
        tts: {
          resolveRoute: async () => null,
          synthesize: async () => { throw new Error("must not synthesize"); },
        },
      }),
    ).rejects.toMatchObject({ code: "tts_unavailable" });
    expect(messages).toHaveLength(0);
    expect(generate).not.toHaveBeenCalled();
  });

  it("rejects a custom-mode turn on an unsupported TTS wire", async () => {
    const { store, messages } = fakeStore({ ...context, runtimeMode: "custom" });
    const unsupported: ProviderRoute = {
      providerName: "no-voice", providerType: "preset", baseUrl: "https://x/v1", modelId: "m", apiKey: "k",
    };
    await expect(
      runRoomTurn(TOKEN, { contentText: "hello" }, {
        store,
        resolveRoute: async () => llmRoute,
        generate: async () => ({ interviewerText: "Q1?", messageKind: "primary_question" as const, endCall: false }),
        tts: { resolveRoute: async () => unsupported, synthesize: async () => { throw new Error("must not synthesize"); } },
      }),
    ).rejects.toMatchObject({ code: "tts_unavailable" });
    expect(messages).toHaveLength(0);
  });

  it("replays a stored custom-mode reply after TTS configuration is removed before the retry", async () => {
    const { store, messages } = fakeStore({ ...context, runtimeMode: "custom" });
    const ttsRoute: ProviderRoute = {
      providerName: "fish-audio", providerType: "preset", baseUrl: "https://api.fish.audio", modelId: "s3-pro-free", apiKey: "k",
    };
    const generate = vi.fn(async () => ({
      interviewerText: "Stored question?", messageKind: "primary_question" as const, endCall: false,
    }));
    const first = await runRoomTurn(
      TOKEN,
      { contentText: "hello", idempotencyKey: "stored-turn" },
      {
        store,
        resolveRoute: async () => llmRoute,
        generate,
        tts: {
          resolveRoute: async () => ttsRoute,
          synthesize: async () => ({ bytes: new Uint8Array([1]), mimeType: "audio/mpeg" as const }),
        },
      },
    );
    expect(first.created).toBe(true);
    expect(messages).toHaveLength(2);

    // Simulate TTS config being removed before the retry: no tts deps at all.
    // The stored reply must still be replayed, not rejected as tts_unavailable.
    const replayGenerate = vi.fn(async () => {
      throw new Error("must not generate on replay");
    });
    const replay = await runRoomTurn(
      TOKEN,
      { contentText: "hello", idempotencyKey: "stored-turn" },
      {
        store,
        resolveRoute: async () => { throw new Error("must not resolve LLM on replay"); },
        generate: replayGenerate,
      },
    );
    expect(replay).toMatchObject({
      created: false,
      endCall: false,
      audioBase64: null,
      audioMimeType: null,
    });
    expect(replay.messages.map((m) => m.contentText)).toEqual(["hello", "Stored question?"]);
    expect(messages).toHaveLength(2);
    expect(replayGenerate).not.toHaveBeenCalled();

    // A genuinely new turn still fails closed for TTS before any write.
    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "new answer", idempotencyKey: "new-turn" },
        { store, resolveRoute: async () => llmRoute, generate: replayGenerate },
      ),
    ).rejects.toMatchObject({ code: "tts_unavailable" });
    expect(messages).toHaveLength(2);
  });

  it("keeps the exact wire MIME type for an audio-bearing custom-mode turn", async () => {
    const { store } = fakeStore({ ...context, runtimeMode: "custom" });
    const ttsRoute: ProviderRoute = {
      providerName: "fish-audio", providerType: "preset", baseUrl: "https://api.fish.audio", modelId: "s3-pro-free", apiKey: "k",
    };
    const result = await runRoomTurn(TOKEN, { contentText: "my answer" }, {
      store,
      resolveRoute: async () => llmRoute,
      generate: async () => ({ interviewerText: "Tell me more.", messageKind: "follow_up_question" as const, endCall: false }),
      tts: {
        resolveRoute: async () => ttsRoute,
        synthesize: async () => ({ bytes: new Uint8Array([4, 5]), mimeType: "audio/wav" as const }),
      },
    });
    expect(result.audioBase64).toBe(Buffer.from([4, 5]).toString("base64"));
    expect(result.audioMimeType).toBe("audio/wav");
  });

  it("resolves a typed turn's LLM mode-agnostically in a realtime session", async () => {
    // Regression: the session mode governs the interviewer pipeline, but a typed
    // answer is composed (LLM + TTS). A preset_realtime session must still route
    // its LLM through the row that serves `llm`, not a realtime-scoped lookup
    // that throws not_found because the realtime row carries no llm capability.
    configMocks.resolveForOutboundCall.mockReset();
    configMocks.resolveForOutboundCall.mockResolvedValue(llmRoute);
    const { store, messages } = fakeStore({ ...context, runtimeMode: "preset_realtime" });

    const result = await runRoomTurn(TOKEN, { contentText: "my answer" }, {
      store,
      generate: async () => ({
        interviewerText: "Tell me more.",
        messageKind: "follow_up_question" as const,
        endCall: false,
      }),
    });

    expect(configMocks.resolveForOutboundCall).toHaveBeenCalledWith(
      context.userId,
      "llm",
      { ignoreActiveMode: true, requireValidated: true },
    );
    expect(result.messages).toHaveLength(2);
    expect(messages).toHaveLength(2);
  });

  it("keeps legacy text-only turns for non-custom sessions", async () => {
    const { store, messages } = fakeStore({ ...context, runtimeMode: "preset_realtime" });
    const result = await runRoomTurn(TOKEN, { contentText: "my answer" }, {
      store,
      resolveRoute: async () => llmRoute,
      generate: async () => ({ interviewerText: "Tell me more.", messageKind: "follow_up_question" as const, endCall: false }),
    });
    expect(result.audioBase64).toBeNull();
    expect(result.audioMimeType).toBeNull();
    expect(messages).toHaveLength(2);
  });

  it("stores a closing transition as an acknowledgement with no assessment unit", async () => {
    const { store, messages, units } = fakeStore();
    const result = await runRoomTurn(
      TOKEN,
      { contentText: "Thanks for the interview." },
      {
        store,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "That is everything — thanks for your time.",
          messageKind: "transition" as const,
          endCall: true,
        }),
      },
    );

    const reply = messages[messages.length - 1];
    // "transition" is not in the message_kind domain: it is stored as a
    // conversational acknowledgement and never independently evaluated.
    expect(reply?.messageKind).toBe("acknowledgement");
    expect(reply?.assessmentUnitId).toBeNull();
    expect(units).toHaveLength(0);
    expect(result.endCall).toBe(true);
  });

  it("opens an assessment unit when the very first reply is a follow-up", async () => {
    const { store, messages, units } = fakeStore();
    await runRoomTurn(
      TOKEN,
      { contentText: "I have been working as a developer." },
      {
        store,
        resolveRoute: async () => llmRoute,
        generate: async () => ({
          interviewerText: "Can you tell me more about that?",
          messageKind: "follow_up_question" as const,
          endCall: false,
        }),
      },
    );

    // A follow-up with no active unit would leave the question unassessable.
    expect(units).toHaveLength(1);
    expect(messages[messages.length - 1]?.messageKind).toBe("primary_question");
    expect(messages[messages.length - 1]?.assessmentUnitId).toBe(units[0]?.id);
  });

  it("rejects unknown links and interviews that are not in a joinable state", async () => {
    const { store } = fakeStore();
    const missing = fakeStore({ ...context, status: "completed" });
    const deps = { resolveRoute: async () => llmRoute, generate: async () => ({ interviewerText: "x", messageKind: "follow_up_question" as const, endCall: true }) };

    await expect(runRoomTurn("bad", { contentText: "hi" }, { ...deps, store: { ...store, context: async () => null } })).rejects.toMatchObject({ code: "invitation_not_found" });
    await expect(runRoomTurn(TOKEN, { contentText: "hi" }, { ...deps, store: missing.store })).rejects.toMatchObject({ code: "invalid_state" });
    await expect(runRoomTurn(TOKEN, { contentText: "" }, { ...deps, store })).rejects.toBeInstanceOf(RoomError);
  });

  it("preserves an answered candidate and replays its reply when a newer question races the rollback", async () => {
    const base = fakeStore();
    const answerUnitId = "11111111-1111-4111-8111-111111111111";
    const newerUnitId = "22222222-2222-4222-8222-222222222222";
    const generate = vi.fn(async () => ({
      interviewerText: "Generated follow-up",
      messageKind: "follow_up_question" as const,
      endCall: false,
    }));
    const store: RoomStore = {
      ...base.store,
      activeUnit: async () => answerUnitId,
      async appendCandidate(
        sessionId,
        contentText,
        idempotencyKey,
        assessmentUnitId,
        options,
      ) {
        await base.store.appendInterviewer(
          sessionId,
          "Q1?",
          "primary_question",
          answerUnitId,
        );
        const candidate = await base.store.appendCandidate(
          sessionId,
          contentText,
          idempotencyKey,
          assessmentUnitId,
          options,
        );
        await base.store.appendInterviewer(
          sessionId,
          "Q2?",
          "primary_question",
          newerUnitId,
        );
        return candidate;
      },
      async rollbackCandidate(sessionId, idempotencyKey, options) {
        // Another instance stored this turn's reply after the newer question
        // but before the rollback. The rollback must then preserve the answer.
        if (options?.unlessReplyKey) {
          await base.store.appendInterviewer(
            sessionId,
            "Stored answer",
            "follow_up_question",
            answerUnitId,
            options.unlessReplyKey,
          );
        }
        return base.store.rollbackCandidate(sessionId, idempotencyKey, options);
      },
    };

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "answer in the closed unit", idempotencyKey: "answered-1" },
      { store, resolveRoute: async () => llmRoute, generate },
    );

    expect(result).toMatchObject({ created: false, endCall: false });
    expect(generate).toHaveBeenCalledTimes(1);
    // The answered candidate survives and the stored reply is replayed; the
    // generated follow-up was never persisted.
    expect(
      base.messages.filter((message) => message.speakerType === "candidate"),
    ).toHaveLength(1);
    expect(base.messages.some((message) => message.contentText === "Stored answer")).toBe(true);
    expect(base.messages.some((message) => message.contentText === "Generated follow-up")).toBe(
      false,
    );
  });

  it("names a replayed reply for deferred audio only while it is still the tail", async () => {
    const base = fakeStore({ ...context, status: "active" });
    const sessionId = base.state().sessionId;
    const q1 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");
    await base.store.appendCandidate(sessionId, "my answer", "turn-1", unitId, {});
    await base.store.appendInterviewer(
      sessionId,
      "Follow up?",
      "follow_up_question",
      unitId,
      replyIdempotencyKey("turn-1"),
      unitId,
      { candidateIdempotencyKey: "turn-1", terminalDecision: false },
    );
    let reads = 0;
    const store: RoomStore = {
      ...base.store,
      async messages(sessionId) {
        const rows = await base.store.messages(sessionId);
        // A newer question lands after the replay's history read but before the
        // final snapshot the response returns.
        if (reads === 0) {
          reads += 1;
          await base.store.appendInterviewerWithNewUnit(sessionId, "Q2?", 1, "reply-q2");
        }
        return rows;
      },
    };
    const generate = vi.fn(async () => {
      throw new Error("must not generate for a stored reply");
    });

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "my answer", idempotencyKey: "turn-1" },
      { store, resolveRoute: async () => llmRoute, generate },
    );

    expect(generate).not.toHaveBeenCalled();
    // The returned transcript includes the newer question, so naming the older
    // follow-up would play it over a question the interviewer never asked last.
    expect(result.messages.some((m) => m.contentText === "Q2?")).toBe(true);
    expect(result.deferredInterviewerSequenceNumber).toBeNull();
  });

  it("refuses a reply when a newer turn rolls the candidate back before the append", async () => {
    const base = fakeStore();
    const answerUnitId = "11111111-1111-4111-8111-111111111111";
    let candidateKey: string | undefined;
    let rolledBack = false;
    const store: RoomStore = {
      ...base.store,
      activeUnit: async () => answerUnitId,
      async appendCandidate(
        sessionId,
        contentText,
        idempotencyKey,
        assessmentUnitId,
        options,
      ) {
        const candidate = await base.store.appendCandidate(
          sessionId,
          contentText,
          idempotencyKey,
          assessmentUnitId,
          options,
        );
        candidateKey = idempotencyKey;
        return candidate;
      },
      async messages(sessionId) {
        const rows = await base.store.messages(sessionId);
        // The newer turn commits its rollback after this transcript read but
        // before the reply insert.
        if (candidateKey && !rolledBack) {
          rolledBack = true;
          await base.store.rollbackCandidate(sessionId, candidateKey);
        }
        return rows;
      },
    };

    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "answer being rolled back", idempotencyKey: "rolled-back-1" },
        {
          store,
          resolveRoute: async () => llmRoute,
          generate: async () => ({
            interviewerText: "Must not be stored",
            messageKind: "follow_up_question" as const,
            endCall: false,
          }),
        },
      ),
    ).rejects.toMatchObject({ code: "invalid_state" });

    // The candidate stays deleted and the refused reply leaves no orphan row.
    expect(base.messages).toHaveLength(0);
    expect(base.messages.some((message) => message.contentText === "Must not be stored")).toBe(
      false,
    );
  });

  it("maps a lease lost during the newer-question rollback to retryable turn_pending", async () => {
    const base = fakeStore({ ...context, status: "active" });
    const sessionId = base.state().sessionId;
    const q1 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const expectedUnitId = q1.entry.assessmentUnitId;
    if (!expectedUnitId) throw new Error("expected an assessment unit");
    let candidateWritten = false;
    let movedOn = false;
    const store: RoomStore = {
      ...base.store,
      activeUnit: async () => expectedUnitId,
      async appendCandidate(sessionId, contentText, idempotencyKey, assessmentUnitId, options) {
        const candidate = await base.store.appendCandidate(
          sessionId,
          contentText,
          idempotencyKey,
          assessmentUnitId,
          options,
        );
        candidateWritten = true;
        return candidate;
      },
      async messages(sessionId) {
        const rows = await base.store.messages(sessionId);
        // A newer question lands after this attempt read history, so the turn
        // must roll its candidate back before writing a follow-up.
        if (candidateWritten && !movedOn) {
          movedOn = true;
          await base.store.appendInterviewerWithNewUnit(sessionId, "Q2?", 1, "reply-q2");
        }
        return rows;
      },
      async rollbackCandidate(sessionId, idempotencyKey, options) {
        // A takeover claims the lease between the guard and the fenced delete.
        base.stealTurnLease();
        return base.store.rollbackCandidate(sessionId, idempotencyKey, options);
      },
    };

    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "stale answer", idempotencyKey: "turn-1", expectedUnitId },
        {
          store,
          resolveRoute: async () => llmRoute,
          generate: async () => ({
            interviewerText: "Must not be stored",
            messageKind: "follow_up_question" as const,
            endCall: false,
          }),
        },
      ),
    ).rejects.toMatchObject({ code: "turn_pending" });

    // The lost lease must not delete the answer row or leave an orphan reply.
    expect(base.messages.filter((m) => m.contentText === "stale answer")).toHaveLength(1);
    expect(base.messages.some((m) => m.contentText === "Must not be stored")).toBe(false);
  });

  it("maps a lease lost during the conflict rollback to retryable turn_pending", async () => {
    const base = fakeStore({ ...context, status: "active" });
    const sessionId = base.state().sessionId;
    const q1 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const expectedUnitId = q1.entry.assessmentUnitId;
    if (!expectedUnitId) throw new Error("expected an assessment unit");
    const store: RoomStore = {
      ...base.store,
      activeUnit: async () => expectedUnitId,
      async appendInterviewer() {
        throw new UnitConflictError();
      },
      async rollbackCandidate(sessionId, idempotencyKey, options) {
        // The append conflict means a newer turn moved on; it also took the
        // lease before this attempt could delete its candidate.
        base.stealTurnLease();
        return base.store.rollbackCandidate(sessionId, idempotencyKey, options);
      },
    };

    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "answer with conflict", idempotencyKey: "turn-1", expectedUnitId },
        {
          store,
          resolveRoute: async () => llmRoute,
          generate: async () => ({
            interviewerText: "Follow-up",
            messageKind: "follow_up_question" as const,
            endCall: false,
          }),
        },
      ),
    ).rejects.toMatchObject({ code: "turn_pending" });

    expect(
      base.messages.filter((m) => m.contentText === "answer with conflict"),
    ).toHaveLength(1);
  });

  it("lets a same-key takeover answer a stored candidate and fences the stale attempt", async () => {
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const base = fakeStore({ ...context, status: "active" });
      const sessionId = base.state().sessionId;
      await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");

      let releaseStalled!: () => void;
      const stalledGate = new Promise<void>((resolve) => {
        releaseStalled = resolve;
      });
      let signalStalled!: () => void;
      const stalled = new Promise<void>((resolve) => {
        signalStalled = resolve;
      });

      // A stores its candidate, then stalls inside generation holding the lease.
      const stalledTurn = runRoomTurn(
        TOKEN,
        { contentText: "same answer", idempotencyKey: "turn-1" },
        {
          store: base.store,
          resolveRoute: async () => llmRoute,
          generate: async () => {
            signalStalled();
            await stalledGate;
            return {
              interviewerText: "Stalled follow-up",
              messageKind: "follow_up_question" as const,
              endCall: false,
            };
          },
        },
      );
      await stalled;

      // A's lease and in-process claim both expire. A retry with the SAME key
      // resumes the stored candidate (resumable: still the transcript tail and
      // its unit is open) and answers it under the new lease.
      now += 121_000;
      const takeover = await runRoomTurn(
        TOKEN,
        { contentText: "same answer", idempotencyKey: "turn-1" },
        {
          store: base.store,
          resolveRoute: async () => llmRoute,
          generate: async () => ({
            interviewerText: "Takeover answer",
            messageKind: "follow_up_question" as const,
            endCall: false,
          }),
        },
      );
      expect(takeover).toMatchObject({ created: false, endCall: false });

      // A resumes with the old lease: its later write must fail retryably and
      // must not delete the answered candidate or duplicate the reply.
      releaseStalled();
      await expect(stalledTurn).rejects.toMatchObject({ code: "turn_pending" });
      expect(base.messages.filter((m) => m.contentText === "same answer")).toHaveLength(1);
      expect(base.messages.filter((m) => m.contentText === "Takeover answer")).toHaveLength(1);
      expect(base.messages.some((m) => m.contentText === "Stalled follow-up")).toBe(false);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("refuses a stale-unit stored answer on retry without inserting a reply", async () => {
    const base = fakeStore({ ...context, status: "active" });
    const sessionId = base.state().sessionId;
    const q1 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const closedUnitId = q1.entry.assessmentUnitId;
    if (!closedUnitId) throw new Error("expected an assessment unit");
    await base.store.appendCandidate(sessionId, "answer in Q1", "turn-1", closedUnitId, {});
    // A takeover moved the interview to Q2 and closed Q1's unit before the
    // retry reached the resumability check.
    await base.store.appendInterviewerWithNewUnit(sessionId, "Q2?", 1, "reply-q2");
    const generate = vi.fn(async () => ({
      interviewerText: "Must not be stored",
      messageKind: "follow_up_question" as const,
      endCall: false,
    }));

    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "answer in Q1", idempotencyKey: "turn-1" },
        { store: base.store, resolveRoute: async () => llmRoute, generate },
      ),
    ).rejects.toMatchObject({ code: "invalid_state" });

    expect(generate).not.toHaveBeenCalled();
    // No reply was attached to the stale answer.
    expect(
      base.messages.filter((m) => m.speakerType === "interviewer").map((m) => m.contentText),
    ).toEqual(["Q1?", "Q2?"]);
  });

  it("replays an already-answered candidate instead of generating again", async () => {
    const base = fakeStore({ ...context, status: "active" });
    const sessionId = base.state().sessionId;
    const q1 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");
    await base.store.appendCandidate(sessionId, "answered", "turn-1", unitId, {});
    await base.store.appendInterviewer(
      sessionId,
      "Stored follow-up",
      "follow_up_question",
      unitId,
      replyIdempotencyKey("turn-1"),
      unitId,
      { candidateIdempotencyKey: "turn-1", terminalDecision: false },
    );
    const generate = vi.fn(async () => {
      throw new Error("must not generate for a stored reply");
    });

    const result = await runRoomTurn(
      TOKEN,
      { contentText: "answered", idempotencyKey: "turn-1" },
      { store: base.store, resolveRoute: async () => llmRoute, generate },
    );

    expect(generate).not.toHaveBeenCalled();
    expect(result).toMatchObject({ created: false, endCall: false });
    expect(result.messages.filter((m) => m.contentText === "Stored follow-up")).toHaveLength(1);
  });

  it("keeps a committed response when releasing the turn lease fails", async () => {
    const base = fakeStore({ ...context, status: "active" });
    const sessionId = base.state().sessionId;
    await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const store: RoomStore = {
        ...base.store,
        async releaseTurnLease() {
          throw new Error("lease release failed");
        },
      };
      const result = await runRoomTurn(
        TOKEN,
        { contentText: "answer A", idempotencyKey: "turn-1" },
        {
          store,
          resolveRoute: async () => llmRoute,
          generate: async () => ({
            interviewerText: "Reply to A",
            messageKind: "follow_up_question" as const,
            endCall: false,
          }),
        },
      );
      expect(result.messages.at(-1)?.contentText).toBe("Reply to A");
      expect(errorSpy).toHaveBeenCalledWith(
        "Failed to release the interview turn lease",
        expect.any(Error),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("keeps the original error when releasing the turn lease also fails", async () => {
    const base = fakeStore({ ...context, status: "active" });
    const sessionId = base.state().sessionId;
    await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const store: RoomStore = {
        ...base.store,
        async releaseTurnLease() {
          throw new Error("lease release failed");
        },
      };
      await expect(
        runRoomTurn(
          TOKEN,
          { contentText: "answer A", idempotencyKey: "turn-1" },
          {
            store,
            resolveRoute: async () => llmRoute,
            generate: async () => {
              throw new Error("original generation failure");
            },
          },
        ),
      ).rejects.toThrow("original generation failure");
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("replays a stored terminal decision and repairs completion after a process restart", async () => {
    const base = fakeStore({ ...context, status: "active" });
    const key = "restart-terminal";
    const generate = vi.fn(async () => ({
      interviewerText: "That is everything — thanks for your time.",
      messageKind: "transition" as const,
      endCall: true,
    }));
    let completeFailures = 1;
    const complete = vi.fn(async (id: string, options = {}) => {
      if (completeFailures > 0) {
        completeFailures -= 1;
        // Fail AFTER the farewell reply is saved, leaving an active room whose
        // stored reply carries the terminal decision.
        throw new Error("completion failed after saving the farewell");
      }
      return base.store.complete(id, options);
    });
    const store = { ...base.store, complete };

    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "goodbye", idempotencyKey: key },
        { store, resolveRoute: async () => llmRoute, generate },
      ),
    ).rejects.toThrow("completion failed after saving the farewell");
    expect(base.state().status).toBe("active");
    const saved = base.messages.at(-1);
    expect(saved).toMatchObject({
      speakerType: "interviewer",
      messageKind: "acknowledgement",
      terminalDecision: true,
    });

    // A fresh module instance has no in-process terminal-decision cache. The
    // replay must depend on the stored decision and complete the active room.
    vi.resetModules();
    const restarted = await import("./room");
    const replayGenerate = vi.fn(async () => {
      throw new Error("must not regenerate a stored terminal reply");
    });
    const replay = await restarted.runRoomTurn(
      TOKEN,
      { contentText: "goodbye", idempotencyKey: key },
      { store, resolveRoute: async () => llmRoute, generate: replayGenerate },
    );

    expect(replayGenerate).not.toHaveBeenCalled();
    expect(replay).toMatchObject({ created: false, endCall: true });
    expect(base.state().status).toBe("completed");
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("replays a stored nonterminal decision after a process restart", async () => {
    const base = fakeStore({
      ...context,
      status: "active",
      questionCount: 1,
      plannedQuestions: ["Q1?"],
    });
    const sessionId = base.state().sessionId;
    const key = "restart-nonterminal";
    const q1 = await base.store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    await base.store.appendCandidate(
      sessionId,
      "more detail",
      key,
      q1.entry.assessmentUnitId,
    );
    // At the question budget an acknowledgement with a null decision would be
    // inferred as terminal; the explicitly stored false must win.
    await base.store.appendInterviewer(
      sessionId,
      "One last point, then anything else?",
      "acknowledgement",
      q1.entry.assessmentUnitId,
      replyIdempotencyKey(key),
      q1.entry.assessmentUnitId,
      { candidateIdempotencyKey: key, terminalDecision: false },
    );

    vi.resetModules();
    const restarted = await import("./room");
    const replayGenerate = vi.fn(async () => {
      throw new Error("must not regenerate a stored reply");
    });
    const replay = await restarted.runRoomTurn(
      TOKEN,
      { contentText: "more detail", idempotencyKey: key },
      { store: base.store, resolveRoute: async () => llmRoute, generate: replayGenerate },
    );

    expect(replayGenerate).not.toHaveBeenCalled();
    // Legacy inference would close here (one primary question at the budget);
    // the persisted false decision keeps the room open.
    expect(replay).toMatchObject({ created: false, endCall: false });
    expect(base.state().status).toBe("active");
  });

  it("rejects a turn taken over during a transcript read before it can append or complete", async () => {
    const base = fakeStore();
    const answerUnitId = "11111111-1111-4111-8111-111111111111";
    let candidateWritten = false;
    const store: RoomStore = {
      ...base.store,
      activeUnit: async () => answerUnitId,
      async appendCandidate(
        sessionId,
        contentText,
        idempotencyKey,
        assessmentUnitId,
        options,
      ) {
        const candidate = await base.store.appendCandidate(
          sessionId,
          contentText,
          idempotencyKey,
          assessmentUnitId,
          options,
        );
        candidateWritten = true;
        return candidate;
      },
      async messages(sessionId) {
        const rows = await base.store.messages(sessionId);
        // A newer turn takes the lease over while this turn reads the transcript.
        if (candidateWritten) base.stealTurnLease();
        return rows;
      },
    };
    const generate = vi.fn(async () => ({
      interviewerText: "Stale closing",
      messageKind: "transition" as const,
      endCall: true,
    }));

    await expect(
      runRoomTurn(
        TOKEN,
        { contentText: "stale answer", idempotencyKey: "stale-1" },
        { store, resolveRoute: async () => llmRoute, generate },
      ),
    ).rejects.toMatchObject({ code: "turn_pending" });

    // The stale turn stored no reply and did not complete the interview.
    expect(generate).toHaveBeenCalledTimes(1);
    expect(base.messages.some((message) => message.speakerType === "interviewer")).toBe(false);
    expect(base.state().status).toBe("active");
  });
});
