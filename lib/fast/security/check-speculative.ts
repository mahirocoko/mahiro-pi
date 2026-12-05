/**
 * Bounded speculative subdirectory bash-candidate expansion and full check validation
 * (`assertFastCheckCommandAllowed`) for mh_fast_run_checks.
 */

import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { PermissionsService } from '@gotgenes/pi-permission-system'
import {
  assertCheckExecutableAllowed,
  assertLexicalArgsPreCheck,
  assertLexicalExecutablePreCheck,
  buildCheckBashCandidates,
  extractCheckArgCandidates,
  findEmbeddedFileSchemeIndex,
  findFileUrlColonScanStart,
  findFlagEmbeddedScheme,
  findInteriorPlusStart,
  findUrlSchemeIndex,
  isFileUrl,
  isHttpUrl,
  isPathStyleExecutable,
  isShortFlagSchemeBoundary,
  looksLikeSyntacticPathOperand,
  rebaseSpeculativeRelativeValue,
  resolveLexicalCheckDirectory,
  resolvePhysicalCheckDirectory,
  shouldVerifyCheckPathCandidate,
  verifyCheckPathOperand,
} from './check-args.ts'
import {
  formatShellSafeToken,
  type IVerifiedCheckCommand,
  tokenizeSafeCheckCommand,
} from './command-tokenize.ts'
import { assertChainPssAllowed, CHECK_PATH_SURFACES, isWildcardPattern } from './pss.ts'

const MAX_SPECULATIVE_SHORT_FLAG_SCAN = 64
const MAX_SPECULATIVE_DELIMITER_DEPTH = 6
const MAX_SPECULATIVE_TOKEN_VARIANTS = 128
const MAX_SPECULATIVE_BASH_CANDIDATES = 2048

function throwSpeculativeComplexityError(detail?: string): never {
  const suffix = detail ? `: ${detail}` : ''
  throw new Error(
    `Check command in subdirectory cwd is too complex to validate safely${suffix}; run from workspace root or simplify flags/operands`,
  )
}

function expandSpeculativeSegments(
  headOptions: readonly string[],
  tailSegments: ReadonlyArray<{ sep: string; options: readonly string[] }>,
  rawVal: string,
): string[] {
  let total = headOptions.length
  if (total > MAX_SPECULATIVE_TOKEN_VARIANTS + 1) {
    throwSpeculativeComplexityError(rawVal)
  }
  for (const segment of tailSegments) {
    total *= segment.options.length
    if (total > MAX_SPECULATIVE_TOKEN_VARIANTS + 1) {
      throwSpeculativeComplexityError(rawVal)
    }
  }

  let combined = [...headOptions]
  for (const segment of tailSegments) {
    const nextCombined: string[] = []
    for (const prefix of combined) {
      for (const option of segment.options) {
        nextCombined.push(`${prefix}${segment.sep}${option}`)
      }
    }
    combined = nextCombined
  }

  const variants: string[] = []
  const seen = new Set<string>()
  for (const candidate of combined) {
    if (candidate !== rawVal && !seen.has(candidate)) {
      seen.add(candidate)
      variants.push(candidate)
    }
  }
  return variants
}

function collectSpeculativeShortFlagVariants(
  token: string,
  baseDir: string,
  currentDir: string,
  depth = 0,
): string[] {
  if (
    (!token.startsWith('-') && !token.startsWith('+')) ||
    token.startsWith('--') ||
    token.startsWith('++') ||
    token.length < 2
  ) {
    return []
  }
  const sign = token[0]!
  const variants: string[] = []
  const seen = new Set<string>()
  const addVariant = (variant: string): void => {
    if (variant !== token && !seen.has(variant)) {
      if (variants.length >= MAX_SPECULATIVE_TOKEN_VARIANTS) {
        throwSpeculativeComplexityError(token)
      }
      seen.add(variant)
      variants.push(variant)
    }
  }
  if (sign === '+' && token.length > 1) {
    const inner = rebaseSpeculativeRelativeValue(token.slice(1), baseDir, currentDir)
    if (inner !== undefined) {
      addVariant(`+${inner}`)
    }
  }
  if (token.length <= 2) {
    return variants
  }
  const embeddedScheme = findFlagEmbeddedScheme(token)
  if (embeddedScheme) {
    if (depth + 1 >= MAX_SPECULATIVE_DELIMITER_DEPTH) {
      throwSpeculativeComplexityError(token)
    }
    const schemeHead = token.slice(0, embeddedScheme.schemeStart)
    const schemeTail = token.slice(embeddedScheme.schemeStart)
    const rawBody = schemeHead.slice(1)
    const trailingMatch = /[-_+.@:,]*$/.exec(rawBody)
    const trailingSep = trailingMatch?.[0] ?? ''
    const coreBody = trailingSep.length > 0 ? rawBody.slice(0, -trailingSep.length) : rawBody
    if (coreBody.length > MAX_SPECULATIVE_SHORT_FLAG_SCAN) {
      throwSpeculativeComplexityError(token)
    }
    const tailVariants = collectSpeculativeDelimitedValueVariants(schemeTail, baseDir, currentDir, depth + 1)
    const allTails = [schemeTail, ...tailVariants]
    const coreHead = `${sign}${coreBody}`
    const shouldExpandHead =
      coreBody.length > 0 && (embeddedScheme.scheme === 'file' || /[-_+./\\]/.test(coreBody))
    const headVariants = shouldExpandHead
      ? collectSpeculativeDelimitedValueVariants(coreHead, baseDir, currentDir, depth + 1)
      : []
    const allHeads = [coreHead, ...headVariants]
    if (allHeads.length * allTails.length > MAX_SPECULATIVE_TOKEN_VARIANTS + 1) {
      throwSpeculativeComplexityError(token)
    }
    for (const hv of allHeads) {
      for (const tv of allTails) {
        addVariant(`${hv}${trailingSep}${tv}`)
      }
    }
    return variants
  }
  for (let i = 2; i < token.length; i += 1) {
    const prefix = token.slice(1, i)
    if (!/^[A-Za-z0-9_.+:@,-]+$/.test(prefix)) {
      break
    }
    if (isShortFlagSchemeBoundary(token, prefix, i)) {
      break
    }
    const nextChar = token[i]
    if (
      token.startsWith('-') &&
      /^[A-Za-z0-9]+[:@,+]?\.\.?$/.test(prefix) &&
      (nextChar === '/' || nextChar === '\\')
    ) {
      break
    }
    if (i - 1 > MAX_SPECULATIVE_SHORT_FLAG_SCAN) {
      throwSpeculativeComplexityError(token)
    }
    const tail = token.slice(i)
    if (tail.startsWith('@') && tail.length > 1) {
      const rebasedAtTail = rebaseSpeculativeRelativeValue(tail.slice(1), baseDir, currentDir)
      if (rebasedAtTail !== undefined) {
        addVariant(`${sign}${prefix}@${rebasedAtTail}`)
      }
    }
    const rebasedTail = rebaseSpeculativeRelativeValue(tail, baseDir, currentDir)
    if (rebasedTail !== undefined) {
      addVariant(`${sign}${prefix}${rebasedTail}`)
    }
    const prevChar = prefix[prefix.length - 1]
    if (
      (prevChar === '-' || prevChar === '_' || prevChar === '+' || prevChar === '.') &&
      (tail.includes(',') || tail.includes(':') || tail.includes('@') || tail.indexOf('+', 1) > 0)
    ) {
      if (depth + 1 >= MAX_SPECULATIVE_DELIMITER_DEPTH) {
        throwSpeculativeComplexityError(token)
      }
      for (const tv of collectSpeculativeDelimitedValueVariants(tail, baseDir, currentDir, depth + 1)) {
        addVariant(`${sign}${prefix}${tv}`)
      }
    }
    if (isHttpUrl(tail) || isFileUrl(tail)) {
      if (depth + 1 >= MAX_SPECULATIVE_DELIMITER_DEPTH) {
        throwSpeculativeComplexityError(token)
      }
      for (const tv of collectSpeculativeDelimitedValueVariants(tail, baseDir, currentDir, depth + 1)) {
        addVariant(`${sign}${prefix}${tv}`)
      }
      break
    }
  }
  return variants
}

function splitSpeculativeNonSchemeColons(val: string): string[] {
  const parts: string[] = []
  let segStart = 0
  let cursor = /^[A-Za-z]:[\\/]/.test(val) ? 2 : 0
  let colonIdx = val.indexOf(':', cursor)
  while (colonIdx >= 0) {
    const beforeScheme = val.slice(segStart, colonIdx)
    if (
      val.slice(colonIdx, colonIdx + 3) === '://' &&
      (/(?:^|[+,@._-])https?$/i.test(beforeScheme) ||
        /^[-+][A-Za-z0-9_.+:@,-]*https?$/i.test(beforeScheme) ||
        /file$/i.test(beforeScheme))
    ) {
      break
    }
    parts.push(val.slice(segStart, colonIdx))
    segStart = colonIdx + 1
    cursor = segStart
    colonIdx = val.indexOf(':', cursor)
  }
  parts.push(val.slice(segStart))
  return parts
}

function splitSpeculativeInteriorPlus(val: string, startIndex: number): string[] {
  const parts: string[] = []
  let segStart = 0
  let plusIdx = val.indexOf('+', startIndex)
  while (plusIdx >= 0) {
    parts.push(val.slice(segStart, plusIdx))
    segStart = plusIdx + 1
    plusIdx = val.indexOf('+', segStart)
  }
  parts.push(val.slice(segStart))
  return parts
}

function combineSpeculativeSplitParts(
  parts: string[],
  sep: string,
  rawVal: string,
  baseDir: string,
  currentDir: string,
  depth: number,
  skipFirstPart = false,
): string[] {
  const partVariantLists = parts.map((part, idx) => {
    const options = [part]
    if (part.length > 0 && !(skipFirstPart && idx === 0)) {
      for (const variant of collectSpeculativeDelimitedValueVariants(part, baseDir, currentDir, depth + 1)) {
        if (!options.includes(variant)) {
          options.push(variant)
        }
      }
    }
    return options
  })

  return expandSpeculativeSegments(
    partVariantLists[0]!,
    partVariantLists.slice(1).map((options) => ({ sep, options })),
    rawVal,
  )
}

function collectSpeculativeUrlVariants(
  val: string,
  baseDir: string,
  currentDir: string,
  depth: number,
): string[] {
  const schemeSep = val.indexOf('://')
  if (schemeSep < 0) {
    return []
  }
  const isFile = isFileUrl(val)
  const schemeEnd = schemeSep + 3
  let colonStart = isFile ? findFileUrlColonScanStart(val) : schemeEnd
  const splitPoints: number[] = []
  let segStart = schemeEnd
  let inHttpAuthority = !isFile
  let httpAuthorityStart = schemeEnd

  for (let i = schemeEnd; i < val.length; i += 1) {
    const ch = val[i]
    if (ch === ':' && val.slice(i, i + 3) === '://') {
      const beforeScheme = val.slice(segStart, i)
      if (/https?$/i.test(beforeScheme)) {
        inHttpAuthority = true
        httpAuthorityStart = i + 3
        i += 2
        continue
      }
      if (/file$/i.test(beforeScheme)) {
        const nestedFileStart = i - 4
        const nestedColonStart = findFileUrlColonScanStart(val.slice(nestedFileStart))
        colonStart = Math.max(colonStart, nestedFileStart + nestedColonStart)
        inHttpAuthority = false
        i += 2
        continue
      }
    }
    if (inHttpAuthority) {
      if (
        ch === '/' ||
        ch === '?' ||
        ch === '#' ||
        ch === ',' ||
        ch === '&' ||
        ch === '+' ||
        ch === '@' ||
        ch === '='
      ) {
        inHttpAuthority = false
      } else if (ch === ':') {
        const authBefore = val.slice(httpAuthorityStart, i)
        if (val[httpAuthorityStart] === '[' && !authBefore.includes(']')) {
          continue
        }
        const afterPort = val.slice(i + 1)
        const isValidHostBeforePort =
          val[httpAuthorityStart] === '[' ? /^\[[^\]]+\]$/.test(authBefore) : !/[/?#:]/.test(authBefore)
        if (isValidHostBeforePort && /^\d+(?:[/?#,@+&=:]|$)/.test(afterPort)) {
          continue
        }
        inHttpAuthority = false
      }
    }
    if (
      (ch === ':' && i >= colonStart) ||
      ch === ',' ||
      ch === '+' ||
      ch === '@' ||
      ch === '#' ||
      ch === '?' ||
      ch === '&' ||
      ch === '='
    ) {
      if (splitPoints.length >= MAX_SPECULATIVE_TOKEN_VARIANTS) {
        throwSpeculativeComplexityError(val)
      }
      splitPoints.push(i)
      segStart = i + 1
    }
  }

  if (splitPoints.length === 0) {
    return []
  }
  if (depth >= MAX_SPECULATIVE_DELIMITER_DEPTH) {
    throwSpeculativeComplexityError(val)
  }

  const head = val.slice(0, splitPoints[0]!)
  const pairOptions: { sep: string; options: string[] }[] = []
  for (let idx = 0; idx < splitPoints.length; idx += 1) {
    const point = splitPoints[idx]!
    const nextPoint = idx + 1 < splitPoints.length ? splitPoints[idx + 1]! : val.length
    const sep = val[point]!
    const seg = val.slice(point + 1, nextPoint)
    const options = [seg]
    if (seg.length > 0) {
      for (const variant of collectSpeculativeDelimitedValueVariants(seg, baseDir, currentDir, depth + 1)) {
        if (!options.includes(variant)) {
          options.push(variant)
        }
      }
    }
    pairOptions.push({ sep, options })
  }

  return expandSpeculativeSegments([head], pairOptions, val)
}

function collectSpeculativeDelimitedValueVariants(
  val: string,
  baseDir: string,
  currentDir: string,
  depth = 0,
): string[] {
  const variants: string[] = []
  const seen = new Set<string>()
  const addVariant = (variant: string | undefined): void => {
    if (variant !== undefined && variant !== val && !seen.has(variant)) {
      seen.add(variant)
      if (variants.length >= MAX_SPECULATIVE_TOKEN_VARIANTS) {
        throwSpeculativeComplexityError(val)
      }
      variants.push(variant)
    }
  }

  if (isFileUrl(val) || isHttpUrl(val)) {
    return collectSpeculativeUrlVariants(val, baseDir, currentDir, depth)
  }

  if (findFlagEmbeddedScheme(val) === undefined) {
    const embeddedFileIdx = findEmbeddedFileSchemeIndex(val)
    if (embeddedFileIdx > 0) {
      if (depth >= MAX_SPECULATIVE_DELIMITER_DEPTH) {
        throwSpeculativeComplexityError(val)
      }
      const rawHead = val.slice(0, embeddedFileIdx)
      const tail = val.slice(embeddedFileIdx)
      const trailingSlashMatch = /[\\/]+$/.exec(rawHead)
      const sep =
        trailingSlashMatch && trailingSlashMatch[0].length < rawHead.length ? trailingSlashMatch[0] : ''
      const head = sep.length > 0 ? rawHead.slice(0, -sep.length) : rawHead
      for (const combined of combineSpeculativeSplitParts(
        [head, tail],
        sep,
        val,
        baseDir,
        currentDir,
        depth,
      )) {
        addVariant(combined)
      }
      return variants
    }
  }

  let matchedParts: string[] | undefined
  let matchedSep = ''
  if (val.includes(',')) {
    matchedParts = val.split(',')
    matchedSep = ','
  } else if (val.includes(':')) {
    const colonParts = splitSpeculativeNonSchemeColons(val)
    if (colonParts.length > 1) {
      matchedParts = colonParts
      matchedSep = ':'
    }
  }
  if (!matchedParts) {
    const plusStart = findInteriorPlusStart(val)
    if (val.indexOf('+', plusStart) >= 0) {
      matchedParts = splitSpeculativeInteriorPlus(val, plusStart)
      matchedSep = '+'
    } else if (val.includes('@')) {
      matchedParts = val.split('@')
      matchedSep = '@'
    }
  }

  if (matchedParts) {
    if (depth >= MAX_SPECULATIVE_DELIMITER_DEPTH) {
      throwSpeculativeComplexityError(val)
    }
    for (const combined of combineSpeculativeSplitParts(
      matchedParts,
      matchedSep,
      val,
      baseDir,
      currentDir,
      depth,
    )) {
      addVariant(combined)
    }
  }

  for (const sv of collectSpeculativeShortFlagVariants(val, baseDir, currentDir, depth)) {
    addVariant(sv)
  }
  for (const lv of collectSpeculativeLongFlagVariants(val, baseDir, currentDir, depth)) {
    addVariant(lv)
  }
  addVariant(rebaseSpeculativeRelativeValue(val, baseDir, currentDir))
  return variants
}

function collectSpeculativeLongFlagVariants(
  arg: string,
  baseDir: string,
  currentDir: string,
  depth = 0,
): string[] {
  if (!arg.startsWith('--') && !arg.startsWith('++')) {
    return []
  }
  const variants: string[] = []
  const addVariant = (variant: string): void => {
    if (variant !== arg && !variants.includes(variant)) {
      if (variants.length >= MAX_SPECULATIVE_TOKEN_VARIANTS) {
        throwSpeculativeComplexityError(arg)
      }
      variants.push(variant)
    }
  }
  const embeddedScheme = findFlagEmbeddedScheme(arg)
  if (embeddedScheme) {
    if (depth + 1 >= MAX_SPECULATIVE_DELIMITER_DEPTH) {
      throwSpeculativeComplexityError(arg)
    }
    const schemeHead = arg.slice(0, embeddedScheme.schemeStart)
    const schemeTail = arg.slice(embeddedScheme.schemeStart)
    const tailVariants = collectSpeculativeDelimitedValueVariants(schemeTail, baseDir, currentDir, depth + 1)
    for (const tv of tailVariants) {
      addVariant(`${schemeHead}${tv}`)
    }
    const allTails = [schemeTail, ...tailVariants]
    for (let i = 2; i < embeddedScheme.schemeStart; i += 1) {
      const ch = arg[i]
      if (ch !== '-' && ch !== '_' && ch !== '+' && ch !== '.') {
        continue
      }
      const rawPrefix = arg.slice(i + 1, embeddedScheme.schemeStart)
      const trailingMatch = /[-_+.@:,]*$/.exec(rawPrefix)
      const trailingSep = trailingMatch?.[0] ?? ''
      const corePrefix = trailingSep.length > 0 ? rawPrefix.slice(0, -trailingSep.length) : rawPrefix
      if (corePrefix.length === 0) {
        continue
      }
      const head = arg.slice(0, i + 1)
      for (const pv of collectSpeculativeDelimitedValueVariants(corePrefix, baseDir, currentDir, depth + 1)) {
        for (const tv of allTails) {
          addVariant(`${head}${pv}${trailingSep}${tv}`)
        }
      }
    }
    return variants
  }
  for (let i = 2; i < arg.length; i += 1) {
    const ch = arg[i]
    if (ch !== '-' && ch !== '_' && ch !== '+' && ch !== '.') {
      continue
    }
    const tail = arg.slice(i + 1)
    if (tail.length === 0) {
      continue
    }
    if (depth + 1 >= MAX_SPECULATIVE_DELIMITER_DEPTH) {
      throwSpeculativeComplexityError(arg)
    }
    const head = arg.slice(0, i + 1)
    for (const tv of collectSpeculativeDelimitedValueVariants(tail, baseDir, currentDir, depth + 1)) {
      addVariant(`${head}${tv}`)
    }
  }
  const gluedMatch = /^(?:--|\+\+)[A-Za-z0-9_.+:@,-]+?((?:\.\.?[\\/]).*)$/.exec(arg)
  if (gluedMatch?.[1]) {
    if (depth + 1 >= MAX_SPECULATIVE_DELIMITER_DEPTH) {
      throwSpeculativeComplexityError(arg)
    }
    const head = arg.slice(0, arg.length - gluedMatch[1].length)
    for (const tv of collectSpeculativeDelimitedValueVariants(
      gluedMatch[1],
      baseDir,
      currentDir,
      depth + 1,
    )) {
      addVariant(`${head}${tv}`)
    }
  }
  return variants
}

function isPlainLongFlagKey(token: string): boolean {
  return /^(?:--|\+\+)[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/.test(token)
}

function splitSpeculativeNonSchemeEquals(arg: string): string[] {
  const schemeIdx = findUrlSchemeIndex(arg)
  const limit = schemeIdx >= 0 ? schemeIdx : arg.length
  const prefix = arg.slice(0, limit)
  if (!prefix.includes('=')) {
    return [arg]
  }
  const parts = prefix.split('=')
  if (schemeIdx >= 0) {
    parts[parts.length - 1] = `${parts[parts.length - 1]}${arg.slice(schemeIdx)}`
  }
  return parts
}

function collectSpeculativeFlagOrEnvVariants(
  arg: string,
  baseDir: string,
  currentDir: string,
  skipPlainLongFlagKey = false,
): string[] {
  if (isHttpUrl(arg) || isFileUrl(arg) || findFlagEmbeddedScheme(arg) !== undefined) {
    return collectSpeculativeDelimitedValueVariants(arg, baseDir, currentDir, 0)
  }

  if (arg.includes('=')) {
    const parts = splitSpeculativeNonSchemeEquals(arg)
    if (parts.length > 1) {
      const skipFirstPart = skipPlainLongFlagKey && parts[0] !== undefined && isPlainLongFlagKey(parts[0])
      return combineSpeculativeSplitParts(parts, '=', arg, baseDir, currentDir, 0, skipFirstPart)
    }
  }

  if (arg.startsWith('-') || arg.startsWith('+')) {
    return collectSpeculativeDelimitedValueVariants(arg, baseDir, currentDir, 0)
  }

  if (arg.includes(',') || arg.includes(':') || arg.includes('@') || arg.indexOf('+', 1) > 0) {
    return collectSpeculativeDelimitedValueVariants(arg, baseDir, currentDir, 0)
  }

  return []
}

function buildSpeculativeRebasedBashCandidates(
  argv: string[],
  baseDir: string,
  currentDir: string,
): Set<string> {
  const candidates = new Set<string>()
  if (currentDir === baseDir || argv.length === 0) {
    return candidates
  }

  const rebasedExe = isPathStyleExecutable(argv[0]!)
    ? rebaseSpeculativeRelativeValue(argv[0]!, baseDir, currentDir)
    : undefined
  const exeVariants = rebasedExe !== undefined ? [argv[0]!, rebasedExe] : [argv[0]!]

  const fullFlagVariantsByIndex = new Map<number, string[]>()
  const plainLongEqIndices = new Set<number>()
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!
    const variants = collectSpeculativeFlagOrEnvVariants(arg, baseDir, currentDir, false)
    if (variants.length > 0) {
      fullFlagVariantsByIndex.set(i, variants)
    }
    const eqIdx = arg.indexOf('=')
    if (
      eqIdx > 0 &&
      findFlagEmbeddedScheme(arg) === undefined &&
      isPlainLongFlagKey(arg.slice(0, eqIdx)) &&
      /[-_]/.test(arg.slice(2, eqIdx))
    ) {
      plainLongEqIndices.add(i)
    }
  }

  const syntacticPositionals: { index: number; rebased: string }[] = []
  const ambiguousPositionals: { index: number; rebased: string }[] = []
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg.startsWith('-') || arg.startsWith('+') || arg.includes('=') || fullFlagVariantsByIndex.has(i)) {
      continue
    }
    const rebased = rebaseSpeculativeRelativeValue(arg, baseDir, currentDir)
    if (rebased !== undefined) {
      if (looksLikeSyntacticPathOperand(arg)) {
        syntacticPositionals.push({ index: i, rebased })
      } else {
        ambiguousPositionals.push({ index: i, rebased })
      }
    }
  }

  const computeTotalCombos = (flagMap: Map<number, string[]>): number => {
    let total = exeVariants.length
    for (const variants of flagMap.values()) {
      total *= variants.length + 1
      if (total > MAX_SPECULATIVE_BASH_CANDIDATES) {
        return total
      }
    }
    for (let i = 0; i < ambiguousPositionals.length; i += 1) {
      total *= 2
      if (total > MAX_SPECULATIVE_BASH_CANDIDATES) {
        return total
      }
    }
    return total
  }

  let activeFlagVariants = fullFlagVariantsByIndex
  const additiveEntries: { index: number; variants: string[] }[] = []
  const fullTotal = computeTotalCombos(fullFlagVariantsByIndex)
  if (fullTotal > MAX_SPECULATIVE_BASH_CANDIDATES) {
    if (plainLongEqIndices.size === 0) {
      throwSpeculativeComplexityError()
    }
    const reducedFlagVariantsByIndex = new Map<number, string[]>()
    for (let i = 1; i < argv.length; i += 1) {
      if (plainLongEqIndices.has(i)) {
        const reduced = collectSpeculativeFlagOrEnvVariants(argv[i]!, baseDir, currentDir, true)
        if (reduced.length > 0) {
          reducedFlagVariantsByIndex.set(i, reduced)
        }
        const reducedSet = new Set(reduced)
        const extraVariants = (fullFlagVariantsByIndex.get(i) ?? []).filter((v) => !reducedSet.has(v))
        if (extraVariants.length > 0) {
          additiveEntries.push({ index: i, variants: extraVariants })
        }
      } else {
        const existing = fullFlagVariantsByIndex.get(i)
        if (existing) {
          reducedFlagVariantsByIndex.set(i, existing)
        }
      }
    }
    const reducedTotal = computeTotalCombos(reducedFlagVariantsByIndex)
    let additiveCount = 0
    for (const entry of additiveEntries) {
      additiveCount += entry.variants.length * exeVariants.length
    }
    if (reducedTotal + additiveCount > MAX_SPECULATIVE_BASH_CANDIDATES) {
      throwSpeculativeComplexityError()
    }
    activeFlagVariants = reducedFlagVariantsByIndex
  }

  const choiceDimensions: { index: number; choices: string[] }[] = []
  for (const [index, variants] of activeFlagVariants) {
    choiceDimensions.push({ index, choices: [argv[index]!, ...variants] })
  }
  for (const entry of ambiguousPositionals) {
    choiceDimensions.push({ index: entry.index, choices: [argv[entry.index]!, entry.rebased] })
  }

  const baseArgv = [...argv]
  for (const entry of syntacticPositionals) {
    baseArgv[entry.index] = entry.rebased
  }

  let workingArgvs: string[][] = [baseArgv]
  for (const dim of choiceDimensions) {
    const nextArgvs: string[][] = []
    for (const parts of workingArgvs) {
      for (const choice of dim.choices) {
        const copy = [...parts]
        copy[dim.index] = choice
        nextArgvs.push(copy)
      }
    }
    workingArgvs = nextArgvs
  }

  for (const parts of workingArgvs) {
    for (const exe of exeVariants) {
      const copy = [...parts]
      copy[0] = exe
      candidates.add(copy.map((part) => formatShellSafeToken(part)).join(' '))
    }
  }

  for (const entry of additiveEntries) {
    for (const variant of entry.variants) {
      for (const exe of exeVariants) {
        const copy = [...baseArgv]
        copy[0] = exe
        copy[entry.index] = variant
        candidates.add(copy.map((part) => formatShellSafeToken(part)).join(' '))
      }
    }
  }

  return candidates
}

function assertCheckSpeculativeBashAllowed(
  speculativeCandidates: Set<string>,
  primaryCandidates: Set<string>,
  displayCommand: string,
  service: PermissionsService,
): void {
  for (const candidate of speculativeCandidates) {
    if (primaryCandidates.has(candidate)) {
      continue
    }
    const decision = service.checkPermission('bash', candidate)
    const isExplicitPathScopedRestriction =
      decision.state !== 'allow' &&
      decision.source !== 'default' &&
      decision.origin !== 'builtin' &&
      decision.matchedPattern !== undefined &&
      !isWildcardPattern(decision.matchedPattern) &&
      (decision.matchedPattern.includes('/') || decision.matchedPattern.includes('\\'))
    if (isExplicitPathScopedRestriction) {
      const detail = decision.reason ? ` (${decision.reason})` : ''
      throw new Error(
        `mh_fast_run_checks: PSS bash ${decision.state} for command "${displayCommand}"${detail}; requires explicit PSS bash allow rule (use native bash for interactive approval prompts)`,
      )
    }
  }
}

function assertCheckBashAllowed(
  candidateCommands: Set<string>,
  displayCommand: string,
  service: PermissionsService,
): void {
  for (const candidate of candidateCommands) {
    const decision = service.checkPermission('bash', candidate)
    if (decision.state !== 'allow') {
      const detail = decision.reason ? ` (${decision.reason})` : ''
      throw new Error(
        `mh_fast_run_checks: PSS bash ${decision.state} for command "${displayCommand}"${detail}; requires explicit PSS bash allow rule (use native bash for interactive approval prompts)`,
      )
    }
  }
}

/**
 * Validate a single check spec fail-closed before spawning:
 * - No shell metacharacters, blocked wrappers, or inline env assignments
 * - Optional relative/contained `cwd` inside workspace root (secret/`.git`/PSS checked after PSS bash)
 * - Strict PSS `bash` command-policy `allow` BEFORE any filesystem probe or `path_read`/`path_write` check
 * - Operand & path-executable secret-path, `.git`, workspace-path, and `external_directory` enforcement (NO turn-cache bypass)
 */
export function assertFastCheckCommandAllowed(
  spec: { name?: string; command: string; cwd?: string },
  workspaceCwd: string,
  service: PermissionsService,
): IVerifiedCheckCommand {
  const parsed = tokenizeSafeCheckCommand(spec.command)
  const lexicalBase = resolve(workspaceCwd)
  const lexicalCwd = resolveLexicalCheckDirectory(spec.cwd, lexicalBase)

  // Lexical pre-checks + PSS `bash` authorization run strictly before any fs probe or `path_*` PSS call.
  assertLexicalExecutablePreCheck(parsed.argv[0]!, lexicalBase, lexicalCwd)
  assertLexicalArgsPreCheck(parsed.argv.slice(1))

  const initialCandidates = buildCheckBashCandidates(
    parsed.command,
    parsed.normalizedCommand,
    parsed.argv,
    lexicalBase,
    lexicalCwd,
    undefined,
    false,
  )
  assertCheckBashAllowed(initialCandidates, parsed.command, service)

  if (lexicalCwd !== lexicalBase) {
    const lexicalSpeculative = buildSpeculativeRebasedBashCandidates(parsed.argv, lexicalBase, lexicalCwd)
    assertCheckSpeculativeBashAllowed(lexicalSpeculative, initialCandidates, parsed.command, service)
  }

  if (spec.cwd !== undefined) {
    assertChainPssAllowed(lexicalBase, lexicalCwd, service, undefined, spec.cwd.trim(), CHECK_PATH_SURFACES)
  }

  let realBase: string
  try {
    realBase = realpathSync(lexicalBase)
  } catch (error) {
    throw new Error(`Unable to resolve workspace root: ${(error as Error).message}`)
  }

  const { cwd: realCwd, displayCwd } = resolvePhysicalCheckDirectory(
    spec.cwd,
    lexicalBase,
    lexicalCwd,
    realBase,
    service,
  )

  assertCheckExecutableAllowed(parsed.argv[0]!, lexicalBase, realBase, realCwd, service)

  for (const arg of parsed.argv.slice(1)) {
    for (const cand of extractCheckArgCandidates(arg)) {
      if (shouldVerifyCheckPathCandidate(cand, realCwd, service, true)) {
        verifyCheckPathOperand(cand.value, arg, lexicalBase, realBase, realCwd, service)
      }
    }
  }

  if (realCwd !== realBase) {
    const physicalCandidates = buildCheckBashCandidates(
      parsed.command,
      parsed.normalizedCommand,
      parsed.argv,
      realBase,
      realCwd,
      service,
      true,
    )
    assertCheckBashAllowed(physicalCandidates, parsed.command, service)
    const physicalSpeculative = buildSpeculativeRebasedBashCandidates(parsed.argv, realBase, realCwd)
    assertCheckSpeculativeBashAllowed(physicalSpeculative, physicalCandidates, parsed.command, service)
  }

  const rawName = typeof spec.name === 'string' ? spec.name.trim() : ''
  return {
    name: rawName.length > 0 ? rawName : parsed.command,
    command: parsed.command,
    normalizedCommand: parsed.normalizedCommand,
    argv: parsed.argv,
    cwd: realCwd,
    displayCwd,
  }
}
