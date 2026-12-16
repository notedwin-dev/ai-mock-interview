# AIMIS — AI-Assisted Mock Interview Simulation and Feedback System

Final Year Project (APU3F2605SE). AIMIS is a web application where candidates practise job
interviews by voice against an AI interviewer, then receive a structured, criteria-based
evaluation of each answer. Recruiters can discover only the candidates who have chosen to make
their profile public.

## Live application

The supervisor and second marker do not need to run the code themselves. The deployed application
is available at **https://aimis.notedwin.dev**. The sections below on setup and deployment are for
developers who want to run or extend the project locally.

## What it does

**Candidates**

- Create an interview for a target role, job description and interview type, and choose an
  evaluation style (Supportive, Balanced or Rigorous).
- Take a live voice interview with a meeting-style room: microphone and speaker checks in a
  waiting room, real-time speech-to-text transcript, spoken interviewer questions, follow-up
  questions that adapt to each answer, and a typed-answer fallback.
- Get a feedback report once the interview ends: an overall score, strengths, improvement areas,
  and per-answer feedback with a recommended answer. The score is weighted across five criteria
  (relevance, accuracy, depth and evidence, structure and reasoning, communication). Evaluation
  runs on assessment units (a question with its follow-ups), once per interview, with bounded
  retries and a manual Retry if it fails.
- Review interview history, transcripts and reports. They stay until the owner deletes them.
- Manage a profile (private by default), publish it to recruiters, and upload résumés with
  explicit, revocable sharing consent.
- Export account data and delete the account, with a seven-day grace period before permanent
  deletion.

**Recruiters**

- Sign up as a recruiter and search the public profiles of candidates who opted in. Résumés are
  visible only where the candidate has granted active consent.

**Bring your own AI providers (BYOK)**

Each candidate configures speech recognition (ASR), the interviewer LLM, text-to-speech (TTS)
and the feedback scorer independently, or switches to a pre-configured realtime agent runtime.
Keys are encrypted at rest (AES-256-GCM), write-only in the UI, and used only on the server.
Supported presets include Google, OpenAI, Anthropic, DeepSeek, Z.ai GLM, Qwen, Fish Audio and
ElevenLabs, plus a custom OpenAI-compatible endpoint with its own per-capability settings. Exact
model IDs are preserved, and a failed provider is reported rather than silently replaced.

Out of scope by design: camera or recorded media is never used as AI input, and the admin portal
is deferred (see [DEFERRED-ADMIN-PORTAL.md](DEFERRED-ADMIN-PORTAL.md)).

## Stack

| Concern | Choice |
| --- | --- |
| Framework | Next.js 16.4 (App Router, Turbopack), React 19, TypeScript |
| Styling | Tailwind CSS 4 |
| Database | PostgreSQL 17 with Prisma 7.10 and `@prisma/adapter-pg` (15 tables) |
| Auth | Auth.js v5 (credentials, JWT sessions), Argon2id password hashing |
| Validation | zod 4 |
| AI access | Vercel AI SDK with Google and OpenAI-compatible providers |
| Realtime voice | LiveKit (WebRTC room, LiveKit Agents worker for the interviewer) |
| Storage | Local volume or S3-compatible bucket for résumés; optional Upstash Redis cache |
| Testing | Vitest (147 test files); GitHub Actions CI |
| Hosting | Vercel for the app, LiveKit Cloud for the agent worker, Docker Compose for self-hosting |

## Repository layout

```
src/app/                  Next.js routes: signin/signup, dashboard (candidate), recruiter,
                          interview/[token] (live room), account deletion, api/v1/** handlers
src/components/           UI: interview room, planner, dashboard, provider configuration
src/lib/providers/        provider registry, encrypted configuration, model and voice discovery
src/lib/ai/               ASR, LLM and TTS adapters (including Fish Audio streaming TTS)
src/lib/interview/        sessions, invitations, LiveKit tokens and lifecycle, transcripts
src/lib/evaluation/       rubric, scoring schema, prompt and evaluation service
src/lib/profile/          candidate profile, résumés and recruiter-visible fields
src/lib/account/          export and seven-day deletion workflow
src/proxy.ts              Next.js 16 proxy (redirects only; authorization is in route handlers)
agents/                   Dockerfile and deploy notes for the LiveKit agent worker
scripts/                  agent entrypoint, dev-account seed, build wrapper, provider probes
prisma/                   schema and append-only migrations
deploy/                   NGINX config and database init for Docker Compose
```

`AGENTS.md` holds the working rules for contributors and coding agents (branching, schema
freeze, migrations, agent deployment). `IMPLEMENTATION-STATUS.md` is a point-in-time audit from
2026-12-01 and predates several features above, so treat it as history rather than current state.

## Prerequisites

- Node.js 22 and pnpm 12 (`packageManager` is pinned in `package.json`; enable it with
  `corepack enable`)
- PostgreSQL 17: either Docker (`docker compose up -d db`) or Prisma's bundled local Postgres
  (`pnpm db:local`)
- For voice interviews: a LiveKit project (the free tier works) and a Google Gemini API key

## Getting started

```bash
pnpm install                 # also runs `prisma generate`
cp .env.example .env         # then fill in the values below
```

Start Postgres with Docker, or with `pnpm db:local` (it prints a `postgres://…` URL for
`DATABASE_URL`). Then apply the migrations and run the app:

```bash
pnpm db:deploy
pnpm dev
```

The app runs at http://localhost:3000. Sign up as a candidate, then open **Configuration** to
add provider keys and choose Custom or Realtime mode. `pnpm seed:dev` creates a ready-made
development candidate with provider rows taken from your `.env`; `SEED_EMAIL` and
`SEED_PASSWORD` override its defaults.

Live voice interviews also need the agent worker running next to the app:

```bash
pnpm agent
```

### Environment variables

`.env` is local only and must never be committed. `.env.example` is the template.

| Variable | Needed for |
| --- | --- |
| `DATABASE_URL` | Database connection (required to boot) |
| `SHADOW_DATABASE_URL` | `prisma migrate dev` only; never point it at a real database |
| `AUTH_SECRET` | Signing Auth.js sessions (`openssl rand -base64 32`) |
| `AUTH_TRUST_HOST` | Set to `true` when self-hosting behind a proxy |
| `PROVIDER_ENCRYPTION_MASTER_KEY`, `PROVIDER_ENCRYPTION_KEY_VERSION` | Encrypting saved provider keys (32-byte base64 key); `PROVIDER_ENCRYPTION_LEGACY_KEYS` only during rotation |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | Voice interview rooms and LiveKit webhooks |
| `GOOGLE_GENERATIVE_AI_API_KEY` | The agent worker and the seed script |
| `APP_URL` (and `ALLOWED_APP_URLS`) | Public origin of the app, used by the agent to call back |
| `STORAGE_LOCAL_ROOT` or `STORAGE_S3_*` | Résumé storage (local volume or S3-compatible bucket) |
| `CRON_SECRET` | Authorizing the scheduled account and recording purge |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Optional shared cache |
| `TEST_DATABASE_URL` | Optional database-backed tests (`*.db.test.ts` skip when unset) |

Users' own provider keys (Google, Fish Audio, ElevenLabs and so on) are entered in the app, not
in `.env`. Secrets are never sent to the browser or written to logs.

## Scripts

| Command | Purpose |
| --- | --- |
| `pnpm dev` / `build` / `start` | Run, build and serve the Next.js app |
| `pnpm lint` / `typecheck` / `test` | ESLint, `tsc --noEmit`, Vitest |
| `pnpm verify` | lint + typecheck + test; the minimum gate for every change |
| `pnpm db:migrate` / `db:deploy` | Create and apply a migration (dev) / apply existing migrations |
| `pnpm db:generate` / `db:studio` / `db:local` | Regenerate the client, open Prisma Studio, run a local Postgres |
| `pnpm agent` | Run the LiveKit agent worker locally |
| `pnpm agent:deploy` | Build the agent image and deploy it to LiveKit Cloud |
| `pnpm seed:dev` | Create the development candidate and provider rows |

## Deployment

- **App:** deployed to Vercel (`vercel.json` runs `prisma generate`, builds, and schedules a
  daily `/api/internal/purge-expired` cron). Point a LiveKit webhook at
  `https://<host>/api/v1/webhooks/livekit` for `room_started` and `room_finished`.
- **Agent worker:** runs on LiveKit Cloud from `agents/Dockerfile`. Never run plain
  `lk agent deploy` from the repository root, because that builds the web app image instead. Use
  `pnpm agent:deploy` and follow [agents/DEPLOY.md](agents/DEPLOY.md), including its
  verification steps.
- **Self-hosting:** `docker compose up -d --build` starts Postgres, the app and NGINX on port 80
  (enable HTTPS in `docker-compose.yml` once certificates exist). Run `pnpm db:deploy` against
  the deployed database.

## Contributing

Work happens on a `feature/*`, `bugfix/*` or `refactor/*` branch, opened as a pull request
against `staging`; `staging` is promoted to `main` through a separate reviewed PR. Run
`pnpm verify` before opening a PR. Prisma migrations are append-only, and `prisma/schema.prisma`
is currently frozen. The full rules are in [AGENTS.md](AGENTS.md).

## Notes

- Next.js 16 replaces `middleware.ts` with `proxy.ts`, and Prisma 7 requires a driver adapter
  and reads its config from `prisma7.config.ts`.
- `output: "standalone"` is enabled only for the Docker build (`BUILD_STANDALONE=1`), so local
  `pnpm build` and `pnpm start` stay normal.
- AI evaluation is guidance for practice, not a hiring decision.
