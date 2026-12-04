/**
 * Compact, cache-friendly, secret-safe workspace orientation snapshot for mahiro-fast.
 * Adapted in clean TypeScript from INK-Q/agy-fast (MIT).
 */

import { execFile } from 'node:child_process'
import { readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { PermissionsService } from '@gotgenes/pi-permission-system'
import { isSecretPath } from '../guards/secret-paths.mjs'
import { DEFAULT_SNAPSHOT_MAX_BYTES, fitSectionsToByteBudget } from './budget.ts'
import type { IFastApprovalLedger } from './security.ts'
import { isSnapshotPathAllowed, isWithinBase, readVerifiedTextFile } from './security.ts'

const execFileAsync = promisify(execFile)

const DEFAULT_SNAPSHOT_TIMEOUT_MS = 1_200
const MAX_TOP_LEVEL_ENTRIES = 20
const MAX_CHILD_ENTRIES = 8
const MAX_STATUS_PATHS = 12
const MAX_SCRIPTS = 12

const IGNORED_TREE_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '.next',
  '.nuxt',
  '.turbo',
  '.vite',
  '.cache',
  '.parcel-cache',
  'dist',
  'build',
  'out',
  'coverage',
  '.agent-state',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.godot',
  'target',
])

const SNAPSHOT_HIDDEN_DIRS = new Set(['secrets', '.secrets'])

function hasIgnoredOrHiddenSegment(relPath: string): boolean {
  const segments = relPath.split(/[/\\]+/).filter(Boolean)
  return segments.some(
    (segment) => IGNORED_TREE_DIRS.has(segment) || SNAPSHOT_HIDDEN_DIRS.has(segment.toLowerCase()),
  )
}

export interface ISnapshotOptions {
  cwd: string
  maxBytes?: number
  timeoutMs?: number
  signal?: AbortSignal
  service?: PermissionsService
  approvals?: IFastApprovalLedger
}

function isUnsafeBroadRoot(cwd: string): boolean {
  const resolved = resolve(cwd)
  let real = resolved
  try {
    real = realpathSync(resolved)
  } catch {
    return false
  }
  const home = resolve(homedir())
  let realHome = home
  try {
    realHome = realpathSync(home)
  } catch {
    // Keep lexical homedir when realpath fails.
  }

  if (dirname(resolved) === resolved || dirname(real) === real) {
    return true
  }

  const protectedRoots = new Set([
    '/',
    '/Users',
    '/home',
    '/tmp',
    '/private',
    '/private/tmp',
    '/var',
    '/private/var',
    '/etc',
    '/usr',
    '/System',
    '/Library',
    '/Applications',
    home,
    realHome,
  ])
  return protectedRoots.has(resolved) || protectedRoots.has(real)
}

function buildGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: 'true',
    GCM_INTERACTIVE: 'never',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
  }
}

async function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', ...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
        env: buildGitEnv(),
        signal,
      },
    )
    return stdout
  } catch {
    return null
  }
}

function toCwdRelativeStatusPath(
  repoRelPath: string,
  realCwd: string,
  realGitTopLevel: string | null,
): string | null {
  if (!realGitTopLevel) {
    return repoRelPath
  }
  const fullTarget = resolve(realGitTopLevel, repoRelPath)
  const rel = relative(realCwd, fullTarget).replace(/\\/g, '/')
  if (!rel || rel.startsWith('..')) {
    return null
  }
  return rel
}

async function collectGitSummary(options: ISnapshotOptions): Promise<{
  branchLine: string
  statusLines: string[]
  commits: string[]
}> {
  const timeout = options.timeoutMs ?? DEFAULT_SNAPSHOT_TIMEOUT_MS
  const [topLevelOut, statusOut, logOut] = await Promise.all([
    runGit(options.cwd, ['rev-parse', '--show-toplevel'], timeout, options.signal),
    runGit(options.cwd, ['status', '--porcelain=v1', '-b', '-z'], timeout, options.signal),
    runGit(options.cwd, ['log', '-n', '3', '--oneline', '--no-decorate'], timeout, options.signal),
  ])

  if (statusOut === null) {
    return {
      branchLine: 'non-git',
      statusLines: [],
      commits: [],
    }
  }

  let realCwd = resolve(options.cwd)
  let realTopLevel: string | null = null
  try {
    realCwd = realpathSync(options.cwd)
    if (topLevelOut?.trim()) {
      realTopLevel = realpathSync(topLevelOut.trim())
    }
  } catch {
    realTopLevel = topLevelOut?.trim() || null
  }

  const tokens = statusOut.split('\0').filter((part) => part.length > 0)
  let branchLine = 'detached'
  const statusLines: string[] = []
  let overflowCount = 0

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    if (token.startsWith('## ')) {
      branchLine = token.slice(3).trim()
      continue
    }
    if (token.length < 4) {
      continue
    }
    const xy = token.slice(0, 2)
    const rawPath = token.slice(3)
    const isRenameOrCopy = xy.includes('R') || xy.includes('C')
    const secondPath = isRenameOrCopy && i + 1 < tokens.length ? tokens[++i]! : null
    // In `git status --porcelain=v1 -z`, renames/copies emit `XY NEW_PATH\0OLD_PATH\0`.
    const targetPath = rawPath

    const candidates = secondPath ? [rawPath, secondPath] : [rawPath]
    if (candidates.some((item) => isSecretPath(item) || hasIgnoredOrHiddenSegment(item))) {
      continue
    }
    const relPath = toCwdRelativeStatusPath(targetPath, realCwd, realTopLevel)
    if (!relPath || isSecretPath(relPath) || hasIgnoredOrHiddenSegment(relPath)) {
      continue
    }
    if (
      !candidates.every((item) => {
        const mapped = toCwdRelativeStatusPath(item, realCwd, realTopLevel)
        return Boolean(
          mapped &&
            isSnapshotPathAllowed(mapped, options.cwd, options.service, options.approvals, {
              allowMissing: true,
            }),
        )
      })
    ) {
      continue
    }
    if (statusLines.length < MAX_STATUS_PATHS) {
      statusLines.push(`${xy.trim() || '?'} ${relPath}`)
    } else {
      overflowCount += 1
    }
  }

  if (overflowCount > 0) {
    statusLines.push(`... (+${overflowCount} more)`)
  }

  const commits = (logOut ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, 3)

  return {
    branchLine,
    statusLines,
    commits,
  }
}

function isTreeEntryVisible(relPath: string, name: string, options: ISnapshotOptions): boolean {
  if (
    !name ||
    name.startsWith('.') ||
    IGNORED_TREE_DIRS.has(name) ||
    hasIgnoredOrHiddenSegment(relPath) ||
    isSecretPath(relPath)
  ) {
    return false
  }
  return isSnapshotPathAllowed(relPath, options.cwd, options.service, options.approvals)
}

function collectTwoLevelTree(options: ISnapshotOptions): string[] {
  let realBase: string
  try {
    realBase = realpathSync(options.cwd)
  } catch {
    return []
  }

  let rootEntries: import('node:fs').Dirent[]
  try {
    rootEntries = readdirSync(realBase, { withFileTypes: true })
  } catch {
    return []
  }

  const sorted = rootEntries
    .filter((entry) => !entry.isSymbolicLink())
    .filter((entry) => isTreeEntryVisible(entry.name, entry.name, options))
    .sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) {
        return a.isDirectory() ? -1 : 1
      }
      return a.name.localeCompare(b.name)
    })

  const lines: string[] = []
  for (const entry of sorted.slice(0, MAX_TOP_LEVEL_ENTRIES)) {
    const full = join(realBase, entry.name)
    if (!entry.isDirectory()) {
      lines.push(entry.name)
      continue
    }

    let childNames: string[] = []
    try {
      const children = readdirSync(full, { withFileTypes: true })
        .filter((child) => !child.isSymbolicLink())
        .filter((child) => isTreeEntryVisible(join(entry.name, child.name), child.name, options))
        .sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) {
            return a.isDirectory() ? -1 : 1
          }
          return a.name.localeCompare(b.name)
        })
      const visible = children
        .slice(0, MAX_CHILD_ENTRIES)
        .map((child) => (child.isDirectory() ? `${child.name}/` : child.name))
      if (children.length > MAX_CHILD_ENTRIES) {
        visible.push(`+${children.length - MAX_CHILD_ENTRIES}`)
      }
      childNames = visible
    } catch {
      childNames = []
    }

    lines.push(childNames.length > 0 ? `${entry.name}/ (${childNames.join(', ')})` : `${entry.name}/`)
  }

  if (sorted.length > MAX_TOP_LEVEL_ENTRIES) {
    lines.push(`... (+${sorted.length - MAX_TOP_LEVEL_ENTRIES} top-level entries)`)
  }
  return lines
}

function collectManifestSummary(options: ISnapshotOptions): string[] {
  const candidates = ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod']
  const detectedManifests: string[] = []
  let scriptSummary: string | undefined

  for (const fileName of candidates) {
    if (!isSnapshotPathAllowed(fileName, options.cwd, options.service, options.approvals)) {
      continue
    }
    const target = resolve(options.cwd, fileName)
    let realTarget: string
    let realBase: string
    try {
      realBase = realpathSync(options.cwd)
      realTarget = realpathSync(target)
      if (!isWithinBase(realTarget, realBase)) {
        continue
      }
      const verified = readVerifiedTextFile(
        {
          rawPath: fileName,
          displayPath: fileName,
          lexicalPath: target,
          realPath: realTarget,
          lexicalBase: resolve(options.cwd),
          realBase,
        },
        256 * 1024,
      )
      detectedManifests.push(fileName)
      if (fileName === 'package.json') {
        const pkg = JSON.parse(verified.text) as {
          scripts?: Record<string, unknown>
        }
        const scriptKeys = pkg.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts) : []
        if (scriptKeys.length > 0) {
          const listed = scriptKeys.slice(0, MAX_SCRIPTS).join(', ')
          const more = scriptKeys.length > MAX_SCRIPTS ? `, +${scriptKeys.length - MAX_SCRIPTS}` : ''
          scriptSummary = `scripts: ${listed}${more}`
        }
      }
    } catch {
      // Missing, denied, binary, or malformed manifest is safely omitted.
    }
  }

  const summaries: string[] = []
  if (detectedManifests.length > 0) {
    summaries.push(`manifests: ${detectedManifests.join(', ')}`)
  }
  if (scriptSummary) {
    summaries.push(scriptSummary)
  }
  return summaries
}

/**
 * Build a compact, non-mutating, secret-safe workspace orientation block bounded to maxBytes UTF-8.
 */
export async function buildWorkspaceSnapshot(options: ISnapshotOptions): Promise<string> {
  const maxBytes = options.maxBytes ?? DEFAULT_SNAPSHOT_MAX_BYTES
  const rootLabel = basename(resolve(options.cwd)) || resolve(options.cwd)

  if (isUnsafeBroadRoot(options.cwd)) {
    return fitSectionsToByteBudget(
      [
        {
          body: `[mahiro-fast snapshot] root=${rootLabel} (broad tree scan skipped at home/system root)`,
        },
      ],
      maxBytes,
    ).text
  }

  const [gitSummary, treeLines, manifests] = await Promise.all([
    collectGitSummary(options),
    Promise.resolve(collectTwoLevelTree(options)),
    Promise.resolve(collectManifestSummary(options)),
  ])

  const sections: Array<{ header?: string; body: string }> = [
    {
      body: `[mahiro-fast snapshot] root=${rootLabel} | git=${gitSummary.branchLine}`,
    },
  ]

  if (manifests.length > 0) {
    sections.push({ body: manifests.join(' ; ') })
  }

  if (gitSummary.statusLines.length > 0) {
    sections.push({
      header: 'changed:',
      body: gitSummary.statusLines.join('\n'),
    })
  } else if (gitSummary.branchLine !== 'non-git') {
    sections.push({ body: 'changed: clean' })
  }

  if (treeLines.length > 0) {
    sections.push({
      header: 'tree:',
      body: treeLines.join('\n'),
    })
  }

  if (gitSummary.commits.length > 0) {
    sections.push({
      header: 'recent commits:',
      body: gitSummary.commits.join('\n'),
    })
  }

  return fitSectionsToByteBudget(sections, maxBytes, '\n').text
}
