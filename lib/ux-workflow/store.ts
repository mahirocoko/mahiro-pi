import {
  createPrivateWorkflowStore,
  type IPrivateWorkflowIdentityBinding,
  type IPrivateWorkflowTicket,
  workflowHash,
} from '../private-workflow-store.ts'
import { emptyState, validateState, type Scope, type WorkflowState as UXState } from './model.ts'

export const uxWorkflowHash = workflowHash

export interface UXBinding extends Scope, IPrivateWorkflowIdentityBinding {
  root: string
  configHash: string
  configIdentity: string
}

export interface UXTicket extends IPrivateWorkflowTicket {
  readonly digest: string
}

const store = createPrivateWorkflowStore<UXState>({
  label: 'UX',
  maxBytes: 2 * 1024 * 1024,
  configRelativePath: 'extensions/mahiro-ux-workflow/config.json',
  workflowSubdir: 'workflow/ux-workflow',
  canonicalSeedPrefix: 'canonical-ux-v2',
  trackConfigIdentity: true,
  assertCurrentBeforeLock: true,
  mkdirAcceptEexist: false,
  lockCheckMode: 'bytes',
  checkAllAncestors: false,
  fsyncTempBeforeRename: true,
  emptyState,
  validateState,
})

/** Canonical read-only binding; optional legacy configs bind freshness, not availability. */
export function resolveUXBinding(project: string): UXBinding | null {
  return store.resolveBinding(project)
}

/**
 * Reads and validates UX workflow state for a bound project leaf.
 */
export function readUXState(binding: UXBinding): UXState {
  return store.readState(binding)
}

/** Whole-state ticket also prevents absent→create→clear ABA across processes. */
export function stateTicket(state: UXState): UXTicket {
  return store.stateTicket(state)
}

/**
 * Serializes a CAS-guarded UX workflow state mutation under file lock and host authorization.
 */
export async function transactUX<T>(
  binding: UXBinding,
  ticket: UXTicket,
  authorize: () => void | Promise<void>,
  mutate: (state: UXState) => T,
  assertCurrent: () => void = () => {},
): Promise<T> {
  return store.transact(binding, ticket, authorize, mutate, assertCurrent)
}
