import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  MAX_ITERATIONS_CAP,
  MAX_LOOP_CHECKS,
  MAX_SAME_FAILURE_CAP,
  MAX_VERIFY_TIMEOUT_MS,
  MAX_WALL_MS_CAP,
} from '../types.ts'
import {
  type IRunnerIterationRecord,
  type IRunnerPersistedState,
  MAX_TURN_TIMEOUT_MS,
  MIN_TURN_TIMEOUT_MS,
  RUN_ID_PATTERN,
  RUNNER_STATE_SCHEMA_VERSION,
} from './types.ts'

const stateLimit = 1024 * 1024

interface ILockRecord {
  runId: string
  pid: number
}

export interface ILoopLockHandle extends ILockRecord {
  cwd: string
  lockPath: string
  identity: string
}

export class LoopLockError extends Error {}

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException)?.code === code
}

function validateRunId(runId: string) {
  if (!RUN_ID_PATTERN.test(runId)) throw Error('Invalid loop run ID.')
}

function directoryChain(baseDir: string, targetPath: string, create: boolean) {
  const base = resolve(baseDir)
  const path = relative(base, targetPath)
  if (isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`))
    throw Error('Loop journal path escapes its workspace.')
  const check = (dir: string) => {
    try {
      if (!lstatSync(dir).isDirectory()) throw Error(`Loop journal directory is not a real directory: ${dir}`)
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error
      if (!create) return
      try {
        mkdirSync(dir, { mode: 0o700 })
      } catch (mkdirError) {
        if (!hasCode(mkdirError, 'EEXIST')) throw mkdirError
      }
      if (!lstatSync(dir).isDirectory()) throw Error(`Loop journal directory is not a real directory: ${dir}`)
    }
  }
  if (!lstatSync(base).isDirectory()) throw Error('Loop journal workspace is not a real directory.')
  let next = base
  for (const part of path.split(sep).filter(Boolean)) {
    next = join(next, part)
    check(next)
  }
}

export function assertNoSymlinkChain(baseDir: string, targetPath: string): void {
  directoryChain(baseDir, targetPath, false)
}

function loopsDir(cwd: string) {
  return join(cwd, '.agent-state', 'runtime', 'loops')
}

export function runnerDirectory(cwd: string, runId: string): string {
  validateRunId(runId)
  return join(loopsDir(realpathSync(cwd)), runId)
}

export function prepareRunDirectory(cwd: string, runId: string, resume: boolean): string {
  const base = realpathSync(cwd)
  const runDir = runnerDirectory(base, runId)
  assertNoSymlinkChain(base, runDir)
  if (!resume) mkdirSync(runDir, { mode: 0o700 })
  directoryChain(base, join(runDir, 'sessions'), true)
  return runDir
}

function identityOf(info: { dev: number; ino: number }): string {
  return `${info.dev}:${info.ino}`
}

function readJson(path: string, maxBytes: number): { data: unknown; identity: string; raw: string } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > maxBytes)
      throw Error('Loop journal file is not a bounded regular file.')
    const bytes = Buffer.alloc(Math.min(info.size + 1, maxBytes + 1))
    let size = 0
    while (size < bytes.length) {
      const received = readSync(fd, bytes, size, bytes.length - size, null)
      if (!received) break
      size += received
    }
    if (size !== info.size) throw Error('Loop journal file changed while being read.')
    const raw = bytes.toString('utf8', 0, size)
    return { data: JSON.parse(raw), raw, identity: identityOf(info) }
  } finally {
    closeSync(fd)
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid loop journal object.')
  return value as Record<string, unknown>
}

function readLock(path: string) {
  try {
    const file = readJson(path, 4096)
    const { runId, pid } = record(file.data)
    if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId) || !integer(pid, 1, 0x7fffffff)) {
      throw Error('Invalid lock fields.')
    }
    return { runId, pid, raw: file.raw, identity: file.identity }
  } catch (error) {
    throw new LoopLockError(
      `Cannot read a valid loop lock: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !hasCode(error, 'ESRCH')
  }
}

export function acquireLoopLock(
  cwd: string,
  runId: string,
  options?: { allowResumeRunId?: string },
): ILoopLockHandle {
  validateRunId(runId)
  const base = realpathSync(cwd)
  const dir = loopsDir(base)
  directoryChain(base, dir, true)
  const lockPath = join(dir, 'active.lock.json')
  const pid = process.pid
  const create = () => {
    assertNoSymlinkChain(base, dir)
    const fd = openSync(lockPath, 'wx', 0o600)
    try {
      writeFileSync(fd, `${JSON.stringify({ runId, pid })}\n`)
      return { cwd: base, runId, pid, lockPath, identity: identityOf(fstatSync(fd)) }
    } finally {
      closeSync(fd)
    }
  }
  try {
    return create()
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error
  }
  const lock = readLock(lockPath)
  if (isPidAlive(lock.pid))
    throw new LoopLockError(`Loop ${lock.runId} already owns this workspace (PID ${lock.pid}).`)
  if (lock.runId !== runId || lock.runId !== options?.allowResumeRunId) {
    throw new LoopLockError(`Stale loop lock for ${lock.runId}. Use --resume ${lock.runId} to recover it.`)
  }

  // Serialize stale-lock removals so two cooperating resumers cannot both unlink the old name.
  const claimPath = join(dir, 'active.reclaim')
  let claim: number
  try {
    claim = openSync(claimPath, 'wx', 0o600)
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error
    throw new LoopLockError(
      'Loop lock recovery is already claimed; inspect the owner before recovering again.',
    )
  }
  try {
    assertNoSymlinkChain(base, dir)
    const current = readLock(lockPath)
    if (current.identity !== lock.identity || current.raw !== lock.raw || isPidAlive(current.pid)) {
      throw new LoopLockError('Loop lock changed during recovery.')
    }
    unlinkSync(lockPath)
    try {
      return create()
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error
      throw new LoopLockError('Another loop acquired the workspace during lock recovery.')
    }
  } finally {
    const info = fstatSync(claim)
    closeSync(claim)
    if (identityOf(lstatSync(claimPath)) === identityOf(info)) unlinkSync(claimPath)
  }
}

export function releaseLoopLock(handle: ILoopLockHandle): void {
  assertNoSymlinkChain(handle.cwd, dirname(handle.lockPath))
  let current: ReturnType<typeof readLock>
  try {
    current = readLock(handle.lockPath)
  } catch {
    // A missing or malformed replacement is not ours to delete.
    return
  }
  if (current.runId === handle.runId && current.pid === handle.pid && current.identity === handle.identity) {
    unlinkSync(handle.lockPath)
  }
}

function workspaceOf(runDir: string): string {
  const base = resolve(runDir, '../../../..')
  if (runnerDirectory(base, runDir.split(sep).at(-1)!) !== runDir)
    throw Error('Invalid loop journal directory.')
  return base
}

function atomicJson(base: string, path: string, value: unknown) {
  assertNoSymlinkChain(base, dirname(path))
  const data = `${JSON.stringify(value, null, 2)}\n`
  if (Buffer.byteLength(data) > stateLimit) throw Error('Loop journal write exceeds its byte limit.')
  const temporary = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, data)
    } finally {
      closeSync(fd)
    }
    assertNoSymlinkChain(base, dirname(path))
    renameSync(temporary, path)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // Do not replace the original write error.
    }
    throw error
  }
}

export function saveRunState(runDir: string, state: IRunnerPersistedState): void {
  atomicJson(workspaceOf(runDir), join(runDir, 'state.json'), state)
}

export function writeIterationRecord(runDir: string, entry: IRunnerIterationRecord): void {
  if (!integer(entry.iteration, 1, MAX_ITERATIONS_CAP)) throw Error('Invalid loop iteration.')
  const base = workspaceOf(runDir)
  const iterations = join(runDir, 'iterations')
  directoryChain(base, iterations, true)
  atomicJson(base, join(iterations, `iter-${String(entry.iteration).padStart(2, '0')}.json`), entry)
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

export function loadRunState(cwd: string, runId: string): IRunnerPersistedState {
  const base = realpathSync(cwd)
  const runDir = runnerDirectory(base, runId)
  assertNoSymlinkChain(base, runDir)
  const data = record(readJson(join(runDir, 'state.json'), stateLimit).data)
  if (data.schemaVersion !== RUNNER_STATE_SCHEMA_VERSION) throw Error('Unsupported loop journal schema.')
  const config = record(data.config)
  const loopConfig = record(config.loopConfig)
  const baseline = record(data.baseline)
  const state = record(data.loopState)
  if (
    data.runId !== runId ||
    config.cwd !== base ||
    typeof baseline.isGitRepo !== 'boolean' ||
    (baseline.root !== undefined && typeof baseline.root !== 'string') ||
    (baseline.head !== undefined && typeof baseline.head !== 'string') ||
    !Array.isArray(baseline.statusLines) ||
    baseline.statusLines.some((line) => typeof line !== 'string') ||
    !Array.isArray(baseline.dirtyLines) ||
    baseline.dirtyLines.some((line) => typeof line !== 'string') ||
    state.id !== runId ||
    !['running', 'verifying', 'stopped', 'passed'].includes(String(state.status)) ||
    !integer(state.iteration, 1, MAX_ITERATIONS_CAP) ||
    !Array.isArray(state.history) ||
    !integer(state.consecutiveSameFailure, 0, state.iteration) ||
    !integer(loopConfig.maxIterations, 1, MAX_ITERATIONS_CAP) ||
    state.iteration > loopConfig.maxIterations ||
    !integer(loopConfig.maxSameFailure, 1, MAX_SAME_FAILURE_CAP) ||
    !integer(loopConfig.maxWallMs, 1, MAX_WALL_MS_CAP) ||
    !integer(loopConfig.verifyTimeoutMs, 1, MAX_VERIFY_TIMEOUT_MS) ||
    !integer(config.turnTimeoutMs, MIN_TURN_TIMEOUT_MS, MAX_TURN_TIMEOUT_MS) ||
    typeof config.verifierEnabled !== 'boolean' ||
    typeof config.requireCleanGit !== 'boolean' ||
    typeof loopConfig.failFast !== 'boolean' ||
    typeof loopConfig.objective !== 'string' ||
    !loopConfig.objective.trim() ||
    !Array.isArray(loopConfig.checks) ||
    loopConfig.checks.length < 1 ||
    loopConfig.checks.length > MAX_LOOP_CHECKS ||
    (data.lastFeedback !== undefined && typeof data.lastFeedback !== 'string')
  )
    throw Error('Invalid loop journal state or workspace binding.')
  for (const raw of loopConfig.checks) {
    const check = record(raw)
    if (
      typeof check.command !== 'string' ||
      (check.cwd !== undefined && typeof check.cwd !== 'string') ||
      (check.name !== undefined && typeof check.name !== 'string')
    )
      throw Error('Invalid loop journal check.')
  }
  return data as unknown as IRunnerPersistedState
}

export function generateRunId(nowMs: number): string {
  return `loop-${Math.floor(nowMs).toString(36)}-${randomUUID().slice(0, 8)}`
}
