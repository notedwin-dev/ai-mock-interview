"use client";

import { useRef, useState } from "react";
import { Eye, EyeOff, Link2, Plus, X } from "lucide-react";

const RESUME_CONSENT_VERSION = "2026-11";

const EXTERNAL_LINK_KINDS = [
  {
    value: "linkedin",
    label: "LinkedIn",
    placeholder: "https://linkedin.com/in/you",
    host: "linkedin.com",
  },
  {
    value: "github",
    label: "GitHub",
    placeholder: "https://github.com/you",
    host: "github.com",
  },
  {
    value: "devto",
    label: "dev.to",
    placeholder: "https://dev.to/you",
    host: "dev.to",
  },
  {
    value: "devpost",
    label: "Devpost",
    placeholder: "https://devpost.com/you",
    host: "devpost.com",
  },
  {
    value: "website",
    label: "Website",
    placeholder: "https://your-website.com",
    host: "",
  },
] as const;

type ExternalLinkKind = (typeof EXTERNAL_LINK_KINDS)[number]["value"];

interface ExternalLinkEntry {
  kind: ExternalLinkKind;
  url: string;
}

function externalLinkKindFor(url: string): ExternalLinkKind {
  const lower = url.toLowerCase();
  const match = EXTERNAL_LINK_KINDS.find(
    (option) => option.host && lower.includes(option.host),
  );
  return match?.value ?? "website";
}

function normalizeExternalLinkUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

interface EducationEntry {
  institution: string;
  qualification: string;
  period: string;
}

interface ExperienceEntry {
  organisation: string;
  role: string;
  period: string;
  summary: string;
}

interface ProfileData {
  displayName: string;
  headline: string | null;
  professionalSummary: string | null;
  targetRole: string | null;
  skills: string[];
  education: Array<{ institution: string; qualification: string; period?: string }>;
  experience: Array<{
    organisation: string;
    role: string;
    period?: string;
    summary?: string;
  }>;
  portfolioLinks: string[];
  visibility: string;
  updatedAt: string;
}

interface ResumeData {
  resumeId: string;
  originalFileName: string;
  mimeType: string;
  fileSizeBytes: number;
  isSharedWithRecruiters: boolean;
  sharingConsentedAt: string | null;
  sharingConsentVersion: string | null;
  sharingRevokedAt: string | null;
  createdAt: string;
}

interface ProfileManagerProps {
  email: string;
  initialProfile: ProfileData | null;
  initialResumes: ResumeData[];
}

const CARD = "min-w-0 rounded-2xl border border-line bg-surface p-4 sm:p-6";
const LABEL = "text-sm font-medium text-ink-soft";
const PRIMARY =
  "inline-flex min-h-11 cursor-pointer items-center justify-center rounded-full bg-emerald-400 px-5 text-sm font-semibold text-emerald-950 outline-none transition-all hover:bg-emerald-300 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-emerald-400 disabled:cursor-not-allowed disabled:opacity-60";
const SECONDARY =
  "inline-flex min-h-11 cursor-pointer items-center justify-center rounded-full border border-line px-4 text-sm text-ink outline-none transition-colors hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-emerald-400 disabled:cursor-not-allowed disabled:opacity-60";
const DANGER =
  "inline-flex min-h-11 cursor-pointer items-center justify-center rounded-full border border-red-500/40 px-4 text-sm text-red-300 outline-none transition-colors hover:bg-red-500/10 focus-visible:ring-2 focus-visible:ring-red-400 disabled:cursor-not-allowed disabled:opacity-60";

async function errorMessage(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as
    | { error?: { message?: string } }
    | null;
  return body?.error?.message ?? "Something went wrong. Try again.";
}

function splitSkills(value: string): string[] {
  return value
    .split(",")
    .map((skill) => skill.trim())
    .filter(Boolean);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const RESUME_DATE_FORMAT = new Intl.DateTimeFormat("en-AU", {
  year: "numeric",
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

function formatDate(value: string): string {
  return RESUME_DATE_FORMAT.format(new Date(value));
}

export function ProfileManager({
  email,
  initialProfile,
  initialResumes,
}: ProfileManagerProps) {
  const [profile, setProfile] = useState(initialProfile);
  const [resumes, setResumes] = useState(initialResumes);
  const [displayName, setDisplayName] = useState(initialProfile?.displayName ?? "");
  const [headline, setHeadline] = useState(initialProfile?.headline ?? "");
  const [targetRole, setTargetRole] = useState(initialProfile?.targetRole ?? "");
  const [professionalSummary, setProfessionalSummary] = useState(
    initialProfile?.professionalSummary ?? "",
  );
  const [skills, setSkills] = useState(initialProfile?.skills.join(", ") ?? "");
  const [externalLinks, setExternalLinks] = useState<ExternalLinkEntry[]>(
    () =>
      initialProfile?.portfolioLinks.map((url) => ({
        kind: externalLinkKindFor(url),
        url,
      })) ?? [],
  );
  const [education, setEducation] = useState<EducationEntry[]>(
    (initialProfile?.education ?? []).map((entry) => ({
      institution: entry.institution,
      qualification: entry.qualification,
      period: entry.period ?? "",
    })),
  );
  const [experience, setExperience] = useState<ExperienceEntry[]>(
    (initialProfile?.experience ?? []).map((entry) => ({
      organisation: entry.organisation,
      role: entry.role,
      period: entry.period ?? "",
      summary: entry.summary ?? "",
    })),
  );
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [profileNotice, setProfileNotice] = useState<string | null>(null);
  const [changingVisibility, setChangingVisibility] = useState(false);
  const [resumeFile, setResumeFile] = useState<File | null>(null);
  const [shareOnUpload, setShareOnUpload] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [busyResumeId, setBusyResumeId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const isPublic = profile?.visibility === "public";

  function clearProfileMessages() {
    setProfileError(null);
    setProfileNotice(null);
  }

  function updateExternalLink(index: number, patch: Partial<ExternalLinkEntry>) {
    setExternalLinks((current) =>
      current.map((link, linkIndex) =>
        linkIndex === index ? { ...link, ...patch } : link,
      ),
    );
  }

  function addExternalLink() {
    setExternalLinks((current) =>
      current.length >= 10
        ? current
        : [...current, { kind: "website", url: "" }],
    );
  }

  function removeExternalLink(index: number) {
    setExternalLinks((current) =>
      current.filter((_, linkIndex) => linkIndex !== index),
    );
  }

  async function saveProfile() {
    clearProfileMessages();
    if (savingProfile || changingVisibility) return;
    // A row counts as "touched" once any of its fields (including optional
    // period/summary text) has content; touched rows must satisfy the required
    // fields so optional-only text is never silently dropped.
    const incompleteEducation = education.some((entry) => {
      const touched = Boolean(
        entry.institution.trim() || entry.qualification.trim() || entry.period.trim(),
      );
      return touched && !(entry.institution.trim() && entry.qualification.trim());
    });
    const incompleteExperience = experience.some((entry) => {
      const touched = Boolean(
        entry.organisation.trim() ||
          entry.role.trim() ||
          entry.period.trim() ||
          entry.summary.trim(),
      );
      return touched && !(entry.organisation.trim() && entry.role.trim());
    });
    if (incompleteEducation || incompleteExperience) {
      setProfileError("Complete or remove the partially filled education and experience rows.");
      return;
    }

    const body = {
      displayName: displayName.trim(),
      // PUT replaces the profile: send the fields even when empty so clearing
      // them is persisted instead of leaving the previous value behind.
      headline: headline.trim(),
      targetRole: targetRole.trim(),
      professionalSummary: professionalSummary.trim(),
      skills: splitSkills(skills),
      education: education
        .filter((entry) => entry.institution.trim() && entry.qualification.trim())
        .map((entry) => ({
          institution: entry.institution.trim(),
          qualification: entry.qualification.trim(),
          ...(entry.period.trim() ? { period: entry.period.trim() } : {}),
        })),
      experience: experience
        .filter((entry) => entry.organisation.trim() && entry.role.trim())
        .map((entry) => ({
          organisation: entry.organisation.trim(),
          role: entry.role.trim(),
          ...(entry.period.trim() ? { period: entry.period.trim() } : {}),
          ...(entry.summary.trim() ? { summary: entry.summary.trim() } : {}),
        })),
      portfolioLinks: externalLinks
        .map((link) => normalizeExternalLinkUrl(link.url))
        .filter(Boolean),
    };

    setSavingProfile(true);
    try {
      const response = await fetch("/api/v1/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        setProfileError(await errorMessage(response));
        return;
      }
      const result = (await response.json()) as { profile: ProfileData };
      setProfile(result.profile);
      setProfileNotice("Profile saved.");
    } catch {
      setProfileError("The profile could not be saved. Check your connection and try again.");
    } finally {
      setSavingProfile(false);
    }
  }

  async function changeVisibility(visibility: "private" | "public") {
    if (!profile || profile.visibility === visibility || changingVisibility || savingProfile) return;
    clearProfileMessages();
    setChangingVisibility(true);
    try {
      const response = await fetch("/api/v1/profile/visibility", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ visibility }),
      });
      if (!response.ok) {
        setProfileError(await errorMessage(response));
        return;
      }
      const result = (await response.json()) as { profile: ProfileData };
      setProfile(result.profile);
      setProfileNotice(
        result.profile.visibility === "public"
          ? "Profile is public. Recruiters can now discover it."
          : "Profile is private.",
      );
    } catch {
      setProfileError("Visibility could not be changed. Check your connection and try again.");
    } finally {
      setChangingVisibility(false);
    }
  }

  async function uploadResume() {
    setResumeError(null);
    if (!resumeFile) {
      setResumeError("Choose a PDF, DOC or DOCX file first.");
      return;
    }
    const form = new FormData();
    form.append("file", resumeFile);
    if (shareOnUpload) {
      form.append("shareWithRecruiters", "true");
      form.append("consentVersion", RESUME_CONSENT_VERSION);
    }

    setUploading(true);
    try {
      const response = await fetch("/api/v1/profile/resumes", {
        method: "POST",
        body: form,
      });
      if (!response.ok) {
        setResumeError(await errorMessage(response));
        return;
      }
      const result = (await response.json()) as { resume: ResumeData };
      setResumes((current) => [result.resume, ...current]);
      setResumeFile(null);
      setShareOnUpload(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    } catch {
      setResumeError("The resume could not be uploaded. Check your connection and try again.");
    } finally {
      setUploading(false);
    }
  }

  async function updateSharing(resume: ResumeData, share: boolean) {
    setResumeError(null);
    setBusyResumeId(resume.resumeId);
    try {
      const response = await fetch(`/api/v1/profile/resumes/${resume.resumeId}/sharing`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          share
            ? { type: "grant", consentVersion: RESUME_CONSENT_VERSION }
            : { type: "revoke" },
        ),
      });
      if (!response.ok) {
        setResumeError(await errorMessage(response));
        return;
      }
      const result = (await response.json()) as { resume: ResumeData };
      setResumes((current) =>
        current.map((item) =>
          item.resumeId === result.resume.resumeId ? result.resume : item,
        ),
      );
    } catch {
      setResumeError("Sharing could not be updated. Check your connection and try again.");
    } finally {
      setBusyResumeId(null);
    }
  }

  async function deleteResume(resume: ResumeData) {
    if (!window.confirm(`Delete "${resume.originalFileName}"? This cannot be undone.`)) {
      return;
    }
    setResumeError(null);
    setBusyResumeId(resume.resumeId);
    try {
      const response = await fetch(`/api/v1/profile/resumes/${resume.resumeId}`, {
        method: "DELETE",
      });
      if (!response.ok) {
        setResumeError(await errorMessage(response));
        return;
      }
      setResumes((current) =>
        current.filter((item) => item.resumeId !== resume.resumeId),
      );
    } catch {
      setResumeError("The resume could not be deleted. Check your connection and try again.");
    } finally {
      setBusyResumeId(null);
    }
  }

  return (
    <div className="flex flex-col gap-8">
      <p className="text-sm text-ink-muted">Signed in as {email}.</p>

      <section className={CARD} aria-labelledby="profile-details-heading">
        <div>
          <h2 id="profile-details-heading" className="font-display text-lg font-semibold text-ink">
            Candidate profile
          </h2>
          <p className="mt-1 max-w-xl text-sm text-ink-muted">
            This information personalizes your mock interviews when you start
            one. Recruiters can discover it only when you make the profile
            public, and resume sharing is a separate consent.
          </p>
        </div>

        <div className="mt-5 rounded-2xl border border-line bg-raised/40 p-4">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3">
              <span className="mt-0.5 grid h-10 w-10 shrink-0 place-items-center rounded-full bg-surface text-ink-muted">
                {isPublic ? <Eye size={18} /> : <EyeOff size={18} />}
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm font-semibold text-ink">Profile visibility</p>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                      isPublic
                        ? "bg-emerald-400/15 text-emerald-300"
                        : "bg-surface-muted text-ink-muted"
                    }`}
                  >
                    {isPublic ? "Public" : "Private"}
                  </span>
                </div>
                <p className="mt-1 text-xs text-ink-muted">
                  {isPublic
                    ? "Recruiters can discover your profile and shared resumes."
                    : "Private by default. Recruiters cannot find you until you switch to public."}
                </p>
              </div>
            </div>
            <div
              role="group"
              aria-label="Profile visibility"
              className="grid min-h-11 shrink-0 grid-cols-2 gap-1 rounded-full border border-line bg-surface p-1 sm:w-56"
            >
              <button
                type="button"
                aria-pressed={!isPublic}
                disabled={!profile || changingVisibility || savingProfile}
                className={`rounded-full px-3 text-xs font-medium transition-colors ${
                  !isPublic
                    ? "bg-emerald-400 text-emerald-950"
                    : "text-ink-muted hover:text-ink"
                } disabled:cursor-not-allowed disabled:opacity-60`}
                onClick={() => changeVisibility("private")}
              >
                Private
              </button>
              <button
                type="button"
                aria-pressed={isPublic}
                disabled={!profile || changingVisibility || savingProfile}
                className={`rounded-full px-3 text-xs font-medium transition-colors ${
                  isPublic
                    ? "bg-emerald-400 text-emerald-950"
                    : "text-ink-muted hover:text-ink"
                } disabled:cursor-not-allowed disabled:opacity-60`}
                onClick={() => changeVisibility("public")}
              >
                Public
              </button>
            </div>
          </div>
          {!profile ? (
            <p className="mt-3 text-xs text-ink-muted">
              Save your profile first, then choose who can discover it.
            </p>
          ) : null}
        </div>

        <div className="mt-6 grid gap-5 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="profile-display-name" className={LABEL}>
              Display name
            </label>
            <input
              id="profile-display-name"
              className="field"
              value={displayName}
              maxLength={100}
              required
              onChange={(event) => setDisplayName(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="profile-headline" className={LABEL}>
              Headline
            </label>
            <input
              id="profile-headline"
              className="field"
              value={headline}
              maxLength={160}
              placeholder="Final-year computer science student"
              onChange={(event) => setHeadline(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5 sm:col-span-2">
            <label htmlFor="profile-target-role" className={LABEL}>
              Target role
            </label>
            <input
              id="profile-target-role"
              className="field"
              value={targetRole}
              maxLength={150}
              placeholder="Software engineer"
              onChange={(event) => setTargetRole(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5 sm:col-span-2">
            <label htmlFor="profile-summary" className={LABEL}>
              Professional summary
            </label>
            <textarea
              id="profile-summary"
              className="field-area min-h-28"
              value={professionalSummary}
              maxLength={2000}
              onChange={(event) => setProfessionalSummary(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5 sm:col-span-2">
            <label htmlFor="profile-skills" className={LABEL}>
              Skills
            </label>
            <input
              id="profile-skills"
              className="field"
              value={skills}
              placeholder="TypeScript, React, PostgreSQL"
              onChange={(event) => setSkills(event.target.value)}
            />
            <p className="text-xs text-ink-muted">Separate skills with commas (max 30).</p>
          </div>
        </div>

        <div className="mt-8">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="font-display text-base font-semibold text-ink">Education</h3>
            <button
              type="button"
              className={SECONDARY}
              onClick={() =>
                setEducation((current) => [
                  ...current,
                  { institution: "", qualification: "", period: "" },
                ])
              }
            >
              <Plus size={16} aria-hidden="true" />
              Add education
            </button>
          </div>
          <div className="mt-3 flex flex-col gap-3">
            {education.length === 0 ? (
              <p className="text-sm text-ink-muted">No education entries yet.</p>
            ) : null}
            {education.map((entry, index) => (
              <div key={index} className="grid min-w-0 gap-3 rounded-xl border border-line p-3 sm:grid-cols-3 sm:p-4">
                <input
                  className="field"
                  aria-label={`Institution ${index + 1}`}
                  placeholder="Institution"
                  value={entry.institution}
                  maxLength={120}
                  onChange={(event) =>
                    setEducation((current) =>
                      current.map((item, itemIndex) =>
                        itemIndex === index
                          ? { ...item, institution: event.target.value }
                          : item,
                      ),
                    )
                  }
                />
                <input
                  className="field"
                  aria-label={`Qualification ${index + 1}`}
                  placeholder="Qualification"
                  value={entry.qualification}
                  maxLength={120}
                  onChange={(event) =>
                    setEducation((current) =>
                      current.map((item, itemIndex) =>
                        itemIndex === index
                          ? { ...item, qualification: event.target.value }
                          : item,
                      ),
                    )
                  }
                />
                <div className="flex min-w-0 items-center gap-2">
                  <input
                    className="field min-w-0 flex-1"
                    aria-label={`Education period ${index + 1}`}
                    placeholder="2022-2026"
                    value={entry.period}
                    maxLength={60}
                    onChange={(event) =>
                      setEducation((current) =>
                        current.map((item, itemIndex) =>
                          itemIndex === index
                            ? { ...item, period: event.target.value }
                            : item,
                        ),
                      )
                    }
                  />
                  <button
                    type="button"
                    className={`${SECONDARY} shrink-0`}
                    aria-label={`Remove education ${index + 1}`}
                    onClick={() =>
                      setEducation((current) =>
                        current.filter((_, itemIndex) => itemIndex !== index),
                      )
                    }
                  >
                    Remove
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="mt-8">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-display text-base font-semibold text-ink">Experience</h3>
              <p className="mt-1 text-xs text-ink-muted">
                Keep the most recent role first.
              </p>
            </div>
            <button
              type="button"
              className={SECONDARY}
              onClick={() =>
                setExperience((current) => [
                  ...current,
                  { organisation: "", role: "", period: "", summary: "" },
                ])
              }
            >
              <Plus size={16} aria-hidden="true" />
              Add experience
            </button>
          </div>
          <div className="mt-3 flex flex-col gap-3">
            {experience.length === 0 ? (
              <p className="text-sm text-ink-muted">No experience entries yet.</p>
            ) : null}
            {experience.map((entry, index) => (
              <div
                key={index}
                className="min-w-0 rounded-2xl border border-line bg-raised/30 p-4 sm:p-5"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-ink">
                      {entry.role.trim() || `Experience ${index + 1}`}
                    </p>
                    <p className="mt-0.5 truncate text-xs text-ink-muted">
                      {entry.organisation.trim() || "Organisation"}
                      {entry.period.trim() ? ` · ${entry.period.trim()}` : ""}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="grid h-11 w-11 shrink-0 place-items-center rounded-full border border-line text-ink-muted transition-colors hover:border-red-500/40 hover:text-red-300 focus-visible:ring-2 focus-visible:ring-red-400"
                    aria-label={`Remove experience ${index + 1}`}
                    onClick={() =>
                      setExperience((current) =>
                        current.filter((_, itemIndex) => itemIndex !== index),
                      )
                    }
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
                </div>

                <div className="mt-4 grid min-w-0 gap-3 sm:grid-cols-2">
                  <label className="flex min-w-0 flex-col gap-1.5">
                    <span className={LABEL}>Role</span>
                    <input
                      className="field"
                      placeholder="Frontend Engineer"
                      value={entry.role}
                      maxLength={120}
                      onChange={(event) =>
                        setExperience((current) =>
                          current.map((item, itemIndex) =>
                            itemIndex === index
                              ? { ...item, role: event.target.value }
                              : item,
                          ),
                        )
                      }
                    />
                  </label>
                  <label className="flex min-w-0 flex-col gap-1.5">
                    <span className={LABEL}>Organisation</span>
                    <input
                      className="field"
                      placeholder="Company or project"
                      value={entry.organisation}
                      maxLength={120}
                      onChange={(event) =>
                        setExperience((current) =>
                          current.map((item, itemIndex) =>
                            itemIndex === index
                              ? { ...item, organisation: event.target.value }
                              : item,
                          ),
                        )
                      }
                    />
                  </label>
                </div>

                <div className="mt-3 grid min-w-0 gap-3 sm:grid-cols-[minmax(0,0.6fr)_minmax(0,1.4fr)]">
                  <label className="flex min-w-0 flex-col gap-1.5">
                    <span className={LABEL}>Period</span>
                    <input
                      className="field"
                      placeholder="2025-2026"
                      value={entry.period}
                      maxLength={60}
                      onChange={(event) =>
                        setExperience((current) =>
                          current.map((item, itemIndex) =>
                            itemIndex === index
                              ? { ...item, period: event.target.value }
                              : item,
                          ),
                        )
                      }
                    />
                  </label>
                  <label className="flex min-w-0 flex-col gap-1.5">
                    <span className={LABEL}>Highlights</span>
                    <input
                      className="field"
                      placeholder="What did you build or improve?"
                      value={entry.summary}
                      maxLength={500}
                      onChange={(event) =>
                        setExperience((current) =>
                          current.map((item, itemIndex) =>
                            itemIndex === index
                              ? { ...item, summary: event.target.value }
                              : item,
                          ),
                        )
                      }
                    />
                  </label>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="mt-8">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="font-display text-base font-semibold text-ink">External links</h3>
              <p className="mt-1 text-xs text-ink-muted">
                Add the profiles you want a recruiter to open.
              </p>
            </div>
            <button
              type="button"
              className={SECONDARY}
              disabled={externalLinks.length >= 10}
              onClick={addExternalLink}
            >
              <Plus size={16} aria-hidden="true" />
              Add link
            </button>
          </div>

          <div className="mt-3 flex flex-col gap-2">
            {externalLinks.length === 0 ? (
              <div className="rounded-xl border border-dashed border-line px-4 py-5">
                <p className="text-sm text-ink-muted">
                  No links yet. Add LinkedIn, GitHub, dev.to, Devpost or your website.
                </p>
              </div>
            ) : null}
            {externalLinks.map((link, index) => {
              const option =
                EXTERNAL_LINK_KINDS.find((item) => item.value === link.kind) ??
                EXTERNAL_LINK_KINDS[4];
              return (
                <div
                  key={index}
                  className="flex min-w-0 flex-col gap-2 rounded-xl border border-line bg-raised/30 p-3 sm:flex-row sm:items-center"
                >
                  <div className="relative min-w-0 sm:w-44">
                    <Link2
                      className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-ink-muted"
                      size={16}
                      aria-hidden="true"
                    />
                    <select
                      className="field w-full appearance-none pl-10"
                      aria-label={`Link type ${index + 1}`}
                      value={link.kind}
                      onChange={(event) =>
                        updateExternalLink(index, {
                          kind: event.target.value as ExternalLinkKind,
                        })
                      }
                    >
                      {EXTERNAL_LINK_KINDS.map((item) => (
                        <option key={item.value} value={item.value}>
                          {item.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <input
                    type="url"
                    inputMode="url"
                    className="field min-w-0 flex-1"
                    aria-label={`${option.label} URL`}
                    placeholder={option.placeholder}
                    value={link.url}
                    maxLength={500}
                    onChange={(event) =>
                      updateExternalLink(index, { url: event.target.value })
                    }
                  />
                  <button
                    type="button"
                    className="grid h-11 w-11 shrink-0 place-items-center rounded-full border border-line text-ink-muted transition-colors hover:border-red-500/40 hover:text-red-300 focus-visible:ring-2 focus-visible:ring-red-400"
                    aria-label={`Remove ${option.label} link`}
                    onClick={() => removeExternalLink(index)}
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>
          <p className="mt-2 text-xs text-ink-muted">
            Up to 10 links. Missing https:// is added automatically.
          </p>
        </div>

        {profileError ? (
          <p role="alert" className="mt-4 text-sm text-red-400">
            {profileError}
          </p>
        ) : null}
        {profileNotice ? (
          <p role="status" className="mt-4 text-sm text-emerald-300">
            {profileNotice}
          </p>
        ) : null}

        <div className="mt-6">
          <button
            type="button"
            className={`${PRIMARY} w-full sm:w-auto`}
            disabled={savingProfile || changingVisibility || !displayName.trim()}
            onClick={saveProfile}
          >
            {savingProfile ? "Saving…" : "Save profile"}
          </button>
        </div>
      </section>

      <section className={CARD} aria-labelledby="resume-heading">
        <h2 id="resume-heading" className="font-display text-lg font-semibold text-ink">
          Resumes
        </h2>
        <p className="mt-1 max-w-2xl text-sm text-ink-muted">
          Upload a PDF, DOC or DOCX up to 5 MB. Sharing with recruiters is off by
          default, and can be revoked at any time.
        </p>

        {!profile ? (
          <p className="mt-4 text-sm text-ink-muted">
            Save your profile before uploading a resume.
          </p>
        ) : (
          <div className="mt-5 rounded-xl border border-line p-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                className="block w-full min-w-0 text-sm text-ink-soft file:mr-3 file:cursor-pointer file:rounded-full file:border-0 file:bg-emerald-400 file:px-4 file:py-2 file:text-sm file:font-semibold file:text-emerald-950"
                onChange={(event) => setResumeFile(event.target.files?.[0] ?? null)}
              />
              <button
                type="button"
                className={`${PRIMARY} w-full shrink-0 sm:w-auto`}
                disabled={uploading}
                onClick={uploadResume}
              >
                {uploading ? "Uploading…" : "Upload resume"}
              </button>
            </div>
            <label className="mt-3 flex items-start gap-2 text-sm text-ink-soft">
              <input
                type="checkbox"
                className="mt-1"
                checked={shareOnUpload}
                onChange={(event) => setShareOnUpload(event.target.checked)}
              />
              <span>
                I consent to sharing this resume with recruiters. I can revoke
                this consent later.
              </span>
            </label>
          </div>
        )}

        {resumeError ? (
          <p role="alert" className="mt-4 text-sm text-red-400">
            {resumeError}
          </p>
        ) : null}

        <div className="mt-5 flex flex-col gap-3">
          {resumes.length === 0 ? (
            <p className="text-sm text-ink-muted">No resumes uploaded yet.</p>
          ) : null}
          {resumes.map((resume) => (
            <div
              key={resume.resumeId}
              className="flex flex-col gap-3 rounded-xl border border-line p-4 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-ink" title={resume.originalFileName}>
                  {resume.originalFileName}
                </p>
                <p className="mt-1 text-xs text-ink-muted">
                  {formatBytes(resume.fileSizeBytes)} · uploaded {formatDate(resume.createdAt)} ·{" "}
                  {resume.isSharedWithRecruiters
                    ? "shared with recruiters"
                    : "private"}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <a
                  className={SECONDARY}
                  href={`/api/v1/profile/resumes/${resume.resumeId}`}
                >
                  Download
                </a>
                <button
                  type="button"
                  className={SECONDARY}
                  disabled={busyResumeId === resume.resumeId}
                  onClick={() => updateSharing(resume, !resume.isSharedWithRecruiters)}
                >
                  {resume.isSharedWithRecruiters ? "Revoke sharing" : "Share"}
                </button>
                <button
                  type="button"
                  className={DANGER}
                  disabled={busyResumeId === resume.resumeId}
                  onClick={() => deleteResume(resume)}
                >
                  Delete
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className={CARD}>
        <h2 className="font-display text-lg font-semibold text-ink">Account and data</h2>
        <p className="mt-2 max-w-2xl text-sm text-ink-muted">
          Export your data or request account deletion with a 7-day cancellation
          period.
        </p>
        <a className={`${SECONDARY} mt-4 w-full sm:w-auto`} href="/account/deletion">
          Manage account and data
        </a>
      </section>
    </div>
  );
}
