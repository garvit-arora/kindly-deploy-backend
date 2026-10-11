const express = require('express')
const prisma = require('../lib/prisma')
const requireAuth = require('../middlewares/requireAuth')
const router = express.Router()

router.use(requireAuth)
router.get('/', async (req, res) => {
  try {
    const deployments = await prisma.deployment.findMany({
      where: {
        project: {
          userId: req.user.id,
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
      include: {
        project: {
          select: {
            id: true,
            name: true,
            githubRepositoryFullName: true,
          },
        },
      },
    })
    
    return res.status(200).json({ deployments })
  } catch (error) {
    console.error('Deployment listing failed:', error)
    
    return res.status(500).json({
      message: 'Could not load deployments.',
    })
  }
})
router.get('/:deploymentId/logs', async (req, res) => {
  const tail = Number.parseInt(req.query.tail, 10)
  const safeTail =
    Number.isInteger(tail) && tail > 0 ? Math.min(tail, 1000) : 500

  try {
    const deployment = await prisma.deployment.findFirst({
      where: {
        id: req.params.deploymentId,
        project: {
          userId: req.user.id,
        },
      },
      select: {
        id: true,
        status: true,
        containerName: true,
      },
    })

    if (!deployment) {
      return res.status(404).json({
        message: 'Deployment was not found.',
      })
    }

    if (!deployment.containerName) {
      return res.status(409).json({
        message: 'This deployment does not have a running container yet.',
      })
    }

    const logs = await prisma.deploymentLog.findMany({
      where: {
        deploymentId: deployment.id,
        source: 'RUNTIME',
      },
      orderBy: {
        createdAt: 'desc',
      },
      take: safeTail,
      select: {
        message: true,
        createdAt: true,
      },
    })

    return res.status(200).json({
      deploymentId: deployment.id,
      logs: logs
        .reverse()
        .map((log) => `${log.createdAt.toISOString()} ${log.message}`)
        .join('\n'),
    })
  } catch (error) {
    console.error('Runtime container log lookup failed:', error)

    return res.status(500).json({
      message: 'Could not load container logs.',
    })
  }
})
router.get('/:deploymentId/build-logs', async (req, res) => {
  try {
    const deployment = await prisma.deployment.findFirst({
      where: {
        id: req.params.deploymentId,
        project: {
          userId: req.user.id,
        },
      },
      select: {
        id: true,
        logs: {
          where: {
            source: 'BUILD',
          },
          orderBy: {
            createdAt: 'asc',
          },
          take: 2000,
          select: {
            id: true,
            message: true,
            createdAt: true,
          },
        },
      },
    })

    if (!deployment) {
      return res.status(404).json({
        message: 'Deployment was not found.',
      })
    }

    return res.status(200).json({
      deploymentId: deployment.id,
      logs: deployment.logs,
    })
  } catch (error) {
    console.error('Build log lookup failed:', error)

    return res.status(500).json({
      message: 'Could not load build logs.',
    })
  }
})
router.get('/:deploymentId/runtime-logs', async (req, res) => {
  try {
    const deployment = await prisma.deployment.findFirst({
      where: {
        id: req.params.deploymentId,
        project: {
          userId: req.user.id,
        },
      },
      select: {
        id: true,
        logs: {
          where: {
            source: 'RUNTIME',
          },
          orderBy: {
            createdAt: 'asc',
          },
          take: 2000,
          select: {
            id: true,
            message: true,
            createdAt: true,
          },
        },
      },
    })

    if (!deployment) {
      return res.status(404).json({
        message: 'Deployment was not found.',
      })
    }

    return res.status(200).json({
      deploymentId: deployment.id,
      logs: deployment.logs,
    })
  } catch (error) {
    console.error('Runtime log lookup failed:', error)

    return res.status(500).json({
      message: 'Could not load runtime logs.',
    })
  }
})
router.get('/:deploymentId/logs/stream', async (req, res) => {
    const deployment = await prisma.deployment.findFirst({
      where: {
        id: req.params.deploymentId,
        project: {
          userId: req.user.id,
        },
      },
      select: {
        id: true,
      },
    })

    if (!deployment) {
      return res.status(404).json({
        message: 'Deployment was not found.',
      })
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })

    let lastCreatedAt = new Date(0)
    let isClosed = false

    req.on('close', () => {
      isClosed = true
    })

    while (!isClosed) {
      const logs = await prisma.deploymentLog.findMany({
        where: {
          deploymentId: req.params.deploymentId,
          createdAt: {
            gt: lastCreatedAt,
          },
        },
        orderBy: {
          createdAt: 'asc',
        },
      })

      for (const log of logs) {
        res.write(`data: ${JSON.stringify(log)}\n\n`)
        lastCreatedAt = log.createdAt
      }

      const currentDeployment = await prisma.deployment.findUnique({
        where: {
          id: req.params.deploymentId,
        },
        select: {
          status: true,
        },
      })

      if (
        logs.length === 0 &&
        ['READY', 'FAILED', 'CANCELLED'].includes(currentDeployment.status)
      ) {
        break
      }

      // 3s poll: each tick is 2 Postgres queries per open stream. 1s kept a
      // connection + queries hot for the whole build; 3s is invisible in the UI
      // (same SSE events, same order) and cuts DB load ~3x on Render free.
      await new Promise((resolve) => setTimeout(resolve, 3000))
    }

    res.end()
  })

router.get('/:deploymentId', async (req, res) => {
  try {
    const deployment = await prisma.deployment.findFirst({
      where: {
        id: req.params.deploymentId,
        project: {
          userId: req.user.id,
        },
      },
      include: {
        project: {
          select: {
            id: true,
            name: true,
            repositoryUrl: true,
            branch: true,
            githubRepositoryFullName: true,
          },
        },
        activities: {
          orderBy: {
            createdAt: 'desc',
          },
          include: {
            actorUser: {
              select: {
                id: true,
                name: true,
                avatarUrl: true,
              },
            },
          },
        },
      },
    })

    if (!deployment) {
      return res.status(404).json({
        message: 'Deployment was not found.',
      })
    }

    return res.status(200).json({ deployment })
  } catch (error) {
    console.error('Deployment lookup failed:', error)

    return res.status(500).json({
      message: 'Could not load the deployment.',
    })
  }
})

module.exports = router