/**
 * Pure UTF-8 byte budget helpers and water-filling section allocator for mahiro-fast.
 * Adapted in clean TypeScript from INK-Q/agy-fast (MIT).
 */

export const DEFAULT_INLINE_MAX_BYTES = 8_800
export const DEFAULT_SNAPSHOT_MAX_BYTES = 1_500
export const DEFAULT_SPILL_FOOTER_RESERVE_BYTES = 320

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** Return the exact UTF-8 byte length of a string. */
export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** Slice a UTF-8 prefix whose byte length never exceeds maxBytes without splitting surrogate pairs. */
export function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) {
    return ''
  }
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text
  }

  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }

  // Avoid cutting inside a UTF-16 surrogate pair at the slice boundary.
  if (lo > 0 && isHighSurrogate(text.charCodeAt(lo - 1))) {
    lo -= 1
  }
  return text.slice(0, lo)
}

/** Slice a UTF-8 suffix whose byte length never exceeds maxBytes without splitting surrogate pairs. */
export function sliceUtf8BytesTail(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) {
    return ''
  }
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text
  }

  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (Buffer.byteLength(text.slice(mid), 'utf8') <= maxBytes) {
      hi = mid
    } else {
      lo = mid + 1
    }
  }

  // Avoid starting in the middle of a UTF-16 surrogate pair.
  if (lo < text.length && isLowSurrogate(text.charCodeAt(lo))) {
    lo += 1
  }
  return text.slice(lo)
}

/** Truncate text to at most maxBytes UTF-8 bytes, preferring line boundaries when possible. */
export function truncateUtf8WithNotice(text: string, maxBytes: number, notice = '\n... [truncated]'): string {
  if (maxBytes <= 0) {
    return ''
  }
  if (utf8ByteLength(text) <= maxBytes) {
    return text
  }

  const noticeBytes = utf8ByteLength(notice)
  if (maxBytes <= noticeBytes) {
    return sliceUtf8Bytes(notice.trimStart(), maxBytes)
  }

  const contentBudget = maxBytes - noticeBytes
  let head = sliceUtf8Bytes(text, contentBudget)
  const lastNewline = head.lastIndexOf('\n')
  if (lastNewline > 0 && lastNewline >= head.length * 0.5) {
    head = head.slice(0, lastNewline)
  }
  return `${head}${notice}`
}

export interface IFoldedHeadTailResult {
  text: string
  bytes: number
  folded: boolean
  omittedBytes: number
  omittedLines: number
}

function countLines(text: string): number {
  if (text.length === 0) {
    return 0
  }
  return text.split('\n').length
}

/**
 * Preserve both the head and tail of oversized output (e.g. command logs and stack traces)
 * within maxBytes UTF-8 bytes without splitting surrogate pairs.
 */
export function foldHeadTailUtf8(
  text: string,
  maxBytes: number,
  options?: { headRatio?: number; label?: string },
): IFoldedHeadTailResult {
  const fullBytes = utf8ByteLength(text)
  if (maxBytes <= 0) {
    return {
      text: '',
      bytes: 0,
      folded: text.length > 0,
      omittedBytes: fullBytes,
      omittedLines: countLines(text),
    }
  }
  if (fullBytes <= maxBytes) {
    return {
      text,
      bytes: fullBytes,
      folded: false,
      omittedBytes: 0,
      omittedLines: 0,
    }
  }

  const rawRatio = options?.headRatio ?? 0.3
  const headRatio = Number.isFinite(rawRatio) ? Math.min(0.7, Math.max(0.1, rawRatio)) : 0.3
  const labelSuffix = options?.label ? `; ${options.label}` : ''
  const makeMarker = (omittedBytes: number, omittedLines: number): string =>
    `\n... [folded ${omittedBytes} B / ${omittedLines} lines${labelSuffix}] ...\n`

  const maxMarkerBytes = utf8ByteLength(makeMarker(fullBytes, countLines(text)))
  const contentBudget = maxBytes - maxMarkerBytes

  if (maxBytes <= 64 || contentBudget < 16) {
    const compactNotice = '... [folded]\n'
    const noticeBytes = utf8ByteLength(compactNotice)
    if (maxBytes <= noticeBytes) {
      const out = sliceUtf8BytesTail(text, maxBytes)
      const omitted = text.slice(0, text.length - out.length)
      return {
        text: out,
        bytes: utf8ByteLength(out),
        folded: true,
        omittedBytes: utf8ByteLength(omitted),
        omittedLines: countLines(omitted),
      }
    }
    const tail = sliceUtf8BytesTail(text, maxBytes - noticeBytes)
    const out = `${compactNotice}${tail}`
    const omitted = text.slice(0, text.length - tail.length)
    return {
      text: out,
      bytes: utf8ByteLength(out),
      folded: true,
      omittedBytes: utf8ByteLength(omitted),
      omittedLines: countLines(omitted),
    }
  }

  const headBudget = Math.floor(contentBudget * headRatio)
  const tailBudget = contentBudget - headBudget

  let head = sliceUtf8Bytes(text, headBudget)
  const lastNewline = head.lastIndexOf('\n')
  if (lastNewline > 0 && lastNewline >= head.length * 0.5) {
    head = head.slice(0, lastNewline)
  }

  const remainingText = text.slice(head.length)
  let tail = sliceUtf8BytesTail(remainingText, tailBudget)
  const firstNewline = tail.indexOf('\n')
  if (firstNewline >= 0 && firstNewline <= tail.length * 0.5 && firstNewline + 1 < tail.length) {
    tail = tail.slice(firstNewline + 1)
  }

  const computeFolded = () => {
    const omitted = text.slice(head.length, text.length - tail.length)
    const omittedBytes = utf8ByteLength(omitted)
    const omittedLines = countLines(omitted)
    const marker = makeMarker(omittedBytes, omittedLines)
    return {
      omittedBytes,
      omittedLines,
      marker,
      combined: `${head}${marker}${tail}`,
    }
  }

  let state = computeFolded()
  for (let pass = 0; pass < 4 && utf8ByteLength(state.combined) > maxBytes; pass += 1) {
    const excess = utf8ByteLength(state.combined) - maxBytes
    const headBytes = utf8ByteLength(head)
    const tailBytes = utf8ByteLength(tail)
    if (headBytes >= excess && headBytes > 0) {
      head = sliceUtf8Bytes(head, Math.max(0, headBytes - excess))
    } else if (tailBytes > 0) {
      tail = sliceUtf8BytesTail(tail, Math.max(0, tailBytes - excess))
    } else {
      break
    }
    state = computeFolded()
  }

  let finalText = state.combined
  let finalBytes = utf8ByteLength(finalText)
  if (finalBytes > maxBytes) {
    finalText = sliceUtf8BytesTail(finalText, maxBytes)
    finalBytes = utf8ByteLength(finalText)
  }

  return {
    text: finalText,
    bytes: finalBytes,
    folded: true,
    omittedBytes: state.omittedBytes,
    omittedLines: state.omittedLines,
  }
}

/**
 * Allocate integer byte budgets across entries via progressive water-filling.
 * Entries smaller than the fair water level receive their full size first; leftover bytes
 * are redistributed evenly among longer entries.
 */
export function computeWaterFillBudgets(sizes: readonly number[], totalBudget: number): number[] {
  const count = sizes.length
  if (count === 0 || totalBudget <= 0) {
    return sizes.map(() => 0)
  }

  const normalized = sizes.map((size) => (Number.isFinite(size) && size > 0 ? Math.floor(size) : 0))
  const result = new Array<number>(count).fill(0)
  const sorted = normalized.map((size, index) => ({ size, index })).sort((a, b) => a.size - b.size)

  let remaining = Math.floor(totalBudget)
  let offset = 0
  while (offset < count && remaining > 0) {
    const active = count - offset
    const level = Math.floor(remaining / active)
    if (level <= 0) {
      // Distribute leftover single bytes deterministically across remaining entries.
      for (let i = offset; i < count && remaining > 0; i += 1) {
        if (sorted[i]!.size > result[sorted[i]!.index]!) {
          result[sorted[i]!.index]! += 1
          remaining -= 1
        }
      }
      break
    }

    const item = sorted[offset]!
    if (item.size <= level) {
      result[item.index] = item.size
      remaining -= item.size
      offset += 1
      continue
    }

    const remainder = remaining - level * active
    for (let i = offset; i < count; i += 1) {
      const idx = sorted[i]!.index
      const extra = i - offset < remainder ? 1 : 0
      result[idx] = Math.min(normalized[idx]!, level + extra)
    }
    remaining = 0
    break
  }

  return result
}

export interface IBudgetSection {
  header?: string
  body: string
}

export interface IFittedSectionsResult {
  text: string
  bytes: number
  truncatedCount: number
}

/** Assemble labeled sections within maxBytes using water-filling across section bodies. */
export function fitSectionsToByteBudget(
  sections: readonly IBudgetSection[],
  maxBytes: number,
  separator = '\n\n',
): IFittedSectionsResult {
  if (sections.length === 0 || maxBytes <= 0) {
    return { text: '', bytes: 0, truncatedCount: 0 }
  }

  const renderedFull = sections
    .map((section) => (section.header ? `${section.header}\n${section.body}` : section.body))
    .join(separator)
  const fullBytes = utf8ByteLength(renderedFull)
  if (fullBytes <= maxBytes) {
    return { text: renderedFull, bytes: fullBytes, truncatedCount: 0 }
  }

  const separatorBytes = utf8ByteLength(separator) * Math.max(0, sections.length - 1)
  const headerBytes = sections.reduce(
    (sum, section) => sum + (section.header ? utf8ByteLength(`${section.header}\n`) : 0),
    0,
  )
  const bodyBudget = Math.max(0, maxBytes - separatorBytes - headerBytes)
  const bodySizes = sections.map((section) => utf8ByteLength(section.body))
  const perBodyBudgets = computeWaterFillBudgets(bodySizes, bodyBudget)

  let truncatedCount = 0
  const fittedParts = sections.map((section, index) => {
    const budget = perBodyBudgets[index] ?? 0
    const body =
      utf8ByteLength(section.body) <= budget
        ? section.body
        : (() => {
            truncatedCount += 1
            return truncateUtf8WithNotice(section.body, budget, '\n... [budget]')
          })()
    return section.header ? `${section.header}\n${body}` : body
  })

  let combined = fittedParts.join(separator)
  if (utf8ByteLength(combined) > maxBytes) {
    combined = truncateUtf8WithNotice(combined, maxBytes, '\n... [budget]')
    truncatedCount = Math.max(truncatedCount, 1)
  }

  return {
    text: combined,
    bytes: utf8ByteLength(combined),
    truncatedCount,
  }
}
