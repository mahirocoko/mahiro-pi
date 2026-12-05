import {
  createPrivateWorkflowStore,
  type IPrivateWorkflowIdentityBinding,
  type IPrivateWorkflowTicket,
  workflowHash,
} from '../private-workflow-store.ts'
import { emptyState, validateState, type State as RunState, type Scope } from './model.ts'

export const executionRunHash = workflowHash

export interface RunBinding extends Scope, IPrivateWorkflowIdentityBinding {
  root: string
  configHash: string
  configIdentity: string
}

export interface RunTicket extends IPrivateWorkflowTicket {
  readonly digest: string
}

const store = createPrivateWorkflowStore<RunState>({
  label: 'Execution Run',
  maxBytes: 8 * 1024 * 1024,
  configRelativePath: 'extensions/mahiro-execution-run/config.json',
  workflowSubdir: 'workflow/execution-run',
  canonicalSeedPrefix: 'canonical-run-v2',
  trackConfigIdentity: true,
  assertCurrentBeforeLock: true,
  mkdirAcceptEexist: true,
  lockCheckMode: 'bytes',
  checkAllAncestors: true,
  fsyncTempBeforeRename: true,
  emptyState,
  validateState,
})

/** Canonical read-only binding; optional legacy configs bind freshness, not availability. */
export function resolveRunBinding(project: string): RunBinding | null {
  return store.resolveBinding(project)
}

/**
 * Reads and validates Execution Run state for a bound project leaf.
 */
export function readRunState(binding: RunBinding): RunState {
  return store.readState(binding)
}

/** Whole-state ticket also prevents absent→create→clear ABA across processes. */
export function stateTicket(state: RunState): RunTicket {
  return store.stateTicket(state)
}

/**
 * Serializes a CAS-guarded Execution Run state mutation under file lock and host authorization.
 */
export async function transactRun<T>(
  binding: RunBinding,
  ticket: RunTicket,
  authorize: () => void | Promise<void>,
  mutate: (state: RunState) => T,
  assertCurrent: () => void = () => {},
): Promise<T> {
  return store.transact(binding, ticket, authorize, mutate, assertCurrent)
}
