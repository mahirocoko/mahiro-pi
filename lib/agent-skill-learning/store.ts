import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { assertSafeContainer } from '../feature-data.ts'

export const specialistRoles = ['implementer', 'verifier'] as const
export const roles = ['implementer', 'verifier', 'main'] as const
export type Role = (typeof roles)[number]
export const isRole = (value: unknown): value is Role => roles.some((role) => value === role)
export const isSpecialistRole = (value: unknown): value is (typeof specialistRoles)[number] =>
  specialistRoles.some((role) => value === role)

export const learningModes = ['off', 'ask', 'verify-auto', 'automatic'] as const
export type SkillLearningMode = (typeof learningModes)[number]
export const isLearningMode = (value: unknown): value is SkillLearningMode =>
  learningModes.some((mode) => mode === value)

export type SkillOperation = 'create' | 'update' | 'extend'
export const isSkillOperation = (value: unknown): value is SkillOperation =>
  value === 'create' || value === 'update' || value === 'extend'

export const maxSkills = 32
export const maxEntries = 64
export const maxChanges = 256
export const maxFile = 65_536
export const maxDraft = 4_800
export const maxProjects = 32
export const maxDismissedSignals = 128

const slugPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const hashPattern = /^[a-f0-9]{64}$/
const signalIdPattern = /^[a-f0-9]{16}$/
const storeKeyPattern = /^projects\/[a-f0-9]{16}$/
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

interface IRevision {
  ref: string
  description: string
  roles: Role[]
  operation?: SkillOperation
  updatedAt?: string
}
interface IDeprecated {
  ref: string
  reason: string
  at: string
}
interface IEntry {
  slug: string
  active: IRevision | null
  previous: IRevision | null
  deprecated?: IDeprecated | null
}
interface ICatalog {
  entries: IEntry[]
  changes: string[]
}

export interface ProfileSkillDefaults {
  enabled: boolean
  mode: SkillLearningMode
}

export interface ScopeEntry {
  project: string
  enabled: true
  mode: SkillLearningMode
  store: 'legacy' | `projects/${string}`
  catalogRoot: string
  source: 'project' | 'profile'
}

interface StoredScopeRecord {
  enabled: boolean
  mode: SkillLearningMode
  store: 'legacy' | `projects/${string}`
}

interface NormalizedScope {
  defaults: ProfileSkillDefaults
  projects: Map<string, StoredScopeRecord>
}

export interface SkillLoadRecord {
  count: number
  lastLoadedAt: string
  lastRole: Role
  lastRef?: string
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const slug = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 48 && slugPattern.test(value)
const hash = (value: unknown): value is string => typeof value === 'string' && hashPattern.test(value)
const description = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 240 && !/[\x00-\x1f\x7f]/.test(value)
const isoDate = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value))

const validRevision = (value: unknown): value is IRevision | null =>
  value === null ||
  (record(value) &&
    hash(value.ref) &&
    description(value.description) &&
    Array.isArray(value.roles) &&
    value.roles.length > 0 &&
    value.roles.length <= roles.length &&
    value.roles.every(isRole) &&
    new Set(value.roles).size === value.roles.length &&
    (value.operation === undefined || isSkillOperation(value.operation)) &&
    (value.updatedAt === undefined || isoDate(value.updatedAt)))

const validDeprecated = (value: unknown): value is IDeprecated | null | undefined =>
  value === undefined ||
  value === null ||
  (record(value) && hash(value.ref) && description(value.reason) && isoDate(value.at))

const validEntry = (value: unknown): value is IEntry =>
  record(value) &&
  slug(value.slug) &&
  validRevision(value.active) &&
  validRevision(value.previous) &&
  validDeprecated(value.deprecated)

const privateDirectory = (path: string) => {
  assertSafeContainer(path)
  const info = lstatSync(path)
  if ((info.mode & 0o777) !== 0o700 || info.uid !== process.getuid?.()) throw Error('Unsafe skill store')
}
const ownFile = (path: string) => {
  const info = lstatSync(path)
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1 ||
    (info.mode & 0o777) !== 0o600 ||
    info.uid !== process.getuid?.() ||
    info.size > maxFile
  )
    throw Error('Unsafe skill store file')
  return readFileSync(path, 'utf8')
}
const json = (path: string): unknown => JSON.parse(ownFile(path))
const ensureDir = (path: string) => {
  try {
    mkdirSync(path, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  privateDirectory(path)
}
const replace = (path: string, content: string, authorized?: (paths: string[]) => boolean) => {
  const temp = `${path}.${randomUUID()}.tmp`
  if (authorized && !authorized([path, temp])) throw Error('Skill staging path is not authorized')
  writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
  try {
    renameSync(temp, path)
  } finally {
    if (existsSync(temp)) unlinkSync(temp)
  }
}

const ownRepoFileText = (path: string) => {
  const info = lstatSync(path)
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.size > 4096 ||
    (process.getuid && info.uid !== process.getuid() && info.uid !== 0)
  )
    return undefined
  return readFileSync(path, 'utf8')
}

/**
 * Resolve a directory or linked Git worktree path to its canonical main Git
 * checkout root without spawning `git`, rejecting symlinks or malformed refs.
 */
export function resolveCanonicalGitRoot(cwd: string): string | undefined {
  try {
    const realCwd = realpathSync(cwd)
    assertSafeContainer(realCwd)
    const dotGit = join(realCwd, '.git')
    const info = lstatSync(dotGit)
    if (info.isSymbolicLink()) return undefined
    if (info.isDirectory()) {
      assertSafeContainer(dotGit)
      return realCwd
    }
    if (!info.isFile()) return undefined
    const gitText = ownRepoFileText(dotGit)
    if (!gitText) return undefined
    const trimmed = gitText.trim()
    if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return undefined
    const match = /^gitdir:[ \t]+(\S.*)$/u.exec(trimmed)
    if (!match) return undefined
    const rawGitDir = resolve(realCwd, match[1].trim())
    const gitDirStat = lstatSync(rawGitDir)
    if (gitDirStat.isSymbolicLink() || !gitDirStat.isDirectory()) return undefined
    const gitDir = realpathSync(rawGitDir)
    assertSafeContainer(gitDir)
    if (basename(dirname(gitDir)) !== 'worktrees') return undefined
    const commonRel = ownRepoFileText(join(gitDir, 'commondir'))?.trim()
    if (!commonRel || /[\x00-\x1f\x7f]/.test(commonRel)) return undefined
    const rawCommon = resolve(gitDir, commonRel)
    const commonStat = lstatSync(rawCommon)
    if (commonStat.isSymbolicLink() || !commonStat.isDirectory()) return undefined
    const commonGitDir = realpathSync(rawCommon)
    assertSafeContainer(commonGitDir)
    if (basename(commonGitDir) !== '.git') return undefined
    if (realpathSync(dirname(dirname(gitDir))) !== commonGitDir) return undefined
    const mainRoot = realpathSync(dirname(commonGitDir))
    assertSafeContainer(mainRoot)
    const mainDotGit = join(mainRoot, '.git')
    const mainDotGitStat = lstatSync(mainDotGit)
    if (mainDotGitStat.isSymbolicLink() || !mainDotGitStat.isDirectory()) return undefined
    if (realpathSync(mainDotGit) !== commonGitDir) return undefined
    return mainRoot
  } catch {
    return undefined
  }
}

const isValidStoreKey = (value: unknown): value is 'legacy' | `projects/${string}` =>
  value === 'legacy' || (typeof value === 'string' && storeKeyPattern.test(value))

const defaultProfileDefaults = (): ProfileSkillDefaults => ({ enabled: false, mode: 'ask' })

function projectStoreKey(project: string): `projects/${string}` {
  return `projects/${digest(project).slice(0, 16)}`
}

function assertPrivateOrAbsent(path: string) {
  try {
    lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      assertSafeContainer(path)
      return
    }
    throw error
  }
  privateDirectory(path)
}

function normalizeScope(value: unknown): NormalizedScope | undefined {
  if (!record(value)) return undefined
  if (value.version === 1) {
    if (typeof value.project !== 'string' || typeof value.enabled !== 'boolean') return undefined
    const projects = new Map<string, StoredScopeRecord>()
    projects.set(value.project, { enabled: value.enabled, mode: 'ask', store: 'legacy' })
    return { defaults: defaultProfileDefaults(), projects }
  }
  if (value.version !== 2 || !record(value.projects)) return undefined
  let defaults = defaultProfileDefaults()
  if (value.defaults !== undefined) {
    if (
      !record(value.defaults) ||
      typeof value.defaults.enabled !== 'boolean' ||
      !isLearningMode(value.defaults.mode)
    )
      return undefined
    defaults = { enabled: value.defaults.enabled, mode: value.defaults.mode }
  }
  const entries = Object.entries(value.projects)
  if (entries.length > maxProjects) return undefined
  const projects = new Map<string, StoredScopeRecord>()
  const usedStores = new Set<string>()
  for (const [project, raw] of entries) {
    if (
      !record(raw) ||
      typeof raw.enabled !== 'boolean' ||
      !isLearningMode(raw.mode) ||
      !isValidStoreKey(raw.store) ||
      usedStores.has(raw.store)
    )
      return undefined
    usedStores.add(raw.store)
    projects.set(project, { enabled: raw.enabled, mode: raw.mode, store: raw.store })
  }
  return { defaults, projects }
}

function serializeScope(scope: NormalizedScope): string {
  return `${JSON.stringify({
    version: 2,
    defaults: scope.defaults,
    projects: Object.fromEntries(scope.projects),
  })}\n`
}

function resolveCatalogRoot(root: string, store: 'legacy' | `projects/${string}`): string {
  return store === 'legacy' ? root : join(root, store)
}

export const learningRoot = (profile: string) => join(profile, 'preferences', 'agent-skill-learning')

/**
 * Read profile-wide skill-learning defaults (`{ enabled, mode }`) without creating files.
 */
export function readProfileDefaults(root: string): ProfileSkillDefaults {
  try {
    if (!existsSync(root)) return defaultProfileDefaults()
    privateDirectory(root)
    const config = join(root, 'scope.json')
    if (!existsSync(config)) return defaultProfileDefaults()
    return normalizeScope(json(config))?.defaults ?? defaultProfileDefaults()
  } catch {
    return defaultProfileDefaults()
  }
}

/**
 * Look up the active project skill-learning enrollment record for `cwd`
 * (matching canonical roots and linked Git worktrees, falling back to
 * profile-wide defaults when enabled without creating directories on read).
 */
export function readScopeEntry(root: string, cwd: string): ScopeEntry | undefined {
  try {
    privateDirectory(root)
    const canonical = resolveCanonicalGitRoot(cwd)
    if (!canonical) return undefined
    const scope = normalizeScope(json(join(root, 'scope.json')))
    if (!scope) return undefined
    const explicit = scope.projects.get(canonical)
    if (explicit) {
      if (explicit.enabled !== true) return undefined
      const catalogRoot = resolveCatalogRoot(root, explicit.store)
      if (catalogRoot !== root) {
        assertPrivateOrAbsent(join(root, 'projects'))
        assertPrivateOrAbsent(catalogRoot)
      }
      return {
        project: canonical,
        enabled: true,
        mode: explicit.mode,
        store: explicit.store,
        catalogRoot,
        source: 'project',
      }
    }
    if (!scope.defaults.enabled) return undefined
    const store = projectStoreKey(canonical)
    const catalogRoot = resolveCatalogRoot(root, store)
    assertPrivateOrAbsent(join(root, 'projects'))
    assertPrivateOrAbsent(catalogRoot)
    return {
      project: canonical,
      enabled: true,
      mode: scope.defaults.mode,
      store,
      catalogRoot,
      source: 'profile',
    }
  } catch {
    return undefined
  }
}

export function readScope(root: string, cwd: string): string | undefined {
  return readScopeEntry(root, cwd)?.project
}

function updateScopeDefaults(
  root: string,
  defaults: { enabled: boolean; mode?: SkillLearningMode },
  authorized?: (paths: string[]) => boolean,
): ProfileSkillDefaults {
  if (typeof defaults.enabled !== 'boolean') throw Error('Invalid profile skill learning setting')
  if (defaults.mode !== undefined && !isLearningMode(defaults.mode))
    throw Error('Invalid skill learning mode')
  const config = join(root, 'scope.json')
  const lock = join(root, 'publishing')
  const preferences = dirname(root)
  if (authorized) {
    const parentPaths = !existsSync(preferences)
      ? [dirname(preferences), preferences, root]
      : !existsSync(root)
        ? [preferences, root]
        : [root]
    if (!authorized([...parentPaths, lock, config])) throw Error('Skill scope is no longer authorized')
  }
  if (!existsSync(preferences)) ensureDir(preferences)
  else assertSafeContainer(preferences)
  ensureDir(root)
  mkdirSync(lock, { mode: 0o700 })
  try {
    const current: NormalizedScope = existsSync(config)
      ? (normalizeScope(json(config)) ??
        (() => {
          throw Error('Invalid skill scope record')
        })())
      : { defaults: defaultProfileDefaults(), projects: new Map() }
    const nextDefaults: ProfileSkillDefaults = {
      enabled: defaults.enabled,
      mode: defaults.mode ?? current.defaults.mode,
    }
    replace(config, serializeScope({ defaults: nextDefaults, projects: current.projects }), authorized)
    return nextDefaults
  } finally {
    rmdirSync(lock)
  }
}

/**
 * Configure profile-wide default skill learning (`enabled` + optional default `mode`)
 * for CLI/setup callers while preserving per-project overrides and `'legacy'` storage.
 */
export function configureProfileDefaults(
  profile: string,
  defaults: { enabled: boolean; mode?: SkillLearningMode },
): ProfileSkillDefaults {
  assertSafeContainer(profile)
  if (realpathSync(profile) !== profile || !existsSync(profile))
    throw Error('A canonical existing profile is required')
  return updateScopeDefaults(learningRoot(profile), defaults)
}

/**
 * Runtime-authorized update of profile-wide default skill learning inside `<root>/scope.json`.
 */
export function configureProfileDefaultsAtRoot(
  root: string,
  defaults: { enabled: boolean; mode?: SkillLearningMode },
  authorized: (paths: string[]) => boolean,
): ProfileSkillDefaults {
  assertSafeContainer(root)
  return updateScopeDefaults(root, defaults, authorized)
}

/**
 * Enroll, enable, or opt out a canonical Git project root in `scope.json`.
 * Preserves existing v1/v2 enrollments and profile-wide defaults up to `maxProjects`.
 */
export function configureScope(profile: string, project: string, enabled: boolean, mode?: SkillLearningMode) {
  assertSafeContainer(profile)
  assertSafeContainer(project)
  if (
    realpathSync(profile) !== profile ||
    realpathSync(project) !== project ||
    !existsSync(join(project, '.git')) ||
    lstatSync(join(project, '.git')).isSymbolicLink() ||
    !lstatSync(join(project, '.git')).isDirectory()
  )
    throw Error('A canonical Git project root and existing profile are required')
  if (mode !== undefined && !isLearningMode(mode)) throw Error('Invalid skill learning mode')
  const preferences = join(profile, 'preferences')
  if (!existsSync(preferences)) ensureDir(preferences)
  else assertSafeContainer(preferences)
  const root = learningRoot(profile)
  if (!enabled && !existsSync(root)) return
  ensureDir(root)
  const lock = join(root, 'publishing')
  mkdirSync(lock, { mode: 0o700 })
  try {
    const config = join(root, 'scope.json')
    const scope: NormalizedScope = existsSync(config)
      ? (normalizeScope(json(config)) ??
        (() => {
          throw Error('Invalid skill scope record')
        })())
      : { defaults: defaultProfileDefaults(), projects: new Map<string, StoredScopeRecord>() }
    if (!enabled && !existsSync(config) && !scope.defaults.enabled) return
    const existing = scope.projects.get(project)
    if (!existing && scope.projects.size >= maxProjects)
      throw Error('Skill learning project capacity reached')
    const candidateHashStore = projectStoreKey(project)
    const store: 'legacy' | `projects/${string}` =
      existing?.store ??
      (enabled &&
      scope.projects.size === 0 &&
      !scope.defaults.enabled &&
      !existsSync(resolveCatalogRoot(root, candidateHashStore))
        ? 'legacy'
        : candidateHashStore)
    const nextMode: SkillLearningMode = mode ?? existing?.mode ?? scope.defaults.mode
    if (enabled && store !== 'legacy') {
      ensureDir(join(root, 'projects'))
      ensureDir(resolveCatalogRoot(root, store))
    }
    scope.projects.set(project, { enabled, mode: nextMode, store })
    replace(config, serializeScope(scope))
  } finally {
    rmdirSync(lock)
  }
}

/**
 * Update the learning mode (`off`, `ask`, `verify-auto`) of an enabled project
 * (explicitly enrolled or active via profile-wide defaults) under the scope lock.
 */
export function configureProjectMode(
  root: string,
  project: string,
  mode: SkillLearningMode,
  authorized?: (paths: string[]) => boolean,
): SkillLearningMode {
  if (!isLearningMode(mode)) throw Error('Invalid skill learning mode')
  privateDirectory(root)
  const config = join(root, 'scope.json')
  const lock = join(root, 'publishing')
  if (authorized && !authorized([root, lock, config])) throw Error('Skill scope is no longer authorized')
  mkdirSync(lock, { mode: 0o700 })
  try {
    const scope = normalizeScope(json(config))
    if (!scope) throw Error('Invalid skill scope record')
    const existing = scope.projects.get(project)
    if (existing) {
      if (!existing.enabled) throw Error('Project is not enabled for skill learning')
      scope.projects.set(project, { ...existing, mode })
    } else if (scope.defaults.enabled) {
      if (scope.projects.size >= maxProjects) throw Error('Skill learning project capacity reached')
      scope.projects.set(project, { enabled: true, mode, store: projectStoreKey(project) })
    } else {
      throw Error('Project is not enabled for skill learning')
    }
    replace(config, serializeScope(scope), authorized)
    return mode
  } finally {
    rmdirSync(lock)
  }
}

function readCatalog(catalogRoot: string): ICatalog {
  if (!existsSync(catalogRoot)) {
    assertPrivateOrAbsent(catalogRoot)
    return { entries: [], changes: [] }
  }
  privateDirectory(catalogRoot)
  const file = join(catalogRoot, 'catalog.json')
  if (!existsSync(file)) return { entries: [], changes: [] }
  const value = json(file)
  if (
    !record(value) ||
    value.version !== 1 ||
    !Array.isArray(value.entries) ||
    value.entries.length > maxEntries ||
    !value.entries.every(validEntry) ||
    new Set(value.entries.map((entry) => entry.slug)).size !== value.entries.length ||
    !Array.isArray(value.changes) ||
    value.changes.length > maxChanges ||
    !value.changes.every(hash)
  )
    throw Error('Invalid skill catalog')
  const activeCount = value.entries.filter((entry) => entry.active !== null).length
  if (activeCount > maxSkills) throw Error('Invalid skill catalog')
  return { entries: value.entries, changes: value.changes }
}

const revisionPath = (catalogRoot: string, name: string, ref: string) =>
  join(catalogRoot, 'revisions', ref, `mh-learned-${name}`, 'SKILL.md')

function assertRevision(catalogRoot: string, name: string, ref: string) {
  const path = revisionPath(catalogRoot, name, ref)
  privateDirectory(join(catalogRoot, 'revisions'))
  privateDirectory(join(catalogRoot, 'revisions', ref))
  privateDirectory(join(catalogRoot, 'revisions', ref, `mh-learned-${name}`))
  const markdown = ownFile(path)
  if (digest(markdown) !== ref) throw Error('Skill content no longer matches the selected revision')
  return { path, markdown }
}

/**
 * Extract the Markdown instructions body beneath YAML frontmatter.
 */
export function extractMarkdownBody(markdown: string): string {
  const lines = markdown.split('\n')
  if (lines[0]?.trim() !== '---') return markdown.trim()
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
  if (end < 0) return markdown.trim()
  return lines
    .slice(end + 1)
    .join('\n')
    .trim()
}

// Copy a proper excerpt on line boundaries; never turn an extraction into a
// rewrite or move. The separately reviewed source revision is a later action.
export function isSkillExcerpt(body: string, instructions: string) {
  const excerpt = instructions.trim()
  return !!excerpt && excerpt !== body && `\n${body}\n`.includes(`\n${excerpt}\n`)
}

const keepsCount = (prev: number, next: number, share: number, floor: number) =>
  prev - next <= Math.max(prev * share, floor)

const nonAsciiLetters = (text: string) => text.match(/(?![A-Za-z])\p{L}/gu)?.length ?? 0

/**
 * Guard revisions against silently truncating existing rules or non-ASCII text
 * (e.g. Thai instructions), adapted from OpenBot's `revisionKeepsSkill`.
 */
export function revisionKeepsSkill(
  before: string,
  after: string,
  operation: 'update' | 'extend' = 'update',
): boolean {
  const prev = before.trim()
  const next = after.trim()
  if (operation === 'extend') {
    return (
      keepsCount(prev.length, next.length, 0.05, 40) &&
      keepsCount(nonAsciiLetters(prev), nonAsciiLetters(next), 0.1, 10)
    )
  }
  return (
    keepsCount(prev.length, next.length, 0.25, 200) &&
    keepsCount(nonAsciiLetters(prev), nonAsciiLetters(next), 0.25, 10)
  )
}

export function readActiveSkills(
  catalogRoot: string,
  role?: Role,
  allowed?: (name: string, path: string) => boolean,
) {
  return readCatalog(catalogRoot).entries.flatMap(({ slug: name, active }) => {
    if (!active || (role && !active.roles.includes(role))) return []
    if (allowed && !allowed(name, revisionPath(catalogRoot, name, active.ref))) return []
    return [{ slug: name, ...active, ...assertRevision(catalogRoot, name, active.ref) }]
  })
}

export function describeSkills(
  catalogRoot: string,
  role?: Role,
  allowed?: (name: string, path: string) => boolean,
) {
  return readActiveSkills(catalogRoot, role, allowed).map(({ markdown: _markdown, ...skill }) => skill)
}

export function activeSelectionKey(
  skills: ReadonlyArray<{ slug: string; ref: string; roles: readonly Role[] }>,
) {
  return digest(JSON.stringify(skills.map(({ slug, ref, roles }) => [slug, ref, roles]).sort()))
}

export interface ISkillChange {
  slug: string
  expected: string | null
  expectedSelection?: string
  extractionFrom?: { slug: string; ref: string }
  evidence: string
  targets?: Role[] | 'active'
  description?: string
  instructions?: string
  operation?: SkillOperation
  allowShrink?: boolean
  deprecateReason?: string
}

function ensureCatalogDir(
  catalogRoot: string,
  authorized: (paths: string[], operation?: 'read' | 'write') => boolean,
) {
  if (!existsSync(catalogRoot)) {
    const parent = dirname(catalogRoot)
    if (basename(parent) === 'projects' && !existsSync(parent)) {
      if (!authorized([dirname(parent), parent, catalogRoot], 'write'))
        throw Error('Skill scope is no longer authorized')
      ensureDir(parent)
    } else if (!authorized([parent, catalogRoot], 'write')) {
      throw Error('Skill scope is no longer authorized')
    }
    ensureDir(catalogRoot)
  }
  privateDirectory(catalogRoot)
}

/**
 * Atomically apply an evidence-bound skill mutation (`create`, `update`, `extend`,
 * `deprecate`, or `rollback`) to a project's isolated catalog directory.
 */
export function changeSkill(
  catalogRoot: string,
  change: ISkillChange,
  authorized: (paths: string[], operation?: 'read' | 'write') => boolean,
) {
  if (!slug(change.slug) || (change.expected !== null && !hash(change.expected)) || !hash(change.evidence))
    throw Error('Invalid skill selector')
  ensureCatalogDir(catalogRoot, authorized)
  const lock = join(catalogRoot, 'publishing')
  const file = join(catalogRoot, 'catalog.json')
  if (!authorized([catalogRoot, lock, file])) throw Error('Skill scope is no longer authorized')
  mkdirSync(lock, { mode: 0o700 })
  try {
    const catalog = readCatalog(catalogRoot)
    if (
      change.expectedSelection !== undefined &&
      activeSelectionKey(
        catalog.entries.flatMap(({ slug, active }) => (active ? [{ slug, ...active }] : [])),
      ) !== change.expectedSelection
    )
      throw Error('Active skill catalogue changed; discard the automatic proposal')
    const entry = catalog.entries.find((item) => item.slug === change.slug)
    if (change.extractionFrom) {
      const origin = change.extractionFrom
      const active = catalog.entries.find((item) => item.slug === origin.slug)?.active
      const reviewedRoles = change.targets
      // The split's reviewed recipients are exactly the source's role set, not part of its content hash.
      if (
        entry ||
        change.expected !== null ||
        change.operation !== 'create' ||
        !slug(origin.slug) ||
        !hash(origin.ref) ||
        active?.ref !== origin.ref ||
        !Array.isArray(reviewedRoles) ||
        active.roles.length !== reviewedRoles.length ||
        !active.roles.every((role) => reviewedRoles.includes(role))
      )
        throw Error('Extraction source or destination changed; read status first')
      const originPath = revisionPath(catalogRoot, origin.slug, origin.ref)
      if (!authorized([originPath], 'read')) throw Error('Extraction source is not authorized')
      const body = extractMarkdownBody(assertRevision(catalogRoot, origin.slug, origin.ref).markdown)
      if (!isSkillExcerpt(body, change.instructions ?? ''))
        throw Error('Extraction must preserve an exact section of the source skill')
    }
    if (catalog.changes.includes(change.evidence)) throw Error('This evidence was already used')
    if (catalog.changes.length >= maxChanges) throw Error('Skill pilot capacity reached')
    let next: IEntry
    if (change.instructions === undefined && change.deprecateReason !== undefined) {
      if (!entry?.active) throw Error('No active skill to deprecate')
      if (entry.active.ref !== change.expected) throw Error('Skill revision changed; read status first')
      if (!description(change.deprecateReason))
        throw Error('Deprecation reason must be bounded plain text without control characters')
      next = {
        slug: change.slug,
        active: null,
        previous: entry.active,
        deprecated: {
          ref: entry.active.ref,
          reason: change.deprecateReason.trim(),
          at: new Date().toISOString(),
        },
      }
    } else if (change.instructions === undefined) {
      if (entry?.active) {
        if (entry.active.ref !== change.expected) throw Error('Skill revision changed; read status first')
        if (entry.previous) {
          if (!authorized([revisionPath(catalogRoot, change.slug, entry.previous.ref)], 'read'))
            throw Error('Previous revision is not authorized')
          assertRevision(catalogRoot, change.slug, entry.previous.ref)
        }
        next = { slug: change.slug, active: entry.previous, previous: null, deprecated: null }
      } else if (
        entry?.deprecated &&
        entry.previous &&
        (change.expected === null || change.expected === entry.deprecated.ref)
      ) {
        const activeCount = catalog.entries.filter((item) => item.active !== null).length
        if (activeCount >= maxSkills) throw Error('Project skill capacity reached')
        if (!authorized([revisionPath(catalogRoot, change.slug, entry.previous.ref)], 'read'))
          throw Error('Previous revision is not authorized')
        assertRevision(catalogRoot, change.slug, entry.previous.ref)
        next = { slug: change.slug, active: entry.previous, previous: null, deprecated: null }
      } else {
        throw Error('No active skill to roll back')
      }
    } else {
      if ((entry?.active?.ref ?? null) !== change.expected)
        throw Error('Skill revision changed; read status first')
      if (change.expectedSelection !== undefined && change.operation === 'create' && entry)
        throw Error('Automatic learning cannot replace retained skill history')
      const activeCount = catalog.entries.filter((item) => item.active !== null).length
      if (!entry?.active && activeCount >= maxSkills) throw Error('Project skill capacity reached')
      if (!entry && catalog.entries.length >= maxEntries)
        throw Error('Project skill catalog entries limit reached')
      // Recipient membership is not part of the content hash. Preserve it under the same lock as CAS.
      const targets = change.targets === 'active' ? entry?.active?.roles : change.targets
      const body = change.instructions.trim()
      if (
        !description(change.description) ||
        !body ||
        body.length > maxDraft ||
        !Array.isArray(targets) ||
        !targets.length ||
        targets.length > roles.length ||
        !targets.every(isRole) ||
        new Set(targets).size !== targets.length ||
        (entry?.active && !entry.active.roles.every((item) => targets.includes(item))) ||
        /[\x00-\x08\x0b-\x1f\x7f]|```|<\/?(?:script|system|instructions)\b|https?:\/\/|(?:^|\s)(?:~\/|\/(?:Users|home|var|private|etc)\/)|-----BEGIN |\b(?:sk-(?:proj-)?[a-z\d_-]{16,}|gh[pousr]_[a-z\d]{20,})\b/i.test(
          `${change.description}\n${body}`,
        )
      )
        throw Error('Skill must be bounded, project-safe Markdown for eligible roles')
      const operation: SkillOperation = change.operation ?? (entry?.active ? 'update' : 'create')
      if (entry?.active && !change.allowShrink) {
        const prevPath = revisionPath(catalogRoot, change.slug, entry.active.ref)
        if (!authorized([prevPath], 'read')) throw Error('Active skill revision is not authorized')
        const prevBody = extractMarkdownBody(
          assertRevision(catalogRoot, change.slug, entry.active.ref).markdown,
        )
        if (!revisionKeepsSkill(prevBody, body, operation === 'extend' ? 'extend' : 'update')) {
          throw Error(
            'Skill revision drops too much existing content or non-ASCII text; preserve existing rules or set allowShrink',
          )
        }
      }
      const name = `mh-learned-${change.slug}`
      const content = `---\nname: ${name}\ndescription: ${JSON.stringify(change.description)}\n---\n\n${body}\n`
      const ref = digest(content)
      if (
        entry?.active?.ref === ref &&
        roles.every((role) => entry.active?.roles.includes(role) === targets.includes(role))
      )
        throw Error('Skill is unchanged')
      const path = revisionPath(catalogRoot, change.slug, ref)
      const directories = [
        join(catalogRoot, 'revisions'),
        join(catalogRoot, 'revisions', ref),
        join(catalogRoot, 'revisions', ref, name),
      ]
      if (!authorized([...directories, path])) throw Error('Skill scope is no longer authorized')
      for (const directory of directories) ensureDir(directory)
      if (existsSync(path)) {
        if (ownFile(path) !== content) throw Error('Existing skill revision changed')
      } else replace(path, content, authorized)
      next = {
        slug: change.slug,
        active: {
          ref,
          description: change.description,
          roles: targets,
          operation,
          updatedAt: new Date().toISOString(),
        },
        previous: entry?.active ?? null,
        deprecated: null,
      }
    }
    const entries = [...catalog.entries.filter((item) => item !== entry), next]
    const changes = [...catalog.changes, change.evidence]
    replace(file, `${JSON.stringify({ version: 1, entries, changes })}\n`, authorized)
    return {
      slug: next.slug,
      revision: next.active?.ref ?? null,
      roles: next.active?.roles ?? [],
    }
  } finally {
    rmdirSync(lock)
  }
}

/**
 * Read read-only learned skill usage telemetry (`telemetry.json`) without creating files.
 */
export function readSkillTelemetry(catalogRoot: string): Record<string, SkillLoadRecord> {
  try {
    if (!existsSync(catalogRoot)) return {}
    privateDirectory(catalogRoot)
    const file = join(catalogRoot, 'telemetry.json')
    if (!existsSync(file)) return {}
    const parsed = json(file)
    if (!record(parsed) || parsed.version !== 1 || !record(parsed.skills)) return {}
    const out: Record<string, SkillLoadRecord> = {}
    for (const [name, raw] of Object.entries(parsed.skills)) {
      if (
        !slug(name) ||
        !record(raw) ||
        typeof raw.count !== 'number' ||
        !Number.isSafeInteger(raw.count) ||
        raw.count < 0 ||
        !isoDate(raw.lastLoadedAt) ||
        !isRole(raw.lastRole) ||
        (raw.lastRef !== undefined && !hash(raw.lastRef))
      )
        continue
      out[name] = {
        count: raw.count,
        lastLoadedAt: raw.lastLoadedAt,
        lastRole: raw.lastRole,
        ...(raw.lastRef ? { lastRef: raw.lastRef } : {}),
      }
    }
    return out
  } catch {
    return {}
  }
}

/**
 * Best-effort persistence of observed learned-skill loads when write permission
 * is authorized for `<catalogRoot>/telemetry.json`. Never widens read-only child scopes.
 */
export function recordSkillLoad(
  catalogRoot: string,
  load: { slug: string; role: Role; ref?: string },
  authorized: (paths: string[], operation?: 'read' | 'write') => boolean,
): boolean {
  if (!slug(load.slug) || !isRole(load.role) || (load.ref !== undefined && !hash(load.ref))) return false
  try {
    ensureCatalogDir(catalogRoot, authorized)
    const lock = join(catalogRoot, 'telemetry.lock')
    const file = join(catalogRoot, 'telemetry.json')
    if (!authorized([catalogRoot, lock, file], 'write')) return false
    mkdirSync(lock, { mode: 0o700 })
    try {
      const current = readSkillTelemetry(catalogRoot)
      if (!current[load.slug] && Object.keys(current).length >= maxEntries) return false
      const prev = current[load.slug]
      current[load.slug] = {
        count: Math.min(Number.MAX_SAFE_INTEGER, (prev?.count ?? 0) + 1),
        lastLoadedAt: new Date().toISOString(),
        lastRole: load.role,
        ...(load.ref ? { lastRef: load.ref } : prev?.lastRef ? { lastRef: prev.lastRef } : {}),
      }
      replace(file, `${JSON.stringify({ version: 1, skills: current })}\n`, (paths) =>
        authorized(paths, 'write'),
      )
      return true
    } finally {
      if (existsSync(lock)) rmdirSync(lock)
    }
  } catch {
    return false
  }
}

/**
 * Read persisted 16-hex signal IDs that have already been dismissed or published.
 */
export function readDismissedSignals(catalogRoot: string): string[] {
  try {
    if (!existsSync(catalogRoot)) return []
    privateDirectory(catalogRoot)
    const file = join(catalogRoot, 'dismissed-signals.json')
    if (!existsSync(file)) return []
    const parsed = json(file)
    if (!record(parsed) || parsed.version !== 1 || !Array.isArray(parsed.ids)) return []
    return parsed.ids
      .filter((id): id is string => typeof id === 'string' && signalIdPattern.test(id))
      .slice(-maxDismissedSignals)
  } catch {
    return []
  }
}

/**
 * Persist a dismissed or published signal ID under `<catalogRoot>/dismissed-signals.json`.
 */
export function recordDismissedSignal(
  catalogRoot: string,
  id: string,
  authorized: (paths: string[], operation?: 'read' | 'write') => boolean,
) {
  if (!signalIdPattern.test(id)) throw Error('Invalid signal identifier')
  ensureCatalogDir(catalogRoot, authorized)
  const file = join(catalogRoot, 'dismissed-signals.json')
  if (!authorized([catalogRoot, file], 'write')) throw Error('Skill scope is no longer authorized')
  const existing = readDismissedSignals(catalogRoot).filter((item) => item !== id)
  existing.push(id)
  const bounded = existing.slice(-maxDismissedSignals)
  replace(file, `${JSON.stringify({ version: 1, ids: bounded })}\n`, (paths) => authorized(paths, 'write'))
}

export const skillEvidenceKey = (agent: string, verifier: string) => digest(JSON.stringify([agent, verifier]))
