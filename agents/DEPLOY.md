# LiveKit agent deployment — read before running `lk agent deploy`

This repository contains **two different Docker images**:

| Dockerfile | Purpose | Entrypoint |
| --- | --- | --- |
| `Dockerfile` (repo root) | Next.js **web app** (`next build`, `node server.js`) | web server on port 3000 |
| `agents/Dockerfile` | LiveKit **agent worker** (`node:24-slim`, `@livekit/agents`) | `pnpm agent` → `node scripts/livekit-agent.mjs start` |

> **RULE — never run plain `lk agent deploy` from the repository root.**
> `lk agent deploy` builds from the `Dockerfile` in its working directory. From the
> repo root that is the **web app** image, not the agent image.

## Failure mode (observed 2026-11-29)

Deploying from the repo root built the Next.js app image for the agent. LiveKit Cloud
could not start its runner inside that image and the production agent entered
`CrashLoop` with:

```
starting container: starting sub-container [/etc/run/run.sh]:
creating process: failed to load /etc/run/run.sh: no such file or directory
```

The build log made the mistake obvious: it showed `next build` and app routes such
as `/dashboard/configuration`, and a `node:22-alpine` base — none of which belong to
an agent image. `lk agent versions` showed the broken version recorded
`git_commit: fafbc2f`, a commit whose tree did not even contain `agents/Dockerfile`.

## Correct deployment

### Preferred — local Docker available **and** Enterprise entitlement

```powershell
$env:BUILDKIT_PROGRESS = "plain"
pnpm agent:deploy
```

`BUILDKIT_PROGRESS=plain` is required so the accepted base-image line below is
actually printed: the command can succeed under quiet progress without showing
it, which makes the mandatory build check unverifiable.

This runs `docker build -f agents/Dockerfile -t aimis-agent .` followed by
`lk agent deploy --image aimis-agent`. The `--image` flag is what guarantees the
agent image is used, because no Dockerfile is inferred from the repo root.

`--image` uploads a **prebuilt image**, which requires a **LiveKit Enterprise
entitlement** on the project. Local Docker alone is not sufficient. If the
project does not have that entitlement, use the worktree procedure in
“Fallback — no local Docker daemon (verified working)” below, even when local
Docker is available.

### Fallback — no local Docker daemon (verified working)

Deploy from an **isolated worktree** whose root `Dockerfile` is a copy of
`agents/Dockerfile`. Never modify the shared main checkout.

```powershell
$main = "D:\Programming\ai-mock-interview"
$wt   = "C:\Users\bojio\AppData\Local\Temp\opencode\aimis-review\deploy-fix"

git -C $main worktree add --detach $wt <target-commit>
Copy-Item -LiteralPath "$wt\agents\Dockerfile" -Destination "$wt\Dockerfile" -Force
Set-Location $wt
lk agent deploy --yes
git -C $main worktree remove --force $wt   # after verification
```

`livekit.toml` is tracked in current branches; if it is absent in the chosen
worktree, copy it from an agent worktree before deploying.

## Mandatory post-deploy verification

Do **not** report a deploy as successful until all of these pass. Steps 2–4
apply to both deployment paths; only the build check differs.

1. **Build verification — use the check for the path you deployed.** Both
   paths must show the Node 24 agent base image and **no** `next build` and no
   `node:22-alpine`. Accepted base-image lines are either the resolved
   `FROM docker.io/library/node:24-slim` or the legacy builder output
   `FROM node:${NODE_VERSION}-slim AS base` **only when** the build also shows
   `ARG NODE_VERSION=24` — the value pinned in `agents/Dockerfile`. An
   unresolved `${NODE_VERSION}` with any other value, a `node:22-alpine` base,
   or a `next build` step is still a failure; do not wave those through as
   "legacy output". A repeat build can legitimately reuse the cached
   `pnpm install` layer (`CACHED` / `Using cache` instead of fresh package
   downloads); that is **not** a failure — do not require the install log to
   re-print `@livekit/agents`. Verify the dependency in the resulting image
   instead:
   - **Preferred local-build path (`pnpm agent:deploy` → `--image`):** LiveKit
     does not run a Cloud build for an uploaded prebuilt image, so there is no
     Cloud build log to inspect. Check the **local Docker build output** from
     `docker build -f agents/Dockerfile -t aimis-agent .` for the base image and
     the absence of `next build`, then inspect the built image:
     ```powershell
     docker run --rm --entrypoint sh aimis-agent -c "test -d /app/node_modules/@livekit/agents && echo agents-installed"
     ```
     For a full log with a fresh install (e.g. after changing a dependency),
     run a one-off `docker build --no-cache -f agents/Dockerfile -t aimis-agent .`.
   - **Worktree path (`lk agent deploy --yes`):** check
     `lk agent logs --log-type build` for the base image and the absence of
     `next build`; the `pnpm install --frozen-lockfile` step may be cached. The
     deployed worker's `registered worker` line in step 3 proves
     `@livekit/agents` is present in the image. Where local Docker is available,
     an optional no-cache verification build (`docker build --no-cache
     -f agents/Dockerfile -t aimis-agent .`, then the `docker run` check above)
     gives a fresh install log.
2. `lk agent status` — `Status: Running`, version matches the new deploy.
3. `lk agent logs` — contains `node scripts/livekit-agent.mjs start`,
   `registered worker`, and `Server is listening on port 8081`. No
   `/etc/run/run.sh` error.
4. `lk agent versions` — the new version's `git_commit` attribute matches the
   intended commit.

## Recovery

- Restore service immediately with an **explicit version**:
  `lk agent versions` then `lk agent rollback --version <VERSION> --yes`.
  A bare `lk agent rollback` fails with `tag not found`.
- Rollback only restores an earlier build; if that build was also made from the
  wrong Dockerfile it will crashloop too. **Redeploy correctly** using one of the
  procedures above rather than relying on rollback alone.
- Free ngrok URLs change on every tunnel restart. After restarting the tunnel,
  update the agent secret:
  `lk agent update --secrets "APP_URL=<new-url>" --yes`, then confirm with
  `lk agent secrets`.

## One agent, several app origins

One deployed agent serves production, staging and a developer machine. Every
dispatch carries the origin of the app that created the interview
(`APP_PUBLIC_URL` on that deployment, published as `appBaseUrl` in the dispatch
metadata), and the worker posts transcripts, completion and caption callbacks
there instead of a single `APP_URL`.

Guard: that origin receives worker credentials, so the worker only honours a
dispatched origin listed in the `ALLOWED_APP_URLS` agent secret. Anything else,
including a missing value, falls back to `APP_URL`.

Set one secret per invocation — a single `lk agent update` silently keeps only the
last `--secrets` value, so passing two pairs at once leaves the allowlist unset:

```
lk agent update --secrets "APP_URL=https://aimis.notedwin.dev" --yes
lk agent update --secrets "ALLOWED_APP_URLS=https://aimis.notedwin.dev,https://aimis.staging.notedwin.dev" --yes
lk agent secrets        # confirm both rows exist
```

`lk agent update` rewrites `livekit.toml` and strips its comments; restore it with
`git checkout -- livekit.toml` afterwards.

For a worker you start yourself (`pnpm agent`), the allowlist belongs in **that
process's** environment, not in the cloud secret: put
`ALLOWED_APP_URLS=http://localhost:3000` and `APP_PUBLIC_URL=http://localhost:3000`
in the local `.env` used to launch it. A local dispatch is otherwise refused and
its callbacks fall back to whatever `APP_URL` names, which may be production.

Per-deployment configuration:

| environment | `APP_PUBLIC_URL` | in `ALLOWED_APP_URLS` |
| --- | --- | --- |
| production | `https://aimis.notedwin.dev` | yes (agent secret) |
| staging | `https://aimis.staging.notedwin.dev` | yes (agent secret) |
| local worker + local app | `http://localhost:3000` | yes, in the local `.env` |

Origins are compared canonically, so a trailing slash, an explicit `:443` or an
uppercase host in `ALLOWED_APP_URLS` still matches the dispatched origin.


## Related

- `livekit.toml` — records the `pnpm agent:deploy` rule and agent ID.
- `AGENTS.md` §6 — agent-facing rule.
- Local LiveKit Cloud plan may not include paid instant rollback; prefer a correct
  redeploy over repeated rollback attempts.
