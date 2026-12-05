import {
  createPrivateWorkflowStore,
  type IPrivateWorkflowBinding,
  type IPrivateWorkflowTicket,
  workflowHash,
} from '../private-workflow-store.ts'
import { emptyState, validateState, type EvidenceState, type Scope } from './model.ts'

export const evidenceHash = workflowHash

export interface EvidenceBinding extends Scope, IPrivateWorkflowBinding {
  root: string
  configHash: string
}

export interface EvidenceTicket extends IPrivateWorkflowTicket {
  readonly digest: string
}

const store = createPrivateWorkflowStore<EvidenceState>({
  label: 'Evidence',
  maxBytes: 2 * 1024 * 1024,
  configRelativePath: 'extensions/mahiro-code-evidence/config.json',
  workflowSubdir: 'workflow/evidence',
  canonicalSeedPrefix: 'canonical-evidence-v2',
  trackConfigIdentity: false,
  assertCurrentBeforeLock: false,
  mkdirAcceptEexist: false,
  lockCheckMode: 'token',
  checkAllAncestors: false,
  fsyncTempBeforeRename: false,
  emptyState,
  validateState,
})

/** Read-only canonical binding. Legacy config is optional, never a project whitelist. */
export function resolveEvidenceBinding(project: string): EvidenceBinding | null {
  return store.resolveBinding(project)
}

/**
 * Reads and validates Evidence workflow state for a bound project leaf.
 */
export function readEvidenceState(binding: EvidenceBinding): EvidenceState {
  return store.readState(binding)
}

/** Whole-state ticket also prevents absent→create→clear ABA across processes. */
export function stateTicket(state: EvidenceState): EvidenceTicket {
  return store.stateTicket(state)
}

/**
 * Serializes a CAS-guarded Evidence state mutation under file lock and host authorization.
 */
export async function transactEvidence<T>(
  binding: EvidenceBinding,
  ticket: EvidenceTicket,
  authorize: () => void | Promise<void>,
  mutate: (state: EvidenceState) => T,
  assertCurrent: () => void = () => {},
): Promise<T> {
  return store.transact(binding, ticket, authorize, mutate, assertCurrent)
}
