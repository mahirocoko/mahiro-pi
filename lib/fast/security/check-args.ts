/**
 * Working-directory validation, argument/flag deconstruction, operand path checks,
 * and deterministic command rebasing for mh_fast_run_checks.
 */

import { lstatSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PermissionsService } from '@gotgenes/pi-permission-system'
import { isSecretPath } from '../../guards/secret-paths.mjs'
import { formatShellSafeToken } from './command-tokenize.ts'
import {
  assertCanonicalChainNotSecret,
  assertChainNotGitInternal,
  assertLexicalChainNotSecret,
  isGitInternalPath,
  resolveBestEffortCanonicalPath,
} from './paths.ts'
import { assertChainPssAllowed, CHECK_PATH_SURFACES, isWildcardPattern, isWithinBase } from './pss.ts'

const MAX_CHECK_ARG_WORKLIST = 256
const MAX_CHECK_ARG_CANDIDATES = 256
const MAX_CHECK_SHORT_FLAG_SCAN = 64
const MAX_CHECK_LONG_FLAG_DELIMITERS = 32

export interface ICheckArgCandidate {
  value: string
  isFlagComposite: boolean
  isShortBundleTail?: boolean
}

export function resolveLexicalCheckDirectory(rawCwd: string | undefined, lexicalBase: string): string {
  if (rawCwd === undefined) {
    return lexicalBase
  }
  if (typeof rawCwd !== 'string' || rawCwd.trim().length === 0 || rawCwd.includes('\0')) {
    throw new Error('Invalid check cwd')
  }
  const trimmed = rawCwd.trim()
  const lexicalCwd = isAbsolute(trimmed) ? resolve(trimmed) : resolve(lexicalBase, trimmed)
  if (!isWithinBase(lexicalCwd, lexicalBase)) {
    throw new Error(`Check cwd escapes workspace root: ${trimmed}`)
  }

  // Pure lexical checks run BEFORE PSS path checks and filesystem probing.
  assertLexicalChainNotSecret(lexicalBase, lexicalCwd, trimmed)
  assertChainNotGitInternal(lexicalBase, lexicalCwd, trimmed)
  return lexicalCwd
}

export function resolvePhysicalCheckDirectory(
  rawCwd: string | undefined,
  lexicalBase: string,
  lexicalCwd: string,
  realBase: string,
  service: PermissionsService,
): { cwd: string; displayCwd: string } {
  if (rawCwd === undefined) {
    return { cwd: realBase, displayCwd: '.' }
  }
  const trimmed = rawCwd.trim()
  let realCwd: string
  try {
    realCwd = realpathSync(lexicalCwd)
    const stats = statSync(realCwd)
    if (!stats.isDirectory()) {
      throw new Error(`Check cwd is not a directory: ${trimmed}`)
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') {
      throw new Error(`Check cwd directory not found: ${trimmed}`)
    }
    if (error instanceof Error && error.message.startsWith('Check cwd')) {
      throw error
    }
    throw new Error(`Unable to resolve check cwd ${trimmed}: ${(error as Error).message}`)
  }

  if (!isWithinBase(realCwd, realBase)) {
    throw new Error(`Resolved check cwd escapes workspace root: ${trimmed}`)
  }

  assertCanonicalChainNotSecret(realBase, realCwd, trimmed)
  assertChainNotGitInternal(realBase, realCwd, trimmed)
  assertChainPssAllowed(realBase, realCwd, service, undefined, trimmed, CHECK_PATH_SURFACES)

  const displayRel = relative(realBase, realCwd).replace(/\\/g, '/')
  return {
    cwd: realCwd,
    displayCwd: displayRel.length > 0 ? displayRel : '.',
  }
}

function assertExternalDirectoryAllowed(target: string, label: string, service: PermissionsService): void {
  const decision = service.checkPermission('external_directory', target)
  const explicitPolicy =
    decision.state === 'allow' && decision.source !== 'default' && decision.origin !== 'builtin'
  if (!explicitPolicy) {
    const detail = decision?.reason ? ` (${decision.reason})` : ''
    throw new Error(
      `PSS external_directory ${decision?.state ?? 'unavailable'} for operand ${label}${detail}`,
    )
  }
}

export function looksLikeSyntacticPathOperand(candidate: string): boolean {
  return (
    candidate === '.' ||
    candidate === '..' ||
    candidate.startsWith('/') ||
    candidate.startsWith('\\') ||
    candidate.startsWith('./') ||
    candidate.startsWith('../') ||
    candidate.startsWith('.\\') ||
    candidate.startsWith('..\\') ||
    candidate.includes('/') ||
    candidate.includes('\\') ||
    /^file:\/\//i.test(candidate)
  )
}

function hasDiskEntryOrSymlink(candidatePath: string): boolean {
  try {
    lstatSync(candidatePath)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return false
    }
    // Fail closed on ELOOP/EACCES: treat ambiguous entries as path operands.
    return true
  }
}

function hasExplicitPathPssRule(lexicalTarget: string, service: PermissionsService): boolean {
  for (const surface of CHECK_PATH_SURFACES) {
    const decision = service.checkPermission(surface, lexicalTarget)
    if (
      decision &&
      decision.source !== 'default' &&
      decision.origin !== 'builtin' &&
      decision.matchedPattern !== undefined &&
      !isWildcardPattern(decision.matchedPattern) &&
      decision.state !== 'allow'
    ) {
      return true
    }
  }
  return false
}

function looksLikePathOperand(
  candidate: string,
  checkCwd: string,
  service: PermissionsService | undefined,
  allowFsProbe: boolean,
): boolean {
  if (looksLikeSyntacticPathOperand(candidate)) {
    return true
  }
  if (service !== undefined && hasExplicitPathPssRule(resolve(checkCwd, candidate), service)) {
    return true
  }
  return allowFsProbe && hasDiskEntryOrSymlink(resolve(checkCwd, candidate))
}

function hasSecretPathSegment(target: string): boolean {
  if (isSecretPath(target)) {
    return true
  }
  const normalized = target.replace(/\\/g, '/')
  for (const segment of normalized.split('/')) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      continue
    }
    if (isSecretPath(segment)) {
      return true
    }
  }
  return false
}

function assertStaticCheckCandidateSafe(cand: string, rawLabel: string): void {
  if (cand.startsWith('~')) {
    throw new Error(`Home-relative path operand is not allowed in mh_fast_run_checks: ${rawLabel}`)
  }
  if (hasSecretPathSegment(cand)) {
    throw new Error(`Blocked secret path operand: ${rawLabel}`)
  }
  if (isGitInternalPath(cand)) {
    throw new Error(`Blocked protected .git operand: ${rawLabel}`)
  }
}

export function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value)
}

export function isFileUrl(value: string): boolean {
  return /^file:\/\//i.test(value)
}

export function findFileUrlColonScanStart(value: string): number {
  if (!isFileUrl(value)) {
    return 0
  }
  const afterScheme = 'file://'.length
  const driveMatch = /^([^/:?#]*\/[A-Za-z]:)[\\/]/.exec(value.slice(afterScheme))
  if (driveMatch) {
    return afterScheme + driveMatch[1]!.length
  }
  return afterScheme
}

export function findUrlSchemeIndex(value: string): number {
  const match = /(?:https?|file):\/\//i.exec(value)
  return match ? match.index : -1
}

export function findEmbeddedFileSchemeIndex(value: string): number {
  const match = /file:\/\//i.exec(value)
  return match && match.index > 0 ? match.index : -1
}

function hasEmbeddedUrlScheme(value: string): boolean {
  return findUrlSchemeIndex(value) >= 0
}

export function findFlagEmbeddedScheme(
  token: string,
): { schemeStart: number; scheme: 'http' | 'file' } | undefined {
  if (!token.startsWith('-') && !token.startsWith('+')) {
    return undefined
  }
  const match = /^((?:--?|\+\+?)[A-Za-z0-9_.+:@,-]*?)((?:https?|file):\/\/)/i.exec(token)
  if (!match) {
    return undefined
  }
  return {
    schemeStart: match[1]!.length,
    scheme: match[2]!.toLowerCase().startsWith('file') ? 'file' : 'http',
  }
}

function startsWithExplicitPathPrefix(value: string): boolean {
  return (
    value.startsWith('/') ||
    value.startsWith('\\') ||
    value.startsWith('./') ||
    value.startsWith('../') ||
    value.startsWith('.\\') ||
    value.startsWith('..\\') ||
    value.startsWith('~') ||
    value.startsWith('@') ||
    isFileUrl(value) ||
    isAbsolute(value)
  )
}

function isCompositeArgToken(token: string): boolean {
  if (token.startsWith('-')) {
    return true
  }
  const firstEqIdx = token.indexOf('=')
  if (firstEqIdx >= 0) {
    const prefix = token.slice(0, firstEqIdx)
    return prefix.startsWith('-') || !looksLikeSyntacticPathOperand(prefix)
  }
  return false
}

function pushCheckCandidate(
  candidates: ICheckArgCandidate[],
  seen: Set<string>,
  cand: ICheckArgCandidate,
  rawLabel: string,
): void {
  const key = `${cand.isFlagComposite ? 'F' : 'P'}:${cand.isShortBundleTail ? 'B' : 'S'}:${cand.value}`
  if (seen.has(key)) {
    return
  }
  if (candidates.length >= MAX_CHECK_ARG_CANDIDATES) {
    throw new Error(`Check operand is too complex to validate safely: ${rawLabel}`)
  }
  seen.add(key)
  candidates.push(cand)
}

export function isShortFlagSchemeBoundary(token: string, prefix: string, index: number): boolean {
  return token.slice(index, index + 2) === '//' && /(?:https?|file):$/i.test(prefix)
}

export function findInteriorPlusStart(val: string): number {
  const signPrefixLen = /^[-+]+/.exec(val)?.[0].length ?? 0
  return Math.max(1, signPrefixLen)
}

function extractLeadingNonSchemeSegment(value: string): string {
  if (isHttpUrl(value)) {
    return value
  }
  const fileUrl = isFileUrl(value)
  const cursor = fileUrl ? findFileUrlColonScanStart(value) : /^[A-Za-z]:[\\/]/.test(value) ? 2 : 0
  for (let i = cursor; i < value.length; i += 1) {
    const ch = value[i]
    if (
      ch === '+' ||
      ch === ',' ||
      ch === '@' ||
      ch === '=' ||
      ch === ':' ||
      (fileUrl && (ch === '#' || ch === '?'))
    ) {
      return value.slice(0, i)
    }
  }
  return value
}

function collectShortFlagSuffixes(
  token: string,
  rawLabel: string,
  candidates: ICheckArgCandidate[],
  seen: Set<string>,
  enqueue: (next: string) => void,
): void {
  if (
    (!token.startsWith('-') && !token.startsWith('+')) ||
    token.startsWith('--') ||
    token.startsWith('++') ||
    token.length <= 2 ||
    isHttpUrl(token.slice(1)) ||
    isFileUrl(token.slice(1))
  ) {
    return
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
    if (i - 1 > MAX_CHECK_SHORT_FLAG_SCAN) {
      throw new Error(`Check operand is too complex to validate safely: ${rawLabel}`)
    }
    const suffix = token.slice(i)
    assertStaticCheckCandidateSafe(suffix, rawLabel)
    pushCheckCandidate(
      candidates,
      seen,
      {
        value: suffix,
        isFlagComposite: false,
        isShortBundleTail: i > 2,
      },
      rawLabel,
    )
    const leading = extractLeadingNonSchemeSegment(suffix)
    if (leading.length > 0 && leading !== suffix) {
      assertStaticCheckCandidateSafe(leading, rawLabel)
      pushCheckCandidate(
        candidates,
        seen,
        {
          value: leading,
          isFlagComposite: false,
          isShortBundleTail: i > 2,
        },
        rawLabel,
      )
      if (startsWithExplicitPathPrefix(leading) || looksLikeSyntacticPathOperand(leading)) {
        enqueue(leading)
      }
    }
    if (suffix.startsWith('@') && suffix.length > 1) {
      enqueue(suffix.slice(1))
    } else if (
      suffix.startsWith('+') ||
      suffix.startsWith(':') ||
      suffix.startsWith(',') ||
      isHttpUrl(suffix) ||
      isFileUrl(suffix)
    ) {
      enqueue(suffix)
    }
    if (isHttpUrl(suffix) || isFileUrl(suffix)) {
      break
    }
  }
}

function collectLongFlagSuffixes(
  token: string,
  rawLabel: string,
  candidates: ICheckArgCandidate[],
  seen: Set<string>,
  enqueue: (next: string) => void,
): void {
  if (!token.startsWith('--') && !token.startsWith('++')) {
    return
  }
  const embeddedScheme = findFlagEmbeddedScheme(token)
  if (embeddedScheme) {
    enqueue(token.slice(embeddedScheme.schemeStart))
  }
  const eqIdx = token.indexOf('=')
  const scanEnd = embeddedScheme ? embeddedScheme.schemeStart : eqIdx >= 0 ? eqIdx : token.length
  const headPart = token.slice(0, scanEnd)
  let delimiterCount = 0
  for (let i = 2; i < headPart.length; i += 1) {
    const ch = headPart[i]
    if (ch !== '-' && ch !== '_' && ch !== '+' && ch !== '.') {
      continue
    }
    delimiterCount += 1
    if (delimiterCount > MAX_CHECK_LONG_FLAG_DELIMITERS) {
      throw new Error(`Check operand is too complex to validate safely: ${rawLabel}`)
    }
    if (ch === '.') {
      const rawDotted = headPart.slice(i)
      const dotted = embeddedScheme ? rawDotted.replace(/[-_+.@:,]+$/, '') : rawDotted
      if (dotted.length > 0) {
        assertStaticCheckCandidateSafe(dotted, rawLabel)
        const leadingDotted = extractLeadingNonSchemeSegment(dotted)
        if (leadingDotted.length > 0 && leadingDotted !== dotted) {
          assertStaticCheckCandidateSafe(leadingDotted, rawLabel)
        }
      }
    }
    const rawTail = headPart.slice(i + 1)
    const tail = embeddedScheme ? rawTail.replace(/[-_+.@:,]+$/, '') : rawTail
    if (tail.length === 0) {
      continue
    }
    assertStaticCheckCandidateSafe(tail, rawLabel)
    pushCheckCandidate(
      candidates,
      seen,
      {
        value: tail,
        isFlagComposite: false,
        isShortBundleTail: true,
      },
      rawLabel,
    )
    if (startsWithExplicitPathPrefix(tail) || looksLikeSyntacticPathOperand(tail)) {
      enqueue(tail)
    }
    const leading = extractLeadingNonSchemeSegment(tail)
    if (leading.length > 0 && leading !== tail) {
      assertStaticCheckCandidateSafe(leading, rawLabel)
      pushCheckCandidate(
        candidates,
        seen,
        {
          value: leading,
          isFlagComposite: false,
          isShortBundleTail: true,
        },
        rawLabel,
      )
      if (startsWithExplicitPathPrefix(leading) || looksLikeSyntacticPathOperand(leading)) {
        enqueue(leading)
      }
    }
  }
  if (!embeddedScheme) {
    const gluedSlashMatch = /^(?:--|\+\+)[A-Za-z0-9_.+-]+?([\\/].*)$/.exec(headPart)
    if (gluedSlashMatch?.[1]) {
      enqueue(gluedSlashMatch[1])
    }
    const gluedPrefixMatch = /^(?:--|\+\+)[A-Za-z0-9_.+:@,-]+?((?:\.\.?[\\/]|~|file:\/\/).*)$/i.exec(headPart)
    if (gluedPrefixMatch?.[1]) {
      enqueue(gluedPrefixMatch[1])
    }
  }
}

export function extractCheckArgCandidates(arg: string): ICheckArgCandidate[] {
  const candidates: ICheckArgCandidate[] = []
  const seen = new Set<string>()
  const queue: string[] = []
  const expanded = new Set<string>()

  const enqueue = (next: string): void => {
    if (next.length === 0 || expanded.has(next)) {
      return
    }
    if (expanded.size >= MAX_CHECK_ARG_WORKLIST) {
      throw new Error(`Check operand is too complex to validate safely: ${arg}`)
    }
    expanded.add(next)
    queue.push(next)
  }

  enqueue(arg)

  for (let head = 0; head < queue.length; head += 1) {
    const token = queue[head]!
    assertStaticCheckCandidateSafe(token, arg)
    pushCheckCandidate(candidates, seen, { value: token, isFlagComposite: isCompositeArgToken(token) }, arg)

    if (token.includes('@')) {
      for (const part of token.split('@')) {
        if (part.length > 0 && part !== token) {
          enqueue(part)
        }
      }
      let atIdx = token.indexOf('@')
      while (atIdx >= 0) {
        const afterAt = token.slice(atIdx + 1)
        if (afterAt.length > 0) {
          enqueue(afterAt)
        }
        atIdx = token.indexOf('@', atIdx + 1)
      }
    }

    let plusIdx = token.indexOf('+', findInteriorPlusStart(token))
    if (plusIdx >= 0) {
      let segStart = 0
      while (plusIdx >= 0) {
        const beforePlus = token.slice(segStart, plusIdx)
        if (beforePlus.length > 0 && beforePlus !== token) {
          enqueue(beforePlus)
        }
        const afterPlus = token.slice(plusIdx + 1)
        if (afterPlus.length > 0) {
          enqueue(afterPlus)
        }
        segStart = plusIdx + 1
        plusIdx = token.indexOf('+', segStart)
      }
      if (segStart < token.length) {
        const trailingPlus = token.slice(segStart)
        if (trailingPlus.length > 0 && trailingPlus !== token) {
          enqueue(trailingPlus)
        }
      }
    }

    if (token.startsWith('-') || token.startsWith('+')) {
      const stripped = token.replace(/^[-+:,]+/, '')
      if (stripped.length > 0 && stripped !== token) {
        assertStaticCheckCandidateSafe(stripped, arg)
        if (
          startsWithExplicitPathPrefix(stripped) ||
          (!stripped.includes('=') &&
            !/^[A-Za-z0-9_.+:@,-]+(?:https?|file):\/\//i.test(stripped) &&
            looksLikeSyntacticPathOperand(stripped))
        ) {
          enqueue(stripped)
        } else if (
          !/^--?[A-Za-z0-9]/.test(token) &&
          !/^[A-Za-z0-9_.+:@,-]+(?:https?|file):\/\//i.test(stripped)
        ) {
          pushCheckCandidate(
            candidates,
            seen,
            {
              value: stripped,
              isFlagComposite: false,
              isShortBundleTail: true,
            },
            arg,
          )
        }
      }
    }

    collectShortFlagSuffixes(token, arg, candidates, seen, enqueue)
    collectLongFlagSuffixes(token, arg, candidates, seen, enqueue)

    if (token.includes('=')) {
      for (const part of token.split('=')) {
        if (part.length > 0 && part !== token) {
          enqueue(part)
        }
      }
      let eqIdx = token.indexOf('=')
      while (eqIdx >= 0) {
        const afterEq = token.slice(eqIdx + 1)
        if (afterEq.length > 0) {
          enqueue(afterEq)
        }
        eqIdx = token.indexOf('=', eqIdx + 1)
      }
    }

    if (token.includes(',')) {
      for (const part of token.split(',')) {
        if (part.length > 0 && part !== token) {
          enqueue(part)
        }
      }
    }

    if (isFileUrl(token)) {
      for (const sep of ['#', '?']) {
        let sepIdx = token.indexOf(sep, 'file://'.length)
        while (sepIdx >= 0) {
          enqueue(token.slice(0, sepIdx))
          const tail = token.slice(sepIdx + 1)
          if (tail.length > 0) {
            enqueue(tail)
            const nextSep = tail.indexOf(sep)
            if (nextSep > 0) {
              enqueue(tail.slice(0, nextSep))
            }
            if (tail.includes('&')) {
              for (const qPart of tail.split('&')) {
                if (qPart.length > 0) {
                  enqueue(qPart)
                }
              }
            }
          }
          sepIdx = token.indexOf(sep, sepIdx + 1)
        }
      }
    }

    if (token.includes(':')) {
      const startIdx = isFileUrl(token)
        ? findFileUrlColonScanStart(token)
        : isAbsolute(token) && /^[A-Za-z]:[\\/]/.test(token)
          ? 2
          : 0
      let segmentStart = 0
      let colonIdx = token.indexOf(':', startIdx)
      let brokeOnScheme = false
      let inHttpAuthority = false
      let skipTrailingSegment = false
      while (colonIdx >= 0) {
        if (token.slice(colonIdx, colonIdx + 3) === '://') {
          const before = token.slice(0, colonIdx)
          if (/(?:^|[=,:@+._-])https?$/i.test(before) || /^[-+][A-Za-z0-9_.+:@,-]*https?$/i.test(before)) {
            inHttpAuthority = true
            skipTrailingSegment = true
            segmentStart = colonIdx + 3
            colonIdx = token.indexOf(':', segmentStart)
            continue
          }
          if (/file$/i.test(before)) {
            const prefixBeforeFile = token.slice(segmentStart, colonIdx - 4)
            if (prefixBeforeFile.length > 0 && !/^[-+]+$/.test(prefixBeforeFile)) {
              enqueue(prefixBeforeFile)
            }
            enqueue(token.slice(colonIdx - 4))
            brokeOnScheme = true
            break
          }
        }
        const segment = token.slice(segmentStart, colonIdx)
        const after = token.slice(colonIdx + 1)
        if (inHttpAuthority) {
          inHttpAuthority = false
          if (!/[/?#]/.test(segment) && /^\d+(?:[/?#]|$)/.test(after)) {
            skipTrailingSegment = true
            segmentStart = colonIdx + 1
            colonIdx = token.indexOf(':', segmentStart)
            continue
          }
        }
        skipTrailingSegment = false
        if (segment.length > 0) {
          enqueue(segment)
        }
        if (after.length > 0) {
          if (isHttpUrl(after) || isFileUrl(after)) {
            enqueue(after)
            brokeOnScheme = true
            break
          }
          enqueue(after)
        }
        segmentStart = colonIdx + 1
        colonIdx = token.indexOf(':', segmentStart)
      }
      if (!brokeOnScheme && !skipTrailingSegment && segmentStart > 0 && segmentStart < token.length) {
        enqueue(token.slice(segmentStart))
      }
    }
  }

  return candidates
}

export function shouldVerifyCheckPathCandidate(
  cand: ICheckArgCandidate,
  checkCwd: string,
  service: PermissionsService,
  allowFsProbe: boolean,
): boolean {
  if (/^https?:\/\//i.test(cand.value)) {
    return false
  }
  if (cand.isShortBundleTail) {
    const hasPathBoundary =
      cand.value.startsWith('/') ||
      cand.value.startsWith('\\') ||
      cand.value.startsWith('./') ||
      cand.value.startsWith('../') ||
      cand.value.startsWith('.\\') ||
      cand.value.startsWith('..\\') ||
      cand.value.includes('/') ||
      cand.value.includes('\\') ||
      /^file:\/\//i.test(cand.value)
    if (hasPathBoundary) {
      return true
    }
    if (cand.value.length > 0) {
      const resolved = resolve(checkCwd, cand.value)
      return hasExplicitPathPssRule(resolved, service) || (allowFsProbe && hasDiskEntryOrSymlink(resolved))
    }
    return false
  }
  if (cand.isFlagComposite) {
    // Only inspect raw `--key=val` / `-C/etc` tokens as literal filenames if a matching entry actually
    // exists on disk; otherwise verify only the extracted value suffixes above.
    return allowFsProbe && hasDiskEntryOrSymlink(resolve(checkCwd, cand.value))
  }
  return looksLikePathOperand(cand.value, checkCwd, service, allowFsProbe)
}

function translatePathBetweenWorkspaceBases(
  targetPath: string,
  fromBase: string,
  toBase: string,
): string | undefined {
  if (fromBase === toBase || !isWithinBase(targetPath, fromBase)) {
    return undefined
  }
  const rel = relative(fromBase, targetPath)
  return rel.length > 0 ? resolve(toBase, rel) : toBase
}

function assertCheckSinglePathBoundary(
  targetPath: string,
  rawLabel: string,
  lexicalBase: string,
  realBase: string,
  service: PermissionsService,
  blockedKind: 'operand' | 'executable',
): void {
  const inLexical = isWithinBase(targetPath, lexicalBase)
  const inReal = isWithinBase(targetPath, realBase)

  if (inLexical || inReal) {
    const primaryBase = inReal ? realBase : lexicalBase
    assertLexicalChainNotSecret(primaryBase, targetPath, rawLabel)
    assertChainNotGitInternal(primaryBase, targetPath, rawLabel)
    assertChainPssAllowed(primaryBase, targetPath, service, undefined, rawLabel, CHECK_PATH_SURFACES)

    // Check equivalent lexical <-> real root spelling (e.g. macOS `/var` <-> `/private/var`) so
    // rules keyed on either spelling apply uniformly.
    const alternateBase = inReal ? lexicalBase : realBase
    const translated = translatePathBetweenWorkspaceBases(targetPath, primaryBase, alternateBase)
    if (translated) {
      assertLexicalChainNotSecret(alternateBase, translated, rawLabel)
      assertChainNotGitInternal(alternateBase, translated, rawLabel)
      assertChainPssAllowed(alternateBase, translated, service, undefined, rawLabel, CHECK_PATH_SURFACES)
    }
    return
  }

  if (hasSecretPathSegment(targetPath)) {
    const msgPrefix =
      blockedKind === 'executable' ? 'Blocked secret executable path' : 'Blocked secret path operand'
    throw new Error(`${msgPrefix}: ${rawLabel}`)
  }
  if (isGitInternalPath(targetPath)) {
    const msgPrefix =
      blockedKind === 'executable'
        ? 'Blocked protected .git executable path'
        : 'Blocked protected .git operand'
    throw new Error(`${msgPrefix}: ${rawLabel}`)
  }
  assertExternalDirectoryAllowed(targetPath, rawLabel, service)
  assertChainPssAllowed('/', targetPath, service, undefined, rawLabel, CHECK_PATH_SURFACES)
}

export function verifyCheckPathOperand(
  pathCand: string,
  rawLabel: string,
  lexicalBase: string,
  realBase: string,
  checkCwd: string,
  service: PermissionsService,
): void {
  let effective = pathCand
  if (/^file:\/\//i.test(effective)) {
    try {
      effective = fileURLToPath(effective)
    } catch {
      throw new Error(`Malformed file:// URL operand in mh_fast_run_checks: ${rawLabel}`)
    }
  }

  const lexicalOp = isAbsolute(effective) ? resolve(effective) : resolve(checkCwd, effective)
  assertCheckSinglePathBoundary(lexicalOp, rawLabel, lexicalBase, realBase, service, 'operand')

  const canonicalOp = resolveBestEffortCanonicalPath(lexicalOp)
  assertCheckSinglePathBoundary(canonicalOp, rawLabel, lexicalBase, realBase, service, 'operand')
}

export function isPathStyleExecutable(exeToken: string): boolean {
  return (
    exeToken.includes('/') ||
    exeToken.includes('\\') ||
    exeToken === '.' ||
    exeToken === '..' ||
    exeToken.startsWith('.')
  )
}

export function assertLexicalExecutablePreCheck(
  exeToken: string,
  lexicalBase: string,
  lexicalCwd: string,
): void {
  if (exeToken.startsWith('~')) {
    throw new Error(`Home-relative executable path is not allowed in mh_fast_run_checks: ${exeToken}`)
  }
  if (hasSecretPathSegment(exeToken)) {
    throw new Error(`Blocked secret executable path: ${exeToken}`)
  }
  if (isGitInternalPath(exeToken)) {
    throw new Error(`Blocked protected .git executable path: ${exeToken}`)
  }
  if (!isPathStyleExecutable(exeToken)) {
    return
  }
  const lexicalExe = isAbsolute(exeToken) ? resolve(exeToken) : resolve(lexicalCwd, exeToken)
  if (!isAbsolute(exeToken) && !isWithinBase(lexicalExe, lexicalBase)) {
    throw new Error(`Relative check executable escapes workspace root: ${exeToken}`)
  }
  if (hasSecretPathSegment(lexicalExe)) {
    throw new Error(`Blocked secret executable path: ${exeToken}`)
  }
  if (isGitInternalPath(lexicalExe)) {
    throw new Error(`Blocked protected .git executable path: ${exeToken}`)
  }
}

export function assertLexicalArgsPreCheck(args: string[]): void {
  for (const arg of args) {
    extractCheckArgCandidates(arg)
  }
}

export function assertCheckExecutableAllowed(
  exeToken: string,
  lexicalBase: string,
  realBase: string,
  checkCwd: string,
  service: PermissionsService,
): void {
  if (!isPathStyleExecutable(exeToken)) {
    return
  }

  const lexicalExe = isAbsolute(exeToken) ? resolve(exeToken) : resolve(checkCwd, exeToken)
  const startedWithinWorkspace =
    !isAbsolute(exeToken) || isWithinBase(lexicalExe, lexicalBase) || isWithinBase(lexicalExe, realBase)

  if (!isAbsolute(exeToken) && !startedWithinWorkspace) {
    throw new Error(`Relative check executable escapes workspace root: ${exeToken}`)
  }

  assertCheckSinglePathBoundary(lexicalExe, exeToken, lexicalBase, realBase, service, 'executable')

  const canonicalExe = resolveBestEffortCanonicalPath(lexicalExe)
  if (startedWithinWorkspace && !isWithinBase(canonicalExe, realBase)) {
    throw new Error(`Resolved check executable escapes workspace root: ${exeToken}`)
  }

  assertCheckSinglePathBoundary(canonicalExe, exeToken, lexicalBase, realBase, service, 'executable')
}

function rebaseRelativeTokenToBase(
  token: string,
  baseDir: string,
  currentDir: string,
  service: PermissionsService | undefined,
  allowFsProbe: boolean,
): string {
  if (hasEmbeddedUrlScheme(token)) {
    return token
  }
  if (!isAbsolute(token) && looksLikePathOperand(token, currentDir, service, allowFsProbe)) {
    const resolvedTarget = resolve(currentDir, token)
    if (isWithinBase(resolvedTarget, baseDir)) {
      return relative(baseDir, resolvedTarget).replace(/\\/g, '/') || '.'
    }
  }
  return token
}

function rebaseGluedShortFlagToken(
  arg: string,
  baseDir: string,
  currentDir: string,
  service: PermissionsService | undefined,
  allowFsProbe: boolean,
): string {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length <= 2 || hasEmbeddedUrlScheme(arg)) {
    return arg
  }
  const explicitRelMatch = /^(-[A-Za-z0-9]+)((?:\.\.?[\\/]).*)$/.exec(arg)
  if (explicitRelMatch) {
    return `${explicitRelMatch[1]}${rebaseRelativeTokenToBase(
      explicitRelMatch[2]!,
      baseDir,
      currentDir,
      service,
      allowFsProbe,
    )}`
  }

  if (allowFsProbe || service !== undefined) {
    for (let i = 2; i < arg.length; i += 1) {
      if (i - 1 > MAX_CHECK_SHORT_FLAG_SCAN) {
        break
      }
      const prefix = arg.slice(1, i)
      if (!/^[A-Za-z0-9]+$/.test(prefix)) {
        break
      }
      const tail = arg.slice(i)
      const resolved = resolve(currentDir, tail)
      const matchesDisk = allowFsProbe && hasDiskEntryOrSymlink(resolved)
      const matchesPss = service !== undefined && hasExplicitPathPssRule(resolved, service)
      if (matchesDisk || matchesPss) {
        return `-${prefix}${rebaseRelativeTokenToBase(tail, baseDir, currentDir, service, allowFsProbe)}`
      }
    }
  }

  if (/^[A-Za-z0-9]$/.test(arg[1]!)) {
    const tail = arg.slice(2)
    if (looksLikeSyntacticPathOperand(tail)) {
      return `${arg.slice(0, 2)}${rebaseRelativeTokenToBase(
        tail,
        baseDir,
        currentDir,
        service,
        allowFsProbe,
      )}`
    }
  }
  return arg
}

function rebaseEqualValueToken(
  val: string,
  baseDir: string,
  currentDir: string,
  service: PermissionsService | undefined,
  allowFsProbe: boolean,
): string {
  if (val.startsWith('-') && !val.startsWith('--')) {
    return rebaseGluedShortFlagToken(val, baseDir, currentDir, service, allowFsProbe)
  }
  return rebaseRelativeTokenToBase(val, baseDir, currentDir, service, allowFsProbe)
}

export function buildCheckBashCandidates(
  command: string,
  normalizedCommand: string,
  argv: string[],
  baseDir: string,
  currentDir: string,
  service: PermissionsService | undefined,
  allowFsProbe: boolean,
): Set<string> {
  const candidates = new Set<string>([command, normalizedCommand])
  if (currentDir === baseDir) {
    return candidates
  }

  const rebasedArgv = argv.map((arg, index) => {
    if (index === 0 && !isPathStyleExecutable(arg)) {
      return arg
    }
    const schemeIdx = findUrlSchemeIndex(arg)
    const eqSearchLimit = schemeIdx >= 0 ? schemeIdx : arg.length
    const lastEqIdx = arg.lastIndexOf('=', eqSearchLimit)
    if (lastEqIdx >= 0) {
      const lastVal = arg.slice(lastEqIdx + 1)
      if (lastVal) {
        const rebasedLast = rebaseEqualValueToken(lastVal, baseDir, currentDir, service, allowFsProbe)
        if (rebasedLast !== lastVal) {
          return `${arg.slice(0, lastEqIdx + 1)}${rebasedLast}`
        }
      }
      const firstEqIdx = arg.indexOf('=')
      if (firstEqIdx !== lastEqIdx) {
        const firstVal = arg.slice(firstEqIdx + 1)
        if (firstVal) {
          const rebasedFirst = rebaseEqualValueToken(firstVal, baseDir, currentDir, service, allowFsProbe)
          if (rebasedFirst !== firstVal) {
            return `${arg.slice(0, firstEqIdx + 1)}${rebasedFirst}`
          }
        }
      }
      return arg
    }
    if (arg.startsWith('-')) {
      return rebaseGluedShortFlagToken(arg, baseDir, currentDir, service, allowFsProbe)
    }
    return rebaseRelativeTokenToBase(arg, baseDir, currentDir, service, allowFsProbe)
  })
  candidates.add(rebasedArgv.map((part) => formatShellSafeToken(part)).join(' '))
  return candidates
}

export function rebaseSpeculativeRelativeValue(
  value: string,
  baseDir: string,
  currentDir: string,
): string | undefined {
  if (
    value.length === 0 ||
    value.startsWith('-') ||
    value.startsWith('~') ||
    isAbsolute(value) ||
    isHttpUrl(value) ||
    isFileUrl(value) ||
    hasEmbeddedUrlScheme(value)
  ) {
    return undefined
  }
  const resolved = resolve(currentDir, value)
  if (!isWithinBase(resolved, baseDir)) {
    return undefined
  }
  const rel = relative(baseDir, resolved).replace(/\\/g, '/') || '.'
  return rel !== value ? rel : undefined
}
