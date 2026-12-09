import { randomUUID } from 'node:crypto'
import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { runFastChecks } from '../lib/fast/checks.ts'
import {
  assertFastCheckCommandAllowed,
  assertFastToolAuthorized,
  loadPermissionsAccessor,
} from '../lib/fast/security.ts'
import { nodes as sharedNodes } from '../lib/kernel/registry.mjs'
import type { KernelNode, KernelRegistry } from '../lib/kernel/types.ts'
import { parseLoopCommand } from '../lib/loop/args.ts'
import {
  buildLoopPromptGuidance,
  createArmedLoopState,
  decideLoopTransition,
  formatLoopSummary,
  startLoopRun,
  stopLoopRun,
} from '../lib/loop/engine.ts'
import type { ILoopConfig, ILoopModelBlock, ILoopState, ILoopTransitionInput } from '../lib/loop/types.ts'

const nodes = sharedNodes as KernelRegistry
const COMMAND = 'mh-loop'
const LOOP_KEY = 'mahiro-loop'
const CHECK_TOOL = 'mh_fast_run_checks'
const STATE_ENTRY = 'mahiro-loop-state'
const FEEDBACK_ENTRY = 'mahiro-loop-feedback'
const STOP_TOOL = 'mh_loop_stop'
const USAGE =
  '/mh-loop status|stop|help, or /mh-loop --check "<command>" [--check "<command>" …] ' +
  '[--max-iters N] [--max-mins M] [--max-same-fail K] [--timeout-sec S] [--no-fail-fast] [-- <objective>]'

type Manager = ExtensionContext['sessionManager']
interface ILoopSession {
  id: string
  manager: Manager
  owner: KernelNode
  ui: ExtensionContext['ui']
  loop?: ILoopState
  guidance?: string
  pendingTerminal?: ILoopState
  assistantOutcome?: 'aborted' | 'error'
  continuingFrom?: ILoopState
  continuationCheckpointed: boolean
  modelBlocked?: ILoopModelBlock
  awaitingInitialUser: boolean
  stopRequested: boolean
  settling: boolean
  verifyAbort?: AbortController
}

function isManagedMemoryWorker(systemPrompt: string): boolean {
  return (
    /<active_agent\s+name=/.test(systemPrompt) ||
    systemPrompt.includes("You maintain the primary companion's private managed knowledge") ||
    systemPrompt.includes('Managed memory worker unavailable.')
  )
}

function notify(ui: ExtensionContext['ui'], text: string, level: 'info' | 'warning' = 'info') {
  if (typeof ui?.notify === 'function') ui.notify(text, level)
}

function isActive(loop: ILoopState | undefined): loop is ILoopState & { status: 'running' | 'verifying' } {
  return loop?.status === 'running' || loop?.status === 'verifying'
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function checkInput(config: ILoopConfig, limitMs = Number.POSITIVE_INFINITY) {
  return config.checks.map(({ name, command, cwd, timeoutMs }) => ({
    name,
    command,
    cwd,
    timeoutMs: Math.max(1_000, Math.min(timeoutMs ?? config.verifyTimeoutMs, limitMs)),
  }))
}

function preflightLoopChecks(config: ILoopConfig, ctx: ExtensionContext, sessionId: string) {
  const service = assertFastToolAuthorized(CHECK_TOOL, sessionId)
  for (const check of checkInput(config)) assertFastCheckCommandAllowed(check, ctx.cwd, service)
}

// Audit only; these entries are never read back as continuation authority.
function checkpoint(loop: ILoopState) {
  return {
    type: 'custom' as const,
    customType: STATE_ENTRY,
    data: {
      id: loop.id,
      status: loop.status,
      iteration: loop.iteration,
      stopReason: loop.stopReason,
      consecutiveSameFailure: loop.consecutiveSameFailure,
      lastFailureSignature: loop.lastFailureSignature,
    },
  }
}

/** Explicitly loaded trial resource. Never part of the default manifest. */
export default async function mahiroLoop(pi: ExtensionAPI) {
  await loadPermissionsAccessor()
  let session: ILoopSession | undefined
  let retired = false
  const current = (s: ILoopSession) =>
    !retired &&
    session === s &&
    s.manager.getSessionId() === s.id &&
    nodes.get(s.id) === s.owner &&
    s.owner.isPrimarySession({ sessionManager: s.manager })
  const owned = (ctx: ExtensionContext) =>
    session && session.manager === ctx.sessionManager && current(session) ? session : undefined
  const pendingSummary = (loop: ILoopState) =>
    `Loop ${loop.iteration}/${loop.config.maxIterations} · settling`
  const paint = (s: ILoopSession) => {
    if (typeof s.ui?.setStatus !== 'function') return
    const loop = current(s) ? s.loop : undefined
    let status: string | undefined
    if (s.pendingTerminal && loop) status = pendingSummary(s.pendingTerminal)
    else if (loop?.status === 'armed') status = 'Loop armed'
    else if (isActive(loop)) status = formatLoopSummary(loop)
    s.ui.setStatus(LOOP_KEY, status)
  }
  const bind = (ctx: ExtensionContext) => {
    if (retired || session) return owned(ctx)
    const id = ctx.sessionManager.getSessionId()
    const owner = nodes.get(id)
    if (!owner?.isPrimarySession(ctx)) return
    session = {
      id,
      manager: ctx.sessionManager,
      owner,
      ui: ctx.ui,
      continuationCheckpointed: false,
      awaitingInitialUser: false,
      stopRequested: false,
      settling: false,
    }
    return session
  }
  const clearSettlement = (s: ILoopSession) => {
    s.guidance = undefined
    s.pendingTerminal = undefined
    s.assistantOutcome = undefined
    s.continuingFrom = undefined
    s.continuationCheckpointed = false
    s.awaitingInitialUser = false
    s.verifyAbort?.abort()
    s.verifyAbort = undefined
  }
  const appendCheckpoint = (loop: ILoopState): string | undefined => {
    try {
      const entry = checkpoint(loop)
      pi.appendEntry(entry.customType, entry.data)
      return undefined
    } catch (error) {
      return errorText(error)
    }
  }
  const commitPendingTerminal = (s: ILoopSession, loop: ILoopState) => {
    const wasSettling = s.settling
    s.settling = true
    try {
      clearSettlement(s)
      s.loop = loop
      const checkpointError = appendCheckpoint(loop)
      paint(s)
      const summary = formatLoopSummary(loop)
      notify(
        s.ui,
        checkpointError ? `${summary} (checkpoint failed: ${checkpointError})` : summary,
        !checkpointError && loop.status === 'passed' ? 'info' : 'warning',
      )
    } finally {
      s.settling = wasSettling
    }
  }
  const settleLoop = (s: ILoopSession, aborted: boolean, pendingInput = false) => {
    const continuationFallback = s.continuingFrom
    const loop = continuationFallback ?? s.loop
    if (!isActive(loop)) return
    const pendingUserStop = s.pendingTerminal?.stopReason === 'user_stopped'
    const cancelled = s.stopRequested || pendingInput || pendingUserStop
    const reason = s.stopRequested
      ? undefined
      : pendingInput
        ? 'Pending user message queued'
        : pendingUserStop
          ? s.pendingTerminal?.stopDetail
          : undefined
    const outcome =
      aborted || s.assistantOutcome === 'aborted'
        ? 'aborted'
        : s.assistantOutcome === 'error'
          ? 'error'
          : 'completed'
    const next =
      !cancelled && outcome === 'completed' && s.pendingTerminal
        ? s.pendingTerminal
        : !cancelled && outcome !== 'aborted' && continuationFallback
          ? stopLoopRun(
              continuationFallback,
              'continuation_failed',
              performance.now(),
              'Pi settled before starting the next loop iteration.',
              continuationFallback.lastFailureSignature,
            )
          : decideLoopTransition(loop, {
              outcome,
              nowMs: performance.now(),
              cancelled,
              reason,
              modelBlocked: s.modelBlocked,
            }).state
    commitPendingTerminal(s, next)
  }

  const control = (args: string, ctx: ExtensionContext): string | undefined => {
    const s = bind(ctx)
    if (!s) {
      notify(ctx.ui, 'Loop requires a current guarded primary session.', 'warning')
      return
    }
    const request = parseLoopCommand(args)
    switch (request.kind) {
      case 'help':
        notify(ctx.ui, USAGE)
        return
      case 'error':
        notify(ctx.ui, request.message, 'warning')
        return
      case 'status':
        notify(
          ctx.ui,
          s.pendingTerminal
            ? pendingSummary(s.pendingTerminal)
            : s.loop
              ? formatLoopSummary(s.loop)
              : 'Loop inactive.',
        )
        return
      case 'stop':
        if (s.loop?.status === 'armed') {
          commitPendingTerminal(s, stopLoopRun(s.loop, 'user_stopped', performance.now()))
        } else if (isActive(s.loop)) {
          s.stopRequested = true
          s.guidance = undefined
          s.verifyAbort?.abort()
          if (!s.pendingTerminal && s.continuingFrom && !ctx.hasPendingMessages()) ctx.abort()
          notify(ctx.ui, 'Loop stop requested; no further loop iteration will start.')
        } else {
          notify(ctx.ui, 'Loop inactive.')
        }
        return
      case 'arm':
        if (s.settling || isActive(s.loop) || !ctx.isIdle() || ctx.hasPendingMessages()) {
          notify(ctx.ui, 'Pi is busy. Use /mh-loop status or stop; arm a new loop when idle.', 'warning')
          return
        }
        if (s.loop?.status === 'armed') {
          notify(ctx.ui, 'Loop is already armed. Use /mh-loop status or stop first.', 'warning')
          return
        }
        try {
          preflightLoopChecks(request.config, ctx, s.id)
        } catch (error) {
          notify(ctx.ui, `Loop not armed: ${errorText(error)}`, 'warning')
          return
        }
        clearSettlement(s)
        s.stopRequested = false
        s.modelBlocked = undefined
        s.loop = createArmedLoopState(randomUUID(), request.config)
        paint(s)
        notify(ctx.ui, formatLoopSummary(s.loop))
        return request.config.objective
    }
  }

  pi.registerCommand(COMMAND, {
    description: 'Run a bounded in-session verification loop.',
    handler: async (args, ctx) => {
      const objective = control(args, ctx)
      if (objective !== undefined) pi.sendUserMessage(objective)
    },
  })
  pi.on('input', (event, ctx) => {
    if (ctx.mode === 'rpc' && event.source === 'rpc' && !event.images?.length) {
      const match = /^\/mh-loop(?:\s+([\s\S]*))?$/.exec(event.text.trim())
      if (match) {
        const objective = control(match[1] ?? '', ctx)
        return objective === undefined ? { action: 'handled' } : { action: 'transform', text: objective }
      }
    }
  })

  pi.registerTool({
    name: STOP_TOOL,
    label: 'Stop loop',
    description:
      'Stop an active loop for a human gate, blocker, or out-of-scope work. Does not verify a pass.',
    parameters: Type.Object({
      reason: Type.Union([Type.Literal('human_gate'), Type.Literal('blocked'), Type.Literal('out_of_scope')]),
      summary: Type.String({ minLength: 1, maxLength: 500 }),
    }),
    async execute(_callId, { reason, summary }, _signal, _onUpdate, ctx) {
      const s = owned(ctx)
      if (s?.loop?.status !== 'running' || s.pendingTerminal || s.stopRequested) {
        return {
          content: [{ type: 'text', text: 'No active loop accepts a model stop.' }],
          details: { accepted: false },
        }
      }
      s.modelBlocked ??= { reason, summary }
      s.guidance = undefined
      return {
        content: [{ type: 'text', text: 'Loop blocker recorded. Pi will settle without verification.' }],
        details: { accepted: true },
        terminate: true,
      }
    },
  })

  pi.on('before_agent_start', (event, ctx) => {
    const options = event.systemPromptOptions
    delete options.sections[LOOP_KEY]
    const s = owned(ctx)
    if (s) {
      s.guidance = undefined
      if (!s.pendingTerminal) s.assistantOutcome = undefined
    }
    if (!s?.loop || s.pendingTerminal || isManagedMemoryWorker(event.systemPrompt)) return
    if (s.loop.status === 'passed' || s.loop.status === 'stopped') {
      s.loop = undefined
      paint(s)
      return
    }
    const nowMs = performance.now()
    if (s.loop.status === 'armed' && event.messageType === 'user') {
      s.loop = startLoopRun(s.loop, nowMs)
      s.awaitingInitialUser = true
    }
    if (s.loop.status !== 'running' || s.stopRequested || s.modelBlocked) return
    s.guidance = buildLoopPromptGuidance(s.loop, nowMs)
    paint(s)
  })

  pi.on('message_start', (event, ctx) => {
    const s = owned(ctx)
    if (!s) return
    if (event.message.role === 'assistant') {
      if (event.message.stopReason === 'aborted' || event.message.stopReason === 'error') {
        if ((s.pendingTerminal || isActive(s.loop)) && s.assistantOutcome !== 'aborted') {
          s.assistantOutcome = event.message.stopReason
        }
        return
      }
      if (s.pendingTerminal) {
        if (ctx.signal?.aborted) {
          s.assistantOutcome = 'aborted'
        } else {
          s.assistantOutcome = undefined
          settleLoop(s, false)
        }
        return
      }
      s.assistantOutcome = undefined
      s.continuingFrom = undefined
      s.continuationCheckpointed = false
      return
    }
    if (s.pendingTerminal || s.loop?.status !== 'running' || event.message.role !== 'user') return
    if (s.awaitingInitialUser) {
      s.awaitingInitialUser = false
      return
    }
    // Pi can drain queued input inside the current run, before context and before settlement.
    commitPendingTerminal(
      s,
      stopLoopRun(
        s.continuingFrom ?? s.loop,
        'user_stopped',
        performance.now(),
        'Pending user message queued',
      ),
    )
  })

  pi.on('context', (event, ctx) => {
    const s = owned(ctx)
    if (!s || s.pendingTerminal) return
    if (s.continuingFrom) {
      const pending = ctx.hasPendingMessages()
      if ((s.stopRequested || ctx.signal?.aborted) && !pending) {
        s.guidance = undefined
        if (!ctx.signal?.aborted) ctx.abort()
        return
      }
      if (pending) {
        settleLoop(s, Boolean(ctx.signal?.aborted), true)
        return
      }
      if (isActive(s.loop) && !s.continuationCheckpointed) {
        s.continuationCheckpointed = true
        const checkpointError = appendCheckpoint(s.loop)
        if (checkpointError) {
          notify(s.ui, `${formatLoopSummary(s.loop)} (checkpoint failed: ${checkpointError})`, 'warning')
        }
        const pendingAfter = ctx.hasPendingMessages()
        if ((s.stopRequested || ctx.signal?.aborted) && !pendingAfter) {
          s.guidance = undefined
          if (!ctx.signal?.aborted) ctx.abort()
          return
        }
        if (pendingAfter) {
          settleLoop(s, Boolean(ctx.signal?.aborted), true)
          return
        }
      }
    }
    if (
      !s.guidance ||
      s.loop?.status !== 'running' ||
      s.stopRequested ||
      s.modelBlocked ||
      ctx.hasPendingMessages() ||
      ctx.signal?.aborted
    )
      return
    const guidanceMessage = {
      role: 'custom' as const,
      customType: LOOP_KEY,
      content: `<${LOOP_KEY}>\n${s.guidance}\n</${LOOP_KEY}>`,
      display: false,
      timestamp: Math.floor(s.loop.startedAtMs ?? 0),
    }
    const anchor = event.messages.findLastIndex(
      (m) => m.role === 'user' || (m.role === 'custom' && m.customType === FEEDBACK_ENTRY),
    )
    const insertAt = anchor >= 0 ? anchor : 0
    return {
      messages: [...event.messages.slice(0, insertAt), guidanceMessage, ...event.messages.slice(insertAt)],
    }
  })

  pi.on('agent_start', (_event, ctx) => {
    const s = owned(ctx)
    if (!s || s.pendingTerminal || !s.continuingFrom) return
    const pending = ctx.hasPendingMessages()
    if ((s.stopRequested || ctx.signal?.aborted) && !pending) {
      s.guidance = undefined
      if (!ctx.signal?.aborted) ctx.abort()
      return
    }
    if (pending) {
      settleLoop(s, Boolean(ctx.signal?.aborted), true)
    }
  })

  const boundaryInput = (
    s: ILoopSession,
    ctx: ExtensionContext,
    event: AgentBeforeSettleEvent,
  ): ILoopTransitionInput => {
    const pending = ctx.hasPendingMessages()
    const outcome =
      ctx.signal?.aborted || event.outcome === 'aborted' || s.assistantOutcome === 'aborted'
        ? 'aborted'
        : event.outcome === 'error' || s.assistantOutcome === 'error'
          ? 'error'
          : 'completed'
    return {
      nowMs: performance.now(),
      outcome,
      cancelled: s.stopRequested || pending,
      reason: pending && !s.stopRequested ? 'Pending user message queued' : undefined,
      modelBlocked: s.modelBlocked,
    }
  }
  const interrupted = (input: ILoopTransitionInput) =>
    input.cancelled || input.outcome !== 'completed' || input.modelBlocked !== undefined

  pi.on('agent_before_settle', async (event, ctx) => {
    const s = owned(ctx)
    if (!s) return
    if (s.pendingTerminal) {
      if (ctx.signal?.aborted || event.outcome === 'aborted') {
        s.assistantOutcome = 'aborted'
      } else if (event.outcome === 'error' && s.assistantOutcome !== 'aborted') {
        s.assistantOutcome = 'error'
      }
      return
    }
    if (s.loop?.status !== 'running' || event.continue) return
    const loop = s.loop
    const deferTerminal = (next: ILoopState) => {
      // Pi can still commit boundary entries after abort; wait for its final outcome.
      s.pendingTerminal = next
      s.guidance = undefined
      paint(s)
      return { entries: event.entries, continue: false }
    }
    const before = boundaryInput(s, ctx, event)
    if (s.continuingFrom) {
      return deferTerminal(
        before.cancelled || before.outcome === 'aborted'
          ? decideLoopTransition(s.continuingFrom, before).state
          : stopLoopRun(
              s.continuingFrom,
              'continuation_failed',
              before.nowMs,
              'Pi settled before starting the next loop iteration.',
              s.continuingFrom.lastFailureSignature,
            ),
      )
    }
    if (interrupted(before)) return deferTerminal(decideLoopTransition(loop, before).state)

    const remainingMs = loop.config.maxWallMs - (before.nowMs - (loop.startedAtMs ?? before.nowMs))
    if (remainingMs < 1_000) return deferTerminal(stopLoopRun(loop, 'max_wall_time', before.nowMs))

    s.loop = { ...loop, status: 'verifying' }
    paint(s)
    const controller = new AbortController()
    s.verifyAbort = controller
    const signal = ctx.signal
    const abort = () => controller.abort()
    const timer = setTimeout(abort, Math.ceil(remainingMs))
    signal?.addEventListener('abort', abort, { once: true })
    let verify: ILoopTransitionInput['verify']
    let verifyDeniedError: string | undefined
    try {
      // Run the same live tool + per-command PSS checks again without cached approvals or a UI prompt.
      verify = await runFastChecks(
        { checks: checkInput(loop.config, remainingMs), failFast: loop.config.failFast, maxBytes: 5_500 },
        { cwd: ctx.cwd, sessionId: s.id, signal: controller.signal, allowSpill: false },
      )
    } catch (error) {
      verifyDeniedError = errorText(error)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (s.verifyAbort === controller) s.verifyAbort = undefined
    }
    if (!current(s)) return
    const after = boundaryInput(s, ctx, event)
    const transition = decideLoopTransition(loop, {
      ...after,
      outcome: signal?.aborted ? 'aborted' : after.outcome,
      verify,
      verifyDeniedError,
    })
    if (transition.action === 'stop') return deferTerminal(transition.state)

    // Don't count the next iteration if Pi fails or suppresses continuation before streaming starts.
    s.continuingFrom = {
      ...loop,
      lastFailureSignature: transition.state.lastFailureSignature,
      consecutiveSameFailure: transition.state.consecutiveSameFailure,
    }
    s.continuationCheckpointed = false
    s.assistantOutcome = undefined
    s.loop = transition.state
    s.guidance = buildLoopPromptGuidance(transition.state, after.nowMs)
    paint(s)
    return {
      entries: [
        ...event.entries,
        {
          type: 'custom_message',
          customType: FEEDBACK_ENTRY,
          content: transition.feedback,
          display: true,
          details: { id: loop.id, iteration: transition.state.iteration },
        },
      ],
      continue: true,
    }
  })

  pi.on('agent_settled', (event, ctx) => {
    const s = owned(ctx)
    if (!s) return
    s.settling = true
    try {
      settleLoop(s, event.aborted)
    } finally {
      s.settling = false
    }
  })

  // Pi 1.7 emits session_shutdown on switch/fork/reload, then loads a new generation.
  pi.on('session_shutdown', (_event, ctx) => {
    if (session && session.manager !== ctx.sessionManager) return
    const s = session
    retired = true
    session = undefined
    if (!s) return
    const loop = s.continuingFrom ?? s.loop
    clearSettlement(s)
    s.settling = false
    if (loop?.status === 'armed' || isActive(loop)) {
      s.loop = stopLoopRun(loop, 'session_retired', performance.now())
    }
    paint(s)
  })
}
