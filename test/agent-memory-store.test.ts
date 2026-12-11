import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  chmodSync,
  existsSync,
  linkSync,
  unlinkSync,
} from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createMemoryStore, parseConfig, allowedPath, type MemoryConfig } from '../lib/agent-memory/store.ts'
import { assertLosslessRetention } from '../lib/agent-memory/engine/schema.ts'
import { buildMemoryPalace } from '../lib/agent-memory/retrieval.ts'
import { digest } from '../lib/continuity/records.ts'

const parent = new URL('../.agent-state/runtime/', import.meta.url).pathname
function fixture() {
  const dir = mkdtempSync(join(parent, 'managed-memory-store-'))
  const root = join(dir, 'memory')
  const cwd = join(dir, 'project')
  mkdirSync(cwd)
  const config: MemoryConfig = {
    version: 1,
    projects: [{ cwd, id: 'project' }],
    coreBytes: 8192,
    indexBytes: 2048,
    fileBytes: 8192,
    totalBytes: 65536,
    automatic: false,
  }
  const store = createMemoryStore(root)
  store.initialize(config, '# Core\nEstablished companion identity.\n')
  return {
    dir,
    root,
    cwd,
    config,
    store,
    close: () => rmSync(dir, { recursive: true, force: true }),
  }
}
test('lossless retention refuses shrink only beyond 35% when protected headings are unchanged', () => {
  const path = 'system/persona.md'
  const heading = '## Persona\n'
  const file = (length: number) => ({ [path]: { text: heading + 'x'.repeat(length - heading.length) } })
  const base = file(200)
  assert.doesNotThrow(() => assertLosslessRetention(base, file(150), [path]))
  assert.doesNotThrow(() => assertLosslessRetention(base, file(130), [path]))
  assert.throws(() => assertLosslessRetention(base, file(129), [path]), /shrank by >35%/)
})

test('primary shared authority is explicit; retained v1 views/conflicts stay scoped and cannot be promoted by omission or worker arguments', () => {
  const f = fixture()
  try {
    const primary = createMemoryStore(f.root, () => {}, 'primary')
    const other = join(f.dir, 'unmapped-project')
    mkdirSync(other)
    const id = primary.project(other)
    assert.equal(id, digest(other))
    assert.equal(primary.project(f.cwd), 'project', 'preserve mapped IDs')
    const config = readFileSync(join(f.root, 'config.json'))
    const base = f.store.createView('project')
    assert.equal(base.scope, undefined, 'v1 absent scope is project-scoped')
    f.store.edit(base, 'deferred/project/legacy.md', null, '# Legacy\n', [])
    const winner = f.store.createView('project')
    f.store.edit(winner, 'deferred/project/legacy.md', null, '# Winner\n', [])
    f.store.integrate(winner)
    assert.ok('conflict' in f.store.integrate(base))
    const shared = primary.createView(id, 120000, true)
    primary.edit(shared, 'deferred/other/relevant.md', null, '# Shared detail\n', [])
    primary.integrate(shared)
    const draft = primary.createView('project', 120000, true)
    const sharedRead = primary.read(draft, 'deferred/other/relevant.md')
    assert.ok('text' in sharedRead)
    assert.equal(sharedRead.text, '# Shared detail\n')
    assert.throws(() => f.store.read(draft, 'deferred/other/relevant.md'), /metadata|scope/)
    assert.throws(() => f.store.createView('project', 120000, true), /scope/)
    const legacy = f.store.createView('project')
    assert.throws(() => primary.read(legacy, 'deferred/other/relevant.md'), /scope/)
    assert.equal(f.store.conflicts('project', base.id, 'deferred/project/legacy.md').text, '# Legacy\n')
    assert.deepEqual(
      readFileSync(join(f.root, 'config.json')),
      config,
      'identity derivation never mutates the existing map',
    )
    assert.equal(primary.snapshot().files['Core.md'].text, '# Core\nEstablished companion identity.\n')
  } finally {
    f.close()
  }
})

test('shared deferred knowledge preserves full-size preferences, project isolation and global forgetting', () => {
  const f = fixture()
  try {
    const otherCwd = join(f.dir, 'other')
    mkdirSync(otherCwd)
    f.config.projects.push({ cwd: otherCwd, id: 'other' })
    f.config.fileBytes = 65536
    f.config.totalBytes = 262144
    writeFileSync(join(f.root, 'config.json'), `${JSON.stringify(f.config)}\n`)
    const coding = `# Coding\n${'Use the current project owner. '.repeat(1900).slice(0, 54648)}\n`
    const workflow = `# Workflow\n${'Keep facts and evidence distinct. '.repeat(1600).slice(0, 47420)}\n`
    assert.ok(Buffer.byteLength(coding) > 32768)
    assert.ok(Buffer.byteLength(workflow) > 32768)
    const a = f.store.createView('project')
    f.store.edit(a, 'global/human-coding.md', null, coding, ['shared-source'])
    f.store.edit(a, 'global/human-workflow.md', null, workflow, ['workflow-source'])
    f.store.integrate(a)
    const b = f.store.createView('other')
    const sharedCoding = f.store.read(b, 'global/human-coding.md')
    assert.ok('text' in sharedCoding)
    assert.equal(sharedCoding.text, coding)
    f.store.edit(b, 'deferred/other/private.md', null, '# Other\nPrivate project knowledge.\n', [
      'shared-source',
    ])
    f.store.integrate(b)
    const beforeForget = f.store.snapshot().revision
    const stale = f.store.createView('project')
    f.store.edit(stale, 'global/human-coding.md', digest(coding), `${coding}A stale addition.\n`, [
      'shared-source',
    ])
    assert.throws(() => f.store.read(stale, 'deferred/other/private.md'))
    const projection = f.store.projection('project')
    assert.ok(projection.discovery.topics.some((t) => t.topic === 'global'))
    assert.ok(!projection.discovery.topics.some((t) => t.topic === 'deferred/other'))
    assert.ok(!JSON.stringify(projection).includes('human-coding.md'))
    assert.ok(!`${projection.core}${projection.index}`.includes('Use the current project owner.'))
    const forgotten = f.store.forget(beforeForget, [], ['shared-source'], 'project')
    assert.equal(f.store.snapshot().files['global/human-coding.md'], undefined)
    assert.ok(f.store.snapshot().files['deferred/other/private.md'])
    assert.ok('conflict' in f.store.integrate(stale))
    f.store.rollback(forgotten.revision, beforeForget, 'other')
    assert.equal(f.store.snapshot().files['global/human-coding.md'], undefined)
    assert.equal(f.store.snapshot().files['global/human-workflow.md'].text, workflow)
    const futureB = f.store.createView('other')
    const own = f.store.read(futureB, 'deferred/other/private.md')
    f.store.edit(futureB, 'deferred/other/private.md', own.hash, '# Other\nUpdated private knowledge.\n', [
      'shared-source',
    ])
    assert.ok('revision' in f.store.integrate(futureB))
    assert.equal(allowedPath('global/../other.md', 'project'), false)
    assert.equal(allowedPath('global/nested/other.md', 'project'), false)
  } finally {
    f.close()
  }
})

test('old views cannot read knowledge independently forgotten at current HEAD; proposals remain retained', () => {
  const f = fixture()
  try {
    const seed = f.store.createView('project')
    f.store.edit(seed, 'global/fictional-compass.md', null, '# Fictional\nThe compass is violet.\n', [
      'fictional-source',
    ])
    f.store.integrate(seed)
    const a = f.store.createView('project')
    const b = f.store.createView('project')
    f.store.forget(b.base.revision, [], ['fictional-source'], 'project')
    const before = readFileSync(join(f.root, '.views', `${a.id}.json`))
    assert.throws(() => f.store.read(a, 'global/fictional-compass.md'), /unavailable.*forgotten/i)
    assert.deepEqual(readFileSync(join(f.root, '.views', `${a.id}.json`)), before)
    assert.equal(a.state, 'open')
  } finally {
    f.close()
  }
})

test('ledger capacity rejects publication before changing working files, index or HEAD', () => {
  const f = fixture()
  const git = (...args: string[]) => execFileSync('git', args, { cwd: f.root, encoding: 'utf8' })
  try {
    // Bounded valid fixture seed, using ordinary Git and its validation hooks.
    const ledgerPath = join(f.root, '.memory.json')
    const state = JSON.parse(readFileSync(ledgerPath, 'utf8'))
    state.forgottenSources = Array.from({ length: 4096 }, (_, i) => ({
      project: 'p',
      source: i.toString(36),
    }))
    writeFileSync(ledgerPath, `${JSON.stringify(state)}\n`)
    git('add', '--', '.memory.json')
    git('commit', '-m', 'Seed bounded ledger capacity fixture')
    const before = f.store.snapshot()
    const raw = readFileSync(ledgerPath, 'utf8')
    assert.throws(() => f.store.forget(before.revision, [], ['overflow']), /ledger/)
    assert.equal(git('rev-parse', 'HEAD').trim(), before.revision)
    assert.equal(readFileSync(ledgerPath, 'utf8'), raw)
    assert.equal(git('status', '--porcelain'), '')
    assert.deepEqual(f.store.snapshot(), before)
    assert.equal(f.store.projection('project').revision, before.revision)

    state.forgottenSources = []
    writeFileSync(ledgerPath, `${JSON.stringify(state)}\n`)
    git('add', '--', '.memory.json')
    git('commit', '-m', 'Reset capacity fixture for review limit')
    // Also hit the exact 4097-entry publication boundary through integrate.
    const full = f.store.createView('project')
    f.store.integrate(
      full,
      Array.from({ length: 4096 }, (_, i) => `review-${i}`),
    )
    const readable = f.store.snapshot()
    const proposal = f.store.createView('project')
    f.store.edit(proposal, 'Core.md', digest(proposal.files['Core.md'].text), '# Core\nMust not publish.\n')
    assert.throws(() => f.store.integrate(proposal, ['review-overflow']), /ledger/)
    assert.deepEqual(f.store.snapshot(), readable)
    assert.equal(f.store.projection('project').revision, readable.revision)
    assert.equal(readFileSync(join(f.root, 'Core.md'), 'utf8'), readable.files['Core.md'].text)
    assert.equal(git('status', '--porcelain'), '')
    assert.equal(proposal.state, 'open')
  } finally {
    f.close()
  }
})

// Only isolated private Git feature actions. Never modify repository/global Git identity.
process.env.GIT_AUTHOR_NAME = 'Memory fixture'
process.env.GIT_AUTHOR_EMAIL = 'fixture@example.invalid'
process.env.GIT_COMMITTER_NAME = 'Memory fixture'
process.env.GIT_COMMITTER_EMAIL = 'fixture@example.invalid'

test('managed Core/deferred/procedure files share one CAS authoring owner and committed projection', () => {
  const f = fixture()
  try {
    const before = f.store.snapshot()
    const v = f.store.createView('project')
    assert.equal(f.store.read(v, 'Core.md').hash, digest(before.files['Core.md'].text))
    f.store.edit(
      v,
      'Core.md',
      digest(before.files['Core.md'].text),
      '# Core\nEstablished companion identity. Prefer concise explanations.\n',
      ['episode-1'],
    )
    f.store.edit(v, 'deferred/project/build.md', null, '# Build\nUse the bounded check for this project.\n', [
      'episode-1',
    ])
    f.store.edit(
      v,
      'procedures/checks.md',
      null,
      '# Checks\nRead command outcomes before claiming completion.\n',
      ['episode-1'],
    )
    assert.ok(readFileSync(join(f.root, '.views', v.id, 'Core.md'), 'utf8').includes('concise'))
    assert.equal(f.store.snapshot().revision, before.revision)
    assert.ok(!f.store.projection('project').core.includes('concise'))
    const result = f.store.integrate(v, ['episode-1'])
    assert.ok('revision' in result && result.revision !== before.revision)
    assert.ok(f.store.projection('project').core.includes('concise'))
    assert.deepEqual(f.store.projection('project').discovery.topics, [
      { topic: 'deferred/project', files: 1 },
      { topic: 'procedures', files: 1 },
    ])
    assert.ok(!JSON.stringify(f.store.projection('project')).includes('Use the bounded check'))
    assert.equal(f.store.snapshot().reviewed[0], 'episode-1')
    assert.equal(readFileSync(join(f.root, 'Core.md'), 'utf8'), f.store.snapshot().files['Core.md'].text)
  } finally {
    f.close()
  }
})

test('replacement and removal do not accumulate contradictory active files', () => {
  const f = fixture()
  try {
    const first = f.store.createView('project')
    f.store.edit(first, 'deferred/project/preference.md', null, '# Preference\nA\n', ['a'])
    f.store.integrate(first)
    const second = f.store.createView('project')
    f.store.edit(second, 'deferred/project/preference.md', digest('# Preference\nA\n'), '# Preference\nB\n', [
      'b',
    ])
    f.store.integrate(second)
    assert.equal(f.store.snapshot().files['deferred/project/preference.md'].text, '# Preference\nB\n')
    const third = f.store.createView('project')
    f.store.edit(third, 'deferred/project/preference.md', digest('# Preference\nB\n'), null)
    f.store.integrate(third)
    assert.equal(f.store.snapshot().files['deferred/project/preference.md'], undefined)
  } finally {
    f.close()
  }
})

test('stale hashes, traversal, symlinks, hardlinks, secrets and unsafe project mappings fail closed', () => {
  const f = fixture()
  try {
    const v = f.store.createView('project')
    for (const path of [
      '../Core.md',
      '/tmp/Core.md',
      'deferred/other/file.md',
      'deferred/project/../../Core.md',
      '.git/config',
      'auth.json',
      'procedures/.env.md',
    ])
      assert.throws(() => f.store.edit(v, path, null, 'safe\n'))
    assert.throws(() => f.store.edit(v, 'Core.md', 'stale', 'replacement\n'), /Stale/)
    assert.throws(() => f.store.edit(v, 'procedures/private.md', null, 'password=DO_NOT_STORE\n'), /Unsafe/)
    assert.throws(() => f.store.edit(v, 'Core.md', digest(v.files['Core.md'].text), null))
    const hardlink = join(f.dir, 'linked-config.json')
    linkSync(join(f.root, 'config.json'), hardlink)
    assert.throws(() => f.store.config(), /Private/)
    unlinkSync(hardlink)
    const link = join(f.root, '.views', v.id, 'procedures')
    symlinkSync(f.dir, link)
    assert.throws(() => f.store.edit(v, 'procedures/file.md', null, 'safe\n'), /Symlink/)
    // The mapping is refused because it targets a symlink, not its project name.
    assert.throws(
      () =>
        parseConfig(
          JSON.stringify({
            ...f.config,
            projects: [{ cwd: link, id: 'x' }],
          }),
        ),
      /Symlink/,
    )
    assert.throws(() =>
      parseConfig(
        JSON.stringify({
          ...f.config,
          projects: [{ cwd: f.cwd, id: '__proto__' }],
        }),
      ),
    )
    assert.equal(allowedPath('deferred/other/file.md', 'project'), false)
  } finally {
    f.close()
  }
})

test('nonconflicting concurrent native views merge; same-file conflicts preserve proposals', () => {
  const f = fixture()
  try {
    const a = f.store.createView('project'),
      b = f.store.createView('project')
    f.store.edit(a, 'procedures/a.md', null, '# A\n', ['ea'])
    f.store.edit(b, 'procedures/b.md', null, '# B\n', ['eb'])
    f.store.integrate(a)
    const merged = f.store.integrate(b)
    assert.ok('revision' in merged)
    assert.ok(f.store.snapshot().files['procedures/a.md'])
    assert.ok(f.store.snapshot().files['procedures/b.md'])
    const c = f.store.createView('project'),
      d = f.store.createView('project')
    f.store.edit(c, 'Core.md', digest(c.files['Core.md'].text), '# Core\nA\n')
    f.store.edit(d, 'Core.md', digest(d.files['Core.md'].text), '# Core\nB\n')
    f.store.integrate(c)
    const conflict = f.store.integrate(d)
    assert.deepEqual('conflict' in conflict && conflict.conflict, ['Core.md'])
    assert.equal(d.state, 'conflict')
    assert.ok(readFileSync(join(f.root, '.views', `${d.id}.json`), 'utf8').includes('B\\n'))
    assert.equal(f.store.snapshot().files['Core.md'].text, '# Core\nA\n')
    assert.equal(f.store.conflicts('project').total, 1)
    assert.equal(f.store.conflicts('project', d.id, 'Core.md').text, '# Core\nB\n')
    assert.throws(() => f.store.conflicts('other', d.id), /Unknown/)
    f.store.discardConflict('project', d.id)
    assert.equal(f.store.conflicts('project').total, 0)
  } finally {
    f.close()
  }
})

test('forgetting blocks stale integration, source revival and rollback revival', () => {
  const f = fixture()
  try {
    const v = f.store.createView('project')
    f.store.edit(v, 'deferred/project/old.md', null, '# Old\nForgotten fact\n', ['source-old'])
    const original = f.store.integrate(v)
    assert.ok('revision' in original)
    const stale = f.store.createView('project')
    f.store.edit(
      stale,
      'deferred/project/old.md',
      digest(stale.files['deferred/project/old.md'].text),
      '# Old\nChanged\n',
      ['source-old'],
    )
    const forgotten = f.store.forget(f.store.snapshot().revision, ['deferred/project/old.md'], ['source-old'])
    assert.ok('conflict' in f.store.integrate(stale))
    const fresh = f.store.createView('project')
    f.store.edit(fresh, 'procedures/new-name.md', null, '# Old fact elsewhere\n', ['source-old'])
    assert.ok('conflict' in f.store.integrate(fresh))
    const restored = f.store.rollback(forgotten.revision, (original as { revision: string }).revision)
    assert.equal(restored.files['deferred/project/old.md'], undefined)
    assert.ok(
      restored.forgottenSources.some((entry) => entry.project === 'project' && entry.source === 'source-old'),
    )
    assert.throws(
      () => f.store.rollback((original as { revision: string }).revision, forgotten.revision),
      /Stale/,
    )
  } finally {
    f.close()
  }
})

test('Core source forgetting preserves identity and cannot revive knowledge through rollback', () => {
  const f = fixture()
  try {
    const learned = f.store.createView('project')
    f.store.edit(
      learned,
      'Core.md',
      digest(learned.files['Core.md'].text),
      '# Core\nEstablished companion identity. Learned old preference.\n',
      ['old-core-source'],
    )
    const old = f.store.integrate(learned) as { revision: string }
    assert.throws(
      () => f.store.forget(old.revision, [], ['old-core-source']),
      /preserve established identity/,
    )
    const corrected = f.store.createView('project')
    f.store.edit(
      corrected,
      'Core.md',
      digest(corrected.files['Core.md'].text),
      '# Core\nEstablished companion identity.\n',
      [],
    )
    f.store.integrate(corrected)
    const forgotten = f.store.forget(f.store.snapshot().revision, [], ['old-core-source'])
    const restored = f.store.rollback(forgotten.revision, old.revision)
    assert.match(restored.files['Core.md'].text, /Established companion identity/)
    assert.doesNotMatch(restored.files['Core.md'].text, /old preference/)
  } finally {
    f.close()
  }
})

test('config remaps, linked Git metadata and failed hooks cannot publish or overwrite a revision', () => {
  const f = fixture()
  try {
    const v = f.store.createView('project')
    writeFileSync(join(f.root, 'config.json'), JSON.stringify({ ...f.config, automatic: true }), {
      mode: 0o600,
    })
    assert.throws(() => f.store.read(v, 'Core.md'), /inactive/)
    writeFileSync(join(f.root, 'config.json'), JSON.stringify(f.config), {
      mode: 0o600,
    })
    const link = join(f.root, '.git', 'linked')
    symlinkSync(f.dir, link)
    assert.throws(() => f.store.snapshot(), /Linked/)
    unlinkSync(link)
    const clean = f.store.createView('project')
    f.store.edit(clean, 'procedures/hook.md', null, '# Retain this pending proposal\n')
    const before = f.store.snapshot().revision
    writeFileSync(join(f.root, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
    assert.throws(() => f.store.integrate(clean))
    assert.equal(f.store.snapshot().revision, before)
    assert.ok(
      readFileSync(join(f.root, '.views', clean.id, 'procedures/hook.md'), 'utf8').includes(
        'pending proposal',
      ),
    )
    assert.throws(() => f.store.integrate(clean), /Uncommitted/)
  } finally {
    f.close()
  }
})

test('cancelled/deadline views, root revocation and budgets reject publication', () => {
  const f = fixture()
  try {
    const cancelled = f.store.createView('project')
    f.store.cancel(cancelled)
    assert.throws(() => f.store.integrate(cancelled), /inactive/)
    const expired = f.store.createView('project')
    expired.deadline = Date.now() - 1
    assert.throws(() => f.store.read(expired, 'Core.md'), /inactive/)
    const v = f.store.createView('project')
    assert.throws(
      () => f.store.edit(v, 'Core.md', digest(v.files['Core.md'].text), `${'x'.repeat(8192)}\n`),
      /budget/,
    )
    let permitted = true
    const guarded = createMemoryStore(f.root, () => {
      if (!permitted) throw new Error('revoked')
    })
    const own = guarded.createView('project')
    permitted = false
    assert.throws(() => guarded.integrate(own), /revoked/)
    chmodSync(f.root, 0o755)
    assert.throws(() => f.store.snapshot(), /Private/)
  } finally {
    f.close()
  }
})

test('Core/index/deferred/total budgets apply and projection never reads deferred bodies', () => {
  const f = fixture()
  try {
    const v = f.store.createView('project')
    assert.throws(
      () => f.store.edit(v, 'index.md', digest(v.files['index.md'].text), `${'i'.repeat(2048)}\n`),
      /budget/,
    )
    assert.throws(() => f.store.edit(v, 'deferred/project/large.md', null, `${'d'.repeat(8192)}\n`), /budget/)
    f.store.edit(v, 'deferred/project/detail.md', null, '# Deferred detail\nNot automatically read.\n')
    f.store.integrate(v)
    // Authority callbacks include metadata paths, not just body I/O. Removing
    // the deferred blob in this owned malformed fixture detects hydration:
    // snapshot/createView would fail, whereas metadata projection still works.
    const git = (...args: string[]) => execFileSync('git', args, { cwd: f.root, encoding: 'utf8' })
    git('rm', '--', 'deferred/project/detail.md')
    git('commit', '-m', 'Fictional missing deferred blob projection probe')
    const projected = createMemoryStore(f.root).projection('project')
    assert.ok(projected.discovery.topics.some((t) => t.topic === 'deferred/project'))
    assert.doesNotMatch(JSON.stringify(projected), /Not automatically read/)
    git('revert', '--no-edit', 'HEAD')
    writeFileSync(join(f.root, 'config.json'), JSON.stringify({ ...f.config, totalBytes: 256 }), {
      mode: 0o600,
    })
    const small = f.store.createView('project')
    assert.throws(
      () => f.store.edit(small, 'procedures/total.md', null, `${'x'.repeat(255)}\n`),
      /total budget/,
    )
    assert.throws(() => parseConfig(JSON.stringify({ ...f.config, coreBytes: 32769 })), /ceiling/)
  } finally {
    f.close()
  }
})

test('uncommitted working-file changes never activate context; retained episodes have durable progress', () => {
  const f = fixture()
  try {
    const revision = f.store.snapshot().revision
    writeFileSync(join(f.root, 'Core.md'), '# Core\nNot committed\n', {
      mode: 0o600,
    })
    assert.equal(f.store.snapshot().revision, revision)
    assert.ok(!f.store.projection('project').core.includes('Not committed'))
    const dirtyView = f.store.createView('project')
    f.store.edit(dirtyView, 'procedures/new.md', null, '# New\n')
    assert.throws(() => f.store.integrate(dirtyView), /Uncommitted/)
    assert.ok(readFileSync(join(f.root, 'Core.md'), 'utf8').includes('Not committed'))
    writeFileSync(join(f.root, 'Core.md'), f.store.snapshot().files['Core.md'].text, { mode: 0o600 })
    const id = digest('episode')
    f.store.recordEpisode(id, {
      id,
      project: 'project',
      session: 'fixture-session',
      observedAt: '2026-10-18T17:00:00.000Z',
      entryHash: digest('entry'),
      outcome: 'completed',
      actions: [{ text: 'Ran bounded check' }],
      results: [{ tool: 'bash', error: true, text: 'Check failed' }],
      input: { text: 'Please correct this', source: 'rpc' },
      evidence: 'observed-native-unverified',
    })
    const reopened = createMemoryStore(f.root).pendingEpisodes('project')
    assert.equal(reopened.length, 1)
    assert.throws(() => f.store.recordEpisode(id, { ...reopened[0], evidence: 'live' }), /provenance/)
    assert.throws(
      () =>
        f.store.recordEpisode(id, {
          ...reopened[0],
          provenance: 'native-live',
        }),
      /provenance/,
    )
    assert.throws(
      () =>
        f.store.recordEpisode(id, {
          ...reopened[0],
          input: { text: 'Changed source', source: 'rpc' },
        }),
      /changed/,
    )
    const v = f.store.createView('project')
    f.store.integrate(v, [id])
    assert.equal(f.store.pendingEpisodes('project').length, 0)
    assert.ok(existsSync(join(f.root, '.episodes', `${id}.json`)))
  } finally {
    f.close()
  }
})

test('legacy store accepts a migrated corpus above the former 512-file ceiling', () => {
  const f = fixture()
  try {
    const primary = createMemoryStore(f.root, () => {}, 'primary')
    const legacy = primary.createView('project', 120000, true)
    for (let index = 0; index < 255; index++)
      primary.edit(legacy, `global/legacy-${index.toString(36)}.md`, null, '# Legacy\n', [])
    primary.integrate(legacy)
    primary.migrateV2('project')
    const migrated = primary.snapshot()
    assert.equal(Object.keys(migrated.files).length, 513)
    assert.ok(migrated.files['system/persona.md'])
    assert.equal(Object.keys(migrated.files).filter((path) => path.startsWith('archives/')).length, 255)
    assert.equal(Object.keys(migrated.files).filter((path) => path.startsWith('system/human/')).length, 255)
  } finally {
    f.close()
  }
})

test('tiered v2 schema, surgical patch/append, lossless retention guard, directory index, frontmatter/links and doctor', () => {
  const f = fixture()
  try {
    const longProject = 'p'.repeat(64)
    const longSlug = `${'s'.repeat(64)}.md`
    const primary = createMemoryStore(f.root, () => {}, 'primary')
    const legacy = primary.createView('project', 120000, true)
    primary.edit(legacy, `global/${longSlug}`, null, '# Long global\nLegacy preference.\n', [])
    primary.edit(
      legacy,
      'global/malformed-frontmatter.md',
      null,
      '---\nname: [unterminated\n# Preserved legacy body\n',
      [],
    )
    primary.edit(
      legacy,
      `deferred/${longProject}/${longSlug}`,
      null,
      '# Long project\nLegacy project memory.\n',
      [],
    )
    primary.integrate(legacy)
    const beforeMigration = f.store.snapshot()
    const archivePrefix = `archives/legacy-v1-${beforeMigration.revision.slice(0, 12)}`
    const mig = f.store.migrateV2('project')
    assert.ok(mig.migrated.includes('system/persona.md'))
    assert.ok(mig.migrated.includes(`system/human/${longSlug}`))
    assert.ok(mig.migrated.includes(`projects/${longProject}/system/${longSlug}`))
    const migrated = f.store.snapshot()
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
    assert.match(migrated.files[`system/human/${longSlug}`].text, /description: ".+"/)
    assert.match(migrated.files[`projects/${longProject}/system/${longSlug}`].text, /description: ".+"/)
    assert.match(
      migrated.files['system/human/malformed-frontmatter.md'].text,
      /^---\nname: "malformed-frontmatter"\ndescription: ".+"\n---\n---\nname: \[unterminated/,
    )
    assert.equal(
      migrated.files[`${archivePrefix}/global/malformed-frontmatter.md`].text,
      '---\nname: [unterminated\n# Preserved legacy body\n',
    )
    const init = f.store.initProject('project')
    assert.equal(init.initialized, true)
    assert.equal(init.changed, 3)

    const v1 = f.store.createView('project')
    const currentOverview = f.store.read(v1, 'projects/project/system/overview.md')
    assert.ok('hash' in currentOverview && currentOverview.hash)
    f.store.edit(
      v1,
      'projects/project/system/overview.md',
      currentOverview.hash,
      '- Key architecture invariant: thin guard kernel',
      [],
      { mode: 'append' },
    )
    f.store.edit(
      v1,
      'projects/project/reference/notes.md',
      null,
      '---\nname: Project Notes\ndescription: Detailed architecture notes\n---\n# Project Notes\nSee [[projects/project/system/overview.md]] and [[reference/missing-target.md]].\n- First note\n- Second note\n',
      [],
      { mode: 'replace' },
    )
    const integrated1 = f.store.integrate(v1)
    assert.ok('revision' in integrated1)

    const vPatch = f.store.createView('project')
    const noteRead = f.store.read(vPatch, 'projects/project/reference/notes.md')
    f.store.edit(vPatch, 'projects/project/reference/notes.md', noteRead.hash, '', [], {
      mode: 'patch',
      oldText: '- First note',
      newText: '- First note (updated surgically)',
    })
    const integratedPatch = f.store.integrate(vPatch)
    assert.ok('revision' in integratedPatch)

    const dirListing = f.store.read(f.store.createView('project'), 'projects/project/reference')
    assert.ok('directory' in dirListing && dirListing.directory === 'projects/project/reference')
    assert.equal(dirListing.entries[0]?.name, 'Project Notes')
    assert.equal(dirListing.entries[0]?.description, 'Detailed architecture notes')
    assert.ok(dirListing.entries[0]?.links?.includes('projects/project/system/overview.md'))

    const proj = f.store.projection('project')
    assert.ok(proj.system?.['system/persona.md'])
    assert.ok(
      proj.projectSystem?.['projects/project/system/overview.md']?.includes(
        'Key architecture invariant: thin guard kernel',
      ),
    )

    // An unarchived edit that removes existing section headings or shrinks the protected file substantially is refused.
    const vGrow = f.store.createView('project')
    const ov = f.store.read(vGrow, 'projects/project/system/overview.md')
    f.store.edit(
      vGrow,
      'projects/project/system/overview.md',
      ov.hash,
      '- Bullet 1\n- Bullet 2\n- Bullet 3\n- Bullet 4\n',
      [],
      { mode: 'append' },
    )
    f.store.integrate(vGrow)

    const vShrink = f.store.createView('project')
    const ov2 = f.store.read(vShrink, 'projects/project/system/overview.md')
    f.store.edit(vShrink, 'projects/project/system/overview.md', ov2.hash, '# Project Overview\nShort.\n', [])
    assert.throws(() => f.store.integrate(vShrink), /Lossless retention guard/)
    const shrinkAllowed = f.store.integrate(vShrink, [], { allowShrink: true })
    assert.ok('revision' in shrinkAllowed)

    const report = f.store.doctor('project')
    assert.equal(report.project, 'project')
    assert.ok(
      report.brokenLinks.some(
        (b) =>
          b.source === 'projects/project/reference/notes.md' && b.target === 'reference/missing-target.md',
      ),
    )

    // Auditable belief correction/supersession: shrinking/dropping a heading in a protected system file
    // succeeds without allowShrink when the same draft grows reference/** or projects/<id>/reference/**
    const vSeedBelief = f.store.createView('project')
    const convInitial = f.store.read(vSeedBelief, 'projects/project/system/conventions.md')
    assert.ok('hash' in convInitial && convInitial.hash)
    f.store.edit(
      vSeedBelief,
      'projects/project/system/conventions.md',
      convInitial.hash,
      '---\nname: project-conventions\ndescription: Coding conventions for project\n---\n# Project Conventions (project)\n\n## Legacy Belief\n\n- Old belief line one that is over one hundred and sixty characters in total so the retention shrink guard actively checks this protected file.\n- Old belief line two with extra detail for retention threshold.\n\n## Rules\n\n- Follow repository-local contracts.\n',
      [],
    )
    f.store.integrate(vSeedBelief)

    const vUnarchivedSupersede = f.store.createView('project')
    const convBeforeSupersede = f.store.read(vUnarchivedSupersede, 'projects/project/system/conventions.md')
    assert.ok('hash' in convBeforeSupersede && convBeforeSupersede.hash)
    f.store.edit(
      vUnarchivedSupersede,
      'projects/project/system/conventions.md',
      convBeforeSupersede.hash,
      '---\nname: project-conventions\ndescription: Coding conventions for project\n---\n# Project Conventions (project)\n\n## Rules\n\n- Follow repository-local contracts and updated rule.\n',
      [],
    )
    assert.throws(() => f.store.integrate(vUnarchivedSupersede), /Lossless retention guard/)
    f.store.cancel(vUnarchivedSupersede)

    const vAuditableSupersede = f.store.createView('project')
    const convForSupersede = f.store.read(vAuditableSupersede, 'projects/project/system/conventions.md')
    assert.ok('hash' in convForSupersede && convForSupersede.hash)
    f.store.edit(
      vAuditableSupersede,
      'projects/project/system/conventions.md',
      convForSupersede.hash,
      '---\nname: project-conventions\ndescription: Coding conventions for project\n---\n# Project Conventions (project)\n\n## Rules\n\n- Follow repository-local contracts and updated rule.\n',
      [],
    )
    f.store.edit(
      vAuditableSupersede,
      'projects/project/reference/supersessions.md',
      null,
      '---\nname: project-supersessions\ndescription: Auditable log of superseded project beliefs\n---\n# Superseded Beliefs\n\n- [SUPERSEDED] Dropped `## Legacy Belief` from [[projects/project/system/conventions.md]] because the updated rule replaced it.\n',
      [],
    )
    const supersededCommit = f.store.integrate(vAuditableSupersede)
    assert.ok('revision' in supersededCommit)

    // Read-only palace inspection verifies hierarchy, retention flags, links, views, episodes and zero mutation
    const revBeforePalace = f.store.snapshot().revision
    const viewsBeforePalace = f.store.doctor('project').views
    const palace = f.store.palace('project')
    assert.equal(palace.revision, revBeforePalace)
    assert.equal(palace.project, 'project')
    assert.equal(palace.healthy, true, 'detail broken links are advisory')
    assert.equal(palace.coverage.criticalBrokenLinksTotal, 0)
    assert.equal(palace.coverage.advisoryBrokenLinksTotal, 1)
    assert.ok(palace.layers.core.includes('Core.md'))
    assert.ok(palace.layers.system.includes('system/persona.md'))
    assert.ok(palace.layers.projectSystem.includes('projects/project/system/conventions.md'))
    assert.ok(palace.layers.projectReference.includes('projects/project/reference/supersessions.md'))
    assert.ok(palace.layers.archives.some((p) => p.startsWith(archivePrefix)))
    const convFileEntry = palace.files.find(
      (entry) => entry.path === 'projects/project/system/conventions.md',
    )
    assert.ok(convFileEntry)
    assert.equal(convFileEntry.protectedRetention, true)
    assert.equal(convFileEntry.alwaysLoaded, true)
    const superFileEntry = palace.files.find(
      (entry) => entry.path === 'projects/project/reference/supersessions.md',
    )
    assert.ok(superFileEntry)
    assert.equal(superFileEntry.protectedRetention, false)
    assert.equal(superFileEntry.alwaysLoaded, false)
    assert.ok(superFileEntry.links?.includes('projects/project/system/conventions.md'))
    assert.ok(
      palace.brokenLinks.some(
        (b) =>
          b.source === 'projects/project/reference/notes.md' && b.target === 'reference/missing-target.md',
      ),
    )
    assert.equal(palace.views.total, viewsBeforePalace)
    assert.ok(palace.views.committed >= 1)
    assert.ok(palace.views.cancelled >= 1)
    assert.equal(palace.coverage.complete, true)
    assert.equal(palace.coverage.brokenLinksTotal, 1)
    assert.equal(f.store.snapshot().revision, revBeforePalace)
    assert.equal(f.store.doctor('project').views, viewsBeforePalace)
  } finally {
    f.close()
  }
})

test('palace exhaustively reports advisory links beyond 64 files and refuses healthy on uninspected content', () => {
  const f = fixture()
  try {
    const configPath = join(f.root, 'config.json')
    const cfg = JSON.parse(readFileSync(configPath, 'utf8'))
    writeFileSync(configPath, `${JSON.stringify({ ...cfg, totalBytes: 8388608 })}\n`)

    const primary = createMemoryStore(f.root, () => {}, 'primary')
    const v = primary.createView('project', 120000, true)
    // Seed 70 archive files that sort lexicographically before projects/, reference/, and system/
    for (let i = 0; i < 70; i++) {
      const idx = String(i).padStart(2, '0')
      primary.edit(
        v,
        `archives/legacy-v1-000000/global/arch-${idx}.md`,
        null,
        `# Archive ${idx}\nHistorical content ${idx}.\n`,
        [],
      )
    }
    // Seed a shared-primary foreign project system file
    primary.edit(
      v,
      'projects/other/system/foreign.md',
      null,
      '---\nname: other-foreign\ndescription: Foreign project system file visible in shared palace\n---\n# Foreign Project\n\n- Visible in shared primary palace.\n',
      [],
    )
    // Seed 64 reference files so total non-archive files exceed 65 (Core.md + index.md + foreign.md + 64 refs + zz-last.md = 68 non-archive files)
    for (let i = 0; i < 64; i++) {
      const idx = String(i).padStart(2, '0')
      primary.edit(
        v,
        `reference/ref-${idx}.md`,
        null,
        `---\nname: ref-${idx}\ndescription: Reference topic ${idx}\n---\n# Reference ${idx}\n\n- Valid link to [[Core.md]].\n`,
        [],
      )
    }
    // Last non-archive file in lexicographical order (68th non-archive file) has a broken link
    primary.edit(
      v,
      'system/human/zz-last.md',
      null,
      '---\nname: human-zz-last\ndescription: Last non-archive file after 65+ files\n---\n# Last File\n\n- Broken reference to [[reference/missing-68th-target.md]].\n',
      [],
    )
    const committed = primary.integrate(v)
    assert.ok('revision' in committed)

    const palace = primary.palace('project')
    assert.equal(palace.coverage.nonArchiveFiles, 68)
    assert.equal(palace.coverage.inspectedFiles, 68)
    assert.equal(palace.coverage.totalFiles, 138)
    assert.equal(palace.coverage.complete, true)
    assert.equal(palace.healthy, true, 'late detail broken link is advisory but still reported')
    assert.equal(palace.coverage.criticalBrokenLinksTotal, 0)
    assert.equal(palace.coverage.advisoryBrokenLinksTotal, 1)
    assert.equal(palace.coverage.brokenLinksTotal, 1)
    assert.deepEqual(palace.brokenLinks, [
      { source: 'system/human/zz-last.md', target: 'reference/missing-68th-target.md' },
    ])

    // Verify archive-heavy ordering did not displace non-archive files from palace.files
    const firstArchiveIdx = palace.files.findIndex((entry) => entry.path.startsWith('archives/'))
    const lastEntryIdx = palace.files.findIndex((entry) => entry.path === 'system/human/zz-last.md')
    const foreignEntry = palace.files.find((entry) => entry.path === 'projects/other/system/foreign.md')
    assert.ok(lastEntryIdx >= 0, '68th non-archive file metadata is present in palace.files')
    assert.ok(
      firstArchiveIdx === -1 || lastEntryIdx < firstArchiveIdx,
      'all non-archive files precede archives in palace.files',
    )
    assert.equal(palace.files[lastEntryIdx].name, 'human-zz-last')
    assert.equal(palace.files[lastEntryIdx].alwaysLoaded, true)
    const projection = f.store.projection('project')
    assert.match(projection.system?.['system/human/zz-last.md'] ?? '', /# Last File/)
    assert.equal(projection.projectSystem?.['projects/other/system/foreign.md'], undefined)
    assert.equal(
      palace.budget.alwaysLoadedBytes,
      Buffer.byteLength(projection.core) +
        Buffer.byteLength(projection.index) +
        Object.values(projection.system ?? {}).reduce((sum, text) => sum + Buffer.byteLength(text), 0) +
        Object.values(projection.projectSystem ?? {}).reduce((sum, text) => sum + Buffer.byteLength(text), 0),
    )
    assert.ok(foreignEntry, 'shared-primary palace exposes foreign project file')
    assert.equal(foreignEntry.layer, 'projectSystem')
    assert.equal(foreignEntry.alwaysLoaded, false)

    // Fix the advisory link and verify exhaustive diagnostics clear
    const vFix = f.store.createView('project')
    const lastRead = f.store.read(vFix, 'system/human/zz-last.md')
    assert.ok('hash' in lastRead && lastRead.hash)
    f.store.edit(
      vFix,
      'system/human/zz-last.md',
      lastRead.hash,
      '---\nname: human-zz-last\ndescription: Last non-archive file after 65+ files\n---\n# Last File\n\n- Fixed reference to [[reference/ref-00.md]].\n',
      [],
    )
    f.store.integrate(vFix)
    const healthyPalace = f.store.palace('project')
    assert.equal(healthyPalace.coverage.complete, true)
    assert.equal(healthyPalace.coverage.brokenLinksTotal, 0)
    assert.equal(healthyPalace.healthy, true)

    // Direct buildMemoryPalace check: uninspected non-archive file must set coverage.complete=false and healthy=false
    const partialPalace = buildMemoryPalace({
      revision: healthyPalace.revision,
      project: 'project',
      config: f.store.config(),
      activePaths: ['Core.md', 'index.md', 'system/human/zz-last.md'],
      fileSizes: { 'Core.md': 20, 'index.md': 20, 'system/human/zz-last.md': 40 },
      fileSources: { 'Core.md': [], 'index.md': [], 'system/human/zz-last.md': [] },
      fileTexts: { 'Core.md': '# Core\n', 'index.md': '# Index\n' },
      views: healthyPalace.views,
      episodes: healthyPalace.episodes,
      tombstones: healthyPalace.tombstones,
      pendingOperations: [],
    })
    assert.equal(partialPalace.coverage.complete, false)
    assert.equal(partialPalace.coverage.inspectedFiles, 2)
    assert.equal(partialPalace.coverage.nonArchiveFiles, 3)
    assert.equal(
      partialPalace.healthy,
      false,
      'uninspected non-archive content must never report healthy=true',
    )
  } finally {
    f.close()
  }
})

test('read_only YAML frontmatter protects locked files and blocks agent mutation of read_only field', () => {
  const f = fixture()
  try {
    const primary = createMemoryStore(f.root, () => {}, 'primary')
    // Seed a locked file and an unlocked file with read_only: false directly via initial view before read_only is set
    mkdirSync(join(f.root, 'reference'), { recursive: true })
    writeFileSync(
      join(f.root, 'reference/locked-policy.md'),
      '---\nname: locked-policy\ndescription: Locked reference\nread_only: true\n---\n# Locked\n\nOriginal locked text.\n',
    )
    writeFileSync(
      join(f.root, 'reference/unlocked-policy.md'),
      '---\nname: unlocked-policy\ndescription: Unlocked reference\nread_only: false\n---\n# Unlocked\n\nOriginal unlocked text.\n',
    )
    const ledgerPath = join(f.root, '.memory.json')
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'))
    ledger.sources['reference/locked-policy.md'] = []
    ledger.sources['reference/unlocked-policy.md'] = []
    writeFileSync(ledgerPath, `${JSON.stringify(ledger)}\n`)
    execFileSync(
      'git',
      ['add', 'reference/locked-policy.md', 'reference/unlocked-policy.md', '.memory.json'],
      {
        cwd: f.root,
      },
    )
    execFileSync('git', ['commit', '-m', 'Seed read_only fixtures'], { cwd: f.root })

    const v = primary.createView('project')
    const lockedRead = primary.read(v, 'reference/locked-policy.md')
    assert.ok('hash' in lockedRead && lockedRead.hash)
    assert.throws(
      () =>
        primary.edit(
          v,
          'reference/locked-policy.md',
          lockedRead.hash,
          '---\nname: locked-policy\ndescription: Locked reference\nread_only: true\n---\n# Locked\n\nModified.\n',
          [],
        ),
      /reference\/locked-policy\.md: file is read_only and cannot be modified/,
    )
    assert.throws(
      () => primary.edit(v, 'reference/locked-policy.md', lockedRead.hash, null, []),
      /reference\/locked-policy\.md: file is read_only and cannot be modified/,
    )

    // Reject agent adding read_only to a new file
    assert.throws(
      () =>
        primary.edit(
          v,
          'reference/new-readonly.md',
          null,
          '---\nname: new-readonly\ndescription: New file\nread_only: false\n---\n# New\n',
          [],
        ),
      /reference\/new-readonly\.md: 'read_only' is a protected field and cannot be set by the agent/,
    )

    const unlockedRead = primary.read(v, 'reference/unlocked-policy.md')
    assert.ok('hash' in unlockedRead && unlockedRead.hash)
    // Reject changing read_only: false -> true
    assert.throws(
      () =>
        primary.edit(
          v,
          'reference/unlocked-policy.md',
          unlockedRead.hash,
          '---\nname: unlocked-policy\ndescription: Unlocked reference\nread_only: true\n---\n# Unlocked\n\nOriginal unlocked text.\n',
          [],
        ),
      /reference\/unlocked-policy\.md: 'read_only' is a protected field and cannot be changed by the agent/,
    )
    // Reject removing read_only field
    assert.throws(
      () =>
        primary.edit(
          v,
          'reference/unlocked-policy.md',
          unlockedRead.hash,
          '---\nname: unlocked-policy\ndescription: Unlocked reference\n---\n# Unlocked\n\nOriginal unlocked text.\n',
          [],
        ),
      /reference\/unlocked-policy\.md: 'read_only' is a protected field and cannot be removed by the agent/,
    )
    // Allow modifying content when read_only: false is preserved
    const updatedHash = primary.edit(
      v,
      'reference/unlocked-policy.md',
      unlockedRead.hash,
      '---\nname: unlocked-policy\ndescription: Unlocked reference\nread_only: false\n---\n# Unlocked\n\nUpdated body.\n',
      [],
    )
    assert.equal(typeof updatedHash, 'string')
  } finally {
    f.close()
  }
})

test('initProject and migrateV2 automatically upgrade legacy v1 config budgets', () => {
  const f = fixture()
  try {
    const primary = createMemoryStore(f.root, () => {}, 'primary')
    const configPath = join(f.root, 'config.json')
    const initial = JSON.parse(readFileSync(configPath, 'utf8'))
    writeFileSync(
      configPath,
      `${JSON.stringify({
        ...initial,
        coreBytes: 8192,
        indexBytes: 2048,
        fileBytes: 8192,
        totalBytes: 65536,
      })}\n`,
      { mode: 0o600 },
    )
    const v = primary.createView('project')
    const coreRead = primary.read(v, 'Core.md')
    assert.ok('hash' in coreRead && coreRead.hash)
    primary.edit(v, 'Core.md', coreRead.hash, `# Core\n\n${'x'.repeat(8150)}\n`, [])
    primary.integrate(v)

    const initResult = primary.initProject('project')
    assert.equal(initResult.initialized, true)
    assert.equal(initResult.changed, 3)
    const migrated = primary.migrateV2('project')
    assert.ok(migrated.migrated.includes('system/persona.md'))

    const upgraded = primary.config()
    assert.equal(upgraded.coreBytes, 32768)
    assert.equal(upgraded.indexBytes, 8192)
    assert.equal(upgraded.fileBytes, 262144)
    assert.equal(upgraded.totalBytes, 8388608)
  } finally {
    f.close()
  }
})
