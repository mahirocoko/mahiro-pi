// Fixed private preference state. Synchronous bounded publication, never read-time repair.
import { randomUUID } from 'node:crypto'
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
import { dirname, join } from 'node:path'
import { assertPrivatePath } from './continuity/store.ts'
import { assertSafeContainer } from './feature-data.ts'
import { resolveAgentDir } from './setup.ts'

export type PreferenceStorageErrorCode = 'unavailable' | 'stale' | 'durability-unknown'

export interface IPrivatePreferenceBinding {
  readonly profile: string
  readonly root: string
}

export interface IPrivatePreferenceStoreConfig<
  TRevision extends { readonly ticket: string },
  TPreferences,
  TError extends Error,
> {
  readonly relativeDir: string
  readonly byteLimit: number
  readonly decode: (bytes: Buffer | null) => TRevision
  readonly next: (revision: TRevision, preferences: TPreferences) => unknown
  readonly createError: (code: PreferenceStorageErrorCode) => TError
  readonly isStorageError: (error: unknown) => error is TError
}

const absent = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'

const same = (a: Stats, b: Stats): boolean =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.mode === b.mode &&
  a.uid === b.uid &&
  a.nlink === b.nlink &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs &&
  a.ctimeMs === b.ctimeMs

/**
 * Creates a bounded synchronous preference store with strict 0o700/0o600 container and symlink checks.
 */
export function createPrivatePreferenceStore<
  TRevision extends { readonly ticket: string },
  TPreferences,
  TError extends Error,
>(config: IPrivatePreferenceStoreConfig<TRevision, TPreferences, TError>) {
  const { byteLimit, createError, decode, isStorageError, next, relativeDir } = config

  const ownedFile = (s: Stats): void => {
    if (
      !s.isFile() ||
      s.nlink !== 1 ||
      (s.mode & 0o7777) !== 0o600 ||
      (process.getuid && s.uid !== process.getuid())
    ) {
      throw createError('unavailable')
    }
  }

  function directory(path: string, optional = false): Stats | null {
    assertSafeContainer(path)
    try {
      const s = lstatSync(path)
      if (
        !s.isDirectory() ||
        (s.mode & 0o7777) !== 0o700 ||
        (process.getuid && s.uid !== process.getuid()) ||
        realpathSync(path) !== path
      ) {
        throw createError('unavailable')
      }
      return s
    } catch (error) {
      if (optional && absent(error)) return null
      throw error
    }
  }

  function binding(): IPrivatePreferenceBinding {
    const profile = resolveAgentDir()
    assertSafeContainer(profile)
    if (realpathSync(profile) !== profile) throw createError('unavailable')
    const root = join(profile, relativeDir)
    assertPrivatePath(root)
    for (const other of [
      process.env.MAHIRO_AGENT_MEMORY_ROOT ?? join(profile, 'memory'),
      process.env.MAHIRO_CONTINUITY_ROOT ?? join(profile, 'continuity'),
    ]) {
      if (other === root || root.startsWith(`${other}/`) || other.startsWith(`${root}/`)) {
        throw createError('unavailable')
      }
    }
    for (const path of [join(profile, 'preferences'), root]) directory(path, true)
    return Object.freeze({ profile, root })
  }

  function assertBinding(bound: IPrivatePreferenceBinding): void {
    const actual = binding()
    if (actual.profile !== bound.profile || actual.root !== bound.root) {
      throw createError('unavailable')
    }
  }

  function readBytes(bound: IPrivatePreferenceBinding): Buffer | null {
    assertBinding(bound)
    const path = join(bound.root, 'state.json')
    let before: Stats
    try {
      before = lstatSync(path)
    } catch (error) {
      if (absent(error)) return null
      throw error
    }
    ownedFile(before)
    if (before.size > byteLimit) throw createError('unavailable')
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const opened = fstatSync(fd)
      ownedFile(opened)
      if (!same(before, opened)) throw createError('unavailable')
      const bytes = Buffer.alloc(byteLimit + 1)
      let size = 0
      while (size < bytes.length) {
        const n = readSync(fd, bytes, size, bytes.length - size, size)
        if (!n) break
        size += n
      }
      if (
        size !== before.size ||
        size > byteLimit ||
        !same(opened, fstatSync(fd)) ||
        !same(opened, lstatSync(path))
      ) {
        throw createError('unavailable')
      }
      return bytes.subarray(0, size)
    } finally {
      closeSync(fd)
    }
  }

  const safe = <T>(work: () => T): T => {
    try {
      return work()
    } catch (error) {
      if (isStorageError(error)) throw error
      throw createError('unavailable')
    }
  }

  function read(bound: IPrivatePreferenceBinding): TRevision {
    return safe(() => decode(readBytes(bound)))
  }

  function syncDirectory(path: string): void {
    const before = lstatSync(path)
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const opened = fstatSync(fd)
      if (!opened.isDirectory() || opened.dev !== before.dev || opened.ino !== before.ino) {
        throw createError('unavailable')
      }
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }

  // No callbacks supplied by callers: `assertCurrent` rechecks live Root authority.
  function publish(
    bound: IPrivatePreferenceBinding,
    ticket: string,
    preferences: TPreferences,
    assertCurrent: (paths?: readonly string[]) => void,
  ): TRevision {
    return safe(() => {
      assertCurrent()
      assertBinding(bound)
      const revision = read(bound)
      if (revision.ticket !== ticket) throw createError('stale')
      const state = next(revision, preferences)
      const bytes = Buffer.from(`${JSON.stringify(state)}\n`)
      if (bytes.length > byteLimit) throw createError('unavailable')
      const nextRevision = decode(bytes)
      const lock = join(bound.root, 'state.lock')
      const file = join(bound.root, 'state.json')
      const temp = join(bound.root, `.state-${randomUUID()}.tmp`)
      assertCurrent([temp]) // Authorize the actual temp path before any directory creation.
      for (const path of [join(bound.profile, 'preferences'), bound.root]) {
        if (!directory(path, true)) {
          mkdirSync(path, { mode: 0o700 })
          directory(path)
        }
        // A prior failed Save may have left an existing but undurable entry.
        // Save must persist each private directory and its parent even on retry.
        syncDirectory(path)
        syncDirectory(dirname(path))
      }
      const containers = [bound.profile, join(bound.profile, 'preferences'), bound.root].map((path) => ({
        path,
        stat: lstatSync(path),
      }))
      const fd = openSync(
        lock,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      )
      const lockStat = fstatSync(fd)
      let tempFd: number | undefined
      let tempStat: Stats | undefined
      let published = false
      let failure: unknown
      try {
        ownedFile(lockStat)
        writeFileSync(fd, randomUUID())
        fsyncSync(fd)
        const heldLock = fstatSync(fd)
        ownedFile(heldLock)
        if (!same(heldLock, lstatSync(lock))) throw createError('unavailable')
        if (read(bound).ticket !== ticket) throw createError('stale')
        tempFd = openSync(
          temp,
          constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        )
        tempStat = fstatSync(tempFd)
        ownedFile(tempStat)
        writeFileSync(tempFd, bytes)
        fsyncSync(tempFd)
        tempStat = fstatSync(tempFd)
        ownedFile(tempStat)
        const checked = Buffer.alloc(bytes.length + 1)
        if (
          readSync(tempFd, checked, 0, checked.length, 0) !== bytes.length ||
          !checked.subarray(0, bytes.length).equals(bytes) ||
          !same(tempStat, lstatSync(temp)) ||
          !same(tempStat, fstatSync(tempFd)) ||
          !same(heldLock, lstatSync(lock))
        ) {
          throw createError('unavailable')
        }
        assertBinding(bound)
        assertCurrent([temp])
        for (const { path, stat } of containers) {
          const actual = lstatSync(path)
          if (
            actual.dev !== stat.dev ||
            actual.ino !== stat.ino ||
            actual.mode !== stat.mode ||
            actual.uid !== stat.uid
          ) {
            throw createError('unavailable')
          }
        }
        if (read(bound).ticket !== ticket) throw createError('stale')
        renameSync(temp, file)
        published = true
        syncDirectory(bound.root)
      } catch (error) {
        failure = error
      } finally {
        // Never unlink a replaced lock/temp. No stale lock steal or broad cleanup.
        try {
          if (tempFd !== undefined) closeSync(tempFd)
          if (!published && tempStat) {
            const actual = lstatSync(temp)
            ownedFile(actual)
            if (actual.dev !== tempStat.dev || actual.ino !== tempStat.ino) {
              throw createError('unavailable')
            }
            unlinkSync(temp)
          }
        } catch (error) {
          if (!absent(error)) failure ??= error
        }
        try {
          closeSync(fd)
          const actual = lstatSync(lock)
          if (actual.dev !== lockStat.dev || actual.ino !== lockStat.ino || actual.nlink !== 1) {
            throw createError('unavailable')
          }
          unlinkSync(lock)
          syncDirectory(bound.root)
        } catch (error) {
          failure ??= error
        }
      }
      if (failure) {
        if (published) throw createError('durability-unknown')
        throw failure
      }
      return nextRevision
    })
  }

  return { binding, read, publish }
}
