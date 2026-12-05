import { getOwnProfile, type ProfileSummary } from "./service";

const MAX_CONTEXT_CHARS = 2400;

export function formatCandidateContext(profile: ProfileSummary | null): string | null {
  if (!profile) return null;

  const parts: string[] = [];
  if (profile.headline) parts.push(`Headline: ${profile.headline}`);
  if (profile.targetRole) parts.push(`Target role: ${profile.targetRole}`);
  if (profile.professionalSummary) {
    parts.push(`Summary: ${profile.professionalSummary}`);
  }
  if (profile.skills.length > 0) {
    parts.push(`Skills: ${profile.skills.join(", ")}`);
  }
  if (profile.experience.length > 0) {
    parts.push(
      `Experience: ${profile.experience
        .map((entry) =>
          [
            `${entry.role} at ${entry.organisation}`,
            entry.period ? `(${entry.period})` : "",
            entry.summary ? `- ${entry.summary}` : "",
          ]
            .filter(Boolean)
            .join(" "),
        )
        .join("; ")}`,
    );
  }
  if (profile.education.length > 0) {
    parts.push(
      `Education: ${profile.education
        .map((entry) =>
          [
            `${entry.qualification}, ${entry.institution}`,
            entry.period ? `(${entry.period})` : "",
          ]
            .filter(Boolean)
            .join(" "),
        )
        .join("; ")}`,
    );
  }
  if (profile.portfolioLinks.length > 0) {
    parts.push(`Portfolio: ${profile.portfolioLinks.join(", ")}`);
  }

  if (parts.length === 0) return null;
  const text = parts.join("\n");
  return text.length > MAX_CONTEXT_CHARS ? `${text.slice(0, MAX_CONTEXT_CHARS - 1)}…` : text;
}

export async function loadCandidateContext(userId: string): Promise<string | null> {
  try {
    return formatCandidateContext(await getOwnProfile(userId));
  } catch {
    return null;
  }
}
