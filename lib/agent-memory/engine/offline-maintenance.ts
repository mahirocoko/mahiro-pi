import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, readdir, rename, rmdir, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { assertCurrent, type MemoryEngineController, type OperationContext } from './controller.ts'
import { engineEnvironment, privateDirectory, runGit, safePath } from './io.ts'
import { operationLimit, parseLockOwner, parseOperation, type LockOwner } from './operation.ts'
import { parseDraft } from './manifest.ts'
import {
  limits,
  overflowDraftLimit,
  overflowJournalCutoff,
  parseConfig,
  parseLedger,
  uuidPattern,
} from './schema.ts'
import { draftArchiveMaintenance } from './offline-draft-archive.ts'
import { episodeRecoveryMaintenance } from './offline-episode-recovery.ts'
import { offlineResetFailure, type OfflineResetFailureCode } from '../reasons.ts'
import type {
  OfflineMaintenanceProgress,
  OfflineProgressPhase,
  ProgressObserver,
} from '../offline-bootstrap.ts'

type ReportProgress = (phase: OfflineProgressPhase, completed?: number, total?: number) => void

function createProgressReporter(onProgress?: ProgressObserver): ReportProgress {
  if (!onProgress) return () => {}
  let lastPhase: OfflineProgressPhase | undefined
  let lastCompleted: number | undefined
  let lastAt = 0
  return (phase, completed, total) => {
    const now = Date.now()
    const phaseChanged = phase !== lastPhase
    const finished =
      total !== undefined && completed !== undefined && completed === total && completed !== lastCompleted
    if (!phaseChanged && !finished) {
      if (completed === undefined || (completed - (lastCompleted ?? 0) < 128 && now - lastAt < 250)) return
    }
    lastPhase = phase
    lastCompleted = completed
    lastAt = now
    const event: OfflineMaintenanceProgress = {
      phase,
      ...(completed !== undefined ? { completed } : {}),
      ...(total !== undefined ? { total } : {}),
    }
    try {
      onProgress(event)
    } catch {
      // Progress reporting never interrupts recovery.
    }
  }
}

// Explicit cooperative offline adoption only. This is NOT executor drain or normal reconciliation.
export const maintenanceMarker = '.views/.maintenance-active.json'
export const offlineAssurance = 'known-profile-closed-no-cooperative-writers-start'
export const container = '.views/.maintenance'
const journal = '.views/.engine-v2/journal'
const drafts = '.views/.engine-v2/drafts'
const overflowDrafts = '.views/.engine-v2/overflow-drafts'
const overflowSlots = `${overflowDrafts}/slots`
const bounds = Object.freeze({ entries: 131072, bytes: 8 * 1024 * 1024 * 1024, file: 256 * 1024 * 1024 })
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
export interface Entry {
  path: string
  kind: 'file' | 'directory'
  identity: string
  mode: number
  size: number
  hash?: string
}
interface Plan {
  version: 1
  id: string
  root: string
  entries: Entry[]
  head: string
  configSemantic: string
  owner: LockOwner | null
  operation: { id: string; digest: string; immutableHash: string; sequence: number; view: string }
  outcome:
    | 'unknown'
    | 'not_committed_dirty'
    | 'prepared'
    | 'locked-prepared'
    | 'retained-committed'
    | 'retained-committed-prepared'
  retainedCommittedOwner?: {
    kind:
      | 'terminal-lock-owner-with-ownerless-unknown'
      | 'terminal-lock-owner'
      | 'head-observed-lock-owner'
      | 'terminal-lock-owner-with-ownerless-prepared'
    rootIdentity: string
    operation: Plan['operation']
  }
  moves: string[]
  worktree: { path: string; state: 'tracked' | 'untracked' }[]
  draft: string | null
  counts: { journal: number; drafts: number; legacyViews: number; staging: number; unknownAdmission: number }
}
// Uses the complete authority-checked inventory, not a guessed proposal path. Slots remain
// admission evidence: adoption never moves, frees or adopts a reservation.
async function proposalPath(root: string, entries: Entry[], view: string, context: OperationContext) {
  if (!uuidPattern.test(view)) throw Error('Offline proposal identity unavailable')
  const children = (path: string) => entries.filter((entry) => dirname(entry.path) === path)
  const slots = children(overflowSlots)
  const overflow = children(overflowDrafts)
  if (slots.length > overflowDraftLimit || overflow.length > overflowDraftLimit * 3 + 1)
    throw Error('Offline overflow inventory capacity exceeded')
  const owners = new Set<string>()
  for (const slot of slots) {
    if (slot.kind !== 'directory' || !/^(?:[0-2][0-9]|3[01])$/.test(relative(overflowSlots, slot.path)))
      throw Error('Offline overflow reservation unavailable')
    const owner = entries.find((entry) => entry.path === `${slot.path}/owner`)
    if (!owner) continue // crashed reservation is retained and remains consumed
    if (owner.kind !== 'file') throw Error('Offline overflow owner unavailable')
    const id = await read(root, owner.path, 64, context)
    if (!uuidPattern.test(id) || owners.has(id)) throw Error('Offline overflow owner ambiguous')
    owners.add(id)
  }
  const manifests = overflow.filter((entry) => {
    const name = relative(overflowDrafts, entry.path)
    if (name === 'slots') {
      if (entry.kind !== 'directory') throw Error('Offline overflow slots unavailable')
      return false
    }
    if (/^[a-f0-9-]{36}\.json\.[a-f0-9-]{36}\.tmp$/.test(name)) return false
    const id = name.slice(0, -5)
    if (entry.kind !== 'file' || !name.endsWith('.json') || !uuidPattern.test(id) || !owners.has(id))
      throw Error('Offline unreserved overflow proposal')
    if (entries.some((candidate) => candidate.path === `${drafts}/${id}.json`))
      throw Error('Offline ambiguous proposal identity')
    return true
  })
  if (manifests.length > overflowDraftLimit) throw Error('Offline overflow manifest capacity exceeded')
  const candidates = [`${drafts}/${view}.json`, `${overflowDrafts}/${view}.json`].filter((path) =>
    entries.some((entry) => entry.path === path && entry.kind === 'file'),
  )
  if (candidates.length !== 1) throw Error('Offline proposal path unavailable or ambiguous')
  return candidates[0]
}
function admissionAvailable(entries: Entry[], journalRemaining: number, draft: string | null) {
  const count = (path: string) => entries.filter((entry) => dirname(entry.path) === path).length
  const original = count(drafts)
  if (original < limits.views) return journalRemaining < limits.views
  return (
    draft?.startsWith(`${overflowDrafts}/`) === true &&
    original === limits.views &&
    count(overflowSlots) < overflowDraftLimit &&
    journalRemaining < overflowJournalCutoff
  )
}
interface State {
  version: 1
  phase: 'prepared' | 'archived' | 'quarantining' | 'completed'
  planHash: string
  disposition:
    | 'manually-adopted-prior-outcome-unknown'
    | 'manually-recovered-not-committed-dirty'
    | 'manually-retired-ownerless-prepared'
    | 'manually-retired-locked-prepared'
    | 'manually-retired-retained-committed'
    | 'manually-retired-retained-committed-prepared'
}
export interface MaintenanceRequest {
  action:
    | 'offline-inspect'
    | 'offline-adopt'
    | 'offline-resume'
    | 'offline-episode-inspect'
    | 'offline-episode-recover'
    | 'offline-episode-resume'
    | 'offline-draft-inspect'
    | 'offline-draft-archive'
    | 'offline-draft-resume'
    | 'offline-draft-rollback'
    | 'offline-draft-park-inspect'
    | 'offline-draft-park'
    | 'offline-draft-restore-inspect'
    | 'offline-draft-restore'
  target?: string
  revision?: string
  offline?: string
}
const identity = (s: { dev: number; ino: number }) => `${s.dev}:${s.ino}`
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
export async function present(path: string, context: OperationContext) {
  await gate(context, [path])
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (!missing(error)) throw error
    return false
  }
}
const within = (path: string, parent: string) => path === parent || path.startsWith(`${parent}/`)
const validPath = (path: unknown): path is string =>
  typeof path === 'string' &&
  path.length <= 4096 &&
  (path === '.' ||
    (path.split('/').every((p) => p !== '' && p !== '.' && p !== '..') && !path.includes('\0')))
export async function gate(context: OperationContext, paths: string[]) {
  for (let start = 0; start < Math.max(paths.length, 1); start += 32)
    assertCurrent(context, { physical: paths.slice(start, start + 32), logical: [], kind: 'data' })
}
export async function syncDirectory(path: string, context: OperationContext) {
  await gate(context, [path])
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  let failed = false
  try {
    await gate(context, [path])
    await fd.sync()
  } catch (error) {
    failed = true
    throw error
  } finally {
    try {
      await fd.close()
    } catch (error) {
      if (!failed) throw error
    }
  }
}
const rootExclusions = (plan: Pick<Plan, 'root' | 'entries'>, work: string) =>
  plan.entries.some((e) => within(e.path, container))
    ? [maintenanceMarker, relative(plan.root, work)]
    : [maintenanceMarker, container]

async function hashFile(
  path: string,
  context: OperationContext,
  gateEachBoundary: boolean,
): Promise<{ hash: string; size: number }> {
  if (gateEachBoundary) await gate(context, [path])
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  let failed = false
  try {
    if (gateEachBoundary) await gate(context, [path])
    const before = await fd.stat()
    if (!before.isFile() || before.nlink !== 1 || before.size > bounds.file)
      throw Error('Offline inventory unsafe file or resource bound')
    const digest = createHash('sha256')
    const buffer = Buffer.alloc(65536)
    let size = 0
    while (true) {
      if (size >= buffer.length) await gate(context, [path])
      const { bytesRead } = await fd.read(buffer, 0, buffer.length, null)
      if (!bytesRead) break
      size += bytesRead
      if (size > bounds.file) throw Error('Offline inventory file bound')
      digest.update(buffer.subarray(0, bytesRead))
    }
    if (gateEachBoundary) await gate(context, [path])
    const after = await fd.stat()
    if (
      identity(before) !== identity(after) ||
      before.size !== size ||
      after.size !== size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    )
      throw Error('Offline file changed during hashing')
    return { hash: digest.digest('hex'), size }
  } catch (error) {
    failed = true
    throw error
  } finally {
    try {
      await fd.close()
    } catch (error) {
      if (!failed) throw error
    }
  }
}
export async function fileHash(
  path: string,
  context: OperationContext,
): Promise<{ hash: string; size: number }> {
  return await hashFile(path, context, true)
}
async function inventory(
  root: string,
  context: OperationContext,
  excluded: string[] = [],
  onCount?: (count: number) => void,
): Promise<Entry[]> {
  await safePath(root)
  const entries: Entry[] = []
  const pending = ['.']
  let total = 0
  while (pending.length) {
    const batch: { path: string; physical: string }[] = []
    while (pending.length && batch.length < 32) {
      const path = pending.pop()!
      if (excluded.some((p) => within(path, p))) continue
      batch.push({ path, physical: path === '.' ? root : join(root, path) })
    }
    if (!batch.length) continue
    const physicals = batch.map((item) => item.physical)
    await gate(context, physicals)
    for (let index = 0; index < batch.length; index++) {
      const { path, physical } = batch[index]!
      const s = await lstat(physical)
      if (s.isSymbolicLink() || (!s.isFile() && !s.isDirectory()) || (s.isFile() && s.nlink !== 1))
        throw Error('Offline inventory refuses links or special files')
      const entry: Entry = {
        path,
        kind: s.isDirectory() ? 'directory' : 'file',
        identity: identity(s),
        mode: s.mode & 0o777,
        size: 0,
      }
      if (s.isFile()) {
        Object.assign(entry, await hashFile(physical, context, false))
        total += entry.size
        if (total > bounds.bytes) throw Error('Offline inventory byte bound')
      } else {
        const names = await readdir(physical)
        if (names.length + pending.length + (batch.length - 1 - index) + entries.length > bounds.entries)
          throw Error('Offline inventory entry bound')
        for (const name of names) pending.push(path === '.' ? name : `${path}/${name}`)
      }
      // Container may first be created by this transaction. Excluding it here prevents exponential
      // archive-of-archive growth across repeated recoveries while retaining earlier snapshots in place.
      if (path !== container) entries.push(entry)
      if (entries.length > bounds.entries) throw Error('Offline inventory entry bound')
    }
    await gate(context, physicals)
    onCount?.(entries.length)
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path, 'en'))
}
export function relativeToRoot(root: string, absolute: string) {
  if (!isAbsolute(root) || resolve(root) !== root || !isAbsolute(absolute) || resolve(absolute) !== absolute)
    throw Error('Canonical absolute path required')
  const path = relative(root, absolute)
  if (path === '' || join(root, path) !== absolute) throw Error('Canonical absolute path required')
  return path
}
async function checkedPath(root: string, physical: string, context: OperationContext) {
  if (
    !isAbsolute(root) ||
    resolve(root) !== root ||
    !isAbsolute(physical) ||
    resolve(physical) !== physical ||
    (physical !== root && !physical.startsWith(`${root}/`))
  )
    throw Error('Canonical absolute path required')
  // External ancestors are link-checked without kernel authority. In-root lstat stays behind gate.
  await safePath(dirname(root))
  let cursor = root
  await gate(context, [cursor])
  const rootStat = await lstat(cursor)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw Error('Linked path refused')
  for (const part of physical.slice(root.length).split('/').filter(Boolean)) {
    cursor = join(cursor, part)
    await gate(context, [cursor])
    const stat = await lstat(cursor)
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1)) throw Error('Linked path refused')
  }
}
export async function read(root: string, path: string, max: number, context: OperationContext) {
  const physical = join(root, path)
  await checkedPath(root, physical, context)
  await gate(context, [physical])
  const fd = await open(physical, constants.O_RDONLY | constants.O_NOFOLLOW)
  let failed = false
  try {
    await gate(context, [physical])
    const stat = await fd.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.size > max)
      throw Error('Private file unavailable')
    await gate(context, [physical])
    const data = await fd.readFile()
    if (data.length > max) throw Error('Private file bound exceeded')
    return data.toString('utf8')
  } catch (error) {
    failed = true
    throw error
  } finally {
    try {
      await fd.close()
    } catch (error) {
      if (!failed) throw error
    }
  }
}
export async function git(root: string, args: string[], context: OperationContext) {
  await gate(context, [root, join(root, '.git'), join(root, '.git/index')])
  return await runGit(root, args, engineEnvironment(), context.signal)
}
// These independently verified offline cases accept a historical device mapping.
// Both inodes and the root/lock device pairing must still match.
function retainedIdentityBinding(plan: Pick<Plan, 'entries' | 'owner' | 'retainedCommittedOwner'>) {
  const historical = plan.retainedCommittedOwner?.rootIdentity
  const current = plan.entries.find((e) => e.path === '.')?.identity
  const lock = plan.entries.find((e) => e.path === '.lock')?.identity
  if (!historical || !current || !lock || !plan.owner) return false
  const kind = plan.retainedCommittedOwner?.kind
  if (kind !== 'terminal-lock-owner-with-ownerless-unknown' && kind !== 'head-observed-lock-owner')
    return historical === current && plan.owner.directory === lock
  const [oldDevice, oldInode] = historical.split(':')
  const [device, inode] = current.split(':')
  const [oldLockDevice, oldLockInode] = plan.owner.directory.split(':')
  const [lockDevice, lockInode] = lock.split(':')
  return (
    oldInode === inode && oldLockInode === lockInode && oldDevice === oldLockDevice && device === lockDevice
  )
}
const operationBinding = (record: ReturnType<typeof parseOperation>): Plan['operation'] => ({
  id: record.immutable.plan.id,
  digest: record.immutable.plan.digest,
  immutableHash: record.immutableHash,
  sequence: record.sequence,
  view: record.immutable.plan.view,
})
function operationStage(outcome: Plan['outcome'], retained?: Plan['retainedCommittedOwner']) {
  if (outcome === 'locked-prepared' || outcome === 'retained-committed-prepared') return 'prepared'
  if (outcome === 'retained-committed')
    return retained?.kind === 'head-observed-lock-owner' ? 'head_observed' : 'reconciled_committed'
  return outcome
}
function expectedRecordOwner(
  outcome: Plan['outcome'],
  owner: LockOwner | null,
  sequence: number,
  retainedCommittedOwner?: Plan['retainedCommittedOwner'],
): LockOwner | null {
  if (retainedCommittedOwner && outcome !== 'retained-committed') return null
  if (outcome === 'locked-prepared') return sequence === 1 ? owner : null
  return owner
}
function proposalMatches(raw: string, record: ReturnType<typeof parseOperation>, standalone: boolean) {
  const proposal = parseDraft(raw)
  // Match the engine outcome's committed normalization, never rewrite persisted evidence.
  const normalized =
    standalone && proposal.state === 'committed'
      ? `${JSON.stringify({ ...proposal, state: 'ready' })}\n`
      : raw
  return (
    proposal.id === record.immutable.plan.view &&
    (proposal.state === 'ready' || (standalone && proposal.state === 'committed')) &&
    hash(normalized) === record.immutable.proposalHash
  )
}
async function cleanHead(root: string, head: string, entries: Entry[], context: OperationContext) {
  if (
    (await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], context)).length ||
    entries.some((entry) => /^\.memory-engine-[a-f0-9-]{36}\.tmp$/.test(entry.path))
  )
    throw Error('Offline recovery requires clean HEAD without native orphan evidence')
  // Porcelain can hide assume-unchanged/skip-worktree paths. Bind raw index and
  // every tracked byte to HEAD without write-tree or any index mutation.
  const tree = (await git(root, ['ls-tree', '-rz', '--full-tree', head], context))
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .sort()
  const index = (await git(root, ['ls-files', '--stage', '-z'], context))
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .map((line) => line.replace(/^([0-7]+) ([a-f0-9]+) 0\t/, '$1 blob $2\t'))
    .sort()
  if (JSON.stringify(tree) !== JSON.stringify(index)) throw Error('Offline clean index differs from HEAD')
  for (const line of tree) {
    const match = /^(100644|100755) blob ([a-f0-9]{40,64})\t(.+)$/.exec(line)
    if (!match) throw Error('Offline clean tree unavailable')
    const bytes = Buffer.from(await read(root, match[3], bounds.file, context))
    const oid = createHash(head.length === 40 ? 'sha1' : 'sha256')
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest('hex')
    if (oid !== match[2]) throw Error('Offline tracked bytes differ from HEAD')
  }
  return tree
}
async function verifyRetainedCommit(
  root: string,
  plan: Pick<Plan, 'root' | 'head' | 'entries' | 'owner' | 'configSemantic' | 'retainedCommittedOwner'>,
  record: ReturnType<typeof parseOperation>,
  context: OperationContext,
) {
  const retained = plan.retainedCommittedOwner!
  const p = record.immutable
  if (retained.kind === 'terminal-lock-owner-with-ownerless-prepared') {
    const path = await proposalPath(root, plan.entries, p.plan.view, context)
    if (!proposalMatches(await read(root, path, 2 * 1024 * 1024, context), record, true))
      throw Error('Offline retained committed proposal evidence changed')
  }
  const tree = await cleanHead(root, plan.head, plan.entries, context)
  const ledgerText = await read(root, '.memory.json', limits.ledger, context)
  const observed = retained.kind === 'head-observed-lock-owner'
  const parent =
    plan.head === p.plan.current
      ? !observed && p.plan.changes.length === 0
      : (await git(root, ['rev-list', '--parents', '-n', '1', plan.head], context)).toString().trim() ===
        `${plan.head} ${p.plan.current}`
  if (
    !retainedIdentityBinding(plan) ||
    JSON.stringify(operationBinding(record)) !== JSON.stringify(retained.operation) ||
    p.root !== plan.root ||
    p.rootIdentity !== retained.rootIdentity ||
    JSON.stringify(record.owner) !== JSON.stringify(plan.owner) ||
    p.plan.id !== plan.owner?.operation ||
    p.plan.digest !== plan.owner?.digest ||
    (observed
      ? !p.plan.changes.length || !isDeepStrictEqual(record.receipt, { stage: 'head_observed' })
      : record.receipt.stage !== 'reconciled_committed' || record.receipt.observedCommit !== plan.head) ||
    p.plan.configHash !== plan.configSemantic ||
    !parent ||
    JSON.stringify(tree) !== JSON.stringify([...p.tree].sort()) ||
    !isDeepStrictEqual(parseLedger(ledgerText), p.ledger) ||
    Object.entries(p.next).some(([path, ref]) => {
      const entry = plan.entries.find((entry) => entry.path === path)
      return entry?.kind !== 'file' || entry.hash !== ref.hash || entry.size !== ref.size
    })
  )
    throw offlineResetFailure(
      Error('Offline retained terminal commit does not match actual HEAD/tree/ledger'),
      'recovery-commit',
    )
}
async function verifyOwnerlessUnknown(
  root: string,
  plan: Pick<Plan, 'head' | 'entries' | 'configSemantic'>,
  record: ReturnType<typeof parseOperation>,
  context: OperationContext,
) {
  if (
    record.owner !== null ||
    record.receipt.stage !== 'unknown' ||
    record.immutable.plan.configHash !== plan.configSemantic ||
    record.immutable.plan.current === plan.head ||
    plan.entries.some((entry) => within(entry.path, '.lock')) ||
    (await git(root, ['merge-base', '--is-ancestor', record.immutable.plan.current, plan.head], context))
      .length
  )
    throw Error('Offline ownerless unknown requires unchanged config and a later descendant HEAD')
  await cleanHead(root, plan.head, plan.entries, context)
}
async function review(
  root: string,
  context: OperationContext,
  progress?: ReportProgress,
): Promise<Omit<Plan, 'id'>> {
  let phase: OfflineResetFailureCode = 'recovery-layout'
  try {
    return await reviewEvidence(
      root,
      context,
      (next) => {
        phase = next
      },
      progress,
    )
  } catch (error) {
    // Closed source-owned phase only; never expose exception text or private entries.
    throw offlineResetFailure(error, phase)
  }
}
async function reviewEvidence(
  root: string,
  context: OperationContext,
  phase: (next: OfflineResetFailureCode) => void,
  progress?: ReportProgress,
): Promise<Omit<Plan, 'id'>> {
  await privateDirectory(root)
  if (await present(join(root, '.views'), context)) {
    await privateDirectory(join(root, '.views'))
    if (await present(join(root, container), context)) await privateDirectory(join(root, container))
  }
  const entries = await inventory(root, context, [maintenanceMarker, container], (completed) =>
    progress?.('inspecting', completed),
  ).catch((error) => {
    throw offlineResetFailure(error, 'scan')
  })
  const entry = (path: string) => entries.find((e) => e.path === path)
  for (const path of ['.git', '.views']) {
    if (entry(path)?.kind !== 'directory')
      throw Error('Offline adoption requires existing typed owner storage')
    if (path !== '.git') await privateDirectory(join(root, path))
  }
  const lockPresent = entry('.lock')?.kind === 'directory'
  if (entry('.lock') && !lockPresent) throw Error('Offline adoption lock storage is not a directory')
  if (lockPresent) await privateDirectory(join(root, '.lock'))
  for (const path of ['Core.md', 'index.md', '.memory.json', 'config.json', '.git/index'])
    if (entry(path)?.kind !== 'file') throw Error('Offline adoption missing canonical bytes')
  if (entries.some((e) => e.path.startsWith('.git/') && e.path.endsWith('.lock')))
    throw Error('Offline adoption refuses pending Git locks')
  if (
    [
      '.git/commondir',
      '.git/objects/info/alternates',
      '.git/objects/info/http-alternates',
      '.git/shallow',
      '.git/worktrees',
      '.git/modules',
    ].some((path) => entry(path))
  )
    throw Error('Offline independent archive requires standalone complete Git object storage')
  const head = (await git(root, ['rev-parse', '--verify', 'HEAD'], context)).toString().trim()
  if (!/^[a-f0-9]{40,64}$/.test(head)) throw Error('Offline adoption requires full HEAD')
  const configSemantic = hash(JSON.stringify(parseConfig(await read(root, 'config.json', 131072, context))))
  parseLedger(await read(root, '.memory.json', limits.ledger, context))
  phase('recovery-journal')
  const journalEntries = entries.filter((e) => dirname(e.path) === journal)
  const records: { entry: Entry; record: ReturnType<typeof parseOperation> }[] = []
  for (const e of journalEntries) {
    const name = relative(journal, e.path)
    if (name.endsWith('.cas')) continue
    if (!/^[a-f0-9-]{36}\.json$/.test(name) || e.kind !== 'file')
      throw Error('Offline adoption refuses unknown journal/CAS inventory')
    const record = parseOperation(await read(root, e.path, operationLimit, context))
    if (record.immutable.root !== root || `${record.immutable.plan.id}.json` !== name)
      throw Error('Offline operation root binding mismatch')
    records.push({ entry: e, record })
  }
  phase('recovery-lock')
  let owner: LockOwner | null
  let target: string
  let outcome: Plan['outcome']
  let retainedCommittedOwner: Plan['retainedCommittedOwner']
  if (lockPresent) {
    owner = parseLockOwner(JSON.parse(await read(root, '.lock/owner.json', 2048, context)))
    if (
      entries
        .filter((e) => e.path.startsWith('.lock/'))
        .map((e) => e.path)
        .join() !== '.lock/owner.json'
    )
      throw Error('Offline adoption refuses incomplete or policy lock evidence')
    target = owner.operation
    // Matching lock metadata is not a claim receipt or proof of executor drain.
    const candidate = records.find(({ record }) => record.immutable.plan.id === target)?.record
    outcome = candidate?.receipt.stage === 'prepared' ? 'locked-prepared' : 'unknown'
    if (candidate && ['head_observed', 'reconciled_committed'].includes(candidate.receipt.stage)) {
      const observed = candidate.receipt.stage === 'head_observed'
      const unknown = records.filter(
        ({ record }) =>
          record.receipt.stage === 'unknown' &&
          record.owner === null &&
          record.immutable.plan.current === head,
      )
      const standalone = records.every(
        ({ record }) =>
          record === candidate ||
          record.receipt.stage === 'reconciled_committed' ||
          record.receipt.stage === 'not_committed_dirty',
      )
      if (observed && !standalone)
        throw Error('Offline head-observed recovery refuses additional unresolved operations')
      const unresolved = records.filter(
        ({ record }) => !['reconciled_committed', 'not_committed_dirty'].includes(record.receipt.stage),
      )
      const prepared =
        unresolved.length === 1 &&
        unresolved[0].record.receipt.stage === 'prepared' &&
        unresolved[0].record.owner === null &&
        unresolved[0].record.immutable.plan.current === head
          ? unresolved[0].record
          : undefined
      if (!standalone && !prepared && (records.length !== 2 || unknown.length !== 1))
        throw Error(
          'Offline retained terminal lock requires terminal-only history or one independently bound ownerless unknown',
        )
      retainedCommittedOwner = {
        kind: observed
          ? 'head-observed-lock-owner'
          : standalone
            ? 'terminal-lock-owner'
            : prepared
              ? 'terminal-lock-owner-with-ownerless-prepared'
              : 'terminal-lock-owner-with-ownerless-unknown',
        rootIdentity: candidate.immutable.rootIdentity,
        operation: operationBinding(candidate),
      }
      await verifyRetainedCommit(
        root,
        { root, head, entries, owner, configSemantic, retainedCommittedOwner },
        candidate,
        context,
      ).catch((error) => {
        throw offlineResetFailure(error, 'recovery-commit')
      })
      if (standalone) outcome = 'retained-committed'
      else if (prepared) {
        outcome = 'retained-committed-prepared'
        target = prepared.immutable.plan.id
      } else target = unknown[0].record.immutable.plan.id
    } else if (owner.directory !== entry('.lock')!.identity)
      throw Error('Offline adoption lock identity mismatch')
  } else {
    const candidates = records.filter(
      ({ record }) =>
        (record.receipt.stage === 'unknown' && record.owner === null) ||
        (record.immutable.plan.current === head &&
          ((record.receipt.stage === 'not_committed_dirty' && record.owner !== null) ||
            (record.receipt.stage === 'prepared' && record.owner === null && record.sequence === 0))),
    )
    if (candidates.length !== 1)
      throw Error(
        'Offline recovery requires one exact terminal dirty or ownerless prepared operation without a lock',
      )
    const candidate = candidates[0].record
    owner = candidate.owner === null ? null : parseLockOwner(candidate.owner)
    target = candidate.immutable.plan.id
    outcome = candidate.receipt.stage as Plan['outcome']
    if (outcome === 'unknown')
      await verifyOwnerlessUnknown(root, { head, entries, configSemantic }, candidate, context)
  }
  phase('recovery-journal')
  const ownerlessUnknown = outcome === 'unknown' && owner === null
  const expectedRootIdentity = retainedCommittedOwner?.rootIdentity ?? entry('.')!.identity
  if (records.some(({ record }) => record.immutable.rootIdentity !== expectedRootIdentity))
    throw Error('Offline operation root binding mismatch')
  const moves = lockPresent ? ['.lock'] : []
  if (retainedCommittedOwner && outcome !== 'retained-committed')
    moves.push(`${journal}/${retainedCommittedOwner.operation.id}.json`)
  let operation: Plan['operation'] | undefined
  let operationRecord: ReturnType<typeof parseOperation> | undefined
  let draft: string | null = null
  for (const { entry: journalEntry, record } of records) {
    if (record.immutable.plan.id === target) {
      if (
        (!retainedCommittedOwner && owner !== null && record.immutable.plan.digest !== owner.digest) ||
        JSON.stringify(record.owner) !==
          JSON.stringify(expectedRecordOwner(outcome, owner, record.sequence, retainedCommittedOwner)) ||
        (!ownerlessUnknown && outcome !== 'retained-committed' && record.immutable.plan.current !== head) ||
        record.receipt.stage !== operationStage(outcome, retainedCommittedOwner)
      )
        throw Error('Offline recovery operation binding mismatch')
      operation = operationBinding(record)
      operationRecord = record
      moves.push(journalEntry.path)
      const path = await proposalPath(root, entries, record.immutable.plan.view, context).catch((error) => {
        throw offlineResetFailure(error, 'recovery-proposal')
      })
      const proposalRaw = await read(root, path, 2 * 1024 * 1024, context).catch((error) => {
        throw offlineResetFailure(error, 'recovery-proposal')
      })
      let matches: boolean
      try {
        matches = proposalMatches(proposalRaw, record, outcome === 'retained-committed')
      } catch (error) {
        throw offlineResetFailure(error, 'recovery-proposal')
      }
      if (!matches)
        throw offlineResetFailure(
          Error('Offline adoption requires exact retained proposal evidence'),
          'recovery-proposal',
        )
      draft = path
    } else if (!['reconciled_committed', 'not_committed_dirty'].includes(record.receipt.stage))
      throw Error('Offline adoption refuses additional unresolved operations')
  }
  phase('recovery-artifacts')
  const prepared =
    outcome === 'prepared' || outcome === 'locked-prepared' || outcome === 'retained-committed-prepared'
  if (prepared && journalEntries.some((e) => e.path.endsWith('.cas')))
    throw Error('Offline prepared recovery refuses any CAS evidence')
  const relevantIds =
    retainedCommittedOwner && outcome !== 'retained-committed'
      ? [target, retainedCommittedOwner.operation.id]
      : [target]
  if (
    (retainedCommittedOwner || ownerlessUnknown) &&
    journalEntries.some(
      (e) => e.path.endsWith('.cas') && !relevantIds.some((id) => e.path === `${journal}/${id}.json.cas`),
    )
  )
    throw Error('Offline retained terminal recovery refuses unrelated CAS')
  for (const id of relevantIds) {
    const casPath = `${journal}/${id}.json.cas`
    if (entry(casPath)) {
      if (
        entry(casPath)?.kind !== 'directory' ||
        entries.some((value) => value.path.startsWith(`${casPath}/`))
      )
        throw Error('Offline CAS is not empty')
      moves.push(casPath)
    }
  }
  if (!operation || !operationRecord)
    throw Error('Offline adoption requires complete typed operation evidence')
  const stagingPaths = relevantIds.map((id) => `.views/.engine-v2/staging/${id}`)
  const stagingEntries = entries.filter((e) => e.path.startsWith('.views/.engine-v2/staging/'))
  // Old empty staging directories are not active blockers. Clean retained recovery
  // leaves them unchanged in place AND in the archive; only bound artifacts move.
  const unrelatedStaging = stagingEntries.filter((e) => !stagingPaths.some((path) => within(e.path, path)))
  if (
    unrelatedStaging.some(
      (e) =>
        (!retainedCommittedOwner && outcome !== 'unknown' && outcome !== 'locked-prepared') ||
        e.kind !== 'directory' ||
        dirname(e.path) !== '.views/.engine-v2/staging' ||
        !uuidPattern.test(relative('.views/.engine-v2/staging', e.path)) ||
        entries.some((child) => dirname(child.path) === e.path),
    )
  )
    throw offlineResetFailure(
      Error('Offline adoption refuses staging from another operation'),
      'unsafe-entry',
    )
  for (const stagingPath of stagingPaths) {
    if (entry(stagingPath)) {
      const emptyCommittedStaging =
        outcome === 'retained-committed-prepared' &&
        stagingPath === `.views/.engine-v2/staging/${retainedCommittedOwner!.operation.id}` &&
        entry(stagingPath)?.kind === 'directory' &&
        !entries.some((child) => child.path.startsWith(`${stagingPath}/`))
      if (prepared && !emptyCommittedStaging)
        throw Error('Offline ownerless prepared recovery refuses staging evidence')
      if (entry(stagingPath)?.kind !== 'directory')
        throw Error('Offline operation staging is not a directory')
      moves.push(stagingPath)
    }
  }
  const status = (await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], context))
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
  if (prepared) {
    // Native execution artifacts remain ambiguous even when Git excludes hide them.
    // Classify from the complete root inventory, never porcelain visibility.
    if (entries.some((entry) => /^\.memory-engine-[a-f0-9-]{36}\.tmp$/.test(entry.path)))
      throw Error('Offline ownerless prepared recovery refuses native orphan evidence')
    if (
      status.length !== 0 ||
      (outcome === 'locked-prepared'
        ? !(
            (operationRecord.sequence === 0 && operationRecord.owner === null) ||
            (operationRecord.sequence === 1 &&
              JSON.stringify(operationRecord.owner) === JSON.stringify(owner))
          )
        : operationRecord.sequence !== 0) ||
      JSON.stringify(operationRecord.receipt) !== JSON.stringify({ stage: 'prepared' }) ||
      operationRecord.immutable.plan.configHash !== configSemantic ||
      operationRecord.immutable.plan.ledgerHash !==
        hash(JSON.stringify(parseLedger(await read(root, '.memory.json', limits.ledger, context))))
    )
      throw Error('Offline ownerless prepared recovery requires unchanged clean prepared state')
    await cleanHead(root, head, entries, context)
  }
  const changes = new Map(operationRecord.immutable.plan.changes.map((change) => [change.path, change]))
  const worktree: Plan['worktree'] = []
  const orphans: string[] = []
  for (const line of status) {
    if (/^\?\? \.memory-engine-[a-f0-9-]{36}\.tmp$/.test(line)) {
      const path = line.slice(3)
      if (entry(path)?.kind !== 'file') throw Error('Offline orphan inventory mismatch')
      orphans.push(path)
      if (orphans.length > 64) throw Error('Offline reviewed native orphan count bound')
      continue
    }
    const untracked = line.startsWith('?? ')
    const tracked =
      line.length >= 4 && line[0] === ' ' && (line[1] === 'M' || line[1] === 'D') && line[2] === ' '
    if (!untracked && !tracked) throw Error('Offline adoption refuses staged or unknown user work')
    const path = line.slice(3)
    const change = changes.get(path)
    if (!change || worktree.some((item) => item.path === path))
      throw Error('Offline adoption refuses work outside the exact operation plan')
    const current = entry(path)
    if (change.hash === null) {
      if (!tracked || line[1] !== 'D' || current) throw Error('Offline planned deletion state mismatch')
    } else {
      if (
        (untracked && current?.kind !== 'file') ||
        (tracked && (line[1] !== 'M' || current?.kind !== 'file'))
      )
        throw Error('Offline planned write state mismatch')
      if (!current || current.hash !== change.hash || current.size !== change.size)
        throw Error('Offline planned write bytes mismatch')
    }
    worktree.push({ path, state: untracked ? 'untracked' : 'tracked' })
  }
  moves.push(...orphans)
  const children = (path: string) => entries.filter((e) => dirname(e.path) === path)
  const counts = {
    journal: children(journal).length,
    drafts: children('.views/.engine-v2/drafts').length,
    legacyViews: children('.views').filter((e) => /^[a-f0-9-]{36}\.json$/.test(relative('.views', e.path)))
      .length,
    staging: entries.filter((e) => e.kind === 'file' && e.path.startsWith('.views/.engine-v2/staging/'))
      .length,
    unknownAdmission: 1 + children(journal).filter((e) => e.path.endsWith('.cas')).length,
  }
  return {
    version: 1,
    root,
    entries,
    head,
    configSemantic,
    owner,
    operation,
    outcome,
    ...(retainedCommittedOwner ? { retainedCommittedOwner } : {}),
    moves,
    worktree,
    draft,
    counts,
  }
}

// Fixed public system tool; no PATH/env/caller-selected helper, PID-death or quiet-time fallback.
// +D selects kernel-reported TREE file descriptors AND cwd, including .git and detached holders.
export async function inspectHolders(
  root: string,
  engine: MemoryEngineController,
  context: OperationContext,
  allowControllerHolder = true,
  requireNoHolders = false,
) {
  await gate(context, [root, join(root, '.git')])
  const executable =
    process.platform === 'darwin'
      ? '/usr/sbin/lsof'
      : process.platform === 'linux'
        ? '/usr/bin/lsof'
        : undefined
  if (!executable) throw Error('Offline maintenance requires supported system lsof')
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, ['-nP', '-F0pfn', '+D', root], {
      env: engineEnvironment(),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: context.signal,
    })
    const chunks: Buffer[] = []
    let length = 0
    let diagnostic = 0
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
    }, 10000)
    child.stdout.on('data', (chunk: Buffer) => {
      length += chunk.length
      if (length > 2 * 1024 * 1024) child.kill('SIGTERM')
      else chunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      diagnostic += chunk.length
    })
    child.once('error', () => {
      clearTimeout(timer)
      reject(Error('Offline holder inspection unavailable'))
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (timedOut || signal || diagnostic || length > 2 * 1024 * 1024 || (code !== 0 && code !== 1))
        return reject(Error('Offline holder inspection incomplete; preserve all evidence'))
      let pid: number | undefined
      let found = false
      for (const field of Buffer.concat(chunks)
        .toString('utf8')
        .split(/[\0\n]/)
        .filter(Boolean)) {
        if (/^p[1-9]\d*$/.test(field)) pid = Number(field.slice(1))
        else if (field.startsWith('f') || field.startsWith('n')) {
          if (!pid) return reject(Error('Offline holder inspection malformed'))
          found = true
          // These identities come only from this actual owner process and controller object.
          if (requireNoHolders || (pid !== process.pid && !(allowControllerHolder && pid === engine.pid)))
            return reject(
              offlineResetFailure(
                Error('Unexpected kernel Root holder; close it explicitly, do not kill or adopt'),
                'holder-present',
              ),
            )
        } else return reject(Error('Offline holder inspection unknown field'))
      }
      if ((code === 1 && length !== 0) || (code === 0 && !found))
        return reject(Error('Offline holder inspection incomplete'))
      resolve()
    })
  })
  await gate(context, [root])
}
async function replacePrivate(
  path: string,
  text: string,
  context: OperationContext,
  staging = dirname(path),
) {
  await gate(context, [path, staging])
  await safePath(path)
  await privateDirectory(staging)
  const temp = join(staging, `write-${randomUUID()}.partial`)
  await gate(context, [temp])
  const fd = await open(
    temp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  )
  try {
    await gate(context, [temp])
    await fd.writeFile(text)
    await gate(context, [temp])
    await fd.sync()
  } finally {
    await fd.close()
  }
  await gate(context, [temp, path])
  await rename(temp, path)
  await syncDirectory(dirname(path), context)
}
export async function durableJSON(path: string, value: unknown, context: OperationContext) {
  await replacePrivate(path, `${JSON.stringify(value)}\n`, context)
}
export async function makeDirectory(path: string, context: OperationContext): Promise<void> {
  await gate(context, [path, dirname(path)])
  await safePath(path)
  if (await present(path, context)) {
    await privateDirectory(path)
    return
  }
  await makeDirectory(dirname(path), context)
  await gate(context, [path])
  await mkdir(path, { mode: 0o700 })
  await syncDirectory(path, context)
  await syncDirectory(dirname(path), context)
}
export async function copyFile(
  source: string,
  destination: string,
  work: string,
  expected: Entry,
  context: OperationContext,
) {
  if (await present(destination, context)) {
    const actual = await fileHash(destination, context)
    if (actual.hash !== expected.hash || actual.size !== expected.size)
      throw Error('Archive existing bytes mismatch')
    return
  }
  await makeDirectory(dirname(destination), context)
  const temp = join(work, `copy-${randomUUID()}.partial`)
  await gate(context, [source, temp])
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW)
  let output
  let failed = false
  try {
    await gate(context, [source, temp])
    const s = await input.stat()
    if (!s.isFile() || s.nlink !== 1 || identity(s) !== expected.identity || s.size !== expected.size)
      throw Error('Archive source identity changed')
    await gate(context, [temp])
    output = await open(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    )
    const digest = createHash('sha256')
    const buffer = Buffer.alloc(65536)
    let size = 0
    while (true) {
      await gate(context, [source, temp])
      const { bytesRead } = await input.read(buffer, 0, buffer.length, null)
      if (!bytesRead) break
      size += bytesRead
      if (size > expected.size) throw Error('Archive source grew')
      const data = buffer.subarray(0, bytesRead)
      digest.update(data)
      let offset = 0
      while (offset < data.length) {
        await gate(context, [source, temp])
        offset += (await output.write(data, offset, data.length - offset)).bytesWritten
      }
    }
    if (size !== expected.size || digest.digest('hex') !== expected.hash)
      throw Error('Archive source bytes changed')
    await gate(context, [source, temp])
    await output.sync()
  } catch (error) {
    failed = true
    throw error
  } finally {
    try {
      await input.close()
    } catch (error) {
      if (!failed) throw error
    }
    try {
      await output?.close()
    } catch (error) {
      if (!failed) throw error
    }
  }
  await gate(context, [temp, destination])
  await rename(temp, destination)
  await syncDirectory(dirname(destination), context)
  if ((await fileHash(destination, context)).hash !== expected.hash)
    throw Error('Archive independent verification failed')
}
async function archive(plan: Plan, work: string, context: OperationContext, progress?: ReportProgress) {
  const root = join(work, 'snapshot')
  await makeDirectory(root, context)
  for (let index = 0; index < plan.entries.length; index++) {
    const entry = plan.entries[index]!
    if (entry.path !== '.') {
      const path = join(root, entry.path)
      if (entry.kind === 'directory') await makeDirectory(path, context)
      else await copyFile(join(plan.root, entry.path), path, work, entry, context)
    }
    progress?.('archiving', index + 1, plan.entries.length)
  }
  await verifyArchive(plan, work, context, progress)
  await syncDirectory(root, context)
}
async function verifyArchive(plan: Plan, work: string, context: OperationContext, progress?: ReportProgress) {
  const actual = await inventory(join(work, 'snapshot'), context, [], (completed) =>
    progress?.('verifying-archive', completed, plan.entries.length),
  )
  if (actual.some((e) => e.mode !== (e.kind === 'directory' ? 0o700 : 0o600)))
    throw Error('Archive must remain private independent storage')
  const content = (entries: Entry[]) =>
    entries.map(({ path, kind, size, hash }) => ({ path, kind, size, hash }))
  if (JSON.stringify(content(actual)) !== JSON.stringify(content(plan.entries)))
    throw Error('Archive full byte inventory verification failed')
  const root = join(work, 'snapshot')
  const operation = plan.operation
  const standalone = plan.outcome === 'retained-committed'
  const locked =
    plan.owner !== null &&
    (plan.outcome === 'unknown' ||
      plan.outcome === 'locked-prepared' ||
      plan.outcome === 'retained-committed-prepared' ||
      standalone)
  const archivedOwner = locked
    ? parseLockOwner(JSON.parse(await read(root, '.lock/owner.json', 2048, context)))
    : null
  const record = parseOperation(await read(root, `${journal}/${operation.id}.json`, operationLimit, context))
  const resolvedDraft = await proposalPath(root, actual, plan.operation.view, context)
  const draftRaw = await read(root, resolvedDraft, 2 * 1024 * 1024, context)
  const semantic = hash(JSON.stringify(parseConfig(await read(root, 'config.json', 131072, context))))
  parseLedger(await read(root, '.memory.json', limits.ledger, context))
  const changes = new Map(record.immutable.plan.changes.map((change) => [change.path, change]))
  const snapshotEntries = new Map(plan.entries.map((entry) => [entry.path, entry]))
  const worktreeBound = plan.worktree.every((item) => {
    const change = changes.get(item.path)
    const entry = snapshotEntries.get(item.path)
    if (!change) return false
    if (change.hash === null) return item.state === 'tracked' && entry === undefined
    return entry?.kind === 'file' && entry.hash === change.hash && entry.size === change.size
  })
  if (
    (locked
      ? JSON.stringify(archivedOwner) !== JSON.stringify(plan.owner) ||
        (plan.retainedCommittedOwner
          ? !retainedIdentityBinding(plan)
          : archivedOwner?.directory !== plan.entries.find((e) => e.path === '.lock')?.identity)
      : archivedOwner !== null || plan.entries.some((entry) => within(entry.path, '.lock'))) ||
    record.immutable.root !== plan.root ||
    record.immutable.rootIdentity !==
      (plan.retainedCommittedOwner?.rootIdentity ?? plan.entries.find((e) => e.path === '.')?.identity) ||
    record.immutableHash !== plan.operation.immutableHash ||
    record.sequence !== plan.operation.sequence ||
    record.immutable.plan.digest !== operation.digest ||
    record.immutable.plan.id !== operation.id ||
    JSON.stringify(record.owner) !==
      JSON.stringify(
        expectedRecordOwner(plan.outcome, plan.owner, record.sequence, plan.retainedCommittedOwner),
      ) ||
    record.receipt.stage !== operationStage(plan.outcome, plan.retainedCommittedOwner) ||
    (!standalone &&
      !(plan.outcome === 'unknown' && plan.owner === null) &&
      record.immutable.plan.current !== plan.head) ||
    record.immutable.plan.view !== plan.operation.view ||
    resolvedDraft !== plan.draft ||
    !proposalMatches(draftRaw, record, standalone) ||
    semantic !== plan.configSemantic ||
    !worktreeBound
  )
    throw Error('Archive original typed ownership/proposal binding failed')
  if (plan.outcome === 'unknown' && plan.owner === null)
    await verifyOwnerlessUnknown(root, plan, record, context)
  if (plan.retainedCommittedOwner) {
    const terminal = parseOperation(
      await read(
        root,
        `${journal}/${plan.retainedCommittedOwner.operation.id}.json`,
        operationLimit,
        context,
      ),
    )
    await verifyRetainedCommit(root, plan, terminal, context)
    if (plan.outcome === 'retained-committed-prepared') {
      if (
        record.sequence !== 0 ||
        record.owner !== null ||
        JSON.stringify(record.receipt) !== JSON.stringify({ stage: 'prepared' }) ||
        record.immutable.plan.current !== plan.head ||
        record.immutable.plan.configHash !== semantic ||
        record.immutable.plan.ledgerHash !==
          hash(JSON.stringify(parseLedger(await read(root, '.memory.json', limits.ledger, context))))
      )
        throw Error('Archive ownerless prepared evidence changed')
      await cleanHead(root, plan.head, actual, context)
    }
    if (standalone || plan.outcome === 'retained-committed-prepared') {
      for (const entry of actual.filter(
        (entry) => dirname(entry.path) === journal && entry.path.endsWith('.json'),
      )) {
        const historical = parseOperation(await read(root, entry.path, operationLimit, context))
        if (
          entry.path !== `${journal}/${historical.immutable.plan.id}.json` ||
          historical.immutable.root !== plan.root ||
          historical.immutable.rootIdentity !== plan.retainedCommittedOwner.rootIdentity ||
          (!(
            historical.immutable.plan.id === operation.id &&
            (plan.outcome === 'retained-committed-prepared' ||
              plan.retainedCommittedOwner.kind === 'head-observed-lock-owner')
          ) &&
            !['reconciled_committed', 'not_committed_dirty'].includes(historical.receipt.stage))
        )
          throw Error('Archive retained terminal history binding failed')
      }
    }
  }
}
async function conflictBytes(plan: Plan, work: string, context: OperationContext) {
  if (!plan.draft) return undefined
  const original = await read(
    plan.root,
    relativeToRoot(plan.root, join(work, 'snapshot', plan.draft)),
    2 * 1024 * 1024,
    context,
  )
  const draft = parseDraft(original)
  return `${JSON.stringify({ ...draft, state: 'conflict' })}\n`
}
async function currentWorktree(plan: Plan, context: OperationContext) {
  const status = (await git(plan.root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], context))
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
  const planned = new Map(plan.worktree.map((item) => [item.path, item]))
  const original = new Map(plan.entries.map((entry) => [entry.path, entry]))
  const dirty = new Set<string>()
  for (const line of status) {
    const path = line.slice(3)
    if (/^\?\? \.memory-engine-[a-f0-9-]{36}\.tmp$/.test(line) && plan.moves.includes(path)) continue
    const item = planned.get(path)
    const untracked = line.startsWith('?? ')
    const tracked =
      line.length >= 4 && line[0] === ' ' && (line[1] === 'M' || line[1] === 'D') && line[2] === ' '
    if (
      !item ||
      (!untracked && !tracked) ||
      (untracked ? item.state !== 'untracked' : item.state !== 'tracked')
    )
      throw Error('Offline active worktree escaped the reviewed operation')
    const expected = original.get(path)
    if (tracked && line[1] === 'D') {
      if (expected) throw Error('Offline active planned deletion changed')
    } else {
      if (!expected || expected.kind !== 'file') throw Error('Offline active planned write missing')
      const actual = await fileHash(join(plan.root, path), context)
      if (actual.hash !== expected.hash || actual.size !== expected.size)
        throw Error('Offline active planned write changed')
    }
    dirty.add(path)
  }
  return dirty
}
async function restoreWorktree(plan: Plan, context: OperationContext) {
  const dirty = await currentWorktree(plan, context)
  const tracked = plan.worktree.filter((item) => item.state === 'tracked')
  const trackedDirty = tracked.filter((item) => dirty.has(item.path))
  const untracked = plan.worktree.filter((item) => item.state === 'untracked' && dirty.has(item.path))
  if (tracked.length) {
    if (trackedDirty.length)
      await git(
        plan.root,
        ['restore', '--worktree', '--source=HEAD', '--', ...trackedDirty.map((item) => item.path)],
        context,
      )
    for (const item of tracked) {
      const path = join(plan.root, item.path)
      await safePath(path)
      await gate(context, [path])
      const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const stat = await fd.stat()
        if (!stat.isFile() || stat.nlink !== 1) throw Error('Offline restored tracked path is unsafe')
        await fd.chmod(0o600)
        await fd.sync()
      } finally {
        await fd.close()
      }
      await syncDirectory(dirname(path), context)
    }
  }
  const originalDirectories = new Set(
    plan.entries.filter((entry) => entry.kind === 'directory').map((entry) => entry.path),
  )
  for (const item of untracked) {
    const path = join(plan.root, item.path)
    await gate(context, [path])
    await unlink(path)
    await syncDirectory(dirname(path), context)
    for (
      let parent = dirname(item.path);
      parent !== '.' && !originalDirectories.has(parent);
      parent = dirname(parent)
    ) {
      const physical = join(plan.root, parent)
      await gate(context, [physical])
      try {
        await rmdir(physical)
        await syncDirectory(dirname(physical), context)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOTEMPTY' && code !== 'ENOENT') throw error
        if (code === 'ENOTEMPTY') break
      }
    }
  }
  if ((await currentWorktree(plan, context)).size)
    throw Error('Offline operation worktree restoration incomplete')
}
async function verifyActive(
  plan: Plan,
  work: string,
  context: OperationContext,
  allowMoves: boolean,
  progress?: ReportProgress,
) {
  const original = plan.entries
  const expected = new Map(original.map((e) => [e.path, e]))
  const dirty = await currentWorktree(plan, context)
  if (!allowMoves && dirty.size !== plan.worktree.length)
    throw Error('Offline reviewed operation worktree changed before archive')
  const restored = new Set(
    allowMoves ? plan.worktree.filter((item) => !dirty.has(item.path)).map((item) => item.path) : [],
  )
  for (const path of restored) expected.delete(path)
  for (const path of plan.moves) {
    const source = join(plan.root, path)
    const destination = join(work, 'quarantine', path)
    const atSource = await present(source, context)
    const atDestination = await present(destination, context)
    if (atSource === atDestination || (!allowMoves && atDestination))
      throw Error('Offline quarantine checkpoint ambiguous')
    if (atDestination) {
      const saved = await inventory(destination, context)
      const subtree = original.filter((e) => within(e.path, path))
      // Files and directories use the same bounded inventory verifier.
      const mapped = saved.map((e) => ({ ...e, path: e.path === '.' ? path : `${path}/${e.path}` }))
      if (JSON.stringify(mapped) !== JSON.stringify(subtree)) throw Error('Offline quarantine bytes changed')
      for (const entry of subtree) expected.delete(entry.path)
    }
  }
  if (await present(join(plan.root, container), context)) await privateDirectory(join(plan.root, container))
  const active = (
    await inventory(plan.root, context, rootExclusions(plan, work), (completed) =>
      progress?.('verifying-active', completed, plan.entries.length),
    )
  ).filter((entry) => !restored.has(entry.path))
  if (allowMoves && plan.draft && plan.outcome !== 'retained-committed') {
    const current = active.find((e) => e.path === plan.draft)
    const before = expected.get(plan.draft)!
    if (current?.hash !== before.hash) {
      const text = await conflictBytes(plan, work, context)
      if (
        !text ||
        !current ||
        current.hash !== hash(text) ||
        current.mode !== before.mode ||
        current.kind !== 'file'
      )
        throw Error('Offline proposal checkpoint changed')
      expected.set(plan.draft, current)
    }
  }
  if (JSON.stringify(active) !== JSON.stringify([...expected.values()]))
    throw Error('Offline full source fingerprint changed; no adoption')
  const head = (await git(plan.root, ['rev-parse', '--verify', 'HEAD'], context)).toString().trim()
  if (head !== plan.head) throw Error('Offline HEAD changed')
}
// A link publishes complete, synced bytes exclusively. Only this exact two-name
// publication seam may be repaired; arbitrary hardlinks and unknown temps remain refused.
async function settleMarkerPublication(root: string, context: OperationContext, settle = false) {
  const path = join(root, maintenanceMarker)
  await gate(context, [path])
  await checkedPath(root, dirname(path), context)
  await gate(context, [path])
  const before = await lstat(path)
  if (before.nlink === 1) return
  if (!before.isFile() || before.nlink !== 2 || before.mode & 0o077 || before.size > 1024)
    throw Error('Offline marker publication identity unavailable')
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  let marker: { version?: unknown; id?: unknown }
  let markerRaw: string
  try {
    const stat = await fd.stat()
    if (identity(stat) !== identity(before) || stat.nlink !== 2 || stat.size !== before.size)
      throw Error('Offline marker publication changed')
    const bytes = await fd.readFile('utf8')
    markerRaw = bytes
    const after = await fd.stat()
    if (
      Buffer.byteLength(bytes) > 1024 ||
      after.size !== stat.size ||
      after.mtimeMs !== stat.mtimeMs ||
      after.ctimeMs !== stat.ctimeMs ||
      after.nlink !== 2
    )
      throw Error('Offline marker publication changed')
    marker = JSON.parse(bytes)
  } finally {
    await fd.close()
  }
  if (marker?.version !== 1 || typeof marker.id !== 'string' || !uuidPattern.test(marker.id))
    throw Error('Offline marker publication malformed')
  const source = join(root, container, marker.id, 'marker-publication.json')
  const raw = await read(root, `${container}/${marker.id}/plan.json`, 64 * 1024 * 1024, context)
  const plan = JSON.parse(raw)
  const state = JSON.parse(await read(root, `${container}/${marker.id}/state.json`, 2048, context))
  if (
    plan?.version !== 1 ||
    plan.id !== marker.id ||
    plan.root !== root ||
    state?.version !== 1 ||
    state.phase !== 'prepared' ||
    state.planHash !== hash(raw)
  )
    throw Error('Offline marker publication transaction mismatch')
  await gate(context, [path, source])
  await checkedPath(root, dirname(source), context)
  await gate(context, [source])
  const original = await lstat(source)
  if (!original.isFile() || original.nlink !== 2 || identity(original) !== identity(before))
    throw Error('Offline marker publication source mismatch')
  // Inspection validates and reports this seam without repairing either name.
  if (!settle) return markerRaw
  // Persist the admission barrier before removing its other name. A crash on either
  // side leaves either this verifiable pair or the ordinary single-link marker.
  await syncDirectory(dirname(path), context)
  await gate(context, [path, source])
  const current = await lstat(path)
  const pending = await lstat(source)
  if (
    identity(current) !== identity(before) ||
    identity(pending) !== identity(before) ||
    current.nlink !== 2 ||
    pending.nlink !== 2
  )
    throw Error('Offline marker publication changed')
  await unlink(source)
  await syncDirectory(dirname(source), context)
}
async function loadTransaction(root: string, context: OperationContext, progress?: ReportProgress) {
  const interruptedPublication = await settleMarkerPublication(root, context)
  const markerRaw = interruptedPublication ?? (await read(root, maintenanceMarker, 1024, context))
  const marker = JSON.parse(markerRaw)
  if (
    marker?.version !== 1 ||
    typeof marker.id !== 'string' ||
    !uuidPattern.test(marker.id) ||
    Object.keys(marker).sort().join() !== 'id,version'
  )
    throw Error('Offline maintenance marker unavailable')
  const work = join(root, container, marker.id)
  const raw = await read(root, relativeToRoot(root, join(work, 'plan.json')), 64 * 1024 * 1024, context)
  const plan = JSON.parse(raw) as Plan
  if (!Object.hasOwn(plan, 'worktree')) plan.worktree = []
  if (!Object.hasOwn(plan, 'outcome')) plan.outcome = 'unknown'
  // Existing typed-owner transactions predate explicit operation identity fields.
  if (plan.owner && plan.operation) {
    if (!Object.hasOwn(plan.operation, 'id')) plan.operation.id = plan.owner.operation
    if (!Object.hasOwn(plan.operation, 'digest')) plan.operation.digest = plan.owner.digest
  }
  const stateRaw = await read(root, relativeToRoot(root, join(work, 'state.json')), 2048, context)
  const state = JSON.parse(stateRaw) as State
  if (
    plan.version !== 1 ||
    plan.id !== marker.id ||
    plan.root !== root ||
    !Array.isArray(plan.entries) ||
    plan.entries.length > bounds.entries ||
    !Array.isArray(plan.moves) ||
    plan.moves.length > 128 ||
    !Array.isArray(plan.worktree) ||
    plan.worktree.length > limits.changes ||
    plan.entries.some(
      (e) =>
        !validPath(e.path) ||
        !['file', 'directory'].includes(e.kind) ||
        !/^\d+:\d+$/.test(e.identity) ||
        !Number.isSafeInteger(e.size) ||
        e.size < 0 ||
        e.size > bounds.file ||
        !Number.isSafeInteger(e.mode) ||
        (e.kind === 'file' && !/^[a-f0-9]{64}$/.test(e.hash ?? '')),
    ) ||
    plan.moves.some((p) => !validPath(p) || !plan.entries.some((e) => e.path === p)) ||
    plan.worktree.some(
      (item) => !item || !validPath(item.path) || (item.state !== 'tracked' && item.state !== 'untracked'),
    ) ||
    new Set(plan.worktree.map((item) => item.path)).size !== plan.worktree.length ||
    (plan.draft !== null && (!validPath(plan.draft) || !plan.entries.some((e) => e.path === plan.draft))) ||
    new Set(plan.entries.map((e) => e.path)).size !== plan.entries.length ||
    state.version !== 1 ||
    state.planHash !== hash(raw) ||
    !['prepared', 'archived', 'quarantining', 'completed'].includes(state.phase) ||
    ![
      'manually-adopted-prior-outcome-unknown',
      'manually-recovered-not-committed-dirty',
      'manually-retired-ownerless-prepared',
      'manually-retired-locked-prepared',
      'manually-retired-retained-committed',
      'manually-retired-retained-committed-prepared',
    ].includes(state.disposition)
  )
    throw Error('Offline maintenance checkpoint unavailable')
  if (plan.owner !== null) parseLockOwner(plan.owner)
  const retained = plan.retainedCommittedOwner
  if (retained !== undefined) {
    const operation = retained?.operation
    const standalone =
      retained?.kind === 'terminal-lock-owner' || retained?.kind === 'head-observed-lock-owner'
    const prepared = retained?.kind === 'terminal-lock-owner-with-ownerless-prepared'
    const ids = standalone ? [plan.operation?.id] : [plan.operation?.id, operation?.id]
    if (
      !retained ||
      Object.keys(retained).sort().join() !== 'kind,operation,rootIdentity' ||
      ![
        'terminal-lock-owner-with-ownerless-unknown',
        'terminal-lock-owner',
        'head-observed-lock-owner',
        'terminal-lock-owner-with-ownerless-prepared',
      ].includes(retained.kind) ||
      typeof retained.rootIdentity !== 'string' ||
      !/^\d+:\d+$/.test(retained.rootIdentity) ||
      !operation ||
      Object.keys(operation).sort().join() !== 'digest,id,immutableHash,sequence,view' ||
      !uuidPattern.test(operation.id) ||
      !uuidPattern.test(operation.view) ||
      !/^[a-f0-9]{64}$/.test(operation.digest) ||
      !/^[a-f0-9]{64}$/.test(operation.immutableHash) ||
      !Number.isSafeInteger(operation.sequence) ||
      operation.sequence < 0 ||
      !retainedIdentityBinding(plan) ||
      plan.outcome !==
        (standalone ? 'retained-committed' : prepared ? 'retained-committed-prepared' : 'unknown') ||
      plan.worktree.length !== 0 ||
      !plan.owner ||
      plan.owner.operation !== operation.id ||
      plan.owner.digest !== operation.digest ||
      (standalone
        ? JSON.stringify(operation) !== JSON.stringify(plan.operation)
        : operation.id === plan.operation?.id) ||
      !plan.moves.includes(`${journal}/${operation.id}.json`) ||
      (!standalone &&
        !prepared &&
        plan.entries.filter((e) => dirname(e.path) === journal && e.path.endsWith('.json')).length !== 2) ||
      plan.entries.some(
        (e) =>
          dirname(e.path) === journal &&
          !(
            (standalone || prepared) &&
            e.kind === 'file' &&
            /^[a-f0-9-]{36}\.json$/.test(relative(journal, e.path))
          ) &&
          !ids.some((id) => e.path === `${journal}/${id}.json` || e.path === `${journal}/${id}.json.cas`),
      ) ||
      plan.moves.some((path) => /^\.memory-engine-/.test(path))
    )
      throw Error('Offline checkpoint retained terminal ownership binding unavailable')
  }
  if (
    !/^[a-f0-9]{40,64}$/.test(plan.head) ||
    !/^[a-f0-9]{64}$/.test(plan.configSemantic) ||
    !plan.operation ||
    !uuidPattern.test(plan.operation.id) ||
    !/^[a-f0-9]{64}$/.test(plan.operation.digest) ||
    !/^[a-f0-9]{64}$/.test(plan.operation.immutableHash) ||
    !Number.isSafeInteger(plan.operation.sequence) ||
    plan.operation.sequence < 0 ||
    !uuidPattern.test(plan.operation.view) ||
    (plan.draft !== `${drafts}/${plan.operation.view}.json` &&
      plan.draft !== `${overflowDrafts}/${plan.operation.view}.json`) ||
    ![
      'unknown',
      'not_committed_dirty',
      'prepared',
      'locked-prepared',
      'retained-committed',
      'retained-committed-prepared',
    ].includes(plan.outcome) ||
    (plan.outcome === 'retained-committed') !==
      (state.disposition === 'manually-retired-retained-committed') ||
    (plan.outcome === 'retained-committed' &&
      retained?.kind !== 'terminal-lock-owner' &&
      retained?.kind !== 'head-observed-lock-owner') ||
    (plan.outcome === 'retained-committed-prepared') !==
      (state.disposition === 'manually-retired-retained-committed-prepared') ||
    (plan.outcome === 'retained-committed-prepared' &&
      (retained?.kind !== 'terminal-lock-owner-with-ownerless-prepared' ||
        plan.operation.sequence !== 0 ||
        plan.worktree.length !== 0)) ||
    (plan.outcome === 'locked-prepared') !== (state.disposition === 'manually-retired-locked-prepared') ||
    (plan.owner === null && plan.outcome !== 'prepared' && plan.outcome !== 'unknown') ||
    (plan.outcome === 'prepared' && plan.owner !== null) ||
    (plan.outcome === 'prepared') !== (state.disposition === 'manually-retired-ownerless-prepared') ||
    (!retained &&
      plan.owner !== null &&
      (plan.owner.operation !== plan.operation.id || plan.owner.digest !== plan.operation.digest)) ||
    (plan.outcome === 'prepared' &&
      (plan.operation.sequence !== 0 || plan.worktree.length !== 0 || plan.moves.length !== 1)) ||
    (plan.outcome === 'locked-prepared' &&
      ((plan.operation.sequence !== 0 && plan.operation.sequence !== 1) ||
        plan.worktree.length !== 0 ||
        plan.moves.length !== 2)) ||
    (plan.owner !== null &&
    (plan.outcome === 'unknown' ||
      plan.outcome === 'locked-prepared' ||
      plan.outcome === 'retained-committed' ||
      plan.outcome === 'retained-committed-prepared')
      ? !plan.moves.includes('.lock')
      : plan.moves.includes('.lock')) ||
    (plan.outcome === 'unknown') !== (state.disposition === 'manually-adopted-prior-outcome-unknown') ||
    !plan.moves.includes(`${journal}/${plan.operation.id}.json`) ||
    new Set(plan.moves).size !== plan.moves.length ||
    plan.moves.some(
      (path) =>
        path !== '.lock' &&
        path !== `${journal}/${plan.operation.id}.json` &&
        path !== `${journal}/${plan.operation.id}.json.cas` &&
        path !== `.views/.engine-v2/staging/${plan.operation.id}` &&
        !(
          retained &&
          (path === `${journal}/${retained.operation.id}.json` ||
            path === `${journal}/${retained.operation.id}.json.cas` ||
            path === `.views/.engine-v2/staging/${retained.operation.id}`)
        ) &&
        !/^\.memory-engine-[a-f0-9-]{36}\.tmp$/.test(path),
    ) ||
    plan.entries.some(
      (e) =>
        e.path === maintenanceMarker ||
        within(e.path, relative(root, work)) ||
        e.mode < 0 ||
        e.mode > 0o777 ||
        (e.kind === 'directory' && (e.size !== 0 || e.hash !== undefined)),
    ) ||
    plan.entries.reduce((n, e) => n + e.size, 0) > bounds.bytes
  )
    throw Error('Offline checkpoint is not the narrow typed adoption contract')
  const active = await inventory(root, context, rootExclusions(plan, work), (completed) =>
    progress?.('inspecting', completed),
  )
  const workspace = await inventory(
    work,
    context,
    interruptedPublication ? ['marker-publication.json'] : [],
    (completed) => progress?.('inspecting', active.length + completed),
  )
  const digest = hash(
    JSON.stringify({
      marker: hash(markerRaw),
      plan: hash(raw),
      state: hash(stateRaw),
      active,
      workspace,
      ...(interruptedPublication ? { interruptedPublication: hash(interruptedPublication) } : {}),
    }),
  )
  const children = (path: string) => active.filter((e) => dirname(e.path) === path)
  const counts = {
    journal: children(journal).length,
    drafts: children('.views/.engine-v2/drafts').length,
    legacyViews: children('.views').filter((e) => /^[a-f0-9-]{36}\.json$/.test(relative('.views', e.path)))
      .length,
    staging: active.filter((e) => e.kind === 'file' && e.path.startsWith('.views/.engine-v2/staging/'))
      .length,
    unknownAdmission: children(journal).filter(
      (e) => e.path.endsWith('.cas') || e.path === `${journal}/${plan.operation.id}.json`,
    ).length,
  }
  return { plan, state, work, digest, counts, interruptedPublication: !!interruptedPublication }
}
async function finish(
  plan: Plan,
  state: State,
  work: string,
  engine: MemoryEngineController,
  context: OperationContext,
  progress?: ReportProgress,
) {
  const markerPath = join(plan.root, maintenanceMarker)
  await gate(context, [markerPath])
  const markerIdentity = identity(await lstat(markerPath))
  const markerRaw = await read(plan.root, maintenanceMarker, 1024, context)
  const marker = JSON.parse(markerRaw)
  if (marker?.version !== 1 || marker.id !== plan.id) throw Error('Offline marker owner mismatch')
  const save = async (phase: State['phase']) => {
    state = { ...state, phase }
    await durableJSON(join(work, 'state.json'), state, context)
  }
  await verifyActive(plan, work, context, state.phase !== 'prepared' && state.phase !== 'archived', progress)
  if (state.phase === 'prepared') {
    await inspectHolders(plan.root, engine, context)
    await archive(plan, work, context, progress)
    await verifyActive(plan, work, context, false, progress)
    await save('archived')
  } else await verifyArchive(plan, work, context, progress)
  // Kernel inspection and complete source hash recheck occur AFTER durable independent archive,
  // BEFORE the first destructive relocation. Assurance is not a sensor or a drain reference.
  await inspectHolders(plan.root, engine, context)
  await verifyActive(plan, work, context, state.phase !== 'archived', progress)
  if (state.phase !== 'completed') {
    if (plan.outcome === 'unknown' && plan.owner === null) {
      progress?.('certifying')
      await engine.request('offlineCertify', { revision: plan.head }, context)
    }
    await save('quarantining')
    await restoreWorktree(plan, context)
    await verifyActive(plan, work, context, true, progress)
    progress?.('quarantining', 0, plan.moves.length)
    for (let index = 0; index < plan.moves.length; index++) {
      const path = plan.moves[index]!
      const source = join(plan.root, path)
      const destination = join(work, 'quarantine', path)
      if (await present(destination, context)) {
        progress?.('quarantining', index + 1, plan.moves.length)
        continue // verifyActive already validated exact original identity/bytes
      }
      await makeDirectory(dirname(destination), context)
      await inspectHolders(plan.root, engine, context)
      await verifyActive(plan, work, context, true, progress)
      await gate(context, [source, destination, dirname(source), dirname(destination)])
      await rename(source, destination)
      await syncDirectory(dirname(destination), context)
      await syncDirectory(dirname(source), context)
      progress?.('quarantining', index + 1, plan.moves.length)
    }
    if (plan.draft && plan.outcome !== 'retained-committed') {
      const text = await conflictBytes(plan, work, context)
      if (!text) throw Error('Offline retained proposal unavailable')
      await gate(context, [join(plan.root, plan.draft)])
      await replacePrivate(join(plan.root, plan.draft), text, context, work)
    }
    await verifyArchive(plan, work, context, progress)
    await verifyActive(plan, work, context, true, progress)
    const status = (
      await git(plan.root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], context)
    ).length
    if (status) throw Error('Offline active tracked/index state not clean')
    const active = await inventory(plan.root, context, rootExclusions(plan, work), (completed) =>
      progress?.('verifying-active', completed, plan.entries.length),
    )
    const remainingJournal = active.filter((e) => dirname(e.path) === journal)
    await proposalPath(plan.root, active, plan.operation.view, context)
    if (!admissionAvailable(active, remainingJournal.length, plan.draft))
      throw Error('Offline adoption HOLD: active namespace capacity blocks ordinary admission')
    for (const entry of remainingJournal) {
      if (entry.kind !== 'file' || !/^[a-f0-9-]{36}\.json$/.test(relative(journal, entry.path)))
        throw Error('Offline adoption HOLD: unknown active namespace entry')
      const record = parseOperation(await read(plan.root, entry.path, operationLimit, context))
      if (!['reconciled_committed', 'not_committed_dirty'].includes(record.receipt.stage))
        throw Error('Offline adoption HOLD: unresolved active admission record')
    }
    // Use the existing owner's cold committed certification, without creating/evicting a view.
    progress?.('certifying')
    await engine.request('offlineCertify', { revision: plan.head }, context)
    await verifyActive(plan, work, context, true, progress)
    await save('completed') // durable disposition BEFORE releasing admission barrier
  }
  progress?.('completing')
  await gate(context, [markerPath])
  if (
    identity(await lstat(markerPath)) !== markerIdentity ||
    (await read(plan.root, maintenanceMarker, 1024, context)) !== markerRaw
  )
    throw Error('Offline marker changed before release')
  await gate(context, [markerPath])
  await unlink(markerPath)
  await syncDirectory(join(plan.root, '.views'), context)
  return {
    target: plan.id,
    disposition: state.disposition,
    head: plan.head,
    headUnchanged: true,
    archiveRetained: true,
    proposalsActivated: false,
    humanAcceptance: false,
  }
}
// Same strict owner/fingerprint classifier as offline adoption, without claiming that
// foreground processes are globally quiescent. Returns no corpus, paths or lock nonce.
export async function inspectPreparedPublication(root: string, context: OperationContext) {
  if (await present(join(root, maintenanceMarker), context))
    throw Error('Existing offline maintenance checkpoint requires offline-inspect/offline-resume')
  const reviewed = await review(root, context)
  if (reviewed.outcome !== 'prepared' && reviewed.outcome !== 'locked-prepared')
    throw Error(
      'Prepared retirement supports only strict ownerless-prepared or locked-prepared; use offline recovery',
    )
  return {
    target: reviewed.operation.id,
    revision: hash(JSON.stringify(reviewed)),
    priorOutcome: reviewed.outcome,
    operationDigest: reviewed.operation.digest,
    legacyEvidence: true,
    onlineEligible: false,
    reason: 'complete-capability-cohort-unproven',
    corpusReturned: false,
  } as const
}

export async function offlineMaintenance(
  engine: MemoryEngineController,
  context: OperationContext,
  request: MaintenanceRequest,
  onProgress?: ProgressObserver,
) {
  const progress = createProgressReporter(onProgress)
  const episode = await episodeRecoveryMaintenance(engine, context, request)
  if (episode) return episode
  const drafted = await draftArchiveMaintenance(engine, context, request)
  if (drafted) return drafted
  const root = engine.root
  await gate(context, [root, join(root, maintenanceMarker)])
  if (await present(join(root, maintenanceMarker), context)) {
    const tx = await loadTransaction(root, context, progress)
    if (request.action === 'offline-inspect')
      return {
        target: tx.plan.id,
        head: tx.plan.head,
        revision: tx.digest,
        phase: tx.state.phase,
        interruptedPublication: tx.interruptedPublication,
        counts: tx.counts,
        disposition: tx.state.disposition,
        next: 'explicit-reviewed-offline-resume',
        corpusReturned: false,
      }
    if (
      request.action !== 'offline-resume' ||
      request.target !== tx.plan.id ||
      request.revision !== tx.digest ||
      request.offline !== offlineAssurance
    )
      throw Error('Explicit reviewed offline checkpoint resume required')
    // Only an explicitly reviewed, write-authorized resume may repair an interrupted publication.
    await settleMarkerPublication(root, context, true)
    return await finish(tx.plan, tx.state, tx.work, engine, context, progress)
  }
  if (request.action === 'offline-resume') throw Error('Offline maintenance marker absent; no replay')
  const reviewed = await review(root, context, progress).catch((error) => {
    throw offlineResetFailure(error, 'fingerprint')
  })
  if (reviewed.outcome === 'unknown' && reviewed.owner === null) {
    progress('certifying')
    await engine.request('offlineCertify', { revision: reviewed.head }, context)
  }
  const revision = hash(JSON.stringify(reviewed))
  if (request.action === 'offline-inspect') {
    await inspectHolders(root, engine, context)
    return {
      target: reviewed.operation.id,
      revision,
      head: reviewed.head,
      rootIdentity: reviewed.entries.find((e) => e.path === '.')!.identity,
      operation: reviewed.operation,
      owner: reviewed.owner,
      ...(reviewed.retainedCommittedOwner ? { retainedCommittedOwner: reviewed.retainedCommittedOwner } : {}),
      files: reviewed.entries.length,
      bytes: reviewed.entries.reduce((n, e) => n + e.size, 0),
      artifacts: reviewed.moves,
      counts: reviewed.counts,
      remainingJournal: reviewed.counts.journal - reviewed.moves.filter((p) => dirname(p) === journal).length,
      adoptionAvailable: admissionAvailable(
        reviewed.entries,
        reviewed.counts.journal - reviewed.moves.filter((p) => dirname(p) === journal).length,
        reviewed.draft,
      ),
      archiveRequired: true,
      corpusReturned: false,
      priorOutcome: reviewed.outcome,
    }
  }
  if (
    request.action !== 'offline-adopt' ||
    request.target !== reviewed.operation.id ||
    request.revision !== revision ||
    request.offline !== offlineAssurance
  )
    throw Error('Exact reviewed offline target/fingerprint and operator assurance required')
  if (
    !admissionAvailable(
      reviewed.entries,
      reviewed.counts.journal - reviewed.moves.filter((p) => dirname(p) === journal).length,
      reviewed.draft,
    )
  )
    throw Error('Offline adoption HOLD: remaining active journal/drafts capacity blocks ordinary admission')
  await inspectHolders(root, engine, context)
  const plan: Plan = { ...reviewed, id: randomUUID() }
  const work = join(root, container, plan.id)
  await makeDirectory(work, context)
  const raw = `${JSON.stringify(plan)}\n`
  await gate(context, [join(work, 'plan.json')])
  await replacePrivate(join(work, 'plan.json'), raw, context)
  const state: State = {
    version: 1,
    phase: 'prepared',
    planHash: hash(raw),
    disposition:
      plan.outcome === 'retained-committed-prepared'
        ? 'manually-retired-retained-committed-prepared'
        : plan.outcome === 'retained-committed'
          ? 'manually-retired-retained-committed'
          : plan.outcome === 'unknown'
            ? 'manually-adopted-prior-outcome-unknown'
            : plan.outcome === 'locked-prepared'
              ? 'manually-retired-locked-prepared'
              : plan.outcome === 'prepared'
                ? 'manually-retired-ownerless-prepared'
                : 'manually-recovered-not-committed-dirty',
  }
  await durableJSON(join(work, 'state.json'), state, context)
  const path = join(root, maintenanceMarker)
  const source = join(work, 'marker-publication.json')
  await gate(context, [path, source])
  const marker = await open(
    source,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  )
  try {
    await marker.writeFile(`${JSON.stringify({ version: 1, id: plan.id })}\n`)
    await marker.sync()
  } finally {
    await marker.close()
  }
  await syncDirectory(work, context)
  await gate(context, [source, path])
  await link(source, path) // exclusive: never replace another transaction's barrier
  await settleMarkerPublication(root, context, true)
  for (const path of [maintenanceMarker, relative(root, work)])
    await git(root, ['check-ignore', '--quiet', '--', path], context)
  return await finish(plan, state, work, engine, context, progress)
}
