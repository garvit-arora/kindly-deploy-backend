// GitHub Actions image builds (replaces the old `docker build` on the Azure VM).
//
// Flow:
//   1. The worker calls dispatchImageBuild() with the deployment + a short-lived
//      GitHub App installation token (contents:read on the user's repo).
//   2. We trigger `kindly-build.yml` in the builder repo via workflow_dispatch.
//      The workflow checks out the user's repo @ the deployment commit, builds
//      (real or generated Dockerfile), and pushes to GHCR under the platform
//      namespace.
//   3. We poll the run until it concludes, then verify the manifest exists in
//      GHCR and return the immutable image ref + digest.
//
// Least privilege:
//   - BUILDER_PAT needs only `repo` (dispatch + read runs) on the builder repo.
//   - The checkout token is the per-installation token (1h TTL), never stored.
//   - Build credentials never reach deployed containers; Render only gets the
//     public image ref (or a read-only deploy hook call).

const BUILDER_REPO = process.env.GITHUB_BUILDER_REPO || ''
const BUILDER_WORKFLOW = process.env.GITHUB_BUILDER_WORKFLOW || 'kindly-build.yml'
const GHCR_NAMESPACE = (process.env.GHCR_NAMESPACE || '').toLowerCase()

const POLL_INTERVAL_MS = Number(process.env.BUILD_POLL_INTERVAL_MS) || 15000
const BUILD_TIMEOUT_MS = Number(process.env.BUILD_TIMEOUT_MS) || 20 * 60 * 1000

function getBuilderPat() {
  const pat = process.env.BUILDER_PAT

  if (!pat) {
    throw new Error('BUILDER_PAT is missing.')
  }

  return pat
}

function requireBuilderConfig() {
  if (!BUILDER_REPO || !BUILDER_REPO.includes('/')) {
    throw new Error('GITHUB_BUILDER_REPO is missing (expected owner/repo).')
  }

  if (!GHCR_NAMESPACE) {
    throw new Error('GHCR_NAMESPACE is missing.')
  }

  return { builderRepo: BUILDER_REPO, namespace: GHCR_NAMESPACE }
}

// Deterministic, immutable tag per deployment. Lowercase: GHCR requires it.
function buildGhcrImageRef({ deploymentId, commitSha }) {
  const { namespace } = requireBuilderConfig()
  const shortSha = String(commitSha || 'unknown').slice(0, 7).toLowerCase()
  const safeDeploymentId = String(deploymentId).toLowerCase()

  return `ghcr.io/${namespace}/kindlydeploy:${safeDeploymentId}-${shortSha}`
}

async function githubApi(path, { method = 'GET', pat, body } = {}) {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${pat || getBuilderPat()}`,
      'User-Agent': 'KindlyDeploy',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })

  if (!response.ok) {
    const text = await response.text().catch(() => '')

    throw new Error(`GitHub API ${method} ${path} failed (${response.status}): ${text.slice(0, 300)}`)
  }

  if (response.status === 204) {
    return null
  }

  return response.json()
}

async function dispatchBuildWorkflow({ deploymentId, repositoryFullName, ref, buildStrategy, dockerfilePath, imageRef, repoToken, generatedDockerfileB64 }) {
  const { builderRepo } = requireBuilderConfig()

  await githubApi(
    `/repos/${builderRepo}/actions/workflows/${BUILDER_WORKFLOW}/dispatches`,
    {
      method: 'POST',
      body: {
        ref: process.env.GITHUB_BUILDER_REF || 'main',
        inputs: {
          deployment_id: deploymentId,
          repository: repositoryFullName,
          ref,
          build_strategy: buildStrategy,
          dockerfile_path: dockerfilePath || 'Dockerfile',
          image_ref: imageRef,
          repo_token: repoToken,
          generated_dockerfile_b64: generatedDockerfileB64 || '',
        },
      },
    },
  )
}

async function findBuildRun({ deploymentId, dispatchedAt }) {
  const { builderRepo } = requireBuilderConfig()
  const data = await githubApi(
    `/repos/${builderRepo}/actions/workflows/${BUILDER_WORKFLOW}/runs?event=workflow_dispatch&per_page=10`,
  )

  const runs = data.workflow_runs || []

  // `run-name: build <deployment_id>` makes display_title carry the id.
  const match = runs.find(
    (run) =>
      (run.display_title && run.display_title.includes(deploymentId)) ||
      (run.name && run.name.includes(deploymentId)),
  )

  if (match) {
    return match
  }

  // Fallback: newest run created after we dispatched (single-flight deploys).
  const after = dispatchedAt - 30 * 1000

  return runs.find((run) => new Date(run.created_at).getTime() >= after) || null
}

async function getRun(runId) {
  const { builderRepo } = requireBuilderConfig()

  return githubApi(`/repos/${builderRepo}/actions/runs/${runId}`)
}

// Confirm the tag really landed in GHCR and resolve its digest.
async function verifyGhcrManifest(imageRef) {
  // imageRef: ghcr.io/<ns>/<name>:<tag>
  const withoutHost = imageRef.replace(/^ghcr\.io\//, '')
  const [pathPart, tag] = withoutHost.split(':')
  const token = process.env.GHCR_TOKEN || getBuilderPat()

  const response = await fetch(`https://ghcr.io/v2/${pathPart}/manifests/${tag}`, {
    headers: {
      Accept: 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'KindlyDeploy',
    },
  })

  if (!response.ok) {
    throw new Error(`GHCR manifest check failed for ${imageRef} (${response.status}).`)
  }

  const digest = response.headers.get('docker-content-digest') || ''

  await response.arrayBuffer().catch(() => null)

  return { digest }
}

async function dispatchImageBuild({ deployment, repoToken, generatedDockerfileB64, onLog }) {
  const imageRef = buildGhcrImageRef({
    deploymentId: deployment.id,
    commitSha: deployment.commitSha,
  })
  const dispatchedAt = Date.now()

  onLog?.(`Triggering GitHub Actions build for ${deployment.project.githubRepositoryFullName}@${deployment.commitSha.slice(0, 7)}.`)

  await dispatchBuildWorkflow({
    deploymentId: deployment.id,
    repositoryFullName: deployment.project.githubRepositoryFullName,
    ref: deployment.commitSha,
    buildStrategy: deployment.buildStrategy,
    dockerfilePath: deployment.dockerfilePath || 'Dockerfile',
    imageRef,
    repoToken,
    generatedDockerfileB64,
  })

  onLog?.(`Build dispatched. Image will be ${imageRef}. Polling for completion (this can take a few minutes).`)

  let runId = null
  let lastStatus = ''
  const deadline = Date.now() + BUILD_TIMEOUT_MS

  while (Date.now() < deadline) {
    const run = runId
      ? await getRun(runId).catch(() => null)
      : await findBuildRun({ deploymentId: deployment.id, dispatchedAt }).catch(() => null)

    if (run) {
      runId = run.id

      const status = `${run.status}/${run.conclusion || 'pending'}`

      if (status !== lastStatus) {
        lastStatus = status
        onLog?.(`Build ${run.html_url} — ${status}.`)
      }

      if (run.status === 'completed') {
        if (run.conclusion === 'success') {
          const { digest } = await verifyGhcrManifest(imageRef)

          onLog?.(`Image pushed: ${imageRef}${digest ? ` (${digest})` : ''}.`)

          return { imageRef, digest, runUrl: run.html_url }
        }

        throw new Error(
          `Image build ${run.conclusion} (${run.html_url}). Check the Actions logs, fix the repo, then redeploy.`,
        )
      }
    }

    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }

  throw new Error(
    `Image build timed out after ${Math.round(BUILD_TIMEOUT_MS / 60000)} minutes. Redeploy to retry; the Actions run stays available in the builder repo.`,
  )
}

module.exports = {
  buildGhcrImageRef,
  dispatchImageBuild,
  verifyGhcrManifest,
}
