import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { MemoryEngineController, type OperationContext } from '../lib/agent-memory/engine/controller.ts'
import {
  offlineMaintenance,
  offlineAssurance,
  maintenanceMarker,
} from '../lib/agent-memory/engine/offline-maintenance.ts'
import {
  parseOfflineProgress,
  type OfflineMaintenanceProgress,
} from '../lib/agent-memory/offline-bootstrap.ts'
import { createMemoryStore } from '../lib/agent-memory/store.ts'
import { parseOperation } from '../lib/agent-memory/engine/operation.ts'
import { MemoryPublisher } from '../lib/agent-memory/engine/publisher.ts'
import { engineEnvironment } from '../lib/agent-memory/engine/io.ts'
import { retirePreparedPublication } from '../lib/agent-memory/engine/prepared-retirement.ts'
import { inspectPreparedPublication } from '../lib/agent-memory/engine/offline-maintenance.ts'
import { createMemoryRetirement } from '../lib/kernel/memory-retirement.ts'
import { memoryFailureCode, publicMemoryError } from '../lib/agent-memory/reasons.ts'

// Disposable source fixture only. Production current comes from the real Root-bound runtime.
async function fixture(
  options: {
    partialMutation?: boolean
    ownerlessPrepared?: boolean
    lockedPrepared?: boolean
    excludeNativeOrphans?: boolean
    terminalDirty?: boolean
    largeOperation?: boolean
    overflow?: boolean
    assertSameViewFence?: boolean
    retainedCommittedOwner?: boolean
    standaloneCommittedOwner?: 'ready' | 'committed' | 'head-observed'
    retainedCommittedPrepared?: boolean
    ownerlessUnknownDescendant?: boolean
  } = {},
) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mahiro-offline-'))
  const root = join(directory, 'memory')
  const project = join(directory, 'project')
  mkdirSync(project, { mode: 0o700 })
  const previous = { ...process.env }
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key]
  Object.assign(process.env, {
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_CONFIG_NOSYSTEM: '1',
  })
  const store = createMemoryStore(root, () => {}, 'primary')
  store.initialize(
    {
      version: 1,
      automatic: false,
      coreBytes: 8192,
      indexBytes: 2048,
      fileBytes: 8192,
      totalBytes: 65536,
      projects: [{ id: 'fixture', cwd: project }],
    },
    '# Fixture\nPreserved core.\n',
  )
  if (options.largeOperation) {
    const large = store.createView('fixture', 120000, true)
    for (let i = 0; i < 350; i++)
      store.edit(
        large,
        `global/${'x'.repeat(55)}${i.toString(36).padStart(3, '0')}.md`,
        null,
        `# Large ${i}\n`,
        [],
      )
    store.integrate(large)
  }
  const historical = store.createView('fixture', 120000, true)
  store.edit(historical, 'global/history.md', null, '# Preserved historical knowledge\n', [])
  store.integrate(historical)
  const retained = store.createView('fixture', 120000, true)
  store.edit(retained, 'global/private-draft.md', null, '# Original private draft\nNever activate.\n', [])
  if (options.largeOperation) {
    const ledgerPath = join(root, '.memory.json')
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'))
    const sources = [
      's'.repeat(64),
      't'.repeat(64),
      'u'.repeat(64),
      'v'.repeat(64),
      'w'.repeat(64),
      'y'.repeat(64),
    ]
    for (const path of Object.keys(ledger.sources))
      if (path.startsWith('global/x')) ledger.sources[path] = sources
    writeFileSync(ledgerPath, `${JSON.stringify(ledger)}\n`, { mode: 0o600 })
    execFileSync('git', ['add', '.memory.json'], { cwd: root })
    execFileSync('git', ['commit', '-m', 'Expand fixture provenance'], { cwd: root, stdio: 'ignore' })
  }
  if (options.excludeNativeOrphans) {
    const exclude = join(root, '.git/info/exclude')
    writeFileSync(exclude, `${readFileSync(exclude, 'utf8')}\n/.memory-engine-*.tmp\n`, { mode: 0o600 })
  }
  const context: OperationContext = { current: () => true }
  let preparing = new MemoryEngineController(root)
  let terminal: ReturnType<typeof parseOperation> | undefined
  if (
    options.retainedCommittedOwner ||
    options.standaloneCommittedOwner ||
    options.retainedCommittedPrepared
  ) {
    const committed = await preparing.request('create', { project: 'fixture', shared: true }, context)
    const text = '# Fixture\nPreserved core after committed publication.\n'
    await preparing.request(
      'edit',
      {
        view: committed.view,
        path: 'Core.md',
        expectedHash: createHash('sha256')
          .update(readFileSync(join(root, 'Core.md')))
          .digest('hex'),
        text,
        sources: [],
      },
      context,
    )
    await preparing.request('ready', { view: committed.view }, context)
    const prepared = await preparing.request('prepare', { view: committed.view, reviewed: [] }, context)
    assert.ok('plan' in prepared)
    terminal = parseOperation(
      readFileSync(join(root, '.views/.engine-v2/journal', `${prepared.plan.id}.json`), 'utf8'),
    )
    // Synthetic interrupted native publication: create the actual expected commit,
    // then retain its terminal owner and independently prepare the next operation.
    writeFileSync(join(root, 'Core.md'), text, { mode: 0o600 })
    if (terminal.immutable.plan.changes.some((change) => change.path === '.memory.json'))
      writeFileSync(join(root, '.memory.json'), terminal.immutable.ledgerText, { mode: 0o600 })
    execFileSync('git', ['add', '--', 'Core.md', '.memory.json'], { cwd: root })
    execFileSync('git', ['commit', '-m', 'Synthetic committed publication'], { cwd: root, stdio: 'ignore' })
    terminal = {
      ...terminal,
      sequence: 8,
      receipt: {
        stage: 'reconciled_committed',
        observedCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
      },
    }
    writeFileSync(
      join(root, '.views/.engine-v2/journal', `${terminal.immutable.plan.id}.json`),
      `${JSON.stringify(terminal)}\n`,
      { mode: 0o600 },
    )
    await preparing.close()
    preparing = new MemoryEngineController(root)
  }
  if (options.overflow) {
    const initial = await preparing.request('create', { project: 'fixture', shared: true }, context)
    const folder = join(root, '.views/.engine-v2/drafts')
    const original = JSON.parse(readFileSync(join(folder, `${initial.view}.json`), 'utf8'))
    for (let index = 1; index < 64; index++) {
      const draft = { ...original, id: randomUUID(), state: 'cancelled' }
      writeFileSync(join(folder, `${draft.id}.json`), `${JSON.stringify(draft)}\n`, { mode: 0o600 })
    }
  }
  const prepared = await (async () => {
    if (terminal && options.standaloneCommittedOwner) return { plan: terminal.immutable.plan }
    const view = await preparing.request('create', { project: 'fixture', shared: true }, context)
    await preparing.request(
      'edit',
      {
        view: view.view,
        path: 'Core.md',
        expectedHash: createHash('sha256')
          .update(readFileSync(join(root, 'Core.md')))
          .digest('hex'),
        text: '# Private proposal\nNot activated.\n',
        sources: [],
      },
      context,
    )
    await preparing.request(
      'edit',
      {
        view: view.view,
        path: 'global/history.md',
        expectedHash: createHash('sha256')
          .update(readFileSync(join(root, 'global/history.md')))
          .digest('hex'),
        text: null,
        sources: [],
      },
      context,
    )
    await preparing.request('ready', { view: view.view }, context)
    const result = await preparing.request('prepare', { view: view.view, reviewed: [] }, context)
    assert.ok('plan' in result)
    if (options.assertSameViewFence) {
      const path = join(root, '.views/.engine-v2/drafts', view.view + '.json')
      const manifest = readFileSync(path)
      await assert.rejects(
        preparing.request('prepare', { view: view.view, reviewed: [], retainIfBlocked: true }, context),
      )
      await assert.rejects(
        preparing.request(
          'edit',
          { view: view.view, path: 'Core.md', mode: 'append', text: 'Cannot change a prepared proposal' },
          context,
        ),
      )
      assert.deepEqual(readFileSync(path), manifest)
      assert.equal(
        (await preparing.request('fence', { plan: result.plan.id, digest: result.plan.digest }, context))
          .current,
        result.plan.current,
      )
    }
    return result
  })()
  const path = join(root, '.views/.engine-v2/journal', `${prepared.plan.id}.json`)
  const record = parseOperation(readFileSync(path, 'utf8'))
  mkdirSync(join(root, '.lock'), { mode: 0o700 })
  const stat = lstatSync(join(root, '.lock'))
  const owner = {
    version: 1 as const,
    operation: terminal?.immutable.plan.id ?? prepared.plan.id,
    digest: terminal?.immutable.plan.digest ?? prepared.plan.digest,
    nonce: randomUUID(),
    directory: `${stat.dev}:${stat.ino}`,
  }
  writeFileSync(join(root, '.lock/owner.json'), JSON.stringify(owner), { mode: 0o600 })
  const uncertain = {
    ...record,
    sequence: 3,
    owner: terminal ? null : owner,
    receipt: { stage: 'unknown' as const },
  }
  if (!options.standaloneCommittedOwner) {
    parseOperation(JSON.stringify(uncertain))
    writeFileSync(path, `${JSON.stringify(uncertain)}\n`, { mode: 0o600 })
  }
  if (options.partialMutation || options.terminalDirty) {
    writeFileSync(join(root, 'Core.md'), '# Private proposal\nNot activated.\n', { mode: 0o600 })
    rmSync(join(root, 'global/history.md'))
    const staging = join(root, '.views/.engine-v2/staging', prepared.plan.id)
    mkdirSync(staging, { recursive: true, mode: 0o700 })
    writeFileSync(join(staging, `${randomUUID()}.tmp`), 'interrupted staging bytes', { mode: 0o600 })
  }
  if (options.terminalDirty) {
    const terminal = {
      ...uncertain,
      sequence: 4,
      receipt: {
        stage: 'not_committed_dirty' as const,
        revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
        indexDirty: false,
        worktreeDirty: true,
      },
    }
    parseOperation(JSON.stringify(terminal))
    writeFileSync(path, `${JSON.stringify(terminal)}\n`, { mode: 0o600 })
    rmSync(join(root, '.lock'), { recursive: true })
  }
  const orphan = `.memory-engine-${randomUUID()}.tmp`
  writeFileSync(join(root, orphan), 'original orphan bytes', { mode: 0o600 })
  mkdirSync(`${path}.cas`, { mode: 0o700 })
  if (options.ownerlessPrepared || options.lockedPrepared) {
    // Retain the actual prepare output, not a synthesized execution receipt.
    writeFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    if (!options.lockedPrepared) rmSync(join(root, '.lock'), { recursive: true })
    rmSync(`${path}.cas`, { recursive: true })
    rmSync(join(root, orphan))
  }
  if (terminal) {
    const rootStat = lstatSync(root)
    const historicalDevice =
      rootStat.dev +
      ((options.standaloneCommittedOwner && options.standaloneCommittedOwner !== 'head-observed') ||
      options.retainedCommittedPrepared
        ? 0
        : 1000)
    owner.directory = `${historicalDevice}:${stat.ino}`
    writeFileSync(join(root, '.lock/owner.json'), JSON.stringify(owner), { mode: 0o600 })
    terminal = {
      ...terminal,
      sequence: 8,
      owner,
      receipt:
        options.standaloneCommittedOwner === 'head-observed'
          ? { stage: 'head_observed' }
          : {
              stage: 'reconciled_committed',
              observedCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
                cwd: root,
                encoding: 'utf8',
              }).trim(),
            },
    }
    for (const operation of options.standaloneCommittedOwner
      ? [terminal]
      : [terminal, options.retainedCommittedPrepared ? record : uncertain]) {
      operation.immutable.rootIdentity = `${historicalDevice}:${rootStat.ino}`
      operation.immutableHash = createHash('sha256').update(JSON.stringify(operation.immutable)).digest('hex')
      parseOperation(JSON.stringify(operation))
      writeFileSync(
        join(root, '.views/.engine-v2/journal', `${operation.immutable.plan.id}.json`),
        `${JSON.stringify(operation)}\n`,
        { mode: 0o600 },
      )
    }
    rmSync(join(root, orphan))
    if (options.retainedCommittedPrepared) rmSync(`${path}.cas`, { recursive: true })
    if (options.standaloneCommittedOwner === 'committed') {
      const path = join(root, '.views/.engine-v2/drafts', `${terminal.immutable.plan.view}.json`)
      const proposal = JSON.parse(readFileSync(path, 'utf8'))
      writeFileSync(path, `${JSON.stringify({ ...proposal, state: 'committed' })}\n`, { mode: 0o600 })
    }
  }
  if (options.ownerlessUnknownDescendant) {
    writeFileSync(path, `${JSON.stringify({ ...uncertain, owner: null })}\n`, { mode: 0o600 })
    rmSync(join(root, '.lock'), { recursive: true })
    rmSync(join(root, orphan))
    const later = store.createView('fixture', 120000, true)
    store.edit(later, 'global/later.md', null, '# Legitimate later committed knowledge\n', [])
    store.integrate(later)
  }
  await preparing.close()
  const engine = new MemoryEngineController(root)
  const original = new Map<string, Buffer>()
  const walk = (folder: string) => {
    for (const name of readdirSync(folder)) {
      const physical = join(folder, name)
      if (lstatSync(physical).isDirectory()) walk(physical)
      else original.set(physical.slice(root.length + 1), readFileSync(physical))
    }
  }
  walk(root)
  const inspect = async () => {
    const result = await offlineMaintenance(engine, context, { action: 'offline-inspect' })
    assert.ok('revision' in result)
    return result
  }
  const apply = (preview: Awaited<ReturnType<typeof inspect>>, selected = context) =>
    offlineMaintenance(engine, selected, {
      action: 'offline-adopt',
      target: preview.target,
      revision: preview.revision,
      offline: offlineAssurance,
    })
  return {
    root,
    directory,
    project,
    engine,
    context,
    owner,
    orphan,
    path,
    original,
    inspect,
    apply,
    async close() {
      await engine.close()
      for (const key of Object.keys(process.env)) delete process.env[key]
      Object.assign(process.env, previous)
      rmSync(directory, { recursive: true, force: true })
    },
  }
}
const kernelAvailable =
  process.platform === 'darwin'
    ? existsSync('/usr/sbin/lsof')
    : process.platform === 'linux' && existsSync('/usr/bin/lsof')

test('prepared product handoff refuses unknown/policy-shaped legacy evidence before retiring anything', async () => {
  const f = await fixture()
  let retired = false
  try {
    await assert.rejects(
      retirePreparedPublication(f.root, f.context, async () => {
        retired = true
        return { state: 'drained', scope: 'memory-generation', globalQuiescence: false }
      }),
      /only strict|prepared retirement/i,
    )
    assert.equal(retired, false)
    assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
  } finally {
    await f.close()
  }
})

for (const lockedPrepared of [false, true]) {
  const preparedOptions = lockedPrepared ? { lockedPrepared: true } : { ownerlessPrepared: true }
  const preparedDisposition = lockedPrepared
    ? 'manually-retired-locked-prepared'
    : 'manually-retired-ownerless-prepared'

  test(`${lockedPrepared ? 'locked' : 'ownerless'} prepared product handoff drains the actual generation, creates no barrier and matches offline archive`, {
    skip: !kernelAvailable,
  }, async () => {
    const f = await fixture(preparedOptions)
    let release!: () => void
    const native = new Promise<void>((yes) => {
      release = yes
    })
    let fenced = false
    const kernel = createMemoryRetirement(
      () => {
        fenced = true
      },
      async () => {},
    )
    kernel.onRetire(() => native) // f.engine is the separate cold offline maintenance owner
    try {
      const preview = await inspectPreparedPublication(f.root, f.context)
      assert.equal(preview.onlineEligible, false)
      assert.equal(preview.legacyEvidence, true)
      let completed = false
      const retiring = retirePreparedPublication(f.root, f.context, kernel.retire).then((result) => {
        completed = true
        return result
      })
      // Wait for the real generation fence, not an elapsed-time drain inference.
      while (!fenced) await new Promise((done) => setImmediate(done))
      assert.equal(completed, false)
      assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
      release()
      const handoff = await retiring
      assert.equal(handoff.state, 'offline-required')
      assert.equal(handoff.globalQuiescence, false)
      assert.equal(handoff.barrier, 'not-created')
      assert.ok('target' in handoff)
      const offline = await f.inspect()
      assert.equal(handoff.target, offline.target)
      assert.equal(handoff.revision, offline.revision)
      assert.equal(readFileSync(f.path).equals(f.original.get(f.path.slice(f.root.length + 1))!), true)
      // Handoff does not invent assurance. Existing coordinated offline owner still publishes the archive.
      const adopted = await f.apply(offline)
      const work = join(f.root, '.views/.maintenance', adopted.target!)
      for (const [path, bytes] of f.original)
        assert.deepEqual(readFileSync(join(work, 'snapshot', path)), bytes, path)
      assert.equal('disposition' in adopted && adopted.disposition, preparedDisposition)
    } finally {
      release()
      await f.close()
    }
  })

  test(`${lockedPrepared ? 'locked' : 'ownerless'} prepared recovery retains original evidence without claiming executor ownership`, {
    skip: !kernelAvailable,
  }, async () => {
    const f = await fixture(preparedOptions)
    try {
      const preview = await f.inspect()
      assert.deepEqual('owner' in preview && preview.owner, lockedPrepared ? f.owner : null)
      assert.equal(
        'priorOutcome' in preview && preview.priorOutcome,
        lockedPrepared ? 'locked-prepared' : 'prepared',
      )
      assert.equal('operation' in preview && preview.operation?.sequence, 0)
      const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.root })
      await assert.rejects(f.apply({ ...preview, revision: '0'.repeat(64) }), /fingerprint/)
      await assert.rejects(
        offlineMaintenance(f.engine, f.context, {
          action: 'offline-adopt',
          target: preview.target,
          revision: preview.revision,
        }),
        /assurance/,
      )
      const result = await f.apply(preview)
      assert.equal('disposition' in result && result.disposition, preparedDisposition)
      const work = join(f.root, '.views/.maintenance', result.target!)
      for (const [path, bytes] of f.original)
        assert.deepEqual(readFileSync(join(work, 'snapshot', path)), bytes, path)
      assert.deepEqual(
        readFileSync(join(work, 'quarantine', f.path.slice(f.root.length + 1))),
        f.original.get(f.path.slice(f.root.length + 1)),
      )
      assert.equal(existsSync(f.path), false)
      assert.equal(existsSync(join(f.root, '.lock')), false)
      assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
      assert.deepEqual(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.root }), head)
      for (const path of ['Core.md', 'index.md', '.memory.json', '.git/index', '.git/config'])
        assert.deepEqual(readFileSync(join(f.root, path)), f.original.get(path), path)
      const view = 'operation' in preview ? preview.operation!.view : ''
      const draft = join(f.root, '.views/.engine-v2/drafts', `${view}.json`)
      assert.equal(JSON.parse(readFileSync(draft, 'utf8')).state, 'conflict')
      const admitted = await f.engine.request('create', { project: 'fixture', shared: true }, f.context)
      await f.engine.request('cancel', { view: admitted.view }, f.context)
    } finally {
      await f.close()
    }
  })

  test('ownerless prepared recovery refuses ambiguous dirty/index/lock/CAS/staging and multiple pending evidence', async () => {
    for (const scenario of [
      'dirty',
      'hidden-dirty',
      'index',
      'lock',
      'cas',
      'staging',
      'orphan',
      'multiple',
      'sequence',
      'proposal',
      'config',
      'ledger',
      ...(lockedPrepared
        ? [
            'owner-operation',
            'owner-digest',
            'owner-directory',
            'owner-malformed',
            'policy',
            'extra-lock',
            'typed-record',
          ]
        : []),
    ]) {
      const f = await fixture(preparedOptions)
      try {
        if (scenario === 'dirty' || scenario === 'hidden-dirty') {
          if (scenario === 'hidden-dirty')
            execFileSync('git', ['update-index', '--assume-unchanged', 'Core.md'], { cwd: f.root })
          writeFileSync(join(f.root, 'Core.md'), '# Unknown work\n')
        }
        if (scenario === 'index') {
          writeFileSync(join(f.root, 'Core.md'), '# Staged work\n')
          execFileSync('git', ['add', 'Core.md'], { cwd: f.root })
        }
        if (scenario === 'lock') {
          if (lockedPrepared) rmSync(join(f.root, '.lock/owner.json'))
          else mkdirSync(join(f.root, '.lock'), { mode: 0o700 })
        }
        if (scenario.startsWith('owner-')) {
          const owner = { ...f.owner }
          if (scenario === 'owner-operation') owner.operation = randomUUID()
          if (scenario === 'owner-digest') owner.digest = '0'.repeat(64)
          if (scenario === 'owner-directory') owner.directory = '0:0'
          writeFileSync(
            join(f.root, '.lock/owner.json'),
            scenario === 'owner-malformed' ? '{}' : JSON.stringify(owner),
          )
        }
        if (scenario === 'policy' || scenario === 'extra-lock')
          writeFileSync(join(f.root, '.lock', scenario === 'policy' ? 'policy.json' : 'extra'), '{}')
        if (scenario === 'cas') mkdirSync(`${f.path}.cas`, { mode: 0o700 })
        if (scenario === 'staging')
          mkdirSync(join(f.root, '.views/.engine-v2/staging', f.owner.operation), {
            recursive: true,
            mode: 0o700,
          })
        if (scenario === 'orphan') writeFileSync(join(f.root, f.orphan), 'unowned bytes')
        const record = parseOperation(readFileSync(f.path, 'utf8'))
        if (scenario === 'multiple') {
          const immutable = { ...record.immutable, plan: { ...record.immutable.plan, id: randomUUID() } }
          const { digest: _, ...metadata } = immutable.plan
          immutable.plan.digest = createHash('sha256').update(JSON.stringify(metadata)).digest('hex')
          const duplicate = {
            ...record,
            immutable,
            immutableHash: createHash('sha256').update(JSON.stringify(immutable)).digest('hex'),
          }
          writeFileSync(join(dirname(f.path), `${immutable.plan.id}.json`), JSON.stringify(duplicate))
        }
        if (scenario === 'sequence') writeFileSync(f.path, JSON.stringify({ ...record, sequence: 1 }))
        if (scenario === 'typed-record') writeFileSync(f.path, JSON.stringify({ ...record, owner: f.owner }))
        if (scenario === 'proposal') {
          const path = join(f.root, '.views/.engine-v2/drafts', `${record.immutable.plan.view}.json`)
          const draft = JSON.parse(readFileSync(path, 'utf8'))
          writeFileSync(path, JSON.stringify({ ...draft, state: 'conflict' }))
        }
        if (scenario === 'config' || scenario === 'ledger') {
          const file = scenario === 'config' ? 'config.json' : '.memory.json'
          const value = JSON.parse(readFileSync(join(f.root, file), 'utf8'))
          if (scenario === 'config') value.automatic = !value.automatic
          else value.sources['Core.md'] = ['changed-source']
          writeFileSync(join(f.root, file), `${JSON.stringify(value)}\n`)
          execFileSync('git', ['add', '-f', file], { cwd: f.root })
          execFileSync('git', ['commit', '-m', 'Changed synthetic baseline'], {
            cwd: f.root,
            stdio: 'ignore',
          })
        }
        const before = readFileSync(f.path)
        await assert.rejects(f.inspect(), { name: 'Error' }, scenario)
        assert.deepEqual(readFileSync(f.path), before, scenario)
        assert.equal(existsSync(join(f.root, maintenanceMarker)), false, scenario)
      } finally {
        await f.close()
      }
    }
  })

  test(`${lockedPrepared ? 'locked' : 'ownerless'} prepared inspection refuses native orphans hidden by a pre-prepare Git exclude`, async () => {
    const f = await fixture({ ...preparedOptions, excludeNativeOrphans: true })
    try {
      const journal = readFileSync(f.path)
      const orphan = join(f.root, f.orphan)
      const bytes = Buffer.from('unknown native work created after prepare\n')
      writeFileSync(orphan, bytes, { mode: 0o600 })
      assert.equal(
        execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: f.root })
          .length,
        0,
      )
      assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
      await assert.rejects(f.inspect(), /native orphan evidence/)
      assert.deepEqual(readFileSync(f.path), journal)
      assert.deepEqual(readFileSync(orphan), bytes)
      assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
      assert.equal(existsSync(join(f.root, '.views/.maintenance')), false)
    } finally {
      await f.close()
    }
  })

  test(`${lockedPrepared ? 'locked' : 'ownerless'} prepared archive interruption requires exact reviewed resume and preserves journal`, {
    skip: !kernelAvailable,
  }, async () => {
    const f = await fixture(preparedOptions)
    try {
      const preview = await f.inspect()
      let interrupted = false
      await assert.rejects(
        f.apply(preview, {
          current: (targets) => {
            if (
              !interrupted &&
              targets.physical.some((path) => path.includes('/snapshot/') && path.endsWith('/Core.md'))
            ) {
              interrupted = true
              return false
            }
            return true
          },
        }),
        /authority/,
      )
      assert.deepEqual(readFileSync(f.path), f.original.get(f.path.slice(f.root.length + 1)))
      assert.equal(existsSync(join(f.root, maintenanceMarker)), true)
      const checkpoint = await f.inspect()
      const result = await offlineMaintenance(f.engine, f.context, {
        action: 'offline-resume',
        target: checkpoint.target,
        revision: checkpoint.revision,
        offline: offlineAssurance,
      })
      assert.equal('disposition' in result && result.disposition, preparedDisposition)
      assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
    } finally {
      await f.close()
    }
  })

  test(`${lockedPrepared ? 'locked' : 'ownerless'} prepared resume after journal quarantine verifies original evidence before completing`, {
    skip: !kernelAvailable,
  }, async () => {
    const f = await fixture(preparedOptions)
    try {
      const preview = await f.inspect()
      let interrupted = false
      await assert.rejects(
        f.apply(preview, {
          current: () => {
            if (!interrupted && !existsSync(f.path)) {
              interrupted = true
              return false
            }
            return true
          },
        }),
        /authority/,
      )
      assert.equal(interrupted, true)
      const checkpoint = await f.inspect()
      assert.equal('phase' in checkpoint && checkpoint.phase, 'quarantining')
      const work = join(f.root, '.views/.maintenance', checkpoint.target!)
      const path = f.path.slice(f.root.length + 1)
      assert.deepEqual(readFileSync(join(work, 'snapshot', path)), f.original.get(path))
      assert.deepEqual(readFileSync(join(work, 'quarantine', path)), f.original.get(path))
      await offlineMaintenance(f.engine, f.context, {
        action: 'offline-resume',
        target: checkpoint.target,
        revision: checkpoint.revision,
        offline: offlineAssurance,
      })
      assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
    } finally {
      await f.close()
    }
  })
}

test('explicit primary saves stay readable across controllers with an unknown publication and retained lock', async () => {
  const f = await fixture({ assertSameViewFence: true })
  const peer = new MemoryEngineController(f.root)
  const reader = new MemoryEngineController(f.root)
  try {
    const save = async (engine: MemoryEngineController, text: string) => {
      const { view } = await engine.request(
        'create',
        { project: 'fixture', shared: true, retainIfBlocked: true },
        f.context,
      )
      await engine.request('edit', { view, path: 'Core.md', mode: 'append', text }, f.context)
      await engine.request('ready', { view }, f.context)
      await assert.rejects(engine.request('prepare', { view, reviewed: [] }, f.context))
      const receipt = await engine.request(
        'prepare',
        { view, reviewed: [], retainIfBlocked: true },
        f.context,
      )
      assert.deepEqual(receipt, { savedProposal: view, committed: false })
      return view
    }
    const notes = ['Saved from first session.', 'Saved from second session.']
    const ids = await Promise.all([save(f.engine, notes[0]), save(peer, notes[1])])
    assert.notEqual(ids[0], ids[1])
    await peer.close()
    for (const [index, target] of ids.entries()) {
      const input = { target, path: 'Core.md', project: 'fixture' }
      await assert.rejects(reader.request('conflicts', input, { current: () => false }))
      const saved = await reader.request('conflicts', input, f.context)
      assert.ok(String(saved.text).includes(notes[index]))
    }
    const slots = join(f.root, '.views/.engine-v2/overflow-drafts/slots')
    for (let i = 2; i < 31; i++) mkdirSync(join(slots, String(i).padStart(2, '0')), { mode: 0o700 })
    await assert.rejects(
      reader.request('create', { project: 'fixture', shared: true, retainIfBlocked: true }, f.context),
      (error) => memoryFailureCode(error).reason === 'capacity',
    )
    assert.equal(existsSync(join(slots, '31')), false)
    for (const path of [
      'Core.md',
      '.memory.json',
      '.git/index',
      '.lock/owner.json',
      f.path.slice(f.root.length + 1),
    ])
      assert.deepEqual(readFileSync(join(f.root, path)), f.original.get(path), path)
  } finally {
    await peer.close()
    await reader.close()
    await f.close()
  }
})

test('offline adoption archives ALL original bytes, quarantines typed blockers, preserves HEAD/config/history and proposals', {
  skip: !kernelAvailable,
}, async () => {
  const f = await fixture()
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.root }).toString()
    await assert.rejects(
      f.engine.request('create', { project: 'fixture', shared: true }, f.context),
      (err) => {
        assert.equal(memoryFailureCode(err).reason, 'publication-blocked')
        assert.match(publicMemoryError(err).message, /prior publication.*\/mh-memory status/)
        return true
      },
    )
    const stale = `.views/.engine-v2/staging/${randomUUID()}`
    const stalePath = join(f.root, stale)
    mkdirSync(stalePath, { recursive: true, mode: 0o700 })
    const originalStaging = lstatSync(stalePath)
    const unrelated = join(stalePath, 'still-pending')
    writeFileSync(unrelated, 'Unrelated staging evidence', { mode: 0o600 })
    await assert.rejects(f.inspect(), /refuses staging from another operation/)
    assert.equal(readFileSync(unrelated, 'utf8'), 'Unrelated staging evidence')
    assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
    rmSync(unrelated)
    const preview = await f.inspect()
    assert.equal('priorOutcome' in preview && preview.priorOutcome, 'unknown')
    assert.equal('counts' in preview && preview.counts?.journal, 2)
    assert.equal('counts' in preview && preview.counts?.drafts, 1)
    const output = JSON.stringify(preview)
    assert.ok(!output.includes('Preserved core') && !output.includes('Private proposal'))
    const result = await f.apply(preview)
    assert.equal('disposition' in result && result.disposition, 'manually-adopted-prior-outcome-unknown')
    assert.equal(existsSync(join(f.root, '.lock')), false)
    assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
    assert.equal(existsSync(join(f.root, f.orphan)), false)
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.root }).toString(), head)
    const work = join(f.root, '.views/.maintenance', result.target!)
    assert.equal(lstatSync(stalePath).ino, originalStaging.ino)
    assert.deepEqual(readdirSync(stalePath), [])
    assert.deepEqual(readdirSync(join(work, 'snapshot', stale)), [])
    assert.equal(existsSync(join(work, 'quarantine', stale)), false)
    for (const [path, bytes] of f.original) {
      assert.deepEqual(readFileSync(join(work, 'snapshot', path)), bytes, path)
      assert.equal(lstatSync(join(work, 'snapshot', path)).nlink, 1)
    }
    for (const path of ['Core.md', 'index.md', 'config.json', '.memory.json', '.git/index', '.git/config'])
      assert.deepEqual(readFileSync(join(f.root, path)), f.original.get(path), path)
    const draft = join(
      f.root,
      '.views/.engine-v2/drafts',
      `${'operation' in preview ? preview.operation?.view : ''}.json`,
    )
    assert.equal(JSON.parse(readFileSync(draft, 'utf8')).state, 'conflict')
    await assert.rejects(
      f.apply(preview),
      /requires existing typed owner|requires complete typed|missing|existing typed|requires one exact terminal dirty/,
    )
    // Verify a real new publication, not merely clean Git, absent lock or draft admission.
    const { view } = await f.engine.request('create', { project: 'fixture', shared: true }, f.context)
    const line = '- A new preference after explicit recovery.'
    await f.engine.request('edit', { view, path: 'Core.md', mode: 'append', text: line }, f.context)
    await f.engine.request('ready', { view }, f.context)
    const prepared = await f.engine.request('prepare', { view, reviewed: [] }, f.context)
    assert.ok('plan' in prepared)
    const published = await new MemoryPublisher(f.engine).publish(prepared.plan, f.context)
    assert.equal(published.stage, 'reconciled_committed')
    assert.equal(published.lockRetained, false)
    assert.match(
      execFileSync('git', ['show', 'HEAD:Core.md'], { cwd: f.root, encoding: 'utf8' }),
      /new preference/,
    )
  } finally {
    await f.close()
  }
})

test('offline ownerless unknown descendant archives without inferring outcome or rewinding later commits', {
  skip: !kernelAvailable,
}, async () => {
  for (const interrupt of [false, true]) {
    const f = await fixture({ ownerlessUnknownDescendant: true })
    try {
      const empty = `.views/.engine-v2/staging/${randomUUID()}`
      mkdirSync(join(f.root, empty), { recursive: true, mode: 0o700 })
      const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.root, encoding: 'utf8' }).trim()
      const prior = parseOperation(readFileSync(f.path, 'utf8'))
      rmSync(`${f.path}.cas`, { recursive: true })
      const online = await f.engine.request(
        'recover',
        {
          plan: prior.immutable.plan.id,
          digest: prior.immutable.plan.digest,
        },
        f.context,
      )
      assert.equal(online.receipt.stage, 'unknown', 'clean descendant is never online outcome proof')
      mkdirSync(`${f.path}.cas`, { mode: 0o700 })
      f.original.set(f.path.slice(f.root.length + 1), readFileSync(f.path))
      const preview = await f.inspect()
      assert.ok('owner' in preview)
      assert.equal(preview.priorOutcome, 'unknown')
      assert.equal(preview.owner, null)
      assert.deepEqual(
        preview.artifacts.sort(),
        [f.path.slice(f.root.length + 1), `${f.path.slice(f.root.length + 1)}.cas`].sort(),
      )
      let result
      if (interrupt) {
        let stopped = false
        await assert.rejects(
          f.apply(preview, {
            current: () => {
              if (!stopped && !existsSync(f.path)) {
                stopped = true
                return false
              }
              return true
            },
          }),
          /authority/,
        )
        assert.equal(stopped, true)
        const checkpoint = await f.inspect()
        result = await offlineMaintenance(f.engine, f.context, {
          action: 'offline-resume',
          target: checkpoint.target,
          revision: checkpoint.revision,
          offline: offlineAssurance,
        })
      } else result = await f.apply(preview)
      assert.equal('disposition' in result && result.disposition, 'manually-adopted-prior-outcome-unknown')
      const snapshot = join(f.root, '.views/.maintenance', result.target!, 'snapshot')
      for (const [path, bytes] of f.original)
        assert.deepEqual(readFileSync(join(snapshot, path)), bytes, path)
      for (const path of ['Core.md', 'index.md', 'config.json', '.memory.json', '.git/index', '.git/config'])
        assert.deepEqual(readFileSync(join(f.root, path)), f.original.get(path), path)
      assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.root, encoding: 'utf8' }).trim(), head)
      assert.equal(
        readFileSync(join(f.root, 'global/later.md'), 'utf8'),
        '# Legitimate later committed knowledge\n',
      )
      assert.deepEqual(readdirSync(join(f.root, empty)), [])
      assert.deepEqual(readdirSync(join(snapshot, empty)), [])
      assert.equal(existsSync(f.path), false)
      assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
      assert.equal(
        JSON.parse(
          readFileSync(join(f.root, `.views/.engine-v2/drafts/${preview.operation.view}.json`), 'utf8'),
        ).state,
        'conflict',
      )
      const created = await f.engine.request('create', { project: 'fixture', shared: true }, f.context)
      await f.engine.request('cancel', { view: created.view }, f.context)
    } finally {
      await f.close()
    }
  }
})

test('offline ownerless unknown descendant refuses changed authority, ancestry and ambiguous artifacts', {
  skip: !kernelAvailable,
}, async () => {
  for (const kind of [
    'root',
    'proposal',
    'config',
    'dirty',
    'index',
    'same-head',
    'unrelated',
    'extra',
    'lock',
    'staging-file',
    'staging-nonempty',
    'staging-nested',
  ] as const) {
    const f = await fixture({ ownerlessUnknownDescendant: true })
    try {
      const record = parseOperation(readFileSync(f.path, 'utf8'))
      if (kind === 'root') record.immutable.rootIdentity = '0:1'
      if (kind === 'same-head')
        record.immutable.plan.current = execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd: f.root,
          encoding: 'utf8',
        }).trim()
      if (kind === 'unrelated')
        record.immutable.plan.current = execFileSync(
          'git',
          ['commit-tree', 'HEAD^{tree}', '-m', 'Unrelated synthetic root'],
          { cwd: f.root, encoding: 'utf8' },
        ).trim()
      if (kind === 'root' || kind === 'same-head' || kind === 'unrelated') {
        const { digest: _, ...metadata } = record.immutable.plan
        record.immutable.plan.digest = createHash('sha256').update(JSON.stringify(metadata)).digest('hex')
        record.immutableHash = createHash('sha256').update(JSON.stringify(record.immutable)).digest('hex')
        writeFileSync(f.path, `${JSON.stringify(record)}\n`, { mode: 0o600 })
      }
      if (kind === 'proposal')
        writeFileSync(join(f.root, `.views/.engine-v2/drafts/${record.immutable.plan.view}.json`), '{}\n')
      if (kind === 'config') {
        const path = join(f.root, 'config.json')
        const config = JSON.parse(readFileSync(path, 'utf8'))
        writeFileSync(path, JSON.stringify({ ...config, automatic: true }))
      }
      if (kind === 'dirty' || kind === 'index') {
        writeFileSync(join(f.root, 'Core.md'), '# Unrelated dirty state\n')
        if (kind === 'index')
          execFileSync('git', ['update-index', '--assume-unchanged', 'Core.md'], { cwd: f.root })
      }
      if (kind === 'extra') writeFileSync(join(dirname(f.path), `${randomUUID()}.json`), readFileSync(f.path))
      if (kind === 'lock') mkdirSync(join(f.root, '.lock'), { mode: 0o700 })
      if (kind.startsWith('staging-')) {
        const path = join(f.root, '.views/.engine-v2/staging', randomUUID())
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        if (kind === 'staging-file') writeFileSync(path, 'ambiguous', { mode: 0o600 })
        else {
          mkdirSync(path, { mode: 0o700 })
          if (kind === 'staging-nested') mkdirSync(join(path, randomUUID()), { mode: 0o700 })
          else writeFileSync(join(path, 'evidence'), 'ambiguous', { mode: 0o600 })
        }
      }
      await assert.rejects(f.inspect())
      assert.equal(existsSync(f.path), true)
      assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
    } finally {
      await f.close()
    }
  }
})

test('offline retained committed owner plus exact ownerless prepared archives both and resumes', {
  skip: !kernelAvailable,
}, async () => {
  for (const interrupt of [false, true]) {
    const f = await fixture({ retainedCommittedPrepared: true })
    try {
      const prepared = parseOperation(readFileSync(f.path, 'utf8'))
      const terminalPath = `.views/.engine-v2/journal/${f.owner.operation}.json`
      const terminal = parseOperation(readFileSync(join(f.root, terminalPath), 'utf8'))
      const terminalDraft = `.views/.engine-v2/drafts/${terminal.immutable.plan.view}.json`
      const terminalStaging = `.views/.engine-v2/staging/${f.owner.operation}`
      mkdirSync(join(f.root, terminalStaging), { recursive: true, mode: 0o700 })
      const history = structuredClone(terminal)
      history.immutable.plan.id = randomUUID()
      const { digest: _, ...metadata } = history.immutable.plan
      history.immutable.plan.digest = createHash('sha256').update(JSON.stringify(metadata)).digest('hex')
      history.immutableHash = createHash('sha256').update(JSON.stringify(history.immutable)).digest('hex')
      history.owner = null
      const historyPath = `.views/.engine-v2/journal/${history.immutable.plan.id}.json`
      const historyBytes = `${JSON.stringify(history)}\n`
      writeFileSync(join(f.root, historyPath), historyBytes, { mode: 0o600 })
      const preview = await f.inspect()
      assert.ok('operation' in preview && preview.operation)
      assert.equal(preview.priorOutcome, 'retained-committed-prepared')
      assert.equal(preview.operation.id, prepared.immutable.plan.id)
      assert.equal(
        'retainedCommittedOwner' in preview && preview.retainedCommittedOwner?.kind,
        'terminal-lock-owner-with-ownerless-prepared',
      )
      let result
      if (interrupt) {
        let stopped = false
        await assert.rejects(
          f.apply(preview, {
            current: () => {
              if (!stopped && !existsSync(f.path)) {
                stopped = true
                return false
              }
              return true
            },
          }),
          /authority/,
        )
        assert.equal(stopped, true)
        const checkpoint = await f.inspect()
        result = await offlineMaintenance(f.engine, f.context, {
          action: 'offline-resume',
          target: checkpoint.target,
          revision: checkpoint.revision,
          offline: offlineAssurance,
        })
      } else result = await f.apply(preview)
      assert.equal(
        'disposition' in result && result.disposition,
        'manually-retired-retained-committed-prepared',
      )
      const work = join(f.root, '.views/.maintenance', result.target!)
      for (const [path, bytes] of f.original)
        assert.deepEqual(readFileSync(join(work, 'snapshot', path)), bytes, path)
      assert.deepEqual(readFileSync(join(f.root, terminalDraft)), f.original.get(terminalDraft))
      for (const folder of ['snapshot', 'quarantine']) {
        const archivedStaging = join(work, folder, terminalStaging)
        assert.equal(lstatSync(archivedStaging).isDirectory(), true)
        assert.deepEqual(readdirSync(archivedStaging), [])
      }
      assert.equal(existsSync(join(f.root, terminalStaging)), false)
      assert.equal(readFileSync(join(f.root, historyPath), 'utf8'), historyBytes)
      assert.equal(existsSync(join(work, 'quarantine', historyPath)), false)
      for (const path of [
        terminalPath,
        `.views/.engine-v2/journal/${prepared.immutable.plan.id}.json`,
        '.lock/owner.json',
      ])
        assert.deepEqual(readFileSync(join(work, 'quarantine', path)), f.original.get(path))
      assert.equal(existsSync(join(f.root, '.lock')), false)
      assert.equal(existsSync(f.path), false)
      const proposal = `.views/.engine-v2/drafts/${prepared.immutable.plan.view}.json`
      assert.equal(JSON.parse(readFileSync(join(f.root, proposal), 'utf8')).state, 'conflict')
      for (const path of ['Core.md', 'index.md', 'config.json', '.memory.json', '.git/index'])
        assert.deepEqual(readFileSync(join(f.root, path)), f.original.get(path), path)
    } finally {
      await f.close()
    }
  }
})

test('offline retained committed plus prepared refuses changed sequence owner proposal and unresolved evidence', {
  skip: !kernelAvailable,
}, async () => {
  for (const variant of [
    'sequence',
    'owner',
    'proposal',
    'additional',
    'head',
    'device',
    'cas',
    'staging',
    'nonempty-owner-staging',
  ] as const) {
    const f = await fixture({ retainedCommittedPrepared: true })
    try {
      const record = parseOperation(readFileSync(f.path, 'utf8'))
      if (variant === 'sequence') record.sequence = 1
      if (variant === 'owner') record.owner = f.owner
      if (variant === 'head') record.immutable.plan.current = 'a'.repeat(40)
      if (variant === 'device') record.immutable.rootIdentity = '999:999'
      if (variant === 'head' || variant === 'device') {
        const { digest: _, ...metadata } = record.immutable.plan
        record.immutable.plan.digest = createHash('sha256').update(JSON.stringify(metadata)).digest('hex')
        record.immutableHash = createHash('sha256').update(JSON.stringify(record.immutable)).digest('hex')
      }
      writeFileSync(f.path, `${JSON.stringify(record)}\n`, { mode: 0o600 })
      if (variant === 'proposal') {
        const path = join(f.root, '.views/.engine-v2/drafts', `${record.immutable.plan.view}.json`)
        const proposal = JSON.parse(readFileSync(path, 'utf8'))
        writeFileSync(path, `${JSON.stringify({ ...proposal, state: 'cancelled' })}\n`, { mode: 0o600 })
      }
      if (variant === 'additional') {
        record.immutable.plan.id = randomUUID()
        const { digest: _, ...metadata } = record.immutable.plan
        record.immutable.plan.digest = createHash('sha256').update(JSON.stringify(metadata)).digest('hex')
        record.immutableHash = createHash('sha256').update(JSON.stringify(record.immutable)).digest('hex')
        writeFileSync(
          join(f.root, '.views/.engine-v2/journal', `${record.immutable.plan.id}.json`),
          `${JSON.stringify(record)}\n`,
          { mode: 0o600 },
        )
      }
      if (variant === 'cas')
        mkdirSync(join(f.root, '.views/.engine-v2/journal', `${randomUUID()}.json.cas`), { mode: 0o700 })
      if (variant === 'staging' || variant === 'nonempty-owner-staging') {
        const folder = join(
          f.root,
          '.views/.engine-v2/staging',
          variant === 'staging' ? record.immutable.plan.id : f.owner.operation,
        )
        mkdirSync(folder, { recursive: true, mode: 0o700 })
        writeFileSync(join(folder, 'unsafe'), 'evidence', { mode: 0o600 })
      }
      const journalBytes = readFileSync(f.path)
      const lockBytes = readFileSync(join(f.root, '.lock/owner.json'))
      await assert.rejects(f.inspect(), (error: unknown) => error instanceof Error, variant)
      assert.deepEqual(readFileSync(f.path), journalBytes)
      assert.deepEqual(readFileSync(join(f.root, '.lock/owner.json')), lockBytes)
      assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
    } finally {
      await f.close()
    }
  }
})

test('offline standalone retained committed owner archives without an unknown or proposal rewrite', {
  skip: !kernelAvailable,
}, async () => {
  for (const state of ['ready', 'committed'] as const) {
    for (const interrupt of [false, true]) {
      const f = await fixture({ standaloneCommittedOwner: state })
      try {
        const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.root, encoding: 'utf8' }).trim()
        const terminal = parseOperation(readFileSync(f.path, 'utf8'))
        // Terminal-only history is not a blocker or a target for relocation. Include
        // historical committed and current-head ownerless dirty receipts, as persisted by reconcile.
        const history = new Map<string, Buffer>()
        for (const stage of ['reconciled_committed', 'not_committed_dirty', 'not_committed_dirty'] as const) {
          const record = structuredClone(terminal)
          record.immutable.plan.id = randomUUID()
          if (stage === 'not_committed_dirty') record.immutable.plan.current = head
          const { digest: _, ...metadata } = record.immutable.plan
          record.immutable.plan.digest = createHash('sha256').update(JSON.stringify(metadata)).digest('hex')
          record.immutableHash = createHash('sha256').update(JSON.stringify(record.immutable)).digest('hex')
          record.owner = null
          record.receipt = { stage, observedCommit: head }
          const path = `.views/.engine-v2/journal/${record.immutable.plan.id}.json`
          const bytes = Buffer.from(`${JSON.stringify(record)}\n`)
          parseOperation(bytes.toString())
          writeFileSync(join(f.root, path), bytes, { mode: 0o600 })
          history.set(path, bytes)
        }
        const preview = await f.inspect()
        assert.ok('operation' in preview && preview.operation)
        assert.equal(preview.priorOutcome, 'retained-committed')
        assert.equal(preview.operation.id, f.owner.operation)
        assert.equal(
          preview.owner?.directory,
          `${lstatSync(join(f.root, '.lock')).dev}:${lstatSync(join(f.root, '.lock')).ino}`,
        )
        assert.equal(preview.remainingJournal, history.size)
        const draftPath = `.views/.engine-v2/drafts/${preview.operation.view}.json`
        const proposal = readFileSync(join(f.root, draftPath))
        let interrupted = false
        let result
        if (interrupt) {
          await assert.rejects(
            f.apply(preview, {
              current: () => {
                if (!interrupted && !existsSync(f.path)) {
                  interrupted = true
                  return false
                }
                return true
              },
            }),
            /authority/,
          )
          assert.equal(interrupted, true)
          assert.deepEqual(readFileSync(join(f.root, draftPath)), proposal)
          const checkpoint = await f.inspect()
          assert.equal('phase' in checkpoint && checkpoint.phase, 'quarantining')
          result = await offlineMaintenance(f.engine, f.context, {
            action: 'offline-resume',
            target: checkpoint.target,
            revision: checkpoint.revision,
            offline: offlineAssurance,
          })
        } else result = await f.apply(preview)
        assert.equal('disposition' in result && result.disposition, 'manually-retired-retained-committed')
        const work = join(f.root, '.views/.maintenance', result.target!)
        for (const [path, bytes] of f.original)
          assert.deepEqual(readFileSync(join(work, 'snapshot', path)), bytes, path)
        for (const [path, bytes] of history) {
          assert.deepEqual(readFileSync(join(f.root, path)), bytes, path)
          assert.deepEqual(readFileSync(join(work, 'snapshot', path)), bytes, path)
          assert.equal(existsSync(join(work, 'quarantine', path)), false)
        }
        for (const path of [
          'Core.md',
          'index.md',
          'global/history.md',
          'config.json',
          '.memory.json',
          '.git/index',
          '.git/config',
        ])
          assert.deepEqual(readFileSync(join(f.root, path)), f.original.get(path), path)
        assert.deepEqual(readFileSync(join(f.root, draftPath)), proposal)
        assert.equal(JSON.parse(proposal.toString()).state, state)
        assert.equal(
          execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.root, encoding: 'utf8' }).trim(),
          head,
        )
        assert.equal(existsSync(join(f.root, '.lock')), false)
        assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
        assert.equal(existsSync(f.path), false)
        assert.deepEqual(
          readFileSync(join(work, 'quarantine', '.views/.engine-v2/journal', `${f.owner.operation}.json`)),
          f.original.get(`.views/.engine-v2/journal/${f.owner.operation}.json`),
        )
        await assert.rejects(
          offlineMaintenance(f.engine, f.context, {
            action: 'offline-resume',
            target: result.target,
            revision: preview.revision,
            offline: offlineAssurance,
          }),
          /no replay/,
        )
      } finally {
        await f.close()
      }
    }
  }
})

for (const evidence of ['ready', 'head-observed'] as const)
  test(`offline standalone ${evidence} lock recovery permits the next publication`, {
    skip: !kernelAvailable,
  }, async () => {
    const f = await fixture({ standaloneCommittedOwner: evidence })
    try {
      const preview = await f.inspect()
      assert.ok('operation' in preview && preview.operation)
      assert.equal(preview.priorOutcome, 'retained-committed')
      assert.equal(preview.remainingJournal, 0)
      assert.equal(
        preview.retainedCommittedOwner?.kind,
        evidence === 'head-observed' ? 'head-observed-lock-owner' : 'terminal-lock-owner',
      )
      const retained = readFileSync(f.path)
      const applied = await f.apply(preview)
      assert.deepEqual(
        readFileSync(
          join(
            f.root,
            '.views/.maintenance',
            applied.target!,
            'quarantine',
            '.views/.engine-v2/journal',
            `${f.owner.operation}.json`,
          ),
        ),
        retained,
      )
      assert.deepEqual(readdirSync(join(f.root, '.views/.engine-v2/journal')), [])
      await f.engine.close()
      const reopened = new MemoryEngineController(f.root)
      try {
        const { view } = await reopened.request('create', { project: 'fixture', shared: true }, f.context)
        const text = '# Fixture\nNew synthetic publication after offline retirement.\n'
        await reopened.request(
          'edit',
          {
            view,
            path: 'Core.md',
            expectedHash: createHash('sha256')
              .update(readFileSync(join(f.root, 'Core.md')))
              .digest('hex'),
            text,
            sources: [],
          },
          f.context,
        )
        await reopened.request('ready', { view }, f.context)
        const prepared = await reopened.request('prepare', { view, reviewed: [] }, f.context)
        assert.ok('plan' in prepared)
        const publication = await new MemoryPublisher(reopened, {
          ...engineEnvironment(),
          GIT_AUTHOR_NAME: 'Fixture',
          GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
          GIT_COMMITTER_NAME: 'Fixture',
          GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
        }).publish(prepared.plan, f.context)
        assert.equal(publication.stage, 'reconciled_committed')
        assert.equal(publication.commitStarted, true)
        assert.equal(publication.lockRetained, false)
        const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.root, encoding: 'utf8' }).trim()
        assert.notEqual(head, preview.head)
        assert.equal(publication.observedCommit, head)
        assert.equal(readFileSync(join(f.root, 'Core.md'), 'utf8'), text)
        assert.equal(existsSync(join(f.root, '.lock')), false)
      } finally {
        await reopened.close()
      }
    } finally {
      await f.close()
    }
  })

test('offline head-observed lock remains retained when HEAD is not the operation commit', async () => {
  const f = await fixture({ standaloneCommittedOwner: 'head-observed' })
  try {
    const before = readFileSync(f.path)
    execFileSync('git', ['commit', '--allow-empty', '-m', 'Unrelated later HEAD'], { cwd: f.root })
    await assert.rejects(f.inspect(), /Offline retained terminal commit does not match/)
    assert.deepEqual(readFileSync(f.path), before)
    assert.equal(existsSync(join(f.root, '.lock')), true)
    assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
  } finally {
    await f.close()
  }
})

test('offline standalone retained committed classifier refuses drift, unresolved history and unrelated artifacts', {
  skip: !kernelAvailable,
}, async () => {
  for (const kind of [
    'device',
    'inode',
    'commit',
    'tree',
    'ledger',
    'config',
    'hidden-by-index',
    'unresolved',
    'cas',
    'staging-file',
    'staging-nested',
    'staging-nonempty',
  ] as const) {
    const f = await fixture({ standaloneCommittedOwner: 'committed' })
    try {
      const record = parseOperation(readFileSync(f.path, 'utf8'))
      if (kind === 'device') {
        const root = lstatSync(f.root)
        const lock = lstatSync(join(f.root, '.lock'))
        record.immutable.rootIdentity = `${root.dev + 1000}:${root.ino}`
        record.owner!.directory = `${lock.dev + 1000}:${lock.ino}`
        writeFileSync(join(f.root, '.lock/owner.json'), JSON.stringify(record.owner))
      }
      if (kind === 'inode') record.immutable.rootIdentity = `${lstatSync(f.root).dev}:1`
      if (kind === 'commit') record.receipt.observedCommit = record.immutable.plan.current
      if (kind === 'tree')
        record.immutable.tree = record.immutable.tree.filter((line) => !line.endsWith('\tCore.md'))
      if (kind === 'ledger') {
        record.immutable.ledger.reviewed.push('synthetic-extra')
        record.immutable.ledgerText = `${JSON.stringify(record.immutable.ledger)}\n`
      }
      if (kind === 'config') {
        const path = join(f.root, 'config.json')
        const config = JSON.parse(readFileSync(path, 'utf8'))
        writeFileSync(path, `${JSON.stringify({ ...config, automatic: !config.automatic })}\n`)
      }
      if (kind === 'hidden-by-index') {
        execFileSync('git', ['update-index', '--assume-unchanged', '--', 'Core.md'], { cwd: f.root })
        writeFileSync(join(f.root, 'Core.md'), '# Hidden changed committed bytes\n')
      }
      if (kind === 'unresolved') {
        record.immutable.plan.id = randomUUID()
        record.owner = null
        record.receipt = { stage: 'prepared' }
        const { digest: _, ...metadata } = record.immutable.plan
        record.immutable.plan.digest = createHash('sha256').update(JSON.stringify(metadata)).digest('hex')
      }
      if (kind === 'cas') mkdirSync(join(dirname(f.path), `${randomUUID()}.json.cas`), { mode: 0o700 })
      if (kind.startsWith('staging-')) {
        const path = join(f.root, '.views/.engine-v2/staging', randomUUID())
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        if (kind === 'staging-file') writeFileSync(path, 'Unrelated staging', { mode: 0o600 })
        else {
          mkdirSync(path, { mode: 0o700 })
          if (kind === 'staging-nested') mkdirSync(join(path, 'nested'), { mode: 0o700 })
          else writeFileSync(join(path, 'body'), 'Unrelated staging', { mode: 0o600 })
        }
      }
      record.immutableHash = createHash('sha256').update(JSON.stringify(record.immutable)).digest('hex')
      const path = join(dirname(f.path), `${record.immutable.plan.id}.json`)
      parseOperation(JSON.stringify(record))
      writeFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 })
      const before = readFileSync(path)
      await assert.rejects(f.inspect(), /Offline/)
      assert.deepEqual(readFileSync(path), before, kind)
      assert.equal(existsSync(join(f.root, '.lock')), true, kind)
      assert.equal(existsSync(join(f.root, maintenanceMarker)), false, kind)
    } finally {
      await f.close()
    }
  }
})

test('offline standalone retained committed exact apply refuses changed owner, record, fingerprint or committed tree', {
  skip: !kernelAvailable,
}, async () => {
  for (const kind of ['owner', 'record', 'fingerprint', 'committed-tree'] as const) {
    const f = await fixture({ standaloneCommittedOwner: 'ready' })
    try {
      const preview = await f.inspect()
      if (kind === 'owner')
        writeFileSync(join(f.root, '.lock/owner.json'), JSON.stringify({ ...f.owner, nonce: randomUUID() }))
      if (kind === 'record') {
        const record = parseOperation(readFileSync(f.path, 'utf8'))
        record.receipt.detail = 'Changed terminal evidence'
        writeFileSync(f.path, `${JSON.stringify(record)}\n`)
      }
      if (kind === 'fingerprint')
        writeFileSync(join(f.root, '.git/config'), `${readFileSync(join(f.root, '.git/config'), 'utf8')}\n`)
      if (kind === 'committed-tree') {
        writeFileSync(join(f.root, 'Core.md'), '# Later committed tree\n')
        execFileSync('git', ['add', '--', 'Core.md'], { cwd: f.root })
        execFileSync('git', ['commit', '-m', 'Synthetic later commit'], { cwd: f.root, stdio: 'ignore' })
      }
      await assert.rejects(f.apply(preview), /Offline|Exact reviewed/)
      assert.equal(existsSync(join(f.root, '.lock')), true)
      assert.equal(existsSync(f.path), true)
      assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
    } finally {
      await f.close()
    }
  }
})

test('offline standalone retained committed resume refuses changed proposal or archive', {
  skip: !kernelAvailable,
}, async () => {
  for (const kind of ['proposal', 'archive'] as const) {
    const f = await fixture({ standaloneCommittedOwner: 'committed' })
    try {
      const preview = await f.inspect()
      assert.ok('operation' in preview && preview.operation)
      let interrupted = false
      await assert.rejects(
        f.apply(preview, {
          current: () => {
            if (!interrupted && !existsSync(f.path)) {
              interrupted = true
              return false
            }
            return true
          },
        }),
        /authority/,
      )
      assert.equal(interrupted, true)
      const marker = JSON.parse(readFileSync(join(f.root, maintenanceMarker), 'utf8'))
      const work = join(f.root, '.views/.maintenance', marker.id)
      const path =
        kind === 'proposal'
          ? join(f.root, '.views/.engine-v2/drafts', `${preview.operation.view}.json`)
          : join(work, 'snapshot', 'Core.md')
      writeFileSync(path, `${readFileSync(path, 'utf8')}\n`)
      const before = readFileSync(path)
      const checkpoint = await f.inspect()
      await assert.rejects(
        offlineMaintenance(f.engine, f.context, {
          action: 'offline-resume',
          target: checkpoint.target,
          revision: checkpoint.revision,
          offline: offlineAssurance,
        }),
        /Offline|Archive/,
      )
      assert.deepEqual(readFileSync(path), before)
      assert.equal(existsSync(join(f.root, maintenanceMarker)), true)
      assert.equal(existsSync(join(work, 'snapshot')), true)
      assert.equal(existsSync(join(work, 'quarantine', '.lock')), true)
    } finally {
      await f.close()
    }
  }
})

test('offline retained terminal owner plus ownerless unknown with device-only drift archives both and resumes exactly', {
  skip: !kernelAvailable,
}, async () => {
  for (const interrupt of [false, true]) {
    const f = await fixture({ retainedCommittedOwner: true })
    try {
      const emptyStaging = `.views/.engine-v2/staging/${randomUUID()}`
      mkdirSync(join(f.root, emptyStaging), { recursive: true, mode: 0o700 })
      const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.root, encoding: 'utf8' }).trim()
      const preview = await f.inspect()
      assert.ok('retainedCommittedOwner' in preview && preview.retainedCommittedOwner)
      assert.equal(preview.priorOutcome, 'unknown')
      assert.notEqual(preview.operation.id, preview.owner?.operation)
      assert.equal(preview.retainedCommittedOwner.operation.id, f.owner.operation)
      assert.equal(preview.retainedCommittedOwner.rootIdentity.split(':')[1], String(lstatSync(f.root).ino))
      assert.notEqual(preview.retainedCommittedOwner.rootIdentity, preview.rootIdentity)
      assert.equal(preview.counts.journal, 3) // two records plus target's empty CAS
      assert.equal(preview.remainingJournal, 0)
      const terminalPath = join(f.root, '.views/.engine-v2/journal', `${f.owner.operation}.json`)
      let interrupted = false
      let result
      if (interrupt) {
        await assert.rejects(
          f.apply(preview, {
            current: () => {
              if (!interrupted && !existsSync(terminalPath)) {
                interrupted = true
                return false
              }
              return true
            },
          }),
          /authority/,
        )
        assert.equal(interrupted, true)
        const checkpoint = await f.inspect()
        assert.equal('phase' in checkpoint && checkpoint.phase, 'quarantining')
        result = await offlineMaintenance(f.engine, f.context, {
          action: 'offline-resume',
          target: checkpoint.target,
          revision: checkpoint.revision,
          offline: offlineAssurance,
        })
      } else result = await f.apply(preview)
      assert.equal('disposition' in result && result.disposition, 'manually-adopted-prior-outcome-unknown')
      const work = join(f.root, '.views/.maintenance', result.target!)
      for (const path of [join(f.root, emptyStaging), join(work, 'snapshot', emptyStaging)]) {
        assert.equal(lstatSync(path).isDirectory(), true)
        assert.deepEqual(readdirSync(path), [])
      }
      for (const [path, bytes] of f.original)
        assert.deepEqual(readFileSync(join(work, 'snapshot', path)), bytes, path)
      for (const path of ['Core.md', 'index.md', 'config.json', '.memory.json', '.git/index', '.git/config'])
        assert.deepEqual(readFileSync(join(f.root, path)), f.original.get(path), path)
      assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.root, encoding: 'utf8' }).trim(), head)
      assert.equal(existsSync(join(f.root, '.lock')), false)
      assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
      assert.deepEqual(readdirSync(join(f.root, '.views/.engine-v2/journal')), [])
      assert.equal(
        JSON.parse(
          readFileSync(join(f.root, `.views/.engine-v2/drafts/${preview.operation.view}.json`), 'utf8'),
        ).state,
        'conflict',
      )
      // Reopen an ordinary controller: recovery has not granted online identity exceptions.
      await f.engine.close()
      const reopened = new MemoryEngineController(f.root)
      try {
        const created = await reopened.request('create', { project: 'fixture', shared: true }, f.context)
        await reopened.request('cancel', { view: created.view }, f.context)
      } finally {
        await reopened.close()
      }
    } finally {
      await f.close()
    }
  }
})

test('offline retained terminal classifier refuses non-device drift, inconsistent evidence and dirty work', {
  skip: !kernelAvailable,
}, async () => {
  for (const kind of [
    'inode',
    'path',
    'device-map',
    'commit',
    'tree',
    'ledger',
    'extra',
    'dirty',
    'staging',
  ] as const) {
    const f = await fixture({ retainedCommittedOwner: true })
    try {
      const terminalPath = join(f.root, '.views/.engine-v2/journal', `${f.owner.operation}.json`)
      const record = parseOperation(
        readFileSync(kind === 'inode' || kind === 'path' ? f.path : terminalPath, 'utf8'),
      )
      if (kind === 'inode') record.immutable.rootIdentity = `${lstatSync(f.root).dev + 1000}:1`
      if (kind === 'path') record.immutable.root = f.directory
      if (kind === 'device-map') record.owner!.directory = `1:${lstatSync(join(f.root, '.lock')).ino}`
      if (kind === 'commit') record.receipt.observedCommit = record.immutable.plan.current
      if (kind === 'tree')
        record.immutable.tree = record.immutable.tree.filter((line) => !line.endsWith('\tCore.md'))
      if (kind === 'ledger') {
        record.immutable.ledger.reviewed.push('synthetic-extra')
        record.immutable.ledgerText = `${JSON.stringify(record.immutable.ledger)}\n`
      }
      if (kind === 'extra') {
        const extra = parseOperation(readFileSync(f.path, 'utf8'))
        extra.immutable.plan.id = randomUUID()
        const { digest: _, ...metadata } = extra.immutable.plan
        extra.immutable.plan.digest = createHash('sha256').update(JSON.stringify(metadata)).digest('hex')
        extra.immutableHash = createHash('sha256').update(JSON.stringify(extra.immutable)).digest('hex')
        writeFileSync(join(dirname(f.path), `${extra.immutable.plan.id}.json`), JSON.stringify(extra), {
          mode: 0o600,
        })
      } else if (kind === 'dirty')
        writeFileSync(join(f.root, 'Core.md'), '# Private proposal\nNot activated.\n')
      else if (kind === 'staging') {
        const path = join(f.root, '.views/.engine-v2/staging', randomUUID())
        mkdirSync(path, { recursive: true, mode: 0o700 })
        writeFileSync(join(path, 'unrelated'), 'Unknown staging must remain untouched', { mode: 0o600 })
      } else {
        record.immutableHash = createHash('sha256').update(JSON.stringify(record.immutable)).digest('hex')
        writeFileSync(kind === 'inode' || kind === 'path' ? f.path : terminalPath, JSON.stringify(record), {
          mode: 0o600,
        })
      }
      await assert.rejects(f.inspect(), /Offline/)
      assert.equal(existsSync(join(f.root, '.lock')), true)
      assert.equal(existsSync(f.path), true)
      assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
    } finally {
      await f.close()
    }
  }
})

test('offline retained terminal exact apply refuses changed lock, record or full-byte fingerprint', {
  skip: !kernelAvailable,
}, async () => {
  for (const kind of ['lock', 'record', 'fingerprint']) {
    const f = await fixture({ retainedCommittedOwner: true })
    try {
      const preview = await f.inspect()
      if (kind === 'lock')
        writeFileSync(join(f.root, '.lock/owner.json'), JSON.stringify({ ...f.owner, nonce: randomUUID() }))
      if (kind === 'record') {
        const record = parseOperation(readFileSync(f.path, 'utf8'))
        record.receipt.detail = 'Changed evidence'
        writeFileSync(f.path, JSON.stringify(record))
      }
      if (kind === 'fingerprint')
        writeFileSync(join(f.root, '.git/config'), `${readFileSync(join(f.root, '.git/config'), 'utf8')}\n`)
      await assert.rejects(f.apply(preview), /Offline|Exact reviewed/)
      assert.equal(existsSync(join(f.root, '.lock')), true)
      assert.equal(existsSync(f.path), true)
      assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
    } finally {
      await f.close()
    }
  }
})

test('offline overflow adoption resolves actual reserved proposal, archives all evidence and resumes without freeing slots', {
  skip: !kernelAvailable,
}, async () => {
  const f = await fixture({ partialMutation: true, overflow: true })
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.root }).toString()
    const preview = await f.inspect()
    assert.equal('adoptionAvailable' in preview && preview.adoptionAvailable, true)
    const view = 'operation' in preview ? preview.operation!.view : ''
    const draft = `.views/.engine-v2/overflow-drafts/${view}.json`
    const slots = join(f.root, '.views/.engine-v2/overflow-drafts/slots')
    const slotOwner = readFileSync(join(slots, '00/owner'))
    let interrupted = false
    await assert.rejects(
      f.apply(preview, {
        current(targets) {
          if (!interrupted && targets.physical.some((path) => path.endsWith('/quarantine/.lock'))) {
            const marker = JSON.parse(readFileSync(join(f.root, maintenanceMarker), 'utf8'))
            const state = JSON.parse(
              readFileSync(join(f.root, '.views/.maintenance', marker.id, 'state.json'), 'utf8'),
            )
            if (state.phase === 'quarantining') {
              interrupted = true
              return false
            }
          }
          return true
        },
      }),
      /authority/,
    )
    assert.equal(interrupted, true)
    assert.equal(existsSync(join(f.root, '.lock')), true)
    const checkpoint = await f.inspect()
    assert.equal('phase' in checkpoint && checkpoint.phase, 'quarantining')
    const result = await offlineMaintenance(f.engine, f.context, {
      action: 'offline-resume',
      target: checkpoint.target,
      revision: checkpoint.revision,
      offline: offlineAssurance,
    })
    assert.equal('disposition' in result && result.disposition, 'manually-adopted-prior-outcome-unknown')
    const work = join(f.root, '.views/.maintenance', result.target!)
    for (const [path, bytes] of f.original)
      assert.deepEqual(readFileSync(join(work, 'snapshot', path)), bytes, path)
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.root }).toString(), head)
    assert.equal(JSON.parse(readFileSync(join(f.root, draft), 'utf8')).state, 'conflict')
    assert.equal(readdirSync(slots).length, 1)
    assert.deepEqual(readFileSync(join(slots, '00/owner')), slotOwner)
    assert.equal(readdirSync(join(f.root, '.views/.engine-v2/drafts')).length, 64)
    assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
    assert.equal(existsSync(join(f.root, '.lock')), false)
    assert.equal(execFileSync('git', ['status', '--porcelain=v1', '-z'], { cwd: f.root }).length, 0)
    const created = await f.engine.request('create', { project: 'fixture', shared: true }, f.context)
    assert.ok(existsSync(join(f.root, '.views/.engine-v2/overflow-drafts', `${created.view}.json`)))
    assert.equal(readdirSync(slots).length, 2)
  } finally {
    await f.close()
  }
})

test('offline overflow inspection refuses duplicate, unreserved, changed-hash, root-binding and authority evidence', {
  skip: !kernelAvailable,
}, async () => {
  for (const scenario of ['duplicate', 'unreserved', 'proposal-hash', 'root', 'authority']) {
    const f = await fixture({ overflow: true })
    try {
      const record = parseOperation(readFileSync(f.path, 'utf8'))
      const view = record.immutable.plan.view
      const proposal = join(f.root, '.views/.engine-v2/overflow-drafts', `${view}.json`)
      if (scenario === 'duplicate')
        writeFileSync(join(f.root, '.views/.engine-v2/drafts', `${view}.json`), readFileSync(proposal), {
          mode: 0o600,
        })
      if (scenario === 'unreserved') rmSync(join(f.root, '.views/.engine-v2/overflow-drafts/slots/00/owner'))
      if (scenario === 'proposal-hash')
        writeFileSync(proposal, `${readFileSync(proposal, 'utf8')}\n`, { mode: 0o600 })
      if (scenario === 'root') {
        record.immutable.root = f.directory
        record.immutableHash = createHash('sha256').update(JSON.stringify(record.immutable)).digest('hex')
        writeFileSync(f.path, `${JSON.stringify(record)}\n`, { mode: 0o600 })
      }
      const selected =
        scenario === 'authority'
          ? {
              current: (targets: { physical: string[] }) =>
                !targets.physical.some((path) => path.endsWith('/slots/00/owner')),
            }
          : f.context
      await assert.rejects(offlineMaintenance(f.engine, selected, { action: 'offline-inspect' }))
      assert.equal(existsSync(join(f.root, '.lock')), true, scenario)
      assert.equal(existsSync(f.path), true, scenario)
      assert.equal(existsSync(proposal), true, scenario)
      assert.equal(existsSync(join(f.root, maintenanceMarker)), false, scenario)
    } finally {
      await f.close()
    }
  }
})

test('offline overflow terminal-dirty recovery and exhausted-slot HOLD retain typed evidence', {
  skip: !kernelAvailable,
}, async () => {
  for (const exhausted of [false, true]) {
    const f = await fixture({ terminalDirty: true, overflow: true })
    try {
      const slots = join(f.root, '.views/.engine-v2/overflow-drafts/slots')
      if (exhausted)
        for (let index = 1; index < 32; index++)
          mkdirSync(join(slots, String(index).padStart(2, '0')), { mode: 0o700 })
      const preview = await f.inspect()
      assert.equal('priorOutcome' in preview && preview.priorOutcome, 'not_committed_dirty')
      assert.equal('adoptionAvailable' in preview && preview.adoptionAvailable, !exhausted)
      if (exhausted) {
        await assert.rejects(f.apply(preview), /capacity/)
        assert.equal(existsSync(f.path), true)
        assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
        assert.equal(readdirSync(slots).length, 32)
      } else {
        const result = await f.apply(preview)
        assert.equal('disposition' in result && result.disposition, 'manually-recovered-not-committed-dirty')
        assert.equal(existsSync(f.path), false)
        assert.equal(readdirSync(slots).length, 1)
        assert.equal(execFileSync('git', ['status', '--porcelain=v1', '-z'], { cwd: f.root }).length, 0)
      }
    } finally {
      await f.close()
    }
  }
})

test('offline adoption archives and restores exact interrupted operation worktree and staging only', {
  skip: !kernelAvailable,
}, async () => {
  const f = await fixture({ partialMutation: true })
  try {
    const committedCore = execFileSync('git', ['show', 'HEAD:Core.md'], { cwd: f.root })
    const committedHistory = execFileSync('git', ['show', 'HEAD:global/history.md'], { cwd: f.root })
    const preview = await f.inspect()
    assert.equal('counts' in preview && preview.counts?.staging, 1)
    const result = await f.apply(preview)
    assert.deepEqual(readFileSync(join(f.root, 'Core.md')), committedCore)
    assert.equal(lstatSync(join(f.root, 'Core.md')).mode & 0o777, 0o600)
    assert.deepEqual(readFileSync(join(f.root, 'global/history.md')), committedHistory)
    assert.equal(lstatSync(join(f.root, 'global/history.md')).mode & 0o777, 0o600)
    assert.equal(execFileSync('git', ['status', '--porcelain=v1', '-z'], { cwd: f.root }).length, 0)
    assert.equal(existsSync(join(f.root, '.views/.engine-v2/staging', f.owner.operation)), false)
    assert.equal(
      existsSync(
        join(
          f.root,
          '.views/.maintenance',
          result.target!,
          'quarantine/.views/.engine-v2/staging',
          f.owner.operation,
        ),
      ),
      true,
    )
    assert.equal(
      readFileSync(join(f.root, '.views/.maintenance', result.target!, 'snapshot/Core.md'), 'utf8'),
      '# Private proposal\nNot activated.\n',
    )
  } finally {
    await f.close()
  }
})

test('offline recovery archives and restores a terminal dirty operation after its lock was released', {
  skip: !kernelAvailable,
}, async () => {
  const f = await fixture({ terminalDirty: true })
  try {
    const committedCore = execFileSync('git', ['show', 'HEAD:Core.md'], { cwd: f.root })
    const committedHistory = execFileSync('git', ['show', 'HEAD:global/history.md'], { cwd: f.root })
    const preview = await f.inspect()
    assert.equal('priorOutcome' in preview && preview.priorOutcome, 'not_committed_dirty')
    assert.equal('artifacts' in preview && preview.artifacts?.includes('.lock'), false)
    const result = await f.apply(preview)
    assert.equal('disposition' in result && result.disposition, 'manually-recovered-not-committed-dirty')
    assert.deepEqual(readFileSync(join(f.root, 'Core.md')), committedCore)
    assert.equal(lstatSync(join(f.root, 'Core.md')).mode & 0o777, 0o600)
    assert.deepEqual(readFileSync(join(f.root, 'global/history.md')), committedHistory)
    assert.equal(lstatSync(join(f.root, 'global/history.md')).mode & 0o777, 0o600)
    assert.equal(execFileSync('git', ['status', '--porcelain=v1', '-z'], { cwd: f.root }).length, 0)
    assert.equal(existsSync(f.path), false)
  } finally {
    await f.close()
  }
})

test('reviewed resume repairs tracked privacy after interruption between Git restore and chmod', {
  skip: !kernelAvailable,
}, async () => {
  const f = await fixture({ partialMutation: true })
  try {
    let stopped = false
    const committedCore = execFileSync('git', ['show', 'HEAD:Core.md'], { cwd: f.root })
    const interrupted: OperationContext = {
      current(targets) {
        const core = join(f.root, 'Core.md')
        if (
          !stopped &&
          existsSync(join(f.root, maintenanceMarker)) &&
          targets.physical.includes(core) &&
          readFileSync(core).equals(committedCore) &&
          (lstatSync(core).mode & 0o777) !== 0o600
        ) {
          stopped = true
          return false
        }
        return true
      },
    }
    const preview = await f.inspect()
    // Exercise Git's 0644 intermediate even when the test runner inherits umask 077.
    // The fixture lives inside a private tmp directory; restore the mask before resume.
    const previousMask = process.umask(0o022)
    try {
      await assert.rejects(f.apply(preview, interrupted), /authority/)
    } finally {
      process.umask(previousMask)
    }
    assert.equal(stopped, true)
    assert.equal(lstatSync(join(f.root, 'Core.md')).mode & 0o777, 0o644)
    const checkpoint = await f.inspect()
    assert.equal('phase' in checkpoint && checkpoint.phase, 'quarantining')
    await offlineMaintenance(f.engine, f.context, {
      action: 'offline-resume',
      target: checkpoint.target,
      revision: checkpoint.revision,
      offline: offlineAssurance,
    })
    assert.equal(lstatSync(join(f.root, 'Core.md')).mode & 0o777, 0o600)
    assert.equal(lstatSync(join(f.root, 'global/history.md')).mode & 0o777, 0o600)
    assert.equal(execFileSync('git', ['status', '--porcelain=v1', '-z'], { cwd: f.root }).length, 0)
  } finally {
    await f.close()
  }
})

test('offline inspection accepts operation and ledger records above retired bounds', {
  skip: !kernelAvailable,
}, async () => {
  const f = await fixture({ largeOperation: true })
  try {
    assert.ok(lstatSync(f.path).size > 512 * 1024)
    assert.ok(lstatSync(join(f.root, '.memory.json')).size > 128 * 1024)
    const preview = await f.inspect()
    assert.equal('operation' in preview && preview.operation?.view.length, 36)
  } finally {
    await f.close()
  }
})

test('same-porcelain changed orphan/config/index bytes invalidate reviewed fingerprint; no blind refresh', {
  skip: !kernelAvailable,
}, async () => {
  for (const changed of ['orphan', 'config-raw', 'index-raw']) {
    const f = await fixture()
    try {
      const preview = await f.inspect()
      const porcelain = () => execFileSync('git', ['status', '--porcelain=v1', '-z'], { cwd: f.root })
      const before = porcelain()
      if (changed === 'orphan') writeFileSync(join(f.root, f.orphan), 'changed orphan bytes', { mode: 0o600 })
      if (changed === 'config-raw') {
        const path = join(f.root, 'config.json')
        writeFileSync(path, `${readFileSync(path, 'utf8')}\n`, { mode: 0o600 })
      }
      if (changed === 'index-raw') {
        const index = readFileSync(join(f.root, '.git/index'))
        execFileSync('git', ['update-index', '--index-version=4'], { cwd: f.root })
        assert.notDeepEqual(readFileSync(join(f.root, '.git/index')), index)
      }
      assert.deepEqual(porcelain(), before, changed)
      await assert.rejects(f.apply(preview), /reviewed offline target\/fingerprint/)
      assert.equal(existsSync(join(f.root, '.lock')), true)
      assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
    } finally {
      await f.close()
    }
  }
})

test('malformed lock, incomplete journal, dirty tracked work, links and full draft capacity never remove blockers', {
  skip: !kernelAvailable,
}, async () => {
  for (const scenario of ['lock', 'journal', 'dirty', 'symlink', 'hardlink', 'capacity']) {
    const f = await fixture()
    try {
      if (scenario === 'lock') writeFileSync(join(f.root, '.lock/owner.json'), '{}')
      if (scenario === 'journal') rmSync(f.path)
      if (scenario === 'dirty') writeFileSync(join(f.root, 'Core.md'), '# Unreviewed tracked WIP\n')
      if (scenario === 'symlink') symlinkSync(join(f.root, 'Core.md'), join(f.root, '.views/foreign'))
      if (scenario === 'hardlink') linkSync(join(f.root, 'Core.md'), join(f.root, '.views/linked'))
      if (scenario === 'capacity') {
        const drafts = join(f.root, '.views/.engine-v2/drafts')
        for (let i = 0; i < 63; i++)
          writeFileSync(join(drafts, `${randomUUID()}.json`), 'retained', { mode: 0o600 })
        const preview = await f.inspect()
        assert.equal('counts' in preview && preview.counts?.drafts, 64)
        assert.equal('adoptionAvailable' in preview && preview.adoptionAvailable, false)
        await assert.rejects(f.apply(preview), /capacity/)
      } else await assert.rejects(f.inspect())
      assert.equal(existsSync(join(f.root, '.lock')), true, scenario)
      assert.equal(existsSync(join(f.root, f.orphan)), true, scenario)
    } finally {
      await f.close()
    }
  }
})

test('archive resource/revocation failure retains all blockers; reviewed inspect/resume after checkpoint only', {
  skip: !kernelAvailable,
}, async () => {
  const f = await fixture()
  try {
    const preview = await f.inspect()
    let fail = true
    const interrupted: OperationContext = {
      current: (targets) => {
        if (
          fail &&
          targets.physical.some((path) => path.includes('/snapshot/') && path.endsWith('/Core.md'))
        ) {
          fail = false
          return false
        }
        return true
      },
    }
    await assert.rejects(f.apply(preview, interrupted), /authority/)
    assert.equal(existsSync(join(f.root, maintenanceMarker)), true)
    assert.equal(existsSync(join(f.root, '.lock')), true)
    const checkpoint = await f.inspect()
    assert.equal('phase' in checkpoint && checkpoint.phase, 'prepared')
    await assert.rejects(
      offlineMaintenance(f.engine, f.context, {
        action: 'offline-resume',
        target: checkpoint.target,
        revision: '0'.repeat(64),
        offline: offlineAssurance,
      }),
      /reviewed offline checkpoint/,
    )
    await offlineMaintenance(f.engine, f.context, {
      action: 'offline-resume',
      target: checkpoint.target,
      revision: checkpoint.revision,
      offline: offlineAssurance,
    })
    assert.equal(existsSync(join(f.root, '.lock')), false)
    assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
  } finally {
    await f.close()
  }
})

test('real detached child retaining a Root directory FD rejects even after launcher exits and cwd changes', {
  skip: !kernelAvailable,
}, async () => {
  const f = await fixture()
  let childPid: number | undefined
  try {
    const launcher = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { spawn } from 'node:child_process';
      const c = spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(`
        import { openSync, writeFileSync } from 'node:fs';
        openSync(${JSON.stringify(join(f.root, '.git'))}, 'r');
        process.chdir('/');
        writeFileSync(${JSON.stringify(join(f.directory, 'holder-ready'))}, String(process.pid));
        setInterval(() => {}, 1000);
      `)}], { detached: true, stdio: 'ignore', cwd: '/' }); c.unref();
    `,
      ],
      { stdio: 'ignore', cwd: '/' },
    )
    await new Promise<void>((resolve) => launcher.once('exit', () => resolve()))
    for (let i = 0; i < 100 && !existsSync(join(f.directory, 'holder-ready')); i++)
      await new Promise((resolve) => setTimeout(resolve, 20))
    childPid = Number(readFileSync(join(f.directory, 'holder-ready'), 'utf8'))
    assert.ok(childPid > 0)
    await assert.rejects(f.inspect(), /Unexpected kernel Root holder/)
    assert.equal(existsSync(join(f.root, '.lock')), true)
    assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
  } finally {
    if (childPid) process.kill(childPid, 'SIGTERM') // fixture-owned disposable holder only
    await f.close()
  }
})

test('real process exit after first quarantine rename retains independent archive and requires reviewed checkpoint resume', {
  skip: !kernelAvailable,
}, async () => {
  const f = await fixture()
  try {
    const preview = await f.inspect()
    const moduleURL = new URL('../lib/agent-memory/engine/offline-maintenance.ts', import.meta.url).href
    const controllerURL = new URL('../lib/agent-memory/engine/controller.ts', import.meta.url).href
    const child = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        `
      import { existsSync } from 'node:fs';
      import { offlineMaintenance, offlineAssurance } from ${JSON.stringify(moduleURL)};
      import { MemoryEngineController } from ${JSON.stringify(controllerURL)};
      const root=${JSON.stringify(f.root)};
      const context={ current() {
        if (existsSync(root+'/.views/.maintenance-active.json') && !existsSync(root+'/.lock')) process.exit(73);
        return true;
      }};
      await offlineMaintenance(new MemoryEngineController(root), context, {
        action:'offline-adopt', target:${JSON.stringify(preview.target)},
        revision:${JSON.stringify(preview.revision)}, offline:offlineAssurance,
      });
    `,
      ],
      { cwd: '/', env: process.env, encoding: 'utf8', timeout: 30000 },
    )
    assert.equal(child.status, 73, child.stderr)
    assert.equal(existsSync(join(f.root, '.lock')), false)
    assert.equal(existsSync(join(f.root, maintenanceMarker)), true)
    assert.equal(existsSync(f.path), true, 'unknown journal not silently reclassified terminal')
    const checkpoint = await f.inspect()
    assert.equal('phase' in checkpoint && checkpoint.phase, 'quarantining')
    const archive = join(f.root, '.views/.maintenance', checkpoint.target!, 'snapshot')
    for (const [path, bytes] of f.original) assert.deepEqual(readFileSync(join(archive, path)), bytes, path)
    await assert.rejects(f.apply(preview), /checkpoint resume/)
    await offlineMaintenance(f.engine, f.context, {
      action: 'offline-resume',
      target: checkpoint.target,
      revision: checkpoint.revision,
      offline: offlineAssurance,
    })
    assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
    assert.equal(existsSync(f.path), false)
  } finally {
    await f.close()
  }
})

for (const seam of ['marker-linked', 'lock-quarantined', 'journal-quarantined']) {
  test(`locked prepared process crash at ${seam} retains barrier and exact resumable evidence`, {
    skip: !kernelAvailable,
  }, async () => {
    const f = await fixture({ lockedPrepared: true })
    try {
      const preview = await f.inspect()
      const moduleURL = new URL('../lib/agent-memory/engine/offline-maintenance.ts', import.meta.url).href
      const controllerURL = new URL('../lib/agent-memory/engine/controller.ts', import.meta.url).href
      const child = spawnSync(
        process.execPath,
        [
          '--experimental-strip-types',
          '--input-type=module',
          '-e',
          `
          import { existsSync, lstatSync } from 'node:fs';
          import { offlineMaintenance, offlineAssurance } from ${JSON.stringify(moduleURL)};
          import { MemoryEngineController } from ${JSON.stringify(controllerURL)};
          const root = ${JSON.stringify(f.root)};
          const journal = ${JSON.stringify(f.path)};
          const seam = ${JSON.stringify(seam)};
          const marker = root + '/.views/.maintenance-active.json';
          const context = { current() {
            if (existsSync(marker) && (
              (seam === 'marker-linked' && lstatSync(marker).nlink === 2) ||
              (seam === 'lock-quarantined' && !existsSync(root + '/.lock') && existsSync(journal)) ||
              (seam === 'journal-quarantined' && !existsSync(journal))
            )) process.exit(73);
            return true;
          }};
          await offlineMaintenance(new MemoryEngineController(root), context, {
            action: 'offline-adopt', target: ${JSON.stringify(preview.target)},
            revision: ${JSON.stringify(preview.revision)}, offline: offlineAssurance,
          });
        `,
        ],
        { cwd: '/', env: process.env, encoding: 'utf8', timeout: 30000 },
      )
      assert.equal(child.status, 73, child.stderr)
      const markerPath = join(f.root, maintenanceMarker)
      assert.equal(existsSync(markerPath), true)
      const marker = JSON.parse(readFileSync(markerPath, 'utf8'))
      const work = join(f.root, '.views/.maintenance', marker.id)
      const publication = join(work, 'marker-publication.json')
      const unknown = join(work, 'unknown-publication.tmp')
      if (seam === 'marker-linked') {
        assert.equal(lstatSync(markerPath).nlink, 2)
        assert.equal(lstatSync(publication).ino, lstatSync(markerPath).ino)
        assert.deepEqual(readFileSync(f.path), f.original.get(f.path.slice(f.root.length + 1)))
        writeFileSync(unknown, 'retain unknown evidence', { mode: 0o600 })
      }
      const checkpoint = await f.inspect()
      assert.equal(existsSync(markerPath), true, 'inspection never releases admission')
      assert.equal(lstatSync(markerPath).nlink, seam === 'marker-linked' ? 2 : 1)
      assert.ok('interruptedPublication' in checkpoint)
      assert.equal(checkpoint.interruptedPublication, seam === 'marker-linked')
      if (seam === 'marker-linked') {
        assert.equal(existsSync(publication), true)
        assert.equal(lstatSync(publication).nlink, 2)
        assert.equal(lstatSync(publication).ino, lstatSync(markerPath).ino)
        assert.equal(readFileSync(unknown, 'utf8'), 'retain unknown evidence')
        await assert.rejects(
          offlineMaintenance(f.engine, f.context, {
            action: 'offline-resume',
            target: checkpoint.target,
            revision: '0'.repeat(64),
            offline: offlineAssurance,
          }),
          /Explicit reviewed offline checkpoint resume required/,
        )
        assert.equal(lstatSync(markerPath).nlink, 2, 'unreviewed resume cannot settle either name')
        assert.equal(lstatSync(publication).nlink, 2)
      }
      await offlineMaintenance(f.engine, f.context, {
        action: 'offline-resume',
        target: checkpoint.target,
        revision: checkpoint.revision,
        offline: offlineAssurance,
      })
      assert.equal(existsSync(markerPath), false)
      assert.equal(existsSync(publication), false, 'authorized resume settles the publication pair')
      if (seam === 'marker-linked') assert.equal(readFileSync(unknown, 'utf8'), 'retain unknown evidence')
      assert.equal(existsSync(f.path), false)
      for (const [path, bytes] of f.original)
        assert.deepEqual(readFileSync(join(work, 'snapshot', path)), bytes, path)
      assert.deepEqual(
        readFileSync(join(work, 'quarantine/.lock/owner.json')),
        f.original.get('.lock/owner.json'),
      )
    } finally {
      await f.close()
    }
  })
}

test('fixed archive inventory resource ceilings refuse before marker or blocker removal', {
  skip: !kernelAvailable,
}, async () => {
  const f = await fixture()
  try {
    const huge = join(f.root, '.views/oversized-private-evidence')
    writeFileSync(huge, '', { mode: 0o600 })
    truncateSync(huge, 256 * 1024 * 1024 + 1)
    await assert.rejects(f.inspect(), /resource bound/)
    assert.equal(existsSync(join(f.root, '.lock')), true)
    assert.equal(existsSync(f.path), true)
    assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
  } finally {
    await f.close()
  }
})

test('repeated offline recovery excludes prior .views/.maintenance archives and keeps them byte-identical', {
  skip: !kernelAvailable,
}, async () => {
  const f = await fixture()
  try {
    const p1 = await f.inspect()
    const r1 = await f.apply(p1)
    const work1 = join(f.root, '.views/.maintenance', r1.target!)
    const firstArchive = new Map<string, Buffer>()
    const collect = (folder: string) => {
      for (const name of readdirSync(folder)) {
        const physical = join(folder, name)
        if (lstatSync(physical).isDirectory()) collect(physical)
        else firstArchive.set(physical.slice(work1.length + 1), readFileSync(physical))
      }
    }
    collect(work1)
    assert.ok(firstArchive.size > 0)

    const view2 = await f.engine.request('create', { project: 'fixture', shared: true }, f.context)
    await f.engine.request(
      'edit',
      {
        view: view2.view,
        path: 'Core.md',
        expectedHash: createHash('sha256')
          .update(readFileSync(join(f.root, 'Core.md')))
          .digest('hex'),
        text: '# Second proposal\nNot activated.\n',
        sources: [],
      },
      f.context,
    )
    await f.engine.request('ready', { view: view2.view }, f.context)
    const prepared2 = await f.engine.request('prepare', { view: view2.view, reviewed: [] }, f.context)
    assert.ok('plan' in prepared2)
    const journal2 = join(f.root, '.views/.engine-v2/journal', `${prepared2.plan.id}.json`)
    const record2 = parseOperation(readFileSync(journal2, 'utf8'))
    mkdirSync(join(f.root, '.lock'), { mode: 0o700 })
    const lockStat = lstatSync(join(f.root, '.lock'))
    const owner2 = {
      version: 1 as const,
      operation: prepared2.plan.id,
      digest: prepared2.plan.digest,
      nonce: randomUUID(),
      directory: `${lockStat.dev}:${lockStat.ino}`,
    }
    writeFileSync(join(f.root, '.lock/owner.json'), JSON.stringify(owner2), { mode: 0o600 })
    const unknown2 = { ...record2, sequence: 3, owner: owner2, receipt: { stage: 'unknown' as const } }
    parseOperation(JSON.stringify(unknown2))
    writeFileSync(journal2, `${JSON.stringify(unknown2)}\n`, { mode: 0o600 })

    const p2 = await f.inspect()
    const r2 = await f.apply(p2)
    const work2 = join(f.root, '.views/.maintenance', r2.target!)
    assert.equal(existsSync(join(work2, 'snapshot/.views/.maintenance')), false)
    for (const [rel, bytes] of firstArchive) assert.deepEqual(readFileSync(join(work1, rel)), bytes, rel)
  } finally {
    await f.close()
  }
})

test('symlink at .views/.maintenance is refused before marker or lock mutation', {
  skip: !kernelAvailable,
}, async () => {
  const f = await fixture()
  try {
    const ext = join(f.directory, 'external-maintenance')
    mkdirSync(ext, { mode: 0o700 })
    symlinkSync(ext, join(f.root, '.views/.maintenance'))
    await assert.rejects(f.inspect(), /Linked path refused/)
    assert.equal(existsSync(join(f.root, '.lock')), true)
    assert.equal(existsSync(f.path), true)
    assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
  } finally {
    await f.close()
  }
})

test('offlineMaintenance emits closed-schema payload-free progress events across recovery phases', {
  skip: !kernelAvailable,
}, async () => {
  const f = await fixture()
  try {
    const events: OfflineMaintenanceProgress[] = []
    const preview = await offlineMaintenance(f.engine, f.context, { action: 'offline-inspect' }, (event) =>
      events.push(event),
    )
    assert.ok('revision' in preview)
    const result = await offlineMaintenance(
      f.engine,
      f.context,
      {
        action: 'offline-adopt',
        target: preview.target,
        revision: preview.revision,
        offline: offlineAssurance,
      },
      (event) => events.push(event),
    )
    assert.equal('disposition' in result && result.disposition, 'manually-adopted-prior-outcome-unknown')
    for (const event of events) assert.deepEqual(parseOfflineProgress(event), event)
    const phases = new Set(events.map((event) => event.phase))
    for (const expected of [
      'inspecting',
      'archiving',
      'verifying-archive',
      'quarantining',
      'verifying-active',
      'certifying',
      'completing',
    ] as const)
      assert.ok(phases.has(expected), `missing progress phase: ${expected}`)
    const serialized = JSON.stringify(events)
    for (const forbidden of [f.root, 'Core.md', 'Preserved core', 'Private proposal'])
      assert.equal(serialized.includes(forbidden), false, `leaked ${forbidden}`)
  } finally {
    await f.close()
  }
})

test('legacy prepared checkpoint containing prior .views/.maintenance entries remains resumable', {
  skip: !kernelAvailable,
}, async () => {
  const f = await fixture()
  try {
    const priorId = randomUUID()
    const priorFile = join(f.root, '.views/.maintenance', priorId, 'snapshot/Core.md')
    mkdirSync(dirname(priorFile), { recursive: true, mode: 0o700 })
    writeFileSync(priorFile, 'prior archive bytes', { mode: 0o600 })

    const preview = await f.inspect()
    assert.ok('operation' in preview && preview.operation)
    const txId = randomUUID()
    const workRel = `.views/.maintenance/${txId}`
    const work = join(f.root, workRel)
    mkdirSync(work, { recursive: true, mode: 0o700 })

    const legacyEntries: {
      path: string
      kind: 'file' | 'directory'
      identity: string
      mode: number
      size: number
      hash?: string
    }[] = []
    const scan = (dir: string, rel: string) => {
      const s = lstatSync(dir)
      if (rel !== '.views/.maintenance') {
        legacyEntries.push({
          path: rel,
          kind: 'directory',
          identity: `${s.dev}:${s.ino}`,
          mode: s.mode & 0o777,
          size: 0,
        })
      }
      for (const name of readdirSync(dir)) {
        const childRel = rel === '.' ? name : `${rel}/${name}`
        if (childRel === maintenanceMarker || childRel === workRel) continue
        const physical = join(dir, name)
        const cs = lstatSync(physical)
        if (cs.isDirectory()) scan(physical, childRel)
        else {
          const bytes = readFileSync(physical)
          legacyEntries.push({
            path: childRel,
            kind: 'file',
            identity: `${cs.dev}:${cs.ino}`,
            mode: cs.mode & 0o777,
            size: bytes.length,
            hash: createHash('sha256').update(bytes).digest('hex'),
          })
        }
      }
    }
    scan(f.root, '.')
    legacyEntries.sort((a, b) => a.path.localeCompare(b.path, 'en'))

    const configText = readFileSync(join(f.root, 'config.json'), 'utf8')
    const plan = {
      version: 1,
      id: txId,
      root: f.root,
      entries: legacyEntries,
      head: preview.head,
      configSemantic: createHash('sha256')
        .update(JSON.stringify(JSON.parse(configText)))
        .digest('hex'),
      owner: preview.owner,
      operation: preview.operation,
      outcome: 'unknown',
      moves: preview.artifacts,
      worktree: [],
      draft: `.views/.engine-v2/drafts/${preview.operation.view}.json`,
      counts: preview.counts,
    }
    const planRaw = `${JSON.stringify(plan)}\n`
    const state = {
      version: 1,
      phase: 'prepared',
      planHash: createHash('sha256').update(planRaw).digest('hex'),
      disposition: 'manually-adopted-prior-outcome-unknown',
    }
    writeFileSync(join(work, 'plan.json'), planRaw, { mode: 0o600 })
    writeFileSync(join(work, 'state.json'), `${JSON.stringify(state)}\n`, { mode: 0o600 })
    writeFileSync(join(f.root, maintenanceMarker), `${JSON.stringify({ version: 1, id: txId })}\n`, {
      mode: 0o600,
    })

    const checkpoint = await f.inspect()
    assert.equal('phase' in checkpoint && checkpoint.phase, 'prepared')
    assert.equal(checkpoint.target, txId)
    const resumed = await offlineMaintenance(f.engine, f.context, {
      action: 'offline-resume',
      target: checkpoint.target,
      revision: checkpoint.revision,
      offline: offlineAssurance,
    })
    assert.equal('disposition' in resumed && resumed.disposition, 'manually-adopted-prior-outcome-unknown')
    assert.equal(existsSync(join(f.root, '.lock')), false)
    assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
    assert.equal(
      readFileSync(join(work, 'snapshot/.views/.maintenance', priorId, 'snapshot/Core.md'), 'utf8'),
      'prior archive bytes',
    )
    assert.equal(readFileSync(priorFile, 'utf8'), 'prior archive bytes')
  } finally {
    await f.close()
  }
})

test('claimed locked-prepared with terminal journal history and empty unrelated staging recovers offline', {
  skip: !kernelAvailable,
}, async () => {
  const f = await fixture({ lockedPrepared: true })
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.root, encoding: 'utf8' }).trim()
    const targetRecord = parseOperation(readFileSync(f.path, 'utf8'))
    const claimedRecord = {
      ...targetRecord,
      sequence: 1,
      owner: f.owner,
    }
    parseOperation(JSON.stringify(claimedRecord))
    const claimedBytes = Buffer.from(`${JSON.stringify(claimedRecord)}\n`)
    writeFileSync(f.path, claimedBytes, { mode: 0o600 })

    const priorId = randomUUID()
    const priorImmutable = {
      ...targetRecord.immutable,
      plan: {
        ...targetRecord.immutable.plan,
        id: priorId,
        digest: '',
      },
    }
    const { digest: _unused, ...priorMeta } = priorImmutable.plan
    priorImmutable.plan.digest = createHash('sha256').update(JSON.stringify(priorMeta)).digest('hex')
    const priorRecord = {
      version: 1 as const,
      immutable: priorImmutable,
      immutableHash: createHash('sha256').update(JSON.stringify(priorImmutable)).digest('hex'),
      sequence: 7,
      owner: { ...f.owner, operation: priorId, digest: priorImmutable.plan.digest },
      receipt: { stage: 'reconciled_committed' as const, observedCommit: head },
    }
    parseOperation(JSON.stringify(priorRecord))
    const priorRel = `.views/.engine-v2/journal/${priorId}.json`
    const priorBytes = Buffer.from(`${JSON.stringify(priorRecord)}\n`)
    writeFileSync(join(f.root, priorRel), priorBytes, { mode: 0o600 })

    const unrelatedEmpty = join(f.root, '.views/.engine-v2/staging', randomUUID())
    mkdirSync(unrelatedEmpty, { recursive: true, mode: 0o700 })

    // Nonempty unrelated staging and higher claimed sequence must still refuse.
    const blockerFile = join(unrelatedEmpty, 'stale.tmp')
    writeFileSync(blockerFile, 'unexpected', { mode: 0o600 })
    await assert.rejects(f.inspect(), /staging|unexpected/i)
    rmSync(blockerFile)

    writeFileSync(f.path, `${JSON.stringify({ ...claimedRecord, sequence: 2 })}\n`, { mode: 0o600 })
    await assert.rejects(f.inspect(), /sequence|prepared|binding/i)
    writeFileSync(f.path, claimedBytes, { mode: 0o600 })

    const preview = await f.inspect()
    assert.equal('priorOutcome' in preview && preview.priorOutcome, 'locked-prepared')
    assert.equal('operation' in preview && preview.operation?.sequence, 1)
    assert.deepEqual('owner' in preview && preview.owner, f.owner)

    const result = await f.apply(preview)
    assert.equal('disposition' in result && result.disposition, 'manually-retired-locked-prepared')
    const work = join(f.root, '.views/.maintenance', result.target!)
    const targetRel = f.path.slice(f.root.length + 1)
    assert.deepEqual(readFileSync(join(work, 'snapshot', targetRel)), claimedBytes)
    assert.deepEqual(readFileSync(join(work, 'snapshot', priorRel)), priorBytes)
    assert.deepEqual(readFileSync(join(work, 'quarantine', targetRel)), claimedBytes)
    assert.equal(existsSync(f.path), false)
    assert.equal(existsSync(join(f.root, '.lock')), false)
    assert.equal(existsSync(join(f.root, maintenanceMarker)), false)
    assert.deepEqual(readFileSync(join(f.root, priorRel)), priorBytes)
    assert.equal(existsSync(unrelatedEmpty), true)
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.root, encoding: 'utf8' }).trim(), head)
    const view = 'operation' in preview ? preview.operation!.view : ''
    const draftPath = join(f.root, '.views/.engine-v2/drafts', `${view}.json`)
    assert.equal(JSON.parse(readFileSync(draftPath, 'utf8')).state, 'conflict')
  } finally {
    await f.close()
  }
})
