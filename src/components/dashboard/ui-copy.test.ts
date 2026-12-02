import { readFileSync, readdirSync } from "node:fs";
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

/** Every page and component that can render candidate-facing copy. */
function uiSources(): string[] {
  const files: string[] = [];
  for (const root of ["src/app", "src/components"]) {
    for (const entry of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      const path = `${root}/${entry}`.replaceAll("\\", "/");
      if (path.endsWith(".tsx") && !path.endsWith(".test.tsx")) files.push(path);
    }
  }
  return files;
}

/** Internal IDs and milestone/development wording must never reach the UI. */
describe("candidate-facing source copy", () => {
  const INTERNAL_ID =
    /\b(?:ADR-\d{4}|FR-[A-Z0-9]+(?:-[A-Z0-9]+)*|NFR-[A-Z0-9]+(?:-[A-Z0-9]+)*|TT-\d+|OWNER-\d+|FYP-\d+|M[0-9])\b/;
  const DEVELOPMENT_COPY =
    /reference-design|owner mockup|realtime loop|voice loop|evaluation slice|profile slice|round [0-9]/i;

  it("contains no internal IDs or milestone/development copy", () => {
    for (const path of uiSources()) {
      const source = rendered(path);
      expect(source, path).not.toMatch(INTERNAL_ID);
      expect(source, path).not.toMatch(DEVELOPMENT_COPY);
    }
  });
});

/** One name per room across both runtimes. */
describe("planner and interview room names", () => {
  const composedPlanner = rendered("src/components/interview/planner/use-composed-planner.tsx");
  const realtimePlanner = rendered("src/components/interview/planner/use-realtime-planner.tsx");
  const composedInterview = rendered("src/components/interview/interview-room/use-composed-interview.tsx");
  const realtimeInterview = rendered("src/components/interview/interview-room/use-realtime-interview.tsx");
  const shell = rendered("src/components/interview/VoiceRoomShell.tsx");
  const roomPage = rendered("src/app/interview/[token]/room/page.tsx");
  const generatePage = rendered("src/app/dashboard/interview/generate/page.tsx");

  it("uses Interview generation and AI Interviewer in both planner adapters", () => {
    expect(composedPlanner).toContain('title: "Interview generation"');
    expect(realtimePlanner).toContain('title: "Interview generation"');
    // One shared default: both planners render the same shell, so the title
    // cannot drift between runtimes.
    expect(shell).toContain('agentTitle = "AI Interviewer"');
  });

  it("uses Mock Interview for <job role> in both interview adapters and the header", () => {
    expect(realtimeInterview).toContain("Mock Interview for ${jobRole}");
    expect(composedInterview).toContain("Mock Interview for ${interview.jobRole}");
    expect(roomPage).toContain('title={`Mock Interview for ${interview.jobRole}`}');
  });

  it("names the planning block Interview generation", () => {
    expect(generatePage).toContain("<PlannerRoom");
  });

  it("never renders internal runtime terms in these rooms", () => {
    for (const source of [composedPlanner, realtimePlanner, composedInterview, realtimeInterview, shell, roomPage, generatePage]) {
      expect(source).not.toMatch(/Composed planner|Composed voice planning|voice planner|AI Interview Agent|Use typed mode instead/);
    }
  });
});

/** Nothing is optional in custom mode. */
describe("custom-mode all-three launch readiness copy", () => {
  const strip = rendered("src/components/dashboard/CapabilityStrip.tsx");
  const dashboard = rendered("src/app/dashboard/page.tsx");
  const generate = rendered("src/app/dashboard/interview/generate/page.tsx");
  const typedRoom = rendered("src/components/interview/interview-room/use-composed-interview.tsx");
  const composedRoom = rendered("src/components/interview/planner/use-composed-planner.tsx");
  const realtimeRoom = rendered("src/components/interview/planner/use-realtime-planner.tsx");
  const shell = rendered("src/components/interview/VoiceRoomShell.tsx");
  const invitationAsrConfig = rendered(
    "src/app/api/v1/interviews/invitations/[token]/asr/config/route.ts",
  );
  const composedAsrConfig = rendered(
    "src/app/api/v1/interviews/composed-generation/[id]/asr/config/route.ts",
  );

  it("drops the stale LLM-only launch rule", () => {
    expect(strip).not.toMatch(/ASR\/TTS are not required|Only the interviewer \(LLM\) gates/);
    expect(strip).not.toContain("Set up the interviewer connection");
  });

  it("names all three capabilities and requires them to be validated", () => {
    expect(strip).toContain("CUSTOM_REQUIRED_CAPABILITIES");
    expect(strip).toContain("speech recognition, AI interviewer and voice output");
    expect(strip).toContain("All three interview capabilities");
  });

  it("gates both launch pages on runtime.ready with an all-three message", () => {
    expect(dashboard).toContain("runtimeReady={!readinessFailed && runtime.ready}");
    expect(dashboard).toContain("runtimeRequiredCapabilities={runtime.requiredCapabilities}");
    expect(generate).toContain("if (!runtime.ready)");
    expect(generate).toContain("Configure and validate all three capabilities");
  });

  it("asks for ASR setup instead of calling voice optional in custom rooms", () => {
    const setup = "Set up speech recognition in AI configuration";
    // One shared literal: the rooms and the room APIs must not re-inline it,
    // otherwise the next copy edit drifts between screens again.
    const sharedCopy = rendered("src/lib/interview/labels.ts");
    expect(sharedCopy).toContain(setup);
    const consumers: Record<string, string> = {
      typedRoom,
      composedRoom,
      invitationAsrConfig,
      composedAsrConfig,
    };
    for (const [name, source] of Object.entries(consumers)) {
      expect(source, name).toMatch(
        /import \{[^}]*\bASR_SETUP_REQUIRED\b[^}]*\} from "@\/lib\/interview\/labels"/,
      );
      // The literal must exist exactly once: in the shared module above.
      expect(source, name).not.toContain("Speech recognition is not configured");
    }
    expect(composedRoom).not.toContain("Voice input is unavailable. Use the typed planner instead.");
  });

  it("keeps the inline typed answer in every room", () => {
    // The shell owns the typed fallback; each adapter only supplies its state.
    expect(shell).toContain('placeholder={typed.placeholder ?? "Or type your answer…"}');
    for (const source of [typedRoom, composedRoom, realtimeRoom]) {
      expect(source).toContain("typed: {");
    }
  });
});
