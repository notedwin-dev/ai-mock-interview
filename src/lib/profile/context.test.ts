import { describe, expect, it } from "vitest";
import { formatCandidateContext } from "./context";
import type { ProfileSummary } from "./service";

const profile: ProfileSummary = {
  displayName: "Jane Doe",
  headline: "Backend engineer",
  professionalSummary: "Five years building APIs.",
  targetRole: "Senior backend engineer",
  skills: ["TypeScript", "PostgreSQL"],
  education: [{ institution: "XYZ University", qualification: "BSc CS", period: "2020-2024" }],
  experience: [
    {
      organisation: "ACME",
      role: "Backend developer",
      period: "2024-",
      summary: "Built payment services.",
    },
  ],
  portfolioLinks: ["https://jane.example.com"],
  visibility: "private",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("candidate interview context", () => {
  it("includes only candidate-provided profile fields", () => {
    const context = formatCandidateContext(profile);
    expect(context).toContain("Backend engineer");
    expect(context).toContain("TypeScript, PostgreSQL");
    expect(context).toContain("Backend developer at ACME");
    expect(context).toContain("BSc CS, XYZ University");
    expect(context).toContain("https://jane.example.com");
    expect(context).not.toContain("password");
  });

  it("returns null when there is no profile content", () => {
    expect(formatCandidateContext(null)).toBeNull();
  });
});
