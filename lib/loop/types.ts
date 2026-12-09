export const DEFAULT_MAX_ITERATIONS = 5
export const MAX_ITERATIONS_CAP = 20
export const DEFAULT_MAX_WALL_MS = 15 * 60_000
export const MAX_WALL_MS_CAP = 120 * 60_000
export const DEFAULT_MAX_SAME_FAILURE = 2
export const MAX_SAME_FAILURE_CAP = 5
export const DEFAULT_VERIFY_TIMEOUT_MS = 60_000
export const MAX_VERIFY_TIMEOUT_MS = 300_000
export const MAX_LOOP_CHECKS = 12
export const MAX_FEEDBACK_BYTES = 6 * 1024

export type LoopStatus = 'armed' | 'running' | 'verifying' | 'passed' | 'stopped'
export type LoopStopReason =
  | 'verified_pass'
  | 'same_failure_limit'
  | 'max_iterations'
  | 'max_wall_time'
  | 'model_blocked'
  | 'user_stopped'
  | 'aborted'
  | 'provider_error'
  | 'verify_denied'
  | 'continuation_failed'
  | 'session_retired'
export type LoopBlockReason = 'human_gate' | 'blocked' | 'out_of_scope'

export interface ILoopCheckSpec {
  name?: string
  command: string
  cwd?: string
  timeoutMs?: number
}

export interface ILoopConfig {
  checks: readonly ILoopCheckSpec[]
  maxIterations: number
  maxWallMs: number
  maxSameFailure: number
  verifyTimeoutMs: number
  failFast: boolean
  objective?: string
}

export interface ILoopModelBlock {
  reason: LoopBlockReason
  summary: string
}

export interface ILoopCheckOutcome {
  name: string
  status: 'passed' | 'failed' | 'timed_out' | 'aborted' | 'skipped' | 'error'
  exitCode: number | null
  output: string
}

export interface ILoopVerifySnapshot {
  allPassed: boolean
  results: readonly ILoopCheckOutcome[]
  /** Optional bounded rendering supplied by the check runner. */
  text?: string
}

export interface ILoopIterationRecord {
  iteration: number
  endedAtMs: number
  failureSignature?: string
  stopReason?: LoopStopReason
}

export interface ILoopState {
  id: string
  config: ILoopConfig
  status: LoopStatus
  iteration: number
  startedAtMs?: number
  consecutiveSameFailure: number
  lastFailureSignature?: string
  history: readonly ILoopIterationRecord[]
  stopReason?: LoopStopReason
  stopDetail?: string
}

export interface ILoopIndependentReviewOutcome {
  status: 'passed' | 'failed' | 'error' | 'timed_out' | 'aborted'
  summary: string
  findings?: readonly string[]
}

export interface ILoopTransitionInput {
  nowMs: number
  outcome: 'completed' | 'aborted' | 'error'
  cancelled?: boolean
  reason?: string
  modelBlocked?: ILoopModelBlock
  verifyDeniedError?: string
  verify?: ILoopVerifySnapshot
  independentReview?: ILoopIndependentReviewOutcome
}

export interface ILoopTransitionResult {
  action: 'continue' | 'stop'
  state: ILoopState
  feedback?: string
}

export type LoopTransition = ILoopTransitionResult &
  ({ action: 'continue'; feedback: string } | { action: 'stop'; feedback?: undefined })
