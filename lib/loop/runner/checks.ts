import { type ChildProcess, spawn } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { DEFAULT_INLINE_MAX_BYTES, foldHeadTailUtf8 } from '../../fast/budget.ts'
import { tokenizeSafeCheckCommand } from '../../fast/security/command-tokenize.ts'
import { isSecretPath } from '../../guards/secret-paths.mjs'
import { sliceLoopUtf8 } from '../signature.ts'
import type { ILoopCheckOutcome, ILoopCheckSpec, ILoopVerifySnapshot } from '../types.ts'

const MAX_CHECK_OUTPUT_BYTES = 512 * 1024
const TERM_GRACE_MS = 1500

export interface IVerifiedRunnerCheck {
  name: string
  argv: readonly string[]
  cwd: string
  workspaceRealpath: string
  timeoutMs?: number
}

function verifiedCwd(workspace: string, path: string) {
  const real = realpathSync(path)
  if (
    (real !== workspace && !real.startsWith(workspace.endsWith(sep) ? workspace : workspace + sep)) ||
    isSecretPath(path) ||
    isSecretPath(real) ||
    !statSync(real).isDirectory()
  ) {
    throw Error('Check directory must stay inside the workspace and outside secret paths.')
  }
  return real
}

export function preflightRunnerChecks(
  checks: readonly ILoopCheckSpec[],
  workspaceCwd: string,
): IVerifiedRunnerCheck[] {
  const workspaceRealpath = realpathSync(workspaceCwd)
  return checks.map((check) => {
    const { argv, normalizedCommand } = tokenizeSafeCheckCommand(check.command)
    if (check.timeoutMs !== undefined && (!Number.isFinite(check.timeoutMs) || check.timeoutMs < 1)) {
      throw Error('Check timeout must be positive and finite.')
    }
    return {
      name: check.name ?? normalizedCommand,
      argv,
      cwd: verifiedCwd(workspaceRealpath, resolve(workspaceRealpath, check.cwd ?? '.')),
      workspaceRealpath,
      timeoutMs: check.timeoutMs,
    }
  })
}

/** Children are detached on POSIX. On exit, also terminate any remaining group members. */
export function signalRunnerProcess(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      // A spawn may have failed before its process group was created.
    }
  }
  child.kill(signal)
}

interface IRunnerCheckOptions {
  defaultTimeoutMs: number
  failFast: boolean
  remainingWallMs: number
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
}

function runCheck(
  check: IVerifiedRunnerCheck,
  timeoutMs: number,
  options: IRunnerCheckOptions,
): Promise<ILoopCheckOutcome> {
  const { signal, env } = options
  const { name, argv, cwd } = check
  return new Promise((resolveResult) => {
    let child: ReturnType<typeof spawn>
    try {
      if (verifiedCwd(check.workspaceRealpath, cwd) !== cwd)
        throw Error('Check directory changed after preflight.')
      child = spawn(argv[0]!, argv.slice(1), {
        cwd,
        env: env ?? process.env,
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolveResult({ name, status: 'error', exitCode: null, output: String(error) })
      return
    }
    let output = ''
    let remaining = MAX_CHECK_OUTPUT_BYTES
    let forcedStatus: 'aborted' | 'timed_out' | 'error' | undefined
    let killTimer: NodeJS.Timeout | undefined
    const stdout = new StringDecoder('utf8')
    const stderr = new StringDecoder('utf8')
    const append = (text: string) => {
      if (!remaining) return
      const bounded = sliceLoopUtf8(text, remaining)
      output += bounded
      remaining = bounded === text ? remaining - Buffer.byteLength(bounded) : 0
    }
    const onStdout = (chunk: Buffer) => append(stdout.write(chunk))
    const onStderr = (chunk: Buffer) => append(stderr.write(chunk))
    const stop = (status: 'aborted' | 'timed_out') => {
      if (forcedStatus) return
      forcedStatus = status
      signalRunnerProcess(child, 'SIGTERM')
      killTimer = setTimeout(() => signalRunnerProcess(child, 'SIGKILL'), TERM_GRACE_MS)
    }
    const onAbort = () => stop('aborted')
    const onError = (error: Error) => {
      forcedStatus ??= 'error'
      append(`\n${error.message}`)
    }
    const timeout = setTimeout(() => stop('timed_out'), timeoutMs)
    child.stdout!.on('data', onStdout)
    child.stderr!.on('data', onStderr)
    child.once('error', onError)
    child.once('close', (exitCode, exitSignal) => {
      clearTimeout(timeout)
      clearTimeout(killTimer)
      signalRunnerProcess(child, 'SIGKILL')
      signal?.removeEventListener('abort', onAbort)
      child.stdout!.off('data', onStdout)
      child.stderr!.off('data', onStderr)
      child.off('error', onError)
      append(stdout.end() + stderr.end())
      if (exitSignal) append(`\nProcess exited on ${exitSignal}.`)
      resolveResult({
        name,
        status: forcedStatus ?? (exitCode === 0 ? 'passed' : 'failed'),
        exitCode,
        output,
      })
    })
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}

export async function runRunnerChecks(
  checks: readonly IVerifiedRunnerCheck[],
  options: IRunnerCheckOptions,
): Promise<ILoopVerifySnapshot> {
  const started = performance.now()
  const results: ILoopCheckOutcome[] = []
  let failed = false
  for (const check of checks) {
    const remainingWallMs = options.remainingWallMs - (performance.now() - started)
    let result: ILoopCheckOutcome
    if (failed && options.failFast) {
      result = { name: check.name, status: 'skipped', exitCode: null, output: '(skipped due to fail-fast)' }
    } else if (options.signal?.aborted || remainingWallMs <= 0) {
      result = {
        name: check.name,
        status: options.signal?.aborted ? 'aborted' : 'timed_out',
        exitCode: null,
        output: '(not started: loop aborted or wall time exhausted)',
      }
    } else {
      const timeoutMs = Math.max(1, Math.min(check.timeoutMs ?? options.defaultTimeoutMs, remainingWallMs))
      result = await runCheck(check, timeoutMs, options)
    }
    results.push(result)
    if (result.status !== 'passed') failed = true
  }
  const each = Math.floor(DEFAULT_INLINE_MAX_BYTES / Math.max(results.length, 1))
  const text = results.map(({ name, status, exitCode, output }) => {
    const header = `${sliceLoopUtf8(name, Math.min(200, each / 2))}: ${status} (exit=${exitCode ?? '-'})\n`
    return `${header}${foldHeadTailUtf8(output, Math.max(0, each - Buffer.byteLength(header) - 2)).text}`
  })
  return {
    allPassed: results.length > 0 && !failed,
    results,
    text: sliceLoopUtf8(text.join('\n\n'), DEFAULT_INLINE_MAX_BYTES),
  }
}
