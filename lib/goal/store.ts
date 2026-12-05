import { join } from 'node:path'
import {
  createPrivateWorkflowStore,
  type IPrivateWorkflowBinding,
  type IPrivateWorkflowTicket,
  workflowHash,
} from '../private-workflow-store.ts'
import { resolveAgentDir } from '../setup.ts'
import { emptyState, validateState, type Scope, type WorkflowState } from './model.ts'

export const goalHash = workflowHash

export interface GoalBinding extends Scope, IPrivateWorkflowBinding {
  root: string
  configHash: string
}

export interface GoalTicket extends IPrivateWorkflowTicket {
  readonly digest: string
}

const store = createPrivateWorkflowStore<WorkflowState>({
  label: 'Goal',
  maxBytes: 2 * 1024 * 1024,
  configRelativePath: 'extensions/mahiro-goal/config.json',
  workflowSubdir: 'workflow/goals',
  canonicalSeedPrefix: 'canonical-goal-v2',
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
export function resolveGoalBinding(project: string): GoalBinding | null {
  return store.resolveBinding(project)
}

/** Proposed source config only. No mkdir, state read, grant, install or apply API. */
export function previewGoalConfiguration(projects: string[], explicitProfile?: string) {
  const profile = resolveAgentDir(explicitProfile)
  const config = { version: 1, profile, projects }
  store.validateConfiguration(config, profile)
  return {
    path: join(profile, 'extensions/mahiro-goal/config.json'),
    config,
    scopes: projects.map((project) => {
      const root = join(profile, 'workflow/goals', goalHash(project))
      return { project, root, capability: `goal_state_${goalHash(root)}` }
    }),
    applied: false,
    permissionsGranted: false,
    stateInitialized: false,
  }
}

/**
 * Reads and validates Goal workflow state for a bound project leaf.
 */
export function readGoalState(binding: GoalBinding): WorkflowState {
  return store.readState(binding)
}

/** Whole-state ticket also prevents absent→create→clear ABA across processes. */
export function stateTicket(state: WorkflowState): GoalTicket {
  return store.stateTicket(state)
}

/**
 * Serializes a CAS-guarded Goal state mutation under file lock and host authorization.
 */
export async function transactGoal<T>(
  binding: GoalBinding,
  ticket: GoalTicket,
  authorize: () => void | Promise<void>,
  mutate: (state: WorkflowState) => T,
  assertCurrent: () => void = () => {},
): Promise<T> {
  return store.transact(binding, ticket, authorize, mutate, assertCurrent)
}
