import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const STATE_PATTERN =
  /\.agent-state|test-state\.mjs|MAHIRO_PI_TEST_STATE_ROOT|permission-patch-fixture|first-use-sdk\.mjs|first-use-workers-sdk\.mjs|rpc-test\.mjs/

const HEAVY_ISOLATED_ORDER = [
  'test/offline-maintenance.test.ts',
  'test/agent-memory-engine.test.ts',
  'test/offline-draft-archive.test.ts',
  'test/agent-memory-reflection-runtime.test.ts',
  'test/agent-memory-tree-lifecycle.test.ts',
  'test/agent-memory-local-invocation.test.ts',
  'test/agent-memory-local-migration.test.ts',
  'test/episode-admission.test.ts',
  'test/agent-memory-compaction-sdk.test.ts',
  'test/agent-memory-policy.test.ts',
  'test/agent-memory-local-git-process.test.ts',
  'test/agent-memory-local-palace.test.ts',
  'test/agent-memory-retirement-sdk.test.ts',
  'test/agent-memory-local-forgetting.test.ts',
]

/**
 * Determine serial or bounded two-lane test concurrency.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {number} [cpus]
 * @returns {{ mode: 'serial' | 'two-lane', total: number, isolated: number }}
 */
export function resolveConcurrency(env = process.env, cpus = os.availableParallelism()) {
  const override = env.MAHIRO_PI_TEST_CONCURRENCY
  if (override !== undefined && override !== '') {
    if (!/^[1-9]\d*$/.test(override)) {
      throw new Error('Invalid MAHIRO_PI_TEST_CONCURRENCY: expected positive integer between 1 and 64')
    }
    const parsed = Number(override)
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 64) {
      throw new Error('Invalid MAHIRO_PI_TEST_CONCURRENCY: expected positive integer between 1 and 64')
    }
    if (parsed === 1) return { mode: 'serial', total: 1, isolated: 1 }
    return { mode: 'two-lane', total: parsed, isolated: Math.max(1, parsed - 1) }
  }
  const total = Math.min(6, Math.max(1, cpus - 2))
  if (total <= 1) return { mode: 'serial', total: 1, isolated: 1 }
  return { mode: 'two-lane', total, isolated: Math.max(1, total - 1) }
}

/**
 * Extract static relative helper paths referenced by source text.
 * @param {string} source
 * @returns {string[]}
 */
function extractRelativeSpecifiers(source) {
  const specs = new Set()
  for (const match of source.matchAll(/(?:from\s*|import\s*\()\s*['"](\.\.?\/[^'"]+)['"]/g)) {
    specs.add(match[1])
  }
  for (const match of source.matchAll(/new URL\(\s*['"](\.\.?\/[^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g)) {
    specs.add(match[1])
  }
  return [...specs]
}

/**
 * Decide whether a resolved repo-relative file belongs to test helper scanning.
 * Production code under `lib/` (except test harnesses) only validates `.agent-state` paths.
 * @param {string} relPath
 * @returns {boolean}
 */
function isScannedTestHelper(relPath) {
  if (!/\.(?:ts|mjs|js)$/.test(relPath)) return false
  if (relPath === 'scripts/lib/test-state.mjs' || relPath === 'lib/trim/rpc-test.mjs') return true
  return relPath.startsWith('test/') || relPath.startsWith('lib/guards/test/')
}

/**
 * Partition `test/*.test.ts` fail-closed into serial state-touching and LPT isolated lanes.
 * @param {string} root
 * @returns {{ allFiles: string[], stateLane: string[], isolatedLane: string[] }}
 */
export function classifySourceTests(root) {
  const resolvedRoot = path.resolve(root)
  const testDir = path.join(resolvedRoot, 'test')
  const allFiles = fs
    .readdirSync(testDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.ts'))
    .map((entry) => `test/${entry.name}`)
    .sort()

  const cache = new Map()
  const readCached = (relPath) => {
    if (!cache.has(relPath)) {
      cache.set(relPath, fs.readFileSync(path.join(resolvedRoot, relPath), 'utf8'))
    }
    return cache.get(relPath)
  }

  const touchesState = (startRelPath) => {
    const queue = [startRelPath]
    const visited = new Set()
    while (queue.length > 0) {
      const currentRel = queue.shift()
      if (visited.has(currentRel)) continue
      visited.add(currentRel)
      const absCurrent = path.join(resolvedRoot, currentRel)
      if (!fs.existsSync(absCurrent) || !fs.statSync(absCurrent).isFile()) continue
      const source = readCached(currentRel)
      if (STATE_PATTERN.test(source)) return true
      for (const spec of extractRelativeSpecifiers(source)) {
        const candidateAbs = path.resolve(path.dirname(absCurrent), spec)
        const rel = path.relative(resolvedRoot, candidateAbs).split(path.sep).join('/')
        if (rel.startsWith('..') || path.isAbsolute(rel)) continue
        if (isScannedTestHelper(rel) && !visited.has(rel)) {
          queue.push(rel)
        }
      }
    }
    return false
  }

  const stateLane = []
  const isolatedRaw = new Set()
  for (const relPath of allFiles) {
    if (touchesState(relPath)) stateLane.push(relPath)
    else isolatedRaw.add(relPath)
  }

  const isolatedLane = []
  for (const heavy of HEAVY_ISOLATED_ORDER) {
    if (isolatedRaw.delete(heavy)) isolatedLane.push(heavy)
  }
  isolatedLane.push(...[...isolatedRaw].sort())

  assert.equal(stateLane.length + isolatedLane.length, allFiles.length)
  assert.equal(new Set([...stateLane, ...isolatedLane]).size, allFiles.length)
  return { allFiles, stateLane, isolatedLane }
}

/**
 * Forward complete lines from a child stream without dropping trailing text or interleaving mid-line.
 * @param {import('node:stream').Readable | null} readable
 * @param {import('node:stream').Writable} writable
 * @returns {Promise<void>}
 */
function forwardStream(readable, writable) {
  if (!readable) return Promise.resolve()
  return new Promise((resolve) => {
    let buffer = ''
    readable.setEncoding('utf8')
    readable.on('data', (chunk) => {
      buffer += chunk
      const newline = buffer.lastIndexOf('\n')
      if (newline !== -1) {
        writable.write(buffer.slice(0, newline + 1))
        buffer = buffer.slice(newline + 1)
      }
    })
    readable.on('end', () => {
      if (buffer.length > 0) {
        writable.write(buffer.endsWith('\n') ? buffer : `${buffer}\n`)
      }
      resolve()
    })
    readable.on('error', (error) => {
      writable.write(`[check:source] stream error: ${error.message}\n`)
      resolve()
    })
  })
}

/**
 * Spawn one `node --import ./test/public-dependency-loader.mjs --test` lane and settle on close.
 * @param {string} label
 * @param {string[]} files
 * @param {number} concurrency
 * @param {string} root
 * @returns {Promise<{ label: string, code: number | null, signal: NodeJS.Signals | null, ms: number }>}
 */
function runLane(label, files, concurrency, root) {
  const start = performance.now()
  const child = spawn(
    process.execPath,
    [
      '--import',
      './test/public-dependency-loader.mjs',
      '--test',
      `--test-concurrency=${concurrency}`,
      ...files,
    ],
    { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const outDone = forwardStream(child.stdout, process.stdout)
  const errDone = forwardStream(child.stderr, process.stderr)
  return new Promise((resolve) => {
    let spawnError = ''
    child.on('error', (error) => {
      spawnError = error.message
      process.stderr.write(`[check:source:${label}] spawn error: ${spawnError}\n`)
    })
    child.on('close', async (code, signal) => {
      await Promise.all([outDone, errDone])
      resolve({
        label,
        code: spawnError ? 1 : code,
        signal,
        ms: performance.now() - start,
      })
    })
  })
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const concurrency = resolveConcurrency(process.env, os.availableParallelism())
  const { allFiles, stateLane, isolatedLane } = classifySourceTests(root)

  if (concurrency.mode === 'serial' || isolatedLane.length === 0 || stateLane.length === 0) {
    console.log(`[check:source] serial: ${allFiles.length} files (concurrency=1)`)
    const result = await new Promise((resolve) => {
      const start = performance.now()
      const child = spawn(
        process.execPath,
        ['--import', './test/public-dependency-loader.mjs', '--test', '--test-concurrency=1', ...allFiles],
        { cwd: root, env: process.env, stdio: 'inherit' },
      )
      child.on('error', (error) => {
        console.error(`[check:source] spawn error: ${error.message}`)
        resolve({ code: 1, signal: null, ms: performance.now() - start })
      })
      child.on('close', (code, signal) => {
        resolve({ code, signal, ms: performance.now() - start })
      })
    })
    console.log(`[check:source] finished in ${(result.ms / 1000).toFixed(1)}s`)
    if (result.code !== 0 || result.signal) process.exitCode = 1
    return
  }

  console.log(
    `[check:source] two-lane: ${stateLane.length} state-serial (concurrency=1) + ${isolatedLane.length} isolated-parallel (concurrency=${concurrency.isolated})`,
  )
  const start = performance.now()
  const results = await Promise.all([
    runLane('state', stateLane, 1, root),
    runLane('isolated', isolatedLane, concurrency.isolated, root),
  ])
  const wallSec = ((performance.now() - start) / 1000).toFixed(1)
  const summary = results.map((r) => `${r.label}=${(r.ms / 1000).toFixed(1)}s`).join(', ')
  console.log(`[check:source] two-lane finished in ${wallSec}s (${summary})`)
  if (results.some((r) => r.code !== 0 || r.signal)) {
    process.exitCode = 1
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
