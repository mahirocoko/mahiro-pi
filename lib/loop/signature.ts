import { createHash } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'
import type { ILoopCheckOutcome } from './types.ts'

const MAX_SIGNATURE_EXCERPT_BYTES = 1024
const PRIMARY_FAILURE_STATUSES: ReadonlySet<ILoopCheckOutcome['status']> = new Set([
  'failed',
  'timed_out',
  'error',
])

export function sliceLoopUtf8(text: string, maxBytes: number): string {
  let end = 0
  let used = 0
  for (const character of text) {
    used += Buffer.byteLength(character)
    if (used > maxBytes) break
    end += character.length
  }
  return text.slice(0, end)
}

export function normalizeFailureText(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\b\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:[Zz]|[+-]\d{2}:?\d{2})?/g, ' ')
    .replace(/(?<![\w/:])\d{2}:\d{2}:\d{2}(?:\.\d+)?(?![\w/:])/g, ' ')
    .replace(/\bduration_ms(?:\s*[:=]\s*|\s+)\d+(?:\.\d+)?\b/gi, ' ')
    .replace(/(?<![\w/.:\\-])\d+(?:\.\d+)?\s?(?:ms|s)(?![\w/.:\\-])/gi, ' ')
    .replace(/(?<![\w./-])\/(?:private\/)?(?:tmp|var\/folders)\/[^\s:"'<>()[\]{},;]+/g, '<temp>')
    .replace(/\s+/g, ' ')
    .trim()
}

export function computeFailureSignature(checks: readonly ILoopCheckOutcome[]): string | undefined {
  const primary = checks.filter((check) => PRIMARY_FAILURE_STATUSES.has(check.status))
  const failures = (primary.length ? primary : checks.filter((check) => check.status !== 'passed')).map(
    ({ name, status, exitCode, output }) => [
      name,
      status,
      exitCode,
      sliceLoopUtf8(normalizeFailureText(output), MAX_SIGNATURE_EXCERPT_BYTES),
    ],
  )
  if (!failures.length) return
  return createHash('sha256').update(JSON.stringify(failures)).digest('hex').slice(0, 16)
}
