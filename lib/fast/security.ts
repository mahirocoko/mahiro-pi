/**
 * Mandatory security, containment, secret-path, PSS, and TOCTOU-hardened file reading
 * boundaries for mahiro-fast.
 */

import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { PermissionCheckResult, PermissionsService } from '@gotgenes/pi-permission-system'
import { assertSecretPaths, isSecretPath } from '../guards/secret-paths.mjs'

export const MAX_FAST_TEXT_FILE_BYTES = 10 * 1024 * 1024

const READ_SURFACES = ['path_read', 'read'] as const
const BINARY_SAMPLE_BYTES = 8_192
const PSS_SESSION_SERVICES_KEY = Symbol.for('@gotgenes/pi-permission-system:session-services')

type PermissionsServiceGetter = (sessionId: string) => PermissionsService | undefined

let cachedPermissionsGetter: PermissionsServiceGetter | undefined
let permissionsGetterAttempted = false

export interface IFastApprovalLedger {
  allowsTool(toolName: string): boolean
  allowsPath(surface: string, candidatePath: string, baseDir?: string): boolean
}

/** Lazily load the official PSS accessor under TS-capable loaders (e.g. Pi's jiti). */
export async function loadPermissionsAccessor(): Promise<PermissionsServiceGetter | undefined> {
  if (cachedPermissionsGetter || permissionsGetterAttempted) {
    return cachedPermissionsGetter
  }
  permissionsGetterAttempted = true
  try {
    const mod = await import('@gotgenes/pi-permission-system')
    if (typeof mod?.getPermissionsService === 'function') {
      cachedPermissionsGetter = mod.getPermissionsService
    }
  } catch {
    // Bare Node ESM without jiti cannot strip types in node_modules; fall back to the public Symbol.for map.
  }
  return cachedPermissionsGetter
}

/** Resolve the live PSS service for a session without requiring a static runtime import of PSS. */
export function resolvePermissionsService(sessionId: string | undefined): PermissionsService | undefined {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    return undefined
  }
  const candidate = cachedPermissionsGetter
    ? cachedPermissionsGetter(sessionId)
    : (() => {
        const services = (globalThis as Record<PropertyKey, unknown>)[PSS_SESSION_SERVICES_KEY]
        return services instanceof Map
          ? (services.get(sessionId) as PermissionsService | undefined)
          : undefined
      })()
  if (!candidate || typeof candidate.checkPermission !== 'function') {
    return undefined
  }
  return candidate
}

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

/** Tracks explicit per-turn PSS `permissions:decision` allows, cleared at turn end. */
export class FastTurnApprovals implements IFastApprovalLedger {
  private readonly grants = new Set<string>()

  /** Record an allow decision emitted on PSS `permissions:decision`. */
  recordDecision(event: unknown): void {
    if (!event || typeof event !== 'object') {
      return
    }
    const candidate = event as {
      forwarding?: unknown
      result?: unknown
      surface?: unknown
      value?: unknown
    }
    if (candidate.forwarding !== undefined && candidate.forwarding !== null) {
      return
    }
    if (candidate.result !== 'allow') {
      return
    }
    if (typeof candidate.surface !== 'string' || typeof candidate.value !== 'string') {
      return
    }
    const surface = candidate.surface.trim()
    const value = candidate.value
    if (!surface || !value) {
      return
    }
    this.grants.add(`${surface}\0${value}`)
  }

  /** Return true when this turn has a recorded allow matching the tool name. */
  allowsTool(toolName: string): boolean {
    return (
      this.grants.has(`${toolName}\0${toolName}`) ||
      this.grants.has(`tool\0${toolName}`) ||
      this.grants.has(`${toolName}\0*`)
    )
  }

  /** Return true when this turn has a recorded allow for the requested surface and path. */
  allowsPath(surface: string, candidatePath: string, baseDir?: string): boolean {
    const resolved = resolve(candidatePath)
    if (
      this.grants.has(`${surface}\0${candidatePath}`) ||
      this.grants.has(`${surface}\0${resolved}`) ||
      this.grants.has(`path\0${candidatePath}`) ||
      this.grants.has(`path\0${resolved}`)
    ) {
      return true
    }
    if (baseDir !== undefined) {
      const rel = relative(resolve(baseDir), resolved).replace(/\\/g, '/')
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
        return this.grants.has(`${surface}\0${rel}`) || this.grants.has(`path\0${rel}`)
      }
    }
    return false
  }

  /** Clear all per-turn approvals. */
  clear(): void {
    this.grants.clear()
  }
}

/** True when targetPath equals baseDir or resides cleanly inside it. */
export function isWithinBase(targetPath: string, baseDir: string): boolean {
  const rel = relative(baseDir, targetPath)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** Collect baseDir followed by every intermediate path step down to targetPath. */
export function collectAncestorChain(baseDir: string, targetPath: string): string[] {
  const normalizedBase = resolve(baseDir)
  const normalizedTarget = resolve(targetPath)
  if (!isWithinBase(normalizedTarget, normalizedBase)) {
    return [normalizedTarget]
  }
  const chain: string[] = []
  let current = normalizedTarget
  while (true) {
    chain.push(current)
    if (current === normalizedBase) {
      break
    }
    const parent = dirname(current)
    if (parent === current) {
      break
    }
    current = parent
  }
  return chain.reverse()
}

function assertLexicalChainNotSecret(baseDir: string, lexicalPath: string, rawPath: string): void {
  if (isSecretPath(rawPath) || isSecretPath(lexicalPath)) {
    throw new Error(`Blocked secret path: ${rawPath}`)
  }
  for (const step of collectAncestorChain(baseDir, lexicalPath)) {
    if (isSecretPath(step)) {
      throw new Error(`Blocked secret path: ${rawPath}`)
    }
  }
}

function assertCanonicalChainNotSecret(realBase: string, realPath: string, rawPath: string): void {
  assertSecretPaths('read', { path: realPath }, realBase)
  for (const step of collectAncestorChain(realBase, realPath)) {
    if (isSecretPath(step)) {
      throw new Error(`Blocked secret path: ${rawPath}`)
    }
  }
}

function isWildcardPattern(pattern: string | undefined): boolean {
  return pattern === '*' || pattern === '**' || pattern === '**/*'
}

function isBlockingDecision(
  surface: (typeof READ_SURFACES)[number],
  decision: PermissionCheckResult | undefined,
  candidate: string,
  baseDir: string,
  isTarget: boolean,
  approvals?: IFastApprovalLedger,
): boolean {
  if (!decision) {
    return isTarget
  }
  if (decision.state === 'allow') {
    return false
  }
  if (decision.source === 'default' || decision.origin === 'builtin') {
    return false
  }

  if (surface === 'read') {
    const isExplicitReadPathRule =
      decision.matchedSurface === 'read' &&
      decision.matchedPattern !== undefined &&
      !isWildcardPattern(decision.matchedPattern)
    if (!isExplicitReadPathRule) {
      return false
    }
    if (decision.state === 'deny') {
      return true
    }
    return !approvals?.allowsPath('read', candidate, baseDir)
  }

  // `path_read`: skip rules from unrelated/universal catch-all surfaces (e.g. `*`).
  if (
    decision.matchedSurface !== undefined &&
    decision.matchedSurface !== 'path_read' &&
    decision.matchedSurface !== 'path'
  ) {
    return false
  }

  // For ancestors (!isTarget), skip wildcard patterns (`*`, `**`, `**/*`) so rules like
  // `path_read: { "*": "deny", "/repo/src/ok.ts": "allow" }` can still allow explicit targets.
  if (!isTarget && isWildcardPattern(decision.matchedPattern)) {
    return false
  }

  if (decision.state === 'deny') {
    return true
  }
  return !approvals?.allowsPath(surface, candidate, baseDir)
}

function assertChainPssAllowed(
  baseDir: string,
  candidatePath: string,
  service: PermissionsService,
  approvals: IFastApprovalLedger | undefined,
  label: string,
): void {
  const chain = collectAncestorChain(baseDir, candidatePath)
  const targetStep = chain[chain.length - 1]
  for (const step of chain) {
    const isTarget = step === targetStep
    for (const surface of READ_SURFACES) {
      const decision = service.checkPermission(surface, step)
      if (isBlockingDecision(surface, decision, step, baseDir, isTarget, approvals)) {
        const detail = decision?.reason ? ` (${decision.reason})` : ''
        throw new Error(`PSS ${surface} ${decision?.state ?? 'unavailable'} for ${label}${detail}`)
      }
    }
  }
}

/** Fail-closed PSS authorization check for mh_fast_* tools (including inside codemode). */
export function assertFastToolAuthorized(
  toolName: string,
  sessionId: string | undefined,
  approvals?: IFastApprovalLedger,
): PermissionsService {
  const service = resolvePermissionsService(sessionId)
  if (!service) {
    throw new Error(`${toolName}: PSS permission service is unavailable`)
  }
  const decision = service.checkPermission(toolName)
  if (decision.state === 'allow') {
    return service
  }
  if (decision.state === 'ask' && approvals?.allowsTool(toolName)) {
    return service
  }
  const suffix = decision.reason ? ` (${decision.reason})` : ''
  if (decision.state === 'deny') {
    throw new Error(`${toolName}: denied by PSS permission policy${suffix}`)
  }
  throw new Error(
    `${toolName}: PSS permission requires approval (${decision.state})${suffix}; configure "${toolName}": "allow" in PSS`,
  )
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

  // Run lexical secret and PSS checks before any filesystem resolution so denied paths never act as existence oracles.
  assertLexicalChainNotSecret(lexicalBase, lexicalPath, trimmed)
  assertChainPssAllowed(lexicalBase, lexicalPath, service, approvals, trimmed)
  assertSecretPaths('read', { path: trimmed }, lexicalBase)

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

  // Re-check resolved realpath chain to block symlink aliases pointing to `.env` or PSS-denied targets.
  assertCanonicalChainNotSecret(realBase, realPath, trimmed)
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

function resolveMissingCandidateCanonicalPath(
  lexicalBase: string,
  lexicalPath: string,
  realBase: string,
): string | null {
  let cursor = dirname(lexicalPath)
  while (isWithinBase(cursor, lexicalBase)) {
    try {
      const realAncestor = realpathSync(cursor)
      if (!isWithinBase(realAncestor, realBase)) {
        return null
      }
      const tail = relative(cursor, lexicalPath)
      const syntheticReal = resolve(realAncestor, tail)
      return isWithinBase(syntheticReal, realBase) ? syntheticReal : null
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT') {
        return null
      }
      if (cursor === lexicalBase) {
        return null
      }
      const parent = dirname(cursor)
      if (parent === cursor) {
        return null
      }
      cursor = parent
    }
  }
  return null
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
      const synthetic = resolveMissingCandidateCanonicalPath(lexicalBase, lexicalPath, realBase)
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

/**
 * Open an already-authorized canonical path using O_NOFOLLOW + fstat verification to prevent
 * symlink-swap TOCTOU races and enforce regular-file and size limits.
 */
export function readVerifiedTextFile(
  verified: IVerifiedReadPath,
  maxBytes = MAX_FAST_TEXT_FILE_BYTES,
): IVerifiedTextFile {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
  const fd = openSync(verified.realPath, flags)
  try {
    const stats = fstatSync(fd)
    if (!stats.isFile()) {
      throw new Error(`Not a regular file: ${verified.displayPath}`)
    }
    if (stats.size > maxBytes) {
      throw new Error(
        `File exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit (${stats.size} bytes): ${verified.displayPath}`,
      )
    }
    const raw = readFileSync(fd)
    if (raw.length > maxBytes) {
      throw new Error(
        `File exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit (${raw.length} bytes): ${verified.displayPath}`,
      )
    }
    const text = decodeTextBuffer(raw, verified.displayPath)
    return {
      ...verified,
      text,
      byteLength: raw.length,
    }
  } finally {
    closeSync(fd)
  }
}
