/**
 * Path containment, `.git`/secret-path enforcement, symlink verification,
 * and O_NOFOLLOW + fstat-hardened text file reading for mahiro-fast.
 */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  type Stats,
} from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import type { PermissionsService } from '@gotgenes/pi-permission-system'
import { assertSecretPaths, isSecretPath } from '../../guards/secret-paths.mjs'
import {
  assertChainPssAllowed,
  collectAncestorChain,
  type IFastApprovalLedger,
  isWithinBase,
  WRITE_SURFACES,
} from './pss.ts'

export const MAX_FAST_TEXT_FILE_BYTES = 10 * 1024 * 1024
const BINARY_SAMPLE_BYTES = 8_192

export interface IVerifiedReadPath {
  rawPath: string
  displayPath: string
  lexicalPath: string
  realPath: string
  lexicalBase: string
  realBase: string
}

export interface IVerifiedTextFile extends IVerifiedReadPath {
  text: string
  byteLength: number
}

export interface IVerifiedWritePath extends IVerifiedReadPath {
  realParent: string
}

export interface IFileStatFingerprint {
  dev: bigint
  ino: bigint
  size: bigint
  mtimeNs: bigint
  mode: number
}

export interface IVerifiedTextFileWithStat extends IVerifiedWritePath {
  text: string
  rawBuffer: Buffer
  byteLength: number
  stat: IFileStatFingerprint
}

/** True when any path segment is `.git` (case-insensitive). */
export function isGitInternalPath(target: string): boolean {
  const normalized = target.replaceAll('\\', '/')
  return normalized.split('/').some((segment) => segment.toLowerCase() === '.git')
}

export function assertChainNotGitInternal(baseDir: string, targetPath: string, rawPath: string): void {
  if (isGitInternalPath(rawPath) || isGitInternalPath(targetPath)) {
    throw new Error(`Blocked protected .git path: ${rawPath}`)
  }
  for (const step of collectAncestorChain(baseDir, targetPath)) {
    if (isGitInternalPath(step)) {
      throw new Error(`Blocked protected .git path: ${rawPath}`)
    }
  }
}

export function assertLexicalChainNotSecret(baseDir: string, lexicalPath: string, rawPath: string): void {
  if (isSecretPath(rawPath) || isSecretPath(lexicalPath)) {
    throw new Error(`Blocked secret path: ${rawPath}`)
  }
  for (const step of collectAncestorChain(baseDir, lexicalPath)) {
    if (isSecretPath(step)) {
      throw new Error(`Blocked secret path: ${rawPath}`)
    }
  }
}

export function assertCanonicalChainNotSecret(realBase: string, realPath: string, rawPath: string): void {
  assertSecretPaths('read', { path: realPath }, realBase)
  for (const step of collectAncestorChain(realBase, realPath)) {
    if (isSecretPath(step)) {
      throw new Error(`Blocked secret path: ${rawPath}`)
    }
  }
}

/**
 * Walk every in-workspace path component below baseDir via `lstatSync` BEFORE any `realpathSync`
 * or target-dereferencing guard so denied symlinks fail uniformly with zero target-existence oracle.
 */
function assertNoInWorkspaceSymlinkChain(
  baseDir: string,
  targetPath: string,
  rawPath: string,
  verb: 'read' | 'edit',
): Stats | undefined {
  let leafStat: Stats | undefined
  for (const step of collectAncestorChain(baseDir, targetPath).slice(1)) {
    let stepStat: Stats
    try {
      stepStat = lstatSync(step)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new Error(`File not found: ${rawPath}`)
      }
      throw new Error(`Unable to inspect path ${rawPath}: ${(error as Error).message}`)
    }
    if (stepStat.isSymbolicLink()) {
      throw new Error(`Refusing to ${verb} symlink: ${rawPath}`)
    }
    leafStat = stepStat
  }
  return leafStat
}

/**
 * Validate a requested read path before opening or probing the filesystem:
 * 1) lexical containment, 2) secret-paths exclusion, 3) lexical PSS ancestor checks,
 * 4) canonical realpath resolution + containment, 5) canonical secret & PSS ancestor checks.
 */
export function assertFastReadPathAllowed(
  rawPath: unknown,
  cwd: string,
  service: PermissionsService,
  approvals?: IFastApprovalLedger,
): IVerifiedReadPath {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.includes('\0')) {
    throw new Error('Invalid file path')
  }

  const trimmed = rawPath.trim()
  const lexicalBase = resolve(cwd)
  const lexicalPath = isAbsolute(trimmed) ? resolve(trimmed) : resolve(lexicalBase, trimmed)

  if (!isWithinBase(lexicalPath, lexicalBase)) {
    throw new Error(`Path escapes workspace root: ${trimmed}`)
  }

  // Run lexical secret, .git, PSS, and lstat symlink-chain checks before realpath dereferencing
  // so denied paths or symlinks never leak target existence via realpathSync errors.
  assertLexicalChainNotSecret(lexicalBase, lexicalPath, trimmed)
  assertChainNotGitInternal(lexicalBase, lexicalPath, trimmed)
  assertChainPssAllowed(lexicalBase, lexicalPath, service, approvals, trimmed)
  assertNoInWorkspaceSymlinkChain(lexicalBase, lexicalPath, trimmed, 'read')

  let realBase: string
  let realPath: string
  try {
    realBase = realpathSync(lexicalBase)
    realPath = realpathSync(lexicalPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') {
      throw new Error(`File not found: ${trimmed}`)
    }
    throw new Error(`Unable to resolve path ${trimmed}: ${(error as Error).message}`)
  }

  if (!isWithinBase(realPath, realBase)) {
    throw new Error(`Resolved path escapes workspace root: ${trimmed}`)
  }

  // Re-check resolved realpath chain to block `.env`, `.git`, or PSS-denied targets.
  assertCanonicalChainNotSecret(realBase, realPath, trimmed)
  assertChainNotGitInternal(realBase, realPath, trimmed)
  assertChainPssAllowed(realBase, realPath, service, approvals, trimmed)

  const displayRel = relative(realBase, realPath).replace(/\\/g, '/')
  return {
    rawPath: trimmed,
    displayPath: displayRel.length > 0 ? displayRel : '.',
    lexicalPath,
    realPath,
    lexicalBase,
    realBase,
  }
}

function resolveMissingCandidateCanonicalPath(lexicalPath: string, realBase: string): string | null {
  try {
    const resolved = resolveBestEffortCanonicalPath(lexicalPath)
    return isWithinBase(resolved, realBase) ? resolved : null
  } catch {
    return null
  }
}

/** Check whether snapshot scanning may inspect a lexical/real path without mutating or leaking secrets. */
export function isSnapshotPathAllowed(
  candidatePath: string,
  cwd: string,
  service?: PermissionsService,
  approvals?: IFastApprovalLedger,
  options?: { allowMissing?: boolean },
): boolean {
  if (!candidatePath || candidatePath.includes('\0')) {
    return false
  }
  const lexicalBase = resolve(cwd)
  const lexicalPath = isAbsolute(candidatePath) ? resolve(candidatePath) : resolve(lexicalBase, candidatePath)
  if (!isWithinBase(lexicalPath, lexicalBase)) {
    return false
  }
  try {
    assertLexicalChainNotSecret(lexicalBase, lexicalPath, candidatePath)
    assertChainNotGitInternal(lexicalBase, lexicalPath, candidatePath)
    if (service) {
      assertChainPssAllowed(lexicalBase, lexicalPath, service, approvals, candidatePath)
    }
    const realBase = realpathSync(lexicalBase)
    let realPath: string
    try {
      realPath = realpathSync(lexicalPath)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT' || !options?.allowMissing) {
        return false
      }
      const synthetic = resolveMissingCandidateCanonicalPath(lexicalPath, realBase)
      if (!synthetic) {
        return false
      }
      realPath = synthetic
    }
    if (!isWithinBase(realPath, realBase)) {
      return false
    }
    if (options?.allowMissing) {
      for (const step of collectAncestorChain(realBase, realPath)) {
        if (isSecretPath(step)) {
          return false
        }
      }
    } else {
      assertCanonicalChainNotSecret(realBase, realPath, candidatePath)
    }
    assertChainNotGitInternal(realBase, realPath, candidatePath)
    if (service) {
      assertChainPssAllowed(realBase, realPath, service, approvals, candidatePath)
    }
    return true
  } catch {
    return false
  }
}

function decodeTextBuffer(buffer: Buffer, label: string): string {
  if (
    buffer.length >= 2 &&
    ((buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff))
  ) {
    throw new Error(`UTF-16 encoded file is not supported: ${label}`)
  }

  const sample = buffer.subarray(0, Math.min(buffer.length, BINARY_SAMPLE_BYTES))
  if (sample.includes(0)) {
    throw new Error(`Binary file is not supported: ${label}`)
  }

  let controlCount = 0
  for (let i = 0; i < sample.length; i += 1) {
    const b = sample[i]!
    const isWhitespaceControl =
      b === 0x09 || b === 0x0a || b === 0x0d || b === 0x0c || b === 0x0b || b === 0x08
    if (b < 0x20 && !isWhitespaceControl) {
      controlCount += 1
    }
  }
  if (sample.length > 0 && controlCount / sample.length > 0.3) {
    throw new Error(`Binary file is not supported: ${label}`)
  }

  return buffer.toString('utf8')
}

function openAndReadVerifiedTextFile(
  verified: IVerifiedReadPath | IVerifiedWritePath,
  maxBytes: number,
): {
  text: string
  rawBuffer: Buffer
  byteLength: number
  stat: IFileStatFingerprint
} {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
  const fd = openSync(verified.realPath, flags)
  try {
    const stats = fstatSync(fd, { bigint: true })
    if (!stats.isFile()) {
      throw new Error(`Not a regular file: ${verified.displayPath}`)
    }
    const maxBytesBigInt = BigInt(maxBytes)
    if (stats.size > maxBytesBigInt) {
      throw new Error(
        `File exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit (${stats.size} bytes): ${verified.displayPath}`,
      )
    }
    const rawBuffer = readFileSync(fd)
    if (rawBuffer.length > maxBytes) {
      throw new Error(
        `File exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit (${rawBuffer.length} bytes): ${verified.displayPath}`,
      )
    }
    const text = decodeTextBuffer(rawBuffer, verified.displayPath)
    return {
      text,
      rawBuffer,
      byteLength: rawBuffer.length,
      stat: {
        dev: stats.dev,
        ino: stats.ino,
        size: stats.size,
        mtimeNs: stats.mtimeNs,
        mode: Number(stats.mode),
      },
    }
  } finally {
    closeSync(fd)
  }
}

/**
 * Open an already-authorized canonical path using O_NOFOLLOW + fstat verification to prevent
 * symlink-swap TOCTOU races and enforce regular-file and size limits.
 */
export function readVerifiedTextFile(
  verified: IVerifiedReadPath,
  maxBytes = MAX_FAST_TEXT_FILE_BYTES,
): IVerifiedTextFile {
  const { text, byteLength } = openAndReadVerifiedTextFile(verified, maxBytes)
  return {
    ...verified,
    text,
    byteLength,
  }
}

/**
 * Validate an existing regular workspace file target for atomic edits:
 * 1) lexical confinement (and not workspace root), 2) secret-paths & `.git` blocking,
 * 3) lexical PSS (`path_read`, `path_write`, `read`, `edit`, `write`) before fs probing,
 * 4) lstat non-symlink regular file check, 5) canonical realpath containment & re-checks.
 */
export function assertFastWritePathAllowed(
  rawPath: unknown,
  cwd: string,
  service: PermissionsService,
  approvals?: IFastApprovalLedger,
): IVerifiedWritePath {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.includes('\0')) {
    throw new Error('Invalid file path')
  }

  const trimmed = rawPath.trim()
  const lexicalBase = resolve(cwd)
  const lexicalPath = isAbsolute(trimmed) ? resolve(trimmed) : resolve(lexicalBase, trimmed)

  if (!isWithinBase(lexicalPath, lexicalBase)) {
    throw new Error(`Path escapes workspace root: ${trimmed}`)
  }
  if (lexicalPath === lexicalBase) {
    throw new Error(`Cannot edit workspace root directory: ${trimmed}`)
  }

  // Run lexical secret, .git, PSS, and lstat symlink-chain checks before dereferencing to avoid existence oracles.
  assertLexicalChainNotSecret(lexicalBase, lexicalPath, trimmed)
  assertChainNotGitInternal(lexicalBase, lexicalPath, trimmed)
  assertChainPssAllowed(lexicalBase, lexicalPath, service, approvals, trimmed, WRITE_SURFACES)

  const preStat = assertNoInWorkspaceSymlinkChain(lexicalBase, lexicalPath, trimmed, 'edit')
  if (!preStat || !preStat.isFile()) {
    throw new Error(`Not a regular file: ${trimmed}`)
  }

  let realBase: string
  let realParent: string
  let realPath: string
  try {
    realBase = realpathSync(lexicalBase)
    realParent = realpathSync(dirname(lexicalPath))
    realPath = realpathSync(lexicalPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') {
      throw new Error(`File not found: ${trimmed}`)
    }
    throw new Error(`Unable to resolve path ${trimmed}: ${(error as Error).message}`)
  }

  if (
    !isWithinBase(realParent, realBase) ||
    !isWithinBase(realPath, realBase) ||
    realPath !== resolve(realParent, basename(lexicalPath))
  ) {
    throw new Error(`Resolved path escapes workspace root: ${trimmed}`)
  }

  assertCanonicalChainNotSecret(realBase, realPath, trimmed)
  assertChainNotGitInternal(realBase, realPath, trimmed)
  assertChainPssAllowed(realBase, realPath, service, approvals, trimmed, WRITE_SURFACES)

  const displayRel = relative(realBase, realPath).replace(/\\/g, '/')
  return {
    rawPath: trimmed,
    displayPath: displayRel.length > 0 ? displayRel : '.',
    lexicalPath,
    realPath,
    lexicalBase,
    realBase,
    realParent,
  }
}

/**
 * Open an already-authorized writable file target with O_NOFOLLOW, decode UTF-8 text,
 * and capture raw bytes + inode/stat fingerprint for pre-commit TOCTOU verification and rollback.
 */
export function readVerifiedTextFileWithStat(
  verified: IVerifiedWritePath,
  maxBytes = MAX_FAST_TEXT_FILE_BYTES,
): IVerifiedTextFileWithStat {
  const { text, rawBuffer, byteLength, stat } = openAndReadVerifiedTextFile(verified, maxBytes)
  return {
    ...verified,
    text,
    rawBuffer,
    byteLength,
    stat,
  }
}

export function resolveBestEffortCanonicalPath(targetPath: string, remainingHops = 40): string {
  const normalizedTarget = resolve(targetPath)
  let cursor = normalizedTarget
  while (true) {
    try {
      const realCursor = realpathSync(cursor)
      if (cursor === normalizedTarget) {
        return realCursor
      }
      const tail = relative(cursor, normalizedTarget)
      return resolve(realCursor, tail)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ELOOP') {
        throw new Error(`Symbolic link loop detected while resolving: ${targetPath}`)
      }
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw error
      }

      // Follow dangling symlinks explicitly before walking upward; otherwise dirname(cursor)
      // would resolve to the symlink's parent and mask external or secret targets.
      let linkStat: Stats | undefined
      try {
        linkStat = lstatSync(cursor)
      } catch {
        linkStat = undefined
      }

      if (linkStat?.isSymbolicLink()) {
        if (remainingHops <= 0) {
          throw new Error(`Too many levels of symbolic links while resolving: ${targetPath}`)
        }
        const rawLinkTarget = readlinkSync(cursor)
        const parentDir = dirname(cursor)
        let baseForLink = parentDir
        try {
          baseForLink = realpathSync(parentDir)
        } catch {
          // Keep unresolved parentDir; remaining symlink steps in parentDir resolve recursively.
        }
        const resolvedTarget = isAbsolute(rawLinkTarget)
          ? resolve(rawLinkTarget)
          : resolve(baseForLink, rawLinkTarget)
        const tail = cursor === normalizedTarget ? '' : relative(cursor, normalizedTarget)
        const nextTarget = tail ? resolve(resolvedTarget, tail) : resolvedTarget
        return resolveBestEffortCanonicalPath(nextTarget, remainingHops - 1)
      }

      const parent = dirname(cursor)
      if (parent === cursor) {
        return normalizedTarget
      }
      cursor = parent
    }
  }
}
