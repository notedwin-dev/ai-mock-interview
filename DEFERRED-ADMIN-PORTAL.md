# Deferred Admin Portal — provider configuration scope

Owner direction 2026-11-30. This is a **deferred** application, to be built only
after the candidate interview workflow is complete and tested. Notion task:
[FYP-7 — Admin Dashboard](https://app.notion.com/p/3b11f0a3fda78039bd59dbbde7855937)
(Status: Backlog). Do **not** create a duplicate task.

Until then, the server-side constants in `src/lib/providers/registry.ts`,
`src/lib/providers/realtime-models.ts`, `src/lib/providers/voice-catalog.ts`,
`src/lib/interview/realtime-token.ts` and related modules remain authoritative.
Exact model/voice IDs are preserved; no silent substitutions.

## Deferred capabilities (Admin role only)

- Add/delete **preset model providers**, with a clearly defined **Zero Data Retention (ZDR)** search filter.
- Add/delete **Decisions API providers** (e.g. `gemini-decision-1`, OpenRouter equivalents), with the same clearly defined ZDR search filter.
- Add/update/remove the approved **model ID lists** per provider and capability.
- Add/update/remove the approved **voice IDs** per preset TTS provider, plus realtime voice options where documented.
- Maintain the admin-fixed **realtime model/provider mapping** (currently `realtime-models.ts`).
- Manage user account status, interview categories and question templates, and basic system usage information (original FYP-7 scope).

## Current interim source for the Decisions API (owner decision 2026-11-30)

The semantic turn-detection gate reads an **admin-configured platform secret**,
`DECISIONS_API_KEY`, through `src/lib/interview/decisions-env.ts`. It is never
taken from the candidate's provider configuration — candidates must not bear
this cost even though the API is currently on a free tier. Model ID remains the
exact `gemini-decision-1`. If the secret is absent, the gate is disabled and
interviews use the timed-grace + "Done speaking" fallback; no candidate key is
ever substituted. The Admin Portal replaces only this seam with trusted
admin-managed DB configuration (with the ZDR filter) when it is built.

## Constraints

- Trusted server-side configuration only; no candidate/recruiter self-service path.
- No client bundles, logs or error responses may contain provider credentials.
- ZDR means **Zero Data Retention** — the search filter must let administrators distinguish providers whose terms/endpoints support zero retention.
- Migrating hardcoded values to admin-managed tables is a schema and architecture change requiring its own approved decision.
