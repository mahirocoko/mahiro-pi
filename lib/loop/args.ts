import {
  DEFAULT_MAX_ITERATIONS,
  DEFAULT_MAX_SAME_FAILURE,
  DEFAULT_MAX_WALL_MS,
  DEFAULT_VERIFY_TIMEOUT_MS,
  type ILoopCheckSpec,
  type ILoopConfig,
  MAX_ITERATIONS_CAP,
  MAX_LOOP_CHECKS,
  MAX_SAME_FAILURE_CAP,
  MAX_VERIFY_TIMEOUT_MS,
  MAX_WALL_MS_CAP,
} from './types.ts'

type LoopCommand =
  | { kind: 'arm'; config: ILoopConfig }
  | { kind: 'status' }
  | { kind: 'stop' }
  | { kind: 'help' }
  | { kind: 'error'; message: string }

function tokenizeLoopArgs(raw: string): { tokens: string[]; objective?: string } {
  const tokens: string[] = []
  let value = ''
  let quote: "'" | '"' | undefined
  let start = -1
  let escaped = false
  for (let i = 0; i <= raw.length; i++) {
    const char = raw[i]
    if (char === undefined || (!quote && !escaped && /\s/.test(char))) {
      if (escaped || quote) throw Error('Unclosed quote or trailing escape.')
      if (start >= 0) {
        if (raw.slice(start, i) === '--') return { tokens, objective: raw.slice(i).trim() }
        tokens.push(value)
        value = ''
        start = -1
      }
      continue
    }
    if (start < 0) start = i
    if (escaped) {
      value += char
      escaped = false
    } else if (char === '\\' && quote !== "'") {
      escaped = true
    } else if (quote) {
      if (char === quote) quote = undefined
      else value += char
    } else if (char === "'" || char === '"') {
      quote = char
    } else {
      value += char
    }
  }
  return { tokens }
}

function integerFlag(flag: string, value: string | undefined, max: number): number {
  if (value && /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= max) return Number(value)
  throw Error(`${flag} requires an integer from 1 to ${max}.`)
}

export function parseLoopCommand(rawArgs: string): LoopCommand {
  try {
    const { tokens, objective } = tokenizeLoopArgs(rawArgs)
    const [first] = tokens
    if (objective === undefined && tokens.length < 2) {
      if (first === 'status' || first === 'stop') return { kind: first }
      if (first === undefined || first === 'help') return { kind: 'help' }
    }
    if (objective === '') throw Error('Supply an objective after --, or omit --.')
    const checks: ILoopCheckSpec[] = []
    const config: ILoopConfig = {
      checks,
      maxIterations: DEFAULT_MAX_ITERATIONS,
      maxWallMs: DEFAULT_MAX_WALL_MS,
      maxSameFailure: DEFAULT_MAX_SAME_FAILURE,
      verifyTimeoutMs: DEFAULT_VERIFY_TIMEOUT_MS,
      failFast: true,
      ...(objective !== undefined ? { objective } : {}),
    }
    for (let i = 0; i < tokens.length; i++) {
      const flag = tokens[i]
      switch (flag) {
        case '--check':
        case '-c': {
          const command = tokens[++i]?.trim()
          if (!command || command.startsWith('-')) throw Error(`${flag} requires a check command.`)
          if (checks.length >= MAX_LOOP_CHECKS) throw Error(`At most ${MAX_LOOP_CHECKS} checks are allowed.`)
          checks.push({ command })
          break
        }
        case '--max-iters':
          config.maxIterations = integerFlag(flag, tokens[++i], MAX_ITERATIONS_CAP)
          break
        case '--max-mins':
          config.maxWallMs = integerFlag(flag, tokens[++i], MAX_WALL_MS_CAP / 60_000) * 60_000
          break
        case '--max-same-fail':
          config.maxSameFailure = integerFlag(flag, tokens[++i], MAX_SAME_FAILURE_CAP)
          break
        case '--timeout-sec':
          config.verifyTimeoutMs = integerFlag(flag, tokens[++i], MAX_VERIFY_TIMEOUT_MS / 1000) * 1000
          break
        case '--no-fail-fast':
          config.failFast = false
          break
        default:
          throw Error(
            `Unexpected loop argument: ${flag}. Use --check "<command>" and -- before an objective.`,
          )
      }
    }
    if (!checks.length) throw Error('At least one --check is required.')
    return { kind: 'arm', config }
  } catch (error) {
    return { kind: 'error', message: error instanceof Error ? error.message : String(error) }
  }
}
