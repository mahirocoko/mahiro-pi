import { isAbsolute, resolve } from 'node:path'
import {
  DEFAULT_MAX_ITERATIONS,
  DEFAULT_MAX_SAME_FAILURE,
  DEFAULT_MAX_WALL_MS,
  DEFAULT_VERIFY_TIMEOUT_MS,
  type ILoopCheckOutcome,
  type ILoopCheckSpec,
  type ILoopConfig,
  type ILoopIndependentReviewOutcome,
  type ILoopState,
  MAX_ITERATIONS_CAP,
  MAX_LOOP_CHECKS,
  MAX_SAME_FAILURE_CAP,
  MAX_VERIFY_TIMEOUT_MS,
  MAX_WALL_MS_CAP,
} from '../types.ts'

export const DEFAULT_TURN_TIMEOUT_MS = 300_000
export const MIN_TURN_TIMEOUT_MS = 10_000
export const MAX_TURN_TIMEOUT_MS = 1_800_000
export const RUNNER_STATE_SCHEMA_VERSION = 1
export const EXIT_VERIFIED_PASS = 0
export const EXIT_LOOP_STOPPED = 1
export const EXIT_PREFLIGHT_ERROR = 2
export const RUN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,63}$/

interface IRunnerLaunchOptions {
  piBin: string
  piArgsPrefix?: readonly string[]
  agentDir?: string
  writerModel?: string
  writerThinking?: string
  verifierModel?: string
  verifierThinking?: string
}

interface IRunnerInvocation extends IRunnerLaunchOptions {
  cwd: string
  dryRun: boolean
  jsonOutput: boolean
}

export interface IRunnerConfig extends IRunnerInvocation {
  loopConfig: ILoopConfig
  verifierEnabled: boolean
  requireCleanGit: boolean
  turnTimeoutMs: number
}

export type IRunnerCliCommand =
  | { kind: 'run'; config: IRunnerConfig }
  | (IRunnerInvocation & { kind: 'resume'; runId: string; turnTimeoutMs?: number })
  | { kind: 'help' }
  | { kind: 'error'; message: string }

export interface IVerifierVerdict {
  verdict: 'PASS' | 'FAIL'
  summary: string
  findings?: readonly string[]
  checked?: readonly string[]
}

export interface IRunnerGitBaseline {
  isGitRepo: boolean
  root?: string
  head?: string
  statusLines: readonly string[]
  dirtyLines: readonly string[]
}

export interface IRunnerDiffSummary {
  statusSummary: string
  diffStat: string
  diffExcerpt: string
}

export interface IRunnerIterationRecord {
  iteration: number
  endedAtMs: number
  writerOutcome: 'completed' | 'aborted' | 'error'
  writerError?: string
  checks?: readonly ILoopCheckOutcome[]
  independentReview?: ILoopIndependentReviewOutcome
  action: 'continue' | 'stop'
  stopReason?: ILoopState['stopReason']
  failureSignature?: string
}

export interface IRunnerPersistedState {
  schemaVersion: typeof RUNNER_STATE_SCHEMA_VERSION
  runId: string
  config: IRunnerConfig
  baseline: IRunnerGitBaseline
  loopState: ILoopState
  lastFeedback?: string
}

export interface IRunnerResult {
  exitCode: number
  runId?: string
  runDir?: string
  state?: IRunnerPersistedState
  summary: string
  dryRun: boolean
}

const thinkingLevels = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

function intFlag(flag: string, value: string, min: number, max: number): number {
  const number = Number(value)
  if (/^\d+$/.test(value) && number >= min && number <= max) return number
  throw Error(`${flag} requires an integer from ${min} to ${max}.`)
}

export function parseRunnerArgs(argv: readonly string[], defaultCwd = process.cwd()): IRunnerCliCommand {
  const checks: ILoopCheckSpec[] = []
  const loopConfig: ILoopConfig = {
    checks,
    maxIterations: DEFAULT_MAX_ITERATIONS,
    maxWallMs: DEFAULT_MAX_WALL_MS,
    maxSameFailure: DEFAULT_MAX_SAME_FAILURE,
    verifyTimeoutMs: DEFAULT_VERIFY_TIMEOUT_MS,
    failFast: true,
  }
  const launch: IRunnerInvocation = {
    cwd: resolve(defaultCwd),
    piBin: 'pi',
    dryRun: false,
    jsonOutput: false,
  }
  let verifierEnabled = true
  let requireCleanGit = true
  let turnTimeoutMs: number | undefined
  let runId: string | undefined
  let model: string | undefined
  let thinking: string | undefined
  let runOnlyFlag: string | undefined
  try {
    for (let i = 0; i < argv.length; i++) {
      const flag = argv[i]!
      const value = () => {
        const next = argv[++i]?.trim()
        if (!next || next.startsWith('-') || next.includes('\0')) throw Error(`${flag} requires a value.`)
        return next
      }
      const thinkingValue = () => {
        const level = value()
        if (!thinkingLevels.has(level))
          throw Error(`${flag} requires one of ${[...thinkingLevels].join(', ')}.`)
        return level
      }
      if (flag === '--') {
        loopConfig.objective = argv
          .slice(i + 1)
          .join(' ')
          .trim()
        break
      }
      switch (flag) {
        case '--help':
        case '-h':
          return { kind: 'help' }
        case '--check':
        case '-c':
          if (checks.length === MAX_LOOP_CHECKS) throw Error(`At most ${MAX_LOOP_CHECKS} checks are allowed.`)
          checks.push({ command: value() })
          runOnlyFlag = flag
          break
        case '--cwd':
          launch.cwd = resolve(defaultCwd, value())
          break
        case '--max-iters':
          loopConfig.maxIterations = intFlag(flag, value(), 1, MAX_ITERATIONS_CAP)
          runOnlyFlag = flag
          break
        case '--max-mins':
          loopConfig.maxWallMs = intFlag(flag, value(), 1, MAX_WALL_MS_CAP / 60_000) * 60_000
          runOnlyFlag = flag
          break
        case '--max-same-fail':
          loopConfig.maxSameFailure = intFlag(flag, value(), 1, MAX_SAME_FAILURE_CAP)
          runOnlyFlag = flag
          break
        case '--timeout-sec':
          loopConfig.verifyTimeoutMs = intFlag(flag, value(), 1, MAX_VERIFY_TIMEOUT_MS / 1000) * 1000
          runOnlyFlag = flag
          break
        case '--turn-timeout-sec':
          turnTimeoutMs =
            intFlag(flag, value(), MIN_TURN_TIMEOUT_MS / 1000, MAX_TURN_TIMEOUT_MS / 1000) * 1000
          break
        case '--no-fail-fast':
          loopConfig.failFast = false
          runOnlyFlag = flag
          break
        case '--verifier':
        case '--no-verifier':
          verifierEnabled = flag === '--verifier'
          runOnlyFlag = flag
          break
        case '--require-clean-git':
        case '--allow-dirty':
          requireCleanGit = flag === '--require-clean-git'
          runOnlyFlag = flag
          break
        case '--model':
          model = value()
          break
        case '--thinking':
          thinking = thinkingValue()
          break
        case '--writer-model':
          launch.writerModel = value()
          break
        case '--writer-thinking':
          launch.writerThinking = thinkingValue()
          break
        case '--verifier-model':
          launch.verifierModel = value()
          break
        case '--verifier-thinking':
          launch.verifierThinking = thinkingValue()
          break
        case '--pi-bin': {
          const bin = value()
          launch.piBin = !isAbsolute(bin) && /[/\\]/.test(bin) ? resolve(defaultCwd, bin) : bin
          break
        }
        case '--agent-dir':
          launch.agentDir = resolve(defaultCwd, value())
          break
        case '--resume':
          if (runId) throw Error('Specify only one --resume run ID.')
          runId = value()
          if (!RUN_ID_PATTERN.test(runId)) throw Error('Invalid --resume run ID.')
          break
        case '--dry-run':
          launch.dryRun = true
          break
        case '--json':
          launch.jsonOutput = true
          break
        default:
          throw Error(`Unexpected loop runner argument: ${flag}. Put the objective after --.`)
      }
    }
    if (model !== undefined) {
      launch.writerModel ??= model
      launch.verifierModel ??= model
    }
    if (thinking !== undefined) {
      launch.writerThinking ??= thinking
      launch.verifierThinking ??= thinking
    }
    if (runId) {
      if (runOnlyFlag || loopConfig.objective !== undefined) {
        throw Error('--resume cannot be combined with checks, new run policy flags, or an objective.')
      }
      return { kind: 'resume', ...launch, runId, ...(turnTimeoutMs !== undefined ? { turnTimeoutMs } : {}) }
    }
    if (!loopConfig.objective) throw Error('Supply a non-empty objective after --.')
    if (!checks.length) throw Error('At least one --check is required.')
    return {
      kind: 'run',
      config: {
        ...launch,
        loopConfig,
        verifierEnabled,
        requireCleanGit,
        turnTimeoutMs: turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
      },
    }
  } catch (error) {
    return { kind: 'error', message: error instanceof Error ? error.message : String(error) }
  }
}

export function formatRunnerUsage(): string {
  return `Usage:
  pnpm loop:run --check "<command>" [options] -- <objective...>
  pnpm loop:run --resume <runId> [launch options]

New run options:
  --check, -c <command>    Direct command, repeatable (1..${MAX_LOOP_CHECKS})
  --max-iters <1..20>      Default ${DEFAULT_MAX_ITERATIONS}
  --max-mins <1..120>      Default ${DEFAULT_MAX_WALL_MS / 60_000}
  --max-same-fail <1..5>   Default ${DEFAULT_MAX_SAME_FAILURE}
  --timeout-sec <1..300>   Default ${DEFAULT_VERIFY_TIMEOUT_MS / 1000}, per check
  --no-fail-fast          Run the remaining checks after a failure
  --verifier / --no-verifier (default: verifier)
  --require-clean-git / --allow-dirty (default: require clean Git)

Launch options:
  --cwd <dir>             Workspace (default: current directory)
  --turn-timeout-sec <10..1800> (default ${DEFAULT_TURN_TIMEOUT_MS / 1000})
  --model <m> / --thinking <${[...thinkingLevels].join('|')}>
  --writer-model / --writer-thinking / --verifier-model / --verifier-thinking
  --pi-bin <bin> / --agent-dir <dir>
  --dry-run / --json / --help, -h`
}
