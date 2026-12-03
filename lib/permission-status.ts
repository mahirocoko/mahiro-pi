import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { PermissionQuery } from '@gotgenes/pi-permission-system'

export const PERMISSION_STATUS_KEY = 'mahiro-policy'

export type PermissionStatusStates = {
  universal: string
  externalDirectory: string
  bash: string
}

/**
 * Format a compact badge describing the active PSS default permission posture
 * for T3 Code (`rpc`) and Pi TUI. Returns `undefined` under the ordinary `ask`
 * default so the footer stays uncluttered.
 */
export function formatPermissionPolicyStatus(
  states: PermissionStatusStates,
  uiMode?: ExtensionContext['mode'],
): string | undefined {
  const plain = uiMode === 'rpc'
  if (states.universal === 'allow' && states.externalDirectory === 'allow' && states.bash === 'allow')
    return plain ? 'Auto-allow' : '⚡ Auto-allow'
  if (states.universal === 'allow' && states.bash === 'allow')
    return plain ? 'Auto-allow (cwd)' : '⚡ Auto-allow (cwd)'
  if (states.universal === 'deny') return plain ? 'Policy deny' : '🔒 Policy deny'
  return undefined
}

async function defaultResolveService(sessionId: string): Promise<PermissionQuery | undefined> {
  try {
    const { getPermissionsService } = await import('@gotgenes/pi-permission-system')
    return getPermissionsService(sessionId)
  } catch {
    return undefined
  }
}

function isInteractiveStatusContext(ctx: ExtensionContext | undefined): ctx is ExtensionContext {
  return Boolean(
    ctx &&
      (ctx.mode === 'rpc' || ctx.mode === 'tui') &&
      ctx.hasUI === true &&
      typeof ctx.ui?.setStatus === 'function',
  )
}

export type PermissionStatusController = {
  onSessionStart(ctx: ExtensionContext | undefined): void
  onSessionShutdown(ctx: ExtensionContext | undefined): void
  sync(ctx: ExtensionContext | undefined): Promise<void>
}

/**
 * Attach read-only PSS policy synchronization for T3 Code (`rpc`) and Pi TUI
 * without adding extra `session_start` / `session_shutdown` listeners on `pi`.
 */
export function createPermissionStatus(
  pi: ExtensionAPI,
  options?: {
    resolveService?: (sessionId: string) => Promise<PermissionQuery | undefined> | PermissionQuery | undefined
  },
): PermissionStatusController {
  const resolveService = options?.resolveService ?? defaultResolveService
  let generation = 0
  let activeCtx: ExtensionContext | undefined
  let lastValue: string | undefined
  let hasPublished = false

  const publish = (ctx: ExtensionContext, value: string | undefined) => {
    if (hasPublished && lastValue === value) return
    hasPublished = true
    lastValue = value
    ctx.ui.setStatus(PERMISSION_STATUS_KEY, value)
  }

  const syncWithGeneration = async (ctx: ExtensionContext | undefined, expectedGeneration: number) => {
    if (!isInteractiveStatusContext(ctx) || ctx !== activeCtx || expectedGeneration !== generation) return
    const sessionId = ctx.sessionManager?.getSessionId?.()
    if (!sessionId) {
      publish(ctx, undefined)
      return
    }
    let next: string | undefined
    try {
      const service = await resolveService(sessionId)
      if (!isInteractiveStatusContext(ctx) || ctx !== activeCtx || expectedGeneration !== generation) return
      if (service) {
        next = formatPermissionPolicyStatus(
          {
            universal: service.getToolPermission('*'),
            externalDirectory: service.getToolPermission('external_directory'),
            bash: service.getToolPermission('bash'),
          },
          ctx.mode,
        )
      }
    } catch {
      next = undefined
    }
    if (!isInteractiveStatusContext(ctx) || ctx !== activeCtx || expectedGeneration !== generation) return
    publish(ctx, next)
  }

  pi.on('resources_discover', (_event, ctx) => {
    if (ctx === activeCtx) void syncWithGeneration(ctx, generation)
  })

  pi.on('before_agent_start', (_event, ctx) => {
    if (ctx === activeCtx) void syncWithGeneration(ctx, generation)
  })

  if (typeof pi.events?.on === 'function') {
    pi.events.on('permissions:ready', (payload: unknown) => {
      if (!activeCtx || !payload || typeof payload !== 'object') return
      const eventSessionId = (payload as { sessionId?: unknown }).sessionId
      const currentSessionId = activeCtx.sessionManager?.getSessionId?.()
      if (typeof eventSessionId === 'string' && eventSessionId && eventSessionId === currentSessionId) {
        void syncWithGeneration(activeCtx, generation)
      }
    })
  }

  return {
    onSessionStart(ctx) {
      const previous = activeCtx
      generation++
      if (previous && previous !== ctx && isInteractiveStatusContext(previous)) {
        previous.ui.setStatus(PERMISSION_STATUS_KEY, undefined)
      }
      activeCtx = ctx
      lastValue = undefined
      hasPublished = false
      void syncWithGeneration(ctx, generation)
    },
    onSessionShutdown(ctx) {
      const target = activeCtx ?? ctx
      generation++
      activeCtx = undefined
      lastValue = undefined
      hasPublished = false
      if (isInteractiveStatusContext(target)) target.ui.setStatus(PERMISSION_STATUS_KEY, undefined)
    },
    sync(ctx) {
      return syncWithGeneration(ctx, generation)
    },
  }
}

/**
 * Register a read-only `mahiro-policy` status badge across `session_start`,
 * `resources_discover`, `before_agent_start`, `permissions:ready`, and `session_shutdown`.
 */
export function registerPermissionStatus(
  pi: ExtensionAPI,
  options?: {
    resolveService?: (sessionId: string) => Promise<PermissionQuery | undefined> | PermissionQuery | undefined
  },
): PermissionStatusController {
  const controller = createPermissionStatus(pi, options)
  pi.on('session_start', (_event, ctx) => {
    controller.onSessionStart(ctx)
  })
  pi.on('session_shutdown', (_event, ctx) => {
    controller.onSessionShutdown(ctx)
  })
  return controller
}
