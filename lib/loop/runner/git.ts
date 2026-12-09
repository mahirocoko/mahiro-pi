import { execFile } from 'node:child_process'
import { createHash, type Hash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, readlink } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { sliceLoopUtf8 } from '../signature.ts'
import type { IRunnerDiffSummary, IRunnerGitBaseline } from './types.ts'

const exec = promisify(execFile)
const diffOptions = ['--no-ext-diff', '--no-textconv', '--no-color']
const diffPaths = ['--', '.', ':(exclude,top).agent-state', ':(exclude,top).agent-state/**']

function git(cwd: string, args: string[]) {
  return exec('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd,
    shell: false,
    timeout: 10_000,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
  })
}

function isAgentState(path: string): boolean {
  return path === '.agent-state' || path.startsWith('.agent-state/')
}

interface IStatusEntry {
  status: string
  path: string
  source?: string
}

async function worktree(cwd: string) {
  let root: string
  try {
    root = (await git(cwd, ['rev-parse', '--show-toplevel'])).stdout.replace(/\r?\n$/, '')
  } catch (error) {
    if ((error as { stderr?: string }).stderr?.includes('not a git repository')) return undefined
    throw error
  }
  const [head, status] = await Promise.all([
    git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])
      .then(({ stdout }) => stdout.trim())
      .catch((error: { code?: number }) => {
        if (error.code !== 1) throw error
        return undefined
      }),
    git(root, ['status', '--porcelain=v1', '-z', '-uall']),
  ])
  return { root, head, entries: parseStatus(status.stdout) }
}

function parseStatus(stdout: string): IStatusEntry[] {
  const paths = stdout.split('\0')
  const entries: IStatusEntry[] = []
  for (let i = 0; i < paths.length && paths[i]; i++) {
    const field = paths[i]!
    const status = field.slice(0, 2)
    const entry: IStatusEntry = { status, path: field.slice(3) }
    // With -z Git emits the destination first, followed by the source without an arrow.
    if (/[RC]/.test(status)) entry.source = paths[++i]
    entries.push(entry)
  }
  return entries
}

function outsideAgentState({ path, source }: IStatusEntry): boolean {
  return !isAgentState(path) || (source !== undefined && !isAgentState(source))
}

function formatStatus({ status, path, source }: IStatusEntry): string {
  const display = (name: string) => (/[^\w./+-]/u.test(name) ? JSON.stringify(name) : name)
  return `${status} ${source === undefined ? '' : `${display(source)} -> `}${display(path)}`
}

export async function inspectGitWorktree(cwd: string): Promise<IRunnerGitBaseline> {
  const repo = await worktree(cwd)
  if (!repo) return { isGitRepo: false, statusLines: [], dirtyLines: [] }
  return {
    isGitRepo: true,
    root: repo.root,
    head: repo.head,
    statusLines: repo.entries.map(formatStatus),
    dirtyLines: repo.entries.filter(outsideAgentState).map(formatStatus),
  }
}

function field(hash: Hash, value: string) {
  hash.update(`${Buffer.byteLength(value)}:`).update(value)
}

async function hashPath(hash: Hash, root: string, path: string, walk: boolean): Promise<void> {
  const fullPath = join(root, path)
  const info = await lstat(fullPath)
  field(hash, path)
  field(hash, String(info.mode))
  if (info.isSymbolicLink()) {
    const target = await readlink(fullPath, { encoding: 'buffer' })
    field(hash, target.toString('hex'))
  } else if (info.isFile()) {
    const handle = await open(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const opened = await handle.stat()
      if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev) {
        throw Error(`Workspace file changed during fingerprint: ${path}`)
      }
      const bytes = createHash('sha256')
      for await (const chunk of handle.createReadStream({ autoClose: false })) bytes.update(chunk)
      field(hash, bytes.digest('hex'))
    } finally {
      await handle.close()
    }
  } else if (info.isDirectory() && walk) {
    for (const name of (await readdir(fullPath)).sort()) {
      if (name === '.agent-state' || name === '.git' || name === 'node_modules') continue
      await hashPath(hash, root, path ? `${path}/${name}` : name, true)
    }
  } else {
    throw Error(`Unsupported workspace path during fingerprint: ${path}`)
  }
}

export async function captureWorkspaceFingerprint(cwd: string): Promise<string> {
  const hash = createHash('sha256')
  const repo = await worktree(cwd)
  if (repo) {
    const entries = repo.entries.filter(outsideAgentState)
    field(hash, repo.head ?? '')
    field(hash, JSON.stringify(entries))
    const [diff, cached] = await Promise.all([
      git(repo.root, ['diff', ...diffOptions, '--binary', ...(repo.head ? [repo.head] : []), ...diffPaths]),
      git(repo.root, ['diff', ...diffOptions, '--binary', '--cached', ...diffPaths]),
    ])
    field(hash, diff.stdout)
    field(hash, cached.stdout)
    for (const { status, path } of entries) {
      if (status === '??') await hashPath(hash, repo.root, path.replace(/\/+$/, ''), true)
    }
  } else {
    await hashPath(hash, cwd, '', true)
  }
  return hash.digest('hex')
}

export async function captureWorkspaceDiffSummary(
  cwd: string,
  maxDiffBytes = 12 * 1024,
): Promise<IRunnerDiffSummary> {
  const repo = await worktree(cwd)
  if (!repo) return { statusSummary: '(not a Git worktree)', diffStat: '', diffExcerpt: '' }
  const base = [...(repo.head ? [repo.head] : []), ...diffPaths]
  const staged = repo.head ? [] : ['--cached']
  const [stat, diff, stagedStat, stagedDiff] = await Promise.all([
    git(repo.root, ['diff', ...diffOptions, '--stat', ...base]),
    git(repo.root, ['diff', ...diffOptions, ...base]),
    staged.length ? git(repo.root, ['diff', ...diffOptions, '--stat', ...staged, ...base]) : undefined,
    staged.length ? git(repo.root, ['diff', ...diffOptions, ...staged, ...base]) : undefined,
  ])
  return {
    statusSummary: sliceLoopUtf8(
      repo.entries.filter(outsideAgentState).map(formatStatus).join('\n'),
      maxDiffBytes,
    ),
    diffStat: sliceLoopUtf8(`${stat.stdout}${stagedStat?.stdout ?? ''}`.trim(), maxDiffBytes),
    diffExcerpt: sliceLoopUtf8(`${diff.stdout}${stagedDiff?.stdout ?? ''}`.trim(), maxDiffBytes),
  }
}
