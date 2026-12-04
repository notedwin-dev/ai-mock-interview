import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BACKCHANNEL_MAX,
  BARGE_IN_MIN,
  decideBargeIn,
  decideTurnCompletion,
  DECISIONS_MODEL_ID,
  FILLER_ONLY_MAX,
  TURN_COMPLETE_MIN,
  THINKING_PAUSE_MAX,
  type BargeInQuestionKey,
  type BargeInScores,
  type TurnQuestionKey,
  type TurnScores,
} from "./turn-decision";

const API_KEY = "google-secret-key";
const PCM = Buffer.from([1, 2, 3, 4]).toString("base64");

type CapturedCall = { url: string; init: RequestInit };

function mockFetch(payload: unknown, status = 200) {
  const calls: CapturedCall[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return Response.json(payload, { status });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls, spy: fetchImpl as unknown as ReturnType<typeof vi.fn> };
}

function answer(complete: number, thinking: number, filler: number) {
  const scores: TurnScores = {
    is_turn_complete: complete,
    is_thinking_pause: thinking,
    is_filler_only: filler,
  };
  return {
    answers: Object.fromEntries(
      (Object.keys(scores) as TurnQuestionKey[]).map((key) => [
        key,
        { type: "noul", noul: scores[key], confidence: 0.9 },
      ]),
    ),
  };
}

function bargeInAnswer(backchannel: number, takingTurn: number) {
  const scores: BargeInScores = {
    is_backchannel: backchannel,
    is_taking_turn: takingTurn,
  };
  return {
    answers: Object.fromEntries(
      (Object.keys(scores) as BargeInQuestionKey[]).map((key) => [
        key,
        { type: "noul", noul: scores[key], confidence: 0.9 },
      ]),
    ),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("decideTurnCompletion request wire", () => {
  it("posts one request with the exact model, key header and three noul questions", async () => {
    const { fetchImpl, calls } = mockFetch(answer(0.9, 0.1, 0.1));
    const decided = await decideTurnCompletion({
      apiKey: API_KEY,
      pcmBase64: PCM,
      mimeType: "audio/l16",
      transcript: "  I have five years of experience.  ",
      fetchImpl,
    });

    expect(decided?.complete).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.headers).toEqual({
      "x-goog-api-key": API_KEY,
      "content-type": "application/json",
    });
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);

    const body = JSON.parse(String(calls[0]!.init.body)) as {
      model: string;
      input: Array<{ type: string; text?: string; data?: string; mime_type?: string }>;
      questions: Record<string, { type: string; instructions: string; criteria: Record<string, string> }>;
    };
    expect(body.model).toBe(DECISIONS_MODEL_ID);
    expect(DECISIONS_MODEL_ID).toBe("gemini-decision-1");
    expect(body.input).toEqual([
      { type: "text", text: "I have five years of experience." },
      { type: "audio", data: PCM, mime_type: "audio/l16" },
    ]);
    expect(Object.keys(body.questions).sort()).toEqual([
      "is_filler_only",
      "is_thinking_pause",
      "is_turn_complete",
    ]);
    for (const question of Object.values(body.questions)) {
      expect(question.type).toBe("noul");
      expect(question.instructions.length).toBeGreaterThan(0);
      expect(question.criteria.true_description.length).toBeGreaterThan(0);
      expect(question.criteria.false_description.length).toBeGreaterThan(0);
    }
  });

  it("omits the text block when there is no transcript", async () => {
    const { fetchImpl, calls } = mockFetch(answer(0.9, 0.1, 0.1));
    await decideTurnCompletion({
      apiKey: API_KEY,
      pcmBase64: PCM,
      mimeType: "audio/l16",
      transcript: "   ",
      fetchImpl,
    });
    const body = JSON.parse(String(calls[0]!.init.body)) as { input: Array<{ type: string }> };
    expect(body.input).toEqual([{ type: "audio", data: PCM, mime_type: "audio/l16" }]);
  });

  it("uses the injected clock for the decision timestamp", async () => {
    const { fetchImpl } = mockFetch(answer(0.9, 0.1, 0.1));
    const decided = await decideTurnCompletion({
      apiKey: API_KEY,
      pcmBase64: PCM,
      mimeType: "audio/l16",
      fetchImpl,
      now: () => 1234,
    });
    expect(decided?.decidedAt).toBe(1234);
  });
});

describe("decideTurnCompletion thresholds", () => {
  const cases: Array<[string, number, number, number, boolean]> = [
    ["complete", 0.9, 0.1, 0.1, true],
    ["at the inclusive complete threshold", TURN_COMPLETE_MIN, 0.1, 0.1, true],
    ["just below the complete threshold", TURN_COMPLETE_MIN - 0.01, 0.1, 0.1, false],
    ["a thinking pause", 0.9, 0.8, 0.1, false],
    ["at the inclusive thinking threshold", 0.9, THINKING_PAUSE_MAX, 0.1, true],
    ["above the thinking threshold", 0.9, THINKING_PAUSE_MAX + 0.01, 0.1, false],
    ["filler only", 0.9, 0.1, 0.9, false],
    ["at the inclusive filler threshold", 0.9, 0.1, FILLER_ONLY_MAX, true],
    ["above the filler threshold", 0.9, 0.1, FILLER_ONLY_MAX + 0.01, false],
  ];

  it.each(cases)("%s", async (_name, complete, thinking, filler, expected) => {
    const { fetchImpl } = mockFetch(answer(complete, thinking, filler));
    const decided = await decideTurnCompletion({
      apiKey: API_KEY,
      pcmBase64: PCM,
      mimeType: "audio/l16",
      fetchImpl,
    });
    expect(decided?.complete).toBe(expected);
    expect(decided?.scores).toEqual({
      is_turn_complete: complete,
      is_thinking_pause: thinking,
      is_filler_only: filler,
    });
  });
});

describe("decideTurnCompletion failure fallback", () => {
  it("returns null on a rate-limit response", async () => {
    const { fetchImpl } = mockFetch({}, 429);
    expect(
      await decideTurnCompletion({ apiKey: API_KEY, pcmBase64: PCM, mimeType: "audio/l16", fetchImpl }),
    ).toBeNull();
  });

  it("returns null when fetch rejects", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network down with secret key");
    }) as unknown as typeof fetch;
    expect(
      await decideTurnCompletion({ apiKey: API_KEY, pcmBase64: PCM, mimeType: "audio/l16", fetchImpl }),
    ).toBeNull();
  });

  it("bounds the BODY read with the same deadline as fetch", async () => {
    let controller!: AbortController;
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      controller = new AbortController();
      return controller.signal;
    });
    const stalledBody = {
      ok: true,
      json: () => {
        controller.abort(new DOMException("timed out", "TimeoutError"));
        return new Promise<unknown>(() => undefined);
      },
    } as unknown as Response;
    const fetchImpl = vi.fn(async () => stalledBody) as unknown as typeof fetch;

    expect(
      await decideTurnCompletion({ apiKey: API_KEY, pcmBase64: PCM, mimeType: "audio/l16", fetchImpl }),
    ).toBeNull();
  });

  it.each([
    ["missing answers", {}],
    ["wrong answer type", { answers: { is_turn_complete: { type: "bool", noul: 0.9 } } }],
    ["out-of-range noul", answer(0, 0.1, 0.1)],
    ["missing confidence", { answers: { is_turn_complete: { type: "noul", noul: 0.9 } } }],
    ["non-finite noul", answer(Number.NaN, 0.1, 0.1)],
    ["one missing question", { answers: { is_turn_complete: { type: "noul", noul: 0.9, confidence: 1 } } }],
  ])("returns null on %s", async (_name, payload) => {
    const { fetchImpl } = mockFetch(payload);
    expect(
      await decideTurnCompletion({ apiKey: API_KEY, pcmBase64: PCM, mimeType: "audio/l16", fetchImpl }),
    ).toBeNull();
  });

  it("rejects malformed audio without calling the provider", async () => {
    const { fetchImpl, calls } = mockFetch(answer(0.9, 0.1, 0.1));
    expect(
      await decideTurnCompletion({
        apiKey: API_KEY,
        pcmBase64: "not-base64",
        mimeType: "audio/l16",
        fetchImpl,
      }),
    ).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("never logs the key or the provider body", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { fetchImpl } = mockFetch(answer(0.9, 0.1, 0.1));
    await decideTurnCompletion({ apiKey: API_KEY, pcmBase64: PCM, mimeType: "audio/l16", fetchImpl });
    const { fetchImpl: failing } = mockFetch({}, 429);
    await decideTurnCompletion({ apiKey: API_KEY, pcmBase64: PCM, mimeType: "audio/l16", fetchImpl: failing });
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("decideBargeIn request wire", () => {
  it("posts one request with the exact model, key header and both noul questions", async () => {
    const { fetchImpl, calls } = mockFetch(bargeInAnswer(0.1, 0.9));
    const decided = await decideBargeIn({
      apiKey: API_KEY,
      pcmBase64: PCM,
      mimeType: "audio/l16",
      transcript: "  wait, hold on  ",
      fetchImpl,
    });

    expect(decided?.yield).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.headers).toEqual({
      "x-goog-api-key": API_KEY,
      "content-type": "application/json",
    });
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);

    const body = JSON.parse(String(calls[0]!.init.body)) as {
      model: string;
      input: Array<{ type: string; text?: string; data?: string; mime_type?: string }>;
      questions: Record<string, { type: string; instructions: string; criteria: Record<string, string> }>;
    };
    expect(body.model).toBe(DECISIONS_MODEL_ID);
    expect(body.model).toBe("gemini-decision-1");
    expect(body.input).toHaveLength(2);
    expect(body.input[0]!.type).toBe("text");
    expect(body.input[0]!.text).toContain("interviewer is currently speaking");
    expect(body.input[0]!.text).toContain("backchannel");
    expect(body.input[0]!.text).toContain("wait, hold on");
    expect(body.input[1]).toEqual({ type: "audio", data: PCM, mime_type: "audio/l16" });
    expect(Object.keys(body.questions).sort()).toEqual(["is_backchannel", "is_taking_turn"]);
    for (const question of Object.values(body.questions)) {
      expect(question.type).toBe("noul");
      expect(question.instructions.length).toBeGreaterThan(0);
      expect(question.criteria.true_description.length).toBeGreaterThan(0);
      expect(question.criteria.false_description.length).toBeGreaterThan(0);
    }
  });

  it("keeps the interviewer-speaking context when there is no transcript", async () => {
    const { fetchImpl, calls } = mockFetch(bargeInAnswer(0.1, 0.9));
    await decideBargeIn({
      apiKey: API_KEY,
      pcmBase64: PCM,
      mimeType: "audio/l16",
      transcript: "   ",
      fetchImpl,
    });
    const body = JSON.parse(String(calls[0]!.init.body)) as {
      input: Array<{ type: string; text?: string; data?: string; mime_type?: string }>;
    };
    expect(body.input).toHaveLength(2);
    expect(body.input[0]!.type).toBe("text");
    expect(body.input[0]!.text).toContain("interviewer is currently speaking");
    expect(body.input[1]).toEqual({ type: "audio", data: PCM, mime_type: "audio/l16" });
  });

  it("uses the injected clock for the decision timestamp", async () => {
    const { fetchImpl } = mockFetch(bargeInAnswer(0.1, 0.9));
    const decided = await decideBargeIn({
      apiKey: API_KEY,
      pcmBase64: PCM,
      mimeType: "audio/l16",
      fetchImpl,
      now: () => 1234,
    });
    expect(decided?.decidedAt).toBe(1234);
  });
});

describe("decideBargeIn thresholds", () => {
  const cases: Array<[string, number, number, boolean]> = [
    ["a substantive interruption", 0.1, 0.9, true],
    ["at the inclusive yield threshold", BACKCHANNEL_MAX, BARGE_IN_MIN, true],
    ["just below the taking-turn threshold", 0.1, BARGE_IN_MIN - 0.01, false],
    ["just above the backchannel threshold", BACKCHANNEL_MAX + 0.01, 0.9, false],
    ["a high-confidence backchannel", 0.9, 0.2, false],
    ["both signals high", 0.9, 0.9, false],
  ];

  it.each(cases)("%s", async (_name, backchannel, takingTurn, expected) => {
    const { fetchImpl } = mockFetch(bargeInAnswer(backchannel, takingTurn));
    const decided = await decideBargeIn({
      apiKey: API_KEY,
      pcmBase64: PCM,
      mimeType: "audio/l16",
      fetchImpl,
    });
    expect(decided?.yield).toBe(expected);
    expect(decided?.scores).toEqual({
      is_backchannel: backchannel,
      is_taking_turn: takingTurn,
    });
  });
});

describe("decideBargeIn failure fallback", () => {
  it("returns null on a rate-limit response", async () => {
    const { fetchImpl } = mockFetch({}, 429);
    expect(
      await decideBargeIn({ apiKey: API_KEY, pcmBase64: PCM, mimeType: "audio/l16", fetchImpl }),
    ).toBeNull();
  });

  it("returns null when fetch rejects", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new DOMException("aborted", "AbortError");
    }) as unknown as typeof fetch;
    expect(
      await decideBargeIn({ apiKey: API_KEY, pcmBase64: PCM, mimeType: "audio/l16", fetchImpl }),
    ).toBeNull();
  });

  it("bounds the BODY read with the same deadline as fetch", async () => {
    let controller!: AbortController;
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      controller = new AbortController();
      return controller.signal;
    });
    const stalledBody = {
      ok: true,
      json: () => {
        controller.abort(new DOMException("timed out", "TimeoutError"));
        return new Promise<unknown>(() => undefined);
      },
    } as unknown as Response;
    const fetchImpl = vi.fn(async () => stalledBody) as unknown as typeof fetch;

    expect(
      await decideBargeIn({ apiKey: API_KEY, pcmBase64: PCM, mimeType: "audio/l16", fetchImpl }),
    ).toBeNull();
  });

  const validBargeInAnswers = bargeInAnswer(0.1, 0.9).answers;
  it.each([
    ["missing answers", {}],
    [
      "wrong answer type",
      {
        answers: {
          ...validBargeInAnswers,
          is_backchannel: { type: "bool", noul: 0.1, confidence: 0.9 },
        },
      },
    ],
    ["out-of-range noul", bargeInAnswer(1, 0.9)],
    [
      "missing confidence",
      {
        answers: {
          ...validBargeInAnswers,
          is_taking_turn: { type: "noul", noul: 0.9 },
        },
      },
    ],
    ["null noul", bargeInAnswer(0.1, Number.NaN)],
    [
      "one missing question",
      { answers: { is_backchannel: { type: "noul", noul: 0.1, confidence: 1 } } },
    ],
  ])("returns null on %s", async (_name, payload) => {
    const { fetchImpl } = mockFetch(payload);
    expect(
      await decideBargeIn({ apiKey: API_KEY, pcmBase64: PCM, mimeType: "audio/l16", fetchImpl }),
    ).toBeNull();
  });

  it("rejects malformed audio without calling the provider", async () => {
    const { fetchImpl, calls } = mockFetch(bargeInAnswer(0.1, 0.9));
    expect(
      await decideBargeIn({
        apiKey: API_KEY,
        pcmBase64: "not-base64",
        mimeType: "audio/l16",
        fetchImpl,
      }),
    ).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("never logs the key, transcript or provider body", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { fetchImpl } = mockFetch(bargeInAnswer(0.1, 0.9));
    await decideBargeIn({
      apiKey: API_KEY,
      pcmBase64: PCM,
      mimeType: "audio/l16",
      transcript: "candidate secret words",
      fetchImpl,
    });
    const { fetchImpl: failing } = mockFetch({}, 429);
    await decideBargeIn({
      apiKey: API_KEY,
      pcmBase64: PCM,
      mimeType: "audio/l16",
      transcript: "candidate secret words",
      fetchImpl: failing,
    });
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});
