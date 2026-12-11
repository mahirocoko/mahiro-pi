import { createRequire } from 'node:module'

export type MemoryReason =
  | 'capacity'
  | 'deadline'
  | 'branch'
  | 'CAS'
  | 'retention'
  | 'draft'
  | 'publication-blocked'
  | 'offline-only'
  | 'invalid-arguments'
  | 'out-of-scope'
  | 'read-only'
  | 'patch-target-not-found'
  | 'patch-target-ambiguous'
  | 'budget'
  | 'writer-active'
  | 'writer-route'
  | 'unknown'
export type MemoryFailureStage =
  | 'binding'
  | 'target-authority'
  | 'config'
  | 'certify-head'
  | 'certify-ledger'
  | 'certify-tree'
  | 'certify-file-budget'
  | 'certify-total-budget'
  | 'certify-blobs'
  | 'status-journal'
  | 'status-policy'
  | 'retained-base'
  | 'retained-body'
export interface MemoryFailureCode {
  reason: MemoryReason
  readInvalidation?: 'forgetting' | 'revision'
  failureStage?: MemoryFailureStage
}
export type OfflineResetFailureCode =
  | 'holder-present'
  | 'holder-inspection'
  | 'unsafe-entry'
  | 'scan'
  | 'authority'
  | 'reset-owner'
  | 'reset-binding'
  | 'offline-context'
  | 'maintenance-authority'
  | 'idle'
  | 'branch'
  | 'standard-root'
  | 'reset-preflight'
  | 'reset-controller-busy'
  | 'reset-request-shape'
  | 'fingerprint'
  | 'recovery-plan'
  | 'recovery-layout'
  | 'recovery-journal'
  | 'recovery-lock'
  | 'recovery-artifacts'
  | 'recovery-commit'
  | 'recovery-proposal'
const require = createRequire(import.meta.url)
const native = require('./reasons.mjs') as {
  memoryFailure(
    reason: MemoryReason,
    message: string,
    readInvalidation?: 'forgetting' | 'revision',
    failureStage?: MemoryFailureStage,
  ): Error
  memoryFailureStage<T>(error: T, stage: MemoryFailureStage): T
  memoryFailureCode(error: unknown): Readonly<MemoryFailureCode>
  offlineResetFailure<T>(error: T, code: OfflineResetFailureCode): T
  offlineResetFailureCode(error: unknown): OfflineResetFailureCode | undefined
}
export const {
  memoryFailure,
  memoryFailureStage,
  memoryFailureCode,
  offlineResetFailure,
  offlineResetFailureCode,
} = native

// Fixed text only. In particular, an Error's message is NOT evidence of its source.
export function publicMemoryError(error: unknown, read = false): Error {
  const code = memoryFailureCode(error)
  const suffix = code.failureStage ? ` (stage: ${code.failureStage})` : ''
  if (read && code.readInvalidation)
    return new Error(
      code.readInvalidation === 'forgetting'
        ? `Managed memory unavailable: current forgetting invalidates this retained view; proposal preserved${suffix}`
        : `Managed memory unavailable: current revision changed during read; proposal preserved${suffix}`,
    )
  const text: Record<MemoryReason, string> = {
    capacity: 'capacity limit reached; retained state preserved; explicit owner review required',
    deadline: 'operation deadline reached; work may still be draining; publication unknown',
    branch: 'current branch changed; retained proposal preserved',
    CAS: 'revision or expectedHash conflict; retained proposal preserved — call agent_memory_read to get the current hash/revision',
    retention:
      'lossless retention guard refused the proposal; published knowledge not replaced — pass allowShrink: true to agent_memory_commit if intentional, or archive details to reference/',
    draft:
      'primary draft expired, scope/configuration changed, or creation pending; proposal preserved; explicit owner review required',
    'publication-blocked':
      'a prior publication, journal checkpoint or operation lock blocks writes; check /mh-memory status and follow supported recovery without replay',
    'offline-only': 'reset requires the explicit native offline operator, not an active primary session',
    'invalid-arguments':
      'invalid arguments or mutually exclusive read selectors; check required fields and mode limits',
    'out-of-scope': 'target path is outside the allowed memory layout or current project scope',
    'read-only': 'target file has read_only: true frontmatter and cannot be modified or removed',
    'patch-target-not-found':
      'surgical patch oldText not found in current file; read the file again or use mode="replace"',
    'patch-target-ambiguous':
      'surgical patch oldText matches multiple locations; include more surrounding context',
    budget: 'file size or total memory budget exceeded; keep files concise or move details to reference/',
    'writer-active':
      'a background memory writer is already active; wait for it to finish or run /mh-memory cleanup',
    'writer-route':
      'configured managed-memory-writer model or thinking route is unavailable; check current model, provider availability, or writer route',
    unknown:
      code.failureStage === 'retained-base'
        ? 'the draft base does not match its recorded Git revision; proposal preserved'
        : code.failureStage === 'retained-body'
          ? 'could not verify the retained file contents; proposal preserved'
          : 'valid arguments, scope, CAS, separate permission and healthy native binding required',
  }
  return new Error(`Managed memory unavailable: ${text[code.reason]} (reason: ${code.reason})${suffix}`)
}

// Child diagnostics are accepted only after the controller checks epoch + active request ID
// and the exact error-only response shape. This metadata never grants authority.
export function decodeMemoryFailure(value: unknown): Error {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid engine error')
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const keys = Object.keys(descriptors)
  if (
    !keys.includes('reason') ||
    keys.some((key) => !['reason', 'readInvalidation', 'failureStage'].includes(key)) ||
    keys.some((key) => !('value' in descriptors[key]))
  )
    throw Error('Invalid engine error')
  const reason = descriptors.reason.value as unknown
  const readInvalidation = descriptors.readInvalidation?.value as unknown
  const failureStage = descriptors.failureStage?.value as unknown
  if (
    ![
      'capacity',
      'deadline',
      'branch',
      'CAS',
      'retention',
      'draft',
      'publication-blocked',
      'offline-only',
      'invalid-arguments',
      'out-of-scope',
      'read-only',
      'patch-target-not-found',
      'patch-target-ambiguous',
      'budget',
      'writer-active',
      'writer-route',
      'unknown',
    ].includes(reason as string) ||
    (Object.hasOwn(descriptors, 'failureStage') &&
      ![
        'binding',
        'target-authority',
        'config',
        'certify-head',
        'certify-ledger',
        'certify-tree',
        'certify-file-budget',
        'certify-total-budget',
        'certify-blobs',
        'status-journal',
        'status-policy',
        'retained-base',
        'retained-body',
      ].includes(failureStage as string)) ||
    (readInvalidation !== undefined &&
      !(
        (readInvalidation === 'forgetting' && reason === 'unknown') ||
        (readInvalidation === 'revision' && reason === 'CAS')
      ))
  )
    throw Error('Invalid engine error')
  return memoryFailure(
    reason as MemoryReason,
    'Engine operation unavailable',
    readInvalidation as MemoryFailureCode['readInvalidation'],
    failureStage as MemoryFailureStage | undefined,
  )
}

// Durable receipt detail is bounded but not trusted prose. Preserve uncertainty/stage,
// hashes and dirty/lock facts, never echo arbitrary stored or subprocess error text.
export function publicReceipt<T extends { detail?: string }>(receipt: T): T {
  return {
    ...receipt,
    ...(receipt.detail === undefined
      ? {}
      : { detail: 'Publication detail withheld; retain recovery evidence' }),
  }
}
