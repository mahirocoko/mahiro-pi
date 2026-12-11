import { stripVTControlCharacters } from 'node:util'
import type { CapacityDoctorBlockerName, CapacityNamespaceName } from './engine/protocol.ts'

const ALLOWED_CAPACITY_NAMESPACE_MAP: Record<CapacityNamespaceName, true> = {
  journal: true,
  legacyViews: true,
  drafts: true,
  episodes: true,
  overflowDrafts: true,
  overflowSlots: true,
}
const ALLOWED_CAPACITY_DOCTOR_BLOCKER_MAP: Record<CapacityDoctorBlockerName, true> = {
  ...ALLOWED_CAPACITY_NAMESPACE_MAP,
  retainedViews: true,
}
const ALLOWED_CAPACITY_NAMESPACES = Object.keys(ALLOWED_CAPACITY_NAMESPACE_MAP) as CapacityNamespaceName[]

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

function clean(value: unknown, maxLen = 160): string {
  const normalized = stripVTControlCharacters(String(value))
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (normalized.length <= maxLen) return normalized
  return `${normalized.slice(0, Math.max(0, maxLen - 1))}…`
}

export function formatMemoryConflicts(result: Record<string, unknown>): string {
  if (Array.isArray(result.conflicts) || result.total === 0) {
    const conflicts: unknown[] = Array.isArray(result.conflicts) ? result.conflicts : []
    if (!conflicts.length) return 'No retained memory conflicts in this project.'
    const omitted = typeof result.total === 'number' ? result.total - conflicts.length : 0
    return [
      'Retained memory proposals (not committed):',
      ...conflicts.map((entry) => `  ${clean(record(entry)?.id, 36)}`),
      ...(omitted > 0 ? [`  ${omitted} more not shown`] : []),
      'Run /mh-memory conflicts <id> for the affected files and their current merge status.',
    ].join('\n')
  }
  const heading = `Retained memory proposal ${clean(result.id, 36)} (not committed)`
  if (!Array.isArray(result.changes)) {
    const files: unknown[] = Array.isArray(result.files) ? result.files : []
    return [
      heading,
      'This legacy proposal does not report the exact conflict.',
      ...files.slice(0, 12).map((path) => `  ${clean(path, 240)}`),
    ].join('\n')
  }
  const changes: unknown[] = result.changes
  const reasons: Record<string, string> = {
    'committed-file-changed': 'committed content or source links changed since the draft started',
    'no-current-overlap': 'no overlap with current memory',
    'already-current': 'already matches current memory',
  }
  return [
    heading,
    ...changes.slice(0, 12).map((entry) => {
      const change = record(entry)
      const reason =
        typeof change?.reason === 'string' && Object.hasOwn(reasons, change.reason)
          ? reasons[change.reason]
          : 'reason unavailable'
      return `  ${clean(change?.path, 240)} — ${reason}`
    }),
    ...(changes.length > 12 ? [`  ${changes.length - 12} more in agent_memory_manage conflicts`] : []),
    ...(typeof result.hiddenChanges === 'number' && result.hiddenChanges > 0
      ? [`  ${result.hiddenChanges} change(s) hidden by forgetting`]
      : []),
    'Review proposed text against current memory before reapplying. Nothing was merged or discarded.',
  ].join('\n')
}

function shortHash(value: unknown): string {
  const text = clean(value, 64)
  return /^[0-9a-f]{12,}$/i.test(text) ? text.slice(0, 8) : clean(text, 32)
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return 'unknown'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kib = bytes / 1024
  return bytes % 1024 === 0 ? `${kib} KiB` : `${kib.toFixed(1)} KiB`
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0ms'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const totalSeconds = Math.round(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}m ${seconds}s`
}

function row(label: string, value: string): string {
  return `  ${label.padEnd(11)} ${value}`
}

function summarizeFiles(files: unknown[]): string {
  const counts = {
    'core/index': 0,
    system: 0,
    projects: 0,
    reference: 0,
    procedures: 0,
    archives: 0,
    other: 0,
  }
  let total = 0
  for (const entry of files) {
    if (typeof entry !== 'string' || !entry) continue
    total++
    if (entry === 'Core.md' || entry === 'index.md') counts['core/index']++
    else if (entry.startsWith('system/')) counts.system++
    else if (entry.startsWith('projects/')) counts.projects++
    else if (entry.startsWith('reference/')) counts.reference++
    else if (entry.startsWith('procedures/')) counts.procedures++
    else if (entry.startsWith('archives/')) counts.archives++
    else counts.other++
  }
  if (total === 0) return '0 committed'
  const breakdown = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([tier, count]) => `${tier} ${count}`)
    .join(' · ')
  return `${total} committed (${breakdown})`
}

function formatLatestAttempt(attempt: Record<string, unknown>): string {
  const outcome =
    typeof attempt.outcome === 'string' && attempt.outcome.trim() ? clean(attempt.outcome, 32) : 'unknown'
  const meta: string[] = []
  const nativeStatus =
    typeof attempt.nativeStatus === 'string' && attempt.nativeStatus.trim()
      ? clean(attempt.nativeStatus, 32)
      : undefined
  if (nativeStatus && nativeStatus !== 'unknown' && nativeStatus !== outcome) meta.push(nativeStatus)
  const timing = record(attempt.timing)
  if (
    timing &&
    typeof timing.elapsedMs === 'number' &&
    Number.isFinite(timing.elapsedMs) &&
    timing.elapsedMs >= 0
  )
    meta.push(formatDuration(timing.elapsedMs))
  const progress = record(attempt.progress)
  if (
    progress &&
    typeof progress.toolUses === 'number' &&
    Number.isSafeInteger(progress.toolUses) &&
    progress.toolUses >= 0
  )
    meta.push(`${progress.toolUses} tool ${progress.toolUses === 1 ? 'use' : 'uses'}`)
  const turnBudget = record(progress?.turnBudget)
  if (turnBudget && typeof turnBudget.used === 'number') {
    if (typeof turnBudget.maxTurns === 'number') meta.push(`${turnBudget.used}/${turnBudget.maxTurns} turns`)
    else meta.push(`${turnBudget.used} turns`)
  }
  const backlog = record(attempt.backlog)
  const episodes =
    typeof attempt.selectedEpisodeCount === 'number'
      ? attempt.selectedEpisodeCount
      : typeof backlog?.selectedLowerBound === 'number'
        ? backlog.selectedLowerBound
        : undefined
  if (typeof episodes === 'number' && episodes > 0)
    meta.push(`${episodes} ${episodes === 1 ? 'episode' : 'episodes'}`)
  return meta.length ? `${outcome} (${meta.join(' · ')})` : outcome
}

/**
 * Formats managed memory diagnostic state into a plain-Unicode human-readable report
 * compatible with both Pi TUI notifications and T3 Code RPC plain-text notices.
 */
export function formatMemoryStatus(diag: Record<string, unknown>): string {
  const readiness =
    typeof diag.readiness === 'string' && diag.readiness.trim() ? diag.readiness.trim() : 'Unavailable'
  const badge =
    readiness === 'Ready'
      ? '● Ready'
      : readiness === 'Needs setup'
        ? '▲ Needs setup'
        : readiness === 'Denied'
          ? '✕ Denied'
          : `○ ${clean(readiness, 32) || 'Unavailable'}`

  const engineObj = record(diag.engine)
  const abiNum =
    typeof diag.engineABI === 'number'
      ? diag.engineABI
      : typeof engineObj?.abi === 'number'
        ? engineObj.abi
        : undefined
  const mode =
    typeof engineObj?.mode === 'string' && engineObj.mode.trim() ? clean(engineObj.mode, 32) : undefined
  const engineTag = abiNum !== undefined ? `ABI${abiNum}${mode ? ` (${mode})` : ''}` : mode ? mode : undefined

  const lines: string[] = [
    `Managed Memory · ${badge}${engineTag ? ` · ${engineTag}` : ''}`,
    '──────────────────────────────────────────────',
  ]

  if (typeof diag.project === 'string' && diag.project.trim())
    lines.push(row('Project', clean(diag.project, 64)))

  const storage =
    typeof diag.storage === 'string' && diag.storage.trim() ? clean(diag.storage, 32) : undefined
  const publication =
    typeof diag.publication === 'string' && diag.publication.trim() ? clean(diag.publication, 48) : undefined
  const storageReason =
    typeof diag.storageReason === 'string' && diag.storageReason.trim()
      ? clean(diag.storageReason, 32)
      : undefined
  const storageFailureStage =
    typeof diag.storageFailureStage === 'string' && diag.storageFailureStage.trim()
      ? clean(diag.storageFailureStage, 48)
      : undefined

  if (storage) {
    const storageParts = [storage]
    if (publication && (storage === 'authorized' || publication !== 'unknown')) storageParts.push(publication)
    if (storage === 'unavailable' && storageReason)
      storageParts.push(`reason: ${storageReason}${storageFailureStage ? ` (${storageFailureStage})` : ''}`)
    lines.push(row('Storage', storageParts.join(' · ')))
  }

  const revision =
    typeof diag.revision === 'string' && diag.revision.trim() ? shortHash(diag.revision) : undefined
  const configHash =
    typeof diag.configHash === 'string' && diag.configHash.trim() ? shortHash(diag.configHash) : undefined
  if (revision || configHash) {
    const revParts = [revision, configHash ? `config ${configHash}` : undefined].filter(
      (part): part is string => Boolean(part),
    )
    lines.push(row('Revision', revParts.join(' · ')))
  }

  if (Array.isArray(diag.files)) lines.push(row('Files', summarizeFiles(diag.files)))

  if (typeof diag.draft === 'string' && diag.draft.trim() && diag.draft.trim() !== 'none')
    lines.push(row('Draft', clean(diag.draft, 32)))

  if (typeof diag.views === 'number' || typeof diag.episodes === 'number') {
    const queueParts: string[] = []
    if (typeof diag.views === 'number') queueParts.push(`views ${diag.views}`)
    if (typeof diag.episodes === 'number') queueParts.push(`episodes ${diag.episodes}`)
    if (queueParts.length) lines.push(row('Queue', queueParts.join(' · ')))
  }

  lines.push('', 'Reflection')

  const trigger =
    typeof diag.reflectionTrigger === 'string' && diag.reflectionTrigger.trim()
      ? clean(diag.reflectionTrigger, 32)
      : undefined
  const stepCount = typeof diag.reflectionStepCount === 'number' ? diag.reflectionStepCount : 25
  if (diag.automatic === true) {
    const effectiveTrigger = trigger ?? (storage === 'authorized' ? 'step-count' : undefined)
    const triggerText =
      effectiveTrigger === 'step-count' ? `step-count (every ${stepCount} turns)` : effectiveTrigger
    lines.push(row('Policy', triggerText ? `automatic on · ${triggerText}` : 'automatic on'))
  } else if (diag.automatic === false) {
    lines.push(
      row('Policy', trigger && trigger !== 'off' ? `automatic off · trigger ${trigger}` : 'automatic off'),
    )
  } else {
    lines.push(row('Policy', 'unknown'))
  }

  const routeObj = record(diag.route)
  if (routeObj && typeof routeObj.model === 'string' && routeObj.model.trim()) {
    const thinking =
      typeof routeObj.thinking === 'string' && routeObj.thinking.trim()
        ? clean(routeObj.thinking, 24)
        : undefined
    lines.push(row('Route', `${clean(routeObj.model, 80)}${thinking ? ` · thinking ${thinking}` : ''}`))
  } else if (diag.route === null) {
    lines.push(row('Route', 'unavailable'))
  }

  const workerPart =
    typeof diag.worker === 'string' && diag.worker.trim() ? clean(diag.worker, 32) : undefined
  const activationPart =
    typeof diag.contextActivation === 'string' && diag.contextActivation.trim()
      ? `activates ${clean(diag.contextActivation, 48)}`
      : undefined
  const workerParts = [workerPart, activationPart].filter((part): part is string => Boolean(part))
  if (workerParts.length) lines.push(row('Worker', workerParts.join(' · ')))

  const attempt = record(diag.latestAttempt)
  if (attempt) lines.push(row('Last run', formatLatestAttempt(attempt)))
  else if (diag.latestAttempt === null && storage === 'authorized') lines.push(row('Last run', 'none'))
  else if (diag.latestAttempt === 'unknown') lines.push(row('Last run', 'unknown'))

  const attention: string[] = []
  const isLegacyAbi1 = abiNum === 1 || mode === 'legacy' || diag.deprecated === true
  if (isLegacyAbi1) attention.push('  ! ABI1 (legacy) is deprecated and frozen; migrate to ABI2.')

  if (typeof diag.publicationBlocker === 'string' && diag.publicationBlocker.trim())
    attention.push(`  ! Publication blocked: ${clean(diag.publicationBlocker, 64)}`)

  if (Array.isArray(diag.pendingOperations) && diag.pendingOperations.length > 0) {
    const items = diag.pendingOperations.slice(0, 4).map((entry) => {
      const op = record(entry)
      const stage = typeof op?.stage === 'string' && op.stage.trim() ? clean(op.stage, 32) : 'unknown'
      const id = typeof op?.id === 'string' && op.id.trim() ? shortHash(op.id) : 'unknown'
      return `${stage}:${id}`
    })
    const extra = diag.pendingOperations.length - items.length
    attention.push(
      `  ! Pending operations: ${diag.pendingOperations.length} (${items.join(', ')}${extra > 0 ? ` +${extra} more` : ''})`,
    )
  }

  const policyOp = record(diag.policyOperation)
  if (
    policyOp &&
    ((typeof policyOp.state === 'string' && policyOp.state.trim() && policyOp.state.trim() !== 'idle') ||
      policyOp.lockRetained === true)
  ) {
    const state =
      typeof policyOp.state === 'string' && policyOp.state.trim() ? clean(policyOp.state, 48) : 'unknown'
    const lockTag = policyOp.lockRetained === true ? ' (lock retained)' : ''
    const target =
      typeof policyOp.target === 'string' && policyOp.target.trim() ? ` · ${clean(policyOp.target, 48)}` : ''
    const next =
      typeof policyOp.next === 'string' && policyOp.next.trim() && policyOp.next.trim() !== 'none'
        ? ` → ${clean(policyOp.next, 64)}`
        : ''
    attention.push(`  ! Policy lock: ${state}${lockTag}${target}${next}`)
  }

  if (typeof diag.savedProposal === 'string' && diag.savedProposal.length > 0 && diag.committed === false)
    attention.push('  ! Saved proposal retained (uncommitted)')

  if (diag.healthy === false) attention.push('  ! Memory budget exceeded')

  const conflictCount = Array.isArray(diag.conflict)
    ? diag.conflict.length
    : Array.isArray(diag.conflicts)
      ? diag.conflicts.length
      : typeof diag.conflicts === 'number'
        ? diag.conflicts
        : 0
  if (conflictCount > 0) attention.push(`  ! Retained conflicts: ${conflictCount}`)

  if (typeof diag.lastError === 'string' && diag.lastError.trim())
    attention.push(`  ! Last error: ${clean(diag.lastError, 160)}`)

  if (Array.isArray(diag.causes) && diag.causes.length > 0) {
    for (const entry of diag.causes) {
      const causeObj = record(entry)
      if (!causeObj) continue
      const state =
        typeof causeObj.state === 'string' && causeObj.state.trim() ? clean(causeObj.state, 24) : 'unknown'
      const cause =
        typeof causeObj.cause === 'string' && causeObj.cause.trim() ? clean(causeObj.cause, 80) : 'unknown'
      attention.push(`  ! [${state}] ${cause}`)
      if (typeof causeObj.next === 'string' && causeObj.next.trim())
        attention.push(`    Next: ${clean(causeObj.next, 240)}`)
    }
  }

  const sc = record(diag.storageCapacity)
  if (sc) {
    const classification =
      typeof sc.classification === 'string' && sc.classification.trim()
        ? clean(sc.classification, 64)
        : 'unknown'
    const association =
      typeof sc.association === 'string' && sc.association.trim() ? clean(sc.association, 48) : undefined
    attention.push(`  ! Capacity: ${classification}${association ? ` (${association})` : ''}`)

    const blockers = record(sc.blockers)
    if (blockers) {
      const blockedParts: string[] = []
      for (const kind of ['status', 'doctor', 'admission'] as const) {
        const list = blockers[kind]
        if (!Array.isArray(list)) continue
        const allowMap =
          kind === 'doctor' ? ALLOWED_CAPACITY_DOCTOR_BLOCKER_MAP : ALLOWED_CAPACITY_NAMESPACE_MAP
        const safeNames = list.filter(
          (item): item is string => typeof item === 'string' && Object.hasOwn(allowMap, item),
        )
        if (safeNames.length > 0) blockedParts.push(`${kind}: ${safeNames.join(', ')}`)
      }
      if (blockedParts.length > 0) attention.push(`    Blocked: ${blockedParts.join(' · ')}`)
    }

    const namespaces = record(sc.namespaces)
    if (namespaces) {
      for (const ns of ALLOWED_CAPACITY_NAMESPACES) {
        const nsObj = record(namespaces[ns])
        if (!nsObj) continue
        const entries =
          typeof nsObj.entries === 'number' && Number.isFinite(nsObj.entries) ? nsObj.entries : 0
        const statusVal = typeof nsObj.status === 'string' ? nsObj.status : undefined
        const doctorVal = typeof nsObj.doctor === 'string' ? nsObj.doctor : undefined
        const admissionVal = typeof nsObj.admission === 'string' ? nsObj.admission : undefined
        if (entries > 0 || statusVal === 'blocked' || admissionVal === 'blocked' || doctorVal === 'blocked') {
          const flags = [
            statusVal && statusVal !== 'not-applicable' ? `status ${clean(statusVal, 24)}` : undefined,
            admissionVal && admissionVal !== 'not-applicable'
              ? `admission ${clean(admissionVal, 24)}`
              : undefined,
            doctorVal && doctorVal !== 'not-applicable' ? `doctor ${clean(doctorVal, 24)}` : undefined,
          ]
            .filter((flag): flag is string => Boolean(flag))
            .join(', ')
          const plus = nsObj.exact === false ? '+' : ''
          attention.push(`    ${ns}: ${entries}${plus} entries${flags ? ` (${flags})` : ''}`)
        }
      }
    }
    const derived = record(sc.derived)
    const retainedViews = record(derived?.retainedViews)
    if (retainedViews && retainedViews.doctor === 'blocked') {
      const matching =
        typeof retainedViews.matching === 'number' && Number.isFinite(retainedViews.matching)
          ? retainedViews.matching
          : 0
      const plus = retainedViews.exact === false ? '+' : ''
      attention.push(`    retainedViews: ${matching}${plus} matching (doctor blocked)`)
    }
  }

  const br = record(diag.budgetRecovery)
  if (br) {
    const configuredHealth =
      typeof br.configuredHealth === 'string' && br.configuredHealth.trim()
        ? clean(br.configuredHealth, 32)
        : 'unknown'
    const cb = record(br.configuredBudget)
    const core = typeof cb?.coreBytes === 'number' ? formatBytes(cb.coreBytes) : 'unknown'
    const index = typeof cb?.indexBytes === 'number' ? formatBytes(cb.indexBytes) : 'unknown'
    const file = typeof cb?.fileBytes === 'number' ? formatBytes(cb.fileBytes) : 'unknown'
    const total = typeof cb?.totalBytes === 'number' ? formatBytes(cb.totalBytes) : 'unknown'
    attention.push(
      `  ! Budget recovery (${configuredHealth}): core ${core} · index ${index} · file ${file} · total ${total}`,
    )

    const brExtras: string[] = []
    if (Array.isArray(br.pendingOperations) && br.pendingOperations.length > 0)
      brExtras.push(`pending operations: ${br.pendingOperations.length}`)
    const brPolicy = record(br.policyOperation)
    if (
      brPolicy &&
      typeof brPolicy.state === 'string' &&
      brPolicy.state.trim() &&
      brPolicy.state.trim() !== 'idle'
    )
      brExtras.push(`policy lock: ${clean(brPolicy.state, 48)}`)
    if (brExtras.length > 0) attention.push(`    ${brExtras.join(' · ')}`)
  }

  if (attention.length > 0) lines.push('', 'Attention', ...attention)

  lines.push('', 'Tip: /mh-memory status json for raw JSON · /mh-memory palace | doctor | help')
  return lines.join('\n')
}
