import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Internal requirement/decision IDs belong in code comments and docs, never
 * in text rendered to a candidate. Regression guard for the "(ADR-0005)"
 * string that was previously shown under "API key".
 */
describe("user-facing configuration copy", () => {
  it("does not render internal ADR/FR/TT references", () => {
    const source = readFileSync("src/components/dashboard/ProviderConfigurator.tsx", "utf8");
    // Drop JSX/block comments and line comments before scanning: IDs in an
    // explanatory comment are legitimate, IDs in copy or string literals are
    // not. Assert the ID pattern itself instead of requiring punctuation,
    // so a bare "ADR-0005" is caught just like "(ADR-0005)".
    const renderedSource = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
    expect(renderedSource).not.toMatch(/\b(?:ADR-\d{4}|FR-[A-Z0-9]+(?:-[A-Z0-9]+)*|TT-\d+)\b/);
  });
});

/** Strip comments so internal names in code notes cannot skew UI assertions. */
function rendered(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/** Owner decision 2026-11-30: one name per room across both runtimes. */
describe("planner and interview room names", () => {
  const composed = rendered("src/components/interview/ComposedVoiceGenerationRoom.tsx");
  const realtime = rendered("src/components/interview/VoiceGenerationRoom.tsx");
  const webrtc = rendered("src/components/interview/WebRTCRoom.tsx");
  const typedRoom = rendered("src/components/interview/InterviewRoom.tsx");
  const roomPage = rendered("src/app/interview/[token]/room/page.tsx");
  const generatePage = rendered("src/app/dashboard/interview/generate/page.tsx");

  it("uses Interview generation and AI Interviewer in both planner rooms", () => {
    expect(composed).toContain(">Interview generation</h1>");
    expect(realtime).toContain(">Interview generation</h1>");
    expect(composed).toContain('agentTitle="AI Interviewer"');
    expect(realtime).toContain('agentTitle="AI Interviewer"');
  });

  it("uses Mock Interview for <job role> in both interview rooms and the header", () => {
    expect(webrtc).toContain("Mock Interview for {jobRole}");
    expect(typedRoom).toContain("Mock Interview for {interview.jobRole}");
    expect(roomPage).toContain('title={`Mock Interview for ${interview.jobRole}`}');
  });

  it("names the planning block Interview generation", () => {
    expect(generatePage).toContain(">Interview generation</h1>");
  });

  it("never renders internal runtime terms in these rooms", () => {
    for (const source of [composed, realtime, webrtc, typedRoom, roomPage, generatePage]) {
      expect(source).not.toMatch(/Composed planner|Composed voice planning|voice planner|AI Interview Agent|Use typed mode instead/);
    }
  });
});
