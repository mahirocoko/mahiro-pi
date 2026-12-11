import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { MemoryABIV2 } from './experimental-contracts.ts'
import { createMemoryFailureNoticeTracker, type MemoryFailureKind } from './failure-notices.ts'
import { reflectionPolicy, type ReflectionTrigger } from './reflection-config.ts'
import type { createReflectionWindow } from './reflection-schedule.ts'
import type { MemoryNode } from './runtime.ts'

export interface RuntimeBinding {
  manager: ExtensionContext['sessionManager']
  sessionId: string
  node: MemoryNode
  abi: MemoryABIV2
  generation: unknown
  root: string
}

const statusOwnersKey = Symbol.for('@mahirocoko/pi-memory:status-owners')
const statusOwners: WeakMap<object, object> = ((
  globalThis as unknown as Record<symbol, WeakMap<object, object>>
)[statusOwnersKey] ??= new WeakMap())

export function formatReflectionStatus(
  mode: { trigger: ReflectionTrigger; stepCount: number },
  steps?: number,
  uiMode?: ExtensionContext['mode'],
) {
  const plain = uiMode === 'rpc'
  if (mode.trigger === 'off') return plain ? 'Mem off' : '💤 off'
  if (mode.trigger === 'compaction-event') return plain ? 'Mem compact' : '🗜️ compact'
  if (typeof steps === 'number' && Number.isSafeInteger(steps) && steps >= 0)
    return plain ? `Mem ${steps}/${mode.stepCount}` : `😴 ${steps}/${mode.stepCount}`
  return plain ? `Mem ${mode.stepCount}` : `😴 ${mode.stepCount}`
}

export function resolveProjectSlug(
  cwd: string,
  projects: ReadonlyArray<{ cwd?: unknown; id?: unknown }>,
  explicitSlug?: string,
): string {
  if (!explicitSlug) {
    const mapped = projects.find((entry) => entry?.cwd === cwd && typeof entry.id === 'string')?.id as
      | string
      | undefined
    if (mapped) return mapped
  }
  const rawSlug =
    explicitSlug ??
    basename(cwd)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60)
  const baseSlug = /^[a-z0-9]/.test(rawSlug) ? rawSlug : `p-${rawSlug || 'project'}`.slice(0, 60)
  let slug = baseSlug
  let suffix = 2
  while (projects.some((entry) => entry?.id === slug && entry?.cwd !== cwd)) {
    slug = `${baseSlug.slice(0, 56)}-${suffix++}`
  }
  return slug
}

/**
 * Owns primary-UI reflection statusline rendering and bounded failure-notice
 * deduplication for the active ABI2 memory generation.
 */
export function createStatusPublisher(deps: {
  pi: ExtensionAPI
  isActive: () => boolean
  getBinding: () => RuntimeBinding | undefined
  getPinned: () => MemoryNode | undefined
  reflection: ReturnType<typeof createReflectionWindow>
}) {
  const failureNotices = createMemoryFailureNoticeTracker()
  const statusOwner = {}
  let statusContext: ExtensionContext | undefined

  const isPrimaryUi = (ctx: ExtensionContext) => {
    const binding = deps.getBinding()
    return (
      deps.isActive() &&
      (ctx.mode === 'tui' || ctx.mode === 'rpc') &&
      ctx.hasUI &&
      typeof ctx.ui?.setStatus === 'function' &&
      binding !== undefined &&
      ctx.sessionManager === binding.manager &&
      binding.manager.getSessionId() === binding.sessionId &&
      deps.getPinned() === binding.node &&
      binding.node.healthy() &&
      binding.abi.live() &&
      binding.abi.isPrimarySession(ctx)
    )
  }

  const clearStatus = () => {
    const ctx = statusContext
    statusContext = undefined
    if (!ctx?.ui || statusOwners.get(ctx.ui) !== statusOwner) return
    statusOwners.delete(ctx.ui)
    if (typeof ctx.ui.setStatus === 'function') ctx.ui.setStatus('mahiro-memory', undefined)
  }

  const publishStatusText = (ctx: ExtensionContext, value: string) => {
    if (!isPrimaryUi(ctx)) return
    if (statusContext?.ui !== ctx.ui) clearStatus()
    statusOwners.set(ctx.ui, statusOwner)
    statusContext = ctx
    ctx.ui.setStatus('mahiro-memory', value)
  }

  const publishStatus = (
    ctx: ExtensionContext,
    mode: { trigger: ReflectionTrigger; stepCount: number },
    steps?: number,
  ) => {
    publishStatusText(ctx, formatReflectionStatus(mode, steps, ctx.mode))
  }

  const notifyFailure = (ctx: ExtensionContext, kind: MemoryFailureKind, target?: string) => {
    if (!deps.isActive() || !isPrimaryUi(ctx)) return
    const message = failureNotices.report(ctx.sessionManager.getSessionId(), kind, target)
    if (message && typeof ctx.ui.notify === 'function') ctx.ui.notify(message, 'warning')
  }

  const clearFailureNotice = (ctx: ExtensionContext) => {
    if (!isPrimaryUi(ctx)) return
    failureNotices.clear(ctx.sessionManager.getSessionId())
  }

  const clearAllFailureNotices = () => {
    failureNotices.clear()
  }

  const publishInitialStatus = (ctx: ExtensionContext) => {
    const binding = deps.getBinding()
    if (!isPrimaryUi(ctx) || !binding) return
    try {
      const { abi, root, sessionId } = binding
      const tool = deps.pi.getAllTools().find((entry) => entry.name === 'agent_memory_read')
      if (!tool || !abi.trustedTool(tool)) return
      const access = abi.assertAccess(tool, ctx, root, 'read')
      if (access.kind !== 'primary') return
      const configPath = join(root, 'config.json')
      abi.assertTargets(tool, ctx, root, 'read', [configPath])
      const rawConfig = JSON.parse(readFileSync(configPath, 'utf8'))
      if (!rawConfig || typeof rawConfig !== 'object' || typeof rawConfig.automatic !== 'boolean') return
      const mode = reflectionPolicy(rawConfig)
      if (mode.trigger !== 'step-count') {
        publishStatus(ctx, mode)
        return
      }
      let steps = 0
      try {
        const cwd = realpathSync(ctx.cwd)
        const projects = Array.isArray(rawConfig.projects) ? rawConfig.projects : []
        const project = resolveProjectSlug(cwd, projects)
        const ledgerPath = join(root, '.memory.json')
        const episodesDir = join(root, '.episodes')
        abi.assertTargets(tool, ctx, root, 'read', [ledgerPath, episodesDir])
        const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'))
        const reviewed = new Set<string>(Array.isArray(ledger?.reviewed) ? ledger.reviewed : [])
        const forgotten = new Set<string>(
          Array.isArray(ledger?.forgottenSources)
            ? ledger.forgottenSources
                .filter((entry: { project?: unknown }) => entry?.project === project)
                .map((entry: { source?: unknown }) => String(entry?.source ?? ''))
            : [],
        )
        const names = readdirSync(episodesDir)
          .filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
          .sort()
        if (names.length <= 256) {
          const targets = names.map((name) => join(episodesDir, name))
          for (let start = 0; start < targets.length; start += 32)
            abi.assertTargets(tool, ctx, root, 'read', targets.slice(start, start + 32))
          for (const name of names) {
            const id = name.slice(0, -5)
            if (reviewed.has(id) || forgotten.has(id)) continue
            const ep = JSON.parse(readFileSync(join(episodesDir, name), 'utf8'))
            if (ep?.id === id && ep?.project === project && ep?.session === sessionId && !('kind' in ep)) {
              const credit =
                typeof ep.assistantSteps === 'number' &&
                Number.isSafeInteger(ep.assistantSteps) &&
                ep.assistantSteps >= 1
                  ? ep.assistantSteps
                  : 0
              steps += credit
            }
          }
        }
        if (deps.reflection.project === null && !deps.reflection.drain) {
          deps.reflection.project = project
          deps.reflection.steps = steps
        }
      } catch {
        steps = 0
      }
      publishStatus(ctx, mode, steps)
    } catch {
      // Absent/unconfigured/unattested store leaves status unset; startup provisions nothing.
    }
  }

  return {
    isPrimaryUi,
    clearStatus,
    publishStatusText,
    publishStatus,
    notifyFailure,
    clearFailureNotice,
    clearAllFailureNotices,
    publishInitialStatus,
  }
}
