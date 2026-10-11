// Render hosting for GHCR-built images (replaces `docker run` on the Azure VM).
//
// Render model for image-backed services:
//   - One Render service per KindlyDeploy project, created once from the GHCR
//     image repo (docs: "Deploy a Prebuilt Docker Image").
//   - Each new build redeploys via the service deploy hook with
//     `?imgURL=<new-tag-or-digest>`. Only the tag/digest may change; the
//     registry/namespace/repo must match the service settings.
//
// Config (no DB migration needed):
//   RENDER_DEPLOY_HOOK_URL        default hook for single-project setups
//   RENDER_DEPLOY_HOOKS_JSON      {"<projectId>":"https://api.render.com/deploy/..."} for multi-project
//   RENDER_API_KEY / RENDER_SERVICE_ID (+ RENDER_SERVICES_JSON map) for status polling
//   RENDER_SERVICE_URL            public URL fallback when the API key is absent
//
// If no hook is configured we throw and the caller falls back to local Docker
// (local dev / self-hosted Docker host path).

const POLL_INTERVAL_MS = Number(process.env.RENDER_POLL_INTERVAL_MS) || 15000
const DEPLOY_TIMEOUT_MS = Number(process.env.RENDER_DEPLOY_TIMEOUT_MS) || 15 * 60 * 1000

function parseJsonMap(raw) {
  if (!raw) {
    return {}
  }

  try {
    const parsed = JSON.parse(raw)

    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function getDeployHook(projectId) {
  const perProject = parseJsonMap(process.env.RENDER_DEPLOY_HOOKS_JSON)

  return perProject[projectId] || process.env.RENDER_DEPLOY_HOOK_URL || ''
}

function getServiceId(projectId) {
  const perProject = parseJsonMap(process.env.RENDER_SERVICES_JSON)

  return perProject[projectId] || process.env.RENDER_SERVICE_ID || ''
}

async function triggerRenderDeploy({ hookUrl, imageRef }) {
  const separator = hookUrl.includes('?') ? '&' : '?'
  const url = `${hookUrl}${separator}imgURL=${encodeURIComponent(imageRef)}`

  const response = await fetch(url, { method: 'POST' })

  if (!response.ok) {
    const text = await response.text().catch(() => '')

    throw new Error(`Render deploy hook rejected the image (${response.status}): ${text.slice(0, 300)}`)
  }

  return response
}

async function renderApi(path) {
  const apiKey = process.env.RENDER_API_KEY

  if (!apiKey) {
    return null
  }

  const response = await fetch(`https://api.render.com/v1${path}`, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
  })

  if (!response.ok) {
    throw new Error(`Render API ${path} failed (${response.status}).`)
  }

  return response.json()
}

async function waitForRenderLive({ serviceId, onLog }) {
  if (!process.env.RENDER_API_KEY || !serviceId) {
    return null
  }

  let lastStatus = ''
  const deadline = Date.now() + DEPLOY_TIMEOUT_MS

  while (Date.now() < deadline) {
    const data = await renderApi(`/services/${serviceId}/deploys?limit=1`)
    const deploy = data && data[0] && (data[0].deploy || data[0])

    if (!deploy) {
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
      continue
    }

    if (deploy.status !== lastStatus) {
      lastStatus = deploy.status
      onLog?.(`Render deploy ${deploy.id} — ${deploy.status}.`)
    }

    if (deploy.status === 'live') {
      return deploy
    }

    if (['deactivated', 'build_failed', 'update_failed'].includes(deploy.status)) {
      throw new Error(`Render deploy ${deploy.status}. See the Render dashboard for logs.`)
    }

    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }

  throw new Error('Timed out waiting for Render to go live. It may still finish; check the dashboard, then redeploy if needed.')
}

async function deployImageToRender({ deployment, imageRef, onLog }) {
  const hookUrl = getDeployHook(deployment.project.id)

  if (!hookUrl) {
    throw new Error(
      'RENDER_DEPLOY_HOOK_URL is not configured, so GHCR images have nowhere to run. Set a deploy hook (or RENDER_DEPLOY_HOOKS_JSON) to host on Render.',
    )
  }

  onLog?.(`Deploying ${imageRef} to Render.`)

  await triggerRenderDeploy({ hookUrl, imageRef })

  const serviceId = getServiceId(deployment.project.id)
  const liveDeploy = await waitForRenderLive({ serviceId, onLog }).catch((error) => {
    // Status polling is best-effort; the hook already accepted the deploy.
    // Without RENDER_API_KEY we cannot poll at all — fall through to URL.
    if (!process.env.RENDER_API_KEY) {
      return null
    }

    throw error
  })

  // Resolve the public URL: live deploy -> service -> env fallback.
  let url = process.env.RENDER_SERVICE_URL || ''

  if (serviceId && process.env.RENDER_API_KEY) {
    const service = await renderApi(`/services/${serviceId}`).catch(() => null)
    const serviceUrl = service && (service.serviceDetails && service.serviceDetails.url)

    if (serviceUrl) {
      url = serviceUrl.startsWith('http') ? serviceUrl : `https://${serviceUrl}`
    }
  }

  if (!url) {
    throw new Error('Render accepted the deploy but no public URL is known. Set RENDER_SERVICE_URL or RENDER_API_KEY + RENDER_SERVICE_ID.')
  }

  return { url, serviceId: serviceId || 'render-hook', deployId: (liveDeploy && liveDeploy.id) || '' }
}

module.exports = {
  deployImageToRender,
}
