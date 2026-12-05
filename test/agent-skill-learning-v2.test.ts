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

  // Real non-read-only tool failure -> recovery still produces a technique signal
  const mcpRecovery = evaluateTurnSignals({
    steps: [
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
    userCorrected: false,
    loadedSkills: new Set(),
    activeSlugs: new Set(),
    seenFingerprints: new Set(),
  })
  assert.equal(mcpRecovery?.kind, 'technique')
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
      { tool: 'bash', summary: 'bash wrong-cmd', failed: true, error: 'bad flag' },
      { tool: 'bash', summary: 'bash right-cmd' },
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
        { tool: 'bash', summary: 'bash wrong-cmd', failed: true, error: 'bad flag' },
        { tool: 'bash', summary: 'bash right-cmd' },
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
      { tool: 'bash', summary: 'bash broken-step', failed: true, error: 'exit 2' },
      { tool: 'bash', summary: 'bash working-step' },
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
        { tool: 'bash', summary: 'bash broken-step', failed: true, error: 'exit 2' },
        { tool: 'bash', summary: 'bash working-step' },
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
