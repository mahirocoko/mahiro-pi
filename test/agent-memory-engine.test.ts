import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  engineRequestDeadline,
  MemoryEngineController,
  type OperationContext,
} from '../lib/agent-memory/engine/controller.ts'
import { MemoryDataEngine, parseBatchHistoryPatches } from '../lib/agent-memory/engine/data.ts'
import {
  type Check,
  engineEnvironment,
  gitBlobBatches,
  gitBlobLimits,
  gitSafety,
  parseGitBlobs,
} from '../lib/agent-memory/engine/io.ts'
import { parseOperation, validatePlan } from '../lib/agent-memory/engine/operation.ts'
import { executorDrained, reserveExecutor } from '../lib/agent-memory/engine/executor.ts'
import { acquireOperationLock, operationLockContended } from '../lib/agent-memory/engine/owned-lock.ts'
import { parseDraft } from '../lib/agent-memory/engine/manifest.ts'
import {
  encode,
  Frames,
  type Input,
  type Method,
  type Plan,
  transportLimits,
} from '../lib/agent-memory/engine/protocol.ts'
import { observedEpisode, serializeCompactionMetadata } from '../lib/agent-memory/engine/episodes.ts'
import { MemoryPublisher } from '../lib/agent-memory/engine/publisher.ts'
import { recoveryCeiling } from '../lib/agent-memory/engine/recovery.ts'
import { validateReply } from '../lib/agent-memory/engine/replies.ts'
import {
  limits,
  parseConfig as newConfig,
  allowedPath as newPath,
} from '../lib/agent-memory/engine/schema.ts'
import { type MemoryFailureCode, memoryFailureCode } from '../lib/agent-memory/reasons.ts'
import {
  childDirectoryPaths,
  childIndexDescription,
  directoryIndex,
  directoryPage,
  parseMemoryRead,
  retrieveMemory,
} from '../lib/agent-memory/retrieval.ts'
import type { Episode } from '../lib/agent-memory/store.ts'
import { allowedPath, createMemoryStore, type MemoryConfig, parseConfig } from '../lib/agent-memory/store.ts'
import { digest } from '../lib/continuity/records.ts'
import {
  createMemoryAdmission,
  beginMemoryBarrier,
  joinMemoryBarrier,
} from '../lib/agent-memory/engine/admission.ts'

// Real child replies carry closed metadata, not the child's private exception text.
// Each caller still supplies the forbidden operation/tamper and checks its storage outcome.
const engineError =
  (expected: MemoryFailureCode = { reason: 'unknown' }) =>
  (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.equal(error.message, 'Engine operation unavailable')
    assert.deepEqual(memoryFailureCode(error), expected)
    return true
  }

test('ordinary reads and offline certification are completion-driven; mutation/publication keep deadlines', () => {
  for (const method of [
    'offlineCertify',
    'projection',
    'config',
    'capacityDiagnostic',
    'status',
    'episodes',
    'selectEpisodes',
    'episodeBacklog',
    'episodeCredit',
    'conflicts',
    'read',
    'headRead',
    'stats',
  ] as const)
    assert.equal(engineRequestDeadline(method), undefined, method)
  assert.equal(engineRequestDeadline('retainedDraftPreview'), 30000)
  for (const action of ['doctor', 'palace', 'migration-export'] as const)
    assert.equal(engineRequestDeadline('manage', { action, project: 'project' }), undefined, action)
  for (const action of ['forget', 'rollback', 'init-project', 'migrate-v2'] as const)
    assert.equal(engineRequestDeadline('manage', { action, project: 'project' }), 30000, action)
  for (const method of [
    'observe',
    'manage',
    'discard',
    'cancel',
    'create',
    'edit',
    'ready',
    'prepare',
    'chunk',
    'fence',
    'journal',
    'claim',
    'reconcile',
    'recover',
  ] as const)
    assert.equal(engineRequestDeadline(method), 30000, method)
})

// Fixture owns the complete process env while active (tests in this file are serial).
// No inherited Git discovery/config/index/identity and no ancestor repository commits.
function fixture(count = 12, longPaths = false) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'mahiro-engine-'))
  const home = join(dir, 'home')
  const root = join(dir, 'memory')
  const project = join(dir, 'project')
  mkdirSync(home, { mode: 0o700 })
  mkdirSync(project, { mode: 0o700 })
  writeFileSync(
    join(home, '.gitconfig'),
    '[user]\n name = Synthetic Fixture\n email = fixture@example.invalid\n[init]\n defaultBranch = main\n',
    { mode: 0o600 },
  )
  const previous = { ...process.env }
  for (const key of Object.keys(process.env))
    if (key.startsWith('GIT_') || key === 'HOME' || key.startsWith('PI_') || key.includes('API_KEY'))
      delete process.env[key]
  Object.assign(process.env, {
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    GIT_CEILING_DIRECTORIES: dir,
    GIT_TERMINAL_PROMPT: '0',
  })
  const config: MemoryConfig = {
    version: 1,
    automatic: false,
    coreBytes: 8192,
    indexBytes: 2048,
    fileBytes: 262144,
    totalBytes: 8388608,
    projects: [{ cwd: project, id: 'project' }],
  }
  const store = createMemoryStore(root, () => {}, 'primary')
  store.initialize(config, '# Core\nSynthetic identity.\n')
  if (count) {
    const view = store.createView('project', 120000, true)
    for (let i = 0; i < count; i++)
      store.edit(
        view,
        longPaths ? `global/${'x'.repeat(58)}${i.toString(36).padStart(3, '0')}.md` : `global/file-${i}.md`,
        null,
        `# Subject ${i}\nSynthetic body ${'data '.repeat(20)}\n`,
        ['source-one'],
      )
    store.integrate(view)
  }
  const env = engineEnvironment(process.env)
  const engine = new MemoryEngineController(root, env)
  let currentCalls = 0
  const context: OperationContext = {
    current: () => {
      currentCalls++
      return true
    },
  }
  const git = (...args: string[]) =>
    execFileSync('git', ['--no-pager', ...args], {
      cwd: root,
      env: {
        ...env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
        GIT_CEILING_DIRECTORIES: dir,
      },
      encoding: 'utf8',
    }).trim()
  return {
    dir,
    root,
    home,
    config,
    store,
    engine,
    env,
    context,
    git,
    get currentCalls() {
      return currentCalls
    },
    async close() {
      const pid = engine.pid
      const exit = await engine.close()
      if (pid) assert.throws(() => process.kill(pid, 0), /ESRCH/, 'owned engine naturally absent')
      assert.equal(exit.code, 0)
      assert.equal(exit.signal, null)
      for (const key of Object.keys(process.env)) delete process.env[key]
      Object.assign(process.env, previous)
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
test('status stages distinguish physical and logical checkpoint denial from invalid committed blob', async () => {
  const f = fixture(0)
  try {
    const status = () => f.engine.request('status', {}, f.context)
    assert.ok((await status()).revision)
    for (const denied of ['physical', 'logical'] as const) {
      await assert.rejects(
        f.engine.request(
          'status',
          {},
          {
            current: (targets) =>
              !(denied === 'physical'
                ? targets.physical.some((path) => path.endsWith('config.json'))
                : targets.logical.includes('.memory.json')),
          },
        ),
        (error: unknown) => {
          const code = memoryFailureCode(error)
          assert.deepEqual(code, { reason: 'unknown', failureStage: 'target-authority' })
          assert.ok(!(error as Error).message.includes(f.root))
          return true
        },
      )
    }
    writeFileSync(join(f.root, 'Core.md'), 'invalid synthetic core body')
    f.git('add', 'Core.md')
    f.git('commit', '-m', 'synthetic invalid blob')
    await assert.rejects(status(), engineError({ reason: 'unknown', failureStage: 'certify-blobs' }))
  } finally {
    await f.close()
  }
})

test('certify-tree separates real per-file and aggregate budget from layout mismatch', async () => {
  const f = fixture(0)
  try {
    const status = () => f.engine.request('status', {}, f.context)
    writeFileSync(join(f.root, 'Core.md'), `${'x'.repeat(f.config.coreBytes)}\n`)
    f.git('add', 'Core.md')
    f.git('commit', '-m', 'synthetic file budget')
    await assert.rejects(status(), engineError({ reason: 'budget', failureStage: 'certify-file-budget' }))
    writeFileSync(join(f.root, 'Core.md'), `# Core\n${'x'.repeat(300)}\n`)
    f.git('add', 'Core.md')
    f.git('commit', '-m', 'synthetic valid file')
    writeFileSync(join(f.root, 'config.json'), `${JSON.stringify({ ...f.config, totalBytes: 256 })}\n`)
    await assert.rejects(status(), engineError({ reason: 'budget', failureStage: 'certify-total-budget' }))
    writeFileSync(join(f.root, 'config.json'), `${JSON.stringify(f.config)}\n`)
    const ledger = JSON.parse(readFileSync(join(f.root, '.memory.json'), 'utf8'))
    ledger.sources['global/missing.md'] = []
    writeFileSync(join(f.root, '.memory.json'), `${JSON.stringify(ledger)}\n`)
    f.git('add', '.memory.json')
    f.git('commit', '-m', 'synthetic layout mismatch')
    await assert.rejects(status(), engineError({ reason: 'unknown', failureStage: 'certify-tree' }))
  } finally {
    await f.close()
  }
})

test('upgrade preflight certifies beyond configured budget without weakening ordinary status or hard ceiling', async () => {
  const f = fixture(0)
  try {
    writeFileSync(join(f.root, 'Core.md'), `# Core\n${'x'.repeat(f.config.coreBytes)}\n`)
    f.git('add', 'Core.md')
    f.git('commit', '-m', 'configured file overflow')
    await assert.rejects(
      f.engine.request('status', {}, f.context),
      engineError({ reason: 'budget', failureStage: 'certify-file-budget' }),
    )
    const preflight = await f.engine.request('upgradePreflight', {}, f.context)
    assert.equal(preflight.revision, f.git('rev-parse', 'HEAD'))
    assert.deepEqual(preflight.pendingOperations, [])
    assert.equal(preflight.configHash.length, 64)
    assert.ok(!Object.hasOwn(preflight, 'files'))
    writeFileSync(join(f.root, 'Core.md'), `# Core\n${'x'.repeat(32768)}\n`)
    f.git('add', 'Core.md')
    f.git('commit', '-m', 'hard file overflow')
    await assert.rejects(
      f.engine.request('upgradePreflight', {}, f.context),
      engineError({ reason: 'budget', failureStage: 'certify-file-budget' }),
    )
  } finally {
    await f.close()
  }
})

test('project-scoped prepare refuses merged corpus budget before journaling and retains proposal', async () => {
  const f = fixture(0)
  try {
    const other = f.store.createView('project', 120000, true)
    const otherPath = 'projects/other/reference/private.md'
    f.store.edit(other, otherPath, null, `# Other private knowledge\n${'x'.repeat(400)}\n`, [])
    f.store.integrate(other)
    const head = f.git('rev-parse', 'HEAD')
    const sources = JSON.parse(readFileSync(join(f.root, '.memory.json'), 'utf8')).sources
    const total = Object.keys(sources).reduce(
      (sum, path) => sum + Number(f.git('cat-file', '-s', `HEAD:${path}`)),
      0,
    )
    writeFileSync(join(f.root, 'config.json'), `${JSON.stringify({ ...f.config, totalBytes: total + 10 })}\n`)
    const created = await f.engine.request('create', { project: 'project', shared: false }, f.context)
    const path = 'projects/project/reference/added.md'
    await f.engine.request(
      'edit',
      { view: created.view, path, expectedHash: null, text: '# Added\nScoped proposal body.\n', sources: [] },
      f.context,
    )
    await f.engine.request('ready', { view: created.view }, f.context)
    const journal = join(f.root, '.views/.engine-v2/journal')
    const before = existsSync(journal) ? readdirSync(journal) : []
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(
        f.engine.request('prepare', { view: created.view, reviewed: [] }, f.context),
        engineError({ reason: 'budget' }),
      )
      assert.equal(f.git('rev-parse', 'HEAD'), head)
      assert.deepEqual(existsSync(journal) ? readdirSync(journal) : [], before)
      assert.deepEqual(await f.engine.request('ready', { view: created.view }, f.context), { ready: true })
    }
  } finally {
    await f.close()
  }
})

test('admitted paused native publisher must drain before quarantine and cannot resurrect its journal', async () => {
  const f = fixture(0)
  mkdirSync(join(f.root, '.views'), { mode: 0o700 }) // explicit synthetic enrollment storage
  let release!: () => void
  const paused = new Promise<void>((yes) => {
    release = yes
  })
  let entered!: () => void
  const atFence = new Promise<void>((yes) => {
    entered = yes
  })
  let publication: Promise<unknown> | undefined
  const participant = createMemoryAdmission(f.root, f.context, async () => {
    await publication
    await f.engine.close()
  })
  const context: OperationContext = { ...f.context, admission: participant }
  try {
    const created = await f.engine.request('create', { project: 'project', shared: true }, context)
    await f.engine.request(
      'edit',
      { view: created.view, path: 'global/paused.md', expectedHash: null, text: '# Paused\n', sources: [] },
      context,
    )
    await f.engine.request('ready', { view: created.view }, context)
    const prepared = await f.engine.request('prepare', { view: created.view, reviewed: [] }, context)
    assert.ok('plan' in prepared)
    const head = f.git('rev-parse', 'HEAD')
    const path = join(f.root, '.views/.engine-v2/journal', `${prepared.plan.id}.json`)
    const before = readFileSync(path)
    context.barrier = async () => {
      entered()
      await paused
    }
    const publishing = new MemoryPublisher(f.engine, f.env).publish(prepared.plan, context)
    publication = publishing
    await atFence
    const barrier = await beginMemoryBarrier(f.root, f.context, {
      id: prepared.plan.id,
      digest: prepared.plan.digest,
    })
    let drained = false
    const joined = joinMemoryBarrier(f.root, f.context, barrier).then(() => {
      drained = true
    })
    await new Promise((done) => setImmediate(done))
    assert.equal(drained, false)
    release()
    const result = await publishing
    await joined
    assert.equal(result.mutated, false)
    assert.equal(f.git('rev-parse', 'HEAD'), head)
    assert.deepEqual(readFileSync(path), before)
    // The real archive owner may relocate evidence only AFTER this actual join.
    const quarantine = join(f.dir, 'quarantined-operation.json')
    renameSync(path, quarantine)
    await assert.rejects(
      f.engine.request(
        'journal',
        { plan: prepared.plan.id, digest: prepared.plan.digest, receipt: { stage: 'unknown' } },
        context,
      ),
      /retired|epoch/,
    )
    assert.equal(existsSync(path), false)
    assert.deepEqual(readFileSync(quarantine), before)
    assert.equal(existsSync(join(f.root, 'global/paused.md')), false)
  } finally {
    release()
    await f.close()
  }
})

function legacyText(
  store: ReturnType<typeof createMemoryStore>,
  view: Parameters<ReturnType<typeof createMemoryStore>['read']>[0],
  path: string,
) {
  const result = store.read(view, path)
  assert.ok('text' in result)
  return result.text
}
test('knowledge history follows current first-parent details, bounds pages and refuses unsupported Git', async () => {
  const f = fixture(0)
  try {
    const request = async (offset = 0) => {
      const { configHash } = await f.engine.request('config', {}, f.context)
      return f.engine.request(
        'knowledgeHistory',
        {
          project: 'project',
          expectedRevision: f.git('rev-parse', 'HEAD'),
          expectedConfigHash: configHash,
          offset,
        },
        f.context,
      )
    }
    const root = await request()
    assert.equal(root.entries.length, 1)
    assert.equal(root.entries[0].parent, null)
    assert.equal((await request(127)).entries.length, 0)
    f.git('branch', 'side')
    f.git('commit', '--allow-empty', '-m', 'PRIVATE_MAIN')
    const main = f.git('rev-parse', 'HEAD')
    f.git('checkout', 'side')
    f.git('commit', '--allow-empty', '-m', 'PRIVATE_SIDE')
    const side = f.git('rev-parse', 'HEAD')
    f.git('checkout', 'main')
    f.git('merge', '--no-ff', 'side', '-m', 'PRIVATE_MERGE')
    const merged = await request()
    assert.equal(merged.entries[0].parent, main)
    assert.equal(merged.entries.length, 3)
    assert.ok(!merged.entries.some((e) => e.revision === side))
    assert.equal(merged.entries[0].subject, 'PRIVATE_MERGE')
    assert.equal(merged.entries[0].changedFiles, 0)
    assert.equal(merged.entries[2].subject, 'Initialize private managed memory')
    assert.equal(merged.entries[2].changedFiles, 2)
    assert.doesNotMatch(JSON.stringify(merged), /PRIVATE_SIDE|fixture@example/)
    f.git('replace', merged.revision, main)
    await assert.rejects(request(), engineError())
    f.git('replace', '-d', merged.revision)
    writeFileSync(join(f.root, '.git', 'info', 'grafts'), `${merged.revision}\n`)
    await assert.rejects(request(), engineError())
    rmSync(join(f.root, '.git', 'info', 'grafts'))
    writeFileSync(join(f.root, '.git', 'shallow'), `${root.revision}\n`)
    await assert.rejects(request(), engineError())
    rmSync(join(f.root, '.git', 'shallow'))
    for (let i = 0; i < 126; i++) f.git('commit', '--allow-empty', '-m', 'PRIVATE_WINDOW')
    const first = await request()
    assert.equal(first.windowLimitReached, true)
    assert.equal(first.nextOffset, 32)
    const last = await request(127)
    assert.equal(last.entries.length, 1)
    assert.equal(last.nextOffset, null)
    assert.equal(last.windowLimitReached, true)
  } finally {
    await f.close()
  }
})

test('knowledge history resolves Git subjects and scoped counts, redacting cross-project and unknown updates', async () => {
  const f = fixture(0)
  try {
    const { configHash } = await f.engine.request('config', {}, f.context)
    const request = () =>
      f.engine.request(
        'knowledgeHistory',
        {
          project: 'project',
          expectedRevision: f.git('rev-parse', 'HEAD'),
          expectedConfigHash: configHash,
          offset: 0,
        },
        f.context,
      )
    const scopedPath = 'projects/project/reference/history.md'
    mkdirSync(join(f.root, scopedPath, '..'), { recursive: true })
    writeFileSync(join(f.root, scopedPath), 'synthetic')
    f.git('add', scopedPath)
    f.git('commit', '-m', 'Scoped update')
    let result = await request()
    assert.equal(result.entries[0].subject, 'Scoped update')
    assert.equal(result.entries[0].changedFiles, 1)
    assert.match(result.entries[0].diff!, /\+\+\+ projects\/project\/reference\/history\.md/)
    assert.match(result.entries[0].diff!, /\+synthetic/)
    assert.doesNotMatch(result.entries[0].diff!, /diff --git|--- a\/|\+\+\+ b\//)
    for (const path of [
      'projects/other/reference/private.md',
      'archives/other/private.md',
      'archives/legacy-v1-abcdef123456/deferred/other/private.md',
    ]) {
      mkdirSync(join(f.root, path, '..'), { recursive: true })
      writeFileSync(join(f.root, path), 'synthetic')
      writeFileSync(join(f.root, scopedPath), path)
      f.git('add', path, scopedPath)
      f.git('commit', '-m', `Cross-project subject ${path}`)
      result = await request()
      assert.equal(result.entries[0].subject, `Cross-project subject ${path}`)
      assert.equal(result.entries[0].changedFiles, 2)
      assert.match(result.entries[0].diff!, /\+synthetic/)
    }
    for (const path of [
      'archives/legacy-v1-pretend/global/private.md',
      'system/private.txt',
      'projects/project/arbitrary.bin',
      'unknown/private.md',
    ]) {
      mkdirSync(join(f.root, path, '..'), { recursive: true })
      writeFileSync(join(f.root, path), 'synthetic')
      writeFileSync(join(f.root, scopedPath), path)
      f.git('add', path, scopedPath)
      f.git('commit', '-m', `PRIVATE subject ${path}`)
      result = await request()
      assert.equal(result.entries[0].subject, 'Out-of-scope project update')
      assert.equal(result.entries[0].changedFiles, 1)
      assert.equal(result.entries[0].diff, '')
      assert.equal(result.entries[0].diffTruncated, false)
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE|private\.txt|arbitrary\.bin|unknown\//)
    }
  } finally {
    await f.close()
  }
})

test('knowledge history bounds multibyte diffs and redacts cross-scope renames and copies', async () => {
  const f = fixture(0)
  try {
    const { configHash } = await f.engine.request('config', {}, f.context)
    const request = () =>
      f.engine.request(
        'knowledgeHistory',
        {
          project: 'project',
          expectedRevision: f.git('rev-parse', 'HEAD'),
          expectedConfigHash: configHash,
          offset: 0,
        },
        f.context,
      )
    const path = 'projects/project/reference/large.md'
    const secondPath = 'projects/project/reference/second.md'
    mkdirSync(join(f.root, path, '..'), { recursive: true })
    for (let i = 0; i < 8; i++) {
      writeFileSync(join(f.root, path), `# ${i}\n${'😀'.repeat(2500)}\n`)
      writeFileSync(join(f.root, secondPath), `# second ${i}\n${'😀'.repeat(500)}\n`)
      f.git('add', path, secondPath)
      f.git('commit', '-m', `Scoped ${i}`)
    }
    const result = await request()
    assert.equal(result.entries.length, 9)
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 192 * 1024)
    assert.ok(result.entries.reduce((n, e) => n + Buffer.byteLength(e.diff!), 0) <= 128 * 1024)
    assert.match(result.entries[0].diff!, /\+\+\+ projects\/project\/reference\/large\.md/)
    assert.match(result.entries[0].diff!, /\+\+\+ projects\/project\/reference\/second\.md/)
    for (const entry of result.entries.slice(0, 8)) {
      assert.ok(Buffer.byteLength(entry.diff!) > 0)
      assert.ok(Buffer.byteLength(entry.diff!) <= 8192)
      assert.equal(entry.diffTruncated, true)
      assert.match(entry.diff!, /\+\+\+ projects\/project\/reference\/large\.md/)
      assert.match(entry.diff!, /\+\+\+ projects\/project\/reference\/second\.md/)
      assert.doesNotMatch(entry.diff!, /\ufffd|diff --git|--- a\/|\+\+\+ b\//)
    }
    assert.ok(Buffer.byteLength(result.entries[8].diff!) > 0)
    assert.equal(result.entries[8].diffTruncated, false)
    assert.deepEqual(await request(), result)
    const other = 'unknown/other/reference/PRIVATE.md'
    mkdirSync(join(f.root, other, '..'), { recursive: true })
    f.git('mv', path, other)
    f.git('commit', '-m', 'PRIVATE rename')
    let next = await request()
    assert.equal(next.entries[0].diff, '')
    assert.equal(next.entries[0].subject, 'Out-of-scope project update')
    writeFileSync(join(f.root, path), readFileSync(join(f.root, other)))
    writeFileSync(join(f.root, other), 'PRIVATE_OTHER_BODY\n')
    f.git('add', path, other)
    f.git('commit', '-m', 'PRIVATE copy')
    next = await request()
    assert.equal(next.entries[0].diff, '')
    assert.doesNotMatch(JSON.stringify(next), /PRIVATE/)
  } finally {
    await f.close()
  }
})

test('knowledge history refuses all path and source tombstones before revealing history details', async () => {
  const f = fixture(0)
  try {
    const { configHash } = await f.engine.request('config', {}, f.context)
    const request = () =>
      f.engine.request(
        'knowledgeHistory',
        {
          project: 'project',
          expectedRevision: f.git('rev-parse', 'HEAD'),
          expectedConfigHash: configHash,
          offset: 0,
        },
        f.context,
      )
    const ledgerPath = join(f.root, '.memory.json')
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'))
    ledger.forgottenPaths.push('global/private-marker.md')
    writeFileSync(ledgerPath, JSON.stringify(ledger))
    f.git('add', '.memory.json')
    f.git('commit', '-m', 'PRIVATE_PATH')
    await assert.rejects(request(), engineError({ reason: 'unknown', readInvalidation: 'forgetting' }))
    ledger.forgottenPaths = []
    for (const project of [null, 'project', 'another']) {
      ledger.forgottenSources = [{ project, source: 'PRIVATE_SOURCE' }]
      writeFileSync(ledgerPath, JSON.stringify(ledger))
      f.git('add', '.memory.json')
      f.git('commit', '-m', 'PRIVATE_SOURCE')
      await assert.rejects(request(), engineError({ reason: 'unknown', readInvalidation: 'forgetting' }))
    }
  } finally {
    await f.close()
  }
})

test('knowledge history rejects expected/final config, HEAD, cancellation and authority drift', async () => {
  for (const race of [
    'expected-head',
    'expected-config',
    'final-head',
    'final-config',
    'permission',
    'cancel',
  ]) {
    const f = fixture(0)
    try {
      const { configHash } = await f.engine.request('config', {}, f.context)
      const revision = f.git('rev-parse', 'HEAD')
      let gitChecks = 0
      const abort = new AbortController()
      const context: OperationContext = {
        signal: abort.signal,
        current: (targets) => {
          if (targets.kind === 'git' && ++gitChecks === 20) {
            if (race === 'final-head') f.git('commit', '--allow-empty', '-m', 'PRIVATE_DRIFT')
            if (race === 'final-config')
              writeFileSync(join(f.root, 'config.json'), JSON.stringify({ ...f.config, automatic: true }))
            if (race === 'cancel') abort.abort()
            if (race === 'permission') return false
          }
          return true
        },
      }
      await assert.rejects(
        f.engine.request(
          'knowledgeHistory',
          {
            project: 'project',
            expectedRevision: race === 'expected-head' ? 'a'.repeat(40) : revision,
            expectedConfigHash: race === 'expected-config' ? 'b'.repeat(64) : configHash,
            offset: 0,
          },
          context,
        ),
      )
    } finally {
      await f.close()
    }
  }
})

async function ready(f: ReturnType<typeof fixture>, view: string) {
  await f.engine.request('ready', { view }, f.context)
  const result = await f.engine.request('prepare', { view, reviewed: [] }, f.context)
  assert.ok('plan' in result)
  return result.plan
}
async function prepareManagement(f: ReturnType<typeof fixture>, action: 'init-project' | 'migrate-v2') {
  const staged = await f.engine.request('manage', { action, project: 'project' }, f.context)
  assert.ok('view' in staged)
  const prepared = await f.engine.request('prepare', { view: staged.view, reviewed: [] }, f.context)
  assert.ok('plan' in prepared)
  return prepared
}
async function read(f: ReturnType<typeof fixture>, view: string, path = 'Core.md') {
  return await f.engine.request('read', { view, selection: { path } }, f.context)
}

function blobFrame(body: Buffer, algorithm = 'sha1') {
  const oid = createHash(algorithm).update(`blob ${body.length}\0`).update(body).digest('hex')
  return {
    oid,
    size: body.length,
    raw: Buffer.concat([Buffer.from(`${oid} blob ${body.length}\n`), body, Buffer.from('\n')]),
  }
}

test('ABI2 directory listing orders committed children by latest edit', async () => {
  const f = fixture(0)
  try {
    const commit = (path: string, date: string) => {
      process.env.GIT_AUTHOR_DATE = date
      process.env.GIT_COMMITTER_DATE = date
      const view = f.store.createView('project', 120000, true)
      f.store.edit(view, path, null, `# ${path}\n`)
      f.store.integrate(view)
    }
    commit('reference/alpha.md', '2026-01-01T00:00:00Z')
    commit('reference/zeta.md', '2026-01-02T00:00:00Z')
    delete process.env.GIT_AUTHOR_DATE
    delete process.env.GIT_COMMITTER_DATE
    const page = (await f.engine.request(
      'headRead',
      { project: 'project', shared: true, selection: { path: 'reference' } },
      f.context,
    )) as { entries: { path: string }[] }
    assert.deepEqual(
      page.entries.map((entry) => entry.path),
      ['reference/zeta.md', 'reference/alpha.md'],
    )
  } finally {
    await f.close()
  }
})

test('ABI2 directory timestamps use the latest active descendant even with nonmonotonic commit dates', async () => {
  const f = fixture(0)
  try {
    for (const [path, date] of [
      ['reference/a/first.md', '2026-01-03T00:00:00Z'],
      ['reference/a/second.md', '2026-01-01T00:00:00Z'],
      ['reference/b/first.md', '2026-01-02T00:00:00Z'],
    ]) {
      process.env.GIT_AUTHOR_DATE = date
      process.env.GIT_COMMITTER_DATE = date
      const view = f.store.createView('project', 120000, true)
      f.store.edit(view, path, null, `# ${path}\n`)
      f.store.integrate(view)
    }
    delete process.env.GIT_AUTHOR_DATE
    delete process.env.GIT_COMMITTER_DATE
    const page = (await f.engine.request(
      'headRead',
      { project: 'project', shared: true, selection: { path: 'reference' } },
      f.context,
    )) as { directories: { path: string }[] }
    assert.deepEqual(
      page.directories.map((entry) => entry.path),
      ['reference/a', 'reference/b'],
    )
  } finally {
    await f.close()
  }
})

test('ABI2 directory reads page large descendant metadata below the transport cap', async () => {
  const f = fixture(0)
  try {
    const seed = f.store.createView('project', 120000, true)
    for (let i = 0; i < 80; i++)
      f.store.edit(
        seed,
        `reference/group/file-${i.toString().padStart(2, '0')}.md`,
        null,
        `---\nname: File ${i}\ndescription: ${'d'.repeat(3500)}${i}\n---\n# File ${i}\n`,
      )
    f.store.integrate(seed)
    const first = (await f.engine.request(
      'headRead',
      { project: 'project', shared: true, selection: { path: 'reference' } },
      f.context,
    )) as any
    assert.ok(Buffer.byteLength(JSON.stringify(first)) < transportLimits.reply)
    assert.equal(first.offset, 0)
    assert.equal(first.limit, 32)
    assert.equal(first.entries.length, 32)
    assert.equal(first.total, 80)
    assert.equal(first.nextOffset, 32)
    const second = (await f.engine.request(
      'headRead',
      {
        project: 'project',
        shared: true,
        selection: { path: 'reference', offset: first.nextOffset, limit: 32 },
      },
      f.context,
    )) as any
    assert.equal(second.offset, 32)
    assert.equal(second.entries.length, 32)
    assert.equal(second.nextOffset, 64)
    assert.ok(
      first.entries.every((entry: any) => !second.entries.some((next: any) => next.path === entry.path)),
    )
    const final = (await f.engine.request(
      'headRead',
      {
        project: 'project',
        shared: true,
        selection: { path: 'reference', offset: second.nextOffset, limit: 32 },
      },
      f.context,
    )) as any
    assert.equal(final.entries.length, 16)
    assert.equal(final.nextOffset, undefined)
    assert.equal(final.truncated, true)
  } finally {
    await f.close()
  }
})

test('cold Git batch framing is byte-exact, ordered, hashed and strict UTF-8 with fixed bounds', () => {
  const a = blobFrame(Buffer.from('# First 😀\u2028\u2029\n'))
  const b = blobFrame(Buffer.from('\ufeff# BOM retained\n'), 'sha256')
  const raw = Buffer.concat([a.raw, b.raw, a.raw])
  assert.deepEqual(parseGitBlobs(raw, [a, b, a]), [
    '# First 😀\u2028\u2029\n',
    '\ufeff# BOM retained\n',
    '# First 😀\u2028\u2029\n',
  ])
  const empty = blobFrame(Buffer.alloc(0))
  const crlf = blobFrame(Buffer.from('# CRLF\r\nSecond\r\n'))
  assert.deepEqual(gitBlobBatches([]), [], 'cache-hit/no-cold entries never schedule a native batch')
  assert.deepEqual(
    gitBlobBatches(Array(33).fill(empty)).map((batch) => batch.length),
    [32, 1],
  )
  assert.deepEqual(
    parseGitBlobs(Buffer.concat(Array(32).fill(empty.raw)), Array(32).fill(empty)),
    Array(32).fill(''),
  )
  assert.deepEqual(parseGitBlobs(crlf.raw, [crlf]), ['# CRLF\r\nSecond\r\n'])
  const header = `${a.oid} blob ${a.size}\n`
  for (const broken of [
    Buffer.from(`${a.oid} missing\n`),
    Buffer.from(a.raw.toString().replace(' blob ', ' tree ')),
    Buffer.from(a.raw.toString().replace(a.oid, '0'.repeat(40))),
    Buffer.from(a.raw.toString().replace(` ${a.size}\n`, ` ${a.size + 1}\n`)),
    Buffer.from(a.raw.toString().replace(` ${a.size}\n`, ` 0${a.size}\n`)),
    Buffer.from(`${a.oid} blob 9007199254740992\n`),
    a.raw.subarray(0, header.length - 1),
    a.raw.subarray(0, header.length + a.size - 1),
    a.raw.subarray(0, -1),
    Buffer.concat([a.raw.subarray(0, -1), Buffer.from('x')]),
    Buffer.concat([a.raw, Buffer.from('\n')]),
    Buffer.concat([a.raw, a.raw]),
    Buffer.concat([b.raw, a.raw]),
  ])
    assert.throws(() => parseGitBlobs(broken, [a]), /certification/i)
  const corrupt = Buffer.from(a.raw)
  corrupt[header.length + 2] ^= 1
  assert.throws(() => parseGitBlobs(corrupt, [a]), /hash/)
  assert.throws(() => parseGitBlobs(a.raw, [a, b]), /header/)
  for (const bytes of [
    [0xc0, 0xaf, 10],
    [0xed, 0xa0, 0x80, 10],
    [0xf0, 0x9f, 10],
  ]) {
    const invalid = blobFrame(Buffer.from(bytes))
    assert.throws(() => parseGitBlobs(invalid.raw, [invalid]), /encoded data/)
  }
  const max = blobFrame(Buffer.alloc(262144, 97))
  assert.equal(gitBlobLimits.entries, 32)
  assert.equal(gitBlobLimits.bytes, 1048576)
  assert.deepEqual(
    gitBlobBatches(Array(33).fill(a)).map((batch) => batch.length),
    [32, 1],
  )
  assert.deepEqual(
    gitBlobBatches([...Array(4).fill(max), a]).map((batch) => batch.length),
    [4, 1],
  )
  assert.equal(parseGitBlobs(Buffer.concat(Array(4).fill(max.raw)), Array(4).fill(max)).length, 4)
  assert.throws(() => parseGitBlobs(Buffer.alloc(0), Array(33).fill(a)), /bound/)
  assert.throws(() => parseGitBlobs(Buffer.alloc(0), [...Array(4).fill(max), a]), /bound/)
  assert.throws(() => parseGitBlobs(Buffer.alloc(2 * 1024 * 1024 + 1), [a]), /bound/)
  assert.throws(() => parseGitBlobs(Buffer.alloc(0), []), /bound/)
  for (const entry of [
    { ...a, oid: a.oid.slice(1) },
    { ...a, size: -1 },
    { ...a, size: NaN },
    { ...a, size: 262145 },
    { ...a, size: Number.MAX_SAFE_INTEGER + 1 },
  ])
    assert.throws(() => gitBlobBatches([entry]), /Invalid/)
})

test('cold 286 paths use nine native batches with all-member physical checkpoints; warm certification is body-free', async () => {
  const f = fixture(284)
  try {
    const trace = join(f.dir, 'git-trace.jsonl')
    const engine = new MemoryDataEngine(f.root, { ...f.env, GIT_TRACE2_EVENT: trace })
    const groups = new Map<string, Set<string>>()
    const check: Check = async ({ kind, physical, logical }) => {
      if (kind !== 'git' || logical.length < 2) return
      assert.ok(logical.length <= 32)
      const key = JSON.stringify(logical)
      const seen = groups.get(key) ?? new Set<string>()
      for (const path of physical) seen.add(path)
      groups.set(key, seen)
    }
    const signal = new AbortController().signal
    const page = await engine.execute(
      'headRead',
      { project: 'project', shared: true, selection: { path: 'Core.md' } },
      check,
      signal,
    )
    assert.equal(page.text, '# Core\nSynthetic identity.\n')
    const cold = await engine.execute('stats', {}, check, signal)
    const starts = () =>
      readFileSync(trace, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter((event) => event.event === 'start')
    assert.equal(starts().filter((event) => event.argv.slice(-2).join(' ') === 'cat-file --batch').length, 9)
    assert.equal(
      starts().filter((event) => event.argv.includes('cat-file') && event.argv.includes('blob')).length,
      1,
      'only selected body uses individual cat-file',
    )
    assert.equal(groups.size, 9)
    assert.equal(
      [...groups.keys()].reduce((n, key) => n + JSON.parse(key).length, 0),
      286,
    )
    const objectDirectory = join(f.root, '.git/objects')
    const objects = readdirSync(objectDirectory)
      .filter((name) => /^[a-f0-9]{2}$/.test(name))
      .flatMap((name) =>
        readdirSync(join(objectDirectory, name)).map((file) => join(objectDirectory, name, file)),
      )
    for (const targets of groups.values()) {
      assert.ok(targets.has(join(f.root, '.git/config')))
      for (const object of objects)
        assert.ok(
          targets.has(object),
          'every batch freshly checks every physical Git object with all logical members',
        )
    }
    assert.equal(cold.certifications, 286)
    assert.equal(Object.keys(cold.blobReads).length, 286)
    assert.equal(cold.gitCalls, 14)
    await engine.execute(
      'headRead',
      { project: 'project', shared: true, selection: { path: 'Core.md' } },
      check,
      signal,
    )
    const warm = await engine.execute('stats', {}, check, signal)
    assert.equal(warm.gitCalls - cold.gitCalls, 5)
    assert.equal(warm.certifications, cold.certifications)
    for (const [path, count] of Object.entries(cold.blobReads))
      assert.equal(warm.blobReads[path], count + (path === 'Core.md' ? 1 : 0))
    assert.equal(starts().filter((event) => event.argv.slice(-2).join(' ') === 'cat-file --batch').length, 9)
  } finally {
    await f.close()
  }
})

test('cold loose and packed repeated OIDs remain separate per-path certificates and source checks', async () => {
  const f = fixture(0)
  try {
    const view = f.store.createView('project', 120000, true)
    for (let i = 0; i < 34; i++)
      f.store.edit(view, `global/repeated-${i}.md`, null, '# Identical 😀\n', [`source-${i}`])
    f.store.integrate(view)
    for (const packed of [false, true]) {
      if (packed) f.git('gc', '--prune=now')
      const engine = new MemoryDataEngine(f.root, f.env)
      const signal = new AbortController().signal
      const check: Check = async () => {}
      const result = await engine.execute(
        'headRead',
        { project: 'project', shared: true, selection: { path: 'global/repeated-33.md' } },
        check,
        signal,
      )
      assert.equal(result.hash, digest('# Identical 😀\n'))
      assert.deepEqual(result.sources, ['source-33'])
      const stats = await engine.execute('stats', {}, check, signal)
      assert.equal(stats.certifications, 36)
      assert.equal(Object.keys(stats.blobReads).length, 36)
      assert.equal(stats.gitCalls, 7)
      const other = await engine.execute(
        'headRead',
        { project: 'project', shared: true, selection: { path: 'global/repeated-0.md' } },
        check,
        signal,
      )
      assert.deepEqual(other.sources, ['source-0'], 'identical cached OID does not share per-path sources')
      await assert.rejects(
        engine.execute(
          'headRead',
          { project: 'project', shared: true, selection: { path: 'Core.md' } },
          async ({ logical }) => {
            if (logical.includes('global/repeated-17.md')) throw Error('Intended cached-path denial')
          },
          signal,
        ),
        /cached-path denial/,
      )
      const warm = await engine.execute('stats', {}, check, signal)
      assert.equal(warm.certifications, 36)
      assert.equal(
        warm.gitCalls - stats.gitCalls,
        8,
        'warm read plus denied warm read tree metadata only; no batch spawn',
      )
    }
  } finally {
    await f.close()
  }
})

test('inter-batch logical and individual physical revocation stop before next native batch or exposure', async () => {
  const f = fixture(65)
  try {
    const objectDir = readdirSync(join(f.root, '.git/objects')).find((name) => /^[a-f0-9]{2}$/.test(name))!
    const physicalTarget = join(
      f.root,
      '.git/objects',
      objectDir,
      readdirSync(join(f.root, '.git/objects', objectDir))[0],
    )
    for (const target of [0, 15, 31, 'physical'] as const) {
      const engine = new MemoryDataEngine(f.root, f.env)
      let first = ''
      let second = ''
      let denied = false
      let revoked = false
      const check: Check = async ({ kind, logical, physical }) => {
        if (kind !== 'git' || logical.length < 2) return
        const key = JSON.stringify(logical)
        first ||= key
        if (key === first) return
        second ||= key
        assert.equal(key, second, 'no later batch reached')
        if (!revoked) {
          await delay(0)
          revoked = true
        }
        if (
          target === 'physical'
            ? physical.includes(physicalTarget)
            : logical.includes(JSON.parse(second)[target])
        ) {
          denied = true
          throw Error('Intended unit revocation')
        }
      }
      await assert.rejects(
        engine.execute(
          'headRead',
          { project: 'project', shared: true, selection: { path: 'Core.md' } },
          check,
          new AbortController().signal,
        ),
        (error: unknown) => {
          assert.ok(error instanceof Error)
          assert.equal(error.message, 'Memory operation unavailable')
          assert.deepEqual(memoryFailureCode(error), { reason: 'unknown', failureStage: 'certify-blobs' })
          return true
        },
      )
      assert.equal(denied, true)
      const stats = await engine.execute('stats', {}, async () => {}, new AbortController().signal)
      assert.equal(stats.certifications, 32)
      assert.equal(stats.gitCalls, 4, 'second native cat-file never started after denial')
    }
  } finally {
    await f.close()
  }
})

test('cold read final config, HEAD and current-authority barriers remain effective', async () => {
  const f = fixture(33)
  try {
    for (const mutation of ['config', 'HEAD', 'authority']) {
      const engine = new MemoryDataEngine(f.root, f.env)
      const batches = new Set<string>()
      let selected = false
      let changed = false
      const configPath = join(f.root, 'config.json')
      const originalConfig = readFileSync(configPath, 'utf8')
      const check: Check = async ({ kind, logical }) => {
        if (kind === 'git' && logical.length > 1) batches.add(JSON.stringify(logical))
        if (batches.size === 2 && kind === 'git' && logical.length === 1 && logical[0] === 'Core.md')
          selected = true
        if (selected && !changed) {
          await delay(0)
          changed = true
          if (mutation === 'config')
            writeFileSync(configPath, JSON.stringify({ ...JSON.parse(originalConfig), automatic: true }))
          else if (mutation === 'HEAD') f.git('commit', '--allow-empty', '-m', 'Synthetic final HEAD change')
          else throw Error('Intended current-authority revocation')
        }
      }
      try {
        await assert.rejects(
          engine.execute(
            'headRead',
            { project: 'project', shared: true, selection: { path: 'Core.md' } },
            check,
            new AbortController().signal,
          ),
          /current revision changed|current-authority revocation/,
        )
        assert.equal(changed, true)
      } finally {
        writeFileSync(configPath, originalConfig)
      }
    }
  } finally {
    await f.close()
  }
})

test('bounded LF protocol preserves Unicode separators and rejects oversized framing', () => {
  const messages: unknown[] = []
  const frames = new Frames(100, (message) => messages.push(message))
  const text = 'a\u2028b\u2029😀'
  const raw = encode({ text }, 100)
  for (const byte of raw) frames.push(Buffer.from([byte]))
  assert.deepEqual(messages, [{ text }])
  assert.throws(() => new Frames(5, () => {}).push(Buffer.from('123456')), /bound/)
  assert.throws(() => encode({ text: 'x'.repeat(100) }, 10), /bound/)
  const env = engineEnvironment({
    HOME: '/synthetic',
    PATH: '/bin',
    OPENAI_API_KEY: 'not-real',
    PI_AGENT_DIR: '/forbidden',
    GIT_INDEX_FILE: '/forbidden',
  })
  assert.equal(env.OPENAI_API_KEY, undefined)
  assert.equal(env.PI_AGENT_DIR, undefined)
  assert.equal(env.GIT_INDEX_FILE, undefined)
})

// Synthetic old-format evidence only. This is not an installed old-binary or real-Pi acceptance test.
async function fullOldDraftFixture(f: ReturnType<typeof fixture>, journalCount = 22) {
  const active = await f.engine.request('create', { project: 'project', shared: true }, f.context)
  const seed = new MemoryDataEngine(f.root, f.env)
  const allow = async () => {}
  const signal = new AbortController().signal
  const seedView = await seed.execute('create', { project: 'project', shared: true }, allow, signal)
  await seed.execute('ready', { view: seedView.view }, allow, signal)
  const prepared = await seed.execute('prepare', { view: seedView.view, reviewed: [] }, allow, signal)
  assert.ok('plan' in prepared)
  const folder = join(f.root, '.views', '.engine-v2')
  const draftFolder = join(folder, 'drafts')
  const template = parseDraft(readFileSync(join(draftFolder, `${active.view}.json`), 'utf8'))
  while (readdirSync(draftFolder).length < 64) {
    const draft = { ...template, id: randomUUID(), state: 'cancelled' }
    writeFileSync(join(draftFolder, `${draft.id}.json`), `${JSON.stringify(draft)}\n`, { mode: 0o600 })
  }
  const journal = join(folder, 'journal')
  const record = parseOperation(readFileSync(join(journal, `${prepared.plan.id}.json`), 'utf8'))
  for (let index = 0; index < journalCount; index++) {
    const copy = structuredClone(record)
    if (index) {
      const { digest: ignored, ...metadata } = copy.immutable.plan
      metadata.id = randomUUID()
      copy.immutable.plan = { ...metadata, digest: digest(JSON.stringify(metadata)) }
      copy.immutableHash = digest(JSON.stringify(copy.immutable))
    }
    copy.receipt = { stage: 'not_committed_dirty' }
    const raw = `${JSON.stringify(copy)}\n`
    parseOperation(raw)
    writeFileSync(join(journal, `${copy.immutable.plan.id}.json`), raw, { mode: 0o600 })
  }
  const evidence = new Map<string, Buffer>()
  for (const directory of [draftFolder, journal])
    for (const name of readdirSync(directory))
      evidence.set(join(directory, name), readFileSync(join(directory, name)))
  return { active, draftFolder, journal, folder, record, evidence }
}

for (const variant of ['pre-lock', 'after-lock', 'no-proof', 'revoked'] as const) {
  test(`foreign HEAD publication lifecycle proof: ${variant}`, async () => {
    const f = fixture(0)
    const observer = new MemoryEngineController(f.root, f.env)
    try {
      const plan = await recoveryPlan(f)
      const path = join(f.root, '.views/.engine-v2/journal', `${plan.id}.json`)
      // Disposable fixture: a separate writer wins before this publisher's lock mutation.
      const later = f.store.createView('project', 120000, true)
      f.store.edit(later, 'global/later.md', null, '# Later committed knowledge\n', [])
      f.store.integrate(later)
      const head = f.git('rev-parse', 'HEAD')
      const before = readFileSync(path)
      if (variant === 'pre-lock' || variant === 'revoked') {
        let live = true
        const result = await new MemoryPublisher(f.engine, f.env).publish(plan, {
          current: () => live,
          barrier: async () => {
            if (variant === 'revoked') live = false
          },
        })
        assert.equal(result.stage, variant === 'revoked' ? 'unknown' : 'not_committed_dirty')
        assert.equal(result.mutated, false)
        assert.equal(result.commitStarted, false)
        assert.equal(result.lockRetained, false)
        if (variant === 'revoked') assert.deepEqual(readFileSync(path), before)
        await assert.rejects(new MemoryPublisher(f.engine, f.env).publish(plan, f.context))
        const recovered = await new MemoryPublisher(observer, f.env).reconcileExisting(
          plan.id,
          plan.digest,
          f.context,
        )
        assert.equal(recovered.stage, 'not_committed_dirty')
        const next = await observer.request('create', { project: 'project', shared: true }, f.context)
        assert.ok(next.view, 'settled pre-lock failure does not poison subsequent writes')
      } else {
        if (variant === 'after-lock') {
          const executor = reserveExecutor(f.root, plan)
          executor.beginLock()
          executor.seal()
        }
        const record = parseOperation(before.toString())
        record.sequence = 3
        record.receipt = { stage: 'unknown' }
        writeFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 })
        const result = await new MemoryPublisher(observer, f.env).reconcileExisting(
          plan.id,
          plan.digest,
          f.context,
        )
        assert.equal(result.stage, 'unknown')
      }
      assert.equal(f.git('rev-parse', 'HEAD'), head)
      assert.equal(f.git('status', '--porcelain'), '')
      assert.equal(existsSync(join(f.root, '.lock')), false)
      assert.equal(readFileSync(join(f.root, 'global/later.md'), 'utf8'), '# Later committed knowledge\n')
    } finally {
      await observer.close()
      await f.close()
    }
  })
}

for (const variant of ['contention', 'after-mkdir-authority', 'after-mkdir-eexist'] as const) {
  test(`publication exact mkdir lifecycle: ${variant}`, async () => {
    const f = fixture(0)
    try {
      const plan = await recoveryPlan(f)
      const lock = join(f.root, '.lock')
      const ownerPath = join(lock, 'owner.json')
      if (variant === 'contention') {
        await acquireOperationLock(f.root, randomUUID(), 'a'.repeat(64), randomUUID(), f.context)
        const nonce = randomUUID()
        await assert.rejects(
          acquireOperationLock(f.root, plan.id, plan.digest, nonce, f.context),
          (error) => {
            assert.equal(operationLockContended(error, f.root, plan.id, plan.digest, 'invented'), false)
            assert.equal(operationLockContended(error, f.root, plan.id, plan.digest, nonce), true)
            assert.equal(operationLockContended(error, f.root, plan.id, plan.digest, nonce), false)
            return true
          },
        )
        writeFileSync(join(f.root, 'Core.md'), '# Another executor is writing\n')
      }
      const beforeOwner = existsSync(ownerPath) ? readFileSync(ownerPath) : undefined
      const result = await new MemoryPublisher(f.engine, f.env).publish(plan, {
        current: (targets) => {
          if (variant === 'after-mkdir-authority' && existsSync(lock) && targets.physical.length) return false
          if (variant === 'after-mkdir-eexist' && existsSync(lock) && !existsSync(ownerPath))
            writeFileSync(ownerPath, 'ambiguous post-mkdir evidence', { mode: 0o600 })
          return true
        },
      })
      assert.equal(result.stage, variant === 'contention' ? 'not_committed_dirty' : 'unknown')
      assert.equal(result.mutated, false)
      assert.equal(result.commitStarted, false)
      assert.equal(result.lockRetained, variant !== 'contention')
      assert.equal(existsSync(lock), true, 'never remove the foreign or uncertain lock')
      if (beforeOwner) assert.deepEqual(readFileSync(ownerPath), beforeOwner)
      assert.equal(
        operationLockContended(
          Object.assign(Error('fake'), { code: 'EEXIST' }),
          f.root,
          plan.id,
          plan.digest,
          randomUUID(),
        ),
        false,
      )
      // No-proof and after-lock recovery cannot use a later clean HEAD as outcome truth.
      if (variant !== 'contention') {
        rmSync(lock, { recursive: true }) // fixture-only cooperative offline removal
        const later = f.store.createView('project', 120000, true)
        f.store.edit(later, 'global/later.md', null, '# Later\n', [])
        f.store.integrate(later)
        const recovered = await new MemoryPublisher(f.engine, f.env).reconcileExisting(
          plan.id,
          plan.digest,
          f.context,
        )
        assert.equal(recovered.stage, 'unknown')
      }
    } finally {
      await f.close()
    }
  })
}

test('paused empty-plan publisher blocks fresh-controller admission with a nonterminal journal', async () => {
  const f = fixture(0)
  const newer = new MemoryEngineController(f.root, f.env)
  let resume!: () => void
  let reached!: () => void
  const paused = new Promise<void>((resolve) => {
    reached = resolve
  })
  const gate = new Promise<void>((resolve) => {
    resume = resolve
  })
  let pending: ReturnType<MemoryPublisher['publish']> | undefined
  try {
    const newView = await newer.request('create', { project: 'project', shared: true }, f.context)
    await newer.request(
      'edit',
      {
        view: newView.view,
        path: 'global/new.md',
        expectedHash: null,
        text: '# New canonical knowledge\n',
        sources: [],
      },
      f.context,
    )
    await newer.request('ready', { view: newView.view }, f.context)
    const oldView = await f.engine.request('create', { project: 'project', shared: true }, f.context)
    const oldPlan = await ready(f, oldView.view)
    assert.equal(oldPlan.changes.length, 0)
    const journalPath = join(f.root, '.views', '.engine-v2', 'journal', `${oldPlan.id}.json`)
    const before = readFileSync(journalPath)
    assert.equal(parseOperation(before.toString()).receipt.stage, 'prepared')
    let barriers = 0
    pending = new MemoryPublisher(f.engine, f.env).publish(oldPlan, {
      ...f.context,
      barrier: async () => {
        if (++barriers === 2) {
          reached()
          await gate
        }
      },
    })
    await paused // initial fence has passed; no lock has been attempted
    assert.equal(existsSync(join(f.root, '.lock')), false)
    // The prepared record uses the same durable parser as retained legacy evidence.
    // A second controller must not admit either a fresh draft or an already-ready draft.
    await assert.rejects(
      newer.request('create', { project: 'project', shared: true }, f.context),
      engineError({ reason: 'publication-blocked' }),
    )
    await assert.rejects(
      newer.request('prepare', { view: newView.view, reviewed: [] }, f.context),
      engineError({ reason: 'publication-blocked' }),
    )
    assert.deepEqual(readFileSync(journalPath), before, 'refused admission preserves old intent')
    assert.equal(f.git('rev-parse', 'HEAD'), oldPlan.current)
    assert.equal(existsSync(join(f.root, 'global/new.md')), false)
    resume()
    const oldResult = await pending
    assert.equal(oldResult.stage, 'reconciled_committed')
    assert.equal(oldResult.mutated, false)
    assert.equal(oldResult.commitStarted, false)
    assert.equal(oldResult.lockRetained, false)
    assert.equal(existsSync(join(f.root, '.lock')), false)
    assert.equal(f.git('rev-parse', 'HEAD'), oldPlan.current)
    const record = parseOperation(readFileSync(journalPath, 'utf8'))
    assert.equal(record.receipt.stage, 'reconciled_committed')
    // Once the genuine no-op executor has drained, new publication can proceed.
    const prepared = await newer.request('prepare', { view: newView.view, reviewed: [] }, f.context)
    assert.ok('plan' in prepared)
    const publication = await new MemoryPublisher(newer, f.env).publish(prepared.plan, f.context)
    assert.equal(publication.stage, 'reconciled_committed')
    assert.equal(publication.lockRetained, false)
    assert.notEqual(f.git('rev-parse', 'HEAD'), oldPlan.current)
    assert.equal(f.git('show', 'HEAD:global/new.md'), '# New canonical knowledge')
    assert.equal(readFileSync(join(f.root, 'global/new.md'), 'utf8'), '# New canonical knowledge\n')
    assert.equal(f.git('status', '--porcelain', '--untracked-files=no'), '')
    assert.equal(existsSync(join(f.root, '.lock')), false)
  } finally {
    resume()
    await pending
    await newer.close()
    await f.close()
  }
})

test('artificial exempt publication leaves paused empty-plan publisher unknown with its lock retained', async () => {
  const f = fixture(0)
  let resume!: () => void
  let reached!: () => void
  const paused = new Promise<void>((resolve) => {
    reached = resolve
  })
  const gate = new Promise<void>((resolve) => {
    resume = resolve
  })
  let pending: ReturnType<MemoryPublisher['publish']> | undefined
  try {
    const oldView = await f.engine.request('create', { project: 'project', shared: true }, f.context)
    const oldPlan = await ready(f, oldView.view)
    assert.equal(oldPlan.changes.length, 0)
    const journalPath = join(f.root, '.views', '.engine-v2', 'journal', `${oldPlan.id}.json`)
    const before = readFileSync(journalPath)
    assert.equal(parseOperation(before.toString()).receipt.stage, 'prepared')
    let barriers = 0
    pending = new MemoryPublisher(f.engine, f.env).publish(oldPlan, {
      ...f.context,
      barrier: async () => {
        if (++barriers === 2) {
          reached()
          await gate
        }
      },
    })
    await paused
    assert.equal(existsSync(join(f.root, '.lock')), false)
    // Deliberately artificial HEAD advancement in this disposable fixture only.
    // The legacy store helper produces a valid corpus/ledger commit without implementing
    // the hypothetical upgraded admission exemption or changing production admission.
    const synthetic = f.store.createView('project', 120000, true)
    f.store.edit(synthetic, 'global/new.md', null, '# New canonical knowledge\n', ['synthetic'])
    f.store.integrate(synthetic)
    const newHead = f.git('rev-parse', 'HEAD')
    const newCore = readFileSync(join(f.root, 'Core.md'))
    const newLedger = readFileSync(join(f.root, '.memory.json'))
    assert.notEqual(newHead, oldPlan.current)
    assert.equal(f.git('rev-parse', 'HEAD^'), oldPlan.current)
    assert.deepEqual(readFileSync(journalPath), before, 'artificial publication preserves prepared intent')
    assert.equal(existsSync(join(f.root, '.lock')), false)
    resume()
    const result = await pending
    assert.equal(result.stage, 'unknown')
    assert.equal(result.mutated, false)
    assert.equal(result.commitStarted, false)
    assert.equal(result.lockRetained, true)
    assert.equal(f.git('rev-parse', 'HEAD'), newHead)
    assert.equal(f.git('show', 'HEAD:global/new.md'), '# New canonical knowledge')
    assert.equal(readFileSync(join(f.root, 'global/new.md'), 'utf8'), '# New canonical knowledge\n')
    assert.deepEqual(readFileSync(join(f.root, 'Core.md')), newCore)
    assert.deepEqual(readFileSync(join(f.root, '.memory.json')), newLedger)
    assert.equal(f.git('status', '--porcelain', '--untracked-files=no'), '')
    const owner = JSON.parse(readFileSync(join(f.root, '.lock/owner.json'), 'utf8'))
    assert.equal(owner.operation, oldPlan.id)
    assert.equal(owner.digest, oldPlan.digest)
    const record = parseOperation(readFileSync(journalPath, 'utf8'))
    assert.equal(record.receipt.stage, 'unknown')
    assert.equal(record.receipt.detail, 'HEAD differs from exact expected ancestry/tree/ledger')
    assert.equal(record.sequence, 2, 'lock claim followed by unknown reconciliation journal')
    assert.deepEqual(record.owner, owner)
  } finally {
    resume()
    await pending
    await f.close()
  }
})

test('overflow admission preserves full old-format evidence and active handle; shared publication, cutoff and authority', async () => {
  const f = fixture(0)
  const upgraded = new MemoryEngineController(f.root, f.env)
  try {
    const legacy = await fullOldDraftFixture(f)
    const oldPid = f.engine.pid
    const original = await read(f, legacy.active.view, 'Core.md')
    const { view } = await upgraded.request('create', { project: 'project', shared: true }, f.context)
    const overflow = join(legacy.folder, 'overflow-drafts')
    assert.equal(parseDraft(readFileSync(join(overflow, `${view}.json`), 'utf8')).id, view)
    const capacity = await upgraded.request('capacityDiagnostic', {}, f.context)
    assert.equal(capacity.namespaces.drafts.admission, 'available')
    assert.equal(capacity.namespaces.overflowDrafts?.matching, 1)
    assert.equal(capacity.namespaces.overflowSlots?.matching, 1)
    assert.equal(capacity.derived.retainedViews.matching, 64)
    assert.deepEqual(capacity.blockers.doctor, [])
    await upgraded.request(
      'edit',
      {
        view,
        path: 'global/overflow.md',
        expectedHash: null,
        text: '# Overflow\nSynthetic new knowledge.\n',
        sources: [],
      },
      f.context,
    )
    await upgraded.request('ready', { view }, f.context)
    const prepared = await upgraded.request('prepare', { view, reviewed: [] }, f.context)
    assert.ok('plan' in prepared)
    assert.equal(
      (await new MemoryPublisher(upgraded, f.env).publish(prepared.plan, f.context)).stage,
      'reconciled_committed',
    )
    assert.equal(f.git('show', 'HEAD:global/overflow.md'), '# Overflow\nSynthetic new knowledge.')
    assert.equal((await read(f, legacy.active.view, 'Core.md')).text, original.text)
    assert.equal(f.engine.pid, oldPid, 'existing controller was never replaced/reloaded')
    assert.equal(readdirSync(legacy.draftFolder).length, 64)
    for (const [path, bytes] of legacy.evidence) assert.deepEqual(readFileSync(path), bytes)
    // The unchanged canonical durable-record parser accepts the shared journal.
    for (const name of readdirSync(legacy.journal))
      parseOperation(readFileSync(join(legacy.journal, name), 'utf8'))
    const doctor = await upgraded.request('manage', { action: 'doctor', project: 'project' }, f.context)
    assert.ok('doctor' in doctor)
    assert.equal(doctor.doctor.views, 65)
    const palace = await upgraded.request('manage', { action: 'palace', project: 'project' }, f.context)
    assert.ok('palace' in palace)
    assert.equal((palace.palace.views as { total: number }).total, 65)
    assert.equal((await upgraded.request('retainedDraftPreview', {}, f.context)).observed.examined, 65)
    const beforeDenied = readdirSync(join(overflow, 'slots')).length
    await assert.rejects(
      upgraded.request(
        'create',
        { project: 'project' },
        {
          current: (targets) => !targets.physical.some((path) => path.includes('overflow-drafts')),
        },
      ),
    )
    assert.equal(readdirSync(join(overflow, 'slots')).length, beforeDenied)
    const allocated = await Promise.all([
      f.engine.request('create', { project: 'project' }, f.context),
      upgraded.request('create', { project: 'project' }, f.context),
    ])
    assert.notEqual(allocated[0].view, allocated[1].view)
    assert.equal(readdirSync(join(overflow, 'slots')).length, 3)
    assert.equal(readdirSync(overflow).filter((name) => name.endsWith('.json')).length, 3)
    const template = parseOperation(readFileSync(join(legacy.journal, `${prepared.plan.id}.json`), 'utf8'))
    while (readdirSync(legacy.journal).length < 32) {
      const copy = structuredClone(template)
      const { digest: ignored, ...metadata } = copy.immutable.plan
      metadata.id = randomUUID()
      copy.immutable.plan = { ...metadata, digest: digest(JSON.stringify(metadata)) }
      copy.immutableHash = digest(JSON.stringify(copy.immutable))
      copy.owner = null
      const raw = `${JSON.stringify(copy)}\n`
      parseOperation(raw)
      writeFileSync(join(legacy.journal, `${metadata.id}.json`), raw, { mode: 0o600 })
    }
    await assert.rejects(
      upgraded.request('create', { project: 'project' }, f.context),
      engineError({ reason: 'capacity' }),
    )
    await upgraded.request('ready', { view: allocated[1].view }, f.context)
    await assert.rejects(
      upgraded.request('prepare', { view: allocated[1].view, reviewed: [] }, f.context),
      engineError({ reason: 'capacity' }),
    )
    assert.equal(readdirSync(legacy.journal).length, 32)
    assert.equal(readdirSync(join(overflow, 'slots')).length, 3)
    assert.equal((await read(f, legacy.active.view, 'Core.md')).text, original.text)
  } finally {
    await upgraded.close()
    await f.close()
  }
})

test('overflow exclusive admission is bounded across two controllers and crash holes are never reclaimed', async () => {
  const f = fixture(0)
  const other = new MemoryEngineController(f.root, f.env)
  try {
    const legacy = await fullOldDraftFixture(f)
    const overflow = join(legacy.folder, 'overflow-drafts')
    const slots = join(overflow, 'slots')
    mkdirSync(slots, { recursive: true, mode: 0o700 })
    // A crash immediately after reservation permanently consumes one slot, with no owner or draft.
    mkdirSync(join(slots, '00'), { mode: 0o700 })
    const ids = new Set<string>()
    for (let index = 0; index < 15; index++) {
      const pair = await Promise.all([
        f.engine.request('create', { project: 'project' }, f.context),
        other.request('create', { project: 'project' }, f.context),
      ])
      for (const { view } of pair) ids.add(view)
    }
    const last = await Promise.allSettled([
      f.engine.request('create', { project: 'project' }, f.context),
      other.request('create', { project: 'project' }, f.context),
    ])
    assert.equal(last.filter((result) => result.status === 'fulfilled').length, 1)
    for (const result of last) if (result.status === 'fulfilled') ids.add(result.value.view)
    assert.equal(ids.size, 31)
    assert.equal(readdirSync(slots).length, 32)
    assert.equal(readdirSync(overflow).filter((name) => name.endsWith('.json')).length, 31)
    assert.equal(existsSync(join(slots, '00', 'owner')), false)
    const fresh = new MemoryEngineController(f.root, f.env)
    try {
      await assert.rejects(
        fresh.request('create', { project: 'project' }, f.context),
        engineError({ reason: 'capacity' }),
      )
      await assert.rejects(
        fresh.request('read', { view: [...ids][0], selection: { path: 'Core.md' } }, f.context),
        engineError(),
      )
    } finally {
      await fresh.close()
    }
    assert.equal(readdirSync(legacy.journal).length, 22)
    for (const [path, bytes] of legacy.evidence) assert.deepEqual(readFileSync(path), bytes)
  } finally {
    await other.close()
    await f.close()
  }
})

test('cold certification then single-file read/edit/publication does zero unchanged body I/O; old schema remains readable', async () => {
  const f = fixture(24)
  try {
    assert.equal(f.engine.pid, undefined, 'construction is inert')
    const legacy = f.store.createView('project')
    const initial = await f.engine.request('create', { project: 'project', shared: true }, f.context)
    const cold = await f.engine.request('stats', {}, f.context)
    assert.equal(cold.certifications, 26)
    const beforeModes = Object.fromEntries(
      Array.from({ length: 24 }, (_, i) => {
        const path = `global/file-${i}.md`
        const s = lstatSync(join(f.root, path))
        return [path, `${s.ino}:${s.mtimeMs}:${s.ctimeMs}`]
      }),
    )
    const page = await read(f, initial.view, 'global/file-0.md')
    assert.equal(page.hash, digest(legacyText(f.store, legacy, 'global/file-0.md')))
    const text = '# Changed\nTyped engine 😀\u2028next\u2029line\n'
    await f.engine.request(
      'edit',
      {
        view: initial.view,
        path: 'global/file-0.md',
        expectedHash: page.hash as string,
        text,
        sources: ['source-one'],
      },
      f.context,
    )
    const plan = await ready(f, initial.view)
    assert.deepEqual(
      plan.changes.map((c) => c.path),
      ['global/file-0.md'],
    )
    assert.ok(Object.isFrozen(plan))
    const result = await new MemoryPublisher(f.engine, f.env).publish(plan, f.context)
    assert.equal(result.stage, 'reconciled_committed')
    assert.equal(result.commitStarted, true)
    assert.equal(result.lockRetained, false)
    assert.equal(f.git('log', '-1', '--format=%an <%ae>'), 'Synthetic Fixture <fixture@example.invalid>')
    const stats = await f.engine.request('stats', {}, f.context)
    for (let i = 1; i < 24; i++) {
      const path = `global/file-${i}.md`
      assert.equal(stats.blobReads[path], cold.blobReads[path], `no unchanged blob reread: ${path}`)
      assert.equal(stats.overlayReads[path], undefined)
      assert.equal(stats.overlayWrites[path], undefined)
      const s = lstatSync(join(f.root, path))
      assert.equal(`${s.ino}:${s.mtimeMs}:${s.ctimeMs}`, beforeModes[path], `no unchanged rewrite: ${path}`)
    }
    assert.equal(stats.overlayWrites['global/file-0.md'], 1)
    assert.equal(f.store.snapshot().files['global/file-0.md'].text, text)
    assert.equal(
      legacyText(f.store, legacy, 'global/file-0.md'),
      page.text,
      'legacy snapshot/proposal retained',
    )
    assert.ok(existsSync(join(f.root, '.views', '.engine-v2', 'drafts', `${initial.view}.json`)))
    assert.ok(!readdirSync(join(f.root, '.views')).some((name) => name === `${initial.view}.json`))
    const old = f.store.createView('project')
    assert.equal(legacyText(f.store, old, 'global/file-0.md'), text)
    for (const path of [join(f.root, '.views', '.engine-v2'), join(f.root, '.views', '.engine-v2', 'blobs')])
      assert.equal(lstatSync(path).mode & 0o077, 0)
  } finally {
    await f.close()
  }
})

test('cross-controller prepared no-op is unknown without an actual publication executor', async () => {
  const f = fixture(0)
  const foreign = new MemoryEngineController(f.root, f.env)
  try {
    const { view } = await f.engine.request('create', { project: 'project' }, f.context)
    const plan = await ready(f, view)
    assert.equal(plan.changes.length, 0)
    const before = f.store.snapshot()
    const recovered = await new MemoryPublisher(foreign, f.env).reconcileExisting(
      plan.id,
      plan.digest,
      f.context,
    )
    assert.equal(recovered.stage, 'unknown', 'unchanged HEAD/tree does not prove no-op publication')
    assert.equal(recovered.lockRetained, false)
    assert.equal(foreign.ownsPlan(plan), false, 'foreign recovery never adopts the prepared handle')
    const record = parseOperation(
      readFileSync(join(f.root, '.views/.engine-v2/journal', `${plan.id}.json`), 'utf8'),
    )
    assert.equal(record.receipt.stage, 'unknown')
    assert.deepEqual(f.store.snapshot(), before, 'inspection neither publishes nor reviews episodes')
    assert.ok(!existsSync(join(f.root, '.lock')))
  } finally {
    await foreign.close()
    await f.close()
  }
})

test('maximum changed file streams bounded chunks; no-op publication makes no Git commit', async () => {
  const f = fixture(0)
  try {
    const { view } = await f.engine.request('create', { project: 'project' }, f.context)
    const text = `${'😀'.repeat(65535)}abc\n`
    assert.equal(Buffer.byteLength(text), 262144)
    await f.engine.request(
      'edit',
      { view, path: 'global/large.md', expectedHash: null, text, sources: [] },
      f.context,
    )
    const plan = await ready(f, view)
    let offset = 0
    const chunks: Buffer[] = []
    while (offset < Buffer.byteLength(text)) {
      const reply = await f.engine.request(
        'chunk',
        { plan: plan.id, digest: plan.digest, path: 'global/large.md', offset },
        f.context,
      )
      assert.ok(Buffer.byteLength(JSON.stringify(reply)) < transportLimits.reply)
      const data = Buffer.from(reply.data, 'base64')
      assert.ok(data.length <= transportLimits.chunk)
      chunks.push(data)
      offset += data.length
    }
    assert.equal(Buffer.concat(chunks).toString(), text)
    assert.equal(
      (await new MemoryPublisher(f.engine, f.env).publish(plan, f.context)).stage,
      'reconciled_committed',
    )
    const next = await f.engine.request('create', { project: 'project' }, f.context)
    const noOp = await ready(f, next.view)
    assert.equal(noOp.changes.length, 0)
    const before = f.git('rev-parse', 'HEAD')
    const result = await new MemoryPublisher(f.engine, f.env).publish(noOp, f.context)
    assert.equal(result.commitStarted, false)
    assert.equal(result.stage, 'reconciled_committed')
    assert.equal(f.git('rev-parse', 'HEAD'), before)
  } finally {
    await f.close()
  }
})

test('CAS, disjoint merge and overlapping conflict retain proposals; query/paging match legacy lexical owner', async () => {
  const f = fixture(3)
  try {
    const a = await f.engine.request('create', { project: 'project' }, f.context)
    const b = await f.engine.request('create', { project: 'project' }, f.context)
    const c = await f.engine.request('create', { project: 'project' }, f.context)
    const original = await read(f, a.view, 'global/file-0.md')
    await assert.rejects(
      f.engine.request(
        'edit',
        { view: a.view, path: 'global/file-0.md', expectedHash: null, text: '# Wrong\n', sources: [] },
        f.context,
      ),
      engineError({ reason: 'CAS' }),
    )
    assert.equal((await read(f, a.view, 'global/file-0.md')).hash, original.hash)
    for (const [view, path, text] of [
      [a.view, 'global/file-0.md', '# Winner\n'],
      [b.view, 'global/file-1.md', '# Disjoint\n'],
      [c.view, 'global/file-0.md', '# Retained conflict\n'],
    ]) {
      const page = await read(f, view, path)
      await f.engine.request(
        'edit',
        { view, path, expectedHash: page.hash as string, text, sources: [] },
        f.context,
      )
    }
    const publisher = new MemoryPublisher(f.engine, f.env)
    assert.equal((await publisher.publish(await ready(f, a.view), f.context)).stage, 'reconciled_committed')
    const stale = await read(f, b.view, 'global/file-0.md')
    assert.equal(stale.freshness, 'stale')
    assert.equal(stale.hash, original.hash)
    assert.equal((await publisher.publish(await ready(f, b.view), f.context)).stage, 'reconciled_committed')
    await f.engine.request('ready', { view: c.view }, f.context)
    assert.deepEqual(await f.engine.request('prepare', { view: c.view, reviewed: [] }, f.context), {
      conflict: ['global/file-0.md'],
    })
    const fresh = await f.engine.request('create', { project: 'project' }, f.context)
    const topic = await f.engine.request(
      'read',
      { view: fresh.view, selection: { topic: '*', limit: 2 } },
      f.context,
    )
    assert.ok('nextOffset' in topic)
    assert.equal(topic.nextOffset, 2)
    const result = await f.engine.request(
      'read',
      { view: fresh.view, selection: { query: 'winner', limit: 1 } },
      f.context,
    )
    assert.ok('results' in result)
    assert.deepEqual(
      (result.results as { path: string }[]).map((item) => item.path),
      ['global/file-0.md'],
    )
    const page = await f.engine.request(
      'read',
      { view: fresh.view, selection: { path: 'Core.md', offset: 2, limit: 5 } },
      f.context,
    )
    assert.equal(page.text, [...f.store.snapshot().files['Core.md'].text].slice(2, 7).join(''))
    await assert.rejects(
      f.engine.request('read', { view: fresh.view, selection: { query: 'x'.repeat(257) } }, f.context),
      engineError({ reason: 'invalid-arguments' }),
    )
    assert.equal((await read(f, fresh.view, 'Core.md')).text, f.store.snapshot().files['Core.md'].text)
  } finally {
    await f.close()
  }
})

test('safe memory child retention code preserves published HEAD and the rejected ready proposal', async () => {
  const f = fixture(0)
  try {
    const established = f.store.createView('project')
    const text = '# Core\n# Synthetic protected heading\n' + 'Established fact. '.repeat(30) + '\n'
    f.store.edit(established, 'Core.md', digest(established.files['Core.md'].text), text)
    f.store.integrate(established)
    const before = f.git('rev-parse', 'HEAD')
    const { view } = await f.engine.request('create', { project: 'project' }, f.context)
    const original = await read(f, view)
    await f.engine.request(
      'edit',
      {
        view,
        path: 'Core.md',
        expectedHash: original.hash as string,
        text: '# Core\nShort.\n',
        sources: [],
      },
      f.context,
    )
    await f.engine.request('ready', { view }, f.context)
    const manifest = join(f.root, '.views', '.engine-v2', 'drafts', `${view}.json`)
    const proposal = readFileSync(manifest)
    await assert.rejects(
      f.engine.request('prepare', { view, reviewed: [] }, f.context),
      engineError({ reason: 'retention' }),
    )
    assert.equal(f.git('rev-parse', 'HEAD'), before)
    assert.equal(f.store.projection('project').core, text)
    assert.deepEqual(
      readFileSync(manifest),
      proposal,
      'retention refusal does not discard or rewrite proposal',
    )
    assert.equal((await read(f, view)).text, '# Core\nShort.\n')
    await assert.rejects(
      f.engine.request('prepare', { view, reviewed: [] }, { current: () => false }),
      (error: unknown) => {
        assert.deepEqual(memoryFailureCode(error), { reason: 'unknown' })
        return true
      },
    )
    assert.deepEqual(readFileSync(manifest), proposal)
  } finally {
    await f.close()
  }
})

test('logical path denies gate entire view; overlays/manifest corruption and forgotten sources fail closed', async () => {
  const f = fixture(2)
  try {
    const { view } = await f.engine.request('create', { project: 'project' }, f.context)
    const expectedCore = f.store.snapshot().files['Core.md'].text
    assert.equal((await read(f, view)).text, expectedCore)
    assert.equal(
      (
        await f.engine.request(
          'headRead',
          { project: 'project', shared: true, selection: { path: 'Core.md' } },
          f.context,
        )
      ).text,
      expectedCore,
    )
    let deniedCalls = 0
    const denied: OperationContext = {
      current: (targets) => {
        if (!targets.logical.includes('global/file-1.md')) return true
        deniedCalls++
        return false
      },
    }
    await assert.rejects(
      f.engine.request(
        'headRead',
        { project: 'project', shared: true, selection: { path: 'Core.md' } },
        denied,
      ),
      engineError({ reason: 'unknown', failureStage: 'target-authority' }),
    )
    assert.ok(deniedCalls > 0, 'head read reached the forbidden logical operand')
    deniedCalls = 0
    await assert.rejects(
      f.engine.request('read', { view, selection: { path: 'Core.md' } }, denied),
      engineError({ reason: 'unknown', failureStage: 'target-authority' }),
    )
    assert.ok(deniedCalls > 0, 'draft read reached the forbidden logical operand')
    const core = await read(f, view)
    assert.equal(core.text, expectedCore, 'same read succeeds when authority is restored')
    await f.engine.request(
      'edit',
      { view, path: 'Core.md', expectedHash: core.hash as string, text: '# Modified\n', sources: [] },
      f.context,
    )
    const blobs = join(f.root, '.views', '.engine-v2', 'blobs')
    const blob = join(blobs, readdirSync(blobs)[0])
    assert.equal((await read(f, view)).text, '# Modified\n', 'untampered overlay is readable')
    writeFileSync(blob, '# Tampered\n')
    await assert.rejects(read(f, view), engineError())
    assert.equal(readFileSync(blob, 'utf8'), '# Tampered\n')
    const second = await f.engine.request('create', { project: 'project' }, f.context)
    const manifest = join(f.root, '.views', '.engine-v2', 'drafts', `${second.view}.json`)
    assert.equal((await read(f, second.view)).text, expectedCore)
    const manifestBefore = readFileSync(manifest)
    writeFileSync(manifest, '{}')
    await assert.rejects(read(f, second.view), engineError())
    assert.equal(readFileSync(manifest, 'utf8'), '{}')
    // Only this synthetic manifest tamper is restored; authority and controller stay the same.
    writeFileSync(manifest, manifestBefore)
    assert.equal((await read(f, second.view)).text, expectedCore)
    const third = await f.engine.request('create', { project: 'project' }, f.context)
    f.store.forget(f.store.snapshot().revision, [], ['source-one'], 'project')
    await assert.rejects(
      read(f, third.view),
      engineError({ reason: 'unknown', readInvalidation: 'forgetting' }),
    )
    assert.ok(existsSync(join(f.root, '.views', '.engine-v2', 'drafts', `${third.view}.json`)))
  } finally {
    await f.close()
  }
})

test('mutation request deadline rejects with typed uncertainty and drains the same child without replay', async (t) => {
  const f = fixture(0)
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const request = f.engine.request('create', { project: 'project' }, f.context)
    const pid = f.engine.pid
    assert.ok(pid)
    const rejection = assert.rejects(request, (error: unknown) => {
      assert.deepEqual(memoryFailureCode(error), { reason: 'deadline' })
      return true
    })
    t.mock.timers.tick(30000)
    await rejection
    assert.equal(f.engine.queueSize, 1, 'deadline rejection is not completed drain')
    t.mock.timers.reset()
    assert.deepEqual(await f.engine.request('config', {}, f.context), {
      config: f.config,
      configHash: digest(JSON.stringify(f.config)),
    })
    assert.equal(f.engine.pid, pid, 'same controller/channel; no restart or replay')
    assert.equal(f.engine.queueSize, 0)
  } finally {
    t.mock.timers.reset()
    await f.close()
  }
})

test('ordinary reads outlive the former deadline and remain caller-cancellable', async (t) => {
  const f = fixture(0)
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const abort = new AbortController()
    const request = f.engine.request('config', {}, { current: () => true, signal: abort.signal })
    let settled = false
    const rejection = assert.rejects(request, /cancel|abort/i).finally(() => {
      settled = true
    })
    t.mock.timers.tick(60000)
    await Promise.resolve()
    assert.equal(settled, false, 'no whole-request read deadline')
    assert.equal(f.engine.queueSize, 1)
    abort.abort()
    t.mock.timers.reset()
    await rejection
    assert.equal(f.engine.queueSize, 0, 'active cancellation settles after child drain')
  } finally {
    t.mock.timers.reset()
    await f.close()
  }
})

test('capacity diagnostic reports bounded namespace counts without parsing retained bodies', async () => {
  const f = fixture(0)
  try {
    const uuid = (value: number) => {
      const hex = value.toString(16)
      return `${hex.padStart(8, '0')}-0000-4000-8000-${hex.padStart(12, '0')}.json`
    }
    const journal = join(f.root, '.views/.engine-v2/journal')
    const legacyViews = join(f.root, '.views')
    const drafts = join(f.root, '.views/.engine-v2/drafts')
    const episodes = join(f.root, '.episodes')
    mkdirSync(journal, { recursive: true, mode: 0o700 })
    mkdirSync(drafts, { recursive: true, mode: 0o700 })
    mkdirSync(episodes, { recursive: true, mode: 0o700 })
    for (let index = 0; index < 65; index++) writeFileSync(join(journal, uuid(index)), 'not-json')
    writeFileSync(join(legacyViews, uuid(999)), 'not-json')
    for (let index = 0; index < 64; index++) writeFileSync(join(drafts, uuid(index)), 'not-json')
    for (let index = 0; index < 256; index++)
      writeFileSync(join(episodes, `${index.toString(16).padStart(64, '0')}.json`), 'not-json')

    await assert.rejects(
      f.engine.request('status', {}, f.context),
      engineError({ reason: 'capacity', failureStage: 'status-journal' }),
    )
    const diagnostic = await f.engine.request('capacityDiagnostic', {}, f.context)
    assert.equal(diagnostic.kind, 'abi2-capacity-diagnostic')
    assert.equal(diagnostic.classification, 'status-namespace-capacity')
    assert.equal(diagnostic.association, 'sequential-non-atomic')
    assert.deepEqual(diagnostic.namespaces.journal, {
      entries: 65,
      matching: 65,
      exact: true,
      status: 'blocked',
      doctor: 'not-applicable',
      admission: 'blocked',
    })
    assert.deepEqual(diagnostic.namespaces.legacyViews, {
      entries: 2,
      matching: 1,
      exact: true,
      status: 'not-applicable',
      doctor: 'available',
      admission: 'not-applicable',
    })
    assert.deepEqual(diagnostic.namespaces.drafts, {
      entries: 64,
      matching: 64,
      exact: true,
      status: 'not-applicable',
      doctor: 'available',
      admission: 'blocked',
    })
    assert.deepEqual(diagnostic.namespaces.episodes, {
      entries: 256,
      matching: 256,
      exact: true,
      status: 'not-applicable',
      doctor: 'available',
      admission: 'unknown',
    })
    assert.deepEqual(diagnostic.derived.retainedViews, {
      matching: 65,
      exact: true,
      doctor: 'blocked',
    })
    assert.deepEqual(diagnostic.blockers, {
      status: ['journal'],
      doctor: ['retainedViews'],
      admission: ['journal', 'drafts'],
    })
    assert.equal(diagnostic.corpusReturned, false)
    assert.doesNotMatch(JSON.stringify(diagnostic), /not-json|\.views|\.episodes|memory-/)

    const forgedState: any = structuredClone(diagnostic)
    forgedState.namespaces.journal.status = 'available'
    forgedState.namespaces.journal.admission = 'available'
    forgedState.blockers.status = []
    forgedState.blockers.admission = ['drafts']
    forgedState.classification = 'non-namespace-status-capacity'
    assert.throws(() => validateReply('capacityDiagnostic', {}, forgedState), /Invalid/)
    const forgedExact: any = structuredClone(diagnostic)
    forgedExact.namespaces.journal.entries = 8193
    forgedExact.namespaces.journal.exact = true
    assert.throws(() => validateReply('capacityDiagnostic', {}, forgedExact), /Invalid/)
    const forgedDoctor: any = structuredClone(diagnostic)
    forgedDoctor.blockers.doctor = [['retainedViews']]
    assert.throws(() => validateReply('capacityDiagnostic', {}, forgedDoctor), /Invalid/)

    rmSync(join(journal, uuid(64)))
    const admissionOnly = await f.engine.request('capacityDiagnostic', {}, f.context)
    assert.equal(admissionOnly.classification, 'non-namespace-status-capacity')
    assert.deepEqual(admissionOnly.blockers.status, [])
    assert.deepEqual(admissionOnly.blockers.admission, ['journal', 'drafts'])

    // Legacy diagnostic replies remain decodable, but may not claim overflow fields.
    const legacy: any = structuredClone(admissionOnly)
    legacy.version = 1
    delete legacy.namespaces.overflowDrafts
    delete legacy.namespaces.overflowSlots
    validateReply('capacityDiagnostic', {}, legacy)
    const wrongVersion: any = structuredClone(admissionOnly)
    wrongVersion.version = 1
    assert.throws(() => validateReply('capacityDiagnostic', {}, wrongVersion), /Invalid/)

    for (let index = 31; index < 64; index++) rmSync(join(journal, uuid(index)))
    const headroom = await f.engine.request('capacityDiagnostic', {}, f.context)
    assert.equal(headroom.version, 2)
    assert.equal(headroom.namespaces.drafts.admission, 'available')
    assert.deepEqual(headroom.blockers.admission, [])
    const forgedOverflow: any = structuredClone(headroom)
    forgedOverflow.namespaces.overflowSlots.matching = 32
    forgedOverflow.namespaces.overflowSlots.entries = 32
    assert.throws(() => validateReply('capacityDiagnostic', {}, forgedOverflow), /Invalid/)
    const leaked: any = structuredClone(headroom)
    leaked.namespaces.overflowSlots.owners = ['PRIVATE_OWNER']
    assert.throws(() => validateReply('capacityDiagnostic', {}, leaked), /Invalid/)
    const absent: any = structuredClone(headroom)
    delete absent.namespaces.overflowSlots
    assert.throws(() => validateReply('capacityDiagnostic', {}, absent), /Invalid/)
    writeFileSync(join(journal, uuid(31)), 'not-json')
    const cutoff = await f.engine.request('capacityDiagnostic', {}, f.context)
    assert.equal(cutoff.namespaces.drafts.admission, 'blocked')
    assert.deepEqual(cutoff.blockers.admission, ['drafts'])
    rmSync(join(journal, uuid(31)))
    const slots = join(f.root, '.views/.engine-v2/overflow-drafts/slots')
    for (let index = 0; index < 31; index++)
      mkdirSync(join(slots, String(index).padStart(2, '0')), { recursive: true, mode: 0o700 })
    const lastSlot = await f.engine.request('capacityDiagnostic', {}, f.context)
    assert.equal(lastSlot.namespaces.drafts.admission, 'available')
    assert.equal(lastSlot.namespaces.overflowSlots?.matching, 31)
    mkdirSync(join(slots, '31'), { mode: 0o700 })
    const full = await f.engine.request('capacityDiagnostic', {}, f.context)
    assert.equal(full.namespaces.drafts.admission, 'blocked')
    assert.equal(full.namespaces.overflowSlots?.matching, 32)
    assert.deepEqual(full.blockers.admission, ['drafts'])
    const impossibleSlots: any = structuredClone(full)
    impossibleSlots.namespaces.overflowSlots.entries = 33
    impossibleSlots.namespaces.overflowSlots.matching = 33
    assert.throws(() => validateReply('capacityDiagnostic', {}, impossibleSlots), /Invalid/)
    assert.doesNotMatch(JSON.stringify(full), /not-json|PRIVATE|\.views|overflow-drafts|memory-/)
    rmSync(join(drafts, uuid(63)))
    const originalRoom = await f.engine.request('capacityDiagnostic', {}, f.context)
    assert.equal(originalRoom.namespaces.drafts.admission, 'available')
    writeFileSync(join(drafts, uuid(63)), 'not-json')
    writeFileSync(join(drafts, uuid(64)), 'not-json')
    const overOriginal = await f.engine.request('capacityDiagnostic', {}, f.context)
    assert.equal(overOriginal.namespaces.drafts.admission, 'blocked')
  } finally {
    await f.close()
  }
})

test('capacity diagnostic stops at one overflow sentinel and keeps partial counts unknown', async () => {
  const f = fixture(0)
  try {
    const legacyViews = join(f.root, '.views')
    mkdirSync(legacyViews, { recursive: true, mode: 0o700 })
    for (let index = 0; index < 8193; index++)
      writeFileSync(join(legacyViews, `unknown-${index.toString(16).padStart(4, '0')}`), 'private')
    const diagnostic = await f.engine.request('capacityDiagnostic', {}, f.context)
    assert.deepEqual(diagnostic.namespaces.legacyViews, {
      entries: 8193,
      matching: 0,
      exact: false,
      status: 'not-applicable',
      doctor: 'unknown',
      admission: 'not-applicable',
    })
    assert.deepEqual(diagnostic.derived.retainedViews, {
      matching: 0,
      exact: false,
      doctor: 'unknown',
    })
    assert.equal(diagnostic.classification, 'non-namespace-status-capacity')
    assert.equal(diagnostic.corpusReturned, false)
    assert.doesNotMatch(JSON.stringify(diagnostic), /unknown-|private|\.views|memory-/)

    const drafts = join(f.root, '.views/.engine-v2/drafts')
    mkdirSync(drafts, { recursive: true, mode: 0o700 })
    for (let index = 0; index < 64; index++) writeFileSync(join(drafts, `entry-${index}`), 'private')
    const slots = join(f.root, '.views/.engine-v2/overflow-drafts/slots')
    mkdirSync(slots, { recursive: true, mode: 0o700 })
    for (let index = 0; index < 8193; index++) writeFileSync(join(slots, `unknown-${index}`), 'private')
    const partial = await f.engine.request('capacityDiagnostic', {}, f.context)
    assert.equal(partial.namespaces.overflowSlots?.entries, 8193)
    assert.equal(partial.namespaces.overflowSlots?.matching, 0)
    assert.equal(partial.namespaces.overflowSlots?.exact, false)
    assert.equal(partial.namespaces.drafts.admission, 'unknown')
    assert.deepEqual(partial.blockers.admission, [])
    assert.doesNotMatch(JSON.stringify(partial), /unknown-|entry-|private|\.views|memory-/)
  } finally {
    await f.close()
  }
})

test('queue overload, queued/active cancellation, strict boolean and stale reply never expose text', async () => {
  const f = fixture(20)
  try {
    await assert.rejects(
      f.engine.request('config', {}, { current: () => Promise.resolve(true) as unknown as boolean }),
      /strict boolean/,
    )
    assert.equal(f.engine.pid, undefined)
    const abort = new AbortController()
    const creating = f.engine.request(
      'create',
      { project: 'project' },
      { current: () => true, signal: abort.signal },
    )
    const queueAbort = new AbortController()
    const queued = f.engine.request('config', {}, { current: () => true, signal: queueAbort.signal })
    const rejection = assert.rejects(queued, /cancelled/)
    queueAbort.abort()
    await rejection
    const jobs = Array.from({ length: 15 }, () => f.engine.request('config', {}, f.context))
    await assert.rejects(f.engine.request('config', {}, f.context), (error: unknown) => {
      assert.deepEqual(memoryFailureCode(error), { reason: 'capacity' })
      assert.ok(error instanceof Error && error.message === 'Engine overload')
      return true
    })
    const activeRejection = assert.rejects(creating, /cancel|abort/i)
    abort.abort()
    await activeRejection
    await Promise.all(jobs)
    const { view } = await f.engine.request('create', { project: 'project' }, f.context)
    let live = true
    const pending = f.engine.request(
      'read',
      { view, selection: { path: 'Core.md' } },
      { current: () => live },
    )
    live = false
    await assert.rejects(pending, /authority/)
    assert.equal((await read(f, view)).text, '# Core\nSynthetic identity.\n')
  } finally {
    await f.close()
  }
})

test('normal hook failure retains dirty index/proposal and committed HEAD; later publication cannot silently recover', async () => {
  const f = fixture(0)
  try {
    const { view } = await f.engine.request('create', { project: 'project' }, f.context)
    const core = await read(f, view)
    await f.engine.request(
      'edit',
      { view, path: 'Core.md', expectedHash: core.hash as string, text: '# Proposal\n', sources: [] },
      f.context,
    )
    const plan = await ready(f, view)
    const hook = join(f.root, '.git', 'hooks', 'pre-commit')
    const privateDetail = '/synthetic/private/path Private-heading-stderr'
    writeFileSync(hook, `#!/bin/sh\necho '${privateDetail}' >&2\nexit 1\n`, { mode: 0o700 })
    chmodSync(hook, 0o700)
    const before = f.git('rev-parse', 'HEAD')
    const result = await new MemoryPublisher(f.engine, f.env).publish(plan, f.context)
    assert.equal(result.stage, 'not_committed_dirty')
    assert.equal(result.mutated, true)
    assert.equal(result.commitStarted, true)
    assert.ok(
      !JSON.stringify(result).includes(privateDetail),
      'actual hook stderr never reaches public receipt',
    )
    assert.equal(f.git('rev-parse', 'HEAD'), before)
    assert.match(f.git('status', '--porcelain', '--untracked-files=no'), /Core.md/)
    assert.equal(f.store.projection('project').core, '# Core\nSynthetic identity.\n')
    assert.equal(readFileSync(join(f.root, 'Core.md'), 'utf8'), '# Proposal\n')
    assert.ok(existsSync(join(f.root, '.views', '.engine-v2', 'drafts', `${view}.json`)))
    await assert.rejects(f.engine.request('prepare', { view, reviewed: [] }, f.context), engineError())
    assert.equal(f.git('rev-parse', 'HEAD'), before)
    assert.equal(readFileSync(join(f.root, 'Core.md'), 'utf8'), '# Proposal\n')
  } finally {
    await f.close()
  }
})

test('revocation at exact canonical native start leaves unknown, never a buffered publish grant; forged plan rejected', async () => {
  const f = fixture(0)
  try {
    const { view } = await f.engine.request('create', { project: 'project' }, f.context)
    const core = await read(f, view)
    await f.engine.request(
      'edit',
      { view, path: 'Core.md', expectedHash: core.hash as string, text: '# Proposal\n', sources: [] },
      f.context,
    )
    const plan = await ready(f, view)
    const publisher = new MemoryPublisher(f.engine, f.env)
    await assert.rejects(publisher.publish({ ...plan } as Plan, f.context), /Parent-owned/)
    let live = true
    const context: OperationContext = {
      current: (targets) => {
        if (targets.physical.some((path) => path.includes('/.engine-v2/staging/') && path.endsWith('.tmp')))
          live = false
        return live
      },
    }
    const before = f.git('rev-parse', 'HEAD')
    const result = await publisher.publish(plan, context)
    assert.equal(result.stage, 'unknown')
    assert.equal(result.commitStarted, false)
    assert.equal(result.lockRetained, true)
    assert.equal(f.git('rev-parse', 'HEAD'), before)
    assert.equal(readFileSync(join(f.root, 'Core.md'), 'utf8'), '# Core\nSynthetic identity.\n')
    assert.ok(existsSync(join(f.root, '.lock')))
    assert.equal(readdirSync(f.root).filter((name) => name.includes('.memory-engine-')).length, 0)
  } finally {
    await f.close()
  }
})

test('operation plans separately bound migration deltas that exceed the resulting file ceiling', () => {
  const changes = Array.from({ length: 342 }, (_, index) => {
    const slug = `legacy-${index.toString(36).padStart(3, '0')}.md`
    return [
      { path: `global/${slug}`, hash: null, size: 0 },
      { path: `archives/legacy-v1-${'a'.repeat(12)}/global/${slug}`, hash: 'b'.repeat(64), size: 1 },
      { path: `system/human/${slug}`, hash: 'c'.repeat(64), size: 1 },
    ]
  }).flat()
  changes.push(
    { path: 'system/persona.md', hash: 'd'.repeat(64), size: 1 },
    { path: '.memory.json', hash: 'e'.repeat(64), size: limits.ledger },
  )
  const metadata: Omit<Plan, 'digest'> = {
    id: '11111111-1111-4111-8111-111111111111',
    view: '22222222-2222-4222-8222-222222222222',
    base: '1'.repeat(40),
    current: '2'.repeat(40),
    configHash: '3'.repeat(64),
    ledgerHash: '4'.repeat(64),
    changes,
  }
  assert.equal(changes.length, 1028)
  assert.doesNotThrow(() => validatePlan({ ...metadata, digest: digest(JSON.stringify(metadata)) }))
  const oversizedFile = {
    ...metadata,
    changes: [{ path: 'global/too-large.md', hash: 'f'.repeat(64), size: limits.file + 1 }],
  }
  assert.throws(
    () => validatePlan({ ...oversizedFile, digest: digest(JSON.stringify(oversizedFile)) }),
    /operation delta/,
  )
})

test('doctor counts validated conflict manifests without hydrating retained bodies', async () => {
  const f = fixture(286)
  try {
    await f.engine.request('create', { project: 'project', shared: true }, f.context)
    const conflict = await f.engine.request('create', { project: 'project', shared: true }, f.context)
    const manifest = join(f.root, '.views', '.engine-v2', 'drafts', `${conflict.view}.json`)
    const draft = JSON.parse(readFileSync(manifest, 'utf8'))
    draft.state = 'conflict'
    writeFileSync(manifest, `${JSON.stringify(draft)}\n`)
    const before = await f.engine.request('stats', {}, f.context)
    const { doctor: report } = (await f.engine.request(
      'manage',
      { action: 'doctor', project: 'project' },
      f.context,
    )) as unknown as { doctor: { conflicts: number; views: number } }
    const after = await f.engine.request('stats', {}, f.context)
    const readsBefore = Object.values(before.blobReads).reduce((sum, count) => sum + count, 0)
    const readsAfter = Object.values(after.blobReads).reduce((sum, count) => sum + count, 0)
    assert.ok(report.views >= 2)
    assert.equal(report.conflicts, 1)
    assert.equal(readsAfter - readsBefore, 0, 'conflict discovery does not hydrate retained bodies')
    assert.ok(after.gitCalls - before.gitCalls <= 4, 'conflict discovery uses bounded metadata checks')
  } finally {
    await f.close()
  }
})

test('conflict discovery rejects effective Core and index sizes above recovery ceilings', async () => {
  const f = fixture(1)
  try {
    const conflict = await f.engine.request('create', { project: 'project', shared: true }, f.context)
    const manifest = join(f.root, '.views', '.engine-v2', 'drafts', `${conflict.view}.json`)
    const draft = JSON.parse(readFileSync(manifest, 'utf8'))
    draft.state = 'conflict'
    draft.base.refs['Core.md'].size = recoveryCeiling.coreBytes + 1
    writeFileSync(manifest, `${JSON.stringify(draft)}\n`)
    await assert.rejects(f.engine.request('conflicts', { project: 'project' }, f.context), engineError())
    await assert.rejects(
      f.engine.request('manage', { action: 'doctor', project: 'project' }, f.context),
      engineError(),
    )
  } finally {
    await f.close()
  }
})

test('above-341-file engine migration prepares segmented lossless changes with bounded Git calls', async () => {
  const f = fixture(340, true)
  try {
    const longProject = 'p'.repeat(64)
    const longSlug = `${'s'.repeat(64)}.md`
    const primary = createMemoryStore(f.root, () => {}, 'primary')
    const legacy = primary.createView('project', 120000, true)
    primary.edit(legacy, `global/${longSlug}`, null, '# Long global\nLegacy preference.\n', [])
    primary.edit(
      legacy,
      `deferred/${longProject}/${longSlug}`,
      null,
      '# Long project\nLegacy project memory.\n',
      [],
    )
    primary.integrate(legacy)
    chmodSync(join(f.root, `global/${longSlug}`), 0o644)
    chmodSync(join(f.root, `deferred/${longProject}/${longSlug}`), 0o644)
    const beforeMigration = primary.snapshot()
    const archivePrefix = `archives/legacy-v1-${beforeMigration.revision.slice(0, 12)}`
    const before = await f.engine.request('stats', {}, f.context)
    const prepared = await prepareManagement(f, 'migrate-v2')
    const afterPrepare = await f.engine.request('stats', {}, f.context)
    assert.ok(
      afterPrepare.gitCalls - before.gitCalls < 100,
      'migration and prepare avoid per-file Git spawning',
    )
    assert.equal(prepared.plan.changes.length, 1028)
    const status = await f.engine.request('status', {}, f.context)
    const pending = status.pendingOperations.find((operation) => operation.id === prepared.plan.id)
    assert.deepEqual(pending && { digest: pending.digest, stage: pending.stage }, {
      digest: prepared.plan.digest,
      stage: 'prepared',
    })
    assert.ok(pending && pending.recordBytes > 512 * 1024 && pending.recordBytes <= 8 * 1024 * 1024)
    const changes = new Map(prepared.plan.changes.map((change) => [change.path, change]))
    assert.equal(changes.get(`global/${longSlug}`)?.hash, null)
    assert.equal(changes.get(`deferred/${longProject}/${longSlug}`)?.hash, null)
    const archivePath = `${archivePrefix}/deferred/${longProject}/${longSlug}`
    assert.ok(changes.get(`${archivePrefix}/global/${longSlug}`)?.hash)
    assert.ok(changes.get(archivePath)?.hash)
    assert.ok(changes.get(`system/human/${longSlug}`)?.hash)
    assert.ok(changes.get(`projects/${longProject}/system/${longSlug}`)?.hash)
    const archiveChunk = await f.engine.request(
      'chunk',
      { plan: prepared.plan.id, digest: prepared.plan.digest, path: archivePath, offset: 0 },
      f.context,
    )
    assert.equal(
      Buffer.from(archiveChunk.data, 'base64').toString(),
      '# Long project\nLegacy project memory.\n',
    )
    const checksBeforePublish = f.currentCalls
    const publication = await new MemoryPublisher(f.engine, f.env).publish(prepared.plan, f.context)
    assert.equal(publication.stage, 'reconciled_committed', JSON.stringify(publication))
    assert.ok(
      f.currentCalls - checksBeforePublish < 100000,
      'live-scale publication keeps checkpoints bounded',
    )
  } finally {
    await f.close()
  }
})

test('engine migration publishes segmented archives then initializes and diagnoses the v2 corpus', async () => {
  const f = fixture(8)
  try {
    const longProject = 'p'.repeat(64)
    const longSlug = `${'s'.repeat(64)}.md`
    const primary = createMemoryStore(f.root, () => {}, 'primary')
    const legacy = primary.createView('project', 120000, true)
    primary.edit(legacy, `global/${longSlug}`, null, '# Long global\nLegacy preference.\n', [])
    primary.edit(
      legacy,
      `deferred/${longProject}/${longSlug}`,
      null,
      '# Long project\nLegacy project memory.\n',
      [],
    )
    primary.integrate(legacy)
    const beforeMigration = primary.snapshot()
    const archivePrefix = `archives/legacy-v1-${beforeMigration.revision.slice(0, 12)}`
    const prepared = await prepareManagement(f, 'migrate-v2')
    const publication = await new MemoryPublisher(f.engine, f.env).publish(prepared.plan, f.context)
    assert.equal(publication.stage, 'reconciled_committed', JSON.stringify(publication))
    const migrated = primary.snapshot()
    assert.equal(migrated.files[`global/${longSlug}`], undefined)
    assert.equal(migrated.files[`deferred/${longProject}/${longSlug}`], undefined)
    assert.equal(
      migrated.files[`${archivePrefix}/global/${longSlug}`].text,
      '# Long global\nLegacy preference.\n',
    )
    assert.equal(
      migrated.files[`${archivePrefix}/deferred/${longProject}/${longSlug}`].text,
      '# Long project\nLegacy project memory.\n',
    )
    assert.ok(migrated.files[`system/human/${longSlug}`])
    assert.ok(migrated.files[`projects/${longProject}/system/${longSlug}`])
    const initialized = await prepareManagement(f, 'init-project')
    assert.equal(
      (await new MemoryPublisher(f.engine, f.env).publish(initialized.plan, f.context)).stage,
      'reconciled_committed',
    )
    const { doctor: report } = (await f.engine.request(
      'manage',
      { action: 'doctor', project: 'project' },
      f.context,
    )) as unknown as { doctor: { healthy: boolean; unmigratedV1Paths: string[]; views: number } }
    assert.equal(report.healthy, true)
    assert.deepEqual(report.unmigratedV1Paths, [])
    const noOpRevision = (await f.engine.request('status', {}, f.context)).revision
    for (const action of ['migrate-v2', 'init-project'] as const) {
      const noOp = await f.engine.request('manage', { action, project: 'project' }, f.context)
      assert.ok('revision' in noOp)
      assert.equal(noOp.changed, false)
      assert.equal(noOp.revision, noOpRevision)
    }
    const afterNoOp = (await f.engine.request(
      'manage',
      { action: 'doctor', project: 'project' },
      f.context,
    )) as unknown as { doctor: { views: number } }
    assert.equal(afterNoOp.doctor.views, report.views)
    assert.deepEqual((await f.engine.request('status', {}, f.context)).pendingOperations, [])
    const directory = (await f.engine.request(
      'headRead',
      {
        project: 'project',
        shared: true,
        selection: { path: `${archivePrefix}/deferred/${longProject}` },
      },
      f.context,
    )) as unknown as { directory: string; total: number }
    assert.equal(directory.directory, `${archivePrefix}/deferred/${longProject}`)
    assert.equal(directory.total, 1)

    // Auditable belief supersession in ABI2 engine without allowShrink
    const draftSupersede = await f.engine.request('create', { project: 'project', shared: true }, f.context)
    const convPage = await read(f, draftSupersede.view, 'projects/project/system/conventions.md')
    await f.engine.request(
      'edit',
      {
        view: draftSupersede.view,
        path: 'projects/project/system/conventions.md',
        expectedHash: convPage.hash as string,
        text: '---\nname: project-conventions\ndescription: Coding conventions and workflow rules for project\n---\n# Project Conventions (project)\n\n- Updated concise rule after superseding the old heading.\n',
        sources: [],
      },
      f.context,
    )
    await f.engine.request('ready', { view: draftSupersede.view }, f.context)
    await assert.rejects(
      f.engine.request('prepare', { view: draftSupersede.view, reviewed: [] }, f.context),
      engineError({ reason: 'retention' }),
    )
    await f.engine.request(
      'edit',
      {
        view: draftSupersede.view,
        path: 'projects/project/reference/supersessions.md',
        expectedHash: null,
        text: '---\nname: project-supersessions\ndescription: Auditable log of superseded project rules\n---\n# Superseded Rules\n\n- [SUPERSEDED] Replaced initial `## Rules` section in [[projects/project/system/conventions.md]].\n',
        sources: [],
      },
      f.context,
    )
    await f.engine.request('ready', { view: draftSupersede.view }, f.context)
    const preparedSupersede = await f.engine.request(
      'prepare',
      { view: draftSupersede.view, reviewed: [] },
      f.context,
    )
    assert.ok('plan' in preparedSupersede)
    const publishedSupersede = await new MemoryPublisher(f.engine, f.env).publish(
      preparedSupersede.plan,
      f.context,
    )
    assert.equal(publishedSupersede.stage, 'reconciled_committed')

    // Read-only palace inspection in ABI2 engine
    const statusBeforePalace = await f.engine.request('status', {}, f.context)
    const { palace } = (await f.engine.request(
      'manage',
      { action: 'palace', project: 'project' },
      f.context,
    )) as unknown as {
      palace: {
        revision: string
        project: string
        healthy: boolean
        layers: Record<string, string[]>
        files: { path: string; protectedRetention: boolean; alwaysLoaded: boolean; links?: string[] }[]
        views: { total: number; committed: number }
        pendingOperations: unknown[]
      }
    }
    assert.equal(palace.revision, statusBeforePalace.revision)
    assert.equal(palace.project, 'project')
    assert.equal(palace.healthy, true)
    assert.ok(palace.layers.core.includes('Core.md'))
    assert.ok(palace.layers.system.includes('system/persona.md'))
    assert.ok(palace.layers.projectSystem.includes('projects/project/system/conventions.md'))
    assert.ok(palace.layers.projectReference.includes('projects/project/reference/supersessions.md'))
    assert.ok(palace.layers.archives.some((p) => p.startsWith(archivePrefix)))
    const superEntry = palace.files.find(
      (entry) => entry.path === 'projects/project/reference/supersessions.md',
    )
    assert.ok(superEntry)
    assert.equal(superEntry.protectedRetention, false)
    assert.ok(superEntry.links?.includes('projects/project/system/conventions.md'))
    assert.ok(palace.views.total >= 1)
    assert.ok(palace.views.committed >= 1)
    assert.deepEqual(palace.pendingOperations, [])
    const statusAfterPalace = await f.engine.request('status', {}, f.context)
    assert.equal(statusAfterPalace.revision, statusBeforePalace.revision)
    assert.deepEqual(statusAfterPalace.pendingOperations, [])

    // Seed 70 archive files + 65 additional non-archive files + 1 trailing non-archive file with a broken link
    // to prove ABI2 palace inspects 65+ non-archive files, preserves non-archive metadata ahead of archives,
    // exposes shared-primary foreign project files, and never reports false healthy=true.
    const bulkDraft = await f.engine.request('create', { project: 'project', shared: true }, f.context)
    for (let i = 0; i < 70; i++) {
      const idx = String(i).padStart(2, '0')
      await f.engine.request(
        'edit',
        {
          view: bulkDraft.view,
          path: `archives/legacy-v1-bulk/global/arch-${idx}.md`,
          expectedHash: null,
          text: `# Archived ${idx}\nHistorical note ${idx}.\n`,
          sources: [],
        },
        f.context,
      )
    }
    await f.engine.request(
      'edit',
      {
        view: bulkDraft.view,
        path: 'projects/other/system/foreign-abi2.md',
        expectedHash: null,
        text: '---\nname: foreign-abi2\ndescription: Foreign project system file in ABI2\n---\n# Foreign ABI2\n\n- Shared visibility check.\n',
        sources: [],
      },
      f.context,
    )
    for (let i = 0; i < 60; i++) {
      const idx = String(i).padStart(2, '0')
      await f.engine.request(
        'edit',
        {
          view: bulkDraft.view,
          path: `reference/bulk-ref-${idx}.md`,
          expectedHash: null,
          text: `---\nname: bulk-ref-${idx}\ndescription: Bulk reference ${idx}\n---\n# Bulk Reference ${idx}\n\n- Links to [[Core.md]].\n`,
          sources: [],
        },
        f.context,
      )
    }
    await f.engine.request(
      'edit',
      {
        view: bulkDraft.view,
        path: 'system/human/zz-beyond-64.md',
        expectedHash: null,
        text: '---\nname: zz-beyond-64\ndescription: Trailing non-archive file beyond 64 limit\n---\n# Trailing File\n\n- Broken link [[reference/nonexistent-beyond-64.md]].\n',
        sources: [],
      },
      f.context,
    )
    await f.engine.request('ready', { view: bulkDraft.view }, f.context)
    const bulkPrepared = await f.engine.request('prepare', { view: bulkDraft.view, reviewed: [] }, f.context)
    assert.ok('plan' in bulkPrepared)
    const bulkPublished = await new MemoryPublisher(f.engine, f.env).publish(bulkPrepared.plan, f.context)
    assert.equal(bulkPublished.stage, 'reconciled_committed')

    const { palace: bulkPalace } = (await f.engine.request(
      'manage',
      { action: 'palace', project: 'project' },
      f.context,
    )) as unknown as {
      palace: {
        revision: string
        project: string
        healthy: boolean
        coverage: {
          complete: boolean
          inspectedFiles: number
          nonArchiveFiles: number
          totalFiles: number
          filesReturned: number
          filesTruncated: boolean
          brokenLinksTotal: number
          criticalBrokenLinksTotal: number
          advisoryBrokenLinksTotal: number
          brokenLinksTruncated: boolean
        }
        files: { path: string; layer: string; alwaysLoaded: boolean; name?: string }[]
        brokenLinks: { source: string; target: string }[]
      }
    }
    assert.ok(bulkPalace.coverage.nonArchiveFiles >= 65)
    assert.equal(bulkPalace.coverage.inspectedFiles, bulkPalace.coverage.nonArchiveFiles)
    assert.equal(bulkPalace.coverage.complete, true)
    assert.equal(bulkPalace.healthy, true, 'detail broken links are advisory across the ABI2 boundary')
    assert.equal(bulkPalace.coverage.criticalBrokenLinksTotal, 0)
    assert.equal(bulkPalace.coverage.advisoryBrokenLinksTotal, 1)
    assert.equal(bulkPalace.coverage.brokenLinksTotal, 1)
    assert.deepEqual(bulkPalace.brokenLinks, [
      { source: 'system/human/zz-beyond-64.md', target: 'reference/nonexistent-beyond-64.md' },
    ])
    const trailingIdx = bulkPalace.files.findIndex((entry) => entry.path === 'system/human/zz-beyond-64.md')
    const firstArchiveIdx = bulkPalace.files.findIndex((entry) => entry.path.startsWith('archives/'))
    const foreignAbi2Entry = bulkPalace.files.find(
      (entry) => entry.path === 'projects/other/system/foreign-abi2.md',
    )
    assert.ok(trailingIdx >= 0, 'trailing non-archive file beyond 64 is returned in palace.files')
    assert.ok(
      firstArchiveIdx === -1 || trailingIdx < firstArchiveIdx,
      'non-archive files precede archives in ABI2 palace.files',
    )
    assert.ok(foreignAbi2Entry, 'foreign project file is visible in shared-primary ABI2 palace')
    assert.equal(foreignAbi2Entry.alwaysLoaded, false)
    assert.equal(bulkPalace.files[trailingIdx].alwaysLoaded, true)
    const projection = await f.engine.request('projection', { project: 'project', shared: true }, f.context)
    assert.match(projection.system?.['system/human/zz-beyond-64.md'] ?? '', /# Trailing File/)
    assert.equal(projection.projectSystem?.['projects/other/system/foreign-abi2.md'], undefined)
  } finally {
    await f.close()
  }
})

test('management forgetting and rollback match old snapshot oracle without schema/config changes or resurrection', async () => {
  const f = fixture(3)
  const oracle = fixture(3)
  const comparable = (s: ReturnType<typeof f.store.snapshot>) => ({
    files: s.files,
    forgottenPaths: s.forgottenPaths,
    forgottenSources: s.forgottenSources,
    reviewed: s.reviewed,
  })
  try {
    for (const owner of [f, oracle]) {
      const view = owner.store.createView('project', 120000, true)
      owner.store.edit(view, 'deferred/other/keep.md', null, '# Other project knowledge\n', ['source-one'])
      owner.store.integrate(view)
    }
    const initial = f.store.snapshot().revision
    const oldInitial = oracle.store.snapshot().revision
    const configBytes = readFileSync(join(f.root, 'config.json'))
    const expected = oracle.store.forget(oldInitial, [], ['source-one'], 'project')
    const prepared = await f.engine.request(
      'manage',
      { action: 'forget', project: 'project', revision: initial, paths: [], sources: ['source-one'] },
      f.context,
    )
    assert.ok('plan' in prepared)
    assert.equal(
      (await new MemoryPublisher(f.engine, f.env).publish(prepared.plan, f.context)).stage,
      'reconciled_committed',
    )
    assert.deepEqual(comparable(f.store.snapshot()), comparable(expected))
    assert.equal(JSON.parse(f.git('show', 'HEAD:.memory.json')).version, 2)
    assert.ok(
      f.store.snapshot().files['deferred/other/keep.md'],
      'source forgetting never tombstones a foreign project',
    )
    const scoped = await f.engine.request('create', { project: 'project' }, f.context)
    await assert.rejects(
      read(f, scoped.view, 'deferred/other/keep.md'),
      engineError({ reason: 'out-of-scope' }),
    )
    assert.equal((await read(f, scoped.view)).text, f.store.snapshot().files['Core.md'].text)
    const shared = await f.engine.request('create', { project: 'project', shared: true }, f.context)
    assert.equal((await read(f, shared.view, 'deferred/other/keep.md')).text, '# Other project knowledge\n')
    assert.deepEqual(readFileSync(join(f.root, 'config.json')), configBytes)
    const oldRollback = oracle.store.rollback(expected.revision, oldInitial, 'project')
    const rollback = await f.engine.request(
      'manage',
      { action: 'rollback', project: 'project', revision: f.store.snapshot().revision, target: initial },
      f.context,
    )
    assert.ok('plan' in rollback)
    assert.equal(
      (await new MemoryPublisher(f.engine, f.env).publish(rollback.plan, f.context)).stage,
      'reconciled_committed',
    )
    assert.deepEqual(comparable(f.store.snapshot()), comparable(oldRollback))
    assert.ok(!f.store.snapshot().files['global/file-0.md'], 'rollback cannot revive source-forgotten files')
    await assert.rejects(
      f.engine.request(
        'manage',
        { action: 'forget', project: 'project', revision: initial, paths: ['global/file-0.md'], sources: [] },
        f.context,
      ),
      engineError({ reason: 'CAS' }),
    )
    await assert.rejects(
      f.engine.request(
        'manage',
        {
          action: 'forget',
          project: 'project',
          revision: f.store.snapshot().revision,
          paths: ['Core.md'],
          sources: [],
        },
        f.context,
      ),
      engineError(),
    )
    assert.deepEqual(comparable(f.store.snapshot()), comparable(oldRollback))
    const view = await f.engine.request('create', { project: 'project' }, f.context)
    assert.equal((await read(f, view.view)).text, f.store.snapshot().files['Core.md'].text)
    await f.engine.request('cancel', { view: view.view }, f.context)
    await assert.rejects(read(f, view.view), engineError())
    assert.equal(
      JSON.parse(readFileSync(join(f.root, '.views', '.engine-v2', 'drafts', `${view.view}.json`), 'utf8'))
        .state,
      'cancelled',
    )
  } finally {
    await oracle.close()
    await f.close()
  }
})

test('expired locally owned ABI2 primary draft can retire without renewing or publishing', async () => {
  const f = fixture(1)
  try {
    const view = await f.engine.request(
      'create',
      { project: 'project', shared: true, ttlMs: 2000 },
      f.context,
    )
    const path = 'global/stale.md'
    await f.engine.request(
      'edit',
      { view: view.view, path, expectedHash: null, text: '# Retained proposal\n', sources: [] },
      f.context,
    )
    const manifest = join(f.root, '.views', '.engine-v2', 'drafts', `${view.view}.json`)
    const before = JSON.parse(readFileSync(manifest, 'utf8'))
    const revision = f.store.snapshot().revision
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, before.deadline - Date.now() + 20)))
    await assert.rejects(read(f, view.view, path), engineError({ reason: 'deadline' }))
    await assert.rejects(f.engine.request('cancel', { view: view.view }, { current: () => false }))
    assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')), before)
    const raw = readFileSync(manifest)
    writeFileSync(manifest, JSON.stringify({ ...before, deadline: before.deadline + 1 }))
    await assert.rejects(f.engine.request('cancel', { view: view.view }, f.context), engineError())
    writeFileSync(manifest, raw)
    await f.engine.request('cancel', { view: view.view }, f.context)
    assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')), { ...before, state: 'cancelled' })
    const next = await f.engine.request('create', { project: 'project', shared: true }, f.context)
    await f.engine.request(
      'edit',
      { view: next.view, path, expectedHash: null, text: '# New proposal\n', sources: [] },
      f.context,
    )
    assert.equal((await read(f, next.view, path)).text, '# New proposal\n')
    assert.equal(f.store.snapshot().revision, revision)
  } finally {
    await f.close()
  }
})

test('project management can forget deeply nested legacy migration archives', async () => {
  const f = fixture(1)
  const path = 'archives/legacy-v1-abcdef123456/deferred/project/overview.md'
  try {
    const view = f.store.createView('project', 120000, true)
    f.store.edit(view, path, null, '# Archived project memory\n', [])
    f.store.integrate(view)
    const revision = f.store.snapshot().revision
    const prepared = await f.engine.request(
      'manage',
      { action: 'forget', project: 'project', revision, paths: [path], sources: [] },
      f.context,
    )
    assert.ok('plan' in prepared)
    assert.equal(
      (await new MemoryPublisher(f.engine, f.env).publish(prepared.plan, f.context)).stage,
      'reconciled_committed',
    )
    const snapshot = f.store.snapshot()
    assert.equal(snapshot.files[path], undefined)
    assert.ok(snapshot.forgottenPaths.includes(path))
  } finally {
    await f.close()
  }
})

test('retained v2 and legacy conflicts recover after restart with code-point pages, tombstones and byte-preserved legacy files', async () => {
  const f = fixture(1)
  let restarted: MemoryEngineController | undefined
  try {
    const seed = f.store.createView('project')
    const originalFile = seed.files['global/file-0.md'].text
    f.store.edit(seed, 'global/file-0.md', digest(originalFile), originalFile, ['base-source-only'])
    f.store.integrate(seed)
    const legacy = f.store.createView('project')
    const base = f.store.snapshot().revision
    f.store.edit(legacy, 'global/file-0.md', digest(originalFile), '# Legacy 😀 proposal\n', [])
    const proposal = await f.engine.request('create', { project: 'project' }, f.context)
    const original = await read(f, proposal.view, 'global/file-0.md')
    await f.engine.request(
      'edit',
      {
        view: proposal.view,
        path: 'global/file-0.md',
        expectedHash: original.hash as string,
        text: '# New 😀 proposal\n',
        sources: ['source-one'],
      },
      f.context,
    )
    const unrelated = 'global/unrelated-proposal.md'
    await f.engine.request(
      'edit',
      {
        view: proposal.view,
        path: unrelated,
        expectedHash: null,
        text: '# Other proposed note\n',
        sources: [],
      },
      f.context,
    )
    const winner = f.store.createView('project')
    f.store.edit(winner, 'global/file-0.md', digest(winner.files['global/file-0.md'].text), '# Winner\n', [])
    const unrelatedCurrent = 'global/unrelated-current.md'
    f.store.edit(winner, unrelatedCurrent, null, '# Unrelated current file\n', [])
    f.store.integrate(winner)
    assert.ok('conflict' in f.store.integrate(legacy))
    await f.engine.request('ready', { view: proposal.view }, f.context)
    assert.ok(
      'conflict' in (await f.engine.request('prepare', { view: proposal.view, reviewed: [] }, f.context)),
    )
    const legacyPath = join(f.root, '.views', `${legacy.id}.json`)
    const legacyBytes = readFileSync(legacyPath)
    const pid = f.engine.pid
    assert.equal((await f.engine.close()).code, 0)
    assert.throws(() => process.kill(pid!, 0), /ESRCH/)
    restarted = new MemoryEngineController(f.root, f.env)
    const list = await restarted.request('conflicts', { project: 'project' }, f.context)
    assert.equal(list.total, 2)
    const oldPage = f.store.conflicts('project', legacy.id, 'global/file-0.md', 8, 3)
    assert.deepEqual(
      await restarted.request(
        'conflicts',
        { project: 'project', target: legacy.id, path: 'global/file-0.md', offset: 8, limit: 3 },
        f.context,
      ),
      oldPage,
    )
    const page = await restarted.request(
      'conflicts',
      { project: 'project', target: proposal.view, path: 'global/file-0.md', offset: 6, limit: 3 },
      f.context,
    )
    assert.equal(page.text, [...'# New 😀 proposal\n'].slice(6, 9).join(''))
    assert.equal(page.baseRevision, base)
    assert.equal(page.proposalHash, digest('# New 😀 proposal\n'))
    await assert.rejects(
      restarted.request(
        'conflicts',
        { project: 'project', target: proposal.view, expectedConfigHash: '0'.repeat(64) },
        f.context,
      ),
      engineError({ reason: 'CAS' }),
    )
    const beforeForgetting = await restarted.request(
      'conflicts',
      { project: 'project', target: proposal.view },
      {
        ...f.context,
        current: (targets) => !targets.logical.includes(unrelatedCurrent) && f.context.current(targets),
      },
    )
    assert.deepEqual(beforeForgetting.changes, [
      { path: 'global/file-0.md', reason: 'committed-file-changed' },
      { path: unrelated, reason: 'no-current-overlap' },
    ])
    await assert.rejects(
      restarted.request('conflicts', { project: 'other', target: proposal.view }, f.context),
      engineError({ reason: 'out-of-scope' }),
    )
    assert.deepEqual(
      await restarted.request(
        'conflicts',
        { project: 'project', target: proposal.view, path: 'global/file-0.md', offset: 6, limit: 3 },
        f.context,
      ),
      page,
      'same retained proposal remains available to the correct project',
    )
    f.store.forget(f.store.snapshot().revision, [], ['source-one'], 'project')
    assert.deepEqual(
      await restarted.request(
        'conflicts',
        { project: 'project', target: proposal.view, path: 'global/file-0.md' },
        f.context,
      ),
      { id: proposal.view, path: 'global/file-0.md', suppressedByForgetting: true },
    )
    f.store.forget(f.store.snapshot().revision, [], ['base-source-only'], 'project')
    const legacyDetail = await restarted.request(
      'conflicts',
      { project: 'project', target: legacy.id },
      f.context,
    )
    assert.ok(!(legacyDetail.files as string[]).includes('global/file-0.md'))
    assert.deepEqual(
      await restarted.request(
        'conflicts',
        { project: 'project', target: legacy.id, path: 'global/file-0.md' },
        f.context,
      ),
      { id: legacy.id, path: 'global/file-0.md', suppressedByForgetting: true },
    )
    await restarted.request(
      'discard',
      { project: 'project', target: legacy.id, revision: f.store.snapshot().revision },
      f.context,
    )
    assert.deepEqual(readFileSync(legacyPath), legacyBytes)
    assert.equal((await restarted.request('conflicts', { project: 'project' }, f.context)).total, 1)
    const manifest = join(f.root, '.views', '.engine-v2', 'drafts', `${proposal.view}.json`)
    const parsed = JSON.parse(readFileSync(manifest, 'utf8'))
    const originalManifest = readFileSync(manifest)
    parsed.base.refs['Core.md'].hash = '0'.repeat(64)
    writeFileSync(manifest, JSON.stringify(parsed))
    await assert.rejects(
      restarted.request('conflicts', { project: 'project', target: proposal.view }, f.context),
      engineError({ reason: 'unknown', failureStage: 'retained-base' }),
    )
    assert.equal(
      (await restarted.request('conflicts', { project: 'project' }, f.context)).total,
      1,
      'validated discovery metadata remains available when exact recovery fails',
    )
    const tamperedDoctor = (await restarted.request(
      'manage',
      { action: 'doctor', project: 'project' },
      f.context,
    )) as unknown as { doctor: { conflicts: number } }
    assert.equal(tamperedDoctor.doctor.conflicts, 1)
    // Explicitly restore only this test's tamper to probe a separate negative boundary.
    writeFileSync(manifest, originalManifest)
    assert.equal((await restarted.request('conflicts', { project: 'project' }, f.context)).total, 1)
    const unknownJournal = join(
      f.root,
      '.views',
      '.engine-v2',
      'journal',
      '00000000-0000-0000-0000-000000000000.json',
    )
    writeFileSync(unknownJournal, JSON.stringify({ receipt: { stage: 'unknown' } }), { mode: 0o600 })
    await assert.rejects(
      restarted.request(
        'discard',
        { project: 'project', target: proposal.view, revision: f.store.snapshot().revision },
        f.context,
      ),
      engineError(),
    )
    assert.deepEqual(readFileSync(manifest), originalManifest, 'unknown publication is not discard authority')
    assert.ok(existsSync(unknownJournal), 'unknown mutation record is retained; never evicted or replayed')

    const blob = join(f.root, '.views', '.engine-v2', 'blobs', parsed.overlay[unrelated].blob)
    const readOverlay = () =>
      restarted!.request(
        'conflicts',
        { project: 'project', target: proposal.view, path: unrelated },
        f.context,
      )
    const originalPage = await readOverlay()
    assert.equal(originalPage.text, '# Other proposed note\n')
    const originalBlob = readFileSync(blob)
    renameSync(blob, `${blob}.original`)
    writeFileSync(blob, originalBlob, { mode: 0o600 })
    assert.notEqual(lstatSync(blob).ino, lstatSync(`${blob}.original`).ino)
    assert.deepEqual(
      await readOverlay(),
      originalPage,
      'exact restored bytes are inspectable after inode drift',
    )
    const altered = Buffer.from(originalBlob)
    altered[2] = 0x58
    writeFileSync(blob, altered)
    assert.deepEqual(await readOverlay(), {
      id: proposal.view,
      path: unrelated,
      bodyUnavailable: 'unverified',
    })
    rmSync(blob) // This synthetic overlay is unavailable; no other file may become unreadable because of it.
    const detail = await restarted.request(
      'conflicts',
      { project: 'project', target: proposal.view },
      f.context,
    )
    assert.deepEqual(detail.changes, [{ path: unrelated, reason: 'no-current-overlap' }])
    assert.equal(detail.hiddenChanges, 1)
    assert.ok(
      !(detail.files as string[]).includes('global/file-0.md'),
      'forgetting hides paths as well as text',
    )
    assert.deepEqual(await readOverlay(), { id: proposal.view, path: unrelated, bodyUnavailable: 'missing' })
    execFileSync('mkfifo', ['-m', '600', blob])
    const fifoRead = await restarted.request(
      'conflicts',
      { project: 'project', target: proposal.view, path: unrelated },
      { ...f.context, signal: AbortSignal.timeout(1500) },
    )
    assert.deepEqual(fifoRead, { id: proposal.view, path: unrelated, bodyUnavailable: 'unverified' })
    assert.deepEqual(
      await restarted
        .request(
          'conflicts',
          { project: 'project', target: proposal.view, path: 'Core.md', limit: 1 },
          f.context,
        )
        .then(({ suppressedByForgetting, text }) => ({ suppressedByForgetting, text })),
      { suppressedByForgetting: undefined, text: '#' },
    )
    rmSync(blob) // Only the FIFO created by this fixture; restore the missing-body case.
    const revision = f.store.snapshot().revision
    const discardArgs = { project: 'project', target: proposal.view, revision }
    const marker = join(f.root, '.views', '.engine-v2', 'discarded', `${proposal.view}.json`)
    await assert.rejects(restarted.request('discard', discardArgs, f.context), engineError())
    assert.equal(
      existsSync(marker),
      false,
      'unreadable body is not permission to bypass an unknown operation',
    )
    rmSync(unknownJournal) // Remove only the synthetic invalid operation, not a product recovery step.
    await assert.rejects(
      restarted.request('discard', { ...discardArgs, project: 'other' }, f.context),
      engineError({ reason: 'out-of-scope' }),
    )
    await assert.rejects(
      restarted.request('discard', { ...discardArgs, revision: base }, f.context),
      engineError({ reason: 'CAS' }),
    )
    assert.deepEqual(await restarted.request('discard', discardArgs, f.context), { discarded: proposal.view })
    assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), {
      id: proposal.view,
      hash: digest(originalManifest.toString('utf8')),
    })
    assert.equal((await restarted.request('conflicts', { project: 'project' }, f.context)).total, 0)
    assert.deepEqual(readFileSync(manifest), originalManifest)
    assert.equal(f.store.snapshot().revision, revision)
  } finally {
    if (restarted) {
      const pid = restarted.pid
      assert.equal((await restarted.close()).code, 0)
      assert.throws(() => process.kill(pid!, 0), /ESRCH/)
    }
    await f.close()
  }
})

test('bounded synthetic non-learning/uncertainty episodes checkpoint reviewed metadata without knowledge changes', async () => {
  const f = fixture(0)
  try {
    const episodes: Episode[] = Array.from({ length: 5 }, (_, i) => ({
      id: digest(`episode-${i}`),
      project: 'project',
      session: 'synthetic-session',
      evidence: 'observed-native-unverified',
      observedAt: `2026-01-01T00:00:0${i}.000Z`,
      entryHash: digest(`entry-${i}`),
      input: {
        text:
          i % 2 === 0
            ? 'For this one response only, use a shorter explanation.'
            : 'Maybe use a different formatter; I have not decided on a durable preference.',
        source: 'rpc',
      },
      actions: [{ text: 'Verified outcome', tools: ['bash'] }],
      results: [{ tool: 'bash', error: false, text: 'ok' }],
      outcome: 'completed',
    }))
    for (const episode of episodes) {
      f.store.recordEpisode(episode.id, episode)
      assert.deepEqual(await f.engine.request('observe', { episode }, f.context), { recorded: true })
    }
    assert.deepEqual(
      await f.engine.request('episodes', { project: 'project' }, f.context),
      f.store.pendingEpisodes('project'),
    )
    const pending = f.store.pendingEpisodes('project')
    assert.equal(pending.length, 4)
    const knowledgeBefore = f.store.snapshot().files
    const { view } = await f.engine.request('create', { project: 'project' }, f.context)
    await f.engine.request('ready', { view }, f.context)
    const prepared = await f.engine.request(
      'prepare',
      { view, reviewed: pending.map((e) => e.id) },
      f.context,
    )
    assert.ok('plan' in prepared)
    assert.deepEqual(
      prepared.plan.changes.map((c) => c.path),
      ['.memory.json'],
    )
    assert.equal(
      (await new MemoryPublisher(f.engine, f.env).publish(prepared.plan, f.context)).stage,
      'reconciled_committed',
    )
    assert.equal(f.store.pendingEpisodes('project').length, 1)
    assert.deepEqual(
      f.store.snapshot().files,
      knowledgeBefore,
      'reviewed no-change checkpoint is not invented learning',
    )
    assert.deepEqual(
      await f.engine.request('episodes', { project: 'project' }, f.context),
      f.store.pendingEpisodes('project'),
    )
    const forgotten = episodes[4]
    f.store.forget(f.store.snapshot().revision, [], [forgotten.id], 'project')
    const episodeState = () =>
      Object.fromEntries(
        readdirSync(join(f.root, '.episodes'))
          .sort()
          .map((name) => [name, readFileSync(join(f.root, '.episodes', name))]),
      )
    const beforeRejectedObservations = episodeState()
    await assert.rejects(f.engine.request('observe', { episode: forgotten }, f.context), engineError())
    assert.deepEqual(episodeState(), beforeRejectedObservations, 'forgotten episode is not recreated')
    const invalid = { ...episodes[0], actions: Array.from({ length: 5 }, () => ({ text: 'Too many' })) }
    assert.throws(() => f.store.recordEpisode(invalid.id, invalid), /episode/)
    await assert.rejects(f.engine.request('observe', { episode: invalid }, f.context), engineError())
    const changed = { ...episodes[0], input: { text: 'Changed', source: 'rpc' } }
    assert.throws(() => f.store.recordEpisode(changed.id, changed), /changed/)
    await assert.rejects(f.engine.request('observe', { episode: changed }, f.context), engineError())
    assert.deepEqual(episodeState(), beforeRejectedObservations, 'no rejected observation replaces bytes')
    assert.deepEqual(await f.engine.request('observe', { episode: episodes[0] }, f.context), {
      recorded: true,
    })
    assert.deepEqual(episodeState(), beforeRejectedObservations, 'unchanged observation remains idempotent')
  } finally {
    await f.close()
  }
})

test('bounded synthetic durable correction replaces its existing owner, not an incident append', async () => {
  const f = fixture(1)
  try {
    const episode: Episode = {
      id: digest('synthetic-durable-correction'),
      project: 'project',
      session: 'synthetic-session',
      evidence: 'observed-native-unverified',
      observedAt: '2026-01-01T00:00:00.000Z',
      entryHash: digest('synthetic-correction-entry'),
      input: {
        text: 'Correct the reusable method: verify the current owner before changing shared state, because stale observations can mislead.',
        source: 'rpc',
      },
      actions: [{ text: 'Verified the owner against current source.', tools: ['bash'] }],
      results: [{ tool: 'bash', error: false, text: 'Current owner verified.' }],
      outcome: 'completed',
    }
    await f.engine.request('observe', { episode }, f.context)
    const before = f.store.snapshot()
    const { view } = await f.engine.request('create', { project: 'project' }, f.context)
    const owner = await read(f, view, 'global/file-0.md')
    assert.ok('hash' in owner && typeof owner.hash === 'string')
    const correction =
      '# Reusable method\nVerify the current owner before changing shared state. Stale observations can mislead.\n'
    await f.engine.request(
      'edit',
      { view, path: 'global/file-0.md', expectedHash: owner.hash, text: correction, sources: [episode.id] },
      f.context,
    )
    await f.engine.request('ready', { view }, f.context)
    const prepared = await f.engine.request('prepare', { view, reviewed: [episode.id] }, f.context)
    assert.ok('plan' in prepared)
    assert.equal(
      (await new MemoryPublisher(f.engine, f.env).publish(prepared.plan, f.context)).stage,
      'reconciled_committed',
    )
    const after = f.store.snapshot()
    assert.deepEqual(
      Object.keys(after.files).sort(),
      Object.keys(before.files).sort(),
      'no dated incident file added',
    )
    assert.equal(after.files['global/file-0.md'].text, correction)
    assert.deepEqual(after.files['global/file-0.md'].sources, [episode.id])
    assert.equal(after.files['Core.md'].text, before.files['Core.md'].text)
    assert.equal(f.store.pendingEpisodes('project').length, 0)
    assert.ok(
      !Object.values(after.files).some((file) => file.text.includes('Synthetic body')),
      'contradicted owner text replaced rather than accumulated',
    )
  } finally {
    await f.close()
  }
})

test('projection directory indexes match ABI1 and ABI2 with committed ancestry and forgetting', async () => {
  const f = fixture(0)
  try {
    const view = f.store.createView('project', 120000, true)
    const initial = [
      'reference/area/index.md',
      'system/human/index.md',
      'system/human/prefs/index.md',
      'projects/project/reference/index.md',
      'projects/other/reference/index.md',
      'deferred/other/index.md',
      'archives/project/index.md',
    ]
    for (const path of initial) f.store.edit(view, path, null, '# Index\n', [])
    f.store.integrate(view)
    const project = { project: 'project', shared: true }
    const before = await f.engine.request('projection', project, f.context)
    assert.deepEqual(before, f.store.projection('project', true))
    assert.deepEqual(
      before.discovery.directories?.map((d) => d.index),
      ['projects/project/reference/index.md', 'system/human/index.md', 'system/human/prefs/index.md'],
    )
    const next = f.store.createView('project', 120000, true)
    f.store.edit(next, 'reference/index.md', null, '# Reference\n', [])
    for (let i = 0; i < 33; i++)
      f.store.edit(next, `reference/a${i.toString().padStart(2, '0')}/index.md`, null, '# Area\n', [])
    f.store.integrate(next)
    const after = await f.engine.request('projection', project, f.context)
    assert.deepEqual(after, f.store.projection('project', true))
    assert.equal(after.discovery.directories?.length, 32)
    assert.equal(after.discovery.directoriesTruncated, true)
    const ledgerPath = join(f.root, '.memory.json')
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'))
    ledger.forgottenPaths.push('reference/index.md')
    writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 })
    execFileSync('git', ['add', '.memory.json'], { cwd: f.root })
    execFileSync('git', ['commit', '-m', 'Synthetic index forgetting'], { cwd: f.root })
    const forgotten = await f.engine.request('projection', project, f.context)
    assert.deepEqual(forgotten, f.store.projection('project', true))
    assert.ok(!forgotten.discovery.directories?.some((d) => d.index.startsWith('reference/')))
    assert.equal(forgotten.discovery.directoriesTruncated, undefined)
  } finally {
    await f.close()
  }
})

test('new selective read/query/topic/projection match legacy result semantics including no-op draft basis', async () => {
  const f = fixture(3)
  try {
    const old = f.store.createView('project', 120000, true)
    const { view } = await f.engine.request('create', { project: 'project', shared: true }, f.context)
    const files = old.files
    for (const selection of [
      { topic: '' },
      { topic: '*', offset: 1, limit: 2 },
      { query: 'subject', limit: 1 },
      { query: 'missing' },
    ]) {
      const parsed = parseMemoryRead(selection)
      assert.ok(parsed.mode === 'topic' || parsed.mode === 'query')
      const result = await f.engine.request('read', { view, selection }, f.context)
      const { revision, baseRevision, currentRevision, basis, freshness, ...selected } = result
      assert.deepEqual(selected, retrieveMemory(files, parsed))
    }
    assert.deepEqual(
      await f.engine.request('projection', { project: 'project', shared: true }, f.context),
      f.store.projection('project', true),
    )
    const page = await read(f, view)
    await f.engine.request(
      'edit',
      { view, path: 'Core.md', expectedHash: page.hash as string, text: page.text as string, sources: [] },
      f.context,
    )
    assert.equal((await read(f, view)).basis, 'view-snapshot')
  } finally {
    await f.close()
  }
})

test('hardlinks and loose modes rejected; legacy/default import does not activate child or v2 namespace', async () => {
  const f = fixture(0)
  try {
    assert.equal(existsSync(join(f.root, '.views', '.engine-v2')), false)
    f.store.projection('project')
    assert.equal(f.engine.pid, undefined)
    const expectedConfig = { config: f.config, configHash: digest(JSON.stringify(f.config)) }
    assert.deepEqual(await f.engine.request('config', {}, f.context), expectedConfig)
    const alias = join(f.dir, 'alias')
    linkSync(join(f.root, 'config.json'), alias)
    await assert.rejects(
      f.engine.request('config', {}, f.context),
      engineError({ reason: 'unknown', failureStage: 'config' }),
    )
    assert.equal(lstatSync(join(f.root, 'config.json')).nlink, 2)
    rmSync(alias)
    assert.deepEqual(await f.engine.request('config', {}, f.context), expectedConfig)
    chmodSync(join(f.root, 'config.json'), 0o644)
    await assert.rejects(
      f.engine.request('config', {}, f.context),
      engineError({ reason: 'unknown', failureStage: 'config' }),
    )
    assert.equal(lstatSync(join(f.root, 'config.json')).mode & 0o777, 0o644)
    chmodSync(join(f.root, 'config.json'), 0o600)
    assert.deepEqual(await f.engine.request('config', {}, f.context), expectedConfig)
    assert.deepEqual(newConfig(JSON.stringify(f.config)), parseConfig(JSON.stringify(f.config)))
    for (const path of [
      'Core.md',
      'index.md',
      'global/a.md',
      'procedures/a.md',
      'deferred/project/a.md',
      'archives/project/history/a.md',
      'archives/legacy-v1-abcdef123456/deferred/project/a.md',
      '../Core.md',
      'global/A.md',
      'global/x/y.md',
    ])
      assert.equal(newPath(path, 'project'), allowedPath(path, 'project'))
  } finally {
    await f.close()
  }
})

async function recoveryPlan(f: ReturnType<typeof fixture>) {
  const { view } = await f.engine.request('create', { project: 'project' }, f.context)
  const core = await read(f, view)
  await f.engine.request(
    'edit',
    { view, path: 'Core.md', expectedHash: core.hash as string, text: '# Durable proposal\n', sources: [] },
    f.context,
  )
  const plan = await ready(f, view)
  const chunk = await f.engine.request(
    'chunk',
    { plan: plan.id, digest: plan.digest, path: 'Core.md', offset: 0 },
    f.context,
  )
  assert.equal(Buffer.from(chunk.data, 'base64').toString('utf8'), '# Durable proposal\n')
  return plan
}
test('retained integration refuses partial edits, provenance drift, forgetting and changed HEAD at prepare', async () => {
  const f = fixture(1)
  const peer = new MemoryEngineController(f.root, f.env)
  try {
    const path = 'global/file-0.md'
    const { configHash } = await peer.request('config', {}, f.context)
    const file = f.store.snapshot().files[path]
    const pending = await recoveryPlan(f)
    const save = async (multiple: boolean) => {
      const created = await peer.request(
        'create',
        { project: 'project', shared: true, retainIfBlocked: true },
        f.context,
      )
      const body = file.text + 'Selected edit.\n'
      await peer.request(
        'edit',
        {
          view: created.view,
          path,
          expectedHash: digest(file.text),
          text: body,
          sources: ['proposed-source'],
        },
        f.context,
      )
      if (multiple)
        await peer.request(
          'edit',
          { view: created.view, path: 'index.md', mode: 'append', text: 'Other edit' },
          f.context,
        )
      await peer.request('ready', { view: created.view }, f.context)
      assert.deepEqual(
        await peer.request('prepare', { view: created.view, reviewed: [], retainIfBlocked: true }, f.context),
        {
          savedProposal: created.view,
          committed: false,
        },
      )
      return {
        project: 'project',
        configHash,
        path,
        target: created.view,
        proposalHash: digest(body),
        revision: created.base,
      }
    }
    const one = await save(false)
    const multi = await save(true)
    await f.engine.retireUnpublished(pending.view, f.context)
    const stage = (input: typeof one) => peer.request('stageProposal', input, f.context)
    await assert.rejects(stage(multi), engineError({ reason: 'invalid-arguments' }))
    await assert.rejects(stage({ ...one, project: 'other' }), engineError({ reason: 'invalid-arguments' }))
    await assert.rejects(
      peer.request('stageProposal', one, {
        current: (targets) => !targets.logical.includes(path),
      }),
    )
    // An anonymous fixture lock has no executor identity. Selection cannot remove it or treat it as drained.
    const lock = join(f.root, '.lock')
    mkdirSync(lock, { mode: 0o700 })
    try {
      await assert.rejects(stage(one), engineError({ reason: 'publication-blocked' }))
      assert.deepEqual(readdirSync(lock), [])
    } finally {
      rmSync(lock, { recursive: true })
    }
    const retainedFile = join(f.root, '.views/.engine-v2/overflow-drafts', `${one.target}.json`)
    const retainedBefore = readFileSync(retainedFile)
    const journalled = await stage(one)
    assert.ok('view' in journalled)
    const prepared = await peer.request(
      'prepare',
      { view: journalled.view, reviewed: [], expectedRevision: one.revision },
      f.context,
    )
    assert.ok('plan' in prepared)
    const journalledFile = join(f.root, '.views/.engine-v2/drafts', `${journalled.view}.json`)
    const journalledBefore = readFileSync(journalledFile)
    await assert.rejects(peer.request('cancel', { view: journalled.view, stagedFrom: one.target }, f.context))
    assert.deepEqual(readFileSync(journalledFile), journalledBefore)
    await peer.retireUnpublished(journalled.view, f.context)
    const ready = await stage(one)
    assert.ok('view' in ready)
    const readyFile = join(f.root, '.views/.engine-v2/drafts', `${ready.view}.json`)
    const before = f.store.snapshot()
    const winner = f.store.createView('project')
    f.store.edit(winner, path, digest(file.text), file.text, ['concurrent-source'])
    f.store.integrate(winner)
    const changed = f.store.snapshot()
    assert.notEqual(changed.revision, before.revision)
    await assert.rejects(
      peer.request(
        'prepare',
        {
          view: ready.view,
          reviewed: [],
          expectedRevision: before.revision,
        },
        f.context,
      ),
      engineError({ reason: 'CAS' }),
    )
    const selection = { view: ready.view, stagedFrom: one.target }
    await assert.rejects(peer.request('cancel', selection, { current: () => false }))
    await assert.rejects(peer.request('cancel', { ...selection, stagedFrom: multi.target }, f.context))
    assert.equal(parseDraft(readFileSync(readyFile, 'utf8')).state, 'ready')
    await peer.request('cancel', selection, f.context)
    assert.equal(parseDraft(readFileSync(readyFile, 'utf8')).state, 'cancelled')
    assert.deepEqual(readFileSync(retainedFile), retainedBefore)
    await assert.rejects(stage({ ...one, revision: changed.revision }), engineError({ reason: 'CAS' }))
    assert.deepEqual(f.store.snapshot().files[path].sources, ['concurrent-source'])
    f.store.forget(changed.revision, [], ['proposed-source'], 'project')
    const forgotten = f.store.snapshot()
    await assert.rejects(
      stage({ ...one, revision: forgotten.revision }),
      engineError({ reason: 'unknown', readInvalidation: 'forgetting' }),
    )
    assert.deepEqual(f.store.snapshot(), forgotten)
  } finally {
    await peer.close()
    await f.close()
  }
})
test('prepare refuses retained canonical lock before journal creation and cleanup preserves owner evidence', async () => {
  const f = fixture(0)
  try {
    const plan = await recoveryPlan(f)
    assert.equal(
      (await new MemoryPublisher(f.engine, f.env).publish(plan, f.context)).stage,
      'reconciled_committed',
    )
    const journal = join(f.root, '.views/.engine-v2/journal', `${plan.id}.json`)
    const proposal = join(f.root, '.views/.engine-v2/drafts', `${plan.view}.json`)
    const next = await f.engine.request('create', { project: 'project' }, f.context)
    await f.engine.request('ready', { view: next.view }, f.context)
    const readyPath = join(f.root, '.views/.engine-v2/drafts', `${next.view}.json`)
    const readyBytes = readFileSync(readyPath)
    const journalBytes = readFileSync(journal)
    const proposalBytes = readFileSync(proposal)
    await acquireOperationLock(f.root, plan.id, plan.digest, randomUUID(), f.context)
    const lockBytes = readFileSync(join(f.root, '.lock/owner.json'))
    const names = readdirSync(join(f.root, '.views/.engine-v2/journal'))
    await assert.rejects(
      f.engine.request('prepare', { view: next.view, reviewed: [] }, f.context),
      engineError({ reason: 'publication-blocked' }),
    )
    assert.deepEqual(readdirSync(join(f.root, '.views/.engine-v2/journal')), names)
    assert.deepEqual(readFileSync(readyPath), readyBytes)
    const cleanup = await f.engine.request('manage', { action: 'cleanup', project: 'project' }, f.context)
    assert.ok('cleanup' in cleanup)
    assert.equal(cleanup.cleanup.reclaimedJournals, 0)
    assert.equal(cleanup.cleanup.reclaimedDrafts, 0)
    assert.deepEqual(readFileSync(journal), journalBytes)
    assert.deepEqual(readFileSync(proposal), proposalBytes)
    assert.deepEqual(readFileSync(join(f.root, '.lock/owner.json')), lockBytes)
    const core = await read(f, next.view)
    await f.engine.request(
      'edit',
      {
        view: next.view,
        path: 'Core.md',
        expectedHash: core.hash as string,
        text: '# Still editable\n',
        sources: [],
      },
      f.context,
    )
    assert.equal((await read(f, next.view)).text, '# Still editable\n')
  } finally {
    await f.close()
  }
})

test('actual local unpublished retirement settles only its journal under missing or foreign lock', async () => {
  for (const variant of [
    'missing',
    'foreign',
    'revoked',
    'foreign-controller',
    'generic-drain',
    'proposal',
    'owner',
  ] as const) {
    const f = fixture(0)
    let observer: MemoryEngineController | undefined
    try {
      const plan = await recoveryPlan(f)
      const journal = join(f.root, '.views/.engine-v2/journal', `${plan.id}.json`)
      const before = readFileSync(journal)
      const head = f.git('rev-parse', 'HEAD')
      const proposalPath = join(f.root, '.views/.engine-v2/drafts', `${plan.view}.json`)
      const proposalBytes = readFileSync(proposalPath)
      if (variant === 'missing' || variant === 'foreign') {
        await assert.rejects(
          new MemoryPublisher(f.engine, f.env).publish(plan, { current: () => false }),
          /authority|current/i,
        )
        assert.deepEqual(readFileSync(journal), before)
        assert.deepEqual(readFileSync(proposalPath), proposalBytes)
      }
      let owner
      if (variant !== 'missing')
        owner = await acquireOperationLock(f.root, randomUUID(), 'b'.repeat(64), randomUUID(), f.context)
      const lockPath = join(f.root, '.lock/owner.json')
      const lockBytes = existsSync(lockPath) ? readFileSync(lockPath) : undefined
      if (variant === 'proposal') {
        const path = join(f.root, '.views/.engine-v2/drafts', `${plan.view}.json`)
        const draft = JSON.parse(readFileSync(path, 'utf8'))
        writeFileSync(path, `${JSON.stringify({ ...draft, state: 'cancelled' })}\n`, { mode: 0o600 })
      }
      if (variant === 'owner') {
        const record = parseOperation(before.toString())
        record.owner = owner!
        writeFileSync(journal, `${JSON.stringify(record)}\n`, { mode: 0o600 })
      }
      if (variant === 'revoked') {
        await assert.rejects(
          f.engine.retireUnpublished(plan.view, { current: () => false }),
          /authority|current/i,
        )
        assert.deepEqual(readFileSync(journal), before)
      } else if (variant === 'foreign-controller' || variant === 'generic-drain') {
        if (variant === 'generic-drain') {
          const executor = reserveExecutor(f.root, plan)
          executor.beginLock()
          executor.seal()
        }
        observer = new MemoryEngineController(f.root, f.env)
        assert.equal(await observer.retireUnpublished(plan.view, f.context), undefined)
        const result = await observer.request('recover', { plan: plan.id, digest: plan.digest }, f.context)
        assert.equal(result.receipt.stage, 'unknown')
        assert.equal(parseOperation(readFileSync(journal, 'utf8')).receipt.stage, 'unknown')
      } else if (variant === 'owner') {
        const ownedBytes = readFileSync(journal)
        await assert.rejects(f.engine.retireUnpublished(plan.view, f.context), engineError())
        assert.deepEqual(readFileSync(journal), ownedBytes)
      } else {
        const result = await f.engine.retireUnpublished(plan.view, f.context)
        const expected = variant === 'proposal' ? 'unknown' : 'not_committed_dirty'
        assert.equal(result?.receipt.stage, expected)
        assert.equal(parseOperation(readFileSync(journal, 'utf8')).receipt.stage, expected)
        assert.equal(f.engine.ownsPlan(plan), false)
      }
      assert.equal(f.git('rev-parse', 'HEAD'), head)
      if (lockBytes) assert.deepEqual(readFileSync(lockPath), lockBytes)
      else assert.equal(existsSync(join(f.root, '.lock')), false)
      if (variant === 'missing') {
        // A failed before admission, then its actual owner retired it. Neither a
        // fabricated commit nor manual cleanup is needed for independent job B.
        const next = await f.engine.request('create', { project: 'project' }, f.context)
        const core = await read(f, next.view)
        await f.engine.request(
          'edit',
          {
            view: next.view,
            path: 'Core.md',
            expectedHash: core.hash as string,
            text: '# Independent B\n',
            sources: [],
          },
          f.context,
        )
        const nextPlan = await ready(f, next.view)
        const result = await new MemoryPublisher(f.engine, f.env).publish(nextPlan, f.context)
        assert.equal(result.stage, 'reconciled_committed')
        assert.equal(f.git('rev-list', '--count', `${head}..HEAD`), '1')
        assert.equal(readFileSync(join(f.root, 'Core.md'), 'utf8'), '# Independent B\n')
        assert.deepEqual(readFileSync(proposalPath), proposalBytes, 'A proposal remains preserved')
        assert.equal(parseOperation(readFileSync(journal, 'utf8')).receipt.stage, 'not_committed_dirty')
        assert.equal(existsSync(join(f.root, '.lock')), false)
      }
    } finally {
      await observer?.close()
      await f.close()
    }
  }
})

for (const variant of ['owned', 'no-executor', 'foreign', 'dirty', 'hard-cap'] as const) {
  test(`oversized exact historical commit recovery retains boundaries: ${variant}`, async () => {
    const f = fixture(1)
    try {
      // Set the low configuration BEFORE preparation, so the plan's actual
      // semantic configHash is the low limit, not a rewritten operation hash.
      writeFileSync(join(f.root, 'config.json'), `${JSON.stringify({ ...f.config, totalBytes: 65536 })}\n`)
      const plan = await recoveryPlan(f)
      const executor = variant === 'no-executor' ? undefined : reserveExecutor(f.root, plan)
      const owner = await acquireOperationLock(
        f.root,
        plan.id,
        plan.digest,
        variant === 'foreign' ? randomUUID() : (executor?.nonce ?? randomUUID()),
        f.context,
      )
      await f.engine.request('claim', { plan: plan.id, digest: plan.digest, owner }, f.context)
      const journal = join(f.root, '.views/.engine-v2/journal', `${plan.id}.json`)
      const original = parseOperation(readFileSync(journal, 'utf8'))
      assert.equal(original.immutable.plan.configHash, plan.configHash)
      // Fixture-only historical scoped-publication simulation: the original
      // prepared plan edits Core, while an unchanged shared file grew past the
      // configured aggregate before the committed tree was observed. Current
      // prepare prevents this new plan; no production bypass or forged executor.
      const text = '# Shared\n' + 'x'.repeat(70000) + '\n'
      writeFileSync(join(f.root, 'Core.md'), '# Durable proposal\n')
      writeFileSync(join(f.root, 'global/file-0.md'), text)
      f.git('add', '--', 'Core.md', 'global/file-0.md')
      f.git('commit', '-m', 'Fixture historical oversized tree')
      const committed = f.git('rev-parse', 'HEAD')
      original.immutable.next['global/file-0.md'] = {
        hash: digest(text),
        size: Buffer.byteLength(text),
        sources: original.immutable.ledger.sources['global/file-0.md'],
      }
      original.immutable.tree = f
        .git('ls-tree', '-rz', '--full-tree', committed)
        .split('\0')
        .filter(Boolean)
        .sort()
      if (variant === 'hard-cap') {
        // A malformed historical record above the absolute ceiling must never
        // become authority even though its observed commit is over the low limit.
        original.immutable.next['global/file-0.md'].size = limits.file + 1
      }
      original.immutableHash = digest(JSON.stringify(original.immutable))
      original.receipt = { stage: 'head_observed' }
      original.sequence++
      writeFileSync(journal, `${JSON.stringify(original)}\n`)
      if (variant === 'dirty') writeFileSync(join(f.root, 'Core.md'), '# Dirty after commit\n')
      executor?.seal()
      // A second controller observes the historical record without treating the
      // original preparation as an unpublished plan; the executor reference is shared.
      const observer = new MemoryEngineController(f.root, f.env)
      try {
        if (variant === 'hard-cap') {
          await assert.rejects(
            new MemoryPublisher(observer, f.env).reconcileExisting(plan.id, plan.digest, f.context),
            engineError(),
          )
        } else {
          const result = await new MemoryPublisher(observer, f.env).reconcileExisting(
            plan.id,
            plan.digest,
            f.context,
          )
          assert.equal(
            result.stage,
            variant === 'dirty' ? 'unknown' : 'reconciled_committed',
            JSON.stringify(parseOperation(readFileSync(journal, 'utf8')).receipt),
          )
          assert.equal(result.lockRetained, variant !== 'owned')
          assert.equal(result.revision, committed)
        }
      } finally {
        await observer.close()
      }
      assert.equal(existsSync(join(f.root, '.lock')), variant !== 'owned')
      assert.equal(f.git('rev-parse', 'HEAD'), committed, 'reconciliation never replays publication')
    } finally {
      await f.close()
    }
  })
}

for (const stop of ['prepared', 'worktree_mutating', 'index_staged', 'commit_start_intent']) {
  test(`durable SAME-operation recovery after ${stop} authority loss never replays or grants chunks`, async () => {
    const f = fixture(0)
    let fresh: MemoryEngineController | undefined
    try {
      const plan = await recoveryPlan(f)
      const journal = join(f.root, '.views/.engine-v2/journal', `${plan.id}.json`)
      const proposal = join(f.root, '.views/.engine-v2/drafts', `${plan.view}.json`)
      const proposalBefore = readFileSync(proposal)
      const initial = parseOperation(readFileSync(journal, 'utf8'))
      assert.equal(initial.sequence, 0)
      assert.equal(initial.immutable.plan.digest, plan.digest)
      assert.ok(initial.immutable.tree.length)
      let live = true
      const context: OperationContext = {
        current(targets) {
          if (
            live &&
            targets.physical.includes(join(f.root, 'config.json')) &&
            parseOperation(readFileSync(journal, 'utf8')).receipt.stage === stop
          )
            live = false
          return live
        },
      }
      const before = f.git('rev-parse', 'HEAD')
      const result = await new MemoryPublisher(f.engine, f.env).publish(plan, context)
      assert.equal(result.stage, 'unknown')
      await f.engine.close()
      if (stop === 'prepared') {
        const module = new URL('../lib/agent-memory/engine/controller.ts', import.meta.url).href
        const publisher = new URL('../lib/agent-memory/engine/publisher.ts', import.meta.url).href
        const external = execFileSync(
          process.execPath,
          [
            '--experimental-strip-types',
            '--input-type=module',
            '-e',
            `import { MemoryEngineController } from ${JSON.stringify(module)};
           import { MemoryPublisher } from ${JSON.stringify(publisher)};
           const e = new MemoryEngineController(process.argv[1]);
           try { console.log(JSON.stringify(await new MemoryPublisher(e).reconcileExisting(process.argv[2], process.argv[3], { current: () => true }))) }
           finally { await e.close() }`,
            f.root,
            plan.id,
            plan.digest,
          ],
          { env: f.env, encoding: 'utf8', timeout: 15000 },
        )
        assert.equal(
          JSON.parse(external.trim()).stage,
          'unknown',
          'another process has no trusted executor-drain reference',
        )
      }
      fresh = new MemoryEngineController(f.root, f.env)
      const recovered = await new MemoryPublisher(fresh, f.env).reconcileExisting(
        plan.id,
        plan.digest,
        f.context,
      )
      assert.equal(recovered.stage, 'not_committed_dirty')
      assert.equal(typeof recovered.indexDirty, 'boolean')
      assert.equal(typeof recovered.worktreeDirty, 'boolean')
      assert.equal(f.git('rev-parse', 'HEAD'), before)
      assert.deepEqual(readFileSync(proposal), proposalBefore)
      assert.ok(parseOperation(readFileSync(journal, 'utf8')).sequence > initial.sequence)
      assert.equal(fresh.ownsPlan(plan), false)
      await assert.rejects(new MemoryPublisher(fresh, f.env).publish(plan, f.context), /Parent-owned/)
      const recoveredJournal = readFileSync(journal)
      await assert.rejects(
        fresh.request('chunk', { plan: plan.id, digest: plan.digest, path: 'Core.md', offset: 0 }, f.context),
        engineError(),
      )
      assert.deepEqual(
        readFileSync(journal),
        recoveredJournal,
        'recovered observation grants no chunk authority',
      )
      assert.deepEqual(readFileSync(proposal), proposalBefore)
      assert.equal(f.git('rev-parse', 'HEAD'), before)
    } finally {
      await fresh?.close()
      await f.close()
    }
  })
}

test('unchanged HEAD during live hook is unknown; later exact same-Pi drain recovers one commit and exact lock', async () => {
  const f = fixture(0)
  const fresh = new MemoryEngineController(f.root, f.env)
  const marker = join(f.dir, 'hook-start')
  const release = join(f.dir, 'hook-release')
  let publishing: Promise<unknown> | undefined
  try {
    const plan = await recoveryPlan(f)
    writeFileSync(
      join(f.root, '.git/hooks/pre-commit'),
      `#!/bin/sh\necho $$ >> '${marker}'\nwhile [ ! -f '${release}' ]; do sleep 0.05; done\n`,
      { mode: 0o700 },
    )
    const before = f.git('rev-parse', 'HEAD')
    publishing = new MemoryPublisher(f.engine, f.env).publish(plan, f.context)
    for (let i = 0; i < 200 && !existsSync(marker); i++) await delay(20)
    assert.ok(existsSync(marker))
    assert.equal(f.git('rev-parse', 'HEAD'), before)
    const early = await new MemoryPublisher(fresh, f.env).reconcileExisting(plan.id, plan.digest, f.context)
    assert.equal(early.stage, 'unknown')
    assert.equal(early.lockRetained, true)
    process.kill(Number(readFileSync(marker, 'utf8').trim()), 0)
    writeFileSync(release, '')
    await publishing
    const revision = f.git('rev-parse', 'HEAD')
    assert.notEqual(revision, before)
    const late = await new MemoryPublisher(fresh, f.env).reconcileExisting(plan.id, plan.digest, f.context)
    assert.equal(late.stage, 'reconciled_committed')
    assert.equal(late.revision, revision)
    assert.equal(late.lockRetained, false)
    assert.equal(readFileSync(marker, 'utf8').trim().split('\n').length, 1, 'never a second commit/hook')
    assert.equal(existsSync(join(f.root, '.lock')), false)
  } finally {
    writeFileSync(release, '')
    await publishing
    await fresh.close()
    await f.close()
  }
})

for (const stop of ['commit_started', 'head_observed', 'reconciled_committed']) {
  test(`authority loss after durable ${stop} retains non-stealable CAS and observed commit without replay`, async () => {
    const f = fixture(0)
    let fresh: MemoryEngineController | undefined
    try {
      const plan = await recoveryPlan(f)
      const journal = join(f.root, '.views/.engine-v2/journal', `${plan.id}.json`)
      const marker = join(f.dir, 'commit-count')
      writeFileSync(join(f.root, '.git/hooks/pre-commit'), `#!/bin/sh\necho invoked >> '${marker}'\n`, {
        mode: 0o700,
      })
      let live = true
      const context: OperationContext = {
        current() {
          if (live && parseOperation(readFileSync(journal, 'utf8')).receipt.stage === stop) live = false
          return live
        },
      }
      const before = f.git('rev-parse', 'HEAD')
      const result = await new MemoryPublisher(f.engine, f.env).publish(plan, context)
      assert.equal(live, false, 'fault actually fired after the specified durable journal')
      assert.equal(result.stage, 'unknown')
      assert.equal(result.lockRetained, true)
      const committed = f.git('rev-parse', 'HEAD')
      assert.notEqual(committed, before)
      const oldPid = f.engine.pid
      await f.engine.close()
      assert.throws(() => process.kill(oldPid!, 0), /ESRCH/)
      fresh = new MemoryEngineController(f.root, f.env)
      // Revocation happened before the original child could authorize CAS removal.
      // A new owner has no authority to steal that directory, even after observing HEAD.
      await assert.rejects(
        new MemoryPublisher(fresh, f.env).reconcileExisting(plan.id, plan.digest, f.context),
        engineError(),
      )
      assert.equal(existsSync(`${journal}.cas`), true)
      assert.equal(existsSync(join(f.root, '.lock')), true)
      assert.equal(f.git('rev-parse', 'HEAD'), committed)
      assert.equal(parseOperation(readFileSync(journal, 'utf8')).receipt.stage, stop)
      const committedRead = await fresh.request(
        'headRead',
        { project: 'project', shared: true, selection: { path: 'Core.md' } },
        f.context,
      )
      assert.equal(committedRead.text, '# Durable proposal\n')
      const projection = await fresh.request('projection', { project: 'project', shared: true }, f.context)
      assert.equal(projection.revision, committed)
      assert.equal(projection.core, '# Durable proposal\n')
      const journalBeforeCreate = readFileSync(journal)
      const lockBeforeCreate = readFileSync(join(f.root, '.lock', 'owner.json'))
      await assert.rejects(
        fresh.request('create', { project: 'project' }, f.context),
        engineError({ reason: 'publication-blocked' }),
      )
      assert.deepEqual(readFileSync(journal), journalBeforeCreate)
      assert.deepEqual(readFileSync(join(f.root, '.lock', 'owner.json')), lockBeforeCreate)
      assert.equal(existsSync(`${journal}.cas`), true, 'failed create never steals retained CAS')
      assert.equal(f.git('rev-parse', 'HEAD'), committed)
      assert.equal(readFileSync(marker, 'utf8').trim().split('\n').length, 1)
      assert.equal(fresh.ownsPlan(plan), false)
      await assert.rejects(new MemoryPublisher(fresh, f.env).publish(plan, f.context), /Parent-owned/)
    } finally {
      await fresh?.close()
      await f.close()
    }
  })
}

for (const { stop, overflow } of [
  { stop: 'prepared', overflow: false },
  { stop: 'index_staged', overflow: false },
  { stop: 'head_observed', overflow: false },
  { stop: 'head_observed', overflow: true },
]) {
  test(`separate OS parent abrupt exit at ${stop}${overflow ? ' with full old drafts and overflow' : ''}: same-operation observation never replays`, async () => {
    const f = fixture(0)
    const fresh = new MemoryEngineController(f.root, f.env)
    const control = join(f.dir, 'crash-receipt.json')
    const marker = join(f.dir, 'commit-count')
    let receipt: { pid: number; engine: number; plan: string; digest: string } | undefined
    try {
      const old = overflow ? await fullOldDraftFixture(f) : undefined
      const before = f.git('rev-parse', 'HEAD')
      writeFileSync(join(f.root, '.git/hooks/pre-commit'), `#!/bin/sh\necho invoked >> '${marker}'\n`, {
        mode: 0o700,
      })
      const child = spawn(
        process.execPath,
        [
          '--experimental-strip-types',
          new URL('./fixtures/agent-memory-engine-crash.mjs', import.meta.url).pathname,
          f.root,
          control,
          stop,
        ],
        {
          env: {
            ...f.env,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: join(f.home, '.gitconfig'),
            GIT_CEILING_DIRECTORIES: f.dir,
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        },
      )
      let diagnosticBytes = 0
      child.stderr.on('data', (chunk: Buffer) => {
        diagnosticBytes += chunk.length
      })
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
          child.once('error', reject)
          child.once('exit', (code, signal) => resolve({ code, signal }))
        },
      )
      assert.deepEqual(exit, { code: 23, signal: null }, 'actual process exit, not cooperative revocation')
      receipt = JSON.parse(readFileSync(control, 'utf8'))
      assert.equal(receipt!.pid, child.pid)
      assert.ok(diagnosticBytes < 65536)
      if (old) {
        for (const [path, bytes] of old.evidence) assert.deepEqual(readFileSync(path), bytes)
        assert.equal(readdirSync(old.draftFolder).length, 64)
        const operation = parseOperation(readFileSync(join(old.journal, `${receipt!.plan}.json`), 'utf8'))
        const proposal = join(old.folder, 'overflow-drafts', `${operation.immutable.plan.view}.json`)
        assert.equal(parseDraft(readFileSync(proposal, 'utf8')).id, operation.immutable.plan.view)
      }
      // The owned data child sees EOF and exits naturally. Never kill a Git/hook to claim cancellation.
      for (let i = 0; i < 200; i++) {
        try {
          process.kill(receipt!.engine, 0)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') break
          throw error
        }
        await delay(25)
      }
      assert.throws(() => process.kill(receipt!.pid, 0), /ESRCH/)
      assert.throws(() => process.kill(receipt!.engine, 0), /ESRCH/)
      const observed = await new MemoryPublisher(fresh, f.env).reconcileExisting(
        receipt!.plan,
        receipt!.digest,
        f.context,
      )
      if (stop === 'head_observed') {
        assert.equal(observed.stage, 'reconciled_committed')
        assert.equal(observed.lockRetained, true, 'foreign process has no exact local drain ownership')
        assert.equal(readFileSync(marker, 'utf8').trim().split('\n').length, 1)
      } else {
        assert.equal(observed.stage, 'unknown')
        assert.equal(f.git('rev-parse', 'HEAD'), before)
        assert.equal(existsSync(marker), false)
      }
      const projection = await fresh.request('projection', { project: 'project', shared: true }, f.context)
      const committedRead = await fresh.request(
        'headRead',
        { project: 'project', shared: true, selection: { path: 'Core.md' } },
        f.context,
      )
      assert.equal(
        projection.core,
        stop === 'head_observed' ? '# Separate process proposal\n' : '# Core\nSynthetic identity.\n',
      )
      assert.equal(committedRead.text, projection.core)
      const journal = join(f.root, '.views', '.engine-v2', 'journal', `${receipt!.plan}.json`)
      const journalBeforeChunk = readFileSync(journal)
      const headBeforeChunk = f.git('rev-parse', 'HEAD')
      await assert.rejects(
        fresh.request(
          'chunk',
          { plan: receipt!.plan, digest: receipt!.digest, path: 'Core.md', offset: 0 },
          f.context,
        ),
        engineError(),
      )
      assert.deepEqual(
        readFileSync(journal),
        journalBeforeChunk,
        'foreign parent never gains a plan by reading',
      )
      assert.equal(f.git('rev-parse', 'HEAD'), headBeforeChunk)
      console.log(
        JSON.stringify({
          osFault: stop,
          parent: receipt!.pid,
          dataChild: receipt!.engine,
          absent: true,
          outcome: observed.stage,
          lockRetained: observed.lockRetained,
        }),
      )
    } finally {
      await fresh.close()
      await f.close()
    }
  })
}

test('owned lock parent fsync EIO retains anonymous lock and HEAD-only reads; no canonical start', async (t) => {
  const f = fixture(0)
  try {
    const plan = await recoveryPlan(f)
    const before = f.git('rev-parse', 'HEAD')
    const rootIdentity = lstatSync(f.root).ino
    const handle = await open(f.root, 'r')
    const prototype = Object.getPrototypeOf(handle)
    const original = prototype.sync
    await handle.close()
    let injected = 0
    const fault = t.mock.method(prototype, 'sync', function (this: { fd: number }) {
      if (fstatSync(this.fd).ino === rootIdentity && injected++ === 0)
        return Promise.reject(Object.assign(Error('Synthetic directory fsync EIO'), { code: 'EIO' }))
      return original.call(this)
    })
    const result = await new MemoryPublisher(f.engine, f.env).publish(plan, f.context)
    fault.mock.restore()
    assert.ok(injected > 0, 'real directory fsync boundary was exercised')
    assert.equal(result.stage, 'unknown')
    assert.equal(result.commitStarted, false)
    assert.equal(result.mutated, false)
    assert.equal(result.lockRetained, true, 'failed lock durability never claims lock absence')
    assert.equal(existsSync(join(f.root, '.lock')), true)
    assert.equal(f.git('rev-parse', 'HEAD'), before)
    const head = await f.engine.request(
      'headRead',
      { project: 'project', shared: true, selection: { path: 'Core.md' } },
      f.context,
    )
    assert.equal(head.text, '# Core\nSynthetic identity.\n')
    const lockIdentity = lstatSync(join(f.root, '.lock')).ino
    const journal = join(f.root, '.views', '.engine-v2', 'journal', `${plan.id}.json`)
    const journalBeforeCreate = readFileSync(journal)
    await assert.rejects(
      f.engine.request('create', { project: 'project' }, f.context),
      engineError({ reason: 'publication-blocked' }),
    )
    assert.equal(lstatSync(join(f.root, '.lock')).ino, lockIdentity, 'anonymous lock is not replaced')
    assert.deepEqual(readFileSync(journal), journalBeforeCreate)
    assert.equal(f.git('rev-parse', 'HEAD'), before)
  } finally {
    t.mock.restoreAll()
    await f.close()
  }
})

test('hook-altered publication stays unknown; sealed contention never alters foreign/malformed locks', async () => {
  for (const variant of ['tree', 'index', 'foreign', 'malformed']) {
    const f = fixture(0)
    try {
      const plan = await recoveryPlan(f)
      if (variant === 'tree') {
        writeFileSync(
          join(f.root, '.git/hooks/pre-commit'),
          '#!/bin/sh\nprintf "hook alteration\\n" >> .gitignore\ngit add -- .gitignore\n',
          { mode: 0o700 },
        )
      } else if (variant === 'index') {
        writeFileSync(
          join(f.root, '.git/hooks/post-commit'),
          '#!/bin/sh\nprintf "# Hook changed index\\n" > Core.md\ngit add -- Core.md\n',
          { mode: 0o700 },
        )
      } else {
        mkdirSync(join(f.root, '.lock'), { mode: 0o700 })
        writeFileSync(
          join(f.root, '.lock/owner.json'),
          variant === 'malformed'
            ? '{}'
            : JSON.stringify({
                version: 1,
                operation: '00000000-0000-4000-8000-000000000000',
                digest: 'a'.repeat(64),
                nonce: '00000000-0000-4000-8000-000000000000',
                directory: '0:0',
              }),
          { mode: 0o600 },
        )
      }
      const result = await new MemoryPublisher(f.engine, f.env).publish(plan, f.context)
      const stage = variant === 'foreign' || variant === 'malformed' ? 'not_committed_dirty' : 'unknown'
      assert.equal(result.stage, stage, variant)
      const recovered = await new MemoryPublisher(f.engine, f.env).reconcileExisting(
        plan.id,
        plan.digest,
        f.context,
      )
      assert.equal(recovered.stage, stage, variant)
      assert.equal(existsSync(join(f.root, '.lock')), true)
      const lockBeforeCreate = readFileSync(join(f.root, '.lock', 'owner.json'))
      const journal = join(f.root, '.views', '.engine-v2', 'journal', `${plan.id}.json`)
      const journalBeforeCreate = readFileSync(journal)
      const headBeforeCreate = f.git('rev-parse', 'HEAD')
      if (stage === 'unknown')
        await assert.rejects(
          f.engine.request('create', { project: 'project' }, f.context),
          engineError({ reason: 'publication-blocked' }),
        )
      else {
        const created = await f.engine.request('create', { project: 'project' }, f.context)
        assert.ok(created.view, 'never-started failure does not block draft admission')
      }
      assert.deepEqual(readFileSync(join(f.root, '.lock', 'owner.json')), lockBeforeCreate, variant)
      assert.deepEqual(readFileSync(journal), journalBeforeCreate, variant)
      assert.equal(f.git('rev-parse', 'HEAD'), headBeforeCreate, variant)
    } finally {
      await f.close()
    }
  }
})

test('query-loaded publication facades share only actual native sealed executor references', async () => {
  const url = new URL('../lib/agent-memory/engine/executor.ts', import.meta.url)
  const a = await import(`${url.href}?generation=a`)
  const b = await import(`${url.href}?generation=b`)
  const root = '/synthetic-publication-reference-test'
  const plan = { id: 'actual-operation', digest: 'actual-digest' } as Plan
  const owner = a.reserveExecutor(root, plan)
  assert.equal(b.executorNeverStarted(root, plan.id, plan.digest), false)
  assert.equal(b.executorDrained(root, plan.id, plan.digest), false)
  assert.equal(b.executorOwnsLock(root, plan.id, plan.digest, owner.nonce), false)
  owner.seal()
  assert.equal(b.executorNeverStarted(root, plan.id, plan.digest), true)
  assert.equal(b.executorNeverStarted(root, plan.id, 'invented'), false)
  assert.throws(() => owner.beginLock(), /sealed/)
  assert.throws(() => owner.lockContended(), /lifecycle/)
  const attempted = { id: 'attempted-operation', digest: 'attempted-digest' } as Plan
  const started = a.reserveExecutor(root, attempted)
  started.beginLock()
  started.seal()
  assert.equal(b.executorDrained(root, attempted.id, attempted.digest), true)
  assert.equal(b.executorNeverStarted(root, attempted.id, attempted.digest), false)
  assert.equal(b.executorDrained(root, plan.id, plan.digest), true)
  assert.equal(b.executorOwnsLock(root, plan.id, plan.digest, owner.nonce), true)
  assert.equal(b.executorOwnsLock(root, plan.id, plan.digest, 'invented'), false)
  assert.throws(() => b.reserveExecutor(root, plan), /already reserved/)
  const isolated = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { executorDrained } from ${JSON.stringify(new URL('../lib/agent-memory/engine/publication-executors.mjs', import.meta.url).href)};
     console.log(executorDrained(${JSON.stringify(root)}, 'actual-operation', 'actual-digest'))`,
    ],
    { encoding: 'utf8' },
  )
  assert.equal(isolated.trim(), 'false')
})

test('aborted first chunk retains private staging evidence without untracked canonical temp', async () => {
  const f = fixture(0)
  try {
    const plan = await recoveryPlan(f)
    const staging = join(f.root, '.views/.engine-v2/staging', plan.id)
    let live = true
    let reached = false
    const context: OperationContext = {
      current(targets) {
        if (
          live &&
          targets.physical.some(
            (path) => path.startsWith(`${staging}/`) && path.endsWith('.tmp') && existsSync(path),
          )
        ) {
          reached = true
          live = false
        }
        return live
      },
    }
    const before = f.git('rev-parse', 'HEAD')
    const result = await new MemoryPublisher(f.engine, f.env).publish(plan, context)
    assert.equal(reached, true)
    assert.equal(result.stage, 'unknown')
    assert.equal(f.git('rev-parse', 'HEAD'), before)
    assert.equal(f.git('status', '--porcelain', '--untracked-files=all').trim(), '')
    const files = readdirSync(staging)
    assert.equal(files.length, 1)
    assert.match(files[0], /^[a-f0-9-]{36}\.tmp$/)
    assert.equal(readFileSync(join(staging, files[0])).length, 0)
    assert.equal(lstatSync(join(staging, files[0])).mode & 0o777, 0o600)
    const recovered = await new MemoryPublisher(f.engine, f.env).reconcileExisting(
      plan.id,
      plan.digest,
      f.context,
    )
    assert.equal(recovered.stage, 'not_committed_dirty')
    assert.equal(recovered.indexDirty, false)
    assert.equal(recovered.worktreeDirty, false)
    assert.equal(recovered.lockRetained, false)
    // A fresh proposal on the SAME engine must observe the durable recovery.
    // Replaying the old operation remains forbidden by its actual sealed ref.
    const next = await recoveryPlan(f)
    assert.notEqual(next.id, plan.id)
    const published = await new MemoryPublisher(f.engine, f.env).publish(next, f.context)
    assert.equal(published.stage, 'reconciled_committed')
    await assert.rejects(new MemoryPublisher(f.engine, f.env).publish(plan, f.context), /already reserved/)
  } finally {
    await f.close()
  }
})

test('Palace committed previews bound files and aggregate UTF-8 bodies while including cross-project corpus', async () => {
  const f = fixture(0)
  try {
    const view = f.store.createView('project', 120000, true)
    for (let i = 0; i < 40; i++)
      f.store.edit(
        view,
        `projects/project/reference/file-${String(i).padStart(2, '0')}.md`,
        null,
        '😀'.repeat(2000) + '\n',
        [],
      )
    f.store.edit(view, 'projects/other/reference/shared.md', null, 'CROSS_PROJECT_REFERENCE\n', [])
    f.store.edit(
      view,
      'archives/legacy-v1-abcdef123456/deferred/other/shared.md',
      null,
      'CROSS_PROJECT_ARCHIVE\n',
      [],
    )
    f.store.edit(view, 'archives/legacy-v1-pretend/global/private.md', null, 'PRIVATE_LEGACY_PREFIX\n', [])
    f.store.integrate(view)
    const { configHash } = await f.engine.request('config', {}, f.context)
    const args = { project: 'project', expectedConfigHash: configHash }
    const result = await f.engine.request('palaceStructure', args, f.context)
    assert.ok(result.files.length <= 32)
    assert.equal(result.output.total, 44)
    assert.equal(result.output.truncated, true)
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 192 * 1024)
    assert.ok(result.files.reduce((n, file) => n + Buffer.byteLength(file.body!), 0) <= 128 * 1024)
    for (const file of result.files) {
      assert.ok(Buffer.byteLength(file.body!) > 0)
      assert.ok(Buffer.byteLength(file.body!) <= 8192)
      assert.equal(file.bodyTruncated, Buffer.byteLength(file.body!) < file.bytes)
      assert.doesNotMatch(file.body!, /\ufffd/)
    }
    assert.match(JSON.stringify(result), /CROSS_PROJECT_REFERENCE/)
    assert.match(JSON.stringify(result), /CROSS_PROJECT_ARCHIVE/)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_LEGACY|legacy-v1-pretend/)
    assert.deepEqual(await f.engine.request('palaceStructure', args, f.context), result)
  } finally {
    await f.close()
  }
})

test('Palace export owner pages complete authorized metadata and committed body without diagnostic caps', async () => {
  const f = fixture(0)
  try {
    const view = f.store.createView('project', 120000, true)
    for (let i = 0; i < 40; i++)
      f.store.edit(
        view,
        `projects/project/reference/export-${i}.md`,
        null,
        `# Export ${i}\n${'😀'.repeat(2300)}TAIL_${i}\n`,
        [],
      )
    f.store.edit(view, 'archives/legacy-v1-pretend/global/private.md', null, 'EXCLUDED_PREFIX\n', [])
    f.store.edit(view, 'global/export.md', null, 'GLOBAL_EXPORT\n', [])
    f.store.edit(view, 'deferred/project/export.md', null, 'DEFERRED_EXPORT\n', [])
    f.store.edit(view, 'procedures/export.md', null, 'PROCEDURE_EXPORT\n', [])
    f.store.integrate(view)
    const { configHash } = await f.engine.request('config', {}, f.context)
    const revision = f.store.snapshot().revision
    const scope = { project: 'project', expectedRevision: revision, expectedConfigHash: configHash }
    let offset = 0
    const files = []
    while (true) {
      const page = await f.engine.request('palaceExport', { ...scope, offset }, f.context)
      files.push(...page.files!)
      if (page.nextOffset === undefined) {
        assert.equal(files.length, page.total)
        break
      }
      offset = page.nextOffset
    }
    assert.ok(files.length > 32)
    assert.ok(files.every((file) => !file.path.includes('legacy-v1-pretend')))
    for (const path of ['global/export.md', 'deferred/project/export.md', 'procedures/export.md']) {
      const index = files.findIndex((file) => file.path === path)
      assert.ok(index >= 0, path)
      const body = await f.engine.request(
        'palaceExport',
        { ...scope, offset: index, path, characterOffset: 0 },
        f.context,
      )
      assert.match(body.text!, /EXPORT/)
    }
    const index = files.findIndex((file) => file.path.endsWith('export-39.md'))
    assert.ok(index >= 0)
    let characterOffset = 0
    let body = ''
    while (true) {
      const page: Awaited<ReturnType<typeof f.engine.request<'palaceExport'>>> = await f.engine.request(
        'palaceExport',
        { ...scope, offset: index, path: files[index].path, characterOffset },
        f.context,
      )
      body += page.text
      if (page.nextCharacterOffset === undefined) break
      characterOffset = page.nextCharacterOffset
    }
    assert.ok(Buffer.byteLength(body) > 8192)
    assert.match(body, /TAIL_39\n$/)
    assert.equal(Buffer.byteLength(body), files[index].bytes)
    await assert.rejects(
      f.engine.request(
        'palaceExport',
        { ...scope, offset: index, path: 'archives/legacy-v1-pretend/global/private.md', characterOffset: 0 },
        f.context,
      ),
    )
  } finally {
    await f.close()
  }
})

test('Palace committed previews preserve a UTF-8 BOM without false truncation', async () => {
  const f = fixture(0)
  try {
    const view = f.store.createView('project', 120000, true)
    f.store.edit(view, 'reference/bom.md', null, '\ufeff# Preserved\n', [])
    f.store.integrate(view)
    const { configHash } = await f.engine.request('config', {}, f.context)
    const result = await f.engine.request(
      'palaceStructure',
      { project: 'project', expectedConfigHash: configHash },
      f.context,
    )
    const file = result.files.find((entry) => entry.path === 'reference/bom.md')
    assert.equal(file?.body, '\ufeff# Preserved\n')
    assert.equal(file?.bodyTruncated, false)
  } finally {
    await f.close()
  }
})

test('Palace structure certifies committed metadata, bounds output and reauthorizes every warm active path', async () => {
  const f = fixture(140, true)
  try {
    const { configHash } = await f.engine.request('config', {}, f.context)
    const args = { project: 'project', expectedConfigHash: configHash }
    const first = await f.engine.request('palaceStructure', args, f.context)
    assert.equal(first.revision, f.store.snapshot().revision)
    assert.equal(first.configHash, configHash)
    assert.equal(first.bodyInspection, 'bounded-committed-preview')
    assert.equal(first.output.total, 2)
    assert.equal(first.output.returned, 2)
    assert.equal(first.output.omitted, 0)
    assert.equal(first.output.truncated, false)
    assert.match(first.files.find((f) => f.path === 'Core.md')!.body!, /Synthetic identity/)
    assert.deepEqual(
      first.files.map((x) => x.path),
      first.files.map((x) => x.path).sort(),
    )
    assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 65536)
    assert.doesNotMatch(
      JSON.stringify(first),
      /Synthetic body|source-one|mahiro-engine-|sources"|links|views|episodes/,
    )
    const before = await f.engine.request('stats', {}, f.context)
    const seen = new Set<string>()
    const warm = await f.engine.request('palaceStructure', args, {
      current: (targets) => {
        for (const p of targets.logical) seen.add(p)
        return true
      },
    })
    assert.deepEqual(warm, first)
    assert.equal([...seen].filter((p) => newPath(p)).length, 2)
    assert.ok(seen.has('Core.md'))
    assert.deepEqual((await f.engine.request('stats', {}, f.context)).blobReads, before.blobReads)
    const omitted = 'Core.md'
    await assert.rejects(
      f.engine.request('palaceStructure', args, { current: (targets) => !targets.logical.includes(omitted) }),
    )
  } finally {
    await f.close()
  }
})

test('Palace structure refuses expected-config mismatch, unmapped project and final config or HEAD drift', async () => {
  for (const race of ['mismatch', 'project', 'config', 'head']) {
    const f = fixture(1)
    try {
      const { configHash } = await f.engine.request('config', {}, f.context)
      // Warm certificates make the path-wide checkpoint a deterministic final-reread seam.
      await f.engine.request(
        'palaceStructure',
        { project: 'project', expectedConfigHash: configHash },
        f.context,
      )
      let changed = false
      const context: OperationContext = {
        current: (targets) => {
          if (!changed && targets.kind === 'data' && targets.logical.includes('Core.md')) {
            changed = true
            if (race === 'config')
              writeFileSync(join(f.root, 'config.json'), JSON.stringify({ ...f.config, automatic: true }))
            if (race === 'head')
              f.git(
                '-c',
                'user.name=Synthetic',
                '-c',
                'user.email=fixture@example.invalid',
                'commit',
                '--allow-empty',
                '-m',
                'Synthetic drift',
              )
          }
          return true
        },
      }
      await assert.rejects(
        f.engine.request(
          'palaceStructure',
          {
            project: race === 'project' ? 'unmapped' : 'project',
            expectedConfigHash: race === 'mismatch' ? '0'.repeat(64) : configHash,
          },
          context,
        ),
      )
      if (race === 'config' || race === 'head') assert.equal(changed, true)
    } finally {
      await f.close()
    }
  }
})

test('Palace structure ignores worktree text and filters committed suppression for body previews', async () => {
  const f = fixture(2)
  try {
    const view = f.store.createView('project', 120000, true)
    f.store.edit(view, 'reference/forgotten.md', null, '# Forgotten body\n', [])
    f.store.integrate(view)
    const { configHash } = await f.engine.request('config', {}, f.context)
    const args = { project: 'project', expectedConfigHash: configHash }
    const first = await f.engine.request('palaceStructure', args, f.context)
    writeFileSync(join(f.root, 'global/file-0.md'), 'PRIVATE_WORKTREE_SENTINEL')
    assert.deepEqual(await f.engine.request('palaceStructure', args, f.context), first)
    const ledger = JSON.parse(readFileSync(join(f.root, '.memory.json'), 'utf8'))
    ledger.forgottenPaths.push('reference/forgotten.md')
    writeFileSync(join(f.root, '.memory.json'), JSON.stringify(ledger))
    f.git('add', '.memory.json')
    f.git(
      '-c',
      'user.name=Synthetic',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-m',
      'Synthetic suppression',
    )
    const next = await f.engine.request('palaceStructure', args, f.context)
    assert.equal(next.output.total, first.output.total - 1)
    assert.ok(!next.files.some((x) => x.path === 'reference/forgotten.md'))
    assert.notEqual(next.snapshotDigest, first.snapshotDigest)
    assert.notEqual(next.structureDigest, first.structureDigest)
    const page = await f.engine.request(
      'palaceExport',
      {
        project: 'project',
        expectedRevision: next.revision,
        expectedConfigHash: configHash,
        offset: 0,
      },
      f.context,
    )
    assert.ok(!page.files?.some((file) => file.path === 'reference/forgotten.md'))
    assert.ok(page.files?.some((file) => file.path === 'Core.md'))
    await assert.rejects(
      f.engine.request(
        'palaceExport',
        {
          project: 'project',
          expectedRevision: next.revision,
          expectedConfigHash: configHash,
          offset: 0,
          path: 'reference/forgotten.md',
          characterOffset: 0,
        },
        f.context,
      ),
    )
  } finally {
    await f.close()
  }
})

test('scoped memory read suggests an in-map path and withholds out-of-scope names', async () => {
  const f = fixture(0)
  try {
    const seed = f.store.createView('project', 120000, true)
    const files: Record<string, string> = {
      'reference/area/leaf.md': '# Area leaf\n',
      'projects/project/reference/leaf.md': '# Project leaf\n',
      'reference/new.md': '# New\n',
      'reference/area/new.md': '# Nested new\n',
      'deferred/other/leaf.md': 'PRIVATE_OTHER_LEAF\n',
      'deferred/other/unique-private.md': 'PRIVATE_UNIQUE_BODY\n',
      'global/notes.md': '# Notes\n',
      'procedures/notes.md': '# Notes\n',
      'projects/project/reference/notes.md': '# Notes\n',
      'projects/project/system/notes.md': '# Notes\n',
      'reference/area/notes.md': '# Notes\n',
      'system/human/notes.md': '# Notes\n',
    }
    for (const [path, text] of Object.entries(files)) f.store.edit(seed, path, null, text)
    f.store.integrate(seed)
    const read = (path: string) =>
      f.engine.request(
        'headRead',
        { project: 'project', shared: false, selection: { path } },
        f.context,
      ) as Promise<any>
    const present = await read('reference/area/leaf.md')
    assert.equal(present.missing, undefined)
    assert.match(present.text, /# Area leaf/)
    assert.equal('suggestions' in present, false)
    const leaf = await read('reference/leaf.md')
    assert.equal(leaf.missing, true)
    assert.equal(leaf.hash, null)
    assert.deepEqual(leaf.suggestions, ['projects/project/reference/leaf.md', 'reference/area/leaf.md'])
    assert.equal(
      leaf.hint,
      'No memory at reference/leaf.md. Did you mean projects/project/reference/leaf.md or reference/area/leaf.md? Paths are relative to the memory directory.',
    )
    assert.equal(JSON.stringify(leaf).includes('PRIVATE_OTHER_LEAF'), false)
    assert.equal(JSON.stringify(leaf).includes('deferred/other'), false)
    const extension = await read('reference/new')
    assert.deepEqual(extension.suggestions, ['reference/new.md'])
    assert.match(extension.hint, /Did you mean reference\/new\.md\?/)
    assert.equal(extension.hint.includes('reference/area/new.md'), false)
    const rootName = await read('reference/index.md')
    assert.equal(rootName.missing, true)
    assert.equal('suggestions' in rootName, false)
    assert.equal('hint' in rootName, false)
    const notes = await read('reference/notes.md')
    assert.deepEqual(notes.suggestions, [
      'global/notes.md',
      'procedures/notes.md',
      'projects/project/reference/notes.md',
      'projects/project/system/notes.md',
      'reference/area/notes.md',
    ])
    assert.equal(notes.suggestions.includes('system/human/notes.md'), false)
    const refused = async (path: string) => {
      await assert.rejects(read(path), (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.equal(error.message, 'Engine operation unavailable')
        assert.equal(error.message.includes('Did you mean'), false)
        assert.equal(error.message.includes('PRIVATE_'), false)
        assert.deepEqual(memoryFailureCode(error), { reason: 'out-of-scope' })
        return true
      })
    }
    await refused('deferred/other/leaf.md')
    await refused('deferred/other/unique-private.md')
    await refused('../reference/area/leaf.md')
  } finally {
    await f.close()
  }
})

test('directory batches exactly selected bodies with identical pagination and fewer Git calls', async () => {
  const f = fixture(0)
  try {
    const seed = f.store.createView('project', 120000, true)
    const files: Record<string, { text: string; sources: string[] }> = Object.fromEntries([
      ['reference/index.md', { text: '# Reference\n', sources: [] }],
      ...Array.from({ length: 40 }, (_, i) => [
        `reference/area-${String(i).padStart(2, '0')}/index.md`,
        { text: `---\ndescription: Area ${i}\n---\nPRIVATE_BODY\n`, sources: [] },
      ]),
      ['reference/unselected.md', { text: 'PRIVATE_UNSELECTED\n', sources: [] }],
    ])
    for (const [path, file] of Object.entries(files)) f.store.edit(seed, path, null, file.text)
    f.store.integrate(seed)
    const engine = new MemoryDataEngine(f.root, f.env)
    const signal = new AbortController().signal
    const execute = <M extends Method>(method: M, input: Input<M>, check: Check = async () => {}) =>
      engine.execute(method, input, check, signal)
    await execute('headRead', { project: 'project', shared: false, selection: {} })
    for (const offset of [0, 10, 40, 100]) {
      const page = directoryPage(Object.keys(files), 'reference', offset, 10)
      const children = childDirectoryPaths(Object.keys(files), 'reference').slice(0, 32)
      const selected = [
        ...new Set(['reference/index.md', ...children.map((child) => `${child}/index.md`), ...page.paths]),
      ]
      const before = await execute('stats', {})
      const batches: string[][] = []
      const result = (await execute(
        'headRead',
        {
          project: 'project',
          shared: false,
          selection: { path: 'reference', offset, limit: 10 },
        },
        async ({ kind, logical }) => {
          if (
            kind === 'git' &&
            logical.some((path) => selected.includes(path)) &&
            !batches.some((b) => b.join() === logical.join())
          )
            batches.push(logical)
        },
      )) as any
      const after = await execute('stats', {})
      const { revision, baseRevision, currentRevision, basis, freshness, ...output } = result
      assert.deepEqual(output, {
        ...directoryIndex(files, page),
        index: { path: 'reference/index.md', text: '# Reference\n', totalCharacters: 12, truncated: false },
        directories: children.map((path) => ({
          path,
          description: childIndexDescription(files[`${path}/index.md`].text),
        })),
        directoriesTruncated: true,
      })
      // The history lookup authorizes metadata for all committed descendants;
      // the subsequent body batch must still load exactly the selected page/indexes.
      assert.deepEqual(batches.flat(), [...Object.keys(files).sort(), ...selected])
      for (const path of Object.keys(files))
        assert.equal(
          (after.blobReads[path] ?? 0) - (before.blobReads[path] ?? 0),
          selected.includes(path) ? 1 : 0,
        )
      assert.ok(
        after.gitCalls - before.gitCalls < selected.length,
        'less than one Git call per body including fences',
      )
      assert.equal(JSON.stringify(output).includes('PRIVATE_'), false)
    }
  } finally {
    await f.close()
  }
})

test('directory batches refuse member revocation and final config, HEAD or authority drift', async () => {
  const f = fixture(0)
  try {
    const seed = f.store.createView('project', 120000, true)
    for (const path of ['reference/index.md', 'reference/area/index.md', 'reference/note.md'])
      f.store.edit(seed, path, null, 'PRIVATE_DIRECTORY_BODY\n')
    f.store.integrate(seed)
    for (const mutation of ['member', 'config', 'HEAD', 'authority']) {
      const engine = new MemoryDataEngine(f.root, f.env)
      const signal = new AbortController().signal
      const input = { project: 'project', shared: false, selection: { path: 'reference', limit: 10 } }
      await engine.execute('headRead', { ...input, selection: {} }, async () => {}, signal)
      const configPath = join(f.root, 'config.json')
      const original = readFileSync(configPath, 'utf8')
      let selected = false
      let changed = false
      const before = await engine.execute('stats', {}, async () => {}, signal)
      try {
        await assert.rejects(
          engine.execute(
            'headRead',
            input,
            async ({ kind, logical }) => {
              if (kind === 'git' && logical.includes('reference/note.md')) {
                selected = true
                if (mutation === 'member') {
                  changed = true
                  throw Error('Synthetic directory member revocation')
                }
              }
              if (selected && !changed && kind === 'data') {
                changed = true
                if (mutation === 'config')
                  writeFileSync(configPath, JSON.stringify({ ...JSON.parse(original), automatic: true }))
                else if (mutation === 'HEAD')
                  f.git('commit', '--allow-empty', '-m', 'Synthetic directory drift')
              }
              if (
                selected &&
                mutation === 'authority' &&
                kind === 'data' &&
                logical.includes('reference/note.md')
              )
                throw Error('Synthetic directory final authority revocation')
            },
            signal,
          ),
          /directory.*revocation|current revision changed/,
        )
        assert.equal(changed, true)
        if (mutation === 'member') {
          const after = await engine.execute('stats', {}, async () => {}, signal)
          assert.deepEqual(after.blobReads, before.blobReads, 'denied member prevents batch body load')
        }
      } finally {
        writeFileSync(configPath, original)
      }
    }
  } finally {
    await f.close()
  }
})

test('directory batches retain draft overlays, identity checks and current forgetting fences', async () => {
  const f = fixture(0)
  try {
    const seed = f.store.createView('project', 120000, true)
    f.store.edit(seed, 'reference/index.md', null, '# Committed\n', ['directory-source'])
    f.store.edit(seed, 'reference/area/index.md', null, '# Area\n\nCommitted description.\n')
    f.store.integrate(seed)
    const { view } = await f.engine.request('create', { project: 'project' }, f.context)
    await f.engine.request(
      'edit',
      {
        view,
        path: 'reference/index.md',
        expectedHash: digest('# Committed\n'),
        text: '# Draft index\n',
        sources: ['directory-source'],
      },
      f.context,
    )
    const readDirectory = () =>
      f.engine.request(
        'read',
        {
          view,
          selection: { path: 'reference' },
        },
        f.context,
      )
    const result = (await readDirectory()) as any
    assert.equal(result.index.text, '# Draft index\n')
    assert.equal(result.basis, 'private-draft')
    assert.deepEqual(result.directories, [{ path: 'reference/area', description: 'Committed description.' }])
    const stats = await f.engine.request('stats', {}, f.context)
    assert.ok(stats.overlayReads['reference/index.md'] > 0)
    assert.ok(stats.blobReads['reference/area/index.md'] > 0)
    const blobs = join(f.root, '.views', '.engine-v2', 'blobs')
    const blob = join(blobs, readdirSync(blobs)[0])
    // Same bytes still cannot authorize a replacement physical overlay identity.
    const text = readFileSync(blob)
    rmSync(blob)
    writeFileSync(blob, text, { mode: 0o600 })
    await assert.rejects(readDirectory(), engineError())
    const fresh = await f.engine.request('create', { project: 'project' }, f.context)
    f.store.forget(f.store.snapshot().revision, [], ['directory-source'], 'project')
    await assert.rejects(
      f.engine.request(
        'read',
        {
          view: fresh.view,
          selection: { path: 'reference' },
        },
        f.context,
      ),
      engineError({ reason: 'unknown', readInvalidation: 'forgetting' }),
    )
  } finally {
    await f.close()
  }
})

test('directory read names one child level and describes it from the in-scope index only', async () => {
  const f = fixture(0)
  try {
    const seed = f.store.createView('project', 120000, true)
    const files: Record<string, string> = {
      'reference/area/index.md': '# Area\n\nArea summary by [notes](reference/note.md).\n\nPRIVATE_LATER\n',
      'reference/area/secret.md': 'PRIVATE_SECRET\n',
      'reference/note.md': '# Note\n',
      'reference/other/index.md': '---\ndescription: Public label.\n---\nPRIVATE_FRONT_BODY\n',
      'deferred/other/index.md': 'FOREIGN_DEFERRED\n',
    }
    for (const [path, text] of Object.entries(files)) f.store.edit(seed, path, null, text)
    f.store.integrate(seed)
    const listed = (await f.engine.request(
      'headRead',
      { project: 'project', shared: false, selection: { path: 'reference' } },
      f.context,
    )) as any
    assert.equal(listed.directory, 'reference')
    assert.ok(listed.entries.some((entry: { path: string }) => entry.path === 'reference/area/secret.md'))
    assert.ok(listed.entries.some((entry: { path: string }) => entry.path === 'reference/note.md'))
    assert.deepEqual(listed.directories, [
      { path: 'reference/area', description: 'Area summary by notes.' },
      { path: 'reference/other', description: 'Public label.' },
    ])
    assert.equal(listed.directoriesTruncated, undefined)
    const encoded = JSON.stringify(listed)
    assert.equal(encoded.includes('PRIVATE_SECRET'), false)
    assert.equal(encoded.includes('PRIVATE_LATER'), false)
    assert.equal(encoded.includes('PRIVATE_FRONT_BODY'), false)
    assert.equal(encoded.includes('FOREIGN_DEFERRED'), false)
    assert.equal(encoded.includes('deferred/other'), false)
  } finally {
    await f.close()
  }
})

test('directory read returns its own index prefix and withholds other file text', async () => {
  const f = fixture(0)
  try {
    const seed = f.store.createView('project', 120000, true)
    const tail = 'PRIVATE_TAIL'
    f.store.edit(seed, 'reference/index.md', null, `${'INDEX_HEAD'.padEnd(4096, 'a')}${tail}\n`)
    f.store.edit(seed, 'reference/secret.md', null, 'PRIVATE_SECRET\n')
    f.store.edit(seed, 'system/persona.md', null, 'PRIVATE_PERSONA\n')
    f.store.edit(seed, 'deferred/other/index.md', null, 'FOREIGN_DEFERRED\n')
    f.store.integrate(seed)
    const read = (path: string) =>
      f.engine.request(
        'headRead',
        { project: 'project', shared: false, selection: { path } },
        f.context,
      ) as Promise<any>
    const listed = await read('reference')
    assert.equal(listed.index.path, 'reference/index.md')
    assert.equal(listed.index.text.length, 4096)
    assert.equal(listed.index.text.startsWith('INDEX_HEAD'), true)
    assert.equal(listed.index.truncated, true)
    assert.equal(listed.index.nextOffset, 4096)
    assert.equal(listed.index.totalCharacters, 4096 + tail.length + 1)
    const encoded = JSON.stringify(listed)
    assert.equal(encoded.includes('PRIVATE_TAIL'), false)
    assert.equal(encoded.includes('PRIVATE_SECRET'), false)
    assert.equal(encoded.includes('FOREIGN_DEFERRED'), false)
    assert.equal(encoded.includes('deferred/other'), false)
    const system = await read('system')
    assert.equal('index' in system, false)
    assert.equal(JSON.stringify(system).includes('PRIVATE_PERSONA'), false)
  } finally {
    await f.close()
  }
})

test('selectEpisodes returns only requested unreviewed ids and publication reviews that subset', async () => {
  const f = fixture(0)
  try {
    const episodes: Episode[] = Array.from({ length: 6 }, (_, i) => ({
      id: digest(`select-episode-${i}`),
      project: 'project',
      session: 'synthetic-session',
      evidence: 'observed-native-unverified',
      observedAt: `2026-01-01T00:00:0${i}.000Z`,
      entryHash: digest(`select-entry-${i}`),
      input: { text: 'One settled assistant turn.', source: 'rpc' },
      actions: [{ text: 'Verified outcome', tools: ['bash'] }],
      results: [{ tool: 'bash', error: false, text: 'ok' }],
      outcome: 'completed',
    }))
    const other: Episode = { ...episodes[0], id: digest('select-other-project'), project: 'other' }
    for (const episode of [...episodes, other])
      assert.deepEqual(await f.engine.request('observe', { episode }, f.context), { recorded: true })
    await assert.rejects(
      f.engine.request(
        'selectEpisodes',
        {
          project: 'project',
          ids: Array.from({ length: 33 }, (_, i) => digest(`select-over-limit-${i}`)),
        },
        f.context,
      ),
      /Invalid episode selection/,
    )
    const oldest = await f.engine.request('episodes', { project: 'project' }, f.context)
    assert.deepEqual(
      oldest.map((episode) => episode.id),
      episodes.slice(0, 4).map((episode) => episode.id),
    )
    const requested = episodes.slice(2).map((episode) => episode.id)
    assert.deepEqual(
      (await f.engine.request('selectEpisodes', { project: 'project', ids: requested }, f.context)).map(
        (episode) => episode.id,
      ),
      requested,
    )
    const missing = digest('select-missing-episode')
    assert.deepEqual(
      (
        await f.engine.request(
          'selectEpisodes',
          { project: 'project', ids: [episodes[5].id, missing, episodes[0].id] },
          f.context,
        )
      ).map((episode) => episode.id),
      [episodes[5].id, episodes[0].id],
    )
    assert.deepEqual(
      await f.engine.request('selectEpisodes', { project: 'project', ids: [other.id] }, f.context),
      [],
    )
    assert.throws(() =>
      validateReply('selectEpisodes', { project: 'project', ids: [episodes[5].id] }, [
        episodes[4],
        episodes[5],
      ]),
    )
    const backlog = await f.engine.request('episodeBacklog', { project: 'project', limit: 32 }, f.context)
    assert.deepEqual(
      backlog.ids,
      episodes.map((episode) => episode.id),
    )
    assert.equal(JSON.stringify(backlog).includes('Verified outcome'), false)
    await assert.rejects(
      f.engine.request('episodeBacklog', { project: 'project', limit: 33 }, f.context),
      /Invalid episode backlog/,
    )
    const delivered = [episodes[4].id, episodes[5].id]
    const knowledgeBefore = f.store.snapshot().files
    const { view } = await f.engine.request('create', { project: 'project' }, f.context)
    await f.engine.request('ready', { view }, f.context)
    const prepared = await f.engine.request('prepare', { view, reviewed: delivered }, f.context)
    assert.ok('plan' in prepared)
    assert.deepEqual(
      prepared.plan.changes.map((change) => change.path),
      ['.memory.json'],
    )
    assert.equal(
      (await new MemoryPublisher(f.engine, f.env).publish(prepared.plan, f.context)).stage,
      'reconciled_committed',
    )
    assert.deepEqual(f.store.snapshot().files, knowledgeBefore)
    assert.deepEqual(
      (await f.engine.request('episodes', { project: 'project' }, f.context)).map((episode) => episode.id),
      episodes.slice(0, 4).map((episode) => episode.id),
    )
    assert.deepEqual(
      (
        await f.engine.request(
          'selectEpisodes',
          { project: 'project', ids: [...delivered, episodes[1].id] },
          f.context,
        )
      ).map((episode) => episode.id),
      [episodes[1].id],
    )
  } finally {
    await f.close()
  }
})

test('assistant credit is the bounded episode file and is not lost across controllers', async () => {
  const f = fixture(0)
  const session = 'primary'
  const episodeFor = (name: string, steps?: number): Episode => ({
    id: digest(`primary:${name}`),
    project: 'project',
    session,
    evidence: 'observed-native-unverified',
    observedAt: '2026-08-01T00:00:00.000Z',
    entryHash: digest(name),
    input: { text: name, source: 'rpc' },
    actions: [{ text: 'kept' }],
    results: [],
    outcome: 'completed',
    ...(steps === undefined ? {} : { assistantSteps: steps }),
  })
  const credit = (engine: MemoryEngineController = f.engine) =>
    engine.request('episodeCredit', { project: 'project', session }, f.context)
  let other: MemoryEngineController | undefined
  try {
    const compaction = {
      entryId: 'one',
      parentId: null,
      firstKeptEntryId: 'one',
      tokensBefore: 1,
      reason: 'manual' as const,
      fromExtension: false,
      willRetry: false,
    }
    const compactionEpisode = {
      id: digest(`${session}:compact:one`),
      project: 'project',
      session,
      evidence: 'observed-native-unverified' as const,
      observedAt: '2026-08-01T00:00:00.000Z',
      entryHash: digest(serializeCompactionMetadata(compaction)),
      kind: 'compaction' as const,
      compaction,
    }
    assert.equal(observedEpisode(compactionEpisode).id, compactionEpisode.id)
    assert.throws(() => observedEpisode({ ...compactionEpisode, assistantSteps: 4 }))
    const legacyParsed = observedEpisode(episodeFor('legacy'))
    assert.equal('kind' in legacyParsed, false)
    if (!('kind' in legacyParsed)) assert.equal(legacyParsed.assistantSteps, undefined)
    assert.deepEqual(await credit(), { steps: 0 })
    const left = episodeFor('left', 5)
    const right = episodeFor('right', 7)
    other = new MemoryEngineController(f.root, f.env)
    await Promise.all([
      f.engine.request('observe', { episode: left }, f.context),
      other.request('observe', { episode: right }, f.context),
    ])
    assert.deepEqual(await credit(), { steps: 12 })
    await assert.rejects(
      other.request('observe', { episode: { ...left, assistantSteps: 9 } }, f.context),
      engineError(),
    )
    assert.deepEqual(await credit(), { steps: 12 })
    const legacy = episodeFor('legacy')
    writeFileSync(join(f.root, '.episodes', `${legacy.id}.json`), `${JSON.stringify(legacy)}\n`, {
      mode: 0o600,
    })
    writeFileSync(join(f.root, '.episodes', `${legacy.id}.json.tmp`), '{"assistantSteps":99}\n', {
      mode: 0o600,
    })
    assert.deepEqual(await credit(), { steps: 12 })
    const { view } = await f.engine.request('create', { project: 'project' }, f.context)
    await f.engine.request('ready', { view }, f.context)
    const prepared = await f.engine.request('prepare', { view, reviewed: [left.id] }, f.context)
    assert.ok('plan' in prepared)
    assert.equal(
      (await new MemoryPublisher(f.engine, f.env).publish(prepared.plan, f.context)).stage,
      'reconciled_committed',
    )
    assert.deepEqual(await credit(), { steps: 7 })
    const revision = f.store.snapshot().revision
    const forgotten = await f.engine.request(
      'manage',
      { action: 'forget', project: 'project', revision, paths: [], sources: [right.id] },
      f.context,
    )
    assert.ok('plan' in forgotten)
    assert.equal(
      (await new MemoryPublisher(f.engine, f.env).publish(forgotten.plan, f.context)).stage,
      'reconciled_committed',
    )
    assert.deepEqual(await credit(), { steps: 0 })
    const snapshot = f.store.snapshot()
    assert.equal(snapshot.reviewed.includes(right.id), false)
    assert.equal(
      snapshot.forgottenSources.some((entry) => entry.project === 'project' && entry.source === right.id),
      true,
    )
    assert.equal(existsSync(join(f.root, '.lock')), false)
  } finally {
    if (other) assert.equal((await other.close()).code, 0)
    await f.close()
  }
})

test('reopened engine reads assistant credit persisted by the closed engine', async () => {
  const f = fixture(0)
  const episode: Episode = {
    id: digest('primary:reopen'),
    project: 'project',
    session: 'primary',
    evidence: 'observed-native-unverified',
    observedAt: '2026-08-02T00:00:00.000Z',
    entryHash: digest('reopen'),
    input: { text: 'reopen', source: 'rpc' },
    actions: [{ text: 'kept' }],
    results: [],
    outcome: 'completed',
    assistantSteps: 8,
  }
  let reopened: MemoryEngineController | undefined
  try {
    assert.deepEqual(await f.engine.request('observe', { episode }, f.context), { recorded: true })
    assert.deepEqual(
      await f.engine.request('episodeCredit', { project: 'project', session: 'primary' }, f.context),
      { steps: 8 },
    )
    const pid = f.engine.pid
    assert.equal((await f.engine.close()).code, 0)
    if (pid) assert.throws(() => process.kill(pid, 0), /ESRCH/)
    reopened = new MemoryEngineController(f.root, f.env)
    assert.deepEqual(
      await reopened.request('episodeCredit', { project: 'project', session: 'primary' }, f.context),
      { steps: 8 },
    )
  } finally {
    if (reopened) assert.equal((await reopened.close()).code, 0)
    await f.close()
  }
})

test('create automatically reclaims committed and expired non-conflict drafts plus reconciled journals at capacity', async () => {
  const f = fixture(0)
  let reopened: MemoryEngineController | undefined
  try {
    const active = await f.engine.request('create', { project: 'project', shared: true }, f.context)
    const committed = await f.engine.request('create', { project: 'project', shared: true }, f.context)
    await f.engine.request(
      'edit',
      {
        view: committed.view,
        path: 'global/reclaim.md',
        expectedHash: null,
        text: '# Reclaimable committed overlay\n',
        sources: [],
      },
      f.context,
    )
    await f.engine.request('ready', { view: committed.view }, f.context)
    const prepared = await f.engine.request('prepare', { view: committed.view, reviewed: [] }, f.context)
    assert.ok('plan' in prepared)
    assert.equal(
      (await new MemoryPublisher(f.engine, f.env).publish(prepared.plan, f.context)).stage,
      'reconciled_committed',
    )
    const folder = join(f.root, '.views', '.engine-v2')
    const draftFolder = join(folder, 'drafts')
    const journalFolder = join(folder, 'journal')
    const blobFolder = join(folder, 'blobs')
    const committedDraft = parseDraft(readFileSync(join(draftFolder, `${committed.view}.json`), 'utf8'))
    const committedBlob = (committedDraft.overlay['global/reclaim.md'] as { blob: string }).blob
    assert.equal(existsSync(join(blobFolder, committedBlob)), true)
    const template = parseDraft(readFileSync(join(draftFolder, `${active.view}.json`), 'utf8'))
    const conflictDraft = {
      ...template,
      id: randomUUID(),
      state: 'conflict' as const,
      deadline: Date.now() - 60000,
    }
    writeFileSync(join(draftFolder, `${conflictDraft.id}.json`), `${JSON.stringify(conflictDraft)}\n`, {
      mode: 0o600,
    })
    while (readdirSync(draftFolder).length < 64) {
      const draft = {
        ...template,
        id: randomUUID(),
        state: 'open' as const,
        deadline: Date.now() - 60000,
      }
      writeFileSync(join(draftFolder, `${draft.id}.json`), `${JSON.stringify(draft)}\n`, { mode: 0o600 })
    }
    const journalTemplate = parseOperation(
      readFileSync(join(journalFolder, `${prepared.plan.id}.json`), 'utf8'),
    )
    while (readdirSync(journalFolder).length < 36) {
      const copy = structuredClone(journalTemplate)
      const { digest: ignored, ...metadata } = copy.immutable.plan
      metadata.id = randomUUID()
      copy.immutable.plan = { ...metadata, digest: digest(JSON.stringify(metadata)) }
      copy.immutableHash = digest(JSON.stringify(copy.immutable))
      copy.owner = null
      const raw = `${JSON.stringify(copy)}\n`
      parseOperation(raw)
      writeFileSync(join(journalFolder, `${metadata.id}.json`), raw, { mode: 0o600 })
    }
    assert.equal(readdirSync(draftFolder).length, 64)
    assert.equal(readdirSync(journalFolder).length, 36)
    reopened = new MemoryEngineController(f.root, f.env)
    const next = await reopened.request('create', { project: 'project', shared: true }, f.context)
    assert.equal(existsSync(join(draftFolder, `${next.view}.json`)), true)
    assert.equal(existsSync(join(draftFolder, `${committed.view}.json`)), false)
    assert.equal(existsSync(join(blobFolder, committedBlob)), false)
    assert.equal(existsSync(join(draftFolder, `${conflictDraft.id}.json`)), true)
    assert.equal(existsSync(join(draftFolder, `${active.view}.json`)), true)
    assert.equal(readdirSync(journalFolder).length, 0)
  } finally {
    if (reopened) assert.equal((await reopened.close()).code, 0)
    await f.close()
  }
})

test('ABI2 query batches blobs and topic returns frontmatter metadata for only the requested page', async () => {
  const f = fixture(0)
  try {
    const view = f.store.createView('project', 120000, true)
    for (let i = 0; i < 40; i++) {
      const slug = `item-${String(i).padStart(2, '0')}`
      const body =
        `---\nname: Item ${i}\ndescription: Topic summary ${i}\n---\n` +
        `# Item ${i}\n${i === 39 ? 'MATCHA_NEEDLE\n' : 'Regular note.\n'}[[Core.md]]\n`
      f.store.edit(view, `reference/${slug}.md`, null, body, [])
    }
    f.store.integrate(view)
    await f.engine.request(
      'headRead',
      { project: 'project', shared: true, selection: { path: 'Core.md' } },
      f.context,
    )

    const beforeQuery = await f.engine.request('stats', {}, f.context)
    const queried = (await f.engine.request(
      'headRead',
      { project: 'project', shared: true, selection: { query: 'MATCHA_NEEDLE', limit: 8 } },
      f.context,
    )) as { complete: boolean; outcome: string; results: { path: string }[] }
    const afterQuery = await f.engine.request('stats', {}, f.context)
    assert.equal(queried.complete, true)
    assert.equal(queried.outcome, 'matches')
    assert.deepEqual(
      queried.results.map((r) => r.path),
      ['reference/item-39.md'],
    )
    assert.ok(afterQuery.gitCalls - beforeQuery.gitCalls <= 8, 'batched query uses <= 8 git calls')

    const beforeTopic = await f.engine.request('stats', {}, f.context)
    const selection = { topic: 'reference', offset: 10, limit: 10 }
    const topicReply = (await f.engine.request(
      'headRead',
      { project: 'project', shared: true, selection },
      f.context,
    )) as Record<string, unknown>
    const afterTopic = await f.engine.request('stats', {}, f.context)
    const {
      revision: _rev,
      baseRevision: _base,
      currentRevision: _cur,
      basis: _basis,
      freshness: _fresh,
      ...topicBody
    } = topicReply
    const parsedSelection = parseMemoryRead(selection)
    assert.equal(parsedSelection.mode, 'topic')
    const expectedTopic = retrieveMemory(f.store.snapshot().files, parsedSelection)
    assert.deepEqual(topicBody, expectedTopic)
    const topicEntries = (
      topicReply as { entries: { name?: string; description?: string; links?: string[] }[] }
    ).entries
    assert.equal(topicEntries.length, 10)
    assert.equal(topicEntries[0]?.name, 'Item 10')
    assert.equal(topicEntries[0]?.description, 'Topic summary 10')
    assert.deepEqual(topicEntries[0]?.links, ['Core.md'])
    for (let i = 0; i < 40; i++) {
      const path = `reference/item-${String(i).padStart(2, '0')}.md`
      const reads = (afterTopic.blobReads[path] ?? 0) - (beforeTopic.blobReads[path] ?? 0)
      assert.equal(reads, i >= 10 && i < 20 ? 1 : 0, `topic reads only requested page: ${path}`)
    }
  } finally {
    await f.close()
  }
})

test('palaceStructure and knowledgeHistory batch Git reads without per-item spawns', async () => {
  const f = fixture(0)
  try {
    const view = f.store.createView('project', 120000, true)
    for (let i = 0; i < 20; i++) {
      f.store.edit(view, `projects/project/reference/doc-${i}.md`, null, `# Doc ${i}\nContent ${i}\n`, [])
    }
    f.store.integrate(view)
    for (let i = 0; i < 10; i++) f.git('commit', '--allow-empty', '-m', `Batch history ${i}`)

    const { configHash } = await f.engine.request('config', {}, f.context)
    const head = f.git('rev-parse', 'HEAD')
    await f.engine.request(
      'headRead',
      { project: 'project', shared: true, selection: { path: 'Core.md' } },
      f.context,
    )

    const beforePalace = await f.engine.request('stats', {}, f.context)
    const structure = await f.engine.request(
      'palaceStructure',
      { project: 'project', expectedConfigHash: configHash },
      f.context,
    )
    const afterPalace = await f.engine.request('stats', {}, f.context)
    assert.equal(structure.files.length, 22)
    assert.ok(
      afterPalace.gitCalls - beforePalace.gitCalls <= 8,
      'batched palaceStructure uses <= 8 git calls',
    )
    assert.deepEqual(afterPalace.blobReads, beforePalace.blobReads)

    const beforeHistory = await f.engine.request('stats', {}, f.context)
    const history = await f.engine.request(
      'knowledgeHistory',
      { project: 'project', expectedRevision: head, expectedConfigHash: configHash, offset: 0 },
      f.context,
    )
    const afterHistory = await f.engine.request('stats', {}, f.context)
    assert.equal(history.entries.length, 12)
    assert.equal(history.entries[0]?.subject, 'Batch history 9')
    assert.equal(history.entries[0]?.changedFiles, 0)
    assert.ok(
      afterHistory.gitCalls - beforeHistory.gitCalls <= 16,
      'batched knowledgeHistory avoids 2*N spawns',
    )
  } finally {
    await f.close()
  }
})

test('cleanup and cleanup-episodes reclaim reviewed and forgotten episode files while respecting canonical locks', async () => {
  const f = fixture(0)
  try {
    const makeEpisode = (label: string): Episode => ({
      id: digest(`reclaim-${label}`),
      project: 'project',
      session: 'primary',
      evidence: 'observed-native-unverified',
      observedAt: '2026-10-01T00:00:00.000Z',
      entryHash: digest(`entry-${label}`),
      input: { text: label, source: 'rpc' },
      actions: [{ text: 'done' }],
      results: [],
      outcome: 'completed',
    })
    const reviewedEp = makeEpisode('reviewed')
    const forgottenEp = makeEpisode('forgotten')
    const activeEp = makeEpisode('active')
    for (const episode of [reviewedEp, forgottenEp, activeEp])
      assert.deepEqual(await f.engine.request('observe', { episode }, f.context), { recorded: true })

    const view = await f.engine.request('create', { project: 'project' }, f.context)
    await f.engine.request('ready', { view: view.view }, f.context)
    const prepared = await f.engine.request(
      'prepare',
      { view: view.view, reviewed: [reviewedEp.id] },
      f.context,
    )
    assert.ok('plan' in prepared)
    assert.equal(
      (await new MemoryPublisher(f.engine, f.env).publish(prepared.plan, f.context)).stage,
      'reconciled_committed',
    )

    const forgottenPlan = await f.engine.request(
      'manage',
      {
        action: 'forget',
        project: 'project',
        revision: f.store.snapshot().revision,
        paths: [],
        sources: [forgottenEp.id],
      },
      f.context,
    )
    assert.ok('plan' in forgottenPlan)
    assert.equal(
      (await new MemoryPublisher(f.engine, f.env).publish(forgottenPlan.plan, f.context)).stage,
      'reconciled_committed',
    )

    const epFile = (ep: Episode) => join(f.root, '.episodes', `${ep.id}.json`)
    assert.equal(existsSync(epFile(reviewedEp)), true)
    assert.equal(existsSync(epFile(forgottenEp)), true)
    assert.equal(existsSync(epFile(activeEp)), true)

    const lockDir = join(f.root, '.lock')
    mkdirSync(lockDir, { mode: 0o700 })
    const lockedRes = await f.engine.request(
      'manage',
      { action: 'cleanup-episodes', project: 'project' },
      f.context,
    )
    assert.deepEqual(lockedRes, { cleanupEpisodes: { reclaimedEpisodes: 0 } })
    assert.equal(existsSync(epFile(reviewedEp)), true)
    rmSync(lockDir, { recursive: true })

    const epRes = await f.engine.request(
      'manage',
      { action: 'cleanup-episodes', project: 'project' },
      f.context,
    )
    assert.deepEqual(epRes, { cleanupEpisodes: { reclaimedEpisodes: 2 } })
    assert.equal(existsSync(epFile(reviewedEp)), false)
    assert.equal(existsSync(epFile(forgottenEp)), false)
    assert.equal(existsSync(epFile(activeEp)), true)

    writeFileSync(epFile(reviewedEp), `${JSON.stringify(reviewedEp)}\n`, { mode: 0o600 })
    const cleanRes = await f.engine.request('manage', { action: 'cleanup', project: 'project' }, f.context)
    assert.ok('cleanup' in cleanRes)
    assert.equal(cleanRes.cleanup.reclaimedEpisodes, 1)
    assert.equal(existsSync(epFile(reviewedEp)), false)
    assert.equal(existsSync(epFile(activeEp)), true)
  } finally {
    await f.close()
  }
})

test('episodeBacklog with fallbackAnyProject picks the largest mapped project when current backlog is sparse', async () => {
  const f = fixture()
  const otherCwd = join(f.dir, 'other-repo')
  const secondCwd = join(f.dir, 'second-repo')
  mkdirSync(otherCwd, { recursive: true })
  mkdirSync(secondCwd, { recursive: true })
  try {
    const configPath = join(f.root, 'config.json')
    const nextConfig = {
      ...f.config,
      projects: [...f.config.projects, { id: 'other', cwd: otherCwd }, { id: 'second', cwd: secondCwd }],
    }
    writeFileSync(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`, { mode: 0o600 })
    const engine = new MemoryEngineController(f.root, f.env)
    try {
      const mkEpisode = (project: string, index: number): Episode => ({
        id: digest(`fallback-${project}-${index}`),
        project,
        session: 'synthetic-session',
        evidence: 'observed-native-unverified',
        observedAt: `2026-01-01T00:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}.000Z`,
        entryHash: digest(`fallback-entry-${project}-${index}`),
        input: { text: `Note ${project} ${index}`, source: 'rpc' },
        actions: [{ text: 'Verified outcome' }],
        results: [],
        outcome: 'completed',
      })
      const unmapped = Array.from({ length: 40 }, (_, i) => mkEpisode('unmapped', i))
      const secondEps = Array.from({ length: 6 }, (_, i) => mkEpisode('second', i))
      const otherEps = Array.from({ length: 10 }, (_, i) => mkEpisode('other', i))
      const currentZero = await engine.request(
        'episodeBacklog',
        { project: 'project', limit: 32, fallbackAnyProject: true },
        f.context,
      )
      assert.deepEqual(currentZero, { ids: [] })
      for (const ep of [...unmapped, ...secondEps, ...otherEps]) f.store.recordEpisode(ep.id, ep)

      const sparseCurrent = Array.from({ length: 4 }, (_, i) => mkEpisode('project', i))
      for (const ep of sparseCurrent) f.store.recordEpisode(ep.id, ep)

      assert.deepEqual(await engine.request('episodeBacklog', { project: 'project', limit: 32 }, f.context), {
        ids: sparseCurrent.map((ep) => ep.id),
      })
      assert.deepEqual(
        await engine.request(
          'episodeBacklog',
          { project: 'project', limit: 32, fallbackAnyProject: true },
          f.context,
        ),
        {
          ids: otherEps.map((ep) => ep.id),
          project: 'other',
        },
      )

      const moreCurrent = Array.from({ length: 4 }, (_, i) => mkEpisode('project', i + 4))
      for (const ep of moreCurrent) f.store.recordEpisode(ep.id, ep)
      const eightCurrent = [...sparseCurrent, ...moreCurrent]
      assert.deepEqual(
        await engine.request(
          'episodeBacklog',
          { project: 'project', limit: 32, fallbackAnyProject: true },
          f.context,
        ),
        { ids: eightCurrent.map((ep) => ep.id) },
      )
      await assert.rejects(
        engine.request(
          'episodeBacklog',
          { project: 'project', limit: 32, session: 's', fallbackAnyProject: true },
          f.context,
        ),
        /Invalid episode backlog/,
      )
    } finally {
      await engine.close()
    }
  } finally {
    await f.close()
  }
})

test('publisher dirty preflight fails without creating .lock and post-claim check-ignore abort settles cleanly', async () => {
  const f = fixture(0)
  try {
    const viewA = await f.engine.request('create', { project: 'project', shared: true }, f.context)
    await f.engine.request(
      'edit',
      {
        view: viewA.view,
        path: 'global/preflight.md',
        expectedHash: null,
        text: '# Preflight check\nClean failure before lock.\n',
        sources: [],
      },
      f.context,
    )
    await f.engine.request('ready', { view: viewA.view }, f.context)
    const prepA = await f.engine.request('prepare', { view: viewA.view, reviewed: [] }, f.context)
    assert.ok('plan' in prepA)

    writeFileSync(join(f.root, 'Core.md'), '# Uncommitted dirty worktree\n', { mode: 0o600 })
    const dirtyPublisher = new MemoryPublisher(f.engine, f.env)
    const dirtyResult = await dirtyPublisher.publish(prepA.plan, f.context)
    assert.equal(dirtyResult.stage, 'not_committed_dirty')
    assert.equal(dirtyResult.lockRetained, false)
    assert.equal(dirtyPublisher.hasInterruptedClaim, false)
    assert.equal(existsSync(join(f.root, '.lock')), false)
    assert.equal(existsSync(join(f.root, '.views/.engine-v2/staging', prepA.plan.id)), false)

    // Restore clean Core.md so a fresh proposal can claim and abort on post-claim check-ignore.
    execFileSync('git', ['checkout', '--', 'Core.md'], { cwd: f.root })
    execFileSync('chmod', ['0600', join(f.root, 'Core.md')])

    const viewB = await f.engine.request('create', { project: 'project', shared: true }, f.context)
    await f.engine.request(
      'edit',
      {
        view: viewB.view,
        path: 'global/abort-check-ignore.md',
        expectedHash: null,
        text: '# Abort check-ignore\nShould settle pre-staging claim.\n',
        sources: [],
      },
      f.context,
    )
    await f.engine.request('ready', { view: viewB.view }, f.context)
    const prepB = await f.engine.request('prepare', { view: viewB.view, reviewed: [] }, f.context)
    assert.ok('plan' in prepB)

    const abort = new AbortController()
    let sawClaim = false
    let lsFilesCalls = 0
    const context: OperationContext = {
      ...f.context,
      signal: abort.signal,
      current(targets) {
        if (targets.physical.includes(join(f.root, '.lock/owner.json'))) sawClaim = true
        if (sawClaim && targets.physical.some((p) => p.includes(`/staging/${prepB.plan.id}`))) {
          lsFilesCalls++
          if (lsFilesCalls === 1) abort.abort()
        }
        return f.context.current(targets) && !abort.signal.aborted
      },
    }
    const publisher = new MemoryPublisher(f.engine, f.env)
    const aborted = await publisher.publish(prepB.plan, context)
    assert.equal(lsFilesCalls, 1)
    assert.equal(aborted.stage, 'unknown')
    assert.equal(aborted.lockRetained, true)
    assert.equal(publisher.hasInterruptedClaim, true)
    assert.equal(existsSync(join(f.root, '.lock')), true)
    assert.equal(existsSync(join(f.root, '.views/.engine-v2/staging', prepB.plan.id)), false)

    const settled = await publisher.settleInterruptedClaim(f.context)
    assert.equal(settled, true)
    assert.equal(publisher.hasInterruptedClaim, false)
    assert.equal(existsSync(join(f.root, '.lock')), false)
    const journal = JSON.parse(
      readFileSync(join(f.root, '.views/.engine-v2/journal', `${prepB.plan.id}.json`), 'utf8'),
    )
    assert.equal(journal.receipt.stage, 'not_committed_dirty')
  } finally {
    await f.close()
  }
})

test('publisher runs automatic lossless repack after reconciled commit at threshold', async () => {
  const f = fixture(0)
  try {
    const view = await f.engine.request('create', { project: 'project', shared: true }, f.context)
    await f.engine.request(
      'edit',
      {
        view: view.view,
        path: 'global/repack.md',
        expectedHash: null,
        text: '# Repack check\nConsolidated objects preserve committed state.\n',
        sources: [],
      },
      f.context,
    )
    await f.engine.request('ready', { view: view.view }, f.context)
    const prep = await f.engine.request('prepare', { view: view.view, reviewed: [] }, f.context)
    assert.ok('plan' in prep)

    const publisher = new MemoryPublisher(f.engine, f.env, 1)
    const result = await publisher.publish(prep.plan, f.context)
    assert.equal(result.stage, 'reconciled_committed')
    assert.equal(result.mutated, true)
    assert.equal(result.commitStarted, true)
    assert.equal(result.lockRetained, false)
    assert.equal(existsSync(join(f.root, '.lock')), false)
    assert.doesNotThrow(() => f.git('cat-file', '-e', `${result.revision}:global/repack.md`))
    assert.equal(
      readdirSync(join(f.root, '.git/objects/pack')).some((name) => name.endsWith('.pack')),
      true,
    )
    assert.ok((await gitSafety(f.root)) > 0)
  } finally {
    await f.close()
  }
})

test('post-commit repack failure never masks reconciled_committed receipt or retains .lock', async () => {
  const f = fixture(0)
  try {
    const view = await f.engine.request('create', { project: 'project', shared: true }, f.context)
    await f.engine.request(
      'edit',
      {
        view: view.view,
        path: 'global/repack-fail.md',
        expectedHash: null,
        text: '# Repack failure safety\nCommitted receipt remains intact.\n',
        sources: [],
      },
      f.context,
    )
    await f.engine.request('ready', { view: view.view }, f.context)
    const prep = await f.engine.request('prepare', { view: view.view, reviewed: [] }, f.context)
    assert.ok('plan' in prep)

    let failedRepack = false
    const journalPath = join(f.root, '.views/.engine-v2/journal', `${prep.plan.id}.json`)
    const gitDir = join(f.root, '.git')
    const wrappedContext: OperationContext = {
      ...f.context,
      current(targets) {
        if (
          !failedRepack &&
          targets.logical.length === 0 &&
          targets.physical.length === 2 &&
          targets.physical[0] === f.root &&
          targets.physical[1] === gitDir &&
          existsSync(journalPath) &&
          (() => {
            const raw = readFileSync(journalPath, 'utf8')
            return raw.includes('"commit_started"') && !raw.includes('"head_observed"')
          })()
        ) {
          assert.equal(executorDrained(f.root, prep.plan.id, prep.plan.digest), false)
          failedRepack = true
          throw Error('Simulated repack authority loss')
        }
        return f.context.current(targets)
      },
    }

    const publisher = new MemoryPublisher(f.engine, f.env, 1)
    const result = await publisher.publish(prep.plan, wrappedContext)
    assert.equal(failedRepack, true)
    assert.equal(result.stage, 'reconciled_committed')
    assert.equal(result.mutated, true)
    assert.equal(result.commitStarted, true)
    assert.equal(result.lockRetained, false)
    assert.equal(existsSync(join(f.root, '.lock')), false)
    assert.equal(existsSync(join(f.root, 'global/repack-fail.md')), true)
  } finally {
    await f.close()
  }
})

test('palaceStructure with includeBodies: false skips blob reads and expands metadata cap', async () => {
  const f = fixture(0)
  try {
    const view = f.store.createView('project', 120000, true)
    for (let i = 0; i < 40; i++) {
      const name = String(i).padStart(2, '0')
      f.store.edit(
        view,
        `projects/project/reference/meta-${name}.md`,
        null,
        `# Meta ${name}\nMETA_BODY_${name}\n`,
        [],
      )
    }
    f.store.integrate(view)
    const { configHash } = await f.engine.request('config', {}, f.context)
    // Warm certify() so only the metadata vs body inspection git calls differ.
    await f.engine.request(
      'headRead',
      { project: 'project', shared: false, selection: { path: 'Core.md' } },
      f.context,
    )
    const beforeFalse = await f.engine.request('stats', {}, f.context)
    const metaOnly = await f.engine.request(
      'palaceStructure',
      { project: 'project', expectedConfigHash: configHash, includeBodies: false },
      f.context,
    )
    const afterFalse = await f.engine.request('stats', {}, f.context)
    assert.equal(metaOnly.bodyInspection, 'not-requested')
    assert.equal(metaOnly.files.length, 42)
    assert.deepEqual(metaOnly.output, { total: 42, returned: 42, omitted: 0, truncated: false })
    for (const file of metaOnly.files) {
      assert.equal('body' in file, false)
      assert.equal('bodyTruncated' in file, false)
    }
    assert.deepEqual(afterFalse.blobReads, beforeFalse.blobReads)
    assert.equal(afterFalse.gitCalls - beforeFalse.gitCalls, 4)

    const withBodies = await f.engine.request(
      'palaceStructure',
      { project: 'project', expectedConfigHash: configHash },
      f.context,
    )
    const afterTrue = await f.engine.request('stats', {}, f.context)
    assert.equal(withBodies.bodyInspection, 'bounded-committed-preview')
    assert.equal(withBodies.files.length, 32)
    assert.equal(afterTrue.gitCalls - afterFalse.gitCalls, 5)
    for (let i = 0; i < 32; i++) {
      const m = metaOnly.files[i]!
      const b = withBodies.files[i]!
      assert.deepEqual(
        {
          path: m.path,
          layer: m.layer,
          bytes: m.bytes,
          protectedRetention: m.protectedRetention,
          alwaysLoaded: m.alwaysLoaded,
          sourcesCount: m.sourcesCount,
        },
        {
          path: b.path,
          layer: b.layer,
          bytes: b.bytes,
          protectedRetention: b.protectedRetention,
          alwaysLoaded: b.alwaysLoaded,
          sourcesCount: b.sourcesCount,
        },
      )
      assert.equal(typeof b.body, 'string')
    }
  } finally {
    await f.close()
  }
})

test('palaceExport pages 128-row metadata and streams multi-file UTF-8 bodies safely', async () => {
  const f = fixture(0)
  try {
    const utf8Text = '\uFEFF# สวัสดี 🚀\nทดสอบ surrogate 😀😃😄\n'
    const largeChunk = 'ไทย🚀abcd\n'.repeat(4700)
    const view = f.store.createView('project', 120000, true)
    f.store.edit(view, 'projects/project/reference/00-minimal.md', null, '\n', [])
    f.store.edit(view, 'projects/project/reference/01-utf8.md', null, utf8Text, [])
    for (let i = 0; i < 3; i++)
      f.store.edit(view, `projects/project/reference/02-large-${i}.md`, null, largeChunk, [])
    for (let i = 0; i < 37; i++) {
      const name = String(i).padStart(2, '0')
      f.store.edit(
        view,
        `projects/project/reference/03-item-${name}.md`,
        null,
        `# Item ${name}\nBody ${name}\n`,
        [],
      )
    }
    f.store.integrate(view)

    const snapshot = f.store.snapshot()
    const { configHash } = await f.engine.request('config', {}, f.context)
    const meta = await f.engine.request(
      'palaceExport',
      { project: 'project', expectedRevision: snapshot.revision, expectedConfigHash: configHash, offset: 0 },
      f.context,
    )
    assert.equal(meta.total, 44)
    assert.equal(meta.files?.length, 44)
    assert.equal(meta.nextOffset, undefined)
    assert.ok(Buffer.byteLength(JSON.stringify(meta)) <= 192 * 1024)

    const beforeStats = await f.engine.request('stats', {}, f.context)
    const assembled = new Map<string, { parts: string[]; chars: number; totalChars: number; hash: string }>()
    let next: { offset: number; characterOffset: number } | undefined = { offset: 0, characterOffset: 0 }
    let bodyRequests = 0
    while (next) {
      bodyRequests++
      const page: Awaited<ReturnType<typeof f.engine.request<'palaceExport'>>> = await f.engine.request(
        'palaceExport',
        {
          project: 'project',
          expectedRevision: snapshot.revision,
          expectedConfigHash: configHash,
          offset: next.offset,
          characterOffset: next.characterOffset,
          mode: 'bodies',
        },
        f.context,
      )
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 192 * 1024)
      const chunks = page.chunks ?? []
      assert.ok(chunks.length >= 1 && chunks.length <= 32)
      for (const chunk of chunks) {
        assert.equal((chunk.text as unknown as { isWellFormed(): boolean }).isWellFormed(), true)
        const existing = assembled.get(chunk.path) ?? {
          parts: [],
          chars: 0,
          totalChars: chunk.totalCharacters,
          hash: chunk.hash,
        }
        assert.equal(chunk.characterOffset, existing.chars)
        assert.equal(chunk.totalCharacters, existing.totalChars)
        assert.equal(chunk.hash, existing.hash)
        existing.parts.push(chunk.text)
        existing.chars += [...chunk.text].length
        assembled.set(chunk.path, existing)
      }
      next = page.nextChunk
      assert.ok(bodyRequests <= 10)
    }
    const afterStats = await f.engine.request('stats', {}, f.context)
    assert.ok(afterStats.gitCalls - beforeStats.gitCalls <= 60)
    assert.equal(assembled.size, 44)
    for (const metaFile of meta.files!) {
      const entry = assembled.get(metaFile.path)
      assert.ok(entry, metaFile.path)
      const fullText = entry.parts.join('')
      assert.equal(entry.chars, entry.totalChars)
      assert.equal(Buffer.byteLength(fullText), metaFile.bytes)
      assert.equal(fullText, snapshot.files[metaFile.path]?.text)
      assert.equal(
        entry.hash,
        createHash('sha1')
          .update(`blob ${Buffer.byteLength(fullText, 'utf8')}\0`)
          .update(fullText, 'utf8')
          .digest('hex'),
      )
    }

    const minIdx = meta.files!.findIndex((file) => file.path === 'projects/project/reference/00-minimal.md')
    const utf8Idx = meta.files!.findIndex((file) => file.path === 'projects/project/reference/01-utf8.md')
    assert.ok(minIdx >= 0 && utf8Idx >= 0)
    for (const [offset, characterOffset] of [
      [minIdx, 1],
      [utf8Idx, [...utf8Text].length],
      [utf8Idx, [...utf8Text].length + 1],
      [44, 0],
    ] as const) {
      await assert.rejects(
        f.engine.request(
          'palaceExport',
          {
            project: 'project',
            expectedRevision: snapshot.revision,
            expectedConfigHash: configHash,
            offset,
            characterOffset,
            mode: 'bodies',
          },
          f.context,
        ),
        engineError({ reason: 'unknown' }),
      )
    }
  } finally {
    await f.close()
  }
})

test('palaceExport mode: verify checks integrity without blob reads and rejects drift/tamper', async () => {
  const f = fixture(0)
  try {
    const initRev = f.store.snapshot().revision
    const view = f.store.createView('project', 120000, true)
    f.store.edit(view, 'reference/forgettable.md', null, '# Forgettable note\nSecret payload\n', [])
    f.store.integrate(view)
    const rev1 = f.store.snapshot().revision
    const { configHash } = await f.engine.request('config', {}, f.context)

    const beforeStats = await f.engine.request('stats', {}, f.context)
    const verified = await f.engine.request(
      'palaceExport',
      {
        project: 'project',
        expectedRevision: rev1,
        expectedConfigHash: configHash,
        offset: 0,
        mode: 'verify',
      },
      f.context,
    )
    const afterStats = await f.engine.request('stats', {}, f.context)
    assert.equal(verified.total, 3)
    assert.equal(verified.historyAvailable, true)
    assert.match(verified.ledgerDigest ?? '', /^[a-f0-9]{64}$/)
    assert.match(verified.exportDigest ?? '', /^[a-f0-9]{64}$/)
    assert.deepEqual(afterStats.blobReads, beforeStats.blobReads)
    assert.equal(afterStats.certifications, beforeStats.certifications)
    assert.equal(afterStats.gitCalls - beforeStats.gitCalls, 6)

    const repeated = await f.engine.request(
      'palaceExport',
      {
        project: 'project',
        expectedRevision: rev1,
        expectedConfigHash: configHash,
        offset: 0,
        mode: 'verify',
      },
      f.context,
    )
    assert.deepEqual(repeated, verified)

    await assert.rejects(
      f.engine.request(
        'palaceExport',
        {
          project: 'project',
          expectedRevision: initRev,
          expectedConfigHash: configHash,
          offset: 0,
          mode: 'verify',
        },
        f.context,
      ),
      engineError({ reason: 'CAS' }),
    )
    await assert.rejects(
      f.engine.request(
        'palaceExport',
        {
          project: 'project',
          expectedRevision: rev1,
          expectedConfigHash: '0'.repeat(64),
          offset: 0,
          mode: 'verify',
        },
        f.context,
      ),
      engineError({ reason: 'CAS' }),
    )
    await assert.rejects(
      f.engine.request(
        'palaceExport',
        {
          project: 'project',
          expectedRevision: rev1,
          expectedConfigHash: configHash,
          offset: 0,
          mode: 'verify',
        },
        { current: () => false },
      ),
      /Current parent authority required/,
    )
    await assert.rejects(
      f.engine.request(
        'palaceExport',
        {
          project: 'project',
          expectedRevision: rev1,
          expectedConfigHash: configHash,
          offset: 0,
          mode: 'verify',
        },
        { current: (targets) => !targets.logical.includes('reference/forgettable.md') },
      ),
      engineError({ reason: 'unknown', failureStage: 'target-authority' }),
    )

    writeFileSync(join(f.root, '.git', 'shallow'), `${rev1}\n`)
    try {
      await assert.rejects(
        f.engine.request(
          'palaceExport',
          {
            project: 'project',
            expectedRevision: rev1,
            expectedConfigHash: configHash,
            offset: 0,
            mode: 'verify',
          },
          f.context,
        ),
        engineError({ reason: 'unknown' }),
      )
    } finally {
      rmSync(join(f.root, '.git', 'shallow'), { force: true })
    }

    f.git('replace', rev1, initRev)
    try {
      await assert.rejects(
        f.engine.request(
          'palaceExport',
          {
            project: 'project',
            expectedRevision: rev1,
            expectedConfigHash: configHash,
            offset: 0,
            mode: 'verify',
          },
          f.context,
        ),
        engineError({ reason: 'unknown' }),
      )
    } finally {
      f.git('replace', '-d', rev1)
    }

    mkdirSync(join(f.root, '.git', 'info'), { recursive: true })
    writeFileSync(join(f.root, '.git', 'info', 'grafts'), `${rev1} ${initRev}\n`)
    try {
      await assert.rejects(
        f.engine.request(
          'palaceExport',
          {
            project: 'project',
            expectedRevision: rev1,
            expectedConfigHash: configHash,
            offset: 0,
            mode: 'verify',
          },
          f.context,
        ),
        engineError({ reason: 'unknown' }),
      )
    } finally {
      rmSync(join(f.root, '.git', 'info', 'grafts'), { force: true })
    }

    f.store.forget(rev1, ['reference/forgettable.md'], [], 'project')
    const rev2 = f.store.snapshot().revision
    const afterForget = await f.engine.request(
      'palaceExport',
      {
        project: 'project',
        expectedRevision: rev2,
        expectedConfigHash: configHash,
        offset: 0,
        mode: 'verify',
      },
      f.context,
    )
    assert.equal(afterForget.total, 2)
    assert.equal(afterForget.historyAvailable, false)
    assert.notEqual(afterForget.exportDigest, verified.exportDigest)
    assert.notEqual(afterForget.ledgerDigest, verified.ledgerDigest)
  } finally {
    await f.close()
  }
})

test('knowledgeHistory batches multi-commit patches, bisects over stdout ceiling, and validates sentinels', async () => {
  const f1 = fixture(0)
  let f1Delta = 0
  try {
    for (let i = 0; i < 16; i++) {
      const view = f1.store.createView('project', 120000, true)
      if (i % 3 === 0) {
        f1.store.edit(
          view,
          `projects/project/reference/hist-${i}-a.md`,
          null,
          `# Hist ${i} A\nline ${i}\n`,
          [],
        )
        f1.store.edit(
          view,
          `projects/project/reference/hist-${i}-b.md`,
          null,
          `# Hist ${i} B\nline ${i}\n`,
          [],
        )
      } else if (i % 3 === 1) {
        const prev = `projects/project/reference/hist-${i - 1}-a.md`
        const curHash = createHash('sha256').update(f1.store.snapshot().files[prev]!.text).digest('hex')
        f1.store.edit(view, prev, curHash, `# Hist ${i - 1} A updated\nline ${i}\n`, [])
      } else {
        const victim = `projects/project/reference/hist-${i - 2}-b.md`
        const curHash = createHash('sha256').update(f1.store.snapshot().files[victim]!.text).digest('hex')
        f1.store.edit(view, victim, curHash, null, [])
      }
      f1.store.integrate(view)
    }
    const rev1 = f1.store.snapshot().revision
    const { configHash } = await f1.engine.request('config', {}, f1.context)
    const beforeStats = await f1.engine.request('stats', {}, f1.context)
    const history = await f1.engine.request(
      'knowledgeHistory',
      { project: 'project', expectedRevision: rev1, expectedConfigHash: configHash, offset: 0 },
      f1.context,
    )
    const afterStats = await f1.engine.request('stats', {}, f1.context)
    f1Delta = afterStats.gitCalls - beforeStats.gitCalls
    assert.equal(history.entries.length, 17)
    assert.ok(f1Delta <= 16)
    assert.ok(
      history.entries.some(
        (entry) =>
          (entry.diff ?? '').includes('--- projects/project/reference/hist-') &&
          (entry.diff ?? '').includes('-# Hist '),
      ),
    )
    assert.ok(
      history.entries.every(
        (entry) =>
          !(entry.diff ?? '').includes('deleted file mode') && !(entry.diff ?? '').includes('diff --git '),
      ),
    )
    assert.ok(
      history.entries.some((entry) => entry.changedFiles === 2 && (entry.diff ?? '').includes('-a.md')),
    )
  } finally {
    await f1.close()
  }

  const f2 = fixture(0)
  try {
    const mkBody = (commitIdx: number) =>
      Array.from({ length: 3000 }, (_, lineIdx) => `line-${commitIdx}-${lineIdx}-${'x'.repeat(50)}\n`).join(
        '',
      )
    const addView = f2.store.createView('project', 120000, true)
    f2.store.edit(addView, 'projects/project/reference/big.md', null, mkBody(0), [])
    f2.store.integrate(addView)
    for (let c = 1; c <= 13; c++) {
      const prevHash = createHash('sha256')
        .update(f2.store.snapshot().files['projects/project/reference/big.md']!.text)
        .digest('hex')
      const updView = f2.store.createView('project', 120000, true)
      f2.store.edit(updView, 'projects/project/reference/big.md', prevHash, mkBody(c), [])
      f2.store.integrate(updView)
    }
    const rev2 = f2.store.snapshot().revision
    const { configHash } = await f2.engine.request('config', {}, f2.context)
    const beforeBisect = await f2.engine.request('stats', {}, f2.context)
    const bisectHistory = await f2.engine.request(
      'knowledgeHistory',
      { project: 'project', expectedRevision: rev2, expectedConfigHash: configHash, offset: 0 },
      f2.context,
    )
    const afterBisect = await f2.engine.request('stats', {}, f2.context)
    const delta = afterBisect.gitCalls - beforeBisect.gitCalls
    assert.equal(bisectHistory.entries.length, 15)
    assert.ok(delta > f1Delta && delta < 40, `unexpected gitCalls delta: ${delta} (f1=${f1Delta})`)
    for (const entry of bisectHistory.entries.slice(0, 13)) {
      assert.ok((entry.diff ?? '').length > 0)
      assert.equal(entry.diffTruncated, true)
    }
  } finally {
    await f2.close()
  }

  const revA = 'a'.repeat(40)
  const revB = 'b'.repeat(40)
  const meta = (revision: string, paths: string[]) => ({ entry: { revision }, details: { paths } })
  assert.deepEqual(parseBatchHistoryPatches(Buffer.alloc(0), []), [])
  assert.throws(() => parseBatchHistoryPatches(Buffer.from('x', 'utf8'), []), /Knowledge history unavailable/)
  assert.throws(
    () => parseBatchHistoryPatches(Buffer.alloc(0), [meta(revA, ['Core.md'])]),
    /Knowledge history unavailable/,
  )
  assert.throws(
    () => parseBatchHistoryPatches(Buffer.from('no header\n', 'utf8'), [meta(revA, ['Core.md'])]),
    /Knowledge history unavailable/,
  )
  assert.throws(
    () =>
      parseBatchHistoryPatches(
        Buffer.from(`\0COMMIT:${revB}\0\ndiff --git a/Core.md b/Core.md\n+ok\n`, 'utf8'),
        [meta(revA, ['Core.md'])],
      ),
    /Knowledge history unavailable/,
  )
  assert.throws(
    () =>
      parseBatchHistoryPatches(
        Buffer.from(`\0COMMIT:${revA}\0\n\0COMMIT:${revA}\0\ndiff --git a/Core.md b/Core.md\n+ok\n`, 'utf8'),
        [meta(revA, ['Core.md'])],
      ),
    /Knowledge history unavailable/,
  )
  assert.throws(
    () =>
      parseBatchHistoryPatches(
        Buffer.from(`\0COMMIT:${revA}\0\ndiff --git a/Core.md b/Core.md\n\0COMMIT:${revB}\0\n`, 'utf8'),
        [meta(revA, ['Core.md'])],
      ),
    /Knowledge history unavailable/,
  )
  assert.throws(
    () =>
      parseBatchHistoryPatches(
        Buffer.from(`\0COMMIT:${revA}\0\ndiff --git a/Core.md b/Core.md\n+ok\n`, 'utf8'),
        [meta(revA, ['Core.md']), meta(revB, ['Core.md'])],
      ),
    /Knowledge history unavailable/,
  )
  const validRaw = Buffer.from(
    `\0COMMIT:${revA}\0\n` +
      'diff --git a/projects/project/reference/a.md b/projects/project/reference/a.md\n' +
      'index 1111111..2222222 100644\n' +
      '--- a/projects/project/reference/a.md\n' +
      '+++ b/projects/project/reference/a.md\n' +
      '@@ -1 +1 @@\n' +
      '-old\n' +
      '+new\n' +
      '\\ No newline at end of file\n' +
      `\0COMMIT:${revB}\0\n` +
      'diff --git a/Core.md b/Core.md\n' +
      '+++ b/Core.md\n' +
      '@@ -0,0 +1 @@\n' +
      '+line\n',
    'utf8',
  )
  const parsed = parseBatchHistoryPatches(validRaw, [
    meta(revA, ['projects/project/reference/a.md']),
    meta(revB, ['Core.md']),
  ])
  assert.equal(parsed.length, 2)
  assert.match(parsed[0]!.join('\n'), /\\ No newline at end of file/)
  assert.doesNotMatch(parsed[0]!.join('\n'), /diff --git|index /)
  assert.match(parsed[1]!.join('\n'), /\+line/)
})
