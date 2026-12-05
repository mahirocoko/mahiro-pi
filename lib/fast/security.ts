/**
 * Mandatory security, containment, secret-path, PSS, and TOCTOU-hardened file reading
 * boundaries for mahiro-fast.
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
  statSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PermissionCheckResult, PermissionsService } from '@gotgenes/pi-permission-system'
import { assertSecretPaths, isSecretPath } from '../guards/secret-paths.mjs'

export const MAX_FAST_TEXT_FILE_BYTES = 10 * 1024 * 1024

const READ_SURFACES = ['path_read', 'read'] as const
const WRITE_SURFACES = ['path_read', 'path_write', 'read', 'edit', 'write'] as const
const CHECK_PATH_SURFACES = ['path_read', 'path_write'] as const
const BINARY_SAMPLE_BYTES = 8_192
const PSS_SESSION_SERVICES_KEY = Symbol.for('@gotgenes/pi-permission-system:session-services')

export const BLOCKED_CHECK_WRAPPERS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ash',
  'ksh',
  'csh',
  'tcsh',
  'fish',
  'cmd',
  'cmd.exe',
  'powershell',
  'pwsh',
  'sudo',
  'su',
  'doas',
  'env',
  'xargs',
  'eval',
  'exec',
  'nohup',
  'setsid',
  'osascript',
  'open',
  'script',
  'expect',
  'screen',
  'tmux',
  'chroot',
  'nsenter',
])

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

export interface IVerifiedCheckCommand {
  name: string
  command: string
  normalizedCommand: string
  argv: string[]
  cwd: string
  displayCwd: string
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
      if (rel && !isEscapingRelativePath(rel) && !isAbsolute(rel)) {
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

function isEscapingRelativePath(rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')
}

/** True when targetPath equals baseDir or resides cleanly inside it. */
export function isWithinBase(targetPath: string, baseDir: string): boolean {
  const rel = relative(baseDir, targetPath)
  return rel === '' || (!isEscapingRelativePath(rel) && !isAbsolute(rel))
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

/** True when any path segment is `.git` (case-insensitive). */
export function isGitInternalPath(target: string): boolean {
  const normalized = target.replaceAll('\\', '/')
  return normalized.split('/').some((segment) => segment.toLowerCase() === '.git')
}

function assertChainNotGitInternal(baseDir: string, targetPath: string, rawPath: string): void {
  if (isGitInternalPath(rawPath) || isGitInternalPath(targetPath)) {
    throw new Error(`Blocked protected .git path: ${rawPath}`)
  }
  for (const step of collectAncestorChain(baseDir, targetPath)) {
    if (isGitInternalPath(step)) {
      throw new Error(`Blocked protected .git path: ${rawPath}`)
    }
  }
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
  surface: string,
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

  if (surface === 'read' || surface === 'edit' || surface === 'write') {
    const isExplicitToolPathRule =
      decision.matchedSurface === surface &&
      decision.matchedPattern !== undefined &&
      !isWildcardPattern(decision.matchedPattern)
    if (!isExplicitToolPathRule) {
      return false
    }
    if (decision.state === 'deny') {
      return true
    }
    return !approvals?.allowsPath(surface, candidate, baseDir)
  }

  // `path_read` / `path_write`: skip rules from unrelated/universal catch-all surfaces (e.g. `*`).
  if (
    decision.matchedSurface !== undefined &&
    decision.matchedSurface !== surface &&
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
  surfaces: readonly string[] = READ_SURFACES,
): void {
  const chain = collectAncestorChain(baseDir, candidatePath)
  const targetStep = chain[chain.length - 1]
  for (const step of chain) {
    const isTarget = step === targetStep
    for (const surface of surfaces) {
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
      ...verified,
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

const UNSAFE_UNQUOTED_SHELL_CHARS = new Set([
  ';',
  '&',
  '|',
  '>',
  '<',
  '`',
  '$',
  '(',
  ')',
  '{',
  '}',
  '*',
  '?',
  '[',
  ']',
  '~',
  '\\',
  '#',
  '!',
])

function formatShellSafeToken(token: string): string {
  if (/^[A-Za-z0-9_.,:/@=+-]+$/.test(token)) {
    return token
  }
  if (!token.includes("'")) {
    return `'${token}'`
  }
  if (!token.includes('"')) {
    return `"${token}"`
  }
  return `'${token.replaceAll("'", "'\"'\"'")}'`
}

/**
 * Parse a single metacharacter-free command into argv for `spawn(..., { shell: false })`.
 * Rejects shell operators, globs, expansions, inline env assignments, and blocked shell/exec wrappers.
 */
export function tokenizeSafeCheckCommand(rawCommand: string): {
  command: string
  normalizedCommand: string
  argv: string[]
} {
  if (typeof rawCommand !== 'string') {
    throw new Error('Check command must be a string')
  }
  if (rawCommand.includes('\0') || rawCommand.includes('\n') || rawCommand.includes('\r')) {
    throw new Error('Multi-line or NUL commands are not allowed in mh_fast_run_checks')
  }
  const command = rawCommand.trim()
  if (command.length === 0) {
    throw new Error('Check command cannot be empty')
  }

  const argv: string[] = []
  let current = ''
  let hasToken = false
  let quote: "'" | '"' | null = null

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!
    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        current += ch
      }
      continue
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '$' || ch === '`' || ch === '\\') {
        throw new Error(`Unsupported shell expansion or escape '${ch}' inside double quotes: ${command}`)
      } else {
        current += ch
      }
      continue
    }

    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        argv.push(current)
        current = ''
        hasToken = false
      }
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }

    if (UNSAFE_UNQUOTED_SHELL_CHARS.has(ch)) {
      throw new Error(
        `Shell metacharacter or glob '${ch}' is not allowed in mh_fast_run_checks; use native bash if shell features are required`,
      )
    }

    current += ch
    hasToken = true
  }

  if (quote !== null) {
    throw new Error(`Unclosed ${quote} quote in check command: ${command}`)
  }
  if (hasToken) {
    argv.push(current)
  }

  if (argv.length === 0 || !argv[0]) {
    throw new Error('Check command has no executable')
  }

  const exeToken = argv[0]
  if (exeToken.includes('=')) {
    throw new Error(`Inline environment assignments are not allowed in mh_fast_run_checks: ${exeToken}`)
  }

  const exeBase = basename(exeToken.replaceAll('\\', '/')).toLowerCase()
  const exeStem = exeBase.endsWith('.exe') ? exeBase.slice(0, -4) : exeBase
  if (BLOCKED_CHECK_WRAPPERS.has(exeBase) || BLOCKED_CHECK_WRAPPERS.has(exeStem)) {
    throw new Error(
      `Wrapper/shell executable '${exeToken}' is blocked in mh_fast_run_checks; run concrete tool binaries directly or use native bash`,
    )
  }
  if (isSecretPath(exeToken)) {
    throw new Error(`Blocked secret executable path: ${exeToken}`)
  }

  const normalizedCommand = argv.map((part) => formatShellSafeToken(part)).join(' ')
  return { command, normalizedCommand, argv }
}

function resolveBestEffortCanonicalPath(targetPath: string, remainingHops = 40): string {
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

function resolveLexicalCheckDirectory(rawCwd: string | undefined, lexicalBase: string): string {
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

function resolvePhysicalCheckDirectory(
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

function looksLikeSyntacticPathOperand(candidate: string): boolean {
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

const MAX_CHECK_ARG_WORKLIST = 256
const MAX_CHECK_ARG_CANDIDATES = 256
const MAX_CHECK_SHORT_FLAG_SCAN = 64
const MAX_CHECK_LONG_FLAG_DELIMITERS = 32

interface ICheckArgCandidate {
  value: string
  isFlagComposite: boolean
  isShortBundleTail?: boolean
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value)
}

function isFileUrl(value: string): boolean {
  return /^file:\/\//i.test(value)
}

function findFileUrlColonScanStart(value: string): number {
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

function findUrlSchemeIndex(value: string): number {
  const match = /(?:https?|file):\/\//i.exec(value)
  return match ? match.index : -1
}

function findEmbeddedFileSchemeIndex(value: string): number {
  const match = /file:\/\//i.exec(value)
  return match && match.index > 0 ? match.index : -1
}

function hasEmbeddedUrlScheme(value: string): boolean {
  return findUrlSchemeIndex(value) >= 0
}

function findFlagEmbeddedScheme(token: string): { schemeStart: number; scheme: 'http' | 'file' } | undefined {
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

function isShortFlagSchemeBoundary(token: string, prefix: string, index: number): boolean {
  return token.slice(index, index + 2) === '//' && /(?:https?|file):$/i.test(prefix)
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

function extractCheckArgCandidates(arg: string): ICheckArgCandidate[] {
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

function shouldVerifyCheckPathCandidate(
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

function verifyCheckPathOperand(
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

function isPathStyleExecutable(exeToken: string): boolean {
  return (
    exeToken.includes('/') ||
    exeToken.includes('\\') ||
    exeToken === '.' ||
    exeToken === '..' ||
    exeToken.startsWith('.')
  )
}

function assertLexicalExecutablePreCheck(exeToken: string, lexicalBase: string, lexicalCwd: string): void {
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

function assertLexicalArgsPreCheck(args: string[]): void {
  for (const arg of args) {
    extractCheckArgCandidates(arg)
  }
}

function assertCheckExecutableAllowed(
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

function buildCheckBashCandidates(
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

function rebaseSpeculativeRelativeValue(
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

function findInteriorPlusStart(val: string): number {
  const signPrefixLen = /^[-+]+/.exec(val)?.[0].length ?? 0
  return Math.max(1, signPrefixLen)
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

  let total = 1
  for (const options of partVariantLists) {
    total *= options.length
    if (total > MAX_SPECULATIVE_TOKEN_VARIANTS + 1) {
      throwSpeculativeComplexityError(rawVal)
    }
  }

  let combined = [...partVariantLists[0]!]
  for (let i = 1; i < partVariantLists.length; i += 1) {
    const nextOptions = partVariantLists[i]!
    const nextCombined: string[] = []
    for (const prefix of combined) {
      for (const option of nextOptions) {
        nextCombined.push(`${prefix}${sep}${option}`)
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

  let total = 1
  for (const pair of pairOptions) {
    total *= pair.options.length
    if (total > MAX_SPECULATIVE_TOKEN_VARIANTS + 1) {
      throwSpeculativeComplexityError(val)
    }
  }

  let combined = [head]
  for (const pair of pairOptions) {
    const nextCombined: string[] = []
    for (const prefix of combined) {
      for (const option of pair.options) {
        nextCombined.push(`${prefix}${pair.sep}${option}`)
      }
    }
    combined = nextCombined
  }

  const variants: string[] = []
  const seen = new Set<string>()
  for (const candidate of combined) {
    if (candidate !== val && !seen.has(candidate)) {
      seen.add(candidate)
      variants.push(candidate)
    }
  }
  return variants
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
