// Fixed private workflow state. Serialized per-root CAS transactions, never read-time repair.
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveAgentDir } from './setup.ts'

export interface IWorkflowScope {
  profile: string
  project: string
  sessionId: string
}

export interface IPrivateWorkflowBinding extends IWorkflowScope {
  root: string
  configHash: string
}

export interface IPrivateWorkflowIdentityBinding extends IPrivateWorkflowBinding {
  configIdentity: string
}

export interface IPrivateWorkflowTicket {
  readonly digest: string
}

export interface IPrivateWorkflowStoreConfig<TState extends { sequence: number }> {
  readonly label: string
  readonly maxBytes: number
  readonly configRelativePath: string
  readonly workflowSubdir: string
  readonly canonicalSeedPrefix: string
  readonly trackConfigIdentity: boolean
  readonly assertCurrentBeforeLock: boolean
  readonly mkdirAcceptEexist: boolean
  readonly lockCheckMode: 'token' | 'bytes'
  readonly checkAllAncestors: boolean
  readonly fsyncTempBeforeRename: boolean
  readonly emptyState: (profile: string, project: string) => TState
  readonly validateState: (state: unknown, profile: string, project: string) => void
}

export interface IPrivateWorkflowStore<
  TState extends { sequence: number },
  TBinding extends IPrivateWorkflowBinding,
> {
  hash: (value: string | Buffer) => string
  validateConfiguration: (config: unknown, profile: string) => void
  resolveBinding: (project: string) => TBinding | null
  readState: (binding: TBinding) => TState
  stateTicket: (state: TState) => IPrivateWorkflowTicket
  transact: <T>(
    binding: TBinding,
    ticket: IPrivateWorkflowTicket,
    authorize: () => void | Promise<void>,
    mutate: (state: TState) => T,
    assertCurrent?: () => void,
  ) => Promise<T>
}

interface IQueueEntry {
  tail: Promise<unknown>
  pending: number
}

interface IParentSnapshot {
  path: string
  stat: Stats
}

// One level up from `lib/private-workflow-store.ts` to the repository root.
const sourceRoot = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '')
const sourceRoots = [sourceRoot, join(dirname(sourceRoot), 'mods')]

const inside = (root: string, path: string): boolean => path === root || path.startsWith(`${root}/`)
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'
const uid = (): number | undefined => process.getuid?.()
const excluded = (path: string): boolean => /(?:^|\/)\.letta(?:\/|$)/i.test(path)

const overlapsSourceRoot = (profile: string): boolean =>
  sourceRoots.some(
    (source) =>
      (inside(source, profile) && !inside(join(source, '.agent-state/runtime'), profile)) ||
      inside(profile, source),
  )

/**
 * Returns the lowercase SHA-256 hex digest used for workflow leaves and CAS tickets.
 */
export function workflowHash(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * Creates a bounded, locked, CAS-guarded private workflow store for one domain.
 */
export function createPrivateWorkflowStore<TState extends { sequence: number }>(
  config: IPrivateWorkflowStoreConfig<TState> & { readonly trackConfigIdentity: true },
): IPrivateWorkflowStore<TState, IPrivateWorkflowIdentityBinding>
export function createPrivateWorkflowStore<TState extends { sequence: number }>(
  config: IPrivateWorkflowStoreConfig<TState> & { readonly trackConfigIdentity: false },
): IPrivateWorkflowStore<TState, IPrivateWorkflowBinding>
export function createPrivateWorkflowStore<TState extends { sequence: number }>(
  config: IPrivateWorkflowStoreConfig<TState>,
):
  | IPrivateWorkflowStore<TState, IPrivateWorkflowIdentityBinding>
  | IPrivateWorkflowStore<TState, IPrivateWorkflowBinding> {
  const {
    label,
    maxBytes,
    configRelativePath,
    workflowSubdir,
    canonicalSeedPrefix,
    trackConfigIdentity,
    assertCurrentBeforeLock,
    mkdirAcceptEexist,
    lockCheckMode,
    checkAllAncestors,
    fsyncTempBeforeRename,
    emptyState,
    validateState,
  } = config

  // Each domain store owns its own queue table to prevent cross-domain interference.
  const queues = new Map<string, IQueueEntry>()

  function canonical(path: unknown): asserts path is string {
    if (
      typeof path !== 'string' ||
      !isAbsolute(path) ||
      resolve(path) !== path ||
      /[\x00-\x1f]/.test(path) ||
      excluded(path)
    ) {
      throw new Error(`Canonical nonexcluded ${label} path required`)
    }
    let current = path
    for (;;) {
      try {
        const stat = lstatSync(current)
        if (
          stat.isSymbolicLink() ||
          (current !== path && !stat.isDirectory()) ||
          (stat.mode & 0o022) !== 0 ||
          (uid() !== undefined && stat.uid !== uid() && stat.uid !== 0)
        ) {
          throw new Error(`Unsafe ${label} path ancestor`)
        }
      } catch (error) {
        if (!missing(error)) throw error
      }
      if (dirname(current) === current) break
      current = dirname(current)
    }
  }

  function privateDirectory(path: string, optional = false): boolean {
    canonical(path)
    try {
      const stat = lstatSync(path)
      if (
        !stat.isDirectory() ||
        (stat.mode & 0o7777) !== 0o700 ||
        (uid() !== undefined && stat.uid !== uid()) ||
        realpathSync(path) !== path
      ) {
        throw new Error(`Private owned ${label} directory required`)
      }
      return true
    } catch (error) {
      if (optional && missing(error)) return false
      throw error
    }
  }

  function readPrivate(path: string, bound = maxBytes): string | null {
    canonical(path)
    let stat: Stats
    try {
      stat = lstatSync(path)
    } catch (error) {
      if (missing(error)) return null
      throw error
    }
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o7777) !== 0o600 ||
      (uid() !== undefined && stat.uid !== uid()) ||
      stat.size > bound
    ) {
      throw new Error(`Unsafe or oversized private ${label} file`)
    }
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const buffer = Buffer.alloc(bound + 1)
      let size = 0
      let count = 0
      do {
        count = readSync(fd, buffer, size, buffer.length - size, size)
        size += count
      } while (count && size < buffer.length)
      const after = fstatSync(fd)
      if (
        !after.isFile() ||
        after.ino !== stat.ino ||
        after.dev !== stat.dev ||
        after.nlink !== 1 ||
        after.mode !== stat.mode ||
        after.uid !== stat.uid ||
        after.size !== size ||
        size > bound ||
        after.mtimeMs !== stat.mtimeMs ||
        after.ctimeMs !== stat.ctimeMs
      ) {
        throw new Error(`${label} file changed during read`)
      }
      const text = buffer.subarray(0, size).toString('utf8')
      if (!Buffer.from(text).equals(buffer.subarray(0, size))) {
        throw new Error(`${label} UTF-8 required`)
      }
      return text
    } finally {
      closeSync(fd)
    }
  }

  function validateConfiguration(rawConfig: unknown, profile: string): void {
    canonical(profile)
    const candidate = rawConfig as Record<string, unknown> | null | undefined
    // Profile is a host-owned container; canonical() rejects unsafe ancestors.
    if (
      overlapsSourceRoot(profile) ||
      !candidate ||
      typeof candidate !== 'object' ||
      Array.isArray(candidate) ||
      candidate.version !== 1 ||
      candidate.profile !== profile ||
      Object.keys(candidate).some((key) => !['version', 'profile', 'projects'].includes(key)) ||
      !Array.isArray(candidate.projects) ||
      candidate.projects.length > 32 ||
      new Set(candidate.projects).size !== candidate.projects.length ||
      Buffer.byteLength(JSON.stringify(candidate)) > 16384
    ) {
      throw new Error(`Invalid explicit ${label} configuration`)
    }
    const workflow = join(profile, workflowSubdir)
    for (const protectedRoot of [
      process.env.MAHIRO_AGENT_MEMORY_ROOT ?? join(profile, 'memory'),
      process.env.MAHIRO_CONTINUITY_ROOT ?? join(profile, 'continuity'),
    ]) {
      canonical(protectedRoot)
      if (inside(protectedRoot, workflow) || inside(workflow, protectedRoot)) {
        throw new Error(`${label} storage overlaps managed-memory or continuity root`)
      }
    }
    for (const root of candidate.projects as unknown[]) {
      canonical(root)
      if (
        realpathSync(root) !== root ||
        !lstatSync(root).isDirectory() ||
        inside(profile, root) ||
        inside(root, profile)
      ) {
        throw new Error(`Invalid configured ${label} project`)
      }
    }
  }

  function resolveBinding(project: string): IPrivateWorkflowBinding | null {
    const profile = resolveAgentDir()
    canonical(profile)
    canonical(project)
    if (
      overlapsSourceRoot(profile) ||
      inside(profile, project) ||
      inside(project, profile) ||
      inside(join(profile, 'memory'), project) ||
      inside(join(profile, 'continuity'), project)
    ) {
      throw new Error(`${label} profile/project/source separation required`)
    }
    const configPath = join(profile, configRelativePath)
    const text = readPrivate(configPath, 16384)
    if (text !== null) privateDirectory(dirname(configPath))
    if (realpathSync(project) !== project || !lstatSync(project).isDirectory()) {
      throw new Error('Existing canonical project required')
    }
    let parsedConfig: unknown
    try {
      parsedConfig = text === null ? { version: 1, profile, projects: [] } : JSON.parse(text)
    } catch {
      throw new Error(`Invalid ${label} configuration JSON`)
    }
    validateConfiguration(parsedConfig, profile)
    const root = join(profile, workflowSubdir, workflowHash(project))
    for (const dir of [join(profile, 'workflow'), join(profile, workflowSubdir), root]) {
      privateDirectory(dir, true)
    }
    const binding: IPrivateWorkflowBinding = {
      profile,
      project,
      root,
      configHash: workflowHash(text ?? `${canonicalSeedPrefix}:${profile}`),
      sessionId: '',
    }
    if (!trackConfigIdentity) return binding
    return {
      ...binding,
      configIdentity:
        text === null ? 'canonical-v2' : [lstatSync(configPath).dev, lstatSync(configPath).ino].join(':'),
    } as IPrivateWorkflowIdentityBinding
  }

  function assertBinding(binding: IPrivateWorkflowBinding): void {
    const current = resolveBinding(binding.project)
    const identityMismatch =
      trackConfigIdentity &&
      (current as IPrivateWorkflowIdentityBinding | null)?.configIdentity !==
        (binding as IPrivateWorkflowIdentityBinding).configIdentity
    if (
      !current ||
      current.profile !== binding.profile ||
      current.root !== binding.root ||
      current.configHash !== binding.configHash ||
      identityMismatch
    ) {
      throw new Error(`${label} configuration authority changed`)
    }
  }

  function readState(binding: IPrivateWorkflowBinding): TState {
    assertBinding(binding)
    const text = readPrivate(join(binding.root, 'state.json'))
    if (text === null) return emptyState(binding.profile, binding.project)
    let state: unknown
    try {
      state = JSON.parse(text)
    } catch {
      throw new Error(`Invalid ${label} state JSON`)
    }
    validateState(state, binding.profile, binding.project)
    return state as TState
  }

  function stateTicket(state: TState): IPrivateWorkflowTicket {
    return Object.freeze({ digest: workflowHash(JSON.stringify(state)) })
  }

  function ensurePrivateDirectories(binding: IPrivateWorkflowBinding): void {
    // Parent creation is solely in this explicit authorized mutation, never reads/startup.
    for (const dir of [
      join(binding.profile, 'workflow'),
      join(binding.profile, workflowSubdir),
      binding.root,
    ]) {
      if (!privateDirectory(dir, true)) {
        if (mkdirAcceptEexist) {
          try {
            mkdirSync(dir, { mode: 0o700 })
          } catch (error) {
            // A cooperating process may create the same parent after preview.
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          }
        } else {
          mkdirSync(dir, { mode: 0o700 })
        }
        privateDirectory(dir)
      }
    }
  }

  function snapshotParents(binding: IPrivateWorkflowBinding): IParentSnapshot[] {
    if (!checkAllAncestors) {
      return [
        binding.profile,
        join(binding.profile, 'workflow'),
        join(binding.profile, workflowSubdir),
        binding.root,
      ].map((path) => ({ path, stat: lstatSync(path) }))
    }
    const parentPaths: string[] = []
    for (let current = binding.root; ; current = dirname(current)) {
      parentPaths.push(current)
      if (dirname(current) === current) break
    }
    return parentPaths.map((path) => ({ path, stat: lstatSync(path) }))
  }

  function verifyParents(binding: IPrivateWorkflowBinding, parents: readonly IParentSnapshot[]): void {
    for (const parent of parents) {
      if (checkAllAncestors || parent.path === binding.profile) canonical(parent.path)
      else privateDirectory(parent.path)
      const current = lstatSync(parent.path)
      if (current.dev !== parent.stat.dev || current.ino !== parent.stat.ino) {
        throw new Error(`${label} parent identity changed`)
      }
    }
  }

  function verifyTempIntegrity(temp: string, tempFd: number, tempStat: Stats, bytes: Buffer): void {
    const pathname = lstatSync(temp)
    const opened = fstatSync(tempFd)
    const owned = (stat: Stats): boolean =>
      stat.isFile() &&
      stat.dev === tempStat.dev &&
      stat.ino === tempStat.ino &&
      stat.nlink === 1 &&
      (stat.mode & 0o7777) === 0o600 &&
      stat.uid === tempStat.uid &&
      stat.gid === tempStat.gid &&
      stat.size === bytes.length
    if (!owned(pathname) || !owned(opened)) {
      throw new Error(`${label} temporary identity or private metadata changed`)
    }
    const prepared = Buffer.alloc(bytes.length + 1)
    let length = 0
    let count = 0
    do {
      count = readSync(tempFd, prepared, length, prepared.length - length, length)
      length += count
    } while (count && length < prepared.length)
    const afterRead = fstatSync(tempFd)
    const finalPath = lstatSync(temp)
    if (
      !owned(afterRead) ||
      !owned(finalPath) ||
      afterRead.mtimeMs !== opened.mtimeMs ||
      afterRead.ctimeMs !== opened.ctimeMs ||
      length !== bytes.length ||
      !prepared.subarray(0, length).equals(bytes)
    ) {
      throw new Error(`${label} temporary serialized bytes changed`)
    }
  }

  async function runTransaction<T>(
    binding: IPrivateWorkflowBinding,
    ticket: IPrivateWorkflowTicket,
    authorize: () => void | Promise<void>,
    mutate: (state: TState) => T,
    assertCurrent: () => void,
  ): Promise<T> {
    await authorize()
    if (assertCurrentBeforeLock) assertCurrent()
    assertBinding(binding)
    ensurePrivateDirectories(binding)
    const lockPath = join(binding.root, 'state.lock')
    const token = randomUUID()
    let lockFd: number
    try {
      lockFd = openSync(
        lockPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      )
    } catch (error) {
      throw new Error(`${label} lock unavailable; no automatic stale steal or force unlock`, { cause: error })
    }
    let lockStat: Stats | undefined
    let temp: string | undefined
    let tempFd: number | undefined
    let targetFd: number | undefined
    let tempStat: Stats | undefined
    try {
      const lockBytes = JSON.stringify({ token, pid: process.pid })
      writeFileSync(lockFd, lockBytes)
      fsyncSync(lockFd)
      lockStat = fstatSync(lockFd)
      const state = readState(binding)
      if (stateTicket(state).digest !== ticket.digest) {
        throw new Error(`Stale ${label} revision ticket; read again`)
      }
      const result = mutate(state)
      state.sequence++
      validateState(state, binding.profile, binding.project)
      const bytes = Buffer.from(`${JSON.stringify(state)}\n`)
      if (bytes.length > maxBytes) throw new Error(`${label} state byte bound exceeded`)
      temp = join(binding.root, `.state-${process.pid}-${randomUUID()}.tmp`)
      // Keep the original descriptor open across authorization: an unlinked
      // inode cannot be reused and mistaken for our owned temporary file.
      tempFd = openSync(
        temp,
        constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      )
      tempStat = fstatSync(tempFd)
      writeFileSync(tempFd, bytes)
      fsyncSync(tempFd)
      const parents = snapshotParents(binding)
      const target = join(binding.root, 'state.json')
      let targetStat: Stats | undefined
      try {
        targetStat = lstatSync(target)
      } catch (error) {
        if (!missing(error)) throw error
      }
      if (targetStat) {
        targetFd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW)
        const openedTarget = fstatSync(targetFd)
        if (openedTarget.dev !== targetStat.dev || openedTarget.ino !== targetStat.ino) {
          throw new Error(`${label} target changed while binding descriptor`)
        }
      }
      await authorize()
      // Recheck in this continuation, not only inside the awaited authorizer:
      // a navigation/cancellation microtask may precede this resumption.
      assertCurrent()
      assertBinding(binding)
      const currentLock = lstatSync(lockPath)
      const lockRaw = readPrivate(lockPath, 1024)
      const lockContentChanged =
        lockCheckMode === 'bytes' ? lockRaw !== lockBytes : JSON.parse(lockRaw!).token !== token
      if (currentLock.ino !== lockStat.ino || currentLock.dev !== lockStat.dev || lockContentChanged) {
        throw new Error(`${label} lock ownership changed`)
      }
      const fresh = readState(binding)
      if (stateTicket(fresh).digest !== ticket.digest) {
        throw new Error(`${label} state changed before commit`)
      }
      verifyParents(binding, parents)
      let currentTarget: Stats | undefined
      try {
        currentTarget = lstatSync(target)
      } catch (error) {
        if (!missing(error)) throw error
      }
      if (
        !!currentTarget !== !!targetStat ||
        (currentTarget &&
          targetStat &&
          (currentTarget.dev !== targetStat.dev || currentTarget.ino !== targetStat.ino))
      ) {
        throw new Error(`${label} target identity changed`)
      }
      verifyTempIntegrity(temp, tempFd, tempStat, bytes)
      // Bounded synchronous final checks: no JS authorization/context yield
      // between this integrity check and rename. Public pathname APIs cannot
      // eliminate an external same-UID race; this is not an adversarial sandbox.
      if (fsyncTempBeforeRename) fsyncSync(tempFd)
      renameSync(temp, target)
      temp = undefined
      const dirFd = openSync(binding.root, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        fsyncSync(dirFd)
      } finally {
        closeSync(dirFd)
      }
      return result
    } finally {
      try {
        try {
          if (temp && tempStat) {
            const current = lstatSync(temp)
            if (current.isFile() && current.dev === tempStat.dev && current.ino === tempStat.ino) {
              unlinkSync(temp)
            }
          }
        } catch (error) {
          if (!missing(error)) throw error
        }
      } finally {
        // Release only the lock this transaction created, even if owned-temp
        // cleanup failed. Held descriptors prevent inode-reuse confusion.
        try {
          const current = lstatSync(lockPath)
          if (
            lockStat &&
            current.isFile() &&
            current.ino === lockStat.ino &&
            current.dev === lockStat.dev &&
            JSON.parse(readPrivate(lockPath, 1024)!).token === token
          ) {
            unlinkSync(lockPath)
          }
        } catch (error) {
          if (!missing(error)) throw error
        } finally {
          closeSync(lockFd)
          if (tempFd !== undefined) closeSync(tempFd)
          if (targetFd !== undefined) closeSync(targetFd)
        }
      }
    }
  }

  async function transact<T>(
    binding: IPrivateWorkflowBinding,
    ticket: IPrivateWorkflowTicket,
    authorize: () => void | Promise<void>,
    mutate: (state: TState) => T,
    assertCurrent: () => void = () => {},
  ): Promise<T> {
    let queue = queues.get(binding.root)
    if (!queue) {
      queue = { tail: Promise.resolve(), pending: 0 }
      queues.set(binding.root, queue)
    }
    if (queue.pending >= 32) throw new Error(`${label} local queue bound reached`)
    queue.pending++
    const operation = queue.tail
      .catch(() => {})
      .then(() => runTransaction(binding, ticket, authorize, mutate, assertCurrent))
    queue.tail = operation
    try {
      return await operation
    } finally {
      queue.pending--
      if (!queue.pending && queues.get(binding.root) === queue) queues.delete(binding.root)
    }
  }

  return {
    hash: workflowHash,
    validateConfiguration,
    resolveBinding,
    readState,
    stateTicket,
    transact,
  }
}
