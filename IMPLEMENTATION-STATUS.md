# Implementation status — 2026-12-01 audit

Canonical Notion page: [Implementation Status & Deferred Gaps (2026-12-01)](https://app.notion.com/p/4291f0a3fda7818b972beac5d9db556b).
Task Tracker entries are linked by ID below. Update the Notion task status when work starts or finishes.

## Genuine missing features

| Area | Status | Requirements | Task |
| --- | --- | --- | --- |
| Read-only interview details transcript | Partial: live-room sidebar exists, but no dedicated history view, unit grouping, evaluation status or download | FR-HISTORY-002, FR-TRANSCRIPT-005/006 | FYP-6, FYP-22 |
| Evaluation record + trigger | Missing: end routes only mark the session completed | FR-EVAL-001, FR-ASYNC-001/007 | FYP-17 |
| Rubric + structured scorer output | Missing: evaluation tables exist but are never written | FR-EVAL-002..014, NFR-USE-005 | FYP-15 |
| Background worker, retries, polling | Missing: no worker/API; feedback page is static | FR-ASYNC-002..006 | FYP-17 |
| Rich feedback report UI | Placeholder only: no per-unit criteria, evidence or recommended answers | FR-EVAL-004..013 | FYP-17 |
| Transcript download | Missing: no route | FR-TRANSCRIPT-006 | FYP-22 |
| Full history + delete history | Partial: dashboard shows latest six only; no delete API/UI | FR-HISTORY-001/006 | FYP-6 |
| Performance analytics + comparability | Missing | FR-HISTORY-004/005 | FYP-6 |
| Candidate profile UI | Backend exists; profile page only shows identity and AI configuration | FR-PROFILE-001/004 | FYP-6 |
| Profile visibility UI | API exists; no UI | FR-PROFILE-002 | FYP-6 |
| Resume upload/manage/consent UI | APIs exist; no UI | FR-PROFILE-005/006 | FYP-6 |
| Recruiter application | Recruiter signup exists, but dashboard/pages require candidate role; no discovery, public profile or resume access | FR-RECRUITER-001..004 | FYP-24 |
| Account deletion + seven-day grace | Missing: columns and cascade tests only | FYP-18 / FR-AUTH-009 | FYP-18 |
| Native realtime interviewer `end_call` | Custom room supports it; LiveKit agent has no end-call tool | FR-EVAL-001 | FYP-17 |
| Prompt provenance | Placeholder `v0-typed-slice`; no prompt registry | FR-EVAL-014 | FYP-15 |

## Production-hardening gaps

1. **SSRF DNS rebinding / redirect pinning** — hostname validation is not rechecked at connect time for user-supplied Base URLs. Explicitly deferred in `ssrf.ts` and `probe.ts`.
2. **In-process state** — room turn claims and ASR stream maps live in process memory. Multi-instance/serverless deployments need a shared lease and shared stream routing.
3. **Local-volume resume storage** — fine for a single Docker container, not durable or shared on serverless.
4. **Evaluation execution model** — immediate inline scoring plus a background worker needs a scheduler/worker strategy; serverless timeouts can strand jobs.

Tracked as **FYP-23**.

## Stale comments (not gaps)

- `service.ts` / `validation.ts` M2 voice-loop comments: voice input is implemented.
- `agent.ts` backlog-slice comment: conversational planner is implemented.
- `probe.ts` M2 adapter branch: all current presets are probeable; guard remains for future presets.
- `realtime-token.ts` stub comment: test seam, not missing functionality.

## Deferred by design

- Admin Portal and admin-managed provider/model/voice catalogues (FYP-7).
- Camera as AI input and reference recordings: explicitly out of scope.
- Provider webhooks/notifications: deferred by the approved async design.

## Recommended order

1. Transcript details + download (FYP-22).
2. Evaluation engine + rich feedback (FYP-15, FYP-17).
3. Profile/resume UI and recruiter discovery (FYP-6 scope, FYP-24).
4. History delete + analytics (FYP-6).
5. SSRF/shared-state/storage hardening before multi-instance deployment (FYP-23).
6. Admin Portal last (FYP-7).

## Verification note

This file records implementation status, not completed work. Do not mark a requirement implemented until code, tests and evidence exist. Minimum gate for code changes: `pnpm build`, `pnpm lint`, `pnpm test`.
