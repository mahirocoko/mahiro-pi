import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { objectShape } from './continuity/records.ts'
import { resolveAgentDir } from './setup.ts'

export const YOLO_COMMAND = 'mh-yolo'
export const PSS_AUTO_APPROVE_COMMAND = 'permission-system:auto-approve'

const MAX_YOLO_STATE_BYTES = 512
const AGENT_NAME_PATTERN = /^[a-zA-Z0-9._:-]{1,64}$/

export type YoloPreference = {
  status: 'absent' | 'ok' | 'invalid'
  enabled: boolean
}

export type YoloRequest =
  | { kind: 'status' }
  | { kind: 'help' }
  | { kind: 'usage' }
  | { kind: 'profile'; enabled: boolean }
  | { kind: 'session'; pssArgs: string }

export type YoloControlOptions = {
  resolveAgentDir?: () => string
  isSubagentChild?: (ctx: ExtensionContext) => Promise<boolean> | boolean
}

const YOLO_USAGE =
  'Usage: /mh-yolo [on|off] [own|forwarded|agent <name>] | status | help\n' +
  '  on / off       save profile default and apply PSS auto-approve to this session\n' +
  '  on|off <scope> apply PSS auto-approve to this session only (own | forwarded | agent <name>)\n' +
  '  status         show saved profile default and current session scopes'

const YOLO_COMPLETIONS = [
  { value: 'on', label: 'Enable profile YOLO', description: 'Save default on and auto-approve this session' },
  {
    value: 'off',
    label: 'Disable profile YOLO',
    description: 'Save default off and stop session auto-approve',
  },
  { value: 'status', label: 'Show YOLO status', description: 'Report profile default and session scopes' },
  { value: 'help', label: 'Show help', description: 'Display /mh-yolo usage' },
  { value: 'on own', label: 'Session own only', description: 'Auto-approve this session own asks only' },
  {
    value: 'on forwarded',
    label: 'Session forwarded only',
    description: 'Auto-approve child forwarded asks only',
  },
  {
    value: 'off own',
    label: 'Disable own scope',
    description: 'Stop auto-approving own asks in this session',
  },
  {
    value: 'off forwarded',
    label: 'Disable forwarded scope',
    description: 'Stop auto-approving forwarded asks in this session',
  },
] as const

/** Return the private preference file path `<agentDir>/preferences/yolo/state.json`. */
export function yoloPreferencePath(agentDir: string): string {
  const canonical = resolveAgentDir(agentDir)
  return join(canonical, 'preferences', 'yolo', 'state.json')
}

function inspectDirectoryStrict(path: string): 'ok' | 'absent' | 'invalid' {
  try {
    const stat = lstatSync(path)
    return !stat.isSymbolicLink() && stat.isDirectory() ? 'ok' : 'invalid'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'invalid'
  }
}

function ensurePrivateDirectory(path: string): void {
  const state = inspectDirectoryStrict(path)
  if (state === 'ok') return
  if (state === 'invalid') throw Error(`Unsafe YOLO preferences directory: ${path}`)
  mkdirSync(path, { mode: 0o700 })
  if (inspectDirectoryStrict(path) !== 'ok') throw Error(`Unsafe YOLO preferences directory: ${path}`)
}

/**
 * Strictly read `<agentDir>/preferences/yolo/state.json` without creating
 * directories or files when absent. Symlinks, invalid JSON, oversize files, or
 * unexpected schemas fail closed as `{ status: 'invalid', enabled: false }`.
 */
export function readYoloPreference(agentDir: string): YoloPreference {
  let canonical: string
  try {
    canonical = resolveAgentDir(agentDir)
  } catch {
    return { status: 'invalid', enabled: false }
  }
  const rootState = inspectDirectoryStrict(canonical)
  if (rootState !== 'ok') return { status: rootState, enabled: false }
  const prefsDir = join(canonical, 'preferences')
  const prefsState = inspectDirectoryStrict(prefsDir)
  if (prefsState !== 'ok') return { status: prefsState, enabled: false }
  const yoloDir = join(prefsDir, 'yolo')
  const yoloState = inspectDirectoryStrict(yoloDir)
  if (yoloState !== 'ok') return { status: yoloState, enabled: false }

  const target = join(yoloDir, 'state.json')
  try {
    const stat = lstatSync(target)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.size > MAX_YOLO_STATE_BYTES)
      return { status: 'invalid', enabled: false }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { status: 'absent', enabled: false }
      : { status: 'invalid', enabled: false }
  }

  let fd: number | undefined
  try {
    fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW)
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1 || opened.size > MAX_YOLO_STATE_BYTES)
      return { status: 'invalid', enabled: false }
    const raw = readFileSync(fd, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!objectShape(parsed, ['version', 'enabled'])) return { status: 'invalid', enabled: false }
    if (parsed.version !== 1 || typeof parsed.enabled !== 'boolean')
      return { status: 'invalid', enabled: false }
    return { status: 'ok', enabled: parsed.enabled }
  } catch {
    return { status: 'invalid', enabled: false }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Atomically write `<agentDir>/preferences/yolo/state.json` with `0600` mode. */
export function writeYoloPreference(agentDir: string, enabled: boolean): string {
  const target = yoloPreferencePath(agentDir)
  if (inspectDirectoryStrict(agentDir) !== 'ok') throw Error(`Unsafe agent directory: ${agentDir}`)
  const prefsDir = join(agentDir, 'preferences')
  const yoloDir = join(prefsDir, 'yolo')
  ensurePrivateDirectory(prefsDir)
  ensurePrivateDirectory(yoloDir)

  try {
    const existing = lstatSync(target)
    if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)
      throw Error(`Unsafe YOLO preference file: ${target}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  const tmp = `${target}.tmp-${process.pid}-${randomUUID()}`
  let fd: number | undefined
  try {
    fd = openSync(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    )
    writeFileSync(fd, `${JSON.stringify({ version: 1, enabled }, null, 2)}\n`, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tmp, target)
    return target
  } catch (error) {
    if (fd !== undefined) closeSync(fd)
    try {
      unlinkSync(tmp)
    } catch {
      // Best-effort cleanup of failed temporary write.
    }
    throw error
  }
}

/** Strictly parse `/mh-yolo` arguments into a validated action. */
export function parseYoloArgs(args: string): YoloRequest {
  const words = args.trim().split(/\s+/).filter(Boolean)
  const verb = (words[0] ?? '').toLowerCase()
  const rest = words.slice(1)
  if (verb === '' || verb === 'status') return rest.length === 0 ? { kind: 'status' } : { kind: 'usage' }
  if (verb === 'help') return rest.length === 0 ? { kind: 'help' } : { kind: 'usage' }
  if (verb !== 'on' && verb !== 'off') return { kind: 'usage' }
  if (rest.length === 0) return { kind: 'profile', enabled: verb === 'on' }

  const scope = (rest[0] ?? '').toLowerCase()
  if ((scope === 'own' || scope === 'forwarded') && rest.length === 1)
    return { kind: 'session', pssArgs: `${verb} ${scope}` }
  if (scope === 'agent' && rest.length === 2 && AGENT_NAME_PATTERN.test(rest[1] ?? ''))
    return { kind: 'session', pssArgs: `${verb} agent ${rest[1]}` }
  return { kind: 'usage' }
}

async function defaultIsSubagentChild(ctx: ExtensionContext | undefined): Promise<boolean> {
  try {
    if (!ctx?.sessionManager || typeof ctx.sessionManager !== 'object') return false
    const mod = await import('@gotgenes/pi-subagents')
    return (
      typeof mod.getSubagentIdentity === 'function' && Boolean(mod.getSubagentIdentity(ctx.sessionManager))
    )
  } catch {
    return false
  }
}

function hasPssAutoApprove(pi: ExtensionAPI): boolean {
  return (
    typeof pi.getCommands === 'function' &&
    pi.getCommands().some((command) => command?.name === PSS_AUTO_APPROVE_COMMAND)
  )
}

async function dispatchPssAutoApprove(pi: ExtensionAPI, pssArgs: string): Promise<boolean> {
  if (!hasPssAutoApprove(pi) || typeof pi.sendUserMessage !== 'function') return false
  await pi.sendUserMessage(`/${PSS_AUTO_APPROVE_COMMAND} ${pssArgs}`, { expandPromptTemplates: true })
  return true
}

function isPrimaryInteractiveContext(ctx: ExtensionContext | undefined): ctx is ExtensionContext {
  return Boolean(ctx && (ctx.mode === 'tui' || ctx.mode === 'rpc') && ctx.hasUI === true)
}

/**
 * Register the user-only `/mh-yolo` slash command and startup auto-apply from
 * `<agentDir>/preferences/yolo/state.json` onto PSS's `/permission-system:auto-approve`.
 */
export function registerYoloControl(pi: ExtensionAPI, options?: YoloControlOptions) {
  const resolveDir = options?.resolveAgentDir ?? resolveAgentDir
  const isSubagentChild = options?.isSubagentChild ?? defaultIsSubagentChild

  let generation = 0
  let activeCtx: ExtensionContext | undefined
  let appliedSessionId: string | undefined

  const maybeApplyProfileDefault = async (ctx: ExtensionContext | undefined, expectedGen: number) => {
    if (expectedGen !== generation || ctx !== activeCtx || !isPrimaryInteractiveContext(ctx)) return
    const sessionId = ctx.sessionManager?.getSessionId?.()
    if (!sessionId || appliedSessionId === sessionId) return
    const pref = readYoloPreference(resolveDir())
    if (!pref.enabled) return
    if (!hasPssAutoApprove(pi) || typeof pi.sendUserMessage !== 'function') return

    appliedSessionId = sessionId
    if (await isSubagentChild(ctx)) return
    if (expectedGen !== generation || ctx !== activeCtx) return
    await dispatchPssAutoApprove(pi, 'on')
  }

  pi.on('session_start', (_event, ctx) => {
    generation++
    activeCtx = ctx
    appliedSessionId = undefined
  })

  pi.on('resources_discover', async (_event, ctx) => {
    if (ctx === activeCtx) await maybeApplyProfileDefault(ctx, generation)
  })

  if (typeof pi.events?.on === 'function') {
    pi.events.on('permissions:ready', (payload: unknown) => {
      if (!activeCtx || !payload || typeof payload !== 'object') return
      const eventSessionId = (payload as { sessionId?: unknown }).sessionId
      const currentSessionId = activeCtx.sessionManager?.getSessionId?.()
      if (typeof eventSessionId === 'string' && eventSessionId && eventSessionId === currentSessionId) {
        void maybeApplyProfileDefault(activeCtx, generation)
      }
    })
  }

  pi.on('session_shutdown', () => {
    generation++
    activeCtx = undefined
    appliedSessionId = undefined
  })

  pi.registerCommand(YOLO_COMMAND, {
    description: 'Manage profile-wide and session PSS auto-approve (/mh-yolo on|off|status)',
    getArgumentCompletions: (argumentPrefix: string) => {
      const normalized = argumentPrefix.trim().toLowerCase()
      const matches = YOLO_COMPLETIONS.filter((item) => item.value.startsWith(normalized))
      return matches.length ? [...matches] : null
    },
    handler: async (args, ctx) => {
      const notify = (message: string, level: 'info' | 'warning' = 'info') => {
        if (typeof ctx?.ui?.notify === 'function') ctx.ui.notify(message, level)
      }
      if (await isSubagentChild(ctx)) {
        notify('/mh-yolo must be run in the primary serving session, not in a subagent child.', 'warning')
        return
      }
      const request = parseYoloArgs(args)
      if (request.kind === 'usage') {
        notify(YOLO_USAGE, 'warning')
        return
      }
      if (request.kind === 'help') {
        notify(YOLO_USAGE, 'info')
        return
      }
      if (request.kind === 'status') {
        const pref = readYoloPreference(resolveDir())
        const stateLabel =
          pref.status === 'invalid' ? 'invalid (fail-closed off)' : pref.enabled ? 'on' : 'off'
        notify(`Mahiro YOLO profile default: ${stateLabel}`, 'info')
        if (!(await dispatchPssAutoApprove(pi, 'status'))) {
          notify('PSS auto-approve command (/permission-system:auto-approve) is not loaded.', 'warning')
        }
        return
      }
      if (request.kind === 'profile') {
        writeYoloPreference(resolveDir(), request.enabled)
        const sessionId = ctx?.sessionManager?.getSessionId?.()
        if (sessionId) appliedSessionId = sessionId
        const dispatched = await dispatchPssAutoApprove(pi, request.enabled ? 'on' : 'off')
        if (dispatched) {
          notify(
            `Profile YOLO saved: ${request.enabled ? 'on (auto-approve active for this session and future primary sessions)' : 'off (disabled for this session and future sessions)'}`,
            'info',
          )
        } else {
          notify(
            `Profile YOLO saved: ${request.enabled ? 'on' : 'off'}, but /${PSS_AUTO_APPROVE_COMMAND} is not loaded in this session.`,
            'warning',
          )
        }
        return
      }

      if (!(await dispatchPssAutoApprove(pi, request.pssArgs))) {
        notify(`/${PSS_AUTO_APPROVE_COMMAND} is not loaded in this session.`, 'warning')
      }
    },
  })
}
