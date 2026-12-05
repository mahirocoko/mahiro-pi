/**
 * Multi-file atomic search-and-replace editor (`mh_fast_apply_edits`) for mahiro-fast.
 * Enforces whole-batch secret-paths + `.git` + PSS + TOCTOU stat guards and automatic rollback.
 */

import { randomBytes } from 'node:crypto'
import {
  type BigIntStats,
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import type { Static } from 'typebox'
import { Type } from 'typebox'
import { DEFAULT_INLINE_MAX_BYTES, fitSectionsToByteBudget } from './budget.ts'
import type { IFileStatFingerprint, IVerifiedTextFileWithStat } from './security.ts'
import {
  assertFastToolAuthorized,
  assertFastWritePathAllowed,
  MAX_FAST_TEXT_FILE_BYTES,
  readVerifiedTextFileWithStat,
} from './security.ts'
import type { IFastToolRunOptions } from './slices.ts'
import { finalizeWithOptionalSpill } from './spill.ts'

export const MAX_FAST_EDITS = 24
const MAX_HUNK_PREVIEW_LINES = 16

export const fastEditItemSchema = Type.Object(
  {
    path: Type.String({
      minLength: 1,
      description: 'Existing workspace file path to edit.',
    }),
    oldText: Type.String({
      minLength: 1,
      description: 'Exact text to replace cleanly within the file.',
    }),
    newText: Type.String({
      description: 'Replacement text (may be empty to delete oldText).',
    }),
    replaceAll: Type.Optional(
      Type.Boolean({
        description:
          'Replace every non-overlapping match in the file (default false: requires unique match).',
      }),
    ),
    expectedOccurrences: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 10_000,
        description: 'Optional exact occurrence count assertion before replacing.',
      }),
    ),
  },
  { additionalProperties: false },
)

export const fastApplyEditsParameters = Type.Object(
  {
    edits: Type.Array(fastEditItemSchema, {
      minItems: 1,
      maxItems: MAX_FAST_EDITS,
      description: 'Ordered list of exact text replacements across one or more workspace files.',
    }),
    dryRun: Type.Optional(
      Type.Boolean({
        description: 'Validate and preview edits without modifying any files on disk.',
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

export type FastApplyEditsInput = Static<typeof fastApplyEditsParameters>

export interface IFastApplyEditsOptions extends IFastToolRunOptions {
  signal?: AbortSignal
  /** Internal test seam invoked right before committing each staged file index. */
  _beforeCommitFile?: (displayPath: string, index: number) => void
}

export interface IFastApplyEditsResult {
  text: string
  bytes: number
  fullBytes: number
  truncated: boolean
  spillPath: string | undefined
  dryRun: boolean
  filesModified: number
  editsApplied: number
  totalReplacements: number
}

interface IHunkRecord {
  editIndex: number
  replacements: number
  oldText: string
  newText: string
}

interface IStagedFileState {
  verified: IVerifiedTextFileWithStat
  originalBuffer: Buffer
  originalStat: IFileStatFingerprint
  currentText: string
  hunks: IHunkRecord[]
  totalReplacements: number
}

interface IPreparedCommitFile {
  staged: IStagedFileState
  nextBuffer: Buffer
  addedLines: number
  removedLines: number
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0
  let pos = 0
  while (true) {
    const idx = haystack.indexOf(needle, pos)
    if (idx === -1) {
      break
    }
    count += 1
    pos = idx + needle.length
  }
  return count
}

function splitPreviewLines(text: string): string[] {
  if (text.length === 0) {
    return []
  }
  return text.split(/\r?\n/)
}

function formatHunkPreview(hunk: IHunkRecord): { text: string; added: number; removed: number } {
  const oldLines = splitPreviewLines(hunk.oldText)
  const newLines = splitPreviewLines(hunk.newText)
  const added = newLines.length * hunk.replacements
  const removed = oldLines.length * hunk.replacements

  const rendered: string[] = [`@@ edit #${hunk.editIndex + 1} (x${hunk.replacements}) @@`]
  const oldShown = oldLines.slice(0, MAX_HUNK_PREVIEW_LINES)
  for (const line of oldShown) {
    rendered.push(`- ${line}`)
  }
  if (oldLines.length > oldShown.length) {
    rendered.push(`- ... (${oldLines.length - oldShown.length} more removed line(s))`)
  }

  const newShown = newLines.slice(0, MAX_HUNK_PREVIEW_LINES)
  for (const line of newShown) {
    rendered.push(`+ ${line}`)
  }
  if (newLines.length > newShown.length) {
    rendered.push(`+ ... (${newLines.length - newShown.length} more added line(s))`)
  }

  return {
    text: rendered.join('\n'),
    added,
    removed,
  }
}

function assertStatMatches(actual: BigIntStats, expected: IFileStatFingerprint, pathLabel: string): void {
  if (actual.isSymbolicLink() || !actual.isFile()) {
    throw new Error(`Refusing non-regular file or symlink during commit: ${pathLabel}`)
  }
  if (
    actual.dev !== expected.dev ||
    actual.ino !== expected.ino ||
    actual.size !== expected.size ||
    actual.mtimeNs !== expected.mtimeNs
  ) {
    throw new Error(`Concurrent modification detected (TOCTOU) for ${pathLabel}`)
  }
}

function atomicReplaceFile(
  realPath: string,
  buffer: Buffer,
  mode: number,
  expectedStat?: IFileStatFingerprint,
): void {
  const pre = lstatSync(realPath, { bigint: true })
  if (expectedStat) {
    assertStatMatches(pre, expectedStat, realPath)
  } else if (pre.isSymbolicLink() || !pre.isFile()) {
    throw new Error(`Refusing non-regular file or symlink during rollback: ${realPath}`)
  }

  const parentDir = dirname(realPath)
  const tmpPath = join(parentDir, `.mahiro-fast-tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  const fileMode = mode & 0o777
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0)
  let fd: number | undefined
  let renamed = false

  try {
    fd = openSync(tmpPath, flags, fileMode)
    fchmodSync(fd, fileMode)
    let written = 0
    while (written < buffer.length) {
      written += writeSync(fd, buffer, written, buffer.length - written)
    }
    try {
      fsyncSync(fd)
    } catch {
      // Best-effort fsync for portability across filesystems.
    }
    closeSync(fd)
    fd = undefined

    if (expectedStat) {
      assertStatMatches(lstatSync(realPath, { bigint: true }), expectedStat, realPath)
    } else {
      const checkStat = lstatSync(realPath)
      if (checkStat.isSymbolicLink() || !checkStat.isFile()) {
        throw new Error(`Refusing symlink or non-regular file during rollback: ${realPath}`)
      }
    }

    renameSync(tmpPath, realPath)
    renamed = true
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close cleanup failure.
      }
    }
    if (!renamed) {
      try {
        unlinkSync(tmpPath)
      } catch {
        // Ignore temp unlink failure.
      }
    }
  }
}

/**
 * Validate, stage, atomically commit, and roll back multi-file search-and-replace edits on failure.
 */
export async function runFastApplyEdits(
  input: FastApplyEditsInput,
  options: IFastApplyEditsOptions,
): Promise<IFastApplyEditsResult> {
  if (options.signal?.aborted) {
    throw new Error('Aborted')
  }

  const service = assertFastToolAuthorized('mh_fast_apply_edits', options.sessionId, options.approvals)
  const maxBytes = input.maxBytes ?? DEFAULT_INLINE_MAX_BYTES
  const isDryRun = input.dryRun === true

  if (!Array.isArray(input.edits) || input.edits.length === 0) {
    throw new Error('mh_fast_apply_edits: edits must be a non-empty array')
  }
  if (input.edits.length > MAX_FAST_EDITS) {
    throw new Error(`mh_fast_apply_edits: at most ${MAX_FAST_EDITS} edits allowed per call`)
  }

  for (let i = 0; i < input.edits.length; i += 1) {
    const item = input.edits[i]!
    if (typeof item.oldText !== 'string' || item.oldText.length === 0) {
      throw new Error(`Edit #${i + 1} (${item.path}): oldText must be a non-empty string`)
    }
    if (typeof item.newText !== 'string') {
      throw new Error(`Edit #${i + 1} (${item.path}): newText must be a string`)
    }
    if (item.oldText === item.newText) {
      throw new Error(`Edit #${i + 1} (${item.path}): oldText and newText are identical`)
    }
    if (
      item.expectedOccurrences !== undefined &&
      (!Number.isInteger(item.expectedOccurrences) || item.expectedOccurrences < 1)
    ) {
      throw new Error(`Edit #${i + 1} (${item.path}): expectedOccurrences must be a positive integer`)
    }
    if (item.replaceAll === false && item.expectedOccurrences !== undefined && item.expectedOccurrences > 1) {
      throw new Error(
        `Edit #${i + 1} (${item.path}): replaceAll=false conflicts with expectedOccurrences=${item.expectedOccurrences}`,
      )
    }
  }

  // Phase A1: Whole-batch path & PSS authorization before reading or touching any file.
  const verifiedTargets = input.edits.map((item) =>
    assertFastWritePathAllowed(item.path, options.cwd, service, options.approvals),
  )

  // Phase A2: Deduplicate targets by canonical path and load raw bytes + stat fingerprints.
  const stagedByRealPath = new Map<string, IStagedFileState>()
  const orderedStates: IStagedFileState[] = []
  for (const verified of verifiedTargets) {
    if (stagedByRealPath.has(verified.realPath)) {
      continue
    }
    const fileWithStat = readVerifiedTextFileWithStat(verified)
    const state: IStagedFileState = {
      verified: fileWithStat,
      originalBuffer: fileWithStat.rawBuffer,
      originalStat: fileWithStat.stat,
      currentText: fileWithStat.text,
      hunks: [],
      totalReplacements: 0,
    }
    stagedByRealPath.set(verified.realPath, state)
    orderedStates.push(state)
  }

  // Phase A3: Validate every replacement in memory sequentially per target file.
  let editsApplied = 0
  let totalReplacements = 0
  for (let i = 0; i < input.edits.length; i += 1) {
    const item = input.edits[i]!
    const verified = verifiedTargets[i]!
    const state = stagedByRealPath.get(verified.realPath)!
    const count = countOccurrences(state.currentText, item.oldText)

    if (count === 0) {
      const crlfHint =
        state.currentText.includes('\r\n') && !item.oldText.includes('\r\n')
          ? ' (file uses CRLF line endings)'
          : ''
      throw new Error(`Edit #${i + 1} (${verified.displayPath}): oldText not found${crlfHint}`)
    }

    if (item.expectedOccurrences !== undefined) {
      if (count !== item.expectedOccurrences) {
        throw new Error(
          `Edit #${i + 1} (${verified.displayPath}): expected ${item.expectedOccurrences} occurrence(s), found ${count}`,
        )
      }
    } else if (item.replaceAll !== true && count > 1) {
      throw new Error(
        `Edit #${i + 1} (${verified.displayPath}): oldText matched ${count} times; provide more context or set replaceAll: true`,
      )
    }

    state.currentText = state.currentText.split(item.oldText).join(item.newText)
    state.hunks.push({
      editIndex: i,
      replacements: count,
      oldText: item.oldText,
      newText: item.newText,
    })
    state.totalReplacements += count
    editsApplied += 1
    totalReplacements += count
  }

  const preparedFiles: IPreparedCommitFile[] = []
  const sections: Array<{ header?: string; body: string }> = []

  for (const state of orderedStates) {
    const nextBuffer = Buffer.from(state.currentText, 'utf8')
    if (nextBuffer.length > MAX_FAST_TEXT_FILE_BYTES) {
      throw new Error(
        `Modified file exceeds ${Math.round(MAX_FAST_TEXT_FILE_BYTES / (1024 * 1024))} MiB limit: ${state.verified.displayPath}`,
      )
    }
    const netChanged = !nextBuffer.equals(state.originalBuffer)
    let addedLines = 0
    let removedLines = 0
    const hunkTexts: string[] = []
    for (const hunk of state.hunks) {
      const preview = formatHunkPreview(hunk)
      addedLines += preview.added
      removedLines += preview.removed
      hunkTexts.push(preview.text)
    }

    if (netChanged) {
      preparedFiles.push({
        staged: state,
        nextBuffer,
        addedLines,
        removedLines,
      })
    }

    const prefix = isDryRun ? (netChanged ? 'DRY' : 'NOOP') : netChanged ? 'M' : 'NOOP'
    sections.push({
      header: `${prefix} ${state.verified.displayPath} (${state.hunks.length} edit(s), ${state.totalReplacements} replacement(s), +${addedLines}/-${removedLines} lines)`,
      body: netChanged ? hunkTexts.join('\n') : '(sequential edits resulted in no net byte changes)',
    })
  }

  const summaryHeader = isDryRun
    ? `[mh_fast_apply_edits dry-run] ${preparedFiles.length} file(s) planned (0 modified on disk), ${editsApplied} edit(s), ${totalReplacements} replacement(s)`
    : `[mh_fast_apply_edits] ${preparedFiles.length} file(s) modified, ${editsApplied} edit(s), ${totalReplacements} replacement(s)`

  const allSections = [{ body: summaryHeader }, ...sections]
  const fullText = allSections
    .map((section) => (section.header ? `${section.header}\n${section.body}` : section.body))
    .join('\n\n')

  if (options.signal?.aborted) {
    throw new Error('Aborted')
  }

  // Phase B: Atomic commit with TOCTOU stat verification and full reverse rollback on any error.
  if (!isDryRun && preparedFiles.length > 0) {
    const committed: IPreparedCommitFile[] = []
    try {
      for (let i = 0; i < preparedFiles.length; i += 1) {
        const entry = preparedFiles[i]!
        options._beforeCommitFile?.(entry.staged.verified.displayPath, i)
        atomicReplaceFile(
          entry.staged.verified.realPath,
          entry.nextBuffer,
          entry.staged.originalStat.mode,
          entry.staged.originalStat,
        )
        committed.push(entry)
      }
    } catch (error) {
      const failedPath = preparedFiles[committed.length]?.staged.verified.displayPath ?? 'unknown'
      const causeMessage = error instanceof Error ? error.message : String(error)
      const rollbackFailures: string[] = []
      for (let i = committed.length - 1; i >= 0; i -= 1) {
        const entry = committed[i]!
        try {
          atomicReplaceFile(
            entry.staged.verified.realPath,
            entry.staged.originalBuffer,
            entry.staged.originalStat.mode,
          )
        } catch (rbError) {
          rollbackFailures.push(
            `${entry.staged.verified.displayPath}: ${rbError instanceof Error ? rbError.message : String(rbError)}`,
          )
        }
      }
      if (rollbackFailures.length === 0) {
        throw new Error(
          `Failed to apply edits at ${failedPath}: ${causeMessage}; rolled back ${committed.length} file(s)`,
        )
      }
      throw new Error(
        `Failed to apply edits at ${failedPath}: ${causeMessage}; WARNING: rollback failed for [${rollbackFailures.join('; ')}]`,
      )
    }
  }

  const finalized = finalizeWithOptionalSpill(
    fullText,
    (budgetBytes) => fitSectionsToByteBudget(allSections, budgetBytes),
    maxBytes,
    'edits',
    options,
  )

  return {
    ...finalized,
    dryRun: isDryRun,
    filesModified: isDryRun ? 0 : preparedFiles.length,
    editsApplied,
    totalReplacements,
  }
}
