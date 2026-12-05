/**
 * Private overflow spill store for mahiro-fast tool outputs.
 * Adapted in clean TypeScript from INK-Q/agy-fast (MIT) and grounded on mahiro-pi agentDir ownership.
 */

import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { resolveAgentDir } from '../setup.ts'
import { sliceUtf8Bytes, utf8ByteLength } from './budget.ts'

export const SPILL_MAX_FILE_BYTES = 2 * 1024 * 1024
export const SPILL_MAX_FILES = 20
export const SPILL_TTL_MS = 24 * 60 * 60 * 1000
const SPILL_DISABLED_VALUES = new Set(['off', '0', 'false', 'disabled'])

export interface ISpillOptions {
  spillDir?: string
  maxFiles?: number
  ttlMs?: number
  env?: NodeJS.ProcessEnv
}

export interface ISpillWriteResult {
  path: string
  bytes: number
  truncated: boolean
}

/** Return false when spill writes are explicitly disabled via MAHIRO_PI_FAST_SPILL. */
export function isSpillEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env.MAHIRO_PI_FAST_SPILL?.trim().toLowerCase()
  return !flag || !SPILL_DISABLED_VALUES.has(flag)
}

/**
 * Resolve the private mahiro-fast spill directory.
 * Uses explicit test override or canonical MAHIRO_PI_FAST_CACHE_DIR if provided,
 * otherwise `<resolveAgentDir()>/cache/mahiro-fast/spills`.
 */
export function resolveSpillDir(options: ISpillOptions = {}): string {
  const env = options.env ?? process.env
  if (options.spillDir) {
    const trimmed = options.spillDir.trim()
    if (!isAbsolute(trimmed)) {
      throw new Error(`Invalid non-absolute spillDir: ${options.spillDir}`)
    }
    return resolve(trimmed)
  }

  const override = env.MAHIRO_PI_FAST_CACHE_DIR?.trim()
  if (override && isAbsolute(override)) {
    return join(resolve(override), 'spills')
  }

  return join(resolveAgentDir(undefined, env), 'cache', 'mahiro-fast', 'spills')
}

function assertOwnedNonSymlinkDir(dirPath: string): void {
  const stats = lstatSync(dirPath)
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Refusing symlinked or non-directory spill path: ${dirPath}`)
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid !== undefined && stats.uid !== uid) {
    throw new Error(`Refusing spill directory not owned by current user: ${dirPath}`)
  }
}

function ensurePrivateDir(dirPath: string): string {
  const resolved = resolve(dirPath)
  mkdirSync(resolved, { recursive: true, mode: 0o700 })
  assertOwnedNonSymlinkDir(resolved)
  chmodSync(resolved, 0o700)
  return realpathSync(resolved)
}

function sanitizePrefix(prefix: string): string {
  const cleaned = prefix
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return cleaned || 'fast'
}

/** Remove stale (> ttlMs) and excess (> maxFiles) spill files inside the private spill directory. */
export function rotateSpillFiles(
  spillDir: string,
  maxFiles = SPILL_MAX_FILES,
  ttlMs = SPILL_TTL_MS,
  nowMs = Date.now(),
): void {
  let names: string[]
  try {
    names = readdirSync(spillDir)
  } catch {
    return
  }

  const entries: Array<{ fullPath: string; mtimeMs: number }> = []
  for (const name of names) {
    if (!name.endsWith('.txt') || name.startsWith('.')) {
      continue
    }
    const fullPath = join(spillDir, name)
    try {
      const stats = lstatSync(fullPath)
      if (!stats.isFile() || stats.isSymbolicLink()) {
        continue
      }
      if (nowMs - stats.mtimeMs > ttlMs) {
        unlinkSync(fullPath)
        continue
      }
      entries.push({ fullPath, mtimeMs: stats.mtimeMs })
    } catch {
      // Ignore concurrent cleanup errors on best-effort rotation.
    }
  }

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (let i = Math.max(0, maxFiles); i < entries.length; i += 1) {
    try {
      unlinkSync(entries[i]!.fullPath)
    } catch {
      // Ignore best-effort deletion failure.
    }
  }
}

/**
 * Atomically create a 0600 exclusive spill file under the private mahiro-fast cache directory.
 * Returns null if spills are disabled or if directory ownership validation fails.
 */
export function writeSpillFile(
  content: string,
  prefix = 'mahiro-fast',
  options: ISpillOptions = {},
): ISpillWriteResult | null {
  const env = options.env ?? process.env
  if (!isSpillEnabled(env)) {
    return null
  }

  let safeDir: string
  try {
    safeDir = ensurePrivateDir(resolveSpillDir(options))
  } catch {
    return null
  }

  const notice = '\n... [spill capped at 2 MiB]'
  const rawBytes = utf8ByteLength(content)
  let payload = content
  let truncated = false
  if (rawBytes > SPILL_MAX_FILE_BYTES) {
    const allowed = Math.max(0, SPILL_MAX_FILE_BYTES - utf8ByteLength(notice))
    payload = `${sliceUtf8Bytes(content, allowed)}${notice}`
    truncated = true
  }

  const fileName = `${sanitizePrefix(prefix)}-${Date.now()}-${randomUUID().slice(0, 8)}.txt`
  const filePath = join(safeDir, fileName)
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0)
  let fd: number | undefined
  try {
    fd = openSync(filePath, flags, 0o600)
    fchmodSync(fd, 0o600)
    const buffer = Buffer.from(payload, 'utf8')
    let written = 0
    while (written < buffer.length) {
      written += writeSync(fd, buffer, written, buffer.length - written)
    }
    const postStat = fstatSync(fd)
    if (!postStat.isFile()) {
      throw new Error('Spill target is not a regular file')
    }
    rotateSpillFiles(safeDir, options.maxFiles ?? SPILL_MAX_FILES, options.ttlMs ?? SPILL_TTL_MS)
    return {
      path: filePath,
      bytes: buffer.length,
      truncated,
    }
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      closeSync(fd)
    }
  }
}

export interface ISpillFinalizeOptions {
  spillDir?: string
  allowSpill?: boolean
  env?: NodeJS.ProcessEnv
}

export interface ISpillFinalizedResult {
  text: string
  bytes: number
  fullBytes: number
  truncated: boolean
  spillPath: string | undefined
}

/** Enforce maxBytes UTF-8 inline cap and spill full output into private 0600 storage when truncated. */
export function finalizeWithOptionalSpill(
  fullText: string,
  fitInline: (budgetBytes: number) => { text: string },
  maxBytes: number,
  spillPrefix: string,
  options: ISpillFinalizeOptions = {},
): ISpillFinalizedResult {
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
