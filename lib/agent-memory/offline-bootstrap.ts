import { offlineResetFailureCode, type OfflineResetFailureCode } from './reasons.ts'

const key = Symbol.for('@mahirocoko/pi-guards:offline-memory-maintenance-sessions')

export const offlineProgressPhases = [
  'inspecting',
  'verifying-active',
  'archiving',
  'verifying-archive',
  'quarantining',
  'certifying',
  'completing',
] as const
export type OfflineProgressPhase = (typeof offlineProgressPhases)[number]
export interface OfflineMaintenanceProgress {
  phase: OfflineProgressPhase
  completed?: number
  total?: number
}
export type ProgressObserver = (event: OfflineMaintenanceProgress) => void

type RejectionObserver = (toolCallId: string, code: OfflineResetFailureCode | undefined) => void
type OfflineSessionEntry = {
  reject?: RejectionObserver
  progress?: ProgressObserver
}
type OfflineSessionRegistry = Map<string, OfflineSessionEntry>
type OfflineSessionGlobal = typeof globalThis & Record<symbol, unknown>

const validProgressCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 131072

export function parseOfflineProgress(
  value: unknown,
  requireEnvelope = false,
): OfflineMaintenanceProgress | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const allowedKeys = requireEnvelope
    ? new Set(['progress', 'phase', 'completed', 'total'])
    : new Set(['phase', 'completed', 'total'])
  for (const prop of Object.keys(record)) if (!allowedKeys.has(prop)) return undefined
  if (requireEnvelope && record.progress !== 'mahiro-offline-progress-v1') return undefined
  if (
    typeof record.phase !== 'string' ||
    !(offlineProgressPhases as readonly string[]).includes(record.phase)
  )
    return undefined
  let completed: number | undefined
  if (Object.hasOwn(record, 'completed') && record.completed !== undefined) {
    if (!validProgressCount(record.completed)) return undefined
    completed = record.completed
  }
  let total: number | undefined
  if (Object.hasOwn(record, 'total') && record.total !== undefined) {
    if (!validProgressCount(record.total)) return undefined
    total = record.total
  }
  return {
    phase: record.phase as OfflineProgressPhase,
    ...(completed !== undefined ? { completed } : {}),
    ...(total !== undefined ? { total } : {}),
  }
}

export function formatOfflineProgress(event: OfflineMaintenanceProgress): string {
  if (event.completed !== undefined && event.total !== undefined && event.total > 0) {
    const pct = Math.min(100, Math.floor((event.completed * 100) / event.total))
    return `[offline-maintenance] ${event.phase} ${event.completed}/${event.total} (${pct}%)`
  }
  if (event.completed !== undefined) return `[offline-maintenance] ${event.phase} ${event.completed} entries`
  return `[offline-maintenance] ${event.phase}`
}

function registry(create = false) {
  const owner = globalThis as OfflineSessionGlobal
  const existing = owner[key]
  if (existing instanceof Map) return existing as OfflineSessionRegistry
  if (!create) return undefined
  const sessions: OfflineSessionRegistry = new Map()
  owner[key] = sessions
  return sessions
}

export function registerOfflineMaintenanceSession(
  sessionId: string,
  observer?: RejectionObserver,
  progress?: ProgressObserver,
) {
  if (!sessionId) throw Error('Offline maintenance session identity required')
  const sessions = registry(true)!
  sessions.set(sessionId, { reject: observer, progress })
  return () => {
    sessions.delete(sessionId)
    if (!sessions.size) (globalThis as OfflineSessionGlobal)[key] = undefined
  }
}

// Only an explicitly registered ephemeral owner receives identity-branded diagnostic codes.
// Neither the error nor its message/payload leaves the extension boundary.
export function reportOfflineResetFailure(sessionId: string, toolCallId: string, error: unknown) {
  try {
    registry()?.get(sessionId)?.reject?.(toolCallId, offlineResetFailureCode(error))
  } catch {
    // Diagnostics cannot replace the original refusal or authorize execution.
  }
}

export function reportOfflineMaintenanceProgress(sessionId: string, event: OfflineMaintenanceProgress) {
  try {
    const valid = parseOfflineProgress(event)
    if (!valid) return
    registry()?.get(sessionId)?.progress?.(valid)
  } catch {
    // Progress reporting never interrupts or authorizes maintenance work.
  }
}

export function isOfflineMaintenanceSession(sessionId: string) {
  return Boolean(sessionId && registry()?.has(sessionId))
}
