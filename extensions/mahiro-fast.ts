import type { ExtensionAPI, ExtensionContext, InputEventResult } from '@earendil-works/pi-coding-agent'
import { fastChecksParameters, runFastChecks } from '../lib/fast/checks.ts'
import { fastApplyEditsParameters, runFastApplyEdits } from '../lib/fast/edits.ts'
import {
  FastTurnApprovals,
  loadPermissionsAccessor,
  resolvePermissionsService,
} from '../lib/fast/security.ts'
import {
  fastOutlineParameters,
  fastSlicesParameters,
  runFastOutline,
  runFastSlices,
} from '../lib/fast/slices.ts'
import { buildWorkspaceSnapshot } from '../lib/fast/snapshot.ts'

const FAST_COMMAND = 'mh-fast'
const FAST_NO_SNAPSHOT_FLAG = 'mahiro-fast-no-snapshot'
const FAST_SNAPSHOT_ENV = 'MAHIRO_PI_FAST_SNAPSHOT'
const FAST_SECTION_ID = 'mahiro-fast-snapshot'
const FAST_STATUS_KEY = 'mahiro-fast'
const FAST_SUBCOMMANDS = ['status', 'on', 'off', 'refresh', 'snapshot'] as const

const DISABLED_ENV_VALUES = new Set(['0', 'false', 'off', 'no'])

type FastSubcommand = (typeof FAST_SUBCOMMANDS)[number]

interface FastExtensionState {
  approvals: FastTurnApprovals
  snapshotOverride: boolean | undefined
  cachedSnapshot: string | undefined
  cachedSessionId: string | undefined
  cachedCwd: string | undefined
  snapshotEpoch: number
  snapshotBuildPromise: Promise<string | undefined> | undefined
  snapshotBuildTarget: { sessionId: string | undefined; cwd: string; epoch: number } | undefined
  pendingWarmTarget: { sessionId: string | undefined; cwd: string } | undefined
}

function getSessionId(ctx: Pick<ExtensionContext, 'sessionManager'>): string | undefined {
  try {
    const sessionId = ctx.sessionManager?.getSessionId?.()
    return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : undefined
  } catch {
    return undefined
  }
}

function isSnapshotDisabledByEnv(): boolean {
  const raw = process.env[FAST_SNAPSHOT_ENV]?.trim().toLowerCase()
  return raw !== undefined && raw.length > 0 && DISABLED_ENV_VALUES.has(raw)
}

function isManagedMemoryWorker(systemPrompt: string): boolean {
  return (
    /<active_agent\s+name=/.test(systemPrompt) ||
    systemPrompt.includes("You maintain the primary companion's private managed knowledge") ||
    systemPrompt.includes('Managed memory worker unavailable.')
  )
}

function resolveSnapshotSetting(
  pi: ExtensionAPI,
  state: FastExtensionState,
): { enabled: boolean; source: 'manual' | 'flag' | 'env' | 'default' } {
  if (state.snapshotOverride !== undefined) {
    return { enabled: state.snapshotOverride, source: 'manual' }
  }
  if (pi.getFlag(FAST_NO_SNAPSHOT_FLAG) === true) {
    return { enabled: false, source: 'flag' }
  }
  if (isSnapshotDisabledByEnv()) {
    return { enabled: false, source: 'env' }
  }
  return { enabled: true, source: 'default' }
}

function clearCachedSnapshot(state: FastExtensionState): void {
  state.snapshotEpoch += 1
  state.cachedSnapshot = undefined
  state.cachedSessionId = undefined
  state.cachedCwd = undefined
  state.snapshotBuildPromise = undefined
  state.snapshotBuildTarget = undefined
}

function notifyUser(
  ctx: ExtensionContext,
  message: string,
  level: 'info' | 'warning' | 'error' = 'info',
): void {
  if (ctx.hasUI && ctx.ui?.notify) {
    ctx.ui.notify(message, level)
  }
}

function updateStatusIndicator(pi: ExtensionAPI, ctx: ExtensionContext, state: FastExtensionState): void {
  if (!ctx.hasUI || !ctx.ui?.setStatus) return
  const { enabled } = resolveSnapshotSetting(pi, state)
  ctx.ui.setStatus(FAST_STATUS_KEY, enabled ? 'fast' : undefined)
}

function formatStatusReport(pi: ExtensionAPI, ctx: ExtensionContext, state: FastExtensionState): string {
  const { enabled, source } = resolveSnapshotSetting(pi, state)
  const snapshotBytes =
    state.cachedSnapshot !== undefined ? Buffer.byteLength(state.cachedSnapshot, 'utf8') : 0
  const lines = [
    `mahiro-fast: snapshot=${enabled ? 'on' : 'off'} (${source})`,
    `cached_snapshot: ${state.cachedSnapshot !== undefined ? `${snapshotBytes} B` : 'none'}`,
    'tools: mh_fast_outline, mh_fast_slices, mh_fast_apply_edits, mh_fast_run_checks (inline cap 8800 B UTF-8)',
    `cwd: ${ctx.cwd}`,
  ]
  return lines.join('\n')
}

async function computeSnapshot(
  pi: ExtensionAPI,
  state: FastExtensionState,
  sessionId: string | undefined,
  cwd: string,
  options?: { cacheResult?: boolean; expectedEpoch?: number },
): Promise<string | undefined> {
  const service = resolvePermissionsService(sessionId)
  const snapshot = await buildWorkspaceSnapshot({
    cwd,
    service,
    approvals: state.approvals,
  })
  if (
    options?.cacheResult !== false &&
    options?.expectedEpoch === state.snapshotEpoch &&
    resolveSnapshotSetting(pi, state).enabled
  ) {
    state.cachedSnapshot = snapshot
    state.cachedSessionId = sessionId
    state.cachedCwd = cwd
  }
  return snapshot
}

function startSnapshotBuild(
  pi: ExtensionAPI,
  state: FastExtensionState,
  sessionId: string | undefined,
  cwd: string,
): Promise<string | undefined> {
  const epoch = state.snapshotEpoch
  if (
    state.snapshotBuildPromise &&
    state.snapshotBuildTarget?.sessionId === sessionId &&
    state.snapshotBuildTarget?.cwd === cwd &&
    state.snapshotBuildTarget?.epoch === epoch
  ) {
    return state.snapshotBuildPromise
  }

  const target = { sessionId, cwd, epoch }
  const buildPromise = computeSnapshot(pi, state, sessionId, cwd, {
    cacheResult: true,
    expectedEpoch: epoch,
  })
    .catch(() => undefined)
    .finally(() => {
      if (state.snapshotBuildPromise === buildPromise) {
        state.snapshotBuildPromise = undefined
        state.snapshotBuildTarget = undefined
      }
    })
  state.snapshotBuildPromise = buildPromise
  state.snapshotBuildTarget = target
  return buildPromise
}

async function ensureSessionSnapshot(
  pi: ExtensionAPI,
  state: FastExtensionState,
  ctx: Pick<ExtensionContext, 'cwd' | 'sessionManager'>,
  forceRefresh = false,
): Promise<string | undefined> {
  const { enabled } = resolveSnapshotSetting(pi, state)
  if (!enabled) return undefined

  const sessionId = getSessionId(ctx)
  const cwd = ctx.cwd
  const matchesCached =
    !forceRefresh &&
    state.cachedSnapshot !== undefined &&
    state.cachedSessionId === sessionId &&
    state.cachedCwd === cwd
  if (matchesCached) {
    return state.cachedSnapshot
  }

  if (forceRefresh) {
    clearCachedSnapshot(state)
  }

  return await startSnapshotBuild(pi, state, sessionId, cwd)
}

async function handleFastCommand(
  pi: ExtensionAPI,
  state: FastExtensionState,
  rawArgs: string,
  ctx: ExtensionContext,
): Promise<void> {
  const trimmed = rawArgs.trim()
  const tokens = trimmed.length === 0 ? [] : trimmed.split(/\s+/)
  if (tokens.length > 1) {
    notifyUser(ctx, 'Usage: /mh-fast [status|on|off|refresh|snapshot]', 'warning')
    return
  }
  const subcommand = (tokens[0] ?? 'status').toLowerCase()

  if (subcommand === 'status') {
    notifyUser(ctx, formatStatusReport(pi, ctx, state), 'info')
    return
  }

  if (subcommand === 'on') {
    state.snapshotOverride = true
    updateStatusIndicator(pi, ctx, state)
    const snapshot = await ensureSessionSnapshot(pi, state, ctx)
    const bytes = snapshot ? Buffer.byteLength(snapshot, 'utf8') : 0
    notifyUser(
      ctx,
      snapshot
        ? `mahiro-fast snapshot enabled (${bytes} B UTF-8 cached).`
        : 'mahiro-fast snapshot enabled (empty/non-project root).',
      'info',
    )
    return
  }

  if (subcommand === 'off') {
    state.snapshotOverride = false
    clearCachedSnapshot(state)
    updateStatusIndicator(pi, ctx, state)
    notifyUser(ctx, 'mahiro-fast snapshot disabled for this session.', 'info')
    return
  }

  if (subcommand === 'refresh') {
    const { enabled } = resolveSnapshotSetting(pi, state)
    if (!enabled) {
      notifyUser(ctx, 'mahiro-fast snapshot is disabled. Run /mh-fast on first.', 'warning')
      return
    }
    const snapshot = await ensureSessionSnapshot(pi, state, ctx, true)
    const bytes = snapshot ? Buffer.byteLength(snapshot, 'utf8') : 0
    notifyUser(
      ctx,
      snapshot
        ? `mahiro-fast snapshot refreshed (${bytes} B UTF-8).`
        : 'mahiro-fast snapshot refreshed (empty/non-project root).',
      'info',
    )
    return
  }

  if (subcommand === 'snapshot') {
    const sessionId = getSessionId(ctx)
    const { enabled } = resolveSnapshotSetting(pi, state)
    const preview = enabled
      ? await ensureSessionSnapshot(pi, state, ctx)
      : await computeSnapshot(pi, state, sessionId, ctx.cwd, { cacheResult: false }).catch(() => '')
    const bytes = preview ? Buffer.byteLength(preview, 'utf8') : 0
    notifyUser(
      ctx,
      preview && preview.length > 0
        ? `[mahiro-fast snapshot (${bytes} B)]\n${preview}`
        : 'mahiro-fast snapshot is empty for this directory.',
      'info',
    )
    return
  }

  notifyUser(
    ctx,
    `Unknown subcommand '${subcommand}'. Usage: /mh-fast [status|on|off|refresh|snapshot]`,
    'warning',
  )
}

function getFastCommandCompletions(prefix: string) {
  const lower = prefix.trim().toLowerCase()
  const matches = FAST_SUBCOMMANDS.filter((item) => item.startsWith(lower))
  if (matches.length === 0) return null
  return matches.map((value: FastSubcommand) => ({ value, label: value }))
}

function parseFastRpcCommand(text: string): string | null {
  const match = text.trim().match(/^\/mh-fast(?:\s+([\s\S]*))?$/)
  if (!match) return null
  return (match[1] ?? '').trim()
}

/**
 * Registers the opt-in `mahiro-fast` Pi extension:
 * - SessionStart compact workspace snapshot (immutable across turns for prompt-cache friendliness)
 * - `mh_fast_outline`, `mh_fast_slices`, `mh_fast_apply_edits`, and `mh_fast_run_checks` gated by PSS + secret-path guards
 * - `/mh-fast` runtime toggle, status, refresh, and snapshot inspection command
 */
export function registerFast(pi: ExtensionAPI): void {
  const state: FastExtensionState = {
    approvals: new FastTurnApprovals(),
    snapshotOverride: undefined,
    cachedSnapshot: undefined,
    cachedSessionId: undefined,
    cachedCwd: undefined,
    snapshotEpoch: 0,
    snapshotBuildPromise: undefined,
    snapshotBuildTarget: undefined,
    pendingWarmTarget: undefined,
  }

  pi.registerFlag(FAST_NO_SNAPSHOT_FLAG, {
    description: 'Disable immutable SessionStart workspace snapshot injection',
    type: 'boolean',
    default: false,
  })

  pi.events.on('permissions:decision', (event) => {
    state.approvals.recordDecision(event)
  })

  pi.events.on('permissions:ready', () => {
    const target = state.pendingWarmTarget
    if (!target) return
    if (!resolvePermissionsService(target.sessionId)) return
    state.pendingWarmTarget = undefined
    const { enabled } = resolveSnapshotSetting(pi, state)
    if (!enabled) return
    if (
      state.cachedSnapshot !== undefined &&
      state.cachedSessionId === target.sessionId &&
      state.cachedCwd === target.cwd
    ) {
      return
    }
    void startSnapshotBuild(pi, state, target.sessionId, target.cwd)
  })

  pi.on('session_start', async (_event, ctx) => {
    state.approvals.clear()
    clearCachedSnapshot(state)
    state.pendingWarmTarget = undefined
    await loadPermissionsAccessor()
    updateStatusIndicator(pi, ctx, state)

    const { enabled } = resolveSnapshotSetting(pi, state)
    if (!enabled) return

    const sessionId = getSessionId(ctx)
    if (resolvePermissionsService(sessionId)) {
      await ensureSessionSnapshot(pi, state, ctx)
      return
    }
    // Defer warming until `permissions:ready` or first `before_agent_start` so PSS rules apply.
    state.pendingWarmTarget = { sessionId, cwd: ctx.cwd }
  })

  pi.on('before_agent_start', async (event, ctx) => {
    const sections = { ...event.systemPromptOptions.sections }
    delete sections[FAST_SECTION_ID]
    if (
      resolveSnapshotSetting(pi, state).enabled &&
      event.systemPromptOptions.forceSystemPrompt === undefined &&
      !isManagedMemoryWorker(event.systemPrompt)
    ) {
      const snapshot = await ensureSessionSnapshot(pi, state, ctx)
      if (snapshot) {
        sections[FAST_SECTION_ID] = snapshot
      }
    }
    event.systemPromptOptions.sections = sections
  })

  pi.on('turn_end', () => {
    state.approvals.clear()
  })

  pi.on('session_shutdown', () => {
    state.approvals.clear()
    clearCachedSnapshot(state)
    state.pendingWarmTarget = undefined
  })

  pi.registerCommand(FAST_COMMAND, {
    description: 'Manage mahiro-fast workspace snapshot & status (status|on|off|refresh|snapshot)',
    getArgumentCompletions: getFastCommandCompletions,
    handler: async (args, ctx) => {
      await handleFastCommand(pi, state, args, ctx)
    },
  })

  pi.on('input', async (event, ctx): Promise<InputEventResult> => {
    if (ctx.mode !== 'rpc' || event.source !== 'rpc' || event.images?.length) {
      return { action: 'continue' }
    }
    const args = parseFastRpcCommand(event.text)
    if (args === null) {
      return { action: 'continue' }
    }
    await handleFastCommand(pi, state, args, ctx)
    return { action: 'handled' }
  })

  pi.registerTool({
    name: 'mh_fast_outline',
    label: 'Fast Outline',
    description:
      'Extract bounded structural symbols, exports, functions, classes, and headings across up to 24 files before targeted slice reads. Respects Pi permissions and secret-path guards.',
    parameters: fastOutlineParameters,
    executionMode: 'parallel',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) {
        throw new Error('Aborted')
      }
      const result = await runFastOutline(params, {
        cwd: ctx.cwd,
        sessionId: getSessionId(ctx),
        approvals: state.approvals,
      })
      if (signal?.aborted) {
        throw new Error('Aborted')
      }
      return {
        content: [{ type: 'text', text: result.text }],
        details: {
          bytes: result.bytes,
          fullBytes: result.fullBytes,
          truncated: result.truncated,
          spillPath: result.spillPath,
          filesRead: result.filesRead,
        },
      }
    },
  })

  pi.registerTool({
    name: 'mh_fast_slices',
    label: 'Fast Slices',
    description:
      'Read targeted line ranges across up to 24 slices ("path:start-end" or { path, startLine, endLine }) concurrently within an 8,800-byte inline budget (overflow spills cleanly). Respects Pi permissions and secret-path guards.',
    parameters: fastSlicesParameters,
    executionMode: 'parallel',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) {
        throw new Error('Aborted')
      }
      const result = await runFastSlices(params, {
        cwd: ctx.cwd,
        sessionId: getSessionId(ctx),
        approvals: state.approvals,
      })
      if (signal?.aborted) {
        throw new Error('Aborted')
      }
      return {
        content: [{ type: 'text', text: result.text }],
        details: {
          bytes: result.bytes,
          fullBytes: result.fullBytes,
          truncated: result.truncated,
          spillPath: result.spillPath,
          filesRead: result.filesRead,
        },
      }
    },
  })

  pi.registerTool({
    name: 'mh_fast_apply_edits',
    label: 'Fast Apply Edits',
    description:
      'Apply up to 24 atomic exact search-and-replace edits across one or more workspace files with whole-batch preflight, TOCTOU stat checks, and automatic rollback on failure. Supports dryRun and respects Pi permissions, secret paths, symlinks, and .git internals.',
    parameters: fastApplyEditsParameters,
    executionMode: 'sequential',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) {
        throw new Error('Aborted')
      }
      const result = await runFastApplyEdits(params, {
        cwd: ctx.cwd,
        sessionId: getSessionId(ctx),
        approvals: state.approvals,
        signal,
      })
      if (signal?.aborted) {
        throw new Error('Aborted')
      }
      return {
        content: [{ type: 'text', text: result.text }],
        details: {
          bytes: result.bytes,
          fullBytes: result.fullBytes,
          truncated: result.truncated,
          spillPath: result.spillPath,
          dryRun: result.dryRun,
          filesModified: result.filesModified,
          editsApplied: result.editsApplied,
          totalReplacements: result.totalReplacements,
        },
      }
    },
  })

  pi.registerTool({
    name: 'mh_fast_run_checks',
    label: 'Fast Run Checks',
    description:
      'Run up to 12 direct commands concurrently without shell interpolation (shell: false), with POSIX process-group cleanup, priority-aware Head-Tail output folding within an 8,800-byte inline budget (overflow spills cleanly), and strict per-command PSS + secret-path + external_directory enforcement.',
    parameters: fastChecksParameters,
    executionMode: 'sequential',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) {
        throw new Error('Aborted')
      }
      const result = await runFastChecks(params, {
        cwd: ctx.cwd,
        sessionId: getSessionId(ctx),
        approvals: state.approvals,
        signal,
      })
      if (signal?.aborted) {
        throw new Error('Aborted')
      }
      return {
        content: [{ type: 'text', text: result.text }],
        details: {
          bytes: result.bytes,
          fullBytes: result.fullBytes,
          truncated: result.truncated,
          spillPath: result.spillPath,
          total: result.total,
          passed: result.passed,
          failed: result.failed,
          timedOut: result.timedOut,
          errored: result.errored,
          skipped: result.skipped,
          aborted: result.aborted,
          allPassed: result.allPassed,
        },
      }
    },
  })
}

export default registerFast
