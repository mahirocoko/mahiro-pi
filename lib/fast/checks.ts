/**
 * Concurrent check/command runner (`mh_fast_run_checks`) for mahiro-fast.
 * Uses `shell: false`, whole-batch PSS + secret-path + external_directory preflight,
 * POSIX process-group cleanup, Head-Tail folding, and private spill overflow.
 */

import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import type { Static } from 'typebox'
import { Type } from 'typebox'
import {
  computeWaterFillBudgets,
  DEFAULT_INLINE_MAX_BYTES,
  foldHeadTailUtf8,
  sliceUtf8Bytes,
  utf8ByteLength,
} from './budget.ts'
import type { IVerifiedCheckCommand } from './security.ts'
import { assertFastCheckCommandAllowed, assertFastToolAuthorized } from './security.ts'
import type { IFastToolRunOptions } from './slices.ts'
import { finalizeWithOptionalSpill } from './spill.ts'

export const MAX_FAST_CHECKS = 12
export const DEFAULT_CHECK_CONCURRENCY = 4
export const MAX_CHECK_CONCURRENCY = 6
export const DEFAULT_CHECK_TIMEOUT_MS = 60_000
export const MAX_CHECK_TIMEOUT_MS = 300_000
export const MAX_CAPTURE_BYTES_PER_CHECK = 2 * 1024 * 1024
const KILL_GRACE_MS = 1_500

export const fastCheckObjectSchema = Type.Object(
  {
    name: Type.Optional(Type.String({ minLength: 1, description: 'Optional human-readable label.' })),
    command: Type.String({
      minLength: 1,
      description: 'Single metacharacter-free command executable with optional arguments.',
    }),
    cwd: Type.Optional(
      Type.String({
        minLength: 1,
        description: 'Optional workspace-relative working subdirectory for this check.',
      }),
    ),
    timeoutMs: Type.Optional(
      Type.Integer({
        minimum: 1_000,
        maximum: MAX_CHECK_TIMEOUT_MS,
        description: 'Optional per-check timeout override in milliseconds.',
      }),
    ),
  },
  { additionalProperties: false },
)

export const fastChecksParameters = Type.Object(
  {
    checks: Type.Array(Type.Union([Type.String({ minLength: 1 }), fastCheckObjectSchema]), {
      minItems: 1,
      maxItems: MAX_FAST_CHECKS,
      description: 'Checks to run concurrently (command string or { name?, command, cwd?, timeoutMs? }).',
    }),
    concurrency: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: MAX_CHECK_CONCURRENCY,
        description: 'Maximum concurrent check processes (default 4, max 6).',
      }),
    ),
    failFast: Type.Optional(
      Type.Boolean({
        description: 'Abort remaining/pending checks once any check fails (default false).',
      }),
    ),
    timeoutMs: Type.Optional(
      Type.Integer({
        minimum: 1_000,
        maximum: MAX_CHECK_TIMEOUT_MS,
        description: 'Default timeout per check in milliseconds (default 60000, max 300000).',
      }),
    ),
    maxBytes: Type.Optional(
      Type.Integer({
        minimum: 512,
        maximum: 65_536,
        description: 'Maximum UTF-8 byte budget for the inline response (default 8800).',
      }),
    ),
  },
  { additionalProperties: false },
)

export type FastChecksInput = Static<typeof fastChecksParameters>

export interface IFastChecksOptions extends IFastToolRunOptions {
  signal?: AbortSignal
}

export type CheckExecutionStatus = 'passed' | 'failed' | 'timed_out' | 'aborted' | 'skipped' | 'error'

export interface ICheckItemResult {
  name: string
  command: string
  cwd: string
  status: CheckExecutionStatus
  exitCode: number | null
  durationMs: number
  output: string
  rawBytes: number
  captureTruncatedBytes: number
}

export interface IFastChecksResult {
  text: string
  bytes: number
  fullBytes: number
  truncated: boolean
  spillPath: string | undefined
  total: number
  passed: number
  failed: number
  timedOut: number
  errored: number
  skipped: number
  aborted: number
  allPassed: boolean
  results: ICheckItemResult[]
}

function sendProcessGroupSignal(child: ChildProcess, sig: NodeJS.Signals): void {
  const pid = child.pid
  if (process.platform !== 'win32' && typeof pid === 'number' && pid > 0) {
    try {
      process.kill(-pid, sig)
      return
    } catch {
      // Fall through to direct child kill when process group already exited.
    }
  }
  try {
    child.kill(sig)
  } catch {
    // Ignore already-exited child.
  }
}

function terminateProcessGroup(child: ChildProcess): NodeJS.Timeout {
  sendProcessGroupSignal(child, 'SIGTERM')
  const killTimer = setTimeout(() => {
    sendProcessGroupSignal(child, 'SIGKILL')
  }, KILL_GRACE_MS)
  killTimer.unref()
  return killTimer
}

function executeVerifiedCheck(
  verified: IVerifiedCheckCommand,
  timeoutMs: number,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
): Promise<ICheckItemResult> {
  if (signal.aborted) {
    return Promise.resolve({
      name: verified.name,
      command: verified.command,
      cwd: verified.displayCwd,
      status: 'aborted',
      exitCode: null,
      durationMs: 0,
      output: '(aborted before start)',
      rawBytes: utf8ByteLength('(aborted before start)'),
      captureTruncatedBytes: 0,
    })
  }

  return new Promise<ICheckItemResult>((resolvePromise) => {
    const startMs = Date.now()
    const chunks: Buffer[] = []
    let capturedBytes = 0
    let captureTruncatedBytes = 0
    let timedOut = false
    let aborted = false
    let settled = false
    let killGraceTimer: NodeJS.Timeout | undefined

    const child = spawn(verified.argv[0]!, verified.argv.slice(1), {
      cwd: verified.cwd,
      env,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const appendChunk = (chunk: Buffer) => {
      const remaining = MAX_CAPTURE_BYTES_PER_CHECK - capturedBytes
      if (remaining > 0) {
        if (chunk.length <= remaining) {
          chunks.push(chunk)
          capturedBytes += chunk.length
        } else {
          chunks.push(chunk.subarray(0, remaining))
          capturedBytes += remaining
          captureTruncatedBytes += chunk.length - remaining
        }
      } else {
        captureTruncatedBytes += chunk.length
      }
    }

    child.stdout?.on('data', appendChunk)
    child.stderr?.on('data', appendChunk)

    const onTimeout = () => {
      timedOut = true
      if (!killGraceTimer) {
        killGraceTimer = terminateProcessGroup(child)
      }
    }

    const onAbort = () => {
      aborted = true
      if (!killGraceTimer) {
        killGraceTimer = terminateProcessGroup(child)
      }
    }

    const timeoutTimer = setTimeout(onTimeout, timeoutMs)
    timeoutTimer.unref()
    signal.addEventListener('abort', onAbort, { once: true })

    const cleanup = () => {
      clearTimeout(timeoutTimer)
      if (killGraceTimer !== undefined) {
        clearTimeout(killGraceTimer)
        killGraceTimer = undefined
      }
      signal.removeEventListener('abort', onAbort)
    }

    const finish = (status: CheckExecutionStatus, exitCode: number | null, extraMessage?: string) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()

      let output = Buffer.concat(chunks).toString('utf8')
      if (extraMessage) {
        output = output.length > 0 ? `${output}\n${extraMessage}` : extraMessage
      }
      const durationMs = Math.max(0, Date.now() - startMs)
      resolvePromise({
        name: verified.name,
        command: verified.command,
        cwd: verified.displayCwd,
        status,
        exitCode,
        durationMs,
        output,
        rawBytes: utf8ByteLength(output) + captureTruncatedBytes,
        captureTruncatedBytes,
      })
    }

    child.on('error', (error) => {
      const message = `Spawn error: ${error.message}`
      finish('error', null, message)
    })

    child.on('close', (code, exitSignal) => {
      if (timedOut) {
        finish('timed_out', code, `[timed out after ${timeoutMs}ms]`)
        return
      }
      if (aborted) {
        finish('aborted', code, `[aborted${exitSignal ? `: ${exitSignal}` : ''}]`)
        return
      }
      if (code === 0) {
        finish('passed', 0)
        return
      }
      const signalNote = exitSignal ? `[terminated by signal ${exitSignal}]` : undefined
      finish('failed', code, signalNote)
    })
  })
}

function formatStatusTag(status: CheckExecutionStatus): string {
  switch (status) {
    case 'passed':
      return 'PASS'
    case 'failed':
      return 'FAIL'
    case 'timed_out':
      return 'TIMEOUT'
    case 'error':
      return 'ERROR'
    case 'aborted':
      return 'ABORT'
    case 'skipped':
      return 'SKIP'
  }
}

interface IRenderingCheckSection {
  index: number
  status: CheckExecutionStatus
  header: string
  body: string
  shortName: string
}

function fitChecksReportInline(
  summaryLine: string,
  sections: readonly IRenderingCheckSection[],
  budgetBytes: number,
): { text: string } {
  const fullRendered = [summaryLine, ...sections.map((s) => `${s.header}\n${s.body}`)].join('\n\n')
  if (utf8ByteLength(fullRendered) <= budgetBytes) {
    return { text: fullRendered }
  }

  const summaryBytes = utf8ByteLength(summaryLine)
  const separatorBytes = utf8ByteLength('\n\n') * sections.length
  const headersBytes = sections.reduce((sum, s) => sum + utf8ByteLength(`${s.header}\n`), 0)
  const availableBodyBudget = budgetBytes - summaryBytes - separatorBytes - headersBytes

  if (availableBodyBudget <= 0) {
    const headerOnly = [summaryLine, ...sections.map((s) => s.header)].join('\n\n')
    return { text: sliceUtf8Bytes(headerOnly, budgetBytes) }
  }

  const bodySizes = sections.map((s) => utf8ByteLength(s.body))
  const nonPassingIndices: number[] = []
  const passingIndices: number[] = []
  for (let i = 0; i < sections.length; i += 1) {
    if (sections[i]!.status === 'passed') {
      passingIndices.push(i)
    } else {
      nonPassingIndices.push(i)
    }
  }

  const perBodyBudgets = new Array<number>(sections.length).fill(0)
  if (nonPassingIndices.length > 0 && passingIndices.length > 0) {
    const passReserveCap = Math.min(passingIndices.length * 256, Math.floor(availableBodyBudget * 0.15))
    const passBudgets = computeWaterFillBudgets(
      passingIndices.map((idx) => bodySizes[idx]!),
      passReserveCap,
    )
    let usedByPassing = 0
    for (let i = 0; i < passingIndices.length; i += 1) {
      const targetIdx = passingIndices[i]!
      const alloc = passBudgets[i] ?? 0
      perBodyBudgets[targetIdx] = alloc
      usedByPassing += alloc
    }
    const failBudget = Math.max(0, availableBodyBudget - usedByPassing)
    const failBudgets = computeWaterFillBudgets(
      nonPassingIndices.map((idx) => bodySizes[idx]!),
      failBudget,
    )
    for (let i = 0; i < nonPassingIndices.length; i += 1) {
      const targetIdx = nonPassingIndices[i]!
      perBodyBudgets[targetIdx] = failBudgets[i] ?? 0
    }
  } else {
    const uniform = computeWaterFillBudgets(bodySizes, availableBodyBudget)
    for (let i = 0; i < sections.length; i += 1) {
      perBodyBudgets[i] = uniform[i] ?? 0
    }
  }

  const renderedSections = sections.map((section, idx) => {
    const budget = perBodyBudgets[idx] ?? 0
    const foldedBody =
      utf8ByteLength(section.body) <= budget
        ? section.body
        : foldHeadTailUtf8(section.body, budget, { headRatio: 0.3, label: section.shortName }).text
    return `${section.header}\n${foldedBody}`
  })

  let combined = [summaryLine, ...renderedSections].join('\n\n')
  if (utf8ByteLength(combined) > budgetBytes) {
    combined = sliceUtf8Bytes(combined, budgetBytes)
  }
  return { text: combined }
}

/**
 * Run up to 12 checks concurrently with fail-closed PSS bash authorization,
 * process-group cancellation, Head-Tail output folding, and spill overflow.
 */
export async function runFastChecks(
  input: FastChecksInput,
  options: IFastChecksOptions,
): Promise<IFastChecksResult> {
  if (options.signal?.aborted) {
    throw new Error('Aborted')
  }

  const service = assertFastToolAuthorized('mh_fast_run_checks', options.sessionId, options.approvals)
  const maxBytes = input.maxBytes ?? DEFAULT_INLINE_MAX_BYTES
  const concurrency = Math.min(
    MAX_CHECK_CONCURRENCY,
    Math.max(1, input.concurrency ?? DEFAULT_CHECK_CONCURRENCY),
  )
  const defaultTimeoutMs = Math.min(
    MAX_CHECK_TIMEOUT_MS,
    Math.max(1_000, input.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS),
  )
  const failFast = input.failFast === true

  if (!Array.isArray(input.checks) || input.checks.length === 0) {
    throw new Error('mh_fast_run_checks: checks must be a non-empty array')
  }
  if (input.checks.length > MAX_FAST_CHECKS) {
    throw new Error(`mh_fast_run_checks: at most ${MAX_FAST_CHECKS} checks allowed per call`)
  }

  // Whole-batch preflight: verify EVERY command against PSS bash + operand + cwd rules before spawning.
  const preparedChecks = input.checks.map((raw) => {
    const spec =
      typeof raw === 'string'
        ? { command: raw }
        : { name: raw.name, command: raw.command, cwd: raw.cwd, timeoutMs: raw.timeoutMs }
    const verified = assertFastCheckCommandAllowed(spec, options.cwd, service)
    const timeoutMs =
      typeof raw === 'object' && raw.timeoutMs !== undefined
        ? Math.min(MAX_CHECK_TIMEOUT_MS, Math.max(1_000, raw.timeoutMs))
        : defaultTimeoutMs
    return { verified, timeoutMs }
  })

  const results = new Array<ICheckItemResult | undefined>(preparedChecks.length)
  const failFastController = new AbortController()
  const childController = new AbortController()
  const abortChild = () => childController.abort()

  if (options.signal?.aborted) {
    childController.abort()
  } else {
    options.signal?.addEventListener('abort', abortChild, { once: true })
  }
  failFastController.signal.addEventListener('abort', abortChild, { once: true })

  let nextIndex = 0
  let failFastTriggered = false
  const env = options.env ?? process.env

  try {
    const workerCount = Math.min(concurrency, preparedChecks.length)
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        if (options.signal?.aborted || failFastController.signal.aborted) {
          break
        }
        const idx = nextIndex
        if (idx >= preparedChecks.length) {
          break
        }
        nextIndex += 1
        const item = preparedChecks[idx]!
        const result = await executeVerifiedCheck(item.verified, item.timeoutMs, childController.signal, env)
        results[idx] = result
        if (failFast && result.status !== 'passed') {
          failFastTriggered = true
          failFastController.abort()
        }
      }
    })

    await Promise.all(workers)
  } finally {
    options.signal?.removeEventListener('abort', abortChild)
    failFastController.signal.removeEventListener('abort', abortChild)
  }

  if (options.signal?.aborted) {
    throw new Error('Aborted')
  }

  const finalResults: ICheckItemResult[] = preparedChecks.map((item, idx) => {
    const existing = results[idx]
    if (existing) {
      return existing
    }
    const output = failFastTriggered ? '(skipped due to failFast)' : '(skipped)'
    return {
      name: item.verified.name,
      command: item.verified.command,
      cwd: item.verified.displayCwd,
      status: 'skipped',
      exitCode: null,
      durationMs: 0,
      output,
      rawBytes: utf8ByteLength(output),
      captureTruncatedBytes: 0,
    }
  })

  let passed = 0
  let failed = 0
  let timedOut = 0
  let errored = 0
  let skipped = 0
  let aborted = 0

  for (const res of finalResults) {
    switch (res.status) {
      case 'passed':
        passed += 1
        break
      case 'failed':
        failed += 1
        break
      case 'timed_out':
        timedOut += 1
        break
      case 'error':
        errored += 1
        break
      case 'skipped':
        skipped += 1
        break
      case 'aborted':
        aborted += 1
        break
    }
  }

  const summaryLine = `[mh_fast_run_checks] total=${finalResults.length} passed=${passed} failed=${failed} timedOut=${timedOut} errored=${errored} skipped=${skipped} aborted=${aborted}`

  const sections: IRenderingCheckSection[] = finalResults.map((res, index) => {
    const tag = formatStatusTag(res.status)
    const exitLabel = res.exitCode === null ? '-' : String(res.exitCode)
    const cwdSuffix = res.cwd === '.' ? '' : `, cwd=${res.cwd}`
    const header = `=== [${tag}] ${res.name} (exit=${exitLabel}, ${res.durationMs}ms${cwdSuffix}) ===`
    let body = res.output.length > 0 ? res.output : '(no output)'
    if (res.captureTruncatedBytes > 0) {
      body = `${body}\n... [raw process output capped at 2 MiB; ${res.captureTruncatedBytes} B omitted]`
    }
    return {
      index,
      status: res.status,
      header,
      body,
      shortName: res.name.slice(0, 24),
    }
  })

  const fullText = [summaryLine, ...sections.map((s) => `${s.header}\n${s.body}`)].join('\n\n')
  const finalized = finalizeWithOptionalSpill(
    fullText,
    (budgetBytes) => fitChecksReportInline(summaryLine, sections, budgetBytes),
    maxBytes,
    'checks',
    options,
  )

  return {
    ...finalized,
    total: finalResults.length,
    passed,
    failed,
    timedOut,
    errored,
    skipped,
    aborted,
    allPassed: failed === 0 && timedOut === 0 && errored === 0 && skipped === 0 && aborted === 0,
    results: finalResults,
  }
}
