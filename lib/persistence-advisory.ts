import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { KernelRegistry } from './kernel/types.ts'
import { nodes } from './kernel/registry.mjs'

export const PERSISTENCE_ADVISORY_SECTION = 'mahiro_persistence_advisory'
const GPT_VERSION_PATTERN = /(?:^|[/.])gpt-(\d+)(?:\.(\d+))?(?:$|[-.@:])/i

/** Match GPT-6.1+ model IDs across direct and gateway-prefixed forms. */
export function isGpt61PlusModel(model: { provider?: string; id?: string } | undefined): boolean {
  if (!model || typeof model.id !== 'string') return false
  const match = GPT_VERSION_PATTERN.exec(model.id.trim())
  if (!match) return false
  const major = Number(match[1])
  const minor = match[2] ? Number(match[2]) : 0
  return major > 6 || (major === 6 && minor >= 1)
}

/** Resolve explicit flag/env model overrides; null selects default GPT-6.1+ matching. */
export function resolvePersistenceModels(
  flagValue?: unknown,
  envValue = process.env.MAHIRO_PI_PERSISTENCE_MODELS,
): Set<string> | null {
  const raw =
    typeof flagValue === 'string' && flagValue.trim()
      ? flagValue
      : typeof envValue === 'string' && envValue.trim()
        ? envValue
        : ''
  if (!raw) return null
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && entry.length <= 120 && !/[\s\x00-\x1f\x7f]/.test(entry))
    .slice(0, 16)
  return entries.length ? new Set(entries) : null
}

/** Check whether a model qualifies via an explicit override set or default GPT-6.1+ matching. */
export function isPersistenceModelEligible(
  model: { provider?: string; id?: string } | undefined,
  overrideModels: ReadonlySet<string> | null,
): boolean {
  if (!model || typeof model.id !== 'string') return false
  if (overrideModels !== null) {
    return overrideModels.has(`${model.provider}/${model.id}`) || overrideModels.has(model.id)
  }
  return isGpt61PlusModel(model)
}

export const PERSISTENCE_ADVISORY_GUIDANCE = [
  'Persistence advisory (subordinate guidance, not a new human request or permission):',
  'For a clear actionable request, do the requested work within its approved scope rather than merely promising to start, recommending that same work, or asking again for permission already granted. Carry authorized investigation, implementation and verification through to a checked result.',
  'Assess the actual action and evidence, not a hypothetical worst case or a cautious-sounding label. If a concern is uncertain, use available non-destructive, in-scope inspection or checks to resolve it and continue where safe; do not treat uncertainty alone as a proven blocker or invent an approval gate. When the user explicitly accepts a stated tradeoff (such as downtime) or tells you to stop rehearsing and execute now, treat that as the binding risk boundary: clear or update temporary holds, guards, or scripts you created when needed to finish rather than blocking on your own earlier caution. Do not infer permission from lack of evidence or bypass a required safety boundary.',
  'An intermediate checkpoint is progress, not completion. After a scan, plan, partial edit or test, continue the remaining already-authorized steps when feasible; a progress update need not become a final handoff. Once the cause and authorized action are clear, execute directly rather than spawning extra rehearsals or handing back status-only reports; for a defect report inside an active scope without a read-only limit, fix a clear, safe, in-scope root cause instead of stopping after diagnosis. Do not manufacture extra work once the request is satisfied.',
  'Questions remain questions: answer explanations, advice and casual conversation without treating them as authorization to implement. Respect explicit research-only, plan-only, no-edit and verification limits.',
  'Stop for a human stop/pause, safety or permission boundary, actual blocker, changed scope or required approval. Ask a focused question when a consequential uncertainty changes the next action and cannot be resolved safely within scope; do not guess through a blocker or repeatedly retry the same failure.',
  'Report the outcome, work done and limitations or risks that matter to the decision. State partial completion, blockers, important boundaries and actual side effects honestly; do not claim unrun checks or human acceptance. Do not list unrelated things not done unless asked or necessary for understanding.',
  "For a local behavior fix, match the existing owner's shape. Do not add a new invariant, identity gate, or test matrix unless a current contract or a failing check requires it. If that new rule would block the change or contradict a repository rule, drop that new rule. Use one focused check for the behavior you changed. Do not copy a fence into a neighboring path, such as a render path, to prove caution. Protected repository fences stay in force.",
  'Start from the behavior that already works and the real case it must support. Drop a new check that rejects a normal lifecycle, such as a restored session or a replaced process. A passing fixture that only matches a new assumption does not prove that case. Do not repeat whole-collection work on every render row, or treat a load check, a unit test, or an expectation as a live render. Before handoff, name the visible behavior that is still unverified. Do not drop a requested user-facing control because an internal label calls it a sub-feature.',
  'Current human, system and repository instructions and protected child/worker boundaries prevail. This grants no scope expansion, Goal creation, commit, push, publish, installation, profile change or automatic continuation. Never bypass permissions to finish.',
].join('\n')

/** Register before prompt-replacing memory and session-step owners in the existing bootstrap. */
export function registerPersistenceAdvisory(pi: ExtensionAPI) {
  pi.registerFlag('mahiro-persistence-disable', {
    type: 'boolean',
    default: false,
    description: 'Disable the primary-session persistence advisory for GPT-6.1+ models',
  })
  pi.registerFlag('mahiro-persistence-models', {
    type: 'string',
    default: '',
    description:
      'Override default GPT-6.1+ matching with comma-separated provider/model IDs (or model IDs) for primary-session persistence advisory',
  })
  pi.on('before_agent_start', (event, ctx) => {
    const sections = event.systemPromptOptions.sections
    // Own only this section; run-local SDK options are rebuilt on each prompt.
    delete sections[PERSISTENCE_ADVISORY_SECTION]
    const node = (nodes as KernelRegistry).get(ctx.sessionManager.getSessionId())
    const overrideModels = resolvePersistenceModels(pi.getFlag('mahiro-persistence-models'))
    const modelEligible = isPersistenceModelEligible(ctx.model, overrideModels)
    if (
      pi.getFlag('mahiro-persistence-disable') === true ||
      event.messageType !== 'user' ||
      !modelEligible ||
      !node?.isPrimarySession(ctx) ||
      /<active_agent\s+name=/.test(event.systemPrompt) ||
      event.systemPrompt.includes("You maintain the primary companion's private managed knowledge") ||
      event.systemPrompt.includes('Managed memory worker unavailable.') ||
      event.systemPromptOptions.forceSystemPrompt !== undefined
    )
      return
    sections[PERSISTENCE_ADVISORY_SECTION] = PERSISTENCE_ADVISORY_GUIDANCE
  })
}
