/**
 * Targeted multi-file outline and line-slice readers for mahiro-fast.
 * Enforces whole-batch secret-paths + PSS + O_NOFOLLOW verification and <= 8.8 KB UTF-8 budget.
 */

import type { Static } from 'typebox'
import { Type } from 'typebox'
import {
  DEFAULT_INLINE_MAX_BYTES,
  fitSectionsToByteBudget,
  sliceUtf8Bytes,
  utf8ByteLength,
} from './budget.ts'
import { extractFileOutline, packOutlineToBudget } from './outline.ts'
import type { IFastApprovalLedger, IVerifiedReadPath, IVerifiedTextFile } from './security.ts'
import { assertFastReadPathAllowed, assertFastToolAuthorized, readVerifiedTextFile } from './security.ts'
import type { ISpillOptions } from './spill.ts'
import { writeSpillFile } from './spill.ts'

const MAX_DEFAULT_SLICE_LINES = 200
const READ_CONCURRENCY = 6

export const fastOutlineParameters = Type.Object(
  {
    paths: Type.Array(Type.String({ minLength: 1 }), {
      minItems: 1,
      maxItems: 24,
      description: 'Workspace-relative or absolute paths within the active workspace to outline.',
    }),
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

export type FastOutlineInput = Static<typeof fastOutlineParameters>

export const fastSliceObjectSchema = Type.Object(
  {
    path: Type.String({ minLength: 1, description: 'File path (may include :start-end shorthand).' }),
    startLine: Type.Optional(Type.Integer({ minimum: 1 })),
    endLine: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
)

export const fastSlicesParameters = Type.Object(
  {
    slices: Type.Array(Type.Union([Type.String({ minLength: 1 }), fastSliceObjectSchema]), {
      minItems: 1,
      maxItems: 24,
      description: 'List of slices as "path:start-end" strings or { path, startLine, endLine } objects.',
    }),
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

export type FastSlicesInput = Static<typeof fastSlicesParameters>

export interface IParsedSliceSpec {
  path: string
  startLine: number
  endLine: number
}

export interface IFastToolRunOptions {
  cwd: string
  sessionId: string | undefined
  approvals?: IFastApprovalLedger
  spillDir?: string
  allowSpill?: boolean
  env?: NodeJS.ProcessEnv
}

export interface IFastReadResult {
  text: string
  bytes: number
  fullBytes: number
  truncated: boolean
  spillPath: string | undefined
  filesRead: number
}

/** Parse either "path:start-end" shorthand or an explicit { path, startLine, endLine } descriptor. */
export function parseSliceSpec(
  spec: string | { path: string; startLine?: number; endLine?: number },
): IParsedSliceSpec {
  if (typeof spec === 'string') {
    const trimmed = spec.trim()
    const match = trimmed.match(/^(.*?):(\d+)(?:-(\d*))?$/)
    if (!match || !match[1]) {
      return {
        path: trimmed,
        startLine: 1,
        endLine: MAX_DEFAULT_SLICE_LINES,
      }
    }
    const startLine = Number.parseInt(match[2]!, 10)
    const endRaw = match[3]
    const endLine =
      endRaw === undefined
        ? startLine
        : endRaw.length === 0
          ? startLine + MAX_DEFAULT_SLICE_LINES - 1
          : Number.parseInt(endRaw, 10)
    if (!Number.isInteger(startLine) || startLine < 1 || !Number.isInteger(endLine) || endLine < 1) {
      throw new Error(`Invalid line range in slice: ${spec}`)
    }
    if (startLine > endLine) {
      throw new Error(`Slice startLine (${startLine}) exceeds endLine (${endLine}): ${spec}`)
    }
    return { path: match[1], startLine, endLine }
  }

  if (spec.startLine !== undefined && (!Number.isInteger(spec.startLine) || spec.startLine < 1)) {
    throw new Error(`Invalid startLine (${spec.startLine}) in slice: ${spec.path}`)
  }
  if (spec.endLine !== undefined && (!Number.isInteger(spec.endLine) || spec.endLine < 1)) {
    throw new Error(`Invalid endLine (${spec.endLine}) in slice: ${spec.path}`)
  }

  if (spec.startLine === undefined && spec.endLine === undefined) {
    return parseSliceSpec(spec.path)
  }

  const startLine = spec.startLine ?? 1
  const endLine = spec.endLine ?? startLine + MAX_DEFAULT_SLICE_LINES - 1
  if (startLine > endLine) {
    throw new Error(`Slice startLine (${startLine}) exceeds endLine (${endLine}): ${spec.path}`)
  }
  return {
    path: spec.path.trim(),
    startLine,
    endLine,
  }
}

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R> | R,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++
      results[idx] = await worker(items[idx]!, idx)
    }
  })
  await Promise.all(runners)
  return results
}

function finalizeWithOptionalSpill(
  fullText: string,
  fitInline: (budgetBytes: number) => { text: string },
  maxBytes: number,
  spillPrefix: string,
  options: IFastToolRunOptions,
): { text: string; bytes: number; fullBytes: number; truncated: boolean; spillPath: string | undefined } {
  const fullBytes = utf8ByteLength(fullText)
  if (fullBytes <= maxBytes) {
    return {
      text: fullText,
      bytes: fullBytes,
      fullBytes,
      truncated: false,
      spillPath: undefined,
    }
  }

  let spillPath: string | undefined
  if (options.allowSpill !== false) {
    const spillOpts: ISpillOptions = {
      spillDir: options.spillDir,
      env: options.env,
    }
    spillPath = writeSpillFile(fullText, spillPrefix, spillOpts)?.path
  }

  const footer = spillPath
    ? `\n\n[overflow: ${fullBytes} B > ${maxBytes} B inline cap; full spill: ${spillPath}]`
    : `\n\n[overflow: ${fullBytes} B > ${maxBytes} B inline cap; truncated inline]`
  const footerBytes = utf8ByteLength(footer)
  if (footerBytes >= maxBytes) {
    const clamped = sliceUtf8Bytes(footer.trimStart(), maxBytes)
    return {
      text: clamped,
      bytes: utf8ByteLength(clamped),
      fullBytes,
      truncated: true,
      spillPath,
    }
  }

  const inlineBudget = maxBytes - footerBytes
  const inlineText = fitInline(inlineBudget).text
  let combined = `${inlineText}${footer}`
  if (utf8ByteLength(combined) > maxBytes) {
    const allowedInline = Math.max(0, maxBytes - footerBytes)
    combined = `${sliceUtf8Bytes(inlineText, allowedInline)}${footer}`
    if (utf8ByteLength(combined) > maxBytes) {
      combined = sliceUtf8Bytes(combined, maxBytes)
    }
  }

  return {
    text: combined,
    bytes: utf8ByteLength(combined),
    fullBytes,
    truncated: true,
    spillPath,
  }
}

async function readDistinctVerifiedFiles(
  verifiedList: readonly IVerifiedReadPath[],
): Promise<Map<string, IVerifiedTextFile>> {
  const uniqueByReal = new Map<string, IVerifiedReadPath>()
  for (const verified of verifiedList) {
    if (!uniqueByReal.has(verified.realPath)) {
      uniqueByReal.set(verified.realPath, verified)
    }
  }
  const entries = Array.from(uniqueByReal.values())
  const loaded = await mapBounded(entries, READ_CONCURRENCY, (entry) => readVerifiedTextFile(entry))
  const byRealPath = new Map<string, IVerifiedTextFile>()
  for (const file of loaded) {
    byRealPath.set(file.realPath, file)
  }
  return byRealPath
}

/** Run structural outlining across one or more authorized workspace files. */
export async function runFastOutline(
  input: FastOutlineInput,
  options: IFastToolRunOptions,
): Promise<IFastReadResult> {
  const service = assertFastToolAuthorized('mh_fast_outline', options.sessionId, options.approvals)
  const maxBytes = input.maxBytes ?? DEFAULT_INLINE_MAX_BYTES

  // Whole-batch preflight: verify every requested path before reading any file.
  const verifiedPaths = input.paths.map((rawPath) =>
    assertFastReadPathAllowed(rawPath, options.cwd, service, options.approvals),
  )

  const uniquePaths: IVerifiedReadPath[] = []
  const seenReal = new Set<string>()
  for (const verified of verifiedPaths) {
    if (!seenReal.has(verified.realPath)) {
      seenReal.add(verified.realPath)
      uniquePaths.push(verified)
    }
  }

  const loadedMap = await readDistinctVerifiedFiles(uniquePaths)
  const outlines = uniquePaths.map((verified) => {
    const file = loadedMap.get(verified.realPath)!
    return extractFileOutline(verified.displayPath, file.text)
  })

  const fullPacked = packOutlineToBudget(outlines, Number.MAX_SAFE_INTEGER)
  const finalized = finalizeWithOptionalSpill(
    fullPacked.text,
    (budgetBytes) => packOutlineToBudget(outlines, budgetBytes),
    maxBytes,
    'outline',
    options,
  )

  return {
    ...finalized,
    filesRead: uniquePaths.length,
  }
}

/** Read targeted [startLine, endLine] slices across one or more authorized workspace files. */
export async function runFastSlices(
  input: FastSlicesInput,
  options: IFastToolRunOptions,
): Promise<IFastReadResult> {
  const service = assertFastToolAuthorized('mh_fast_slices', options.sessionId, options.approvals)
  const maxBytes = input.maxBytes ?? DEFAULT_INLINE_MAX_BYTES

  const parsedSpecs = input.slices.map((item) => parseSliceSpec(item))
  // Whole-batch preflight: verify every slice path before reading any file.
  const verifiedSpecs = parsedSpecs.map((spec) => ({
    spec,
    verified: assertFastReadPathAllowed(spec.path, options.cwd, service, options.approvals),
  }))

  const loadedMap = await readDistinctVerifiedFiles(verifiedSpecs.map((entry) => entry.verified))

  const sections = verifiedSpecs.map(({ spec, verified }) => {
    const file = loadedMap.get(verified.realPath)!
    const allLines = file.text.split(/\r?\n/)
    const totalLines = allLines.length
    const startLine = Math.max(1, spec.startLine ?? 1)
    const rawEnd = spec.endLine ?? Math.min(totalLines, startLine + MAX_DEFAULT_SLICE_LINES - 1)
    const endLine = Math.min(totalLines, Math.max(startLine - 1, rawEnd))

    const header = `=== ${verified.displayPath}:L${startLine}-${endLine} (of ${totalLines}) ===`
    if (startLine > totalLines || endLine < startLine) {
      return {
        header,
        body: `(range empty; file has ${totalLines} lines)`,
      }
    }

    const numbered = allLines
      .slice(startLine - 1, endLine)
      .map((line, offset) => `${startLine + offset}| ${line}`)
      .join('\n')

    return {
      header,
      body: numbered,
    }
  })

  const fullText = sections.map((section) => `${section.header}\n${section.body}`).join('\n\n')
  const finalized = finalizeWithOptionalSpill(
    fullText,
    (budgetBytes) => fitSectionsToByteBudget(sections, budgetBytes),
    maxBytes,
    'slices',
    options,
  )

  return {
    ...finalized,
    filesRead: loadedMap.size,
  }
}
