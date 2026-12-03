import { stripVTControlCharacters } from 'node:util'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import {
  applyGoal,
  completionIssues,
  goalAt,
  resolveGoalTarget,
  validateObjective,
  type WorkflowGoal,
} from './model.ts'
import {
  readGoalState,
  resolveGoalBinding,
  stateTicket,
  transactGoal,
  type GoalBinding,
  type GoalTicket,
} from './store.ts'

export const goalTools = ['mh_get_goal', 'mh_create_goal', 'mh_update_goal', 'mh_clear_goal'] as const
export type GoalTool = (typeof goalTools)[number]
const guardKey = Symbol.for('@mahirocoko/pi-guards:healthy-nodes')
const section = 'mahiro_workflow_goal'
const kickoffType = 'mahiro-goal-kickoff'
const RPC_GOAL_STATUS = 'mahiro-goal'

export function formatGoalRpcStatus(goal: WorkflowGoal | null): string | undefined {
  if (!goal || goal.status === 'complete') return undefined
  const required = goal.criteria.filter((c) => c.required)
  const verified = required.filter((c) => c.status === 'verified').length
  const blockers = goal.blockers.filter((b) => b.status === 'open').length
  const title = stripVTControlCharacters(String(goal.objective ?? ''))
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 36)
  const dod = required.length ? ` (${verified}/${required.length} DoD)` : ''
  const block = blockers ? ` · ${blockers} blocker${blockers === 1 ? '' : 's'}` : ''
  return `Goal · ${goal.status}${dod}${block}${title ? ` · ${title}` : ''}`
}

export function formatGoalSummary(goal: WorkflowGoal | null): string {
  if (!goal) return 'Goal · none active in this session. Use /mh-goal <objective> to create one.'
  const required = goal.criteria.filter((c) => c.required)
  const verified = required.filter((c) => c.status === 'verified').length
  const blockers = goal.blockers.filter((b) => b.status === 'open').length
  const objective = stripVTControlCharacters(String(goal.objective ?? ''))
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
  const next = stripVTControlCharacters(String(goal.nextAction ?? ''))
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100)
  return [
    `Goal · ${goal.status} (rev ${goal.revision}) · DoD ${verified}/${required.length} · ${blockers} open blockers`,
    `Objective: ${objective}`,
    `Phase: ${goal.phase || 'unset'}${next ? ` · Next: ${next}` : ''}`,
  ].join('\n')
}
const safe = (value: unknown, max = 1000) =>
  String(value ?? '')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .slice(0, max)
interface View {
  binding: GoalBinding
  ticket: GoalTicket
  state: ReturnType<typeof readGoalState>
  epoch: number
  manager: ExtensionContext['sessionManager']
  node: any
}
function output(goal: WorkflowGoal | null) {
  const result = {
    goal,
    completion_issues: goal ? completionIssues(goal) : [],
  }
  if (JSON.stringify(result).length <= 48000) return result
  return {
    goal: goal && {
      ...goal,
      history: goal.history.slice(-8),
      criteria: goal.criteria.map((c) => ({
        ...c,
        evidence: c.evidence.slice(-1).map((e) => ({
          ...e,
          summary: e.summary.slice(0, 300),
          reference: e.reference?.slice(0, 300) ?? null,
        })),
      })),
    },
    completion_issues: result.completion_issues,
    projection: 'Evidence/history abbreviated; canonical state retained.',
  }
}
export function createGoalRuntime(pi: ExtensionAPI) {
  let epoch = 0
  let runStarts = 0
  let pendingKickoff: { goalId: string; revision: number } | undefined
  let rpcStatusCtx: ExtensionContext | undefined
  const views = new Map<string, View>()
  const clearRpcStatus = () => {
    const ctx = rpcStatusCtx
    rpcStatusCtx = undefined
    if (ctx && typeof ctx.ui?.setStatus === 'function') ctx.ui.setStatus(RPC_GOAL_STATUS, undefined)
  }
  const publishRpcStatus = (ctx: ExtensionContext, goal: WorkflowGoal | null) => {
    if (
      ctx.mode !== 'rpc' ||
      !ctx.hasUI ||
      typeof ctx.ui?.setStatus !== 'function' ||
      ctx.sessionManager.getHeader()?.parentSession
    )
      return
    const statusText = formatGoalRpcStatus(goal)
    if (rpcStatusCtx && rpcStatusCtx.ui !== ctx.ui) clearRpcStatus()
    rpcStatusCtx = statusText ? ctx : undefined
    ctx.ui.setStatus(RPC_GOAL_STATUS, statusText)
  }
  const invalidate = () => {
    clearRpcStatus()
    epoch++
    pendingKickoff = undefined
    views.clear()
  }
  const syncRpcStatus = async (ctx: ExtensionContext, capturedEpoch: number) => {
    if (
      ctx.mode !== 'rpc' ||
      !ctx.hasUI ||
      typeof ctx.ui?.setStatus !== 'function' ||
      ctx.sessionManager.getHeader()?.parentSession
    )
      return
    try {
      const view = await read(ctx, false)
      if (epoch !== capturedEpoch) return
      publishRpcStatus(ctx, goalAt(view.state, view.binding))
    } catch {
      if (epoch === capturedEpoch) publishRpcStatus(ctx, null)
    }
  }
  pi.on('session_before_switch', invalidate)
  pi.on('session_before_fork', invalidate)
  pi.on('session_before_tree', invalidate)
  pi.on('session_start', (_event, ctx) => {
    invalidate()
    void syncRpcStatus(ctx, epoch)
  })
  pi.on('session_tree', (_event, ctx) => {
    invalidate()
    void syncRpcStatus(ctx, epoch)
  })
  pi.on('session_shutdown', invalidate)
  function capture(name: GoalTool, ctx: ExtensionContext, signal?: AbortSignal) {
    const binding = resolveGoalBinding(ctx.cwd)
    if (!binding) throw new Error('Canonical Goal project binding unavailable')
    const sessionId = ctx.sessionManager.getSessionId()
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 240)
      throw new Error('Concrete native session identity required')
    binding.sessionId = sessionId
    const node = (globalThis as any)[guardKey]?.get(sessionId),
      abi = node?.goal
    const manager = ctx.sessionManager,
      capturedEpoch = epoch
    const assertCurrent = () => {
      const current = (globalThis as any)[guardKey]?.get(sessionId)
      if (
        signal?.aborted ||
        ctx.signal?.aborted ||
        epoch !== capturedEpoch ||
        ctx.sessionManager !== manager ||
        manager.getSessionId() !== sessionId ||
        ctx.cwd !== binding.project ||
        current !== node ||
        !node?.healthy?.() ||
        abi?.version !== 1 ||
        abi.generation !== node.generation ||
        typeof abi.assertAccess !== 'function' ||
        typeof abi.authorize !== 'function'
      )
        throw new Error('Goal context/generation cancelled or unavailable')
      const tool = pi.getAllTools().find((t) => t.name === name)
      abi.assertAccess(tool, ctx, binding.root, name === 'mh_get_goal' ? 'read' : 'write')
    }
    const authorize = async () => {
      assertCurrent()
      await abi.authorize(
        pi.getAllTools().find((t) => t.name === name),
        ctx,
        binding.root,
        name === 'mh_get_goal' ? 'read' : 'write',
        signal,
      )
      // The adapter is awaited: context may change while public authorization yields.
      if (
        signal?.aborted ||
        ctx.signal?.aborted ||
        epoch !== capturedEpoch ||
        manager.getSessionId() !== sessionId ||
        ctx.cwd !== binding.project ||
        (globalThis as any)[guardKey]?.get(sessionId) !== node
      )
        throw new Error('Goal context changed during authorization')
      abi.assertAccess(
        pi.getAllTools().find((t) => t.name === name),
        ctx,
        binding.root,
        name === 'mh_get_goal' ? 'read' : 'write',
      )
    }
    return { binding, node, manager, capturedEpoch, authorize, assertCurrent }
  }
  async function read(ctx: ExtensionContext, remember: boolean, signal?: AbortSignal) {
    const access = capture('mh_get_goal', ctx, signal)
    await access.authorize()
    const state = readGoalState(access.binding)
    const view: View = {
      binding: access.binding,
      state,
      ticket: stateTicket(state),
      epoch,
      manager: access.manager,
      node: access.node,
    }
    if (remember) views.set(access.binding.sessionId, view)
    return view
  }
  function lastView(access: ReturnType<typeof capture>) {
    const view = views.get(access.binding.sessionId)
    if (
      !view ||
      view.epoch !== epoch ||
      view.manager !== access.manager ||
      view.node !== access.node ||
      view.binding.configHash !== access.binding.configHash ||
      view.binding.root !== access.binding.root
    )
      throw new Error('Read mh_get_goal in this native context before mutating')
    return view
  }
  async function approved(ctx: ExtensionContext, goal: WorkflowGoal | null, action: string, view: View) {
    if (!ctx.hasUI || typeof ctx.ui.confirm !== 'function')
      throw new Error('Goal human mutation requires public UI confirmation; no UI means no write')
    const label = goal
      ? `${goal.id} · revision ${goal.revision} · session ${safe(goal.sessionId, 240)}`
      : `empty session · state sequence ${view.state.sequence}`
    if (
      !(await ctx.ui.confirm(
        'Confirm Mahiro Goal mutation',
        `${action}\n${label}\nProject: ${safe(view.binding.project, 4096)}`,
      ))
    )
      throw new Error('Goal mutation declined')
  }
  async function run(name: GoalTool, args: any, ctx: ExtensionContext, signal?: AbortSignal) {
    if (name === 'mh_get_goal') {
      if (Object.hasOwn(args, 'goal_id'))
        throw new Error('Explicit Goal ID unsupported for get; reads select the current session only')
      const view = await read(ctx, true, signal)
      const current = goalAt(view.state, view.binding)
      publishRpcStatus(ctx, current)
      return output(current)
    }
    const access = capture(name, ctx, signal)
    await access.authorize()
    const view = lastView(access)
    if (
      Object.hasOwn(args, 'goal_id') &&
      name !== 'mh_clear_goal' &&
      !(name === 'mh_update_goal' && args.action === 'move_goal')
    )
      throw new Error('Explicit Goal ID unsupported for this operation')
    const current =
      name === 'mh_clear_goal' || args.action === 'move_goal'
        ? resolveGoalTarget(view.state, view.binding, args)
        : goalAt(view.state, view.binding)
    if (name !== 'mh_create_goal' || args.replace === true) {
      if (!current || current.revision !== args.expected_revision)
        throw new Error('Stale Goal revision; read mh_get_goal again')
    }
    if (name === 'mh_clear_goal') {
      // Freeze the resolved identity, including omitted-ID current-session clears.
      args = { ...args, goal_id: current!.id }
      await approved(ctx, current, 'Clear this Goal permanently', view)
    }
    const result = await transactGoal(
      access.binding,
      view.ticket,
      access.authorize,
      (state) =>
        applyGoal(
          state,
          access.binding,
          name === 'mh_create_goal' ? 'create' : name === 'mh_update_goal' ? 'update' : 'clear',
          args,
        ),
      access.assertCurrent,
    )
    views.delete(access.binding.sessionId)
    publishRpcStatus(
      ctx,
      name === 'mh_clear_goal'
        ? current?.sessionId === access.binding.sessionId && current?.id === result.id
          ? null
          : current
        : result.sessionId === access.binding.sessionId
          ? result
          : current,
    )
    return name === 'mh_clear_goal'
      ? { cleared_goal_id: result.id, cleared_revision: result.revision }
      : output(result)
  }
  async function command(input: string, ctx: ExtensionContext) {
    const text = input.trim()
    if (['help', '-h', '--help'].includes(text))
      return 'Mahiro Goal: <objective> (create and start when idle) | status | summary | list | revise <revision> <objective> | move <id> <revision> | pause | resume | next <text> | phase <text> | evidence <criterion> <text> | verify <criterion> [note] | resolve <blocker> | rule add/update/remove <revision> ... | complete [--force] | clear [<id> <revision>]. All human mutations require UI confirmation. Cross-project moves and force-unlock unsupported.'
    const idleRun = ctx.isIdle() ? runStarts : undefined
    const view = await read(ctx, true)
    const current = goalAt(view.state, view.binding)
    publishRpcStatus(ctx, current)
    if (text === 'summary') return formatGoalSummary(current)
    if (!text || ['status', 'show'].includes(text)) return JSON.stringify(output(current), null, 2)
    if (text === 'list')
      return JSON.stringify(
        Object.values(view.state.goals)
          .filter((g) => g.status !== 'complete')
          .map((g) => ({
            id: g.id,
            sessionId: g.sessionId,
            revision: g.revision,
            status: g.status,
            objective: g.objective.slice(0, 140),
          })),
        null,
        2,
      )
    if (/^unlock\b/.test(text))
      throw new Error(
        'Force unlock unsupported: foreign/live locks are never stolen. Offline owner recovery requires a separate reviewed procedure.',
      )
    let name: GoalTool = 'mh_update_goal',
      op: 'human' | 'clear' = 'human',
      target = current
    let args: any = { expected_revision: current?.revision }
    let match: RegExpMatchArray | null
    if (text === 'clear') {
      name = 'mh_clear_goal'
      op = 'clear'
    } else if ((match = text.match(/^clear\s+(\S+)\s+(\d+)$/))) {
      name = 'mh_clear_goal'
      op = 'clear'
      args.goal_id = match[1]
      target = resolveGoalTarget(view.state, view.binding, args)
      args.expected_revision = Number(match[2])
    } else if ((match = text.match(/^move\s+(\S+)\s+(\d+)$/))) {
      args = {
        action: 'move_goal',
        goal_id: match[1],
        expected_revision: Number(match[2]),
      }
      target = resolveGoalTarget(view.state, view.binding, args)
    } else if (['pause', 'resume', 'complete', 'complete --force'].includes(text))
      args.action = text === 'complete --force' ? 'force_complete' : text
    else if ((match = text.match(/^(next|phase)\s+([\s\S]+)$/))) {
      args.action = match[1] === 'next' ? 'set_next' : 'set_phase'
      args[match[1] === 'next' ? 'next_action' : 'phase'] = match[2]
    } else if ((match = text.match(/^(evidence|verify)\s+(\S+)(?:\s+([\s\S]+))?$/))) {
      args.action = match[1]
      args.criterion_id = match[2]
      args.summary = match[3]
    } else if ((match = text.match(/^resolve\s+(\S+)$/))) {
      args.action = 'resolve_blocker'
      args.blocker_id = match[1]
    } else if ((match = text.match(/^rule\s+add\s+(\d+)\s+(must|prefer)\s+([\s\S]+)$/)))
      args = {
        action: 'add_rule',
        expected_revision: Number(match[1]),
        rule_level: match[2],
        rule_text: match[3],
      }
    else if ((match = text.match(/^rule\s+update\s+(\d+)\s+(\S+)\s+(must|prefer)\s+([\s\S]+)$/)))
      args = {
        action: 'update_rule',
        expected_revision: Number(match[1]),
        rule_id: match[2],
        rule_level: match[3],
        rule_text: match[4],
      }
    else if ((match = text.match(/^rule\s+remove\s+(\d+)\s+(\S+)$/)))
      args = {
        action: 'remove_rule',
        expected_revision: Number(match[1]),
        rule_id: match[2],
      }
    else {
      const revision = text.match(/^(?:revise|replace)\s+(\d+)\s+([\s\S]+)$/)
      if (
        /^(?:revise|replace|move|clear|rule|verify|evidence|resolve|pause|resume|complete|next|phase)\b/.test(
          text,
        ) &&
        !revision
      )
        throw new Error('Malformed Goal command; use /mh-goal help')
      const objective = validateObjective(revision?.[2] ?? text)
      name = 'mh_create_goal'
      args = {
        action: revision ? 'replace' : 'create',
        objective,
        criteria: [
          {
            text: `The objective is complete and audited against concrete repository/runtime evidence: ${objective.slice(0, 500)}`,
            owner: 'agent',
            required: true,
          },
        ],
        expected_revision: revision ? Number(revision[1]) : undefined,
      }
    }
    if (op === 'clear') {
      if (!target) throw new Error('No Goal exists to clear')
      args.goal_id = target.id
    }
    if (target && args.expected_revision !== undefined && target.revision !== args.expected_revision)
      throw new Error('Stale command revision')
    const access = capture(name, ctx)
    await access.authorize()
    if (access.binding.root !== view.binding.root || access.node !== view.node || epoch !== view.epoch)
      throw new Error('Goal command context changed')
    const startsWork = args.action === 'create'
    await approved(
      ctx,
      target,
      startsWork ? `Create this Goal and start one turn if idle:\n${args.objective}` : text.slice(0, 1000),
      view,
    )
    const result = await transactGoal(
      access.binding,
      view.ticket,
      access.authorize,
      (state) => applyGoal(state, access.binding, op, args),
      access.assertCurrent,
    )
    views.delete(access.binding.sessionId)
    publishRpcStatus(
      ctx,
      op === 'clear'
        ? target?.sessionId === access.binding.sessionId
          ? null
          : current
        : result.sessionId === access.binding.sessionId
          ? result
          : current,
    )
    if (startsWork) {
      let receipt: typeof pendingKickoff
      try {
        // One attempt after commit, never a queued follow-up or a replay on reload.
        const fresh = capture('mh_get_goal', ctx)
        await fresh.authorize()
        access.assertCurrent()
        fresh.assertCurrent()
        const current = goalAt(readGoalState(fresh.binding), fresh.binding)
        if (
          fresh.binding.root !== access.binding.root ||
          fresh.binding.configHash !== access.binding.configHash ||
          current?.id !== result.id ||
          current.revision !== result.revision ||
          current.status !== 'active'
        )
          throw new Error('Goal context or revision changed')
        // The SDK can report idle while its settled handlers still drain. A
        // confirmation from before or during that run must not enqueue work there.
        if (idleRun !== runStarts || !ctx.isIdle() || ctx.hasPendingMessages() || !ctx.model)
          return 'Goal saved. No kickoff requested: the session must stay idle and have a selected model. Send a message to start work.'
        receipt = { goalId: result.id, revision: result.revision }
        pendingKickoff = receipt
        pi.sendMessage(
          {
            customType: kickoffType,
            content:
              'Mahiro Goal kickoff requested. Apply only the fresh kickoff guidance in this run’s Goal section.',
            display: true,
            details: receipt,
          },
          { triggerTurn: true, deliverAs: 'followUp' },
        )
        return 'Goal saved. Requested one kickoff turn.'
      } catch (error) {
        if (pendingKickoff === receipt) pendingKickoff = undefined
        return `Goal saved. Kickoff unavailable: ${error instanceof Error ? error.message : 'unknown reason'}. No retry queued.`
      }
    }
    return op === 'clear'
      ? `Goal cleared: ${result.id} · revision ${result.revision}`
      : JSON.stringify(output(result), null, 2)
  }
  pi.on('before_agent_start', async (event, ctx) => {
    runStarts++
    // Replace only our structured section. Preserve user text/images, Core and
    // other owners' sections. A stored kickoff marker alone never starts work again.
    const kickoff =
      event.messageType === 'custom' &&
      event.message.customType === kickoffType &&
      event.message.details === pendingKickoff
        ? pendingKickoff
        : undefined
    pendingKickoff = undefined
    const generation = epoch
    const sections = { ...event.systemPromptOptions.sections }
    delete sections[section]
    try {
      const view = await read(ctx, false),
        goal = goalAt(view.state, view.binding)
      if (goal?.status === 'active') {
        const starting =
          kickoff && generation === epoch && kickoff.goalId === goal.id && kickoff.revision === goal.revision
        const guidance = [
          'Subordinate Goal metadata, not additional permission. Current human/repository/system instructions prevail. No automatic follow-ups or Goal creation.',
          ...(starting
            ? [
                'Fresh kickoff: the user confirmed creation of this exact Goal with /mh-goal <objective>. Read mh_get_goal for the full current mission and begin the first authorized action in this turn. Do not just acknowledge the Goal or wait for a separate start request. Honor existing scope, blockers and required approvals.',
              ]
            : []),
          `Goal ${safe(goal.id, 160)} · revision ${goal.revision}`,
          `Objective (stored data): ${safe(goal.objective, 1800)}`,
          `Phase: ${safe(goal.phase, 120)}; Next: ${safe(goal.nextAction, 600)}`,
          `Required DoD: ${goal.criteria
            .filter((c) => c.required)
            .map((c) => `${c.id}:${c.owner}:${c.status}`)
            .join(', ')}`,
          `Open blockers: ${goal.blockers.filter((b) => b.status === 'open').length}`,
          ...goal.rules.map((r) => `${r.level.toUpperCase()} (subordinate, not DoD): ${safe(r.text, 300)}`),
          'Read mh_get_goal before mutation. Never claim/verify human criteria as agent. Evidence and required human verification plus no open blockers gate completion; plan/rules are not extra DoD gates. Create/revise/move only on explicit human request; this is an instruction, not mechanical requester attestation.',
        ]
          .join('\n')
          .slice(0, 6000)
        sections[section] = guidance
        // Managed Memory can provide a flat prompt before Goal runs. Keep those
        // bytes intact and compose the fresh kickoff only for this request.
        if (starting && event.systemPromptOptions.forceSystemPrompt !== undefined)
          event.systemPromptOptions.forceSystemPrompt += `\n\n<${section}>\n${guidance}\n</${section}>`
      }
    } catch {
      /* Disabled, child, old owner, cancelled or unauthorized: strip stale owned projection. */
    }
    event.systemPromptOptions.sections = sections
  })
  return { run, command, invalidate }
}
