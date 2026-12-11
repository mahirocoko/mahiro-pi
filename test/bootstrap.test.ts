import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createHash } from 'node:crypto'
import childProcess, { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import type { BootstrapPlan, BootstrapRequest } from '../lib/bootstrap.ts'
import {
  inspectBootstrap as inspectActiveBootstrap,
  applyBootstrap as applyActiveBootstrap,
  readBootstrapFile as readActiveBootstrapFile,
} from '../lib/bootstrap.ts'
import { CONTINUITY_FILE_MAX_BYTES } from '../lib/continuity/store.ts'
import { createMemoryStore } from '../lib/agent-memory/store.ts'
import { stageBootstrapCandidate } from './bootstrap-candidate-fixture.ts'
const candidate = await stageBootstrapCandidate({ skills: true })
const {
  applyBootstrap,
  assertBootstrapNativeContract: assertBootstrapModsContract,
  bootstrapSummary,
  hashBootstrapNativePayload,
  inspectBootstrap,
  readBootstrapFile,
  readBootstrapRequest,
} = candidate.bootstrap
import { setupTarget } from '../lib/setup.ts'
import { featureCapability } from '../lib/feature-data.ts'
import { cleanupStateFixtures, createStateFixture } from '../scripts/lib/test-state.mjs'

const activeProduct = resolve(import.meta.dirname, '..')
const product = candidate.primary
test('actual authoring graph previews guarded installation without profile writes', () => {
  const agentDir = join(candidate.root, 'actual-root-preview')
  const plan = inspectActiveBootstrap({
    version: 1,
    dependencyModules: candidate.modules,
    agentDir,
    sources: { pi: activeProduct },
    components: { packages: true, roles: true, featureData: true },
  })
  assert.ok(plan.changes.some((c) => c.kind === 'rtk-default'))
  const permission = JSON.parse(plan.changes.find((c) => c.path === setupTarget(agentDir))!.next).permission
  const ownUI = featureCapability('own_ui_state', join(agentDir, 'preferences/own-ui'))
  assert.deepEqual(
    Object.keys(permission).filter((key) => key.startsWith('own_ui_state')),
    [ownUI],
  )
  assert.equal(permission[ownUI], 'allow')
  const usage = featureCapability('usage_state', join(agentDir, 'preferences/usage'))
  assert.deepEqual(
    Object.keys(permission).filter((key) => key.startsWith('usage_state')),
    [usage],
  )
  assert.equal(permission[usage], 'allow')
  assert.equal(Object.hasOwn(permission, 'mh_usage'), false)
  assert.equal(Object.hasOwn(permission, 'mh_ui'), false)
  assert.ok(
    !plan.changes.some((c) => c.path.includes('preferences/own-ui')),
    'installation grants but never seeds own-UI preferences',
  )
  assert.equal(existsSync(agentDir), false)
})
test('native basic bootstrap composes one config publication and rejects stale CAS', () => {
  const root = mkdtempSync(join(candidate.root, 'basic-policy-'))
  try {
    for (const featureData of [false, true]) {
      const agentDir = join(root, featureData ? 'combined' : 'native-only')
      const request: BootstrapRequest = {
        version: 1,
        dependencyModules: candidate.modules,
        agentDir,
        sources: { pi: activeProduct },
        components: {
          nativeBasicFilePolicy: true,
          ...(featureData
            ? {
                packages: true,
                roles: true,
                featureData: true,
                skillPolicy: true,
              }
            : {}),
        },
      }
      const plan = inspectActiveBootstrap(request)
      const target = setupTarget(agentDir)
      assert.equal(plan.changes.filter((c) => c.path === target).length, 1)
      assert.equal(plan.skillPolicy !== null, featureData)
      assert.equal(existsSync(agentDir), false)
      const receipt = applyActiveBootstrap(plan, plan.digest)
      assert.equal(receipt.status, 'completed')
      assert.equal(receipt.steps.filter((s: any) => s.path === target).length, 1)
      assert.equal(receipt.nativeBasicFilePolicy.status, 'added')
      assert.equal(Object.hasOwn(receipt.nativeBasicFilePolicy, 'next'), false)
      const config = JSON.parse(readFileSync(target, 'utf8'))
      assert.equal(config.permission.path_read['.env'], 'deny')
      assert.equal(config.permission.skill, featureData ? 'allow' : undefined)
      assert.equal(lstatSync(target).mode & 0o777, 0o600)
      const stale = inspectActiveBootstrap(request)
      writeFileSync(target, JSON.stringify({ ...config, yoloMode: true }), {
        mode: 0o600,
      })
      assert.throws(() => applyActiveBootstrap(stale, stale.digest), /stale/)
      assert.equal(JSON.parse(readFileSync(target, 'utf8')).yoloMode, true)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('native basic CLI opt-in previews only an explicitly disposable agent directory', () => {
  const root = mkdtempSync(join(candidate.root, 'basic-cli-'))
  const agentDir = join(root, 'agent')
  // A malformed existing root would trigger memory validation; absent root is a
  // disposable neutral-scaffold preview, never a real-profile install.
  try {
    for (const enabled of [false, true]) {
      const result = spawnSync(
        process.execPath,
        [
          join(activeProduct, 'scripts/cli/install.mjs'),
          '--agent-dir',
          agentDir,
          '--preview',
          ...(enabled ? ['--native-basic-file-policy'] : []),
        ],
        {
          cwd: activeProduct,
          encoding: 'utf8',
          env: { ...process.env, MAHIRO_PI_TEST_MODULES: candidate.modules },
          timeout: 60000,
        },
      )
      assert.equal(result.status, 0, result.stderr)
      const summary = JSON.parse(result.stdout)
      assert.equal(summary.nativeBasicFilePolicy?.status ?? null, enabled ? 'added' : null)
      assert.equal(summary.skillPolicy, null)
      assert.equal(Object.hasOwn(summary.nativeBasicFilePolicy ?? {}, 'next'), false)
      assert.equal(existsSync(agentDir), false)
    }
    assert.throws(
      () =>
        inspectActiveBootstrap({
          version: 1,
          dependencyModules: candidate.modules,
          agentDir,
          sources: { pi: activeProduct },
          components: { nativeBasicFilePolicy: false },
        } as any),
      /Unsupported component/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

const fixtures = join(product, '.agent-state/runtime/bootstrap-tests')
mkdirSync(fixtures, { recursive: true, mode: 0o700 })
const fixture = (run: (root: string, request: BootstrapRequest) => void) => {
  const root = mkdtempSync(join(fixtures, 'case-'))
  const request: BootstrapRequest = {
    version: 1,
    dependencyModules: candidate.modules,
    agentDir: join(root, 'agent'),
    sources: {
      pi: product,
      skills: resolve(product, '../mahiro-skills'),
    },
    components: {
      packages: true,
      roles: true,
      skills: ['recap'],
      skillPolicy: true,
    },
  }
  try {
    run(root, request)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
const put = (path: string, value: unknown) => {
  mkdirSync(resolve(path, '..'), { recursive: true, mode: 0o700 })
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 })
}
const parse = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const prerequisites =
  existsSync(
    join(process.env.MAHIRO_PI_TEST_MODULES ?? join(product, 'node_modules'), '@gotgenes/pi-subagents'),
  ) && spawnSync('bun', ['--version'], { encoding: 'utf8' }).status === 0
const localTest = (name: string, fn: () => void) =>
  test(
    name,
    {
      skip: !prerequisites && 'private canonical Mods/Bun prerequisites absent',
    },
    fn,
  )

localTest(
  'bootstrap actually applies an empty disposable profile; rerun is byte-idempotent except explicit receipts',
  () =>
    fixture((root, r) => {
      const plan = inspectBootstrap(r)
      assert.equal(existsSync(r.agentDir), false, 'plan writes nothing')
      assert.ok(plan.dependencies.subagents.includes('patch_hash='))
      const summary = bootstrapSummary(plan)
      assert.equal(summary.atomicAcrossOwners, false)
      const receipt = applyBootstrap(plan, plan.digest)
      assert.equal(receipt.status, 'completed')
      assert.ok(receipt.steps.every((s: any) => s.status === 'completed'))
      const settings = parse(join(r.agentDir, 'settings.json'))
      assert.deepEqual(settings.packages, [
        join(candidate.modules, '@gotgenes/pi-permission-system'),
        join(candidate.modules, '@gotgenes/pi-subagents'),
        product,
      ])
      assert.deepEqual(
        parse(join(r.agentDir, 'extensions/pi-subagents/config.json')).excludedExtensionPackages,
        [join(candidate.modules, '@gotgenes/pi-subagents')],
      )
      assert.deepEqual(parse(setupTarget(r.agentDir)), {
        permission: { skill: 'allow' },
      })
      assert.equal(
        readFileSync(join(r.agentDir, 'agents/managed-memory-writer.md'), 'utf8'),
        readFileSync(join(product, 'agents/managed-memory-writer.md'), 'utf8'),
      )
      assert.equal(
        parse(join(r.agentDir, '.mahiro-skills/receipts/global-pi.json')).installedSkills.includes('recap'),
        true,
      )
      for (const path of [r.agentDir, join(r.agentDir, 'agents')])
        assert.equal(lstatSync(path).mode & 0o777, 0o700)
      for (const path of [
        join(r.agentDir, 'settings.json'),
        join(r.agentDir, 'agents/memory-reflector.md'),
        receipt.receiptPath,
      ])
        assert.equal(lstatSync(path).mode & 0o777, 0o600)
      const before = readFileSync(join(r.agentDir, '.mahiro-skills/receipts/global-pi.json'), 'utf8')
      const rerun = inspectBootstrap(r)
      const again = applyBootstrap(rerun, rerun.digest)
      assert.ok(again.steps.every((s: any) => s.result.changed === false))
      assert.equal(readFileSync(join(r.agentDir, '.mahiro-skills/receipts/global-pi.json'), 'utf8'), before)
      assert.equal(readdirSync(join(r.agentDir, 'agents')).length, 3)
      assert.equal(existsSync(join(r.agentDir, 'auth.json')), false)
      assert.equal(existsSync(join(r.agentDir, 'AGENTS.md')), false)
      assert.equal(existsSync(join(r.agentDir, 'memory')), false)
    }),
)

localTest(
  'bootstrap preserves defaults, personal roster, unrelated settings, denies, ordered skill rules and yolo=true',
  () =>
    fixture((_root, r) => {
      const settings = {
        defaultProvider: 'unchanged',
        defaultModel: 'unchanged-model',
        defaultThinkingLevel: 'high',
        packages: ['/unrelated/local-package'],
        customProperty: { untouched: true },
      }
      put(join(r.agentDir, 'settings.json'), settings)
      chmodSync(join(r.agentDir, 'settings.json'), 0o640)
      put(join(r.agentDir, 'agents/personal.md'), 'personal role unchanged\n')
      put(join(r.agentDir, 'extensions/pi-subagents/config.json'), {
        maxConcurrentAgents: 2,
        excludedExtensionPackages: ['/unrelated/package'],
      })
      const permission = {
        yoloMode: true,
        authorizerChain: [],
        permission: {
          '*': 'deny',
          bash: 'deny',
          skill: { 'dangerous-*': { action: 'deny', reason: 'keep reason' } },
        },
      }
      put(setupTarget(r.agentDir), permission)
      const plan = inspectBootstrap(r)
      const receipt = applyBootstrap(plan, plan.digest)
      const next = parse(join(r.agentDir, 'settings.json'))
      delete next.packages
      const { packages: _packages, ...rest } = settings
      assert.deepEqual(next, rest)
      assert.equal(lstatSync(join(r.agentDir, 'settings.json')).mode & 0o777, 0o640)
      assert.equal(readFileSync(join(r.agentDir, 'agents/personal.md'), 'utf8'), 'personal role unchanged\n')
      const policy = parse(setupTarget(r.agentDir))
      assert.equal(policy.yoloMode, true)
      assert.equal(policy.permission['*'], 'deny')
      assert.equal(policy.permission.bash, 'deny')
      assert.deepEqual(Object.keys(policy.permission.skill), ['*', 'dangerous-*'])
      assert.equal(policy.permission.skill['dangerous-*'].reason, 'keep reason')
      assert.ok(receipt.steps.some((s: any) => s.result.backup))
      assert.ok(
        receipt.steps
          .filter((s: any) => s.result.backup)
          .every((s: any) => (lstatSync(s.result.backup).mode & 0o777) === 0o600),
      )
    }),
)

localTest(
  'bootstrap refuses stale target/config/role/skill receipt and tampered reviewed bytes before writes',
  () => {
    for (const kind of ['settings', 'config', 'role', 'skill', 'tampered'])
      fixture((_root, r) => {
        const plan = inspectBootstrap(r)
        if (kind === 'settings') put(join(r.agentDir, 'settings.json'), { theme: 'new-user-edit' })
        if (kind === 'config') put(setupTarget(r.agentDir), { yoloMode: true })
        if (kind === 'role') put(join(r.agentDir, 'agents/git-commit.md'), 'different role\n')
        if (kind === 'skill') put(join(r.agentDir, 'skills/recap/SKILL.md'), 'unowned skill\n')
        if (kind === 'tampered') plan.changes[0].next = '{}\n'
        assert.throws(() => applyBootstrap(plan, plan.digest))
        assert.equal(existsSync(join(r.agentDir, '.mahiro-bootstrap')), false)
      })
  },
)

localTest('bootstrap detects post-review target races and records completed/failed/not-attempted steps', () =>
  fixture((_root, r) => {
    const plan = inspectBootstrap(r)
    let caught: any
    try {
      applyBootstrap(plan, plan.digest, {
        beforeStep: (kind: string) => {
          if (kind === 'children')
            put(join(r.agentDir, 'extensions/pi-subagents/config.json'), {
              concurrentEdit: true,
            })
        },
      })
    } catch (error) {
      caught = error
    }
    assert.ok(caught?.receipt)
    assert.equal(caught.receipt.status, 'partial-or-failed')
    assert.equal(caught.receipt.steps[0].status, 'completed')
    assert.equal(caught.receipt.steps[1].status, 'failed')
    assert.ok(caught.receipt.steps.slice(2).every((s: any) => s.status === 'not-attempted'))
    assert.equal(parse(join(r.agentDir, 'extensions/pi-subagents/config.json')).concurrentEdit, true)
    assert.deepEqual(parse(caught.receipt.receiptPath), caught.receipt)
  }),
)

localTest(
  'bootstrap temporary-write/fsync failure cleans owned temporary and retains accurate private backup evidence',
  () =>
    fixture((_root, r) => {
      put(join(r.agentDir, 'settings.json'), { theme: 'preserved' })
      const plan = inspectBootstrap(r),
        original = readFileSync(join(r.agentDir, 'settings.json'), 'utf8')
      const saved = fs.fsyncSync
      let calls = 0
      let caught: any
      try {
        fs.fsyncSync = (fd) => {
          if (++calls === 2) throw new Error('Injected temporary fsync failure')
          return saved(fd)
        }
        syncBuiltinESMExports()
        try {
          applyBootstrap(plan, plan.digest)
        } catch (error) {
          caught = error
        }
      } finally {
        fs.fsyncSync = saved
        syncBuiltinESMExports()
      }
      assert.equal(caught.receipt.steps[0].status, 'failed')
      const recovery = caught.receipt.steps[0].ownerReceipt
      assert.equal(recovery.publication, 'not-published')
      assert.equal(recovery.changed, false)
      assert.equal(readFileSync(recovery.backup, 'utf8'), original)
      assert.equal(lstatSync(recovery.backup).mode & 0o777, 0o600)
      assert.equal(recovery.residualTemporary, null)
      assert.equal(readFileSync(join(r.agentDir, 'settings.json'), 'utf8'), original)
      assert.ok(!readdirSync(r.agentDir).some((name) => name.endsWith('.tmp')))
    }),
)

localTest('bootstrap migrates only the exact prior canonical reflector on reviewed roles install', () => {
  fixture((_root, r) => {
    r.components = { roles: true }
    const reflector = join(r.agentDir, 'agents/memory-reflector.md')
    const current = readFileSync(join(product, 'agents/memory-reflector.md'), 'utf8')
    const prior = current.replace(
      'thinking: medium\nlocked: true\n',
      'model: openai/gpt-6.1-sol\nthinking: medium\nlocked: true\n',
    )
    assert.notEqual(prior, current)
    put(reflector, prior)
    const preview = inspectBootstrap(r)
    assert.equal(readFileSync(reflector, 'utf8'), prior)
    const migration = preview.changes.find((change: any) => change.path === reflector)!
    assert.equal(migration.before?.text, prior)
    assert.equal(migration.next, current)
    applyBootstrap(preview, preview.digest)
    assert.equal(readFileSync(reflector, 'utf8'), current)
    assert.equal(
      inspectBootstrap(r).changes.find((change: any) => change.path === reflector)?.before?.text,
      current,
    )
  })
  fixture((_root, r) => {
    r.components = { roles: true }
    const reflector = join(r.agentDir, 'agents/memory-reflector.md')
    const current = readFileSync(join(product, 'agents/memory-reflector.md'), 'utf8')
    const prior = current.replace(
      'thinking: medium\nlocked: true\n',
      'model: openai/gpt-6.1-sol\nthinking: medium\nlocked: true\n',
    )
    put(reflector, prior)
    const preview = inspectBootstrap(r)
    put(reflector, `${prior}\n`)
    assert.throws(() => applyBootstrap(preview, preview.digest), /role differs|stale/)
    assert.throws(() => inspectBootstrap(r), /role differs/)
    assert.equal(readFileSync(reflector, 'utf8'), `${prior}\n`)
  })
})

localTest(
  'bootstrap rejects role/skill collisions and modified receipt-managed skills without overwrite',
  () => {
    fixture((_root, r) => {
      put(join(r.agentDir, 'agents/memory-reflector.md'), 'edited role\n')
      assert.throws(() => inspectBootstrap(r), /role differs/)
    })
    fixture((_root, r) => {
      put(join(r.agentDir, 'skills/recap/SKILL.md'), 'unowned skill\n')
      assert.throws(() => inspectBootstrap(r), /collision/)
    })
    fixture((_root, r) => {
      const p = inspectBootstrap(r)
      applyBootstrap(p, p.digest)
      put(join(r.agentDir, 'skills/recap/SKILL.md'), 'edited skill\n')
      assert.throws(() => inspectBootstrap(r), /conflicts/)
    })
  },
)

localTest(
  'bootstrap blocks filtered packages, alternate provenance and child exclusions of guards/permissions',
  () => {
    for (const packages of [
      [{ source: product, extensions: [] }],
      ['npm:@gotgenes/pi-subagents@26.0.2'],
      ['../mahiro-pi'],
    ])
      fixture((_root, r) => {
        put(join(r.agentDir, 'settings.json'), { packages })
        assert.throws(() => inspectBootstrap(r))
      })
    for (const exclusion of [product, '/stale/pi-subagents'])
      fixture((_root, r) => {
        put(join(r.agentDir, 'extensions/pi-subagents/config.json'), {
          excludedExtensionPackages: [exclusion],
        })
        assert.throws(() => inspectBootstrap(r))
      })
  },
)

test('package locators and child exclusion survive replacement of a disposable pnpm owner', () => {
  fixture((root, r) => {
    r.components = { packages: true }
    const link = join(candidate.modules, '@gotgenes/pi-permission-system')
    const originalTarget = fs.readlinkSync(link)
    const oldOwner = join(root, 'old-permission-owner')
    const newOwner = join(root, 'new-permission-owner')
    fs.cpSync(fs.realpathSync(link), oldOwner, { recursive: true, dereference: false })
    fs.cpSync(oldOwner, newOwner, { recursive: true, dereference: false })
    const retarget = (owner: string) => {
      fs.unlinkSync(link)
      symlinkSync(owner, link, 'dir')
    }
    try {
      retarget(oldOwner)
      const before = inspectBootstrap(r)
      assert.equal(before.dependencies.permissions, oldOwner)
      applyBootstrap(before, before.digest)
      const settingsPath = join(r.agentDir, 'settings.json')
      const settingsBytes = readFileSync(settingsPath, 'utf8')
      assert.equal(parse(settingsPath).packages[0], link)
      const childPath = join(r.agentDir, 'extensions/pi-subagents/config.json')
      assert.deepEqual(parse(childPath).excludedExtensionPackages, [
        join(candidate.modules, '@gotgenes/pi-subagents'),
      ])
      retarget(newOwner)
      rmSync(oldOwner, { recursive: true })
      assert.equal(existsSync(oldOwner), false)
      assert.equal(parse(join(parse(settingsPath).packages[0], 'package.json')).version, '46.1.1')
      const after = inspectBootstrap(r)
      assert.equal(after.dependencies.permissions, newOwner)
      applyBootstrap(after, after.digest)
      assert.equal(readFileSync(settingsPath, 'utf8'), settingsBytes)
      assert.deepEqual(parse(childPath).excludedExtensionPackages, [
        join(candidate.modules, '@gotgenes/pi-subagents'),
      ])
    } finally {
      retarget(originalTarget)
    }
  })
})

test('git-commit package skill defaults included, preserves exclusion and obeys explicit selections', () => {
  fixture((_root, r) => {
    r.components = { packages: true, roles: true }
    const settings = join(r.agentDir, 'settings.json')
    const exclusion = { source: product, skills: ['-skills/git-commit'] }
    const preview = () => {
      const before = existsSync(settings) ? readFileSync(settings, 'utf8') : null
      const plan: BootstrapPlan = inspectBootstrap(r)
      assert.equal(existsSync(settings) ? readFileSync(settings, 'utf8') : null, before)
      assert.ok(plan.changes.some((c) => c.path === join(r.agentDir, 'agents/git-commit.md')))
      const packages = JSON.parse(plan.changes.find((c) => c.path === settings)!.next).packages
      assert.deepEqual(packages.slice(-3, -1), [
        join(candidate.modules, '@gotgenes/pi-permission-system'),
        join(candidate.modules, '@gotgenes/pi-subagents'),
      ])
      return packages.at(-1)
    }
    assert.equal(preview(), product)
    assert.equal(existsSync(r.agentDir), false)
    for (const existing of [product, exclusion]) {
      put(settings, { packages: ['/unrelated/local-package', existing], quietStartup: true })
      const original = readFileSync(settings, 'utf8')
      delete r.components.gitCommitSkill
      assert.deepEqual(preview(), existing)
      r.components.gitCommitSkill = 'exclude'
      assert.deepEqual(preview(), exclusion)
      const excludedPlan = inspectBootstrap(r)
      applyBootstrap(excludedPlan, excludedPlan.digest)
      assert.deepEqual(parse(settings).packages.at(-1), exclusion)
      assert.equal(parse(settings).packages[0], '/unrelated/local-package')
      assert.equal(parse(settings).quietStartup, true)
      r.components.gitCommitSkill = 'include'
      assert.equal(preview(), product)
      const includedPlan = inspectBootstrap(r)
      applyBootstrap(includedPlan, includedPlan.digest)
      assert.equal(parse(settings).packages.at(-1), product)
      put(settings, original)
    }
  })
})

test('git-commit skill selection is closed and cannot sanitize unsupported package filters', () => {
  fixture((_root, r) => {
    const settings = join(r.agentDir, 'settings.json')
    const exclusion = { source: product, skills: ['-skills/git-commit'] }
    for (const entry of [
      { ...exclusion, extensions: [] },
      { ...exclusion, themes: [] },
      { ...exclusion, prompts: [] },
      { ...exclusion, autoload: false },
      { ...exclusion, extra: true },
      { ...exclusion, source: relative(r.agentDir, product) },
      { ...exclusion, skills: [] },
      { ...exclusion, skills: ['!skills/git-commit'] },
      { ...exclusion, skills: ['-skills/git-commit', '-skills/other'] },
      { ...exclusion, skills: ['-skills/git-commit', '-skills/git-commit'] },
      { ...exclusion, source: join(candidate.modules, '@gotgenes/pi-subagents') },
      { ...exclusion, source: join(candidate.modules, '@gotgenes/pi-permission-system') },
    ]) {
      put(settings, { packages: [entry] })
      for (const gitCommitSkill of [undefined, 'include', 'exclude'] as const) {
        r.components = { packages: true, ...(gitCommitSkill ? { gitCommitSkill } : {}) }
        assert.throws(() => inspectBootstrap(r), JSON.stringify(entry))
      }
    }
    for (const components of [
      { packages: true, gitCommitSkill: false },
      { packages: true, gitCommitSkill: 'other' },
      { roles: true, gitCommitSkill: 'exclude' },
    ]) {
      r.components = components as any
      assert.throws(() => inspectBootstrap(r), /gitCommitSkill/)
    }
  })
})

test('git-commit skill CLI choices preview without writes and reject conflicting or duplicate arguments', () => {
  const root = mkdtempSync(join(candidate.root, 'git-commit-cli-'))
  const agentDir = join(root, 'agent')
  const run = (flags: string[]) =>
    spawnSync(
      process.execPath,
      [join(activeProduct, 'scripts/cli/install.mjs'), '--agent-dir', agentDir, '--preview', ...flags],
      {
        cwd: activeProduct,
        encoding: 'utf8',
        env: { ...process.env, MAHIRO_PI_TEST_MODULES: candidate.modules },
        timeout: 60000,
      },
    )
  try {
    for (const flags of [[], ['--without-git-commit-skill'], ['--with-git-commit-skill']]) {
      const result = run(flags)
      assert.equal(result.status, 0, result.stderr)
      assert.ok(JSON.parse(result.stdout).steps.some((s: any) => s.kind === 'packages'))
      assert.equal(existsSync(agentDir), false)
    }
    for (const flags of [
      ['--with-git-commit-skill', '--without-git-commit-skill'],
      ['--without-git-commit-skill', '--with-git-commit-skill'],
      ['--without-git-commit-skill', '--without-git-commit-skill'],
      ['--with-git-commit-skill', '--with-git-commit-skill'],
      ['--with-git-commit-skill=include'],
    ]) {
      const result = run(flags)
      assert.equal(result.status, 1)
      assert.match(result.stderr, /Invalid install arguments/)
      assert.equal(existsSync(agentDir), false)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('owned upgrade rejects filtered/unsupported aliases, guard exclusions, symlink owners and dual legacy guards', () => {
  fixture((root, r) => {
    r.components = { packages: true }
    const guard = join(product, 'lib/guards')
    const alias = join(root, 'neutral-owner')
    symlinkSync(product, alias)
    const settings = join(r.agentDir, 'settings.json')
    for (const packages of [
      [{ source: product }],
      [{ source: product, extensions: [] }],
      [{ source: guard, extensions: [] }],
      [
        {
          source: join(candidate.modules, '@gotgenes/pi-subagents'),
          extensions: [],
        },
      ],
      [relative(r.agentDir, join(candidate.modules, '@gotgenes/pi-subagents'))],
      [`${guard}/../guards`],
      [alias],
      [guard, '/unreviewed/legacy/pi-guards'],
      ['npm:@mahirocoko/mahiro-pi'],
    ]) {
      put(settings, { packages })
      assert.throws(() => inspectBootstrap(r), JSON.stringify(packages))
    }
    for (const entry of [
      `-${join(guard, 'bootstrap.ts')}`,
      `+${join(guard, 'bootstrap.ts')}`,
      join(guard, 'index.ts'),
      relative(r.agentDir, join(guard, 'bootstrap.ts')),
      join(alias, 'lib/guards/bootstrap.ts'),
      `${product}-alternate/extension.ts`,
      '!**/guards/*',
    ]) {
      put(settings, { packages: [product, guard], extensions: [entry] })
      assert.throws(() => inspectBootstrap(r), /overrides/)
    }
    // Same-owner metadata is still subject to the bounded safe reader. A hard
    // link must not become an alternate proof of the reviewed guard package.
    const metadata = join(guard, 'package.json')
    const hardlink = join(root, 'guard-metadata-link')
    linkSync(metadata, hardlink)
    try {
      put(settings, { packages: [product, guard] })
      assert.throws(() => inspectBootstrap(r), /Unsafe/)
    } finally {
      fs.unlinkSync(hardlink)
    }
  })
})

test('owned upgrade preserves exact canonical opt-in extensions and strips promoted mahiro-fast without relaxing override checks', () => {
  fixture((root, r) => {
    r.components = { packages: true }
    const settings = join(r.agentDir, 'settings.json')
    const optIns = [
      join(product, 'extensions/mahiro-worker-activity.ts'),
      join(product, 'extensions/mahiro-orchestrator.ts'),
      join(product, 'extensions/mahiro-loop.ts'),
    ]
    const promotedFast = join(product, 'extensions/mahiro-fast.ts')
    const configured = [join(product, 'lib/guards/bootstrap.ts'), ...optIns]
    put(settings, { packages: [product], extensions: [...configured, promotedFast, optIns[1], optIns[2]] })
    const plan: BootstrapPlan = inspectBootstrap(r)
    assert.deepEqual(JSON.parse(plan.changes.find((c) => c.path === settings)!.next).extensions, configured)
    applyBootstrap(plan, plan.digest)
    assert.deepEqual(parse(settings).extensions, configured)

    put(settings, { packages: [product], extensions: [promotedFast] })
    const fastOnlyPlan: BootstrapPlan = inspectBootstrap(r)
    assert.deepEqual(JSON.parse(fastOnlyPlan.changes.find((c) => c.path === settings)!.next).extensions, [])

    put(settings, { packages: [product] })
    const omittedPlan: BootstrapPlan = inspectBootstrap(r)
    const nextWithoutExtensions = JSON.parse(omittedPlan.changes.find((c) => c.path === settings)!.next)
    assert.equal(Object.hasOwn(nextWithoutExtensions, 'extensions'), false)

    const alias = join(root, 'neutral-opt-in-owner')
    symlinkSync(product, alias)
    for (const entry of [
      ...[...optIns, promotedFast].flatMap((entryPath) => [
        `-${entryPath}`,
        `+${entryPath}`,
        `!${entryPath}`,
        relative(r.agentDir, entryPath),
      ]),
      join(alias, 'extensions/mahiro-fast.ts'),
      join(alias, 'extensions/mahiro-loop.ts'),
      join(product, 'extensions/mahiro-agent-memory.ts'),
    ]) {
      put(settings, { packages: [product], extensions: [entry] })
      assert.throws(() => inspectBootstrap(r), /overrides/)
    }
  })
})

test('bootstrap Mods preflight rejects wrong dependency pins, missing patch ownership and reversed guard order', () => {
  const metadata = {
    dependencies: {
      '@gotgenes/pi-subagents': '26.0.2',
      '@gotgenes/pi-permission-system': '46.1.1',
    },
    pi: { extensions: ['./lib/guards/bootstrap.ts', './lib/guards/index.ts'] },
  }
  const permissionHash = 'c'.repeat(64)
  const permissionMapping =
    "'@gotgenes/pi-permission-system@46.1.1': patches/@gotgenes__pi-permission-system@46.1.1.patch"
  const permissionLock = `hash: ${permissionHash}\n    path: patches/@gotgenes__pi-permission-system@46.1.1.patch`
  const hash = 'a'.repeat(64),
    workspace = "'@gotgenes/pi-subagents@26.0.2': patches/@gotgenes__pi-subagents@26.0.2.patch",
    lock = `hash: ${hash}`
  assert.doesNotThrow(() => assertBootstrapModsContract(metadata, workspace, lock, hash))
  assert.doesNotThrow(() =>
    assertBootstrapModsContract(
      metadata,
      `${workspace}\n${permissionMapping}`,
      `${lock}\n${permissionLock}`,
      hash,
      permissionHash,
    ),
  )
  assert.throws(
    () =>
      assertBootstrapModsContract(metadata, workspace, `${lock}\n${permissionLock}`, hash, permissionHash),
    /provenance/,
  )
  assert.throws(
    () =>
      assertBootstrapModsContract(metadata, `${workspace}\n${permissionMapping}`, lock, hash, permissionHash),
    /provenance/,
  )
  assert.throws(
    () =>
      assertBootstrapModsContract(
        metadata,
        `${workspace}\n${permissionMapping}`,
        `${lock}\n${permissionLock}`,
        hash,
        'd'.repeat(64),
      ),
    /provenance/,
  )
  for (const name of Object.keys(metadata.dependencies)) {
    const changed = structuredClone(metadata)
    changed.dependencies[name as keyof typeof changed.dependencies] = 'wrong'
    assert.throws(() => assertBootstrapModsContract(changed, workspace, lock, hash), /pins/)
  }
  assert.throws(
    () =>
      assertBootstrapModsContract(
        { ...metadata, pi: { extensions: ['./index.ts', './bootstrap.ts'] } },
        workspace,
        lock,
        hash,
      ),
    /ordered/,
  )
  assert.throws(() => assertBootstrapModsContract(metadata, '', lock, hash), /provenance/)
  assert.throws(
    () => assertBootstrapModsContract(metadata, workspace, `hash: ${'b'.repeat(64)}`, hash),
    /provenance/,
  )
})

localTest(
  'bootstrap binds source state; falsified source hashes/revisions/patch or dependency paths reject',
  () =>
    fixture((_root, r) => {
      for (const mutate of [
        (p: any) => {
          p.sources[0].revision = '0'.repeat(40)
        },
        (p: any) => {
          p.sources[0].payloads[0].hash = '0'.repeat(64)
        },
        (p: any) => {
          p.dependencies.patchHash = '0'.repeat(64)
        },
        (p: any) => {
          p.dependencies.subagents = '/wrong/dependency'
        },
      ]) {
        const p = inspectBootstrap(r)
        mutate(p)
        assert.throws(() => applyBootstrap(p, p.digest), /stale/)
      }
      assert.equal(existsSync(r.agentDir), false)
    }),
)

test('bootstrap strict manifest and bounded safe reader reject unsafe/private path inputs', () =>
  fixture((root, r) => {
    for (const agentDir of [
      'relative/path',
      `${r.agentDir}/../elsewhere`,
      '/',
      `${root}/unsafe\u0000profile`,
    ])
      assert.throws(() => inspectBootstrap({ ...r, agentDir }))
    const target = join(root, 'safe.json')
    put(target, r)
    const original = readBootstrapFile(target)!
    assert.equal(readBootstrapRequest(target).agentDir, r.agentDir)
    for (const mode of [0o400, 0o700, 0o644]) {
      chmodSync(target, mode)
      assert.throws(() => readBootstrapRequest(target), /Private/)
      assert.equal(lstatSync(target).mode & 0o777, mode)
    }
    chmodSync(target, 0o600)
    assert.equal(readBootstrapRequest(target).agentDir, r.agentDir)
    const linked = join(root, 'linked.json')
    symlinkSync(target, linked)
    assert.throws(() => readBootstrapFile(linked))
    const hard = join(root, 'hard.json')
    linkSync(target, hard)
    assert.throws(() => readBootstrapFile(hard))
    rmSync(hard)
    put(target, ' '.repeat(1024 * 1024 + 1))
    assert.throws(() => readBootstrapFile(target))
    put(target, original.text)
    chmodSync(target, 0o666)
    assert.throws(() => readBootstrapFile(target))
    assert.throws(() => inspectBootstrap({ ...r, components: {} }))
    assert.throws(() =>
      inspectBootstrap({
        ...r,
        sources: { ...r.sources, pi: resolve(product, '..') },
      }),
    )
    for (const projectId of [undefined, null, 123, {}, true])
      assert.throws(
        () =>
          inspectBootstrap({
            ...r,
            components: {
              ...r.components,
              memory: {
                root: join(root, 'memory'),
                project: root,
                seedFile: join(root, 'seed.md'),
                projectId,
              } as any,
            },
          }),
        /Invalid memory/,
      )
    for (const memory of [null, false, 'memory', 1])
      assert.throws(() => inspectBootstrap({ ...r, components: { memory } as any }), /Invalid memory/)
    for (const skills of [[123], [null], [true]])
      assert.throws(() => inspectBootstrap({ ...r, components: { skills } as any }), /skill names/)
  }))

localTest('bootstrap never treats an empty or malformed existing memory directory as initialized', () =>
  fixture((root, r) => {
    const memory = join(root, 'memory')
    mkdirSync(memory, { mode: 0o700 })
    const project = join(root, 'project')
    mkdirSync(project, { mode: 0o700 })
    r.components.memory = {
      root: memory,
      project,
      projectId: 'fixture',
      seedFile: join(root, 'not-read-seed.md'),
    }
    assert.throws(() => inspectBootstrap(r), /Existing|canonical/)
    assert.equal(readdirSync(memory).length, 0)
    assert.equal(existsSync(r.agentDir), false)
  }),
)

test('installer refuses a maintenance marker even with absent lock and clean tracked/index state', () => {
  fixture((root, r) => {
    const memory = join(root, 'memory'),
      project = join(root, 'project')
    mkdirSync(project, { mode: 0o700 })
    const store = createMemoryStore(memory)
    store.initialize(
      {
        version: 1,
        automatic: false,
        coreBytes: 8192,
        indexBytes: 2048,
        fileBytes: 8192,
        totalBytes: 65536,
        projects: [{ cwd: project, id: 'fixture' }],
      },
      '# Fixture\n',
    )
    r.components = {
      packages: true,
      roles: true,
      memory: { root: memory, project, projectId: 'fixture', seedFile: join(root, 'unused.md') },
    }
    const marker = join(memory, '.views/.maintenance-active.json')
    put(marker, JSON.stringify({ version: 1, id: '00000000-0000-4000-8000-000000000001' }))
    const before = readFileSync(marker)
    assert.equal(existsSync(join(memory, '.lock')), false)
    const status = spawnSync('git', ['status', '--porcelain'], { cwd: memory, encoding: 'utf8' })
    assert.equal(status.status, 0)
    assert.equal(status.stdout, '')
    assert.throws(() => inspectBootstrap(r), /offline maintenance checkpoint/)
    assert.deepEqual(readFileSync(marker), before)
  })
})

test('bootstrap existing memory diagnostics distinguish independent blockers without writes or content disclosure', () => {
  for (const blocker of ['clean', 'lock', 'bootstrap', 'dirty', 'all'])
    fixture((root, r) => {
      const memory = join(root, 'memory')
      const project = join(root, 'project')
      mkdirSync(project, { mode: 0o700 })
      createMemoryStore(memory).initialize(
        {
          version: 1,
          projects: [{ cwd: project, id: 'fixture' }],
          coreBytes: 8192,
          indexBytes: 2048,
          fileBytes: 8192,
          totalBytes: 65536,
          automatic: false,
        },
        '# Core\nSynthetic diagnostic identity.\n',
      )
      r.components = {
        packages: true,
        roles: true,
        memory: { root: memory, project, projectId: 'fixture', seedFile: join(root, 'not-read-seed.md') },
      }
      // Isolate publication-marker presence from worktree dirtiness in disposable Git metadata only.
      put(join(memory, '.git/info/exclude'), '.bootstrap-v2.json\n')
      const lock = blocker === 'lock' || blocker === 'all'
      const bootstrap = blocker === 'bootstrap' || blocker === 'all'
      const dirty = blocker === 'dirty' || blocker === 'all'
      if (lock) {
        mkdirSync(join(memory, '.lock'), { mode: 0o700 })
        put(join(memory, '.lock/payload'), 'Synthetic lock payload withheld.\n')
      }
      if (bootstrap) put(join(memory, '.bootstrap-v2.json'), 'Synthetic publication payload withheld.\n')
      if (dirty) put(join(memory, 'synthetic-private-filename.md'), 'Synthetic private content withheld.\n')
      const status = () => {
        const result = spawnSync(
          'git',
          ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal'],
          { cwd: memory, encoding: 'utf8' },
        )
        assert.equal(result.status, 0, result.stderr)
        return result.stdout
      }
      assert.equal(Boolean(status().trim()), dirty)
      const beforeStatus = status()
      const beforeFiles = readdirSync(memory, { recursive: true }).map((path) => {
        const full = join(memory, String(path))
        return [path, lstatSync(full).isFile() ? readFileSync(full) : null]
      })
      if (blocker === 'clean') {
        const plan = inspectBootstrap(r)
        assert.equal(plan.memory?.action, 'preserve-existing')
      } else {
        assert.throws(() => inspectBootstrap(r), {
          message:
            'Existing memory is dirty or has uncertain active publication; preserve it and recover before engine installation' +
            `; lock=${lock ? 'present' : 'absent'}, bootstrap=${bootstrap ? 'present' : 'absent'}, worktree=${dirty ? 'dirty' : 'clean'}`,
        })
      }
      assert.equal(status(), beforeStatus)
      assert.deepEqual(
        readdirSync(memory, { recursive: true }).map((path) => {
          const full = join(memory, String(path))
          return [path, lstatSync(full).isFile() ? readFileSync(full) : null]
        }),
        beforeFiles,
      )
      assert.equal(existsSync(r.agentDir), false)
    })
})

test('explicit clean memory preview returns diagnostics without changing plan authority or bytes', () => {
  fixture((root, r) => {
    const memory = join(root, 'memory')
    const project = join(root, 'project')
    mkdirSync(project, { mode: 0o700 })
    const store = createMemoryStore(memory)
    store.initialize(
      {
        version: 1,
        projects: [{ cwd: project, id: 'fixture' }],
        coreBytes: 8192,
        indexBytes: 2048,
        fileBytes: 8192,
        totalBytes: 65536,
        automatic: false,
      },
      '# Core\nSynthetic corpus must never escape.\n',
    )
    r.components = {
      packages: true,
      roles: true,
      memory: { root: memory, project, projectId: 'fixture', seedFile: join(root, 'not-read.md') },
    }
    const bytes = () =>
      readdirSync(memory, { recursive: true }).map((path) => {
        const full = join(memory, String(path))
        const stat = lstatSync(full)
        return [path, stat.mode, stat.ino, stat.isFile() ? readFileSync(full) : null]
      })
    const before = bytes()
    const ordinary = inspectBootstrap(r)
    const explicit = inspectBootstrap(r, { inspectMemory: true })
    assert.equal(Object.hasOwn(ordinary, 'memoryInspection'), false)
    assert.equal(explicit.digest, ordinary.digest)
    assert.deepEqual(explicit.memoryInspection?.facts, { lock: false, bootstrap: false, dirty: false })
    assert.equal(explicit.memoryInspection?.revision, store.snapshot().revision)
    assert.deepEqual(bootstrapSummary(explicit).memoryInspection, explicit.memoryInspection)
    assert.equal(JSON.stringify(explicit.memoryInspection).includes('Synthetic corpus'), false)
    assert.deepEqual(bytes(), before)
  })
})

test('explicit memory inspection exposes bounded typed metadata only and preserves every disposable byte', () => {
  for (const kind of ['valid', 'malformed', 'symlink', 'oversize', 'public', 'hardlink', 'lock-symlink'])
    fixture((root, r) => {
      const memory = join(root, 'memory')
      const project = join(root, 'project')
      mkdirSync(project, { mode: 0o700 })
      const store = createMemoryStore(memory)
      store.initialize(
        {
          version: 1,
          projects: [{ cwd: project, id: 'fixture' }],
          coreBytes: 8192,
          indexBytes: 2048,
          fileBytes: 8192,
          totalBytes: 65536,
          automatic: false,
        },
        '# Core\nSynthetic corpus must never escape.\n',
      )
      r.components = {
        packages: true,
        roles: true,
        memory: { root: memory, project, projectId: 'fixture', seedFile: join(root, 'not-read.md') },
      }
      const lock = join(memory, '.lock')
      const outside = join(root, 'outside')
      mkdirSync(outside, { mode: 0o700 })
      if (kind === 'lock-symlink') symlinkSync(outside, lock)
      else mkdirSync(lock, { mode: 0o700 })
      const stat = lstatSync(lock)
      const owner = {
        version: 1,
        operation: '12345678-1234-4234-8234-123456789abc',
        digest: 'a'.repeat(64),
        nonce: '12345678-1234-4234-8234-123456789abd',
        directory: `${stat.dev}:${stat.ino}`,
      }
      put(join(outside, 'payload'), 'Synthetic outside secret must never escape.')
      const ownerPath = join(kind === 'lock-symlink' ? outside : lock, 'owner.json')
      if (kind === 'symlink') symlinkSync(join(outside, 'payload'), ownerPath)
      else if (kind === 'hardlink') linkSync(join(outside, 'payload'), ownerPath)
      else
        put(
          ownerPath,
          kind === 'malformed'
            ? '{Synthetic malformed secret'
            : kind === 'oversize'
              ? 'x'.repeat(2049)
              : JSON.stringify(owner),
        )
      if (kind === 'public') chmodSync(ownerPath, 0o644)
      // Marker presence deliberately says nothing about marker type or executor drain.
      mkdirSync(join(kind === 'lock-symlink' ? outside : lock, 'policy.json'), { mode: 0o700 })
      put(join(kind === 'lock-symlink' ? outside : lock, 'config.next'), 'Synthetic config values withheld.')
      for (let i = 0; i < 70; i++) put(join(memory, `diagnostic-${i}.md`), 'Synthetic file body withheld.')
      put(join(memory, 'diagnostic-\nodd.md'), 'Synthetic odd body withheld.')
      const bytes = () =>
        readdirSync(root, { recursive: true }).map((path) => {
          const full = join(root, String(path))
          const s = lstatSync(full)
          return [path, s.mode, s.ino, s.isFile() ? readFileSync(full) : null]
        })
      const before = bytes()
      const revision = store.snapshot().revision
      assert.throws(
        () => inspectBootstrap(r),
        (error: any) => {
          assert.equal(Object.hasOwn(error, 'memoryInspection'), false)
          assert.equal(error.message.includes('diagnostic-'), false)
          return true
        },
      )
      assert.throws(
        () => inspectBootstrap(r, { inspectMemory: true }),
        (error: any) => {
          const metadata = error.memoryInspection
          assert.equal(metadata.protocol, 1)
          assert.equal(metadata.revision, revision)
          assert.deepEqual(metadata.facts, { lock: true, bootstrap: false, dirty: true })
          assert.equal(metadata.git.entries.length, 64)
          assert.equal(metadata.git.total, kind === 'lock-symlink' ? 72 : 71)
          assert.equal(metadata.git.truncated, true)
          for (const entry of metadata.git.entries) {
            assert.equal(entry.index, '?')
            assert.equal(entry.worktree, '?')
            assert.equal(
              entry.path.startsWith('diagnostic-') || (kind === 'lock-symlink' && entry.path === '.lock'),
              true,
            )
          }
          if (kind === 'valid') {
            assert.deepEqual(metadata.lock.owner, owner)
            assert.equal(metadata.lock.directory, owner.directory)
            assert.equal(metadata.lock.type, 'directory')
            assert.deepEqual(metadata.lock.markers, {
              'owner.json': true,
              'policy.json': true,
              'config.next': true,
            })
          } else {
            assert.equal(metadata.lock.state, 'unavailable')
            assert.equal(
              metadata.lock.reason,
              kind === 'malformed' ? 'malformed' : kind === 'oversize' ? 'oversize' : 'unsafe',
            )
            assert.equal(Object.hasOwn(metadata.lock, 'owner'), false)
          }
          assert.doesNotMatch(JSON.stringify(metadata), /Synthetic|outside|file body|config values/)
          return true
        },
      )
      if (kind === 'valid') {
        for (const inspect of [false, true]) {
          const result = spawnSync(
            process.execPath,
            [
              join(activeProduct, 'scripts/cli/install.mjs'),
              '--agent-dir',
              root,
              '--preview',
              ...(inspect ? ['--inspect-memory'] : []),
            ],
            {
              cwd: activeProduct,
              encoding: 'utf8',
              env: { ...process.env, MAHIRO_PI_TEST_MODULES: candidate.modules },
              timeout: 60000,
            },
          )
          assert.equal(result.status, 1)
          assert.equal(result.stdout, '')
          const lines = result.stderr.trim().split('\n')
          assert.match(lines[0], /^Existing memory is dirty or has uncertain active publication/)
          assert.equal(lines.length, inspect ? 2 : 1)
          if (inspect) assert.deepEqual(JSON.parse(lines[1]).lock.owner, owner)
          assert.doesNotMatch(result.stderr, /Synthetic|outside|file body|config values/)
        }
      }
      assert.deepEqual(bytes(), before)
      assert.equal(existsSync(r.agentDir), false)
    })
})

test('bootstrap operation diagnostics expose bounded bindings, not bodies, and flag aggregate truncation', () => {
  fixture((root, r) => {
    const memory = join(root, 'memory')
    const project = join(root, 'project')
    mkdirSync(project, { mode: 0o700 })
    const store = createMemoryStore(memory, () => {}, 'primary')
    store.initialize(
      {
        version: 1,
        projects: [{ id: 'fixture', cwd: project }],
        coreBytes: 8192,
        indexBytes: 2048,
        fileBytes: 8192,
        totalBytes: 65536,
        automatic: false,
      },
      '# Synthetic private core must not escape.\n',
    )
    r.components = {
      packages: true,
      roles: true,
      memory: {
        root: memory,
        project,
        projectId: 'fixture',
        seedFile: join(root, 'not-read.md'),
      },
    }
    const digest = (text: string) => createHash('sha256').update(text).digest('hex')
    const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000001`
    const lock = join(memory, '.lock')
    mkdirSync(lock, { mode: 0o700 })
    const stat = lstatSync(lock)
    const rootStat = lstatSync(memory)
    const owner = {
      version: 1,
      operation: id(1),
      digest: '',
      nonce: id(9),
      directory: `${stat.dev + 1}:${stat.ino}`,
    }
    const journal = join(memory, '.views/.engine-v2/journal')
    mkdirSync(journal, { recursive: true, mode: 0o700 })
    const ledger = {
      version: 2,
      forgottenPaths: [],
      forgottenSources: [],
      reviewed: ['synthetic-private-evidence'],
      sources: { 'Core.md': [], 'index.md': [] },
    }
    const revision = store.snapshot().revision
    for (const n of [1, 2]) {
      const metadata = {
        id: id(n),
        view: id(n + 10),
        base: revision,
        current: revision,
        configHash: 'a'.repeat(64),
        ledgerHash: digest(JSON.stringify(ledger)),
        changes: [],
      }
      const plan = { ...metadata, digest: digest(JSON.stringify(metadata)) }
      if (n === 1) owner.digest = plan.digest
      const immutable = {
        root: memory,
        rootIdentity: `${rootStat.dev + 1}:${rootStat.ino}`,
        plan,
        ledger,
        ledgerText: JSON.stringify(ledger),
        proposalHash: 'b'.repeat(64),
        tree: [],
        next: {
          'Core.md': { hash: 'a'.repeat(64), size: 1, sources: [] },
          'index.md': { hash: 'a'.repeat(64), size: 1, sources: [] },
        },
      }
      put(
        join(journal, `${id(n)}.json`),
        JSON.stringify({
          version: 1,
          immutable,
          immutableHash: digest(JSON.stringify(immutable)),
          sequence: 3,
          owner: n === 1 ? owner : null,
          receipt: {
            stage: n === 1 ? 'reconciled_committed' : 'unknown',
            observedCommit: revision,
            detail: 'synthetic-private-receipt',
          },
        }),
      )
    }
    put(join(lock, 'owner.json'), JSON.stringify(owner))
    for (const n of [3, 4, 5]) {
      const path = join(journal, `${id(n)}.json`)
      put(path, 'synthetic-private-malformed')
      truncateSync(path, (n === 5 ? 3 : 7) * 1024 * 1024)
    }
    const before = readdirSync(memory, { recursive: true }).map((path) => {
      const full = join(memory, String(path))
      const stat = lstatSync(full)
      return [path, stat.ino, stat.mode, stat.size, stat.isFile() ? digest(readFileSync(full, 'utf8')) : null]
    })
    assert.throws(
      () => inspectBootstrap(r, { inspectMemory: true }),
      (error: any) => {
        const metadata = error.memoryInspection
        const operations = metadata.operations
        assert.equal(metadata.revision, revision)
        assert.equal(operations.state, 'observed')
        assert.equal(operations.rootIdentity, `${rootStat.dev}:${rootStat.ino}`)
        assert.equal(operations.total, 5)
        assert.equal(operations.truncated, true, 'positive remaining budget must not hide an omitted record')
        const [terminal, unknown] = operations.entries
        assert.equal(terminal.stage, 'reconciled_committed')
        assert.equal(terminal.observedCommit, revision)
        assert.equal(terminal.ownerMatchesLock, true)
        assert.equal(terminal.ownerDigest, owner.digest)
        assert.equal(terminal.configHash, 'a'.repeat(64))
        assert.equal(metadata.lock.ownerOnly, true)
        assert.equal(
          Object.values(metadata.git.storage).every((present) => present === false),
          true,
        )
        assert.equal(terminal.ownerDirectory, owner.directory)
        assert.equal(terminal.rootIdentityMatches, false)
        assert.equal(terminal.currentMatchesHead, true)
        assert.equal(unknown.stage, 'unknown')
        assert.equal(unknown.ownerOperation, null)
        assert.equal(unknown.ownerMatchesLock, false)
        assert.doesNotMatch(
          JSON.stringify(metadata),
          /synthetic-private|"(?:ledgerText|proposalHash|receipt|next)":/,
        )
        return true
      },
    )
    assert.deepEqual(
      readdirSync(memory, { recursive: true }).map((path) => {
        const full = join(memory, String(path))
        const stat = lstatSync(full)
        return [
          path,
          stat.ino,
          stat.mode,
          stat.size,
          stat.isFile() ? digest(readFileSync(full, 'utf8')) : null,
        ]
      }),
      before,
    )
  })
})

test('install CLI refuses memory inspection without preview before creating a profile or scaffold', () => {
  const agentDir = join(candidate.root, 'inspect-without-preview')
  const result = spawnSync(
    process.execPath,
    [join(activeProduct, 'scripts/cli/install.mjs'), '--agent-dir', agentDir, '--inspect-memory'],
    {
      cwd: activeProduct,
      encoding: 'utf8',
      env: { ...process.env, MAHIRO_PI_TEST_MODULES: candidate.modules },
      timeout: 60000,
    },
  )
  assert.equal(result.status, 1)
  assert.match(result.stderr, /--inspect-memory requires --preview; nothing written/)
  assert.equal(result.stdout, '')
  assert.equal(existsSync(agentDir), false)
})

localTest(
  'bootstrap memory preflight rejects restricted grants, unsafe seeds and malformed prior policy without writes',
  () => {
    for (const kind of [
      'secret',
      'public-seed',
      'readonly-seed',
      'executable-seed',
      'grant',
      'invalid-policy',
    ])
      fixture((root, r) => {
        const project = join(root, 'project'),
          seedFile = join(root, 'seed.md')
        mkdirSync(project, { mode: 0o700 })
        put(seedFile, kind === 'secret' ? '# Core\npassword=DO_NOT_STORE\n' : '# Core\nSynthetic identity.\n')
        r.components.memory = {
          root: join(root, 'memory'),
          project,
          projectId: 'fixture',
          seedFile,
        }
        if (kind === 'public-seed') chmodSync(seedFile, 0o644)
        if (kind === 'readonly-seed') chmodSync(seedFile, 0o400)
        if (kind === 'executable-seed') chmodSync(seedFile, 0o700)
        if (kind === 'grant')
          put(setupTarget(r.agentDir), {
            permission: { agent_memory_edit: 'deny' },
          })
        if (kind === 'invalid-policy') {
          delete r.components.skillPolicy
          put(setupTarget(r.agentDir), { permission: null })
        }
        assert.throws(() => inspectBootstrap(r))
        assert.equal(existsSync(join(root, 'memory')), false)
        assert.equal(existsSync(join(r.agentDir, 'settings.json')), false)
      })
  },
)

test('bootstrap rejects special mode bits before reporting private permissions', () =>
  fixture((root, request) => {
    const manifest = join(root, 'special-mode.json')
    put(manifest, request)
    for (const mode of [0o4600, 0o2600, 0o1600]) {
      chmodSync(manifest, mode)
      assert.equal(lstatSync(manifest).mode & 0o7777, mode)
      assert.throws(() => readBootstrapFile(manifest), /Unsafe/)
      assert.throws(() => readBootstrapRequest(manifest), /Unsafe/)
      assert.equal(lstatSync(manifest).mode & 0o7777, mode)
    }
    chmodSync(manifest, 0o600)
    assert.equal(readBootstrapRequest(manifest).agentDir, request.agentDir)
  }))

test('bootstrap read rejects metadata races before returning stale permissions', () =>
  fixture((root) => {
    for (const mutation of ['chmod', 'link', 'both']) {
      const path = join(root, `${mutation}.json`)
      put(path, 'safe bytes')
      const saved = fs.readSync
      let injected = false
      try {
        fs.readSync = (...args: any[]) => {
          if (!injected) {
            injected = true
            if (mutation !== 'link') chmodSync(path, 0o644)
            if (mutation !== 'chmod') linkSync(path, `${path}.hard`)
          }
          return (saved as any)(...args)
        }
        syncBuiltinESMExports()
        assert.throws(() => readBootstrapFile(path), /changed during/)
        assert.equal(injected, true)
      } finally {
        fs.readSync = saved
        syncBuiltinESMExports()
      }
    }
    for (const field of ['mode', 'uid', 'gid', 'ctimeMs']) {
      const path = join(root, `${field}.json`)
      put(path, 'safe bytes')
      const saved = fs.fstatSync
      try {
        fs.fstatSync = ((fd: number) => {
          const stat = saved(fd)
          ;(stat as any)[field] += 1
          return stat
        }) as typeof fs.fstatSync
        syncBuiltinESMExports()
        assert.throws(() => readBootstrapFile(path), /changed during/)
      } finally {
        fs.fstatSync = saved
        syncBuiltinESMExports()
      }
    }
  }))

test('bootstrap native public payload binds nested executable implementations with safe bounds', () =>
  fixture((root) => {
    put(join(root, 'package.json'), { name: 'synthetic-public-package' })
    put(join(root, 'dist/index.js'), 'export * from "./core/sdk.js";')
    for (const name of ['sdk', 'resource-loader', 'model-runtime'])
      put(join(root, `dist/core/${name}.js`), 'export const value = 1;')
    const original = hashBootstrapNativePayload(root, './dist/index.js')
    for (const name of ['sdk', 'resource-loader', 'model-runtime']) {
      put(join(root, `dist/core/${name}.js`), 'export const value = 2;')
      const changed = hashBootstrapNativePayload(root, './dist/index.js')
      assert.equal(changed.publicEntry, original.publicEntry)
      assert.equal(changed.metadata, original.metadata)
      assert.notEqual(changed.implementation, original.implementation)
      put(join(root, `dist/core/${name}.js`), 'export const value = 1;')
    }
    assert.throws(() => hashBootstrapNativePayload(root, './other/index.js'))
    symlinkSync(join(root, 'package.json'), join(root, 'dist/linked.js'))
    assert.throws(() => hashBootstrapNativePayload(root, './dist/index.js'))
    rmSync(join(root, 'dist/linked.js'))
    chmodSync(join(root, 'dist/core/sdk.js'), 0o666)
    assert.throws(() => hashBootstrapNativePayload(root, './dist/index.js'))
  }))

localTest('bootstrap native nested source changes invalidate digest before profile writes', () =>
  fixture((root, r) => {
    const project = join(root, 'project'),
      seedFile = join(root, 'seed.md')
    mkdirSync(project, { mode: 0o700 })
    put(seedFile, '# Core\nSynthetic identity.\n')
    r.components.memory = {
      root: join(root, 'memory'),
      project,
      projectId: 'fixture',
      seedFile,
    }
    const plan = inspectBootstrap(r) // Exact 0600 seed is accepted.
    const savedOpen = fs.openSync,
      savedRead = fs.readSync
    const targets = new Set<number>()
    let injected = false
    try {
      fs.openSync = ((path: any, ...args: any[]) => {
        const fd = (savedOpen as any)(path, ...args)
        targets.delete(fd)
        if (String(path).endsWith('/dist/core/sdk.js')) targets.add(fd)
        return fd
      }) as typeof fs.openSync
      fs.readSync = ((fd: number, buffer: Buffer, ...args: any[]) => {
        const count = (savedRead as any)(fd, buffer, ...args)
        if (targets.has(fd) && count > 0) {
          buffer[0] ^= 1 // In-memory hash-reader fault only; installed files stay untouched.
          injected = true
        }
        return count
      }) as typeof fs.readSync
      syncBuiltinESMExports()
      assert.notEqual(inspectBootstrap(r).digest, plan.digest)
      assert.throws(() => applyBootstrap(plan, plan.digest), /stale/)
      assert.equal(injected, true)
      assert.equal(existsSync(r.agentDir), false)
      assert.equal(existsSync(r.components.memory.root), false)
    } finally {
      fs.openSync = savedOpen
      fs.readSync = savedRead
      syncBuiltinESMExports()
    }
  }),
)

localTest(
  'bootstrap CLI requires explicit digest, emits no seed or policy body, and stale digest rejects',
  () =>
    fixture((root, r) => {
      const manifest = join(root, 'bootstrap.json')
      put(manifest, r)
      const cli = (...args: string[]) =>
        spawnSync(
          process.execPath,
          [join(product, 'scripts/cli/bootstrap.mjs'), '--manifest', manifest, ...args],
          {
            cwd: product,
            encoding: 'utf8',
            timeout: 30000,
          },
        )
      assert.notEqual(cli('--apply').status, 0)
      const preview = cli('--plan')
      assert.equal(preview.status, 0, preview.stderr)
      const summary = JSON.parse(preview.stdout)
      assert.equal(summary.steps[0].next, undefined)
      assert.notEqual(cli('--apply', '--expect-plan', '0'.repeat(64)).status, 0)
      const applied = cli('--apply', '--expect-plan', summary.digest)
      assert.equal(applied.status, 0, applied.stderr)
      assert.equal(JSON.parse(applied.stdout).status, 'completed')
      put(setupTarget(r.agentDir), 'PRIVATE_POLICY_CANARY_INVALID_JSON')
      const malformed = cli('--plan')
      assert.notEqual(malformed.status, 0)
      assert.equal(`${malformed.stdout}${malformed.stderr}`.includes('PRIVATE_POLICY_CANARY'), false)
    }),
)

// Actual authoring root, synthetic owned DATA only; no installed profile lookup.
const continuityFixture = (run: (r: BootstrapRequest, generation: string, bytes: string) => void) => {
  const evidence = join(
    activeProduct,
    '.agent-state/runtime/rtk-rewrite-models-retirement/continuity-preservation-fix',
  )
  mkdirSync(evidence, { recursive: true, mode: 0o700 })
  const root = mkdtempSync(join(evidence, 'owned-'))
  const r: BootstrapRequest = {
    version: 1,
    dependencyModules: candidate.modules,
    agentDir: join(root, 'profile'),
    sources: { pi: activeProduct },
    components: { packages: true, roles: true, featureData: true },
  }
  const continuity = join(r.agentDir, 'continuity')
  const generation = join(continuity, 'accepted-empty.json')
  const bytes =
    JSON.stringify({ archive: { records: [], quarantine: [] }, facts: [] }) + ' '.repeat(2 * 1024 * 1024)
  put(join(continuity, 'manifest.json'), { version: 1, projects: [] })
  put(join(continuity, 'state.json'), {
    revision: 0,
    lifecycle: { session: 'installation', branch: 'installation', epoch: 0 },
    cursor: 0,
    generation: 'accepted-empty',
    facts: [],
    controls: { forgotten: [], corrections: {} },
  })
  put(generation, bytes)
  try {
    run(r, generation, bytes)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('owned large continuity generation: preview/apply/rerun preserve bytes, mode and inode; generic bound stays 1MiB', () =>
  continuityFixture((r, generation, bytes) => {
    const before = lstatSync(generation)
    const entries = readdirSync(resolve(generation, '..'))
    const unchanged = () => {
      assert.equal(readFileSync(generation, 'utf8'), bytes)
      const after = lstatSync(generation)
      for (const key of ['dev', 'ino', 'mode', 'size', 'mtimeMs', 'ctimeMs'] as const)
        assert.equal(after[key], before[key], key)
      assert.deepEqual(readdirSync(resolve(generation, '..')), entries, 'no backups or rewrites')
    }
    assert.throws(() => readActiveBootstrapFile(generation), /Unsafe bootstrap file/)
    for (let i = 0; i < 2; i++) {
      const plan = inspectActiveBootstrap(r)
      unchanged()
      const step = plan.changes.find((c) => c.kind === 'continuity-generation-preserve')!
      assert.equal(step.before?.text, bytes)
      assert.equal(step.next, bytes)
      const receipt = applyActiveBootstrap(plan, plan.digest)
      assert.equal(receipt.status, 'completed')
      assert.deepEqual(receipt.steps.find((s: any) => s.kind === step.kind).result, {
        changed: false,
        backup: null,
      })
      unchanged()
    }
  }))

test('owned continuity generation rejects unsafe, invalid and over-owner-bound inputs', () => {
  for (const unsafe of ['mode', 'hardlink', 'symlink', 'oversize', 'invalid'] as const)
    continuityFixture((r, generation, bytes) => {
      if (unsafe === 'mode') chmodSync(generation, 0o644)
      if (unsafe === 'hardlink') linkSync(generation, `${generation}.link`)
      if (unsafe === 'symlink') {
        fs.renameSync(generation, `${generation}.original`)
        symlinkSync(`${generation}.original`, generation)
      }
      if (unsafe === 'oversize')
        put(generation, bytes + ' '.repeat(CONTINUITY_FILE_MAX_BYTES - Buffer.byteLength(bytes) + 1))
      if (unsafe === 'invalid') put(generation, ' '.repeat(2 * 1024 * 1024) + '{}')
      assert.throws(() => inspectActiveBootstrap(r), unsafe)
    })
})

test('large continuity preservation rejects stale/tampered review and execution-time mutations', () => {
  for (const mutation of ['stale', 'tamper', 'content', 'inode', 'mode', 'hardlink', 'oversize'] as const)
    continuityFixture((r, generation, bytes) => {
      const plan = inspectActiveBootstrap(r)
      if (mutation === 'stale') put(generation, bytes + ' ')
      if (mutation === 'tamper')
        plan.changes.find((c) => c.kind === 'continuity-generation-preserve')!.next += ' '
      const mutate = () => {
        if (mutation === 'content') put(generation, bytes + ' ')
        if (mutation === 'inode') {
          fs.renameSync(generation, `${generation}.original`)
          put(generation, bytes)
        }
        if (mutation === 'mode') chmodSync(generation, 0o644)
        if (mutation === 'hardlink') linkSync(generation, `${generation}.link`)
        if (mutation === 'oversize')
          put(generation, bytes + ' '.repeat(CONTINUITY_FILE_MAX_BYTES - Buffer.byteLength(bytes) + 1))
      }
      assert.throws(() =>
        applyActiveBootstrap(plan, plan.digest, {
          beforeStep: (kind) => {
            if (kind === 'continuity-generation-preserve') mutate()
          },
        }),
      )
      assert.ok(
        !readdirSync(resolve(generation, '..')).some((name) => /mahiro-bootstrap/.test(name)),
        'never backs up or publishes a preserved generation',
      )
    })
})

const policyFixtures: ReturnType<typeof createStateFixture>[] = []
test.after(() => cleanupStateFixtures(activeProduct, policyFixtures))
let sharedPolicyRoot: ReturnType<typeof createStateFixture> | undefined
const policyFixture = (run: (r: BootstrapRequest, target: string) => void) => {
  const root = join(
    activeProduct,
    '.agent-state/runtime/rtk-rewrite-models-retirement/no-blanket-deny-contract',
  )
  mkdirSync(root, { recursive: true, mode: 0o700 })
  if (!sharedPolicyRoot) {
    sharedPolicyRoot = createStateFixture(activeProduct, root, 'policy-')
    policyFixtures.push(sharedPolicyRoot)
  }
  const caseDir = mkdtempSync(join(sharedPolicyRoot.root, 'case-'))
  const agentDir = join(caseDir, 'profile')
  try {
    run(
      {
        version: 1,
        agentDir,
        sources: { pi: activeProduct },
        dependencyModules: candidate.modules,
        components: { packages: true, roles: true, featureData: true },
      },
      setupTarget(agentDir),
    )
  } finally {
    rmSync(caseDir, { recursive: true, force: true })
  }
}
const policyTree = (root: string): unknown =>
  existsSync(root)
    ? readdirSync(root)
        .sort()
        .map((name) => {
          const file = join(root, name),
            stat = lstatSync(file)
          return [
            name,
            stat.ino,
            stat.mode,
            stat.isDirectory() ? policyTree(file) : readFileSync(file, 'utf8'),
          ]
        })
    : null

test('explicit scalar default-deny consent is required before any writes and binds reviewed CAS', () => {
  policyFixture((r, target) => {
    const prior = {
      yoloMode: true,
      permission: {
        '*': 'deny',
        read: 'allow',
        bash: { 'git commit *': 'deny' },
        private_data: 'deny',
      },
    }
    put(target, prior)
    const before = policyTree(r.agentDir)
    assert.throws(() => inspectActiveBootstrap(r), /--remove-default-deny/)
    assert.deepEqual(policyTree(r.agentDir), before)
    r.components.removeDefaultDeny = true
    const plan = inspectActiveBootstrap(r)
    assert.deepEqual(policyTree(r.agentDir), before, 'preview is read-only')
    const authority = plan.changes.find((c) => c.path === target)!
    const next = JSON.parse(authority.next)
    assert.equal(Object.hasOwn(next.permission, '*'), false)
    assert.equal(next.yoloMode, true)
    for (const [key, value] of Object.entries(prior.permission))
      if (key !== '*') assert.deepEqual(next.permission[key], value)
    const tampered = structuredClone(plan)
    tampered.changes.find((c) => c.path === target)!.next += ' '
    assert.throws(() => applyActiveBootstrap(tampered, tampered.digest), /stale/)
    assert.deepEqual(policyTree(r.agentDir), before)
    const stale = structuredClone(plan)
    delete stale.request.components.removeDefaultDeny
    assert.throws(() => applyActiveBootstrap(stale, stale.digest), /--remove-default-deny|stale/)
    assert.deepEqual(policyTree(r.agentDir), before)
    put(target, { ...prior, debugLog: false })
    const mutated = readFileSync(target, 'utf8')
    assert.throws(() => applyActiveBootstrap(plan, plan.digest), /stale/)
    assert.equal(readFileSync(target, 'utf8'), mutated)
    const reviewed = inspectActiveBootstrap(r)
    applyActiveBootstrap(reviewed, reviewed.digest)
    assert.deepEqual(parse(target), { ...next, debugLog: false })
    assert.equal(lstatSync(target).mode & 0o777, 0o600)
    assert.ok(
      readdirSync(resolve(target, '..')).some((n) => n.endsWith('.bak')),
      'normal reviewed private backup pipeline retained',
    )
    const bytes = readFileSync(target, 'utf8'),
      ino = lstatSync(target).ino
    const again = inspectActiveBootstrap(r)
    applyActiveBootstrap(again, again.digest)
    assert.equal(readFileSync(target, 'utf8'), bytes)
    assert.equal(lstatSync(target).ino, ino, 'absent star is idempotent')
  })
})

test('revocation cannot override required tool/DATA restrictions, ambiguous defaults or unsafe private files', () => {
  for (const restriction of [
    'tool',
    'data',
    'own-ui-data',
    'usage-data',
    'ask',
    'allow',
    'map',
    'wildcard',
    'mode',
    'link',
  ])
    policyFixture((r, target) => {
      r.components.removeDefaultDeny = true
      const permission: Record<string, unknown> = { '*': 'deny' }
      if (restriction === 'tool') permission.mh_get_goal = 'deny'
      if (restriction === 'data') {
        // A genuine canonical required namespace, not a made-up capability.
        const clean = inspectActiveBootstrap({
          ...r,
          components: { ...r.components, removeDefaultDeny: undefined },
        })
        const p = JSON.parse(clean.changes.find((c) => c.path === target)!.next).permission
        permission[Object.keys(p).find((k) => k.startsWith('goal_state_data_'))!] = 'deny'
      }
      if (restriction === 'own-ui-data')
        permission[featureCapability('own_ui_state', join(r.agentDir, 'preferences/own-ui'))] = 'deny'
      if (restriction === 'usage-data')
        permission[featureCapability('usage_state', join(r.agentDir, 'preferences/usage'))] = 'deny'
      if (['ask', 'allow'].includes(restriction)) permission['*'] = restriction
      if (restriction === 'map') permission['*'] = { '*': 'deny' }
      if (restriction === 'wildcard') permission['mh_*'] = 'deny'
      put(target, { permission })
      if (restriction === 'mode') chmodSync(target, 0o666)
      if (restriction === 'link') linkSync(target, `${target}.linked`)
      const before = policyTree(r.agentDir)
      assert.throws(() => inspectActiveBootstrap(r))
      assert.deepEqual(policyTree(r.agentDir), before, restriction)
      assert.equal(existsSync(join(r.agentDir, 'settings.json')), false)
    })
})

test('already provisioned exact grants preserve legitimate default deny without revocation consent', () => {
  policyFixture((r, target) => {
    const clean = inspectActiveBootstrap(r)
    const permission = JSON.parse(clean.changes.find((c) => c.path === target)!.next).permission
    put(target, {
      permission: { '*': 'deny', ...permission, unrelated_future_tool: 'deny' },
    })
    const bytes = readFileSync(target, 'utf8')
    const plan = inspectActiveBootstrap(r)
    assert.equal(JSON.parse(plan.changes.find((c) => c.path === target)!.next).permission['*'], 'deny')
    assert.equal(plan.featureInstallation!.removedDefaultDeny, false)
    assert.ok(plan.featureInstallation!.retainedRestrictionSurfaces.includes('*'))
    applyActiveBootstrap(plan, plan.digest)
    assert.equal(parse(target).permission['*'], 'deny')
    assert.equal(parse(target).permission.unrelated_future_tool, 'deny')
    // This is structural provisioning, not a claim cross-cutting runtime gates
    // will permit every operation. The public service remains authoritative.
    assert.deepEqual(parse(target), JSON.parse(bytes))
  })
})

test('new installation defaults RTK off and preserves every existing explicit compatibility default', () => {
  policyFixture((r) => {
    const plan = inspectActiveBootstrap(r)
    assert.equal(plan.featureInstallation!.rtkDefault, 'off-created')
    const defaults = join(r.agentDir, 'preferences/rtk/default.json')
    assert.deepEqual(JSON.parse(plan.changes.find((c) => c.path === defaults)!.next), {
      version: 1,
      mode: 'off',
    })
  })
  for (const mode of ['off', 'on', 'suggest', 'rewrite-safe', 'rewrite-rtk'])
    policyFixture((r) => {
      const defaults = join(r.agentDir, 'preferences/rtk/default.json')
      put(defaults, { version: 1, mode })
      const before = readFileSync(defaults, 'utf8')
      const plan = inspectActiveBootstrap(r)
      assert.equal(plan.featureInstallation!.rtkDefault, 'existing-preserved')
      assert.ok(!plan.changes.some((c) => c.path === defaults))
      assert.equal(readFileSync(defaults, 'utf8'), before)
    })
})

test('revocation preserves explicit RTK off and execution-time policy mutation without clobbering', () => {
  policyFixture((r, target) => {
    r.components.removeDefaultDeny = true
    put(target, { permission: { '*': 'deny' } })
    const off = join(r.agentDir, 'preferences/rtk/default.json')
    put(off, { version: 1, mode: 'off' })
    const before = readFileSync(off, 'utf8'),
      ino = lstatSync(off).ino
    const plan = inspectActiveBootstrap(r)
    assert.equal(plan.featureInstallation!.rtkDefault, 'existing-preserved')
    const receipt = applyActiveBootstrap(plan, plan.digest)
    assert.equal(receipt.featureInstallation.rtkDefault, 'existing-preserved')
    assert.equal(readFileSync(off, 'utf8'), before)
    assert.equal(lstatSync(off).ino, ino)
    assert.equal(lstatSync(off).mode & 0o777, 0o600)
  })
  policyFixture((r, target) => {
    r.components.removeDefaultDeny = true
    put(target, { permission: { '*': 'deny' } })
    const off = join(r.agentDir, 'preferences/rtk/default.json')
    put(off, { version: 1, mode: 'off' })
    const plan = inspectActiveBootstrap(r)
    assert.ok(!plan.changes.some((c) => c.path === off))
    const injected = JSON.stringify({ permission: { mh_get_goal: 'deny' } })
    assert.throws(() =>
      applyActiveBootstrap(plan, plan.digest, {
        beforeStep: (kind) => {
          if (kind === 'memory-authority') put(target, injected)
        },
      }),
    )
    assert.equal(readFileSync(target, 'utf8'), injected)
    assert.deepEqual(parse(off), { version: 1, mode: 'off' })
    assert.ok(!readdirSync(resolve(target, '..')).some((n) => /\.bak$|\.tmp$/.test(n)))
  })
})

test('inspection accepts worktree/index type changes and binds exact owner read mode', () => {
  for (const kind of ['worktree-T', 'index-T', 'owner-mode-change'])
    fixture((root, r) => {
      const memory = join(root, 'memory'),
        project = join(root, 'project')
      mkdirSync(project, { mode: 0o700 })
      createMemoryStore(memory).initialize(
        {
          version: 1,
          automatic: false,
          projects: [{ cwd: project, id: 'fixture' }],
          coreBytes: 8192,
          indexBytes: 2048,
          fileBytes: 8192,
          totalBytes: 65536,
        },
        '# Core\nSynthetic.\n',
      )
      r.components = {
        packages: true,
        roles: true,
        memory: { root: memory, project, projectId: 'fixture', seedFile: join(root, 'unused.md') },
      }
      const ownerPath = join(memory, '.lock/owner.json')
      const savedLstat = fs.lstatSync
      const savedSpawn = childProcess.spawnSync
      let reads = 0
      try {
        if (kind === 'owner-mode-change') {
          mkdirSync(join(memory, '.lock'), { mode: 0o700 })
          const stat = lstatSync(join(memory, '.lock'))
          put(
            ownerPath,
            JSON.stringify({
              version: 1,
              operation: '12345678-1234-4234-8234-123456789abc',
              digest: 'a'.repeat(64),
              nonce: '12345678-1234-4234-8234-123456789abd',
              directory: `${stat.dev}:${stat.ino}`,
            }),
          )
          Reflect.set(fs, 'lstatSync', ((path: any, ...args: any[]) => {
            if (String(path) === ownerPath && ++reads === 2) chmodSync(ownerPath, 0o644)
            return (savedLstat as any)(path, ...args)
          }) as typeof fs.lstatSync)
          syncBuiltinESMExports()
        } else {
          put(join(memory, 'diagnostic-trigger.md'), 'Synthetic dirty trigger.\n')
          fs.unlinkSync(join(memory, 'Core.md'))
          symlinkSync('index.md', join(memory, 'Core.md'))
          if (kind === 'index-T') {
            const result = spawnSync('git', ['add', '--', 'Core.md'], {
              cwd: memory,
              encoding: 'utf8',
            })
            assert.equal(result.status, 0, result.stderr)
          }
        }
        if (kind !== 'owner-mode-change') {
          // Capture genuine Git porcelain, then restore the fixture before owner
          // validation (which independently refuses symlinks). Only the parser's
          // fixed status subprocess consumes the captured type-change record.
          const porcelain = savedSpawn(
            'git',
            ['status', '--porcelain=v1', '-z', '--untracked-files=normal'],
            { cwd: memory, encoding: 'utf8' },
          )
          assert.equal(porcelain.status, 0)
          fs.unlinkSync(join(memory, 'Core.md'))
          put(join(memory, 'Core.md'), '# Core\nSynthetic.\n')
          assert.equal(savedSpawn('git', ['add', '--', 'Core.md'], { cwd: memory }).status, 0)
          childProcess.spawnSync = ((command: any, args: any, options: any) => {
            const result = savedSpawn(command, args, options)
            return command === 'git' && args.includes('--porcelain=v1')
              ? { ...result, stdout: porcelain.stdout }
              : result
          }) as typeof childProcess.spawnSync
          syncBuiltinESMExports()
        }
        assert.throws(
          () => inspectBootstrap(r, { inspectMemory: true }),
          (error: any) => {
            const metadata = error.memoryInspection
            assert.ok(metadata, `${kind}: ${error.message}`)
            assert.equal(metadata.protocol, 1)
            if (kind === 'owner-mode-change') {
              assert.ok(reads >= 2)
              assert.equal(metadata.lock.state, 'unavailable')
              assert.equal(metadata.lock.reason, 'unsafe')
              assert.equal(Object.hasOwn(metadata.lock, 'owner'), false)
            } else {
              const entry = metadata.git.entries.find((item: any) => item.path === 'Core.md')
              assert.ok(entry, JSON.stringify(metadata))
              assert.equal(kind === 'index-T' ? entry.index : entry.worktree, 'T')
            }
            return true
          },
        )
      } finally {
        Reflect.set(fs, 'lstatSync', savedLstat)
        childProcess.spawnSync = savedSpawn
        syncBuiltinESMExports()
      }
    })
})
