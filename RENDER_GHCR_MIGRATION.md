# KindlyDeploy — GH Actions + GHCR builds, Render hosting (Azure removal)

## 1. What Azure was actually used for (inspected, not assumed)

- **No Azure SDK, no Azure Container Registry, no Azure build service.** Verified by
  grepping the backend: the only Azure references are `README.md`, `DEPLOYMENT.md`,
  and `.github/workflows/main_kindlydeploy.yml` (which deploys the API to Azure App
  Service via `azure/login` + `azure/webapps-deploy`).
- Image building was a plain local `docker build` on the **Azure VM**
  (`src/utils/docker.js: runDockerBuild`, called only from
  `src/workers/deploymentWorker.js`), tagged `kindlydeploy/<projectId>:<deploymentId>`,
  never pushed anywhere. The VM also `docker run` the image behind Traefik.
- So "replacing Azure-based image building" = stop building/running on a VM we no
  longer have. Nothing Azure-specific exists in the runtime code path.

## 2. New end-to-end flow (same DB, same statuses, same APIs)

```
POST /api/projects (unchanged)
  -> Deployment PENDING -> BullMQ `deployments` (jobId = deploymentId, unchanged)
  -> QUEUED (unchanged)
  -> worker picks up, marks BUILDING (unchanged)
  -> NEW: reuse check — latest READY deployment with same project+commitSha and a
     ghcr.io imageTag is redeployed directly (rollback fast-path, no rebuild)
  -> NEW: dispatch `kindly-build.yml` in GITHUB_BUILDER_REPO with
     { repository, commitSha, buildStrategy, dockerfilePath | generatedDockerfile }
     Auth: short-lived GitHub App installation token (contents:read), passed as a
     dispatch input, never stored, never baked into the image.
  -> NEW: poll the Actions run (15s, up to 20min — tell users builds take time),
     mirror milestones into DeploymentLog BUILD rows, keep PENDING->QUEUED->
     BUILDING->READY|FAILED states and DeploymentActivity entries identical.
  -> NEW: verify the GHCR manifest, imageRef =
     ghcr.io/<GHCR_NAMESPACE>/kindlydeploy:<deploymentId>-<shortsha> stored in
     the existing `Deployment.imageTag` column (no migration).
  -> NEW: deploy to Render via the project's deploy hook with `imgURL=<imageRef>`
     (Render requirement: only tag/digest may change). Poll Render deploys API
     when RENDER_API_KEY is set; otherwise the hook 200 + HTTP health check decide.
  -> health check against the Render URL (no Host-header trick needed) ->
     READY + supersede previous + delayed cleanup (unchanged) + screenshot (unchanged,
     works on any public URL) -> rollback/stop paths unchanged.
```

Local-Docker fallback is preserved: when no Render hook is configured (local dev),
the worker `docker pull`s the GHCR image and runs it with the original Traefik labels.

## 3. Required setup

### 3.1 Builder repo + GHCR (platform PAT model, least privilege)

1. Keep `.github/workflows/kindly-build.yml` on `main` of `GITHUB_BUILDER_REPO`.
   It has `run-name: build <deployment_id>` so the worker can correlate runs, and
   `permissions: contents:read, packages:write`.
2. Create a fine-grained PAT (owner of `GHCR_NAMESPACE`) with **Actions: read+write**
   on the builder repo and **Packages: read+write**. Set as `BUILDER_PAT` on the API
   and worker. It dispatches workflows, reads run status, and verifies manifests.
   It is never sent to Render or baked into images.
3. Give the GitHub App `contents:read` (already needed for zipball/detect) — the same
   installation token now authorises the Actions checkout of private user repos.
4. In the user repos: nothing to install. The build runs in the builder repo and
   checks out `owner/repo@sha` with the installation token.

### 3.2 Render (one image-backed service per KindlyDeploy project)

1. Push the image once manually (or via one Actions run), then Dashboard → New →
   Web Service → **Existing Image** → `ghcr.io/<ns>/kindlydeploy:<tag>`.
   For private images add a registry credential (GitHub → GHCR): Render supports
   GHCR private pulls natively.
2. Set the service env vars in the Render dashboard (NOT via KindlyDeploy — the
   backend never forwards decrypted env values to Render; local-Docker path is the
   only place decryption happens, inside `spawn` args as before).
3. Copy the service **deploy hook URL** and **service id**:
   single-project: `RENDER_DEPLOY_HOOK_URL` + `RENDER_SERVICE_ID` (+ optional
   `RENDER_SERVICE_URL` fallback); multi-project: `RENDER_DEPLOY_HOOKS_JSON` /
   `RENDER_SERVICES_JSON` maps keyed by KindlyDeploy project id. No DB migration.
4. Create `RENDER_API_KEY` (read+deploy on these services) for status polling and
   public-URL lookup. Without it, deploys still work via hook; readiness is decided
   by the HTTP health check alone.
5. Image tags are immutable per deployment (`<deploymentId>-<shortsha>`); never use
   `:latest` (Render caches mutable tags).

### 3.3 Keep-alive + Upstash discipline (the "hi" cron)

- API exposes **`GET /api/keepalive`** — no auth/DB/Redis, safe to hit every 10 min.
- `.github/workflows/keepalive.yml` pings `${{ secrets.RENDER_KEEPALIVE_URL }}`
  (set to `https://<api>.onrender.com/api/keepalive`) on `*/10 * * * *`. Any external
  cron (cron-job.org, UptimeRobot) works identically.
- Upstash is already on-demand by design and stays that way:
  API never polls Redis (only `/api/redis-health` pings on request); the worker
  exits after `WORKER_IDLE_EXIT_MS` of idleness and is woken per-deployment via
  `wakeWorker`, with the supervisor's Postgres-only sweep every 10 min as safety net.
  Set `WORKER_IDLE_EXIT_MS=600000` on metered Redis, `0` locally.
- SSE `/logs/stream` now polls Postgres every **3s** instead of 1s (backend-only;
  same events/order, UI files untouched) to cut DB load during long builds.
- User messaging: builds take minutes (Actions queue + Docker build + Render deploy
  + health check). States shown are unchanged; only durations grow.

## 4. Security notes

- Installation token: 1h TTL, per-repo, input-only to the build workflow.
- `BUILDER_PAT`: confined to builder repo + packages; stored as env, never logged
  (dispatch body is not logged; `repo_token` input is masked by Actions in run logs
  only if also set as a secret — treat run inputs as sensitive regardless).
- Render deploy hooks are secrets: per-project map or env, never in the DB, never
  returned by any API.
- Build credentials never reach deployed containers: containers get only the image
  + dashboard-managed env vars. Decrypted project env vars are only ever used in the
  local-Docker fallback path.

## 5. Failure / retry / rollback (preserved)

- Build failure/cancel/timeout → `BUILD_FAILED` activity with the Actions run URL →
  Deployment `FAILED`. BullMQ `attempts:3` exponential backoff retries the whole job;
  a retry re-dispatches (idempotent: same deterministic imageRef overwritten).
- Webhook/push path, manual redeploy, stop, and rollback routes are untouched.
  Rollback creates a new Deployment copying commit/branch/Dockerfile; the reuse check
  usually skips the rebuild and goes straight to Render redeploy of the known-good tag.
- `CANCELLED` remains reserved (no cancel endpoint exists, as before).
- Superseded cleanup is Render-aware: Render-hosted deployments skip `docker
  stop/rm/rmi` (no Docker daemon exists) and only record `stoppedAt` + activity.
  Local-Docker deployments clean up exactly as before.

## 6. What was deliberately NOT changed

- No frontend files touched (`git status` must show only `kindly-deploy-backend/`).
- No Prisma schema/migration (imageRef reuses `imageTag`; Render ids live in env maps
  and `containerName`/`localUrl`, exactly like Docker names/URLs before).
- No queue names, job ids, API shapes, or status enum values.
- Azure files (`DEPLOYMENT.md`, `main_kindlydeploy.yml`) are left in place until the
  new path is verified in production — removal is a separate, post-verification step.

## 7. Test checklist (do not call this done until all pass)

1. `POST /api/projects` on a Dockerfile repo → Actions run appears →
   GHCR tag exists → Render redeploys → deployment READY with Render URL.
2. Same for `NODE_FRONTEND` and `NODE_BACKEND` generated Dockerfiles.
3. Push webhook → second deployment builds new tag, supersedes first after 1h cleanup.
4. Rollback to deployment #1 → reuses `ghcr.io` tag (no new Actions run), READY.
5. Break the Dockerfile → deployment FAILED with run URL in activity; retry succeeds.
6. Stop endpoint enqueues cleanup; `GET /:id/build-logs` shows Actions milestones.
7. Free-tier soak: no deployments for 24h → Upstash command count flat; keepalive
   keeps `/api/keepalive` 200; first deploy after idle still wakes and succeeds.
