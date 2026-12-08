import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import * as ai from '@earendil-works/pi-ai'
import * as sdk from '@earendil-works/pi-coding-agent'
import type { SubagentsService } from '@gotgenes/pi-subagents'
import { formatSkillStatus } from '../lib/agent-skill-learning/pilot.ts'
import {
  detectSkillLoad,
  detectUserCorrection,
  evaluateTurnSignals,
  extractWorkStep,
  isTransientEnvironmentError,
  redactSignalText,
  trimWorkSteps,
  type WorkStep,
} from '../lib/agent-skill-learning/signals.ts'
import {
  changeSkill,
  configureProfileDefaults,
  configureProjectMode,
  configureScope,
  describeSkills,
  learningRoot,
  maxSkills,
  readDismissedSignals,
  readProfileDefaults,
  readScopeEntry,
  readSkillTelemetry,
  resolveCanonicalGitRoot,
  revisionKeepsSkill,
} from '../lib/agent-skill-learning/store.ts'
import type { createLearnedSkillReader } from '../lib/agent-skill-learning/view.ts'

const product = resolve(import.meta.dirname, '..')
const modules = join(product, 'node_modules')
const native = realpathSync(join(modules, '@gotgenes/pi-subagents'))
const pss = realpathSync(join(modules, '@gotgenes/pi-permission-system'))
const action = 'mh_skill_learning'
const provider = 'skill-v2-fixture'

const make = (...parts: string[]) => mkdirSync(join(...parts), { recursive: true })
const save = (file: string, value: object) =>
  writeFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 })

test('multi-project scope migrates v1 seamlessly, resolves linked Git worktrees, and rejects forged git pointers', () => {
  const rootDir = mkdtempSync(join(realpathSync(tmpdir()), 'mahiro-skill-scope-'))
  try {
    const profile = join(rootDir, 'agent')
    const p1 = join(rootDir, 'repo-one')
    const p2 = join(rootDir, 'repo-two')
    const p3 = join(rootDir, 'repo-three')
    const wt2 = join(rootDir, 'wt-two')
    const forgedSym = join(rootDir, 'forged-symlink')
    const forgedHook = join(rootDir, 'forged-hook')
    const forgedCtrl = join(rootDir, 'forged-ctrl')

    mkdirSync(join(profile, 'preferences', 'agent-skill-learning'), { recursive: true, mode: 0o700 })
    make(p1, '.git')
    make(p2, '.git', 'worktrees', 'wt-two')
    make(p3, '.git')
    make(wt2)
    writeFileSync(join(p2, '.git', 'worktrees', 'wt-two', 'commondir'), '../..\n')
    writeFileSync(join(wt2, '.git'), `gitdir: ${join(p2, '.git', 'worktrees', 'wt-two')}\n`)

    make(forgedSym)
    symlinkSync(join(p2, '.git'), join(forgedSym, '.git'))
    make(p2, '.git', 'hooks')
    make(forgedHook)
    writeFileSync(join(forgedHook, '.git'), `gitdir: ${join(p2, '.git', 'hooks')}\n`)
    make(forgedCtrl)
    writeFileSync(join(forgedCtrl, '.git'), `gitdir: ${join(p2, '.git', 'worktrees', 'wt-two')}\x00evil\n`)

    const store = learningRoot(profile)
    // Seed legacy v1 scope.json manually to verify seamless read/upgrade.
    save(join(store, 'scope.json'), { version: 1, project: p1, enabled: true })
    const s1 = readScopeEntry(store, p1)
    assert.deepEqual(s1, {
      project: p1,
      enabled: true,
      mode: 'ask',
      store: 'legacy',
      catalogRoot: store,
      source: 'project',
    })

    // Enroll second project with verify-auto without disturbing legacy p1.
    configureScope(profile, p2, true, 'verify-auto')
    assert.deepEqual(readScopeEntry(store, p1), s1)
    const s2 = readScopeEntry(store, p2)
    assert.ok(s2)
    assert.equal(s2.project, p2)
    assert.equal(s2.mode, 'verify-auto')
    assert.equal(s2.source, 'project')
    assert.notEqual(s2.store, 'legacy')
    assert.notEqual(s2.catalogRoot, store)

    // Linked worktree resolves to p2's canonical root and isolated catalog.
    assert.equal(resolveCanonicalGitRoot(wt2), p2)
    assert.deepEqual(readScopeEntry(store, wt2), s2)

    // Mode switching stays per project.
    assert.equal(configureProjectMode(store, p1, 'off'), 'off')
    assert.equal(readScopeEntry(store, p1)?.mode, 'off')
    assert.equal(readScopeEntry(store, wt2)?.mode, 'verify-auto')

    // Unenrolled and forged paths fail closed.
    assert.equal(readScopeEntry(store, p3), undefined)
    assert.equal(resolveCanonicalGitRoot(forgedSym), undefined)
    assert.equal(resolveCanonicalGitRoot(forgedHook), undefined)
    assert.equal(resolveCanonicalGitRoot(forgedCtrl), undefined)
  } finally {
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('profile-wide Option A defaults auto-enable trusted repos and worktrees with lazy isolated catalogs and per-project overrides', () => {
  const rootDir = mkdtempSync(join(realpathSync(tmpdir()), 'mahiro-skill-profile-a-'))
  try {
    const profile = join(rootDir, 'agent')
    const pLegacy = join(rootDir, 'legacy-repo')
    const pNew = join(rootDir, 'new-repo')
    const wtNew = join(rootDir, 'wt-new')
    const pOptOut = join(rootDir, 'opt-out-repo')

    mkdirSync(join(profile, 'preferences', 'agent-skill-learning'), { recursive: true, mode: 0o700 })
    make(pLegacy, '.git')
    make(pNew, '.git', 'worktrees', 'wt-new')
    make(wtNew)
    writeFileSync(join(pNew, '.git', 'worktrees', 'wt-new', 'commondir'), '../..\n')
    writeFileSync(join(wtNew, '.git'), `gitdir: ${join(pNew, '.git', 'worktrees', 'wt-new')}\n`)
    make(pOptOut, '.git')

    const store = learningRoot(profile)
    save(join(store, 'scope.json'), { version: 1, project: pLegacy, enabled: true })
    assert.deepEqual(readProfileDefaults(store), { enabled: false, mode: 'ask' })
    assert.equal(readScopeEntry(store, pNew), undefined)

    // Turning on profile defaults preserves pLegacy, auto-enrolls pNew & wtNew lazily without creating dirs on disk.
    const enabledDefaults = configureProfileDefaults(profile, { enabled: true, mode: 'verify-auto' })
    assert.deepEqual(enabledDefaults, { enabled: true, mode: 'verify-auto' })
    assert.deepEqual(readProfileDefaults(store), { enabled: true, mode: 'verify-auto' })

    const legacyEntry = readScopeEntry(store, pLegacy)
    assert.equal(legacyEntry?.source, 'project')
    assert.equal(legacyEntry?.store, 'legacy')
    assert.equal(legacyEntry?.mode, 'ask')

    const newEntry = readScopeEntry(store, pNew)
    assert.ok(newEntry)
    assert.equal(newEntry.source, 'profile')
    assert.equal(newEntry.mode, 'verify-auto')
    assert.notEqual(newEntry.catalogRoot, store)
    assert.deepEqual(readScopeEntry(store, wtNew), newEntry)
    assert.equal(existsSync(newEntry.catalogRoot), false, 'reads must never create per-project directories')
    assert.deepEqual(describeSkills(newEntry.catalogRoot), [])
    assert.equal(existsSync(newEntry.catalogRoot), false)

    // First authorized write creates isolated catalog lazily without leaking into pLegacy.
    changeSkill(
      newEntry.catalogRoot,
      {
        slug: 'profile-repo-skill',
        expected: null,
        evidence: 'f'.repeat(64),
        targets: ['main'],
        description: 'Isolated repo procedure.',
        instructions: 'Keep repo-specific instructions isolated per project.',
      },
      () => true,
    )
    assert.equal(existsSync(newEntry.catalogRoot), true)
    assert.equal(describeSkills(newEntry.catalogRoot).length, 1)
    assert.equal(describeSkills(store).length, 0)

    // Per-project opt-out suppresses defaults for pOptOut only.
    configureScope(profile, pOptOut, false)
    assert.equal(readScopeEntry(store, pOptOut), undefined)
    assert.ok(readScopeEntry(store, pNew))

    // Per-project mode override promotes pNew's override while preserving its isolated catalogRoot!
    assert.equal(configureProjectMode(store, pNew, 'ask'), 'ask')
    const overridden = readScopeEntry(store, pNew)
    assert.equal(overridden?.source, 'project')
    assert.equal(overridden?.mode, 'ask')
    assert.equal(overridden?.catalogRoot, newEntry.catalogRoot)
    assert.equal(describeSkills(overridden!.catalogRoot).length, 1)

    // Disabling profile defaults preserves default mode and keeps explicitly enrolled legacy repo active.
    assert.deepEqual(configureProfileDefaults(profile, { enabled: false }), {
      enabled: false,
      mode: 'verify-auto',
    })
    assert.equal(readScopeEntry(store, pLegacy)?.enabled, true)
    assert.equal(readScopeEntry(store, join(rootDir, 'pNew2')), undefined)
  } finally {
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('store supports multi-skill capacity (32), extend/non-ASCII shrink guard, and deprecate/rollback', () => {
  const rootDir = mkdtempSync(join(realpathSync(tmpdir()), 'mahiro-skill-store-v2-'))
  try {
    const profile = join(rootDir, 'agent')
    const project = join(rootDir, 'repo')
    make(profile)
    make(project, '.git')
    configureScope(profile, project, true)
    const store = learningRoot(profile)
    let ev = 1
    const nextEv = () => (ev++).toString(16).padStart(64, '0')

    const initialThai =
      'ขั้นตอนตรวจงานภาษาไทยสำหรับโปรเจกต์นี้:\n1. รันตรวจสอบประเภทไฟล์ก่อนเสมอและห้ามข้ามขั้นตอน\n2. ตรวจสอบข้อความแจ้งเตือนไม่ให้มีอักขระพิเศษหรือลิงก์ภายนอกเกินจำเป็นในรายงาน\n3. ยืนยันผลลัพธ์จากเครื่องมือจริงทุกครั้งก่อนสรุปงานให้ผู้ใช้ทราบเสมอ'
    const first = changeSkill(
      store,
      {
        slug: 'thai-workflow',
        expected: null,
        evidence: nextEv(),
        targets: ['main', 'implementer'],
        description: 'Check Thai workflow constraints.',
        instructions: initialThai,
        operation: 'create',
      },
      () => true,
    )
    assert.equal(describeSkills(store).find((s) => s.slug === 'thai-workflow')?.operation, 'create')
    assert.deepEqual(first.roles, ['main', 'implementer'])

    // Extending with missing non-ASCII/length fails; appending passes.
    assert.equal(revisionKeepsSkill(initialThai, 'ขั้นตอนสั้นลงมาก', 'update'), false)
    assert.equal(revisionKeepsSkill(initialThai, `${initialThai.slice(0, 120)}`, 'extend'), false)
    assert.throws(
      () =>
        changeSkill(
          store,
          {
            slug: 'thai-workflow',
            expected: first.revision,
            evidence: nextEv(),
            targets: 'active',
            description: 'Check Thai workflow constraints.',
            instructions: 'Too short.',
            operation: 'update',
          },
          () => true,
        ),
      /drops too much existing content/,
    )

    const extendedText = `${initialThai}\n4. บันทึกสรุปผลหลังแก้ไขเสร็จเรียบร้อย`
    const v2 = changeSkill(
      store,
      {
        slug: 'thai-workflow',
        expected: first.revision,
        evidence: nextEv(),
        targets: 'active',
        description: 'Check Thai workflow constraints.',
        instructions: extendedText,
        operation: 'extend',
      },
      () => true,
    )
    assert.equal(describeSkills(store).find((s) => s.slug === 'thai-workflow')?.operation, 'extend')

    // Explicit allowShrink allows deliberate tightening.
    const shrunk = changeSkill(
      store,
      {
        slug: 'thai-workflow',
        expected: v2.revision,
        evidence: nextEv(),
        targets: 'active',
        description: 'Short Thai check.',
        instructions: 'ขั้นตอนสั้นที่ผ่านการอนุมัติแล้ว',
        operation: 'update',
        allowShrink: true,
      },
      () => true,
    )
    assert.equal(describeSkills(store).find((s) => s.slug === 'thai-workflow')?.operation, 'update')

    // Fill remaining 31 skill slots up to maxSkills (32).
    for (let i = 2; i <= maxSkills; i++) {
      changeSkill(
        store,
        {
          slug: `skill-${i}`,
          expected: null,
          evidence: nextEv(),
          targets: ['implementer'],
          description: `Skill slot ${i}`,
          instructions: `Follow verified rule ${i} carefully.`,
        },
        () => true,
      )
    }
    assert.equal(describeSkills(store).length, maxSkills)

    // 33rd active skill is blocked.
    assert.throws(
      () =>
        changeSkill(
          store,
          {
            slug: 'skill-overflow',
            expected: null,
            evidence: nextEv(),
            targets: ['implementer'],
            description: 'Overflow skill',
            instructions: 'Should not fit.',
          },
          () => true,
        ),
      /capacity reached/,
    )

    // Deprecate skill-32, verify count drops to 31, then rollback to restore it.
    const target32 = describeSkills(store).find((s) => s.slug === 'skill-32')!
    const dep = changeSkill(
      store,
      {
        slug: 'skill-32',
        expected: target32.ref,
        evidence: nextEv(),
        deprecateReason: 'Superseded by newer procedure.',
      },
      () => true,
    )
    assert.equal(dep.revision, null)
    assert.equal(describeSkills(store).length, maxSkills - 1)

    const restored = changeSkill(
      store,
      {
        slug: 'skill-32',
        expected: target32.ref,
        evidence: nextEv(),
      },
      () => true,
    )
    assert.equal(restored.revision, target32.ref)
    assert.equal(describeSkills(store).length, maxSkills)
  } finally {
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('signals.ts distills work steps, redacts secrets, detects loads, and evaluates EN/Thai signals', () => {
  const catalogRoot = '/tmp/profile/preferences/agent-skill-learning'
  const ref = 'b'.repeat(64)

  // trimWorkSteps keeps failed + immediate recovery successor ahead of trailing noise
  const manySteps: WorkStep[] = Array.from({ length: 100 }, (_, idx) => {
    if (idx === 4) return { tool: 'bash', summary: 'pnpm broken', failed: true, error: 'exit 1' }
    if (idx === 5) return { tool: 'bash', summary: 'pnpm fixed' }
    return { tool: 'read', summary: `read file-${idx}.ts` }
  })
  const trimmed = trimWorkSteps(manySteps, 10)
  assert.equal(trimmed.length, 10)
  assert.ok(trimmed.some((s) => s.summary === 'pnpm broken' && s.failed))
  assert.ok(trimmed.some((s) => s.summary === 'pnpm fixed'))

  // redactSignalText strips URLs, home/host paths ($HOME / ${HOME} / ~ / /Users), tokens, passwords, and control chars
  const redacted = redactSignalText(
    'check https://secret.example/foo ~/private/key /Users/alice/foo p="$HOME/ghq/github.com/pingdotgg/t3code" ${HOME}/.ssh/id_rsa sk-proj-abcdef1234567890 password=hunter2\nok',
  )
  assert.doesNotMatch(redacted, /https:\/\/|\/Users\/|~\/|\$HOME|\$\{HOME\}|pingdotgg|sk-proj-|hunter2|\n/)

  // extractWorkStep strips leading assignment/cd noise, preserves balanced quotes, and marks read-only lookups
  const rgStep = extractWorkStep(
    {
      toolName: 'bash',
      isError: true,
      input: { command: `p="$HOME/ghq/github.com/pingdotgg/t3code"; rg -n 'class Foo'` },
      content: [{ type: 'text', text: 'Command exited with code 1' }],
    },
    catalogRoot,
  )
  assert.equal(rgStep?.readOnlyLookup, true)
  assert.equal(rgStep?.summary, "rg -n 'class Foo'")
  assert.doesNotMatch(rgStep?.summary ?? '', /\$HOME|pingdotgg|\bp=/)

  const compoundReadOnly = extractWorkStep(
    {
      toolName: 'bash',
      isError: false,
      input: { command: "printf '=== Search ===\\n' && rg -n foo src" },
    },
    catalogRoot,
  )
  assert.equal(compoundReadOnly?.readOnlyLookup, true)
  const quotedEcho = extractWorkStep(
    { toolName: 'bash', isError: false, input: { command: "echo '$(pnpm build)'" } },
    catalogRoot,
  )
  assert.equal(quotedEcho?.readOnlyLookup, true)
  const redirectedEcho = extractWorkStep(
    { toolName: 'bash', isError: false, input: { command: 'echo hi > /tmp/out.txt' } },
    catalogRoot,
  )
  assert.equal(redirectedEcho?.readOnlyLookup, undefined)
  for (const subCmd of ['echo $(pnpm build)', 'echo "$(pnpm build)"']) {
    const subStep = extractWorkStep(
      { toolName: 'bash', isError: false, input: { command: subCmd } },
      catalogRoot,
    )
    assert.equal(subStep?.readOnlyLookup, undefined)
  }
  const compoundAction = extractWorkStep(
    {
      toolName: 'bash',
      isError: true,
      input: { command: "printf '=== Build ===\\n' && pnpm check --bad-flag" },
      content: [{ type: 'text', text: 'bad flag' }],
    },
    catalogRoot,
  )
  assert.equal(compoundAction?.readOnlyLookup, undefined)
  assert.equal(compoundAction?.summary, 'pnpm check --bad-flag')
  assert.equal(compoundAction?.operation, 'shell:pnpm:check')

  // detectSkillLoad handles skill, read, and read-only bash while skipping sed -i and errors
  assert.deepEqual(
    detectSkillLoad(
      { toolName: 'skill', isError: false, input: { skill: 'mh-learned-my-skill' } },
      catalogRoot,
    ),
    { slug: 'my-skill' },
  )
  assert.deepEqual(
    detectSkillLoad(
      {
        toolName: 'read',
        isError: false,
        input: { path: `${catalogRoot}/revisions/${ref}/mh-learned-my-skill/SKILL.md` },
      },
      catalogRoot,
    ),
    { slug: 'my-skill', ref },
  )
  assert.equal(
    detectSkillLoad(
      {
        toolName: 'read',
        isError: true,
        input: { path: `${catalogRoot}/revisions/${ref}/mh-learned-my-skill/SKILL.md` },
      },
      catalogRoot,
    ),
    undefined,
  )
  assert.deepEqual(
    detectSkillLoad(
      {
        toolName: 'bash',
        isError: false,
        input: { command: `cat ${catalogRoot}/revisions/${ref}/mh-learned-a/SKILL.md` },
      },
      catalogRoot,
    ),
    { slug: 'a', ref },
  )
  assert.equal(
    detectSkillLoad(
      {
        toolName: 'bash',
        isError: false,
        input: { command: `sed -i '' 's/a/b/' ${catalogRoot}/revisions/${ref}/mh-learned-a/SKILL.md` },
      },
      catalogRoot,
    ),
    undefined,
  )
  assert.equal(
    extractWorkStep({ toolName: 'mh_skill_learning', isError: false, input: {} }, catalogRoot),
    undefined,
  )

  // Transient error, read-only exploration misses, and diagnostic lookups are filtered out
  assert.equal(isTransientEnvironmentError('ENOENT: no such file'), true)
  assert.equal(isTransientEnvironmentError('HTTP 429 rate limit'), true)
  const ignored = evaluateTurnSignals({
    steps: [
      { tool: 'bash', summary: 'bash run', failed: true, error: 'ENOENT missing binary' },
      { tool: 'bash', summary: 'bash ok' },
    ],
    userCorrected: false,
    loadedSkills: new Set(),
    activeSlugs: new Set(),
    seenFingerprints: new Set(),
  })
  assert.equal(ignored, null)

  for (const noiseSteps of [
    [rgStep!, extractWorkStep({ toolName: 'mcp__demo__codemode', isError: false, input: {} }, catalogRoot)!],
    [
      extractWorkStep(
        {
          toolName: 'bash',
          isError: true,
          input: { command: 'grep -rn missing src' },
          content: [{ type: 'text', text: 'exit 1' }],
        },
        catalogRoot,
      )!,
      extractWorkStep({ toolName: 'bash', isError: false, input: { command: 'pnpm check' } }, catalogRoot)!,
    ],
    [
      extractWorkStep(
        {
          toolName: 'bash',
          isError: true,
          input: { command: 'git -C repo grep missing' },
          content: [{ type: 'text', text: 'exit 1' }],
        },
        catalogRoot,
      )!,
      extractWorkStep({ toolName: 'bash', isError: false, input: { command: 'pnpm check' } }, catalogRoot)!,
    ],
    [
      { tool: 'read', summary: 'read missing.ts', failed: true, error: 'not found' } as WorkStep,
      { tool: 'bash', summary: 'pnpm check' } as WorkStep,
    ],
    [
      { tool: 'bash', summary: 'pnpm test', failed: true, error: 'test failed' } as WorkStep,
      { tool: 'read', summary: 'read package.json', readOnlyLookup: true } as WorkStep,
    ],
    [
      extractWorkStep(
        {
          toolName: 'mcp__demo__interact',
          isError: true,
          input: {},
          content: [{ type: 'text', text: 'element detached' }],
        },
        catalogRoot,
      )!,
      extractWorkStep({ toolName: 'codemode', isError: false, input: {} }, catalogRoot)!,
    ],
    [
      extractWorkStep(
        {
          toolName: 'subagent',
          isError: true,
          input: { subagent_type: 'worker', description: 'scan failed' },
          content: [{ type: 'text', text: 'failed' }],
        },
        catalogRoot,
      )!,
      extractWorkStep({ toolName: 'bash', isError: false, input: { command: 'pnpm check' } }, catalogRoot)!,
    ],
    [
      extractWorkStep(
        {
          toolName: 'subagent',
          isError: true,
          input: { subagent_type: 'research', description: 'scan failed' },
          content: [{ type: 'text', text: 'failed' }],
        },
        catalogRoot,
      )!,
      extractWorkStep(
        { toolName: 'subagent', isError: false, input: { subagent_type: 'worker', description: 'patch ok' } },
        catalogRoot,
      )!,
    ],
    [
      compoundAction!,
      extractWorkStep({ toolName: 'bash', isError: false, input: { command: 'pnpm build' } }, catalogRoot)!,
    ],
  ]) {
    assert.equal(
      evaluateTurnSignals({
        steps: noiseSteps,
        userCorrected: false,
        loadedSkills: new Set(),
        activeSlugs: new Set(),
        seenFingerprints: new Set(),
      }),
      null,
    )
  }

  // Real same-tool + same-operation failure -> recovery produces a technique signal
  const pnpmRecovery = evaluateTurnSignals({
    steps: [
      compoundAction!,
      extractWorkStep(
        { toolName: 'bash', isError: false, input: { command: 'pnpm --filter app check' } },
        catalogRoot,
      )!,
    ],
    userCorrected: false,
    loadedSkills: new Set(),
    activeSlugs: new Set(),
    seenFingerprints: new Set(),
  })
  assert.equal(pnpmRecovery?.kind, 'technique')
  assert.equal(pnpmRecovery?.evidenceSteps[0]?.operation, 'shell:pnpm:check')
  const bashRecovery = evaluateTurnSignals({
    steps: [
      extractWorkStep(
        {
          toolName: 'bash',
          isError: true,
          input: { command: 'node -e "process.exit(2)"' },
          content: [{ type: 'text', text: 'exit 2' }],
        },
        catalogRoot,
      )!,
      extractWorkStep(
        { toolName: 'bash', isError: false, input: { command: 'node -e "console.log(1)"' } },
        catalogRoot,
      )!,
    ],
    userCorrected: false,
    loadedSkills: new Set(),
    activeSlugs: new Set(),
    seenFingerprints: new Set(),
  })
  assert.equal(bashRecovery?.kind, 'technique')

  // technique signal (create vs extend at cap)
  const tech = evaluateTurnSignals({
    steps: [
      { tool: 'bash', summary: 'pnpm check --bad-flag', failed: true, error: 'bad flag' },
      { tool: 'bash', summary: 'pnpm check' },
    ],
    userCorrected: false,
    loadedSkills: new Set(),
    activeSlugs: new Set(),
    seenFingerprints: new Set(),
  })
  assert.equal(tech?.kind, 'technique')
  assert.equal(tech?.suggestedAction, 'create')
  assert.equal(
    evaluateTurnSignals({
      steps: [
        { tool: 'bash', summary: 'pnpm check --bad-flag', failed: true, error: 'bad flag' },
        { tool: 'bash', summary: 'pnpm check' },
      ],
      userCorrected: false,
      loadedSkills: new Set(),
      activeSlugs: new Set(['s1']),
      seenFingerprints: new Set(),
      maxSkills: 1,
    })?.suggestedAction,
    'extend',
  )

  // outdated_skill takes priority over technique when active skill was loaded
  const outdated = evaluateTurnSignals({
    steps: [
      { tool: 'read', summary: 'read my-skill', loadedSkill: 'my-skill' },
      { tool: 'bash', summary: 'pnpm test --bad', failed: true, error: 'exit 2' },
      { tool: 'bash', summary: 'pnpm test' },
    ],
    userCorrected: false,
    loadedSkills: new Set(['my-skill']),
    activeSlugs: new Set(['my-skill']),
    seenFingerprints: new Set(),
  })
  assert.equal(outdated?.kind, 'outdated_skill')
  assert.equal(outdated?.targetSlug, 'my-skill')
  assert.equal(outdated?.suggestedAction, 'update')
  assert.equal(
    evaluateTurnSignals({
      steps: [
        { tool: 'read', summary: 'read my-skill', loadedSkill: 'my-skill' },
        { tool: 'bash', summary: 'pnpm test --bad', failed: true, error: 'exit 2' },
        { tool: 'bash', summary: 'pnpm test' },
      ],
      userCorrected: false,
      loadedSkills: new Set(['my-skill']),
      activeSlugs: new Set(['my-skill']),
      seenFingerprints: new Set([outdated!.id]),
    }),
    null,
  )

  // EN + Thai correction detection
  assert.equal(detectUserCorrection("don't run npm test, always use pnpm check"), true)
  assert.equal(detectUserCorrection('อย่าใช้วิธีเดิม ให้ใช้ pnpm check:fast แทน'), true)
  const corr = evaluateTurnSignals({
    steps: [{ tool: 'bash', summary: 'bash pnpm check:fast' }],
    userCorrected: true,
    loadedSkills: new Set(),
    activeSlugs: new Set(),
    seenFingerprints: new Set(),
  })
  assert.equal(corr?.kind, 'correction')
  assert.equal(corr?.suggestedAction, 'create')

  // Hardened redaction prevents host paths, config flags, and space-separated tokens from leaking in summary or operation
  for (const [cmd, expectedOp] of [
    ['docker --config /Users/alice/.docker/secret ps', 'shell:docker:ps'],
    ['pnpm --config /Users/alice/private/rc check', 'shell:pnpm:check'],
    ['npm --userconfig /Users/alice/.npmrc test', 'shell:npm:test'],
    ['kubectl --token my_kube_secret_val get pods', 'shell:kubectl:get'],
  ] as const) {
    const step = extractWorkStep({ toolName: 'bash', isError: false, input: { command: cmd } }, catalogRoot)!
    assert.equal(step.operation, expectedOp)
    assert.doesNotMatch(step.summary, /\/Users|\/users|alice|\.npmrc|my_kube_secret_val|secret/)
    assert.doesNotMatch(step.operation ?? '', /\/Users|\/users|alice|\.npmrc|my_kube_secret_val|secret/)
  }
  const kubectlStep = extractWorkStep(
    { toolName: 'bash', isError: false, input: { command: 'kubectl --token my_kube_secret_val get pods' } },
    catalogRoot,
  )!
  assert.match(kubectlStep.summary, /--token \[redacted\]/)

  for (const cmd of [
    'kubectl --unknown-flag secret_val get pods',
    'node /Users/alice/private/secret.mjs',
    '/Users/alice/private/custom-secret.sh arg',
  ]) {
    const step = extractWorkStep({ toolName: 'bash', isError: false, input: { command: cmd } }, catalogRoot)!
    assert.equal(step.operation, undefined)
    assert.doesNotMatch(step.summary, /\/Users|\/users|alice|custom-secret|secret\.mjs/)
  }

  assert.equal(
    evaluateTurnSignals({
      steps: [
        extractWorkStep(
          {
            toolName: 'bash',
            isError: true,
            input: { command: 'node /Users/alice/private/secret.mjs' },
            content: [{ type: 'text', text: 'exit 1' }],
          },
          catalogRoot,
        )!,
        extractWorkStep(
          { toolName: 'bash', isError: false, input: { command: 'node /Users/alice/private/other.mjs' } },
          catalogRoot,
        )!,
      ],
      userCorrected: false,
      loadedSkills: new Set(),
      activeSlugs: new Set(),
      seenFingerprints: new Set(),
    }),
    null,
  )

  // Package manager run/exec/dlx and npx match the underlying script/package instead of colliding on the verb
  for (const [failedCmd, okCmd] of [
    ['npm run lint', 'npm run build'],
    ['pnpm run check', 'pnpm run build'],
    ['pnpm exec tsc', 'pnpm exec biome'],
    ['npx tsc', 'npx biome'],
    ['node scripts/a.mjs', 'node scripts/b.mjs'],
    ['python3 a.py', 'python3 b.py'],
    ['python3 -c "a"', 'python3 -c "b"'],
    ['bash -c foo', 'bash -c bar'],
  ] as const) {
    assert.equal(
      evaluateTurnSignals({
        steps: [
          extractWorkStep(
            {
              toolName: 'bash',
              isError: true,
              input: { command: failedCmd },
              content: [{ type: 'text', text: 'exit 1' }],
            },
            catalogRoot,
          )!,
          extractWorkStep({ toolName: 'bash', isError: false, input: { command: okCmd } }, catalogRoot)!,
        ],
        userCorrected: false,
        loadedSkills: new Set(),
        activeSlugs: new Set(),
        seenFingerprints: new Set(),
      }),
      null,
    )
  }

  for (const [failedCmd, okCmd, expectedOp] of [
    ['pnpm run check --bad', 'pnpm check', 'shell:pnpm:check'],
    ['npm run test --bad', 'npm test', 'shell:npm:test'],
    ['node scripts/a.mjs --bad', 'node scripts/a.mjs', 'shell:node:script:scripts/a.mjs'],
    ['python3 -m pytest -k foo', 'python3 -m pytest', 'shell:python3:m:pytest'],
    ['bash -c "pnpm check --bad"', 'bash -c "pnpm check"', 'shell:pnpm:check'],
  ] as const) {
    const signal = evaluateTurnSignals({
      steps: [
        extractWorkStep(
          {
            toolName: 'bash',
            isError: true,
            input: { command: failedCmd },
            content: [{ type: 'text', text: 'exit 1' }],
          },
          catalogRoot,
        )!,
        extractWorkStep({ toolName: 'bash', isError: false, input: { command: okCmd } }, catalogRoot)!,
      ],
      userCorrected: false,
      loadedSkills: new Set(),
      activeSlugs: new Set(),
      seenFingerprints: new Set(),
    })
    assert.equal(signal?.kind, 'technique')
    assert.equal(signal?.evidenceSteps[0]?.operation, expectedOp)
  }

  const scriptWithEvalArg = extractWorkStep(
    { toolName: 'bash', isError: false, input: { command: 'node scripts/foo.mjs --eval' } },
    catalogRoot,
  )!
  assert.equal(scriptWithEvalArg.operation, 'shell:node:script:scripts/foo.mjs')

  // Process substitution excludes read-only lookup classification while quoted string literal stays read-only
  const procSubStep = extractWorkStep(
    { toolName: 'bash', isError: false, input: { command: 'cat <(pnpm build)' } },
    catalogRoot,
  )!
  assert.equal(procSubStep.readOnlyLookup, undefined)
  assert.equal(procSubStep.operation, undefined)
  const quotedProcSubStep = extractWorkStep(
    { toolName: 'bash', isError: false, input: { command: "echo '<(pnpm build)'" } },
    catalogRoot,
  )!
  assert.equal(quotedProcSubStep.readOnlyLookup, true)

  // Pass 2 redaction: redact before truncation, handle escaped quotes, compound flags, Basic auth, curl -u, URIs, and attached/quoted paths
  const longFlagSecret = extractWorkStep(
    {
      toolName: 'bash',
      isError: false,
      input: {
        command:
          'cli --password="my very long secret password with spaces that exceeds sixty four characters easily"',
      },
    },
    catalogRoot,
  )!
  assert.doesNotMatch(longFlagSecret.summary, /very|long|secret|password|exceeds|easily/)
  assert.match(longFlagSecret.summary, /\[redacted\]/)

  const longEnvSecret = extractWorkStep(
    {
      toolName: 'bash',
      isError: false,
      input: {
        command:
          'API_KEY="my very long secret value with spaces that exceeds sixty four characters easily" cli run',
      },
    },
    catalogRoot,
  )!
  assert.doesNotMatch(longEnvSecret.summary, /very|long|secret|value|exceeds|easily/)

  const escapedQuoteStep = extractWorkStep(
    {
      toolName: 'bash',
      isError: false,
      input: { command: 'cli --token "secret with \\"escaped\\" quote and trailing words"' },
    },
    catalogRoot,
  )!
  assert.doesNotMatch(escapedQuoteStep.summary, /secret|escaped|quote|trailing/)
  assert.match(escapedQuoteStep.summary, /--token \[redacted\]/)

  for (const flag of [
    '--api-token',
    '--github-token',
    '--secret-key',
    '--db-password',
    '--refresh-token',
    '--private-key',
  ]) {
    const cmdStep = extractWorkStep(
      { toolName: 'bash', isError: false, input: { command: `cli ${flag} supersecret123` } },
      catalogRoot,
    )!
    assert.doesNotMatch(cmdStep.summary, /supersecret123/)
  }

  const subagentFlagStep = extractWorkStep(
    {
      toolName: 'subagent',
      isError: false,
      input: { subagent_type: 'worker', description: 'deploy with --api-token supersecret123' },
    },
    catalogRoot,
  )!
  assert.doesNotMatch(subagentFlagStep.summary, /supersecret123/)
  assert.match(subagentFlagStep.summary, /--api-token \[redacted\]/)

  for (const kv of [
    'cli --secret_key=supersecret123',
    'cli --private-key=supersecret123',
    'cli --bearer=supersecret123',
    'cli --auth=supersecret123',
    'curl -H "Authorization: Basic dXNlcjpwYXNz"',
    'curl -u admin:supersecret123 https://api.example.com',
    'psql postgres://admin:supersecret123@db.internal:5432/prod',
    'redis-cli -u redis://:supersecret123@cache.internal:6379',
  ]) {
    const step = extractWorkStep({ toolName: 'bash', isError: false, input: { command: kv } }, catalogRoot)!
    assert.doesNotMatch(step.summary, /supersecret123|dXNlcjpwYXNz|db\.internal|cache\.internal/)
  }
  assert.equal(redactSignalText('Basic testing passed'), 'Basic testing passed')
  assert.equal(
    redactSignalText(redactSignalText('curl -H "Authorization: Basic dXNlcjpwYXNz" -u admin:supersecret123')),
    redactSignalText('curl -H "Authorization: Basic dXNlcjpwYXNz" -u admin:supersecret123'),
  )

  for (const attachedPathCmd of [
    'git -C/Users/alice/private/repo status',
    'pnpm -C/Users/alice/private/app check',
    'git -C "/Users/alice/My Private Folder/secret-repo" status',
    'curl -d @/Users/alice/private/secret.json https://api.example.com',
    'echo hi >/Users/alice/private/out.txt',
    'cat </Users/alice/private/secret.txt',
    "bash -c 'FOO=1;/Users/alice/private/secret.sh'",
    'open file:///Users/alice/private/secret.html',
  ]) {
    const step = extractWorkStep(
      { toolName: 'bash', isError: false, input: { command: attachedPathCmd } },
      catalogRoot,
    )!
    assert.doesNotMatch(
      step.summary,
      /\/Users|alice|private|My Private Folder|secret-repo|secret\.json|secret\.txt|secret\.sh|secret\.html|out\.txt/,
    )
  }

  // Pass 2 fail-closed preservation: truncated summary never reverses missing operation or non-readOnlyLookup
  assert.equal(
    evaluateTurnSignals({
      steps: [
        extractWorkStep(
          {
            toolName: 'bash',
            isError: true,
            input: { command: 'pnpm check --a --b $(failing_cmd)' },
            content: [{ type: 'text', text: 'exit 1' }],
          },
          catalogRoot,
        )!,
        extractWorkStep(
          { toolName: 'bash', isError: false, input: { command: 'pnpm check --a --c' } },
          catalogRoot,
        )!,
      ],
      userCorrected: false,
      loadedSkills: new Set(),
      activeSlugs: new Set(),
      seenFingerprints: new Set(),
    }),
    null,
  )
  assert.equal(
    evaluateTurnSignals({
      steps: [
        extractWorkStep(
          {
            toolName: 'bash',
            isError: true,
            input: {
              command: 'bash -c "pnpm check --flag-one-very-long-argument-to-push-past-60-chars $(bad)"',
            },
            content: [{ type: 'text', text: 'exit 1' }],
          },
          catalogRoot,
        )!,
        extractWorkStep(
          { toolName: 'bash', isError: false, input: { command: 'bash -c "pnpm check"' } },
          catalogRoot,
        )!,
      ],
      userCorrected: false,
      loadedSkills: new Set(),
      activeSlugs: new Set(),
      seenFingerprints: new Set(),
    }),
    null,
  )

  for (const failedNonReadOnlyCmd of ['cat a b c <(failing_cmd)', 'echo a b c >/tmp/out.txt']) {
    const failedStep = extractWorkStep(
      {
        toolName: 'bash',
        isError: true,
        input: { command: failedNonReadOnlyCmd },
        content: [{ type: 'text', text: 'exit 1' }],
      },
      catalogRoot,
    )!
    assert.equal(failedStep.readOnlyLookup, undefined)
    const stepsWithTrailingReads: WorkStep[] = [
      failedStep,
      extractWorkStep({ toolName: 'bash', isError: false, input: { command: 'pnpm check' } }, catalogRoot)!,
      ...Array.from({ length: 80 }, (_, idx) => ({
        tool: 'read',
        summary: `read file-${idx}.ts`,
        readOnlyLookup: true as const,
      })),
    ]
    const retained = trimWorkSteps(stepsWithTrailingReads, 10)
    assert.equal(retained.includes(failedStep), true)
  }

  // Non-blocking parser refinements: yarn workspace, node --inspect, and rg >&2
  assert.equal(
    evaluateTurnSignals({
      steps: [
        extractWorkStep(
          {
            toolName: 'bash',
            isError: true,
            input: { command: 'yarn workspace app lint' },
            content: [{ type: 'text', text: 'lint failed' }],
          },
          catalogRoot,
        )!,
        extractWorkStep(
          { toolName: 'bash', isError: false, input: { command: 'yarn workspace app build' } },
          catalogRoot,
        )!,
      ],
      userCorrected: false,
      loadedSkills: new Set(),
      activeSlugs: new Set(),
      seenFingerprints: new Set(),
    }),
    null,
  )
  const yarnWsSignal = evaluateTurnSignals({
    steps: [
      extractWorkStep(
        {
          toolName: 'bash',
          isError: true,
          input: { command: 'yarn workspace app run lint --bad' },
          content: [{ type: 'text', text: 'lint failed' }],
        },
        catalogRoot,
      )!,
      extractWorkStep(
        { toolName: 'bash', isError: false, input: { command: 'yarn workspace app lint' } },
        catalogRoot,
      )!,
    ],
    userCorrected: false,
    loadedSkills: new Set(),
    activeSlugs: new Set(),
    seenFingerprints: new Set(),
  })
  assert.equal(yarnWsSignal?.kind, 'technique')
  assert.equal(yarnWsSignal?.evidenceSteps[0]?.operation, 'shell:yarn:lint')

  assert.equal(
    extractWorkStep(
      { toolName: 'bash', isError: false, input: { command: 'node --inspect scripts/a.mjs' } },
      catalogRoot,
    )?.operation,
    'shell:node:script:scripts/a.mjs',
  )
  assert.equal(
    extractWorkStep(
      { toolName: 'bash', isError: false, input: { command: 'node --inspect-brk=9229 scripts/a.mjs' } },
      catalogRoot,
    )?.operation,
    'shell:node:script:scripts/a.mjs',
  )
  assert.equal(
    extractWorkStep({ toolName: 'bash', isError: false, input: { command: 'rg foo >&2' } }, catalogRoot)
      ?.readOnlyLookup,
    true,
  )

  // Pass 3 hardening: B1-1 boolean-flag shift & --use-bearer word-boundary
  const noAuthToken = extractWorkStep(
    { toolName: 'bash', isError: false, input: { command: 'cli --no-auth --token supersecret123' } },
    catalogRoot,
  )!
  assert.doesNotMatch(noAuthToken.summary, /supersecret123/)
  assert.match(noAuthToken.summary, /--no-auth --token \[redacted\]/)

  const skipAuthPassword = extractWorkStep(
    { toolName: 'bash', isError: false, input: { command: 'cli --skip-auth --password supersecret123' } },
    catalogRoot,
  )!
  assert.doesNotMatch(skipAuthPassword.summary, /supersecret123/)
  assert.match(skipAuthPassword.summary, /--skip-auth --password \[redacted\]/)

  const useBearerApiKey = extractWorkStep(
    { toolName: 'bash', isError: false, input: { command: 'cli --use-bearer --api-key supersecret123' } },
    catalogRoot,
  )!
  assert.doesNotMatch(useBearerApiKey.summary, /supersecret123|--use-Bearer/)
  assert.match(useBearerApiKey.summary, /--use-bearer --api-key \[redacted\]/)

  assert.match(redactSignalText('cli --auth -- --token supersecret123'), /--auth -- --token \[redacted\]/)
  assert.equal(redactSignalText('cli --no-auth deploy'), 'cli --no-auth deploy')

  for (const [cmd, expectedPattern] of [
    ['cli --auth --token supersecret123', /^cli --auth --token \[redacted\]$/],
    ['cli --auth -token supersecret123', /^cli --auth -token \[redacted\]$/],
    ['cli -- --token supersecret123', /^cli -- --token \[redacted\]$/],
    ['cli --auth -- --token supersecret123', /^cli --auth -- --token$/],
    ['cli --no-auth deploy', /^cli --no-auth deploy$/],
  ] as const) {
    const step = extractWorkStep({ toolName: 'bash', isError: false, input: { command: cmd } }, catalogRoot)!
    assert.doesNotMatch(step.summary, /supersecret123/)
    assert.match(step.summary, expectedPattern)
  }

  // Pass 3 hardening: B1-2 bash -c escaped quotes in summary and operation + fail-closed cousins
  const bashEnvEscaped = extractWorkStep(
    {
      toolName: 'bash',
      isError: false,
      input: { command: 'bash -c "API_KEY=\\"my secret with spaces\\" pnpm deploy"' },
    },
    catalogRoot,
  )!
  assert.equal(bashEnvEscaped.operation, 'shell:pnpm:deploy')
  assert.doesNotMatch(bashEnvEscaped.summary, /my|secret|with|spaces/)
  assert.match(bashEnvEscaped.summary, /pnpm deploy/)

  const bashTokenEscaped = extractWorkStep(
    {
      toolName: 'bash',
      isError: false,
      input: { command: 'bash -c "cli --token \\"my secret with spaces\\" && echo ok"' },
    },
    catalogRoot,
  )!
  assert.equal(bashTokenEscaped.operation, 'shell:cli')
  assert.match(bashTokenEscaped.summary, /--token \[redacted\]/)
  assert.doesNotMatch(bashTokenEscaped.summary, /my|secret|with|spaces/)

  const bashUnclosed = extractWorkStep(
    {
      toolName: 'bash',
      isError: false,
      input: { command: 'bash -c "API_KEY=\\"unclosed secret pnpm deploy"' },
    },
    catalogRoot,
  )!
  assert.equal(bashUnclosed.operation, undefined)
  assert.doesNotMatch(bashUnclosed.summary, /unclosed|secret/)

  const bashEscapedSingle = extractWorkStep(
    {
      toolName: 'bash',
      isError: false,
      input: { command: String.raw`bash -c "API_KEY=\\'my secret word\\' pnpm deploy"` },
    },
    catalogRoot,
  )!
  assert.equal(bashEscapedSingle.operation, undefined)

  const bashEscapedCmdSub = extractWorkStep(
    {
      toolName: 'bash',
      isError: false,
      input: { command: String.raw`bash -c "pnpm check \$(bad)"` },
    },
    catalogRoot,
  )!
  assert.equal(bashEscapedCmdSub.operation, undefined)

  // Pass 3 hardening: B1-3 JSON-quoted & escaped-JSON keys
  const jsonPayloadCmd = extractWorkStep(
    {
      toolName: 'bash',
      isError: false,
      input: {
        command: 'curl -d \'{"api_key":"supersecret123","password":"hunter2"}\' https://api.example.com',
      },
    },
    catalogRoot,
  )!
  assert.doesNotMatch(jsonPayloadCmd.summary, /supersecret123|hunter2|api\.example\.com/)

  const jsonErrorText = redactSignalText(
    '{"error":"unauthorized","token":"supersecret123","api_key":"key999"}',
  )
  assert.match(jsonErrorText, /"error":"unauthorized"/)
  assert.doesNotMatch(jsonErrorText, /supersecret123|key999/)

  const escapedJsonCmd = extractWorkStep(
    {
      toolName: 'bash',
      isError: false,
      input: {
        command: String.raw`curl -d "{\"api_key\":\"supersecret123\",\"accessToken\":\"tok999\"}" https://api.example.com`,
      },
    },
    catalogRoot,
  )!
  assert.doesNotMatch(escapedJsonCmd.summary, /supersecret123|tok999|api\.example\.com/)

  // Pass 3 hardening: B1-4 query params on non-HTTP URIs, quoted attached/flag= paths, quoted --flag=val, Cookie headers
  for (const queryCmd of [
    'wscat -c wss://api.example.com/ws?token=supersecret123',
    'psql postgres://db.internal:5432/prod?password=supersecret123',
  ]) {
    const step = extractWorkStep(
      { toolName: 'bash', isError: false, input: { command: queryCmd } },
      catalogRoot,
    )!
    assert.doesNotMatch(step.summary, /supersecret123/)
  }

  for (const quotedPathCmd of [
    'git "-C/Users/alice/My Private Folder/repo" status',
    'git "--git-dir=/Users/alice/My Private Folder/repo" status',
    "git '--work-tree=/Users/alice/My Private Folder/repo' status",
  ]) {
    const step = extractWorkStep(
      { toolName: 'bash', isError: false, input: { command: quotedPathCmd } },
      catalogRoot,
    )!
    assert.doesNotMatch(step.summary, /\/Users|alice|My Private Folder|repo/)
  }

  for (const quotedFlagKv of [
    'cli "--password=my secret with spaces"',
    "cli '--api-token=my secret with spaces'",
    String.raw`bash -c "cli \"--password=my secret with spaces\""`,
  ]) {
    const step = extractWorkStep(
      { toolName: 'bash', isError: false, input: { command: quotedFlagKv } },
      catalogRoot,
    )!
    assert.doesNotMatch(step.summary, /my|secret|with|spaces|password|api-token/)
  }

  for (const cookieCmd of [
    'curl -H "Cookie: theme=dark; sid=supersecret123" https://api.example.com',
    'curl -H "Set-Cookie: sid=supersecret123; HttpOnly" https://api.example.com',
    String.raw`bash -c "curl -H \"Cookie: theme=dark; sid=supersecret123\" https://api.example.com"`,
  ]) {
    const step = extractWorkStep(
      { toolName: 'bash', isError: false, input: { command: cookieCmd } },
      catalogRoot,
    )!
    assert.doesNotMatch(step.summary, /theme|dark|sid|supersecret123|HttpOnly|api\.example\.com/)
  }

  // Pass 3 non-blocking fixes: backslash-escaped spaces in paths, quoted credential/query URIs, multiline PEM, redirect append
  for (const escapedPathCmd of [
    String.raw`cat /Users/alice/My\ Private\ Folder/secret.txt`,
    String.raw`open file:///Users/alice/My\ Private\ Folder/secret.html`,
  ]) {
    const step = extractWorkStep(
      { toolName: 'bash', isError: false, input: { command: escapedPathCmd } },
      catalogRoot,
    )!
    assert.doesNotMatch(step.summary, /\/Users|alice|My|Private|Folder|secret/)
  }

  for (const quotedUriCmd of [
    'psql "postgres://admin:my secret@db.internal:5432/prod"',
    'psql "postgres://db.internal:5432/prod?password=my secret"',
  ]) {
    const step = extractWorkStep(
      { toolName: 'bash', isError: false, input: { command: quotedUriCmd } },
      catalogRoot,
    )!
    assert.doesNotMatch(step.summary, /admin|my|secret|db\.internal|password/)
  }

  const multilinePem = redactSignalText(
    'err\n-----BEGIN RSA PRIVATE KEY-----\nMIIEsupersecretbody\nline2==\n-----END RSA PRIVATE KEY-----\ndone',
  )
  assert.match(multilinePem, /err \[redacted-key\] done/)
  assert.doesNotMatch(multilinePem, /MIIE|supersecretbody|line2|END RSA/)

  assert.equal(
    extractWorkStep(
      { toolName: 'bash', isError: false, input: { command: 'rg foo 2>>/dev/null' } },
      catalogRoot,
    )?.readOnlyLookup,
    true,
  )
  assert.equal(
    extractWorkStep(
      { toolName: 'bash', isError: false, input: { command: String.raw`rg foo \>>/tmp/out.txt` } },
      catalogRoot,
    )?.readOnlyLookup,
    undefined,
  )
  assert.equal(
    extractWorkStep({ toolName: 'bash', isError: false, input: { command: 'rg foo 2>>&1' } }, catalogRoot)
      ?.readOnlyLookup,
    undefined,
  )

  // Pass 4 hardening: B3-1..B3-6 & non-blocking parity/classification fixes
  for (const redosInput of [
    'a-'.repeat(10000),
    'a://'.repeat(5000),
    '(-u'.repeat(5000),
    '(--user='.repeat(5000),
    '(-u '.repeat(5000),
    '-u "\\'.repeat(5000),
    ' "-u\\'.repeat(5000),
    'X-'.repeat(10000),
    String.raw`-u \'`.repeat(5000),
    String.raw`(-u \'`.repeat(5000),
    String.raw`--user=\'`.repeat(5000),
  ]) {
    const start = performance.now()
    redactSignalText(redosInput)
    const elapsedMs = performance.now() - start
    assert.ok(elapsedMs < 100, `ReDoS check exceeded 100ms (${elapsedMs.toFixed(1)}ms)`)
  }

  for (const [cmd, forbidden, required] of [
    ['cli --authorization Bearer mysecret123', /mysecret123/, /--authorization \[redacted\]/],
    ['cli --token Bearer mysecret123', /mysecret123/, /--token \[redacted\]/],
    ['cli --auth Basic dXNlcjpwYXNz', /dXNlcjpwYXNz/, /--auth \[redacted\]/],
    ['cli --auth Basic shortpass', /shortpass/, /--auth \[redacted\]/],
    ['cli --authorization Token mysecret123', /mysecret123/, /--authorization \[redacted\]/],
    ['cli --auth Basic --verbose', /^$/i, /--verbose/],
  ] as const) {
    const step = extractWorkStep({ toolName: 'bash', isError: false, input: { command: cmd } }, catalogRoot)!
    assert.doesNotMatch(step.summary, forbidden)
    assert.match(step.summary, required)
  }

  for (const quotedFlagUri of [
    'psql "--dbname=postgres://admin:my secret@db.internal:5432/prod"',
    "psql '--dbname=postgres://admin:my secret@db.internal:5432/prod'",
    'cli "DATABASE_URL=postgres://admin:my secret@db.internal:5432/prod"',
    String.raw`bash -c "cli \"--flag=postgres://admin:my secret@db.internal:5432/prod\""`,
    'curl "--url=https://api.example.com/v1?sig=my secret"',
    'wscat "--connect=wss://api.example.com/ws?q=my secret"',
    String.raw`psql postgres://admin:my\ secret@db.internal:5432/prod`,
  ]) {
    const redacted = redactSignalText(quotedFlagUri)
    assert.doesNotMatch(redacted, /admin|my|secret|db\.internal|api\.example\.com|sig=/)
    assert.match(redacted, /\[url\]/)
  }

  assert.equal(
    redactSignalText(String.raw`bash -c "cli \"https://api.example.com/a\" && pnpm deploy"`),
    String.raw`bash -c "cli \"[url]\" && pnpm deploy"`,
  )
  assert.equal(
    redactSignalText(
      String.raw`bash -c "psql \"postgres://admin:my secret@db.internal:5432/prod\" && pnpm deploy"`,
    ),
    String.raw`bash -c "psql \"[url]\" && pnpm deploy"`,
  )
  assert.equal(
    redactSignalText(String.raw`bash -c "git \"-C/Users/alice/My Private/repo\" status"`),
    String.raw`bash -c "git \"-C[path]\" status"`,
  )

  for (const [headerInput, forbidden, required] of [
    [
      "Response header Cookie: a='b'; sid=supersecret123",
      /'b'|sid|supersecret123/,
      /^Response header \[redacted\]$/,
    ],
    [
      'Response header Cookie: a="b"; sid=supersecret123',
      /"b"|sid|supersecret123/,
      /^Response header \[redacted\]$/,
    ],
    [
      'Response header Authorization: Custom "tok1" supersecret123',
      /Custom|tok1|supersecret123/,
      /^Response header \[redacted\]$/,
    ],
    [
      'Response header X-My-Api-Key: foo"bar"supersecret123',
      /foo|bar|supersecret123/,
      /^Response header \[redacted\]$/,
    ],
    ['Response header Authorization: 1|supersecret123', /supersecret123/, /^Response header \[redacted\]$/],
    [
      'curl -H "Cookie: a=\'b\'; sid=supersecret123" && pnpm deploy',
      /supersecret123|sid=|'b'/,
      /"\[redacted\]" && pnpm deploy/,
    ],
    [
      String.raw`bash -c "curl -H \"Cookie: a='b'; sid=supersecret123\" && pnpm deploy"`,
      /supersecret123|sid=|'b'/,
      /\\"\[redacted\]\\" && pnpm deploy/,
    ],
  ] as const) {
    const redacted = redactSignalText(headerInput)
    assert.doesNotMatch(redacted, forbidden)
    assert.match(redacted, required)
  }

  for (const failClosedCmd of [
    'FOO="$(pnpm build)" && echo ok',
    'cd $(pnpm build) && echo ok',
    'export FOO="$(pnpm build)" && echo ok',
    'cd /tmp >/tmp/out.txt && echo ok',
    'FOO=1>/tmp/out.txt && echo ok',
    'FOO="$(pnpm build)" && pnpm check',
    'env -S "pnpm build" && echo ok',
  ]) {
    const step = extractWorkStep(
      { toolName: 'bash', isError: false, input: { command: failClosedCmd } },
      catalogRoot,
    )!
    assert.equal(step.readOnlyLookup, undefined, failClosedCmd)
    assert.equal(step.operation, undefined, failClosedCmd)
  }

  const bashInlineEnvFail = extractWorkStep(
    {
      toolName: 'bash',
      isError: true,
      input: { command: 'bash -c "API_KEY=my_secret pnpm deploy --bad"' },
      content: [{ type: 'text', text: 'deploy failed' }],
    },
    catalogRoot,
  )!
  const bashInlineEnvOk = extractWorkStep(
    {
      toolName: 'bash',
      isError: false,
      input: { command: 'bash -c "API_KEY=my_secret pnpm deploy --good"' },
    },
    catalogRoot,
  )!
  assert.doesNotMatch(bashInlineEnvFail.summary, /my_secret/)
  assert.doesNotMatch(bashInlineEnvOk.summary, /my_secret/)
  assert.notEqual(bashInlineEnvFail.summary, bashInlineEnvOk.summary)
  const bashInlineEnvSignal = evaluateTurnSignals({
    steps: [bashInlineEnvFail, bashInlineEnvOk],
    userCorrected: false,
    loadedSkills: new Set(),
    activeSlugs: new Set(),
    seenFingerprints: new Set(),
  })
  assert.equal(bashInlineEnvSignal?.kind, 'technique')
  assert.equal(bashInlineEnvSignal?.evidenceSteps[0]?.operation, 'shell:pnpm:deploy')

  assert.doesNotMatch(redactSignalText('cli "API_KEY=my secret with spaces"'), /my|secret|with|spaces/)

  for (const nonReadOnlyCmd of [
    'find . -delete',
    'find . -exec rm -rf {} +',
    'git diff --output=/tmp/out.txt',
    'git -c core.sshCommand=evil status',
  ]) {
    assert.equal(
      extractWorkStep({ toolName: 'bash', isError: false, input: { command: nonReadOnlyCmd } }, catalogRoot)
        ?.readOnlyLookup,
      undefined,
      nonReadOnlyCmd,
    )
  }
  for (const readOnlyCmd of ["find . -name '*.ts'", 'rg foo >/dev/null', 'rg foo &>/dev/null']) {
    assert.equal(
      extractWorkStep({ toolName: 'bash', isError: false, input: { command: readOnlyCmd } }, catalogRoot)
        ?.readOnlyLookup,
      true,
      readOnlyCmd,
    )
  }
  assert.equal(
    extractWorkStep(
      { toolName: 'bash', isError: false, input: { command: 'bunx --bun vitest' } },
      catalogRoot,
    )?.operation,
    'shell:bunx:vitest',
  )

  // Pass 5 hardening: B4-1..B4-3 & NB-1..NB-3
  for (const [cmd, expectedOp] of [
    ['ls & rm -rf /tmp/x', 'shell:rm'],
    ['rg foo & pnpm build', 'shell:pnpm:build'],
    ['echo hi 2>/dev/null&touch /tmp/x', 'shell:touch'],
    ['cd /tmp & rm -rf /tmp/x && ls', 'shell:rm'],
    ['cd /tmp & pnpm build', 'shell:pnpm:build'],
    ['ls |& rm -rf /tmp/x', 'shell:rm'],
    [String.raw`echo \>&rm -rf /tmp/x`, 'shell:rm'],
    ['echo hi 2>&1 & rm -rf /tmp/x', 'shell:rm'],
    ['echo hi 2>&1&rm -rf /tmp/x', 'shell:rm'],
    ['command rm -rf /tmp/x', 'shell:rm'],
    ['command pnpm build', 'shell:pnpm:build'],
    ['command -- pnpm build', 'shell:pnpm:build'],
    ['command -p rm -rf /tmp/x', 'shell:rm'],
    ['command -x rm', undefined],
    ['command -v', undefined],
    ['command env -S "pnpm build"', undefined],
    [String.raw`\command rm -rf /tmp/x`, 'shell:rm'],
  ] as const) {
    const step = extractWorkStep({ toolName: 'bash', isError: false, input: { command: cmd } }, catalogRoot)!
    assert.equal(step.readOnlyLookup, undefined, cmd)
    assert.equal(step.operation, expectedOp, cmd)
  }

  for (const cmd of [
    'fd -e tmp -x rm',
    'fd --exec rm {}',
    'fd -X rm',
    'fd --exec-batch rm',
    'fd -Hx rm',
    'fd --exec=rm',
    'fd --exec-batch=rm',
    'git --exec-path /tmp/evil status',
    'rg --pre ./evil.sh foo',
    'rg --pre=./evil.sh foo',
    'tree -o /tmp/out.txt',
    'less -o /tmp/out.txt file.txt',
    'less --log-file=/tmp/out.txt file.txt',
    String.raw`find . \-delete`,
    'find . "-""delete"',
    String.raw`fd \-x rm`,
    String.raw`rg \--pre ./evil.sh foo`,
    "'FOO=1' && ls",
  ]) {
    const step = extractWorkStep({ toolName: 'bash', isError: false, input: { command: cmd } }, catalogRoot)!
    assert.equal(step.readOnlyLookup, undefined, cmd)
    assert.equal(step.operation, undefined, cmd)
  }

  for (const nonReadOnlyGitCmd of [
    'git --exec-path=/tmp/evil status',
    'git --config-env=foo=BAR status',
    'git grep -O vim foo',
    'git grep --open-files-in-pager=sh foo',
    String.raw`git diff \--output=/tmp/out`,
    'git diff "--""output=/tmp/out"',
  ]) {
    const step = extractWorkStep(
      { toolName: 'bash', isError: false, input: { command: nonReadOnlyGitCmd } },
      catalogRoot,
    )!
    assert.equal(step.readOnlyLookup, undefined, nonReadOnlyGitCmd)
  }

  for (const readOnlyCmd of [
    'echo hi 2>&1',
    'ls |& cat',
    'rg foo &>/dev/null',
    'command -v node',
    'command -pv git',
    'command -V ls',
    'command -p -v node',
    'command -v -- node',
    'command ls',
    'fd -e ts src',
    'fd --extension ts src',
    'fd -- -x',
    'git -C repo status',
    'git -P --no-optional-locks status',
    'git --git-dir=.git --work-tree=. diff --stat',
    'git grep -n foo',
    'rg --pretty foo',
    'tree -L 2 src',
    'less -R file.txt',
  ]) {
    const step = extractWorkStep(
      { toolName: 'bash', isError: false, input: { command: readOnlyCmd } },
      catalogRoot,
    )!
    assert.equal(step.readOnlyLookup, true, readOnlyCmd)
    assert.equal(step.operation, undefined, readOnlyCmd)
  }

  for (const curlEscSingleCmd of [
    String.raw`bash -c "curl -u \'alice:supersecret123\' https://api.example.com"`,
    String.raw`bash -c "curl --user=\'alice:supersecret123\' https://api.example.com"`,
    String.raw`bash -c "curl -u\'alice:supersecret123\' https://api.example.com"`,
  ]) {
    const step = extractWorkStep(
      { toolName: 'bash', isError: false, input: { command: curlEscSingleCmd } },
      catalogRoot,
    )!
    assert.doesNotMatch(step.summary, /alice|supersecret123|api\.example\.com/)
    assert.match(step.summary, /\[redacted\]/)
  }

  for (const sample of [
    'cli --no-auth --token supersecret123',
    'cli --use-bearer --api-key supersecret123',
    'bash -c "API_KEY=\\"my secret with spaces\\" pnpm deploy"',
    'curl -d \'{"api_key":"supersecret123","password":"hunter2"}\' https://api.example.com',
    String.raw`curl -d "{\"api_key\":\"supersecret123\"}" https://api.example.com`,
    'wscat -c wss://api.example.com/ws?token=supersecret123',
    'git "-C/Users/alice/My Private Folder/repo" status',
    'cli "--password=my secret with spaces"',
    'curl -H "Cookie: theme=dark; sid=supersecret123" https://api.example.com',
    'psql "postgres://admin:my secret@db.internal:5432/prod"',
    'err\n-----BEGIN RSA PRIVATE KEY-----\nMIIEsupersecretbody\nline2==\n-----END RSA PRIVATE KEY-----\ndone',
    'cli --authorization Bearer mysecret123',
    'cli --auth Basic shortpass',
    'psql "--dbname=postgres://admin:my secret@db.internal:5432/prod"',
    String.raw`psql postgres://admin:my\ secret@db.internal:5432/prod`,
    String.raw`bash -c "cli \"https://api.example.com/a\" && pnpm deploy"`,
    "Response header Cookie: a='b'; sid=supersecret123",
    'curl -H "Cookie: a=\'b\'; sid=supersecret123" && pnpm deploy',
    'bash -c "API_KEY=my_secret pnpm deploy --bad"',
    String.raw`bash -c "curl -u \'alice:supersecret123\' https://api.example.com"`,
  ]) {
    assert.equal(redactSignalText(redactSignalText(sample)), redactSignalText(sample))
  }
})

test('full SDK v2 flow: worktree primary, main creation + live prompt sync, load telemetry, signals, mode, and deprecation', {
  timeout: 60_000,
}, async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'mahiro-skill-v2-sdk-'))
  const project = join(root, 'repo')
  const worktree = join(root, 'repo-wt')
  const profile = join(root, 'agent')
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = profile
  const sessions: sdk.AgentSession[] = []
  const errors: unknown[] = []
  const services = new Map<string, SubagentsService>()
  const readers = new Map<string, () => ReturnType<typeof createLearnedSkillReader>>()
  const key = Symbol.for(`mahiro-skill-v2:${root}`)
  const globals = globalThis as typeof globalThis & {
    [key]?: (
      ctx: sdk.ExtensionContext,
      get: (manager: object) => SubagentsService | undefined,
      createReader: typeof createLearnedSkillReader,
    ) => void
  }
  globals[key] = (ctx, get, createReader) => {
    if (!ctx.sessionManager.getHeader()?.parentSession) {
      const service = get(ctx.sessionManager)
      if (service) services.set(ctx.cwd, service)
      readers.set(ctx.cwd, () => createReader(ctx))
    }
  }

  try {
    make(project, '.git', 'worktrees', 'repo-wt')
    make(worktree)
    writeFileSync(join(project, '.git', 'worktrees', 'repo-wt', 'commondir'), '../..\n')
    writeFileSync(join(worktree, '.git'), `gitdir: ${join(project, '.git', 'worktrees', 'repo-wt')}\n`)
    writeFileSync(join(worktree, 'guide.txt'), 'check-rule: alpha-42\n')

    make(profile, 'agents')
    make(profile, 'extensions', 'pi-permission-system')
    save(join(profile, 'settings.json'), {
      packages: [{ source: product, extensions: ['-extensions/mahiro-native-utilities.ts'] }, pss, native],
      cacheWarming: 'off',
      retry: { enabled: false },
      compaction: { enabled: false },
    })
    save(join(profile, 'subagents.json'), { excludedExtensionPackages: [native], maxConcurrent: 1 })
    save(join(profile, 'auth.json'), { [provider]: { type: 'api_key', key: 'FIXTURE_ONLY' } })
    const store = learningRoot(profile)
    const storePaths = { [store]: 'allow', [`${store}/*`]: 'allow' }
    save(join(profile, 'extensions', 'pi-permission-system', 'config.json'), {
      permission: {
        '*': 'ask',
        read: 'allow',
        bash: 'allow',
        subagent: 'allow',
        get_subagent_result: 'allow',
        mh_skill_learning: 'allow',
        skill: 'allow',
        path_read: { [`${project}/*`]: 'allow', [`${worktree}/*`]: 'allow', ...storePaths },
        path_write: storePaths,
        external_directory_read: { [`${project}/*`]: 'allow', [`${worktree}/*`]: 'allow', ...storePaths },
        external_directory_write: storePaths,
      },
      authorizerChain: [],
      yoloMode: false,
    })
    for (const role of ['implementer', 'verifier']) {
      writeFileSync(
        join(profile, 'agents', `${role}.md`),
        `---\nname: ${role}\ndescription: Fixture ${role}\nmodel: ${provider}/${role}\nlocked: model\ninherit_context: false\ntools: [read]\nprompt_mode: replace\npermission:\n  path_read: allow\n  path_write: deny\n  external_directory_read: allow\n  external_directory_write: deny\n---\nCheck repository state read-only.\n`,
      )
    }

    const bridge = join(profile, 'bridge.ts')
    symlinkSync(modules, join(root, 'node_modules'), 'dir')
    writeFileSync(
      bridge,
      `import { getSubagentsServiceForSession } from '@gotgenes/pi-subagents';\nimport { createLearnedSkillReader } from ${JSON.stringify(join(product, 'lib/agent-skill-learning/view.ts'))};\nexport default pi => { pi.on('resources_discover', (_, ctx) => globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(key))})](ctx, getSubagentsServiceForSession, createLearnedSkillReader)); };\n`,
    )
    configureScope(profile, project, true, 'ask')

    const faux = ai.fauxProvider({
      provider,
      models: ['main', 'implementer', 'verifier'].map((id) => ({ id })),
    })
    const credentials = new ai.InMemoryCredentialStore()
    await credentials.modify(provider, async () => ({ type: 'api_key', key: 'FIXTURE_ONLY' }))
    const modelRuntime = await sdk.ModelRuntime.create({
      credentials,
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    })
    modelRuntime.registerNativeProvider(faux.provider)
    await modelRuntime.refresh({ allowNetwork: false })

    let queuedCalls: Array<{ name: string; args: ai.JsonObject }> = []
    const mainPrompts: string[] = []
    const mainUserMessages: string[] = []
    faux.setResponses(
      Array.from({ length: 120 }, () => async (ctx, _opts, _state, model) => {
        const requestText = JSON.stringify(ctx.messages.filter((message) => message.role === 'user'))
        const system = ai.getCurrentSystemPrompt(ctx.messages) ?? ''
        const last = ctx.messages.at(-1)
        if (model.id === 'main') {
          mainPrompts.push(system)
          mainUserMessages.push(requestText)
          const call = queuedCalls.shift()
          return ai.fauxAssistantMessage(
            call ? ai.fauxToolCall(call.name, call.args) : 'Main completed turn.',
          )
        }
        if (requestText.includes('Independently review')) {
          const fingerprint = requestText.match(/APPROVE ([a-f0-9]{64})/)?.[1]
          assert.ok(fingerprint)
          return ai.fauxAssistantMessage(`APPROVE ${fingerprint}`)
        }
        return ai.fauxAssistantMessage('Specialist completed check.')
      }),
    )

    const settingsManager = sdk.SettingsManager.create(worktree, profile)
    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd: worktree,
      agentDir: profile,
      settingsManager,
      disabledBuiltinExtensions: ['mcp'],
      additionalExtensionPaths: [bridge],
    })
    await resourceLoader.reload()
    assert.deepEqual(resourceLoader.getExtensions().errors, [])
    const { session } = await sdk.createAgentSession({
      cwd: worktree,
      agentDir: profile,
      settingsManager,
      resourceLoader,
      modelRuntime,
      model: faux.getModel('main'),
      sessionManager: sdk.SessionManager.create(worktree, join(root, 'sessions')),
    })
    sessions.push(session)

    const notices: Array<{ text: string; level?: string }> = []
    const statuses = new Map<string, string | undefined>()
    await session.bindExtensions({
      mode: 'rpc',
      onError: (error) => errors.push(error),
      uiContext: {
        notify(text: string, level?: string) {
          notices.push({ text, level })
        },
        setStatus(keyName: string, value: string | undefined) {
          if (value === undefined) statuses.delete(keyName)
          else statuses.set(keyName, value)
        },
        setWidget() {},
      } as any,
    })

    const service = services.get(worktree)
    const createReader = readers.get(worktree)
    assert.ok(service && createReader)
    assert.equal(statuses.get('mahiro-skills'), 'Skills · on')

    const runCalls = async (calls: Array<{ name: string; args: ai.JsonObject }>, prompt = 'Main turn') => {
      await session.waitForIdle()
      const from = session.messages.length
      queuedCalls = [...calls]
      await session.prompt(prompt)
      return session.messages.slice(from)
    }

    const callTool = async (toolName: string, args: ai.JsonObject) => {
      const msgs = await runCalls([{ name: toolName, args }])
      const receipt = msgs.find((msg) => msg.role === 'toolResult' && msg.toolName === toolName)
      assert.ok(receipt?.role === 'toolResult', JSON.stringify(msgs))
      assert.equal(receipt.isError, false, JSON.stringify(receipt.content))
      return receipt
    }

    const pilot = async (args: ai.JsonObject) => {
      const receipt = await callTool(action, args)
      const firstBlock = receipt.content[0]
      assert.equal(firstBlock.type, 'text')
      return JSON.parse(firstBlock.text)
    }

    const collect = async (id: string) => {
      await service.waitForAll()
      await callTool('get_subagent_result', { agent_id: id, wait: true })
    }

    // 1) Main creates skill via review_main_create + verifier approves -> Main sees it on very next turn!
    const createdReview = await pilot({
      action: 'review_main_create',
      slug: 'alpha-rule',
      rationale: 'Keep alpha-42 workflow repeatable across worktrees.',
      description: 'Use when verifying guide rules.',
      instructions: 'Always inspect guide.txt and report alpha-42 clearly.',
      roles: ['main', 'implementer', 'verifier'],
    })
    assert.equal(createdReview.status, 'reviewing')
    await collect(createdReview.reviewer)
    const published1 = await pilot({ action: 'publish', reviewer: createdReview.reviewer })
    assert.equal(published1.status, 'published')
    assert.deepEqual(published1.roles, ['main', 'implementer', 'verifier'])
    assert.equal(statuses.get('mahiro-skills'), 'Skill · alpha-rule')

    const skillPath = describeSkills(store)[0]!.path
    await runCalls([], 'Turn immediately after publish')
    assert.match(mainPrompts.at(-1) ?? '', /mh-learned-alpha-rule/)

    // 2) Main reads the learned SKILL.md -> telemetry records count: 1 and Palace reader sees loadCount
    await callTool('read', { path: skillPath })
    const tel = readSkillTelemetry(store)
    assert.equal(tel['alpha-rule']?.count, 1)
    assert.equal(tel['alpha-rule']?.lastRole, 'main')

    const reader = await createReader()
    assert.ok(reader)
    assert.equal(reader()?.[0]?.loadCount, 1)

    await session.prompt('/mh-skills status')
    assert.match(notices.at(-1)?.text ?? '', /loads: 1/)
    await session.prompt('/mh-skills json')
    const jsonState = JSON.parse(notices.at(-1)?.text ?? '{}')
    assert.equal(jsonState.mode, 'ask')
    assert.equal(jsonState.telemetry['alpha-rule']?.count, 1)

    // 3) Settled turn with non-transient failed bash -> recovered bash emits a technique signal in ask mode
    await runCalls(
      [
        { name: 'bash', args: { command: 'node -e "console.error(\'bad flag\'); process.exit(2)"' } },
        { name: 'bash', args: { command: 'node -e "console.log(\'recovered ok\')"' } },
      ],
      'Fix command step',
    )
    assert.match(notices.at(-1)?.text ?? '', /Skill suggestion \(technique\)/)
    assert.match(statuses.get('mahiro-skills') ?? '', /Skill · alpha-rule · 1 hint/)

    await session.prompt('/mh-skills signals')
    assert.match(notices.at(-1)?.text ?? '', /Recovered from failed/)
    const sigReply = await pilot({ action: 'signals' })
    assert.equal(sigReply.pendingSignals.length, 1)
    const signalId = sigReply.pendingSignals[0].id as string

    // Dismissing persists to dismissed-signals.json and clears hint badge
    const dismissed = await pilot({ action: 'dismiss_signal', id: signalId })
    assert.equal(dismissed.status, 'dismissed')
    assert.equal(statuses.get('mahiro-skills'), 'Skill · alpha-rule')
    assert.ok(readDismissedSignals(store).includes(signalId))

    // 4) Switch mode to verify-auto and trigger another recovery -> next turn gets hidden hint once
    await session.prompt('/mh-skills mode verify-auto')
    assert.match(notices.at(-1)?.text ?? '', /mode updated: verify-auto/)
    await runCalls(
      [
        { name: 'bash', args: { command: 'node -e "console.error(\'syntax err\'); process.exit(3)"' } },
        { name: 'bash', args: { command: 'node -e "console.log(\'clean pass\')"' } },
      ],
      'Second technique turn',
    )
    await runCalls([], 'Observe hint turn')
    const afterFirstHint = (mainUserMessages.at(-1) ?? '').match(/\[Skill Learning Hint /g) ?? []
    assert.equal(afterFirstHint.length, 1)
    await runCalls([], 'No duplicate hint turn')
    const afterSecondTurn = (mainUserMessages.at(-1) ?? '').match(/\[Skill Learning Hint /g) ?? []
    assert.equal(afterSecondTurn.length, 1)

    // 5) Add a second skill -> RPC status shows plural count
    const secondReview = await pilot({
      action: 'review_main_create',
      slug: 'beta-rule',
      rationale: 'Record second rule cleanly.',
      description: 'Second project rule.',
      instructions: 'Always verify second rule cleanly.',
      signalId: (await pilot({ action: 'signals' })).pendingSignals[0].id,
    })
    await collect(secondReview.reviewer)
    const published2 = await pilot({ action: 'publish', reviewer: secondReview.reviewer })
    assert.equal(published2.status, 'published')
    assert.equal(statuses.get('mahiro-skills'), 'Skills · 2 active')

    // 5b) Signal-backed review_main_revision dismisses signalId automatically on publish
    await runCalls(
      [
        { name: 'bash', args: { command: 'node -e "console.error(\'stale check\'); process.exit(4)"' } },
        { name: 'bash', args: { command: 'node -e "console.log(\'fixed check\')"' } },
      ],
      'Trigger revision signal turn',
    )
    assert.equal(statuses.get('mahiro-skills'), 'Skills · 2 active · 1 hint')
    const revSignalId = (await pilot({ action: 'signals' })).pendingSignals[0].id as string
    const revReview = await pilot({
      action: 'review_main_revision',
      slug: 'beta-rule',
      expected: published2.revision,
      rationale: 'Record recovery check inside beta rule.',
      description: 'Second project rule.',
      instructions: 'Always verify second rule cleanly and rerun fixed check on exit 4.',
      operation: 'extend',
      signalId: revSignalId,
    })
    await collect(revReview.reviewer)
    const revPublished = await pilot({ action: 'publish', reviewer: revReview.reviewer })
    assert.equal(revPublished.status, 'published')
    assert.equal((await pilot({ action: 'signals' })).pendingSignals.length, 0)
    assert.ok(readDismissedSignals(store).includes(revSignalId))
    assert.equal(statuses.get('mahiro-skills'), 'Skills · 2 active')

    // 6) Deprecate first skill -> verifier approves -> Main prompt removes mh-learned-alpha-rule immediately
    const depReview = await pilot({
      action: 'review_deprecate',
      slug: 'alpha-rule',
      expected: published1.revision,
      reason: 'Superseded by beta-rule.',
    })
    await collect(depReview.reviewer)
    const depResult = await pilot({ action: 'publish', reviewer: depReview.reviewer })
    assert.equal(depResult.status, 'deprecated')
    assert.equal(statuses.get('mahiro-skills'), 'Skill · beta-rule')

    await runCalls([], 'Turn after deprecation')
    assert.doesNotMatch(mainPrompts.at(-1) ?? '', /mh-learned-alpha-rule/)
    assert.match(mainPrompts.at(-1) ?? '', /mh-learned-beta-rule/)
    assert.deepEqual(errors, [])
  } finally {
    for (const session of sessions.reverse()) {
      await session.extensionRunner?.emit({ type: 'session_shutdown', reason: 'quit' }).catch(() => {})
      await session.dispose()
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    delete globals[key]
    rmSync(root, { recursive: true, force: true })
  }
})

test('scripts/cli/skill-learning.mjs CLI manages enable, mode, status, deprecate, rollback, and disable', () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'mahiro-skill-cli-'))
  try {
    const profile = join(root, 'agent')
    const project = join(root, 'repo')
    make(profile)
    make(project, '.git')
    const cli = (args: string[]) =>
      JSON.parse(
        execFileSync('node', [join(product, 'scripts/cli/skill-learning.mjs'), ...args], {
          encoding: 'utf8',
        }),
      )

    const enabled = cli(['enable', profile, project, '--mode', 'verify-auto'])
    assert.equal(enabled.enabled, true)
    assert.equal(enabled.mode, 'verify-auto')

    const switched = cli(['mode', profile, project, 'ask'])
    assert.equal(switched.mode, 'ask')

    const store = learningRoot(profile)
    const created = changeSkill(
      store,
      {
        slug: 'cli-skill',
        expected: null,
        evidence: 'e'.repeat(64),
        targets: ['main'],
        description: 'CLI fixture skill.',
        instructions: 'Follow CLI fixture step 1.',
      },
      () => true,
    )

    const status = cli(['status', profile, project])
    assert.equal(status.active.length, 1)
    assert.equal(status.mode, 'ask')

    const deprecated = cli([
      'deprecate',
      profile,
      project,
      'cli-skill',
      created.revision!,
      'No longer needed',
    ])
    assert.equal(deprecated.status, 'deprecated')
    assert.equal(cli(['status', profile, project]).active.length, 0)

    const restored = cli(['rollback', profile, project, 'cli-skill', created.revision!])
    assert.equal(restored.status, 'rolled-back')
    assert.equal(cli(['status', profile, project]).active.length, 1)

    const disabled = cli(['disable', profile, project])
    assert.equal(disabled.enabled, false)

    const profStatus = cli(['profile', profile, 'status'])
    assert.deepEqual(profStatus, { enabled: false, mode: 'ask' })

    const profEnabled = cli(['profile', profile, 'enable', '--mode', 'verify-auto'])
    assert.deepEqual(profEnabled, { enabled: true, mode: 'verify-auto' })

    const otherRepo = join(root, 'repo-inherited')
    make(otherRepo, '.git')
    const inheritedStatus = cli(['status', profile, otherRepo])
    assert.equal(inheritedStatus.enabled, true)
    assert.equal(inheritedStatus.source, 'profile')
    assert.equal(inheritedStatus.mode, 'verify-auto')

    const profMode = cli(['profile', profile, 'mode', 'ask'])
    assert.deepEqual(profMode, { enabled: true, mode: 'ask' })
    assert.equal(cli(['status', profile, otherRepo]).mode, 'ask')

    const profDisabled = cli(['profile', profile, 'disable'])
    assert.deepEqual(profDisabled, { enabled: false, mode: 'ask' })
    assert.equal(cli(['status', profile, otherRepo]).enabled, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('SDK live /mh-skills profile command enables an unenrolled trusted Git repo mid-session without reload', {
  timeout: 60_000,
}, async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'mahiro-skill-profile-sdk-'))
  const project = join(root, 'repo-fresh')
  const profile = join(root, 'agent')
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = profile
  const sessions: sdk.AgentSession[] = []
  try {
    make(project, '.git')
    make(profile, 'agents')
    make(profile, 'preferences')
    make(profile, 'extensions', 'pi-permission-system')
    save(join(profile, 'settings.json'), {
      packages: [{ source: product, extensions: ['-extensions/mahiro-native-utilities.ts'] }, pss, native],
      cacheWarming: 'off',
      retry: { enabled: false },
      compaction: { enabled: false },
    })
    save(join(profile, 'subagents.json'), { excludedExtensionPackages: [native], maxConcurrent: 1 })
    save(join(profile, 'auth.json'), { [provider]: { type: 'api_key', key: 'FIXTURE_ONLY' } })
    const store = learningRoot(profile)
    const storeParent = join(profile, 'preferences')
    const storePaths = { [storeParent]: 'allow', [store]: 'allow', [`${store}/*`]: 'allow' }
    save(join(profile, 'extensions', 'pi-permission-system', 'config.json'), {
      permission: {
        '*': 'ask',
        read: 'allow',
        subagent: 'allow',
        get_subagent_result: 'allow',
        mh_skill_learning: 'allow',
        skill: 'allow',
        path_read: storePaths,
        path_write: storePaths,
        external_directory_read: storePaths,
        external_directory_write: storePaths,
      },
      authorizerChain: [],
      yoloMode: false,
    })

    const faux = ai.fauxProvider({ provider, models: [{ id: 'main' }] })
    const credentials = new ai.InMemoryCredentialStore()
    await credentials.modify(provider, async () => ({ type: 'api_key', key: 'FIXTURE_ONLY' }))
    const modelRuntime = await sdk.ModelRuntime.create({
      credentials,
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    })
    modelRuntime.registerNativeProvider(faux.provider)
    await modelRuntime.refresh({ allowNetwork: false })
    faux.setResponses([() => ai.fauxAssistantMessage('Done.')])

    const settingsManager = sdk.SettingsManager.create(project, profile)
    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd: project,
      agentDir: profile,
      settingsManager,
      disabledBuiltinExtensions: ['mcp'],
    })
    await resourceLoader.reload()
    const { session } = await sdk.createAgentSession({
      cwd: project,
      agentDir: profile,
      settingsManager,
      resourceLoader,
      modelRuntime,
      model: faux.getModel('main'),
      sessionManager: sdk.SessionManager.create(project, join(root, 'sessions')),
    })
    sessions.push(session)

    const notices: string[] = []
    const statuses = new Map<string, string | undefined>()
    await session.bindExtensions({
      mode: 'rpc',
      uiContext: {
        notify(text: string) {
          notices.push(text)
        },
        setStatus(keyName: string, value: string | undefined) {
          if (value === undefined) statuses.delete(keyName)
          else statuses.set(keyName, value)
        },
        setWidget() {},
      } as any,
    })

    // Initially off & not registered
    assert.equal(statuses.has('mahiro-skills'), false)
    await session.prompt('/mh-skills status')
    assert.match(notices.at(-1) ?? '', /Learned Skills unavailable/)
    assert.equal(
      session.getAllTools().some((tool) => tool.name === action),
      false,
    )

    // Read profile defaults & turn on profile-wide defaults live
    await session.prompt('/mh-skills profile')
    assert.match(notices.at(-1) ?? '', /enabled=false, mode=ask/)

    await session.prompt('/mh-skills profile on')
    assert.equal(statuses.get('mahiro-skills'), 'Skills · on')

    await session.prompt('/mh-skills profile off')
    assert.equal(statuses.has('mahiro-skills'), false)

    await session.prompt('/mh-skills profile verify-auto')
    assert.match(notices.at(-1) ?? '', /updated: enabled=true, mode=verify-auto/)
    assert.equal(statuses.get('mahiro-skills'), 'Skills · auto')
    assert.equal(
      session.getAllTools().some((tool) => tool.name === action),
      true,
    )

    await session.prompt('/mh-skills status')
    assert.match(notices.at(-1) ?? '', /verify-auto · profile/)

    await session.prompt('/mh-skills mode off')
    assert.equal(statuses.get('mahiro-skills'), 'Skills · off')
  } finally {
    for (const session of sessions.reverse()) {
      await session.extensionRunner?.emit({ type: 'session_shutdown', reason: 'quit' }).catch(() => {})
      await session.dispose()
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    rmSync(root, { recursive: true, force: true })
  }
})

test('formatSkillStatus formats 0-skill, hint, active, and reviewing states cleanly', () => {
  assert.equal(formatSkillStatus({ active: [], pending: null, hintCount: 0, mode: 'ask' }), 'Skills · on')
  assert.equal(
    formatSkillStatus({ active: [], pending: null, hintCount: 0, mode: 'verify-auto' }),
    'Skills · auto',
  )
  assert.equal(formatSkillStatus({ active: [], pending: null, hintCount: 0, mode: 'off' }), 'Skills · off')
  assert.equal(formatSkillStatus({ active: [], pending: null, hintCount: 1, mode: 'ask' }), 'Skills · 1 hint')
  assert.equal(
    formatSkillStatus({ active: [], pending: null, hintCount: 2, mode: 'verify-auto' }),
    'Skills · 2 hints',
  )
  assert.equal(
    formatSkillStatus({ active: [{ slug: 'alpha-rule' }], pending: null, hintCount: 0, mode: 'ask' }),
    'Skill · alpha-rule',
  )
  assert.equal(
    formatSkillStatus({ active: [{ slug: 'alpha-rule' }], pending: null, hintCount: 1, mode: 'ask' }),
    'Skill · alpha-rule · 1 hint',
  )
  assert.equal(
    formatSkillStatus({
      active: [{ slug: 'alpha-rule' }, { slug: 'beta-rule' }],
      pending: null,
      hintCount: 0,
      mode: 'ask',
    }),
    'Skills · 2 active',
  )
  assert.equal(
    formatSkillStatus({
      active: [{ slug: 'alpha-rule' }, { slug: 'beta-rule' }],
      pending: null,
      hintCount: 2,
      mode: 'verify-auto',
    }),
    'Skills · 2 active · 2 hints',
  )
  assert.equal(
    formatSkillStatus({
      active: [{ slug: 'alpha-rule' }, { slug: 'beta-rule' }],
      pending: 'reviewer-1',
      hintCount: 2,
      mode: 'ask',
    }),
    'Skill · reviewing',
  )
})

test('SDK mahiro-skills badge renders in Pi TUI and stays silent in non-UI sessions', {
  timeout: 60_000,
}, async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'mahiro-skill-tui-status-'))
  const project = join(root, 'repo')
  const profile = join(root, 'agent')
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = profile
  const sessions: sdk.AgentSession[] = []
  try {
    make(project, '.git')
    make(profile, 'agents')
    make(profile, 'preferences')
    make(profile, 'extensions', 'pi-permission-system')
    save(join(profile, 'settings.json'), {
      packages: [{ source: product, extensions: ['-extensions/mahiro-native-utilities.ts'] }, pss, native],
      cacheWarming: 'off',
      retry: { enabled: false },
      compaction: { enabled: false },
    })
    save(join(profile, 'subagents.json'), { excludedExtensionPackages: [native], maxConcurrent: 1 })
    save(join(profile, 'auth.json'), { [provider]: { type: 'api_key', key: 'FIXTURE_ONLY' } })
    const store = learningRoot(profile)
    const storeParent = join(profile, 'preferences')
    const storePaths = { [storeParent]: 'allow', [store]: 'allow', [`${store}/*`]: 'allow' }
    save(join(profile, 'extensions', 'pi-permission-system', 'config.json'), {
      permission: {
        '*': 'ask',
        mh_skill_learning: 'allow',
        skill: 'allow',
        path_read: storePaths,
        path_write: storePaths,
        external_directory_read: storePaths,
        external_directory_write: storePaths,
      },
      authorizerChain: [],
      yoloMode: false,
    })
    configureScope(profile, project, true, 'ask')

    const faux = ai.fauxProvider({ provider, models: [{ id: 'main' }] })
    const credentials = new ai.InMemoryCredentialStore()
    await credentials.modify(provider, async () => ({ type: 'api_key', key: 'FIXTURE_ONLY' }))
    const modelRuntime = await sdk.ModelRuntime.create({
      credentials,
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    })
    modelRuntime.registerNativeProvider(faux.provider)
    await modelRuntime.refresh({ allowNetwork: false })
    faux.setResponses([() => ai.fauxAssistantMessage('Done.'), () => ai.fauxAssistantMessage('Done.')])

    const settingsManager = sdk.SettingsManager.create(project, profile)
    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd: project,
      agentDir: profile,
      settingsManager,
      disabledBuiltinExtensions: ['mcp'],
    })
    await resourceLoader.reload()

    // 1) Pi TUI session with hasUI=true renders and clears mahiro-skills
    const { session: tuiSession } = await sdk.createAgentSession({
      cwd: project,
      agentDir: profile,
      settingsManager,
      resourceLoader,
      modelRuntime,
      model: faux.getModel('main'),
      sessionManager: sdk.SessionManager.create(project, join(root, 'sessions-tui')),
    })
    sessions.push(tuiSession)

    const tuiStatuses = new Map<string, string | undefined>()
    const tuiStatusLog: Array<[string, string | undefined]> = []
    await tuiSession.bindExtensions({
      mode: 'tui',
      uiContext: {
        notify() {},
        setStatus(keyName: string, value: string | undefined) {
          tuiStatusLog.push([keyName, value])
          if (value === undefined) tuiStatuses.delete(keyName)
          else tuiStatuses.set(keyName, value)
        },
        setWidget() {},
        setWorkingMessage() {},
        setWorkingIndicator() {},
      } as any,
    })

    assert.equal(tuiStatuses.get('mahiro-skills'), 'Skills · on')
    await tuiSession.prompt('/mh-skills mode verify-auto')
    assert.equal(tuiStatuses.get('mahiro-skills'), 'Skills · auto')
    await tuiSession.extensionRunner?.emit({ type: 'session_shutdown', reason: 'quit' })
    assert.equal(tuiStatuses.has('mahiro-skills'), false)
    assert.deepEqual(
      tuiStatusLog.filter(([keyName]) => keyName === 'mahiro-skills'),
      [
        ['mahiro-skills', 'Skills · on'],
        ['mahiro-skills', 'Skills · auto'],
        ['mahiro-skills', undefined],
      ],
    )

    // 2) Non-UI / non-interactive sessions never emit mahiro-skills
    const nonUiSetStatusCalls: Array<[string, string | undefined]> = []
    const { session: printSession } = await sdk.createAgentSession({
      cwd: project,
      agentDir: profile,
      settingsManager,
      resourceLoader,
      modelRuntime,
      model: faux.getModel('main'),
      sessionManager: sdk.SessionManager.create(project, join(root, 'sessions-print')),
    })
    sessions.push(printSession)
    await printSession.bindExtensions({
      mode: 'print',
      uiContext: {
        notify() {},
        setStatus(keyName: string, value: string | undefined) {
          nonUiSetStatusCalls.push([keyName, value])
        },
        setWidget() {},
      } as any,
    })
    await printSession.prompt('Print turn')

    const { session: tuiNoUiSession } = await sdk.createAgentSession({
      cwd: project,
      agentDir: profile,
      settingsManager,
      resourceLoader,
      modelRuntime,
      model: faux.getModel('main'),
      sessionManager: sdk.SessionManager.create(project, join(root, 'sessions-tui-noui')),
    })
    sessions.push(tuiNoUiSession)
    await tuiNoUiSession.bindExtensions({ mode: 'tui' })
    await tuiNoUiSession.prompt('No-UI TUI turn')
    assert.deepEqual(
      nonUiSetStatusCalls.filter(([keyName]) => keyName === 'mahiro-skills'),
      [],
    )
  } finally {
    for (const session of sessions.reverse()) {
      await session.extensionRunner?.emit({ type: 'session_shutdown', reason: 'quit' }).catch(() => {})
      await session.dispose()
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    rmSync(root, { recursive: true, force: true })
  }
})
