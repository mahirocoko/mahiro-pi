import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PermissionsService } from '@gotgenes/pi-permission-system'
import type { assertFastWritePathAllowed } from '../../lib/fast/security.ts'

export const SESSION_SERVICES_KEY = Symbol.for('@gotgenes/pi-permission-system:session-services')

export type RuleState = 'allow' | 'deny' | 'ask'

export interface IMockPermissionDecision {
  state: RuleState
  matchedPattern?: string
  reason?: string
  source?: string
  origin?: string
}

export type PermissionResolver = (surface: string, value?: string) => IMockPermissionDecision

/**
 * Creates a minimal in-memory PSS service double for fast-tool unit tests.
 */
export function createMockPermissionsService(resolver: PermissionResolver): PermissionsService {
  return {
    checkPermission(surface: string, value?: string) {
      const resolved = resolver(surface, value)
      return {
        toolName: surface,
        matchedSurface: surface,
        matchedPattern: resolved.matchedPattern,
        state: resolved.state,
        reason: resolved.reason,
        source: resolved.source ?? 'tool',
        origin: resolved.origin ?? 'global',
      }
    },
    isToolFullyDenied(toolName: string) {
      return resolver(toolName).state === 'deny'
    },
    registerToolInputFormatter() {
      return () => {}
    },
    registerToolInputExtractor() {
      return () => {}
    },
  } as unknown as PermissionsService
}

/**
 * Registers a session-scoped PermissionsService on globalThis and returns a cleanup callback.
 */
export function registerSessionService(sessionId: string, service: PermissionsService): () => void {
  const store = globalThis as Record<symbol, unknown>
  let map = store[SESSION_SERVICES_KEY] as Map<string, PermissionsService> | undefined
  if (!map) {
    map = new Map<string, PermissionsService>()
    store[SESSION_SERVICES_KEY] = map
  }
  map.set(sessionId, service)
  return () => {
    if (map?.get(sessionId) === service) {
      map.delete(sessionId)
    }
  }
}

/**
 * Runs a callback with a mock PermissionsService bound to `sessionId`, then unregisters it.
 */
export async function withPssSession<T>(
  sessionId: string,
  resolver: PermissionResolver,
  fn: (service: Parameters<typeof assertFastWritePathAllowed>[2]) => Promise<T> | T,
): Promise<T> {
  const service = createMockPermissionsService(resolver)
  const unregister = registerSessionService(sessionId, service)
  try {
    return await fn(service as unknown as Parameters<typeof assertFastWritePathAllowed>[2])
  } finally {
    unregister()
  }
}

/**
 * Creates a temporary test directory and removes it after `fn` completes.
 * Two-argument calls preserve realpath canonicalization; single-argument calls keep lexical paths.
 */
export function withTempDir(prefix: string, fn: (dir: string) => void | Promise<void>): Promise<void> | void
export function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T>
export function withTempDir<T>(
  prefixOrFn: string | ((dir: string) => Promise<T> | T),
  maybeFn?: (dir: string) => void | Promise<void>,
): Promise<T | void> | void {
  if (typeof prefixOrFn === 'function') {
    const dir = mkdtempSync(join(tmpdir(), 'mahiro-fast-phase2-'))
    return (async () => {
      try {
        return await prefixOrFn(dir)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })()
  }
  const fn = maybeFn
  if (!fn) {
    throw new TypeError('withTempDir(prefix, fn) requires a callback function')
  }
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefixOrFn)))
  let asyncResult: Promise<void> | undefined
  try {
    const out = fn(dir)
    if (out && typeof (out as Promise<void>).then === 'function') {
      asyncResult = (out as Promise<void>).finally(() => {
        rmSync(dir, { recursive: true, force: true })
      })
      return asyncResult
    }
  } finally {
    if (!asyncResult) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

/**
 * Executes a short synchronous git command inside a test repository fixture.
 */
export function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 15_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}
