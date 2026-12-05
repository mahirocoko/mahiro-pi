/**
 * Session-level Pi Permission System (PSS) resolution, per-turn approval tracking,
 * and path/tool policy authorization helpers for mahiro-fast.
 */

import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { PermissionCheckResult, PermissionsService } from '@gotgenes/pi-permission-system'

export const READ_SURFACES = ['path_read', 'read'] as const
export const WRITE_SURFACES = ['path_read', 'path_write', 'read', 'edit', 'write'] as const
export const CHECK_PATH_SURFACES = ['path_read', 'path_write'] as const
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

export function isEscapingRelativePath(rel: string): boolean {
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

export function isWildcardPattern(pattern: string | undefined): boolean {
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

export function assertChainPssAllowed(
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
