// Native RTK control. Explicit installation selects defaults; startup grants nothing.
// No settings hooks, history DB, permission bypass or native usage mutation.
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { readRTKStats, rtkStatsArgs, type RTKScope, type RTKStatsResult } from './rtk-stats.ts'
import { openRTKPanel } from './rtk-panel.ts'
import { registerStandaloneRpcCommand, registerWorkflowCommand, selectHubMenu } from './workflow-hub.ts'
import { registerWorkflowAttention } from './workflow-attention.ts'
import { registerWorkflowPresentation, workflowRenderers } from './workflow-ui.ts'
import {
  assertRTKBinding,
  rtkBinding,
  rtkHash,
  publishRTKState,
  readRTKFile,
  rtkModes,
  storedRTKModes,
  effectiveRTKMode,
  validateRTKState,
  type RTKMode,
  type RTKBinding,
} from './rtk-state.ts'
export { rtkModes, validateRTKState } from './rtk-state.ts'

export function formatRTKSummary(statusResult: Record<string, unknown>): string {
  const modeValue = typeof statusResult.mode === 'string' ? statusResult.mode : 'off'
  const storedValue = typeof statusResult.storedMode === 'string' ? statusResult.storedMode : modeValue
  const sequence = typeof statusResult.sequence === 'number' ? statusResult.sequence : 0
  return [
    `RTK · mode ${modeValue}${storedValue !== modeValue ? ` (stored ${storedValue})` : ''} · seq ${sequence}`,
    `Interception: ${modeValue === 'on' ? 'enabled for independently allowed commands' : 'disabled (native Bash unchanged)'}`,
    'Commands: /mh-rtk status | gain [project|all] | rewrite <cmd> | doctor',
  ].join('\n')
}

export const RTK_HELPER_BOUNDS = Object.freeze({
  inputBytes: 4096,
  outputBytes: 16384,
  timeoutMs: 1500,
  concurrent: 4,
})
let helpersInFlight = 0
// The public UI object owns the presentation sink, not the session manager:
// multiple healthy managers can share one UI during session replacement.
// Reloaded factories share leases; independent UIs remain isolated.
const statusOwnersKey = Symbol.for('@mahirocoko/pi-rtk:status-owners')
const statusOwners: WeakMap<object, object> = ((globalThis as any)[statusOwnersKey] ??= new WeakMap())
export type RTKRewriteResult = {
  status:
    | 'candidate'
    | 'approval-required'
    | 'unchanged'
    | 'denied'
    | 'unavailable'
    | 'timeout'
    | 'oversize'
    | 'malformed'
  command: string | null
}
// No shell interprets the original here, including flag-looking input. stdout is
// proposal data only; this API never executes the proposed command.
export async function resolveRTKRewrite(
  command: unknown,
  ctx: { cwd: string; signal?: AbortSignal },
): Promise<RTKRewriteResult> {
  if (ctx.signal?.aborted) throw Error('RTK cancelled')
  if (
    typeof command !== 'string' ||
    !command.trim() ||
    Buffer.byteLength(command) > RTK_HELPER_BOUNDS.inputBytes ||
    /[\x00-\x1f\x7f]/.test(command)
  )
    return { status: 'malformed', command: null }
  if (helpersInFlight >= RTK_HELPER_BOUNDS.concurrent) return { status: 'unavailable', command: null }
  helpersInFlight++
  return new Promise((resolve, reject) => {
    try {
      execFile(
        'rtk',
        ['rewrite', '--', command],
        {
          cwd: ctx.cwd,
          signal: ctx.signal,
          timeout: RTK_HELPER_BOUNDS.timeoutMs,
          maxBuffer: RTK_HELPER_BOUNDS.outputBytes,
          encoding: 'buffer',
          shell: false,
          windowsHide: true,
          killSignal: 'SIGKILL',
        },
        (error, stdout) => {
          helpersInFlight--
          if (ctx.signal?.aborted) return reject(Error('RTK cancelled'))
          const code = error ? (error as any).code : 0
          if (code === 2) return resolve({ status: 'denied', command: null })
          if (code === 1) return resolve({ status: 'unchanged', command: null })
          if (code !== 0 && code !== 3)
            return resolve({
              status:
                code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
                  ? 'oversize'
                  : (error as any)?.killed
                    ? 'timeout'
                    : 'unavailable',
              command: null,
            })
          let output: string
          try {
            output = new TextDecoder('utf-8', { fatal: true }).decode(stdout)
          } catch {
            return resolve({ status: 'malformed', command: null })
          }
          // One shell command line, with at most the helper's trailing line ending.
          output = output.replace(/\r?\n$/, '')
          if (!output.trim() || output !== output.trim() || /[\x00-\x1f\x7f]/.test(output))
            return resolve({ status: 'malformed', command: null })
          // RTK can collapse Biome version/format invocations into `rtk lint`,
          // changing semantics. Keep the whole original line, including chains.
          // This conservative token veto is not a shell parser: even a Biome
          // mention in quoted data forgoes a candidate. Helper denials above
          // still win; the caller authorizes the preview input, never executes it.
          if (/\bbiome\b/.test(command)) return resolve({ status: 'unchanged', command: null })
          resolve({
            status: code === 3 ? 'approval-required' : 'candidate',
            command: output,
          })
        },
      )
    } catch {
      // execFile can throw before a child exists (invalid launch options, etc.).
      // No callback will release this slot. A failed preview must not poison
      // later previews; the caller still rechecks current authority afterward.
      helpersInFlight--
      if (ctx.signal?.aborted) reject(Error('RTK cancelled'))
      else resolve({ status: 'unavailable', command: null })
    }
  })
}

// Legacy pure candidate utility; no automatic execution path consumes it.
export function rtkCandidate(command: unknown, mode: RTKMode) {
  if (
    mode === 'off' ||
    typeof command !== 'string' ||
    command.length > 4096 ||
    !command ||
    command !== command.trim() ||
    !/^[A-Za-z0-9_./:@%+,= -]+$/.test(command)
  )
    return null
  const words = command.split(/ +/)
  if (words.length > 64 || words.some((w) => w.length > 512)) return null
  const [executable, sub, ...rest] = words
  let paths: string[] = [],
    rewritten: string
  if (executable === 'git') {
    const commands = ['status', 'diff']
    if (!commands.includes(sub)) return null
    const flags = new Set([
      '--short',
      '--branch',
      '--porcelain',
      '--stat',
      '--shortstat',
      '--name-only',
      '--name-status',
      '--oneline',
      '--no-color',
      '--',
      '-s',
      '-b',
    ])
    if (rest.some((w) => w.startsWith('-') && !flags.has(w))) return null
    paths = rest.filter((w) => !w.startsWith('-'))
    rewritten = `rtk ${words.join(' ')}`
  } else if (executable === 'ls') {
    const args = words.slice(1)
    if (args.some((w) => w.startsWith('-') && !/^-[alh1]+$/.test(w) && w !== '--')) return null
    paths = args.filter((w) => !w.startsWith('-'))
    rewritten = `rtk ${words.join(' ')}`
  } else return null
  return { command: rewritten, paths }
}
export function registerRTK(
  pi: any,
  owner: {
    access: (ctx: any, root: string, operation: string) => void
    finalArgs: (name: string, args: any, ctx: any) => Promise<any>
    permission: (ctx: any, surface: string, value?: string) => any
    current: (ctx: any) => boolean
    executionCurrent?: (ctx: any) => boolean
    executionAccess?: (ctx: any, root: string, binding?: RTKBinding) => void
  },
) {
  let mode: RTKMode = 'off',
    binding: ReturnType<typeof rtkBinding> = null,
    epoch = 0,
    alive = true
  const recent: any[] = []
  const statusOwner = {}
  let statusContext: any
  const isCurrent = (ctx: any) => (owner.executionCurrent ?? owner.current)(ctx)
  const clearStatus = () => {
    const ctx = statusContext
    statusContext = undefined
    if (!ctx || statusOwners.get(ctx.ui) !== statusOwner) return
    statusOwners.delete(ctx.ui)
    if (isCurrent(ctx) && typeof ctx.ui?.setStatus === 'function') ctx.ui.setStatus('mahiro-rtk', undefined)
  }
  const publishStatus = (ctx: any, available: boolean) => {
    if (
      !alive ||
      (ctx.mode !== 'tui' && ctx.mode !== 'rpc') ||
      !ctx.hasUI ||
      typeof ctx.ui?.setStatus !== 'function' ||
      !isCurrent(ctx)
    )
      return
    if (statusContext?.ui !== ctx.ui) clearStatus()
    statusOwners.set(ctx.ui, statusOwner)
    statusContext = ctx
    // Plain text inherits the existing footer's colors and geometry. This is
    // the effective mode, never a helper-availability or savings claim.
    ctx.ui.setStatus('mahiro-rtk', `RTK ${available ? mode : 'unavailable'}`)
  }
  const read = (ctx: any, operation = 'read', execution = false) => {
    const b = rtkBinding(ctx.cwd)
    if (!b) throw Error('Canonical RTK profile/project binding unavailable')
    if (execution && owner.executionAccess) owner.executionAccess(ctx, b.root, b)
    else owner.access(ctx, b.root, operation)
    // Initialization reuses one fresh full binding within this synchronous
    // read. Preview and publication retain their own fresh binding checks.
    if (!execution) assertRTKBinding(b)
    const text = readRTKFile(join(b.root, 'state.json'))
    const defaultsText = text === null ? readRTKFile(join(b.root, 'default.json')) : null
    const defaults = defaultsText === null ? { version: 1, mode: 'off' } : JSON.parse(defaultsText)
    if (
      defaults.version !== 1 ||
      !storedRTKModes.includes(defaults.mode) ||
      Object.keys(defaults).some((k) => !['version', 'mode'].includes(k))
    )
      throw Error('Invalid installed RTK default')
    const state = text === null ? { version: 1, sequence: 0, mode: defaults.mode } : JSON.parse(text)
    validateRTKState(state)
    return {
      b,
      state,
      ticket: rtkHash(text ?? '<absent>'),
      revision: rtkHash(JSON.stringify([text, defaultsText])),
    }
  }
  pi.on('session_shutdown', () => {
    clearStatus()
    alive = false
    epoch++
    mode = 'off'
    binding = null
    recent.length = 0
  })
  const authorizePreview = (ctx: any, command: string) => {
    const d = owner.permission(ctx, 'bash', command)
    if (d?.state !== 'allow') throw Error('RTK preview Bash permission required')
  }
  const assertPreview = (
    ctx: any,
    captured: number,
    b: NonNullable<ReturnType<typeof rtkBinding>>,
    revision: string,
  ) => {
    if (!alive || captured !== epoch || !owner.current(ctx) || ctx.signal?.aborted)
      throw Error('RTK stale/cancelled')
    const current = read(ctx)
    if (JSON.stringify(current.b) !== JSON.stringify(b) || current.revision !== revision)
      throw Error('RTK binding changed')
  }
  const run = async (args: any, ctx: any) => {
    if (
      !args ||
      Array.isArray(args) ||
      Object.keys(args).some(
        (k) => !['operation', 'mode', 'expected_sequence', 'command', 'scope', 'view'].includes(k),
      )
    )
      throw Error('Closed RTK arguments required')
    if (args.operation !== 'gain' && (args.scope !== undefined || args.view !== undefined))
      throw Error('RTK scope/view require gain')
    if (!alive || !owner.current(ctx) || ctx.signal?.aborted) throw Error('RTK generation unavailable')
    const initial = () => {
      try {
        return read(ctx, args.operation === 'mode' ? 'write' : 'read')
      } catch (error) {
        if (args.operation === 'gain') throw Error('RTK statistics feature/data access unavailable')
        throw error
      }
    }
    const { b, state, ticket, revision } = initial()
    if (args.operation === 'mode') {
      if (
        !rtkModes.includes(args.mode) ||
        args.expected_sequence !== state.sequence ||
        !ctx.hasUI ||
        !['rpc', 'tui'].includes(ctx.mode)
      )
        throw Error('RTK mode requires exact sequence and actual UI')
      const captured = epoch,
        manager = ctx.sessionManager,
        session = manager.getSessionId()
      if (
        !(await ctx.ui.confirm(
          'Mahiro RTK mode',
          `${args.mode}\nSequence: ${state.sequence}\nSession: ${session}\nProject: ${b.project}\nProfile: ${b.profile}\nOn resolves supported Bash equivalents through RTK and executes only independently allowed replacements. Off leaves native Bash unchanged without helper calls. PSS remains the authority; changing mode does not read tracking history or change settings hooks.`,
        ))
      )
        throw Error('RTK mode declined')
      const assert = () => {
        if (
          !alive ||
          captured !== epoch ||
          ctx.sessionManager !== manager ||
          manager.getSessionId() !== session ||
          !owner.current(ctx) ||
          ctx.signal?.aborted
        )
          throw Error('RTK session replaced')
        owner.access(ctx, b.root, 'write')
        assertRTKBinding(b)
      }
      assert()
      const next = {
        version: 1,
        sequence: state.sequence + 1,
        mode: args.mode,
      }
      publishRTKState(b, ticket, next, assert)
      mode = next.mode
      binding = b
      epoch++
      publishStatus(ctx, true)
      return { mode, sequence: next.sequence, hooksChanged: false }
    }
    if (!['status', 'log', 'rewrite', 'doctor', 'guidance', 'gain', 'projects'].includes(args.operation))
      throw Error('Unknown RTK operation')
    if (args.operation === 'gain') {
      const scope = args.scope ?? 'project'
      const view = args.view ?? 'overview'
      const argv = rtkStatsArgs(scope, view)
      const command = `rtk ${argv.join(' ')}`
      const captured = epoch
      const manager = ctx.sessionManager
      const session = manager.getSessionId()
      const cwd = ctx.cwd
      const assert = () => {
        if (ctx.sessionManager !== manager || manager.getSessionId() !== session || ctx.cwd !== cwd)
          throw Error('RTK statistics session changed')
        assertPreview(ctx, captured, b, revision)
        authorizePreview(ctx, command)
        if (ctx.sessionManager !== manager || manager.getSessionId() !== session || ctx.cwd !== cwd)
          throw Error('RTK statistics session changed')
        assertPreview(ctx, captured, b, revision)
      }
      try {
        assert()
        const final = await owner.finalArgs('bash', { command }, ctx)
        assert()
        if (final?.command !== command) throw Error('Fixed RTK statistics command changed')
        const result = await readRTKStats(scope, view, { cwd, signal: ctx.signal })
        assert()
        return result
      } catch {
        // Never publish late evidence or host errors containing private paths.
        throw Error('RTK statistics access unavailable or changed; feature/data and Bash allow required')
      }
    }
    if (args.operation === 'rewrite') {
      const captured = epoch
      const original = await owner.finalArgs('bash', { command: args.command }, ctx)
      authorizePreview(ctx, args.command)
      authorizePreview(ctx, original.command)
      assertPreview(ctx, captured, b, revision)
      const result: RTKRewriteResult = /^\s*git\s+commit(?:\s|$)/.test(original.command)
        ? { status: 'unchanged', command: null }
        : await resolveRTKRewrite(original.command, ctx)
      assertPreview(ctx, captured, b, revision)
      return { ...result, executed: false, hostApprovalRequired: true }
    }
    return {
      mode: effectiveRTKMode(state.mode),
      storedMode: state.mode,
      sequence: state.sequence,
      activeThisGeneration: mode,
      automaticInterception: effectiveRTKMode(state.mode) === 'on',
      recent: args.operation === 'log' ? structuredClone(recent) : undefined,
      savings: 'Use explicit gain for upstream RTK tracking; not provider billing or native usage/quota',
      trackingRead: false,
      logSource: 'Mahiro rewrite log only; empty, separate from upstream RTK tracking',
      binaryProbe: false,
      resolver:
        'rtk rewrite -- <original>; exit 0/3 are proposals, 1 unchanged, 2 denied; errors return no candidate',
      helperBounds: RTK_HELPER_BOUNDS,
      supported:
        'on executes independently allowed supported equivalents; off and legacy modes leave native Bash unchanged',
      doctor:
        'Status/doctor do not invoke CLI; gain explicitly reads upstream tracking, rewrite invokes resolver',
      projects: args.operation === 'projects' ? [b.project] : undefined,
    }
  }
  registerWorkflowPresentation(pi)
  const attention = registerWorkflowAttention(pi)
  pi.registerTool({
    ...workflowRenderers('mh_rtk'),
    name: 'mh_rtk',
    label: 'Mahiro RTK',
    description:
      'Native RTK off/on execution and explicit non-executing rewrite preview. Defaults off; legacy state stays inactive. PSS checks original and replacement. Explicit gain reads upstream tracking estimates (not provider billing), default project; commands view fetches original CLI report. Status/doctor never invoke CLI. Mode writes require exact sequence and actual UI.',
    parameters: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: ['status', 'mode', 'log', 'rewrite', 'doctor', 'guidance', 'gain', 'projects'],
        },
        mode: { type: 'string', enum: [...rtkModes] },
        expected_sequence: { type: 'integer', minimum: 0 },
        command: { type: 'string', maxLength: 4096 },
        scope: { type: 'string', enum: ['project', 'all'] },
        view: { type: 'string', enum: ['overview', 'daily', 'commands'] },
      },
      required: ['operation'],
      additionalProperties: false,
    },
    async execute(_id: string, args: any, signal: AbortSignal, _update: any, ctx: any) {
      if (signal?.aborted) throw Error('RTK cancelled')
      const observe = attention.capture(ctx)
      const details = await run(args, { ...ctx, signal: signal ?? ctx.signal })
      observe('rtk', details)
      return {
        content: [{ type: 'text', text: JSON.stringify(details) }],
        details,
      }
    },
  })
  const openRTKMenu = async (ctx: any): Promise<boolean | 'usage' | void> => {
    if (ctx.mode !== 'tui' || !ctx.hasUI) return
    while (ctx.mode === 'tui' && ctx.hasUI) {
      let currentStatus: any
      try {
        currentStatus = await run({ operation: 'status' }, ctx)
        attention.capture(ctx)('rtk', currentStatus)
      } catch (e) {
        ctx.ui.notify(e instanceof Error ? e.message : 'RTK failed', 'error')
        return
      }
      const usageRow = 'Usage dashboard'
      const modeRow = `Mode · ${currentStatus.mode} [profile]`
      const rewriteRow = 'Test command rewrite… (/mh-rtk rewrite)'
      const logRow = 'Recent rewrite log (/mh-rtk log)'
      const doctorRow = 'Diagnostics (/mh-rtk doctor)'
      const statusRow = 'Inspect full status JSON (/mh-rtk status)'
      const backRow = '← Back to /mh'
      const choice = await selectHubMenu(
        ctx,
        `Mahiro RTK · mode: ${currentStatus.mode}`,
        [
          {
            value: usageRow,
            label: 'Usage  dashboard',
            description: 'Read upstream RTK tracking estimates · project/all, daily and CLI report',
          },
          {
            value: modeRow,
            label: `Mode  ${currentStatus.mode}`,
            description: 'Off: native Bash unchanged · On: supported RTK filters under current PSS policy',
          },
          {
            value: rewriteRow,
            label: 'Test rewrite  input',
            description:
              'Preview how rtk rewrite transforms a command without executing it · /mh-rtk rewrite',
          },
          {
            value: logRow,
            label: 'Rewrite log  view',
            description: 'Mahiro log is empty; upstream RTK tracking is separate · /mh-rtk log',
          },
          {
            value: doctorRow,
            label: 'Diagnostics  doctor',
            description: 'Inspect RTK helper bounds and resolver configuration · /mh-rtk doctor',
          },
          {
            value: statusRow,
            label: 'Full status JSON  view',
            description: 'Inspect complete RTK status and sequence metadata · /mh-rtk status',
          },
          {
            value: backRow,
            label: '← Back to /mh  esc',
            description: 'Return to Mahiro Control Center',
          },
        ],
        { hint: '↑/↓ focus · Enter/Space select · Esc/← back' },
      )
      if (!choice || choice === backRow) return true
      if (choice === usageRow) return 'usage'
      try {
        if (choice === modeRow) {
          const modeDescriptions: Record<string, string> = {
            off: 'Run native Bash unchanged without RTK helper calls (default)',
            on: 'Resolve and execute supported RTK equivalents only when independently allowed by PSS',
          }
          const modeOptions = rtkModes.map((m) => ({
            mode: m,
            label: `${m}${m === currentStatus.mode ? ' (current)' : ''} [profile]`,
            shortLabel: `Mode  ${m}`,
            description: `${modeDescriptions[m]}${m === currentStatus.mode ? ' · current' : ''}`,
          }))
          const backOpt = '← Back'
          const picked = await selectHubMenu(
            ctx,
            `RTK mode · current: ${currentStatus.mode} [profile]`,
            [
              ...modeOptions.map((o) => ({
                value: o.label,
                label: o.shortLabel,
                description: o.description,
              })),
              {
                value: backOpt,
                label: '← Back  esc',
                description: 'Return to RTK controls without changing mode',
              },
            ],
            { hint: '↑/↓ focus · Enter/Space select · Esc/← back' },
          )
          if (!picked || picked === backOpt) continue
          const target = modeOptions.find((o) => o.label === picked)
          if (!target) continue
          const updated = await run(
            {
              operation: 'mode',
              mode: target.mode,
              expected_sequence: currentStatus.sequence,
            },
            ctx,
          )
          attention.capture(ctx)('rtk', updated)
          ctx.ui.notify(JSON.stringify(updated), 'info')
        } else if (choice === rewriteRow) {
          const cmd =
            typeof ctx.ui.input === 'function'
              ? await ctx.ui.input('Command to preview with rtk rewrite (never executed)')
              : undefined
          if (cmd?.trim()) {
            const res = await run({ operation: 'rewrite', command: cmd.trim() }, ctx)
            ctx.ui.notify(JSON.stringify(res), 'info')
          }
        } else if (choice === logRow) {
          ctx.ui.notify(JSON.stringify(await run({ operation: 'log' }, ctx)), 'info')
        } else if (choice === doctorRow) {
          ctx.ui.notify(JSON.stringify(await run({ operation: 'doctor' }, ctx)), 'info')
        } else if (choice === statusRow) {
          ctx.ui.notify(JSON.stringify(currentStatus), 'info')
        }
      } catch (e) {
        ctx.ui.notify(e instanceof Error ? e.message : 'RTK failed', 'error')
      }
    }
  }
  const openUsage = async (ctx: any, scope: RTKScope = 'project', controls = false) => {
    if (ctx.mode !== 'tui' || !ctx.hasUI) {
      ctx.ui.notify(JSON.stringify(await run({ operation: 'gain', scope }, ctx)), 'info')
      return
    }
    while (alive && owner.current(ctx)) {
      if (controls) {
        const choice = await openRTKMenu(ctx)
        if (choice !== 'usage') return choice
      }
      const choice = await openRTKPanel(
        ctx,
        scope,
        async (nextScope, view, signal) =>
          (await run(
            { operation: 'gain', scope: nextScope, view },
            { ...ctx, signal: ctx.signal ? AbortSignal.any([ctx.signal, signal]) : signal },
          )) as RTKStatsResult,
      )
      if (choice !== 'controls') return
      controls = true
    }
  }
  const summarizeRTK = async (ctx: any) =>
    formatRTKSummary((await run({ operation: 'status' }, ctx)) as Record<string, unknown>)
  const rtkCommand = {
    description:
      'RTK usage | summary | gain [project|all] | menu | status | mode <off|on> <sequence> | rewrite <command> | log | doctor',
    handler: async (input: string, ctx: any) => {
      try {
        if (
          input.length > 8192 ||
          // Only a blank spaces/tabs command bypasses the control guard.
          // Newlines and other controls remain rejected, including alone.
          (!/^[ \t]*$/.test(input) && /[\x00-\x1f\x7f]/.test(input))
        )
          throw Error('Bounded RTK command required')
        const [operation, requested, sequence] = (input.trim() || 'gain').split(/\s+/)
        if (operation === 'summary') {
          if (requested !== undefined || sequence !== undefined) throw Error('Use /mh-rtk summary')
          ctx.ui.notify(await summarizeRTK(ctx), 'info')
          return
        }
        if (operation === 'menu') {
          await openUsage(ctx, 'project', true)
          return
        }
        if (operation === 'gain') {
          if ((requested !== undefined && !['project', 'all'].includes(requested)) || sequence !== undefined)
            throw Error('Use /mh-rtk gain [project|all]')
          await openUsage(ctx, (requested ?? 'project') as RTKScope)
          return
        }
        const args =
          operation === 'mode'
            ? {
                operation,
                mode: requested,
                expected_sequence: /^\d+$/.test(sequence ?? '') ? Number(sequence) : -1,
              }
            : operation === 'rewrite'
              ? { operation, command: input.slice(input.indexOf(' ') + 1) }
              : { operation }
        ctx.ui.notify(JSON.stringify(await run(args, ctx)), 'info')
      } catch (e) {
        ctx.ui.notify(e instanceof Error ? e.message : 'RTK failed', 'error')
      }
    },
  }
  registerWorkflowCommand(pi, 'mh-rtk', rtkCommand, { open: openUsage, summarize: summarizeRTK })
  registerStandaloneRpcCommand(
    pi,
    (line) => {
      const match = /^\/mh-rtk(?:[ \t]+(status|summary|doctor|log|gain(?:[ \t]+(?:project|all))?))?$/.exec(
        line,
      )
      return match ? (match[1] ?? '') : undefined
    },
    (args, ctx) => rtkCommand.handler(args, ctx),
  )
  return {
    initialize(ctx: any) {
      if (!alive || !isCurrent(ctx)) return
      epoch++
      mode = 'off'
      binding = null
      try {
        const current = read(ctx, 'read', true)
        mode = effectiveRTKMode(current.state.mode)
        binding = current.b
      } catch {
        /* Unconfigured/unattested is disabled, never a grant. */
      }
      publishStatus(ctx, binding !== null)
    },
    async transform(input: any, ctx: any, effectiveBash?: (command: string) => boolean) {
      const unchanged = { input, assertCurrent: undefined as (() => void) | undefined }
      if (!alive) return unchanged
      let initial: ReturnType<typeof read>
      try {
        if (!isCurrent(ctx)) return unchanged
        initial = read(ctx, 'read', true)
      } catch {
        // Optional feature/data authority must never globally gate native Bash.
        return unchanged
      }
      if (effectiveRTKMode(initial.state.mode) !== 'on') return unchanged
      const captured = epoch
      const assertCurrent = () => {
        if (!alive || captured !== epoch || !isCurrent(ctx) || ctx.signal?.aborted)
          throw Error('RTK stale/cancelled')
        const fresh = read(ctx, 'read', true)
        if (JSON.stringify(fresh.b) !== JSON.stringify(initial.b) || fresh.revision !== initial.revision)
          throw Error('RTK binding changed')
        if (!effectiveBash?.(input.command)) throw Error('RTK original Bash permission denied')
      }
      assertCurrent()
      // Conservative bypasses, not a command-support list. Upstream owns support.
      // Even a quoted RTK mention forgoes rewriting rather than risk double wrapping.
      if (/^\s*git\s+commit(?:\s|$)/.test(input.command) || /\brtk\b/.test(input.command))
        return { input, assertCurrent }
      const result = await resolveRTKRewrite(input.command, ctx)
      assertCurrent()
      if (result.status === 'denied') throw Error('RTK helper denied command')
      if (!result.command || result.command === input.command) return { input, assertCurrent }
      const candidate = result.command
      const finalCheck = () => {
        assertCurrent()
        // The execution-local PSS checker captures the actual gate principal and
        // revocation. Never replace a rejection with a generic permission query.
        if (!effectiveBash?.(candidate)) throw Error('RTK replacement Bash permission denied')
      }
      finalCheck()
      return { input: { ...input, command: candidate }, assertCurrent: finalCheck }
    },
  }
}
