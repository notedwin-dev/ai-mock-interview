"use client";

import { useRef, useState } from "react";

const RESUME_CONSENT_VERSION = "2026-11";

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

const CARD = "rounded-2xl border border-line bg-surface p-6";
const LABEL = "text-sm font-medium text-ink-soft";
const PRIMARY =
  "inline-flex h-10 cursor-pointer items-center justify-center rounded-full bg-emerald-400 px-5 text-sm font-semibold text-emerald-950 outline-none transition-all hover:bg-emerald-300 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-emerald-400 disabled:cursor-not-allowed disabled:opacity-60";
const SECONDARY =
  "inline-flex h-9 cursor-pointer items-center justify-center rounded-full border border-line px-4 text-sm text-ink outline-none transition-colors hover:bg-surface-muted focus-visible:ring-2 focus-visible:ring-emerald-400 disabled:cursor-not-allowed disabled:opacity-60";
const DANGER =
  "inline-flex h-9 cursor-pointer items-center justify-center rounded-full border border-red-500/40 px-4 text-sm text-red-300 outline-none transition-colors hover:bg-red-500/10 focus-visible:ring-2 focus-visible:ring-red-400 disabled:cursor-not-allowed disabled:opacity-60";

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

function splitLinks(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((link) => link.trim())
    .filter(Boolean);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(value: string): string {
  return new Date(value).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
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
  const [portfolioLinks, setPortfolioLinks] = useState(
    initialProfile?.portfolioLinks.join("\n") ?? "",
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

  async function saveProfile() {
    clearProfileMessages();
    const incompleteEducation = education.some(
      (entry) =>
        (entry.institution.trim() || entry.qualification.trim()) &&
        (!entry.institution.trim() || !entry.qualification.trim()),
    );
    const incompleteExperience = experience.some(
      (entry) =>
        (entry.organisation.trim() || entry.role.trim()) &&
        (!entry.organisation.trim() || !entry.role.trim()),
    );
    if (incompleteEducation || incompleteExperience) {
      setProfileError("Complete or remove the partially filled education and experience rows.");
      return;
    }

    const body = {
      displayName: displayName.trim(),
      ...(headline.trim() ? { headline: headline.trim() } : {}),
      ...(targetRole.trim() ? { targetRole: targetRole.trim() } : {}),
      ...(professionalSummary.trim()
        ? { professionalSummary: professionalSummary.trim() }
        : {}),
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
      portfolioLinks: splitLinks(portfolioLinks),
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

  async function changeVisibility() {
    if (!profile) return;
    clearProfileMessages();
    setChangingVisibility(true);
    try {
      const response = await fetch("/api/v1/profile/visibility", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ visibility: isPublic ? "private" : "public" }),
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
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 id="profile-details-heading" className="font-display text-lg font-semibold text-ink">
              Candidate profile
            </h2>
            <p className="mt-1 max-w-xl text-sm text-ink-muted">
              This information is used for recruiter discovery only when you make
              the profile public. It is never shared automatically.
            </p>
          </div>
          {profile ? (
            <span className="rounded-full border border-line px-3 py-1 text-xs text-ink-muted">
              {isPublic ? "Public" : "Private"}
            </span>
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
              className="field min-h-28"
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
          <div className="flex items-center justify-between gap-3">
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
              Add education
            </button>
          </div>
          <div className="mt-3 flex flex-col gap-3">
            {education.length === 0 ? (
              <p className="text-sm text-ink-muted">No education entries yet.</p>
            ) : null}
            {education.map((entry, index) => (
              <div key={index} className="grid gap-3 rounded-xl border border-line p-4 sm:grid-cols-3">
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
                <div className="flex gap-2">
                  <input
                    className="field"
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
                    className={SECONDARY}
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
          <div className="flex items-center justify-between gap-3">
            <h3 className="font-display text-base font-semibold text-ink">Experience</h3>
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
              Add experience
            </button>
          </div>
          <div className="mt-3 flex flex-col gap-3">
            {experience.length === 0 ? (
              <p className="text-sm text-ink-muted">No experience entries yet.</p>
            ) : null}
            {experience.map((entry, index) => (
              <div key={index} className="grid gap-3 rounded-xl border border-line p-4 sm:grid-cols-2">
                <input
                  className="field"
                  aria-label={`Organisation ${index + 1}`}
                  placeholder="Organisation"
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
                <input
                  className="field"
                  aria-label={`Role ${index + 1}`}
                  placeholder="Role"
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
                <input
                  className="field"
                  aria-label={`Experience period ${index + 1}`}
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
                <div className="flex gap-2">
                  <input
                    className="field"
                    aria-label={`Experience summary ${index + 1}`}
                    placeholder="Short summary"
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
                  <button
                    type="button"
                    className={SECONDARY}
                    aria-label={`Remove experience ${index + 1}`}
                    onClick={() =>
                      setExperience((current) =>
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

        <div className="mt-8 flex flex-col gap-1.5">
          <label htmlFor="profile-links" className={LABEL}>
            Portfolio links
          </label>
          <textarea
            id="profile-links"
            className="field min-h-24"
            value={portfolioLinks}
            placeholder={"https://github.com/you\nhttps://your-portfolio.example"}
            onChange={(event) => setPortfolioLinks(event.target.value)}
          />
          <p className="text-xs text-ink-muted">One link per line (max 10).</p>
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

        <div className="mt-6 flex flex-wrap gap-3">
          <button
            type="button"
            className={PRIMARY}
            disabled={savingProfile || !displayName.trim()}
            onClick={saveProfile}
          >
            {savingProfile ? "Saving…" : "Save profile"}
          </button>
          {profile ? (
            <button
              type="button"
              className={SECONDARY}
              disabled={changingVisibility}
              onClick={changeVisibility}
            >
              {changingVisibility
                ? "Updating…"
                : isPublic
                  ? "Make profile private"
                  : "Make profile public"}
            </button>
          ) : (
            <p className="self-center text-xs text-ink-muted">
              Save the profile before changing visibility.
            </p>
          )}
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
                className="block w-full text-sm text-ink-soft file:mr-3 file:cursor-pointer file:rounded-full file:border-0 file:bg-emerald-400 file:px-4 file:py-2 file:text-sm file:font-semibold file:text-emerald-950"
                onChange={(event) => setResumeFile(event.target.files?.[0] ?? null)}
              />
              <button
                type="button"
                className={PRIMARY}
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
        <a className={`${SECONDARY} mt-4`} href="/account/deletion">
          Manage account and data
        </a>
      </section>
    </div>
  );
}
