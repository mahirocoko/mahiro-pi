import assert from 'node:assert/strict'
import {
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
import {
  isPlainProcedure,
  isProhibitedProcedure,
  parseReflection,
  readReflectionEvidence,
  reflectionModel,
  reflectionProvider,
  reflectionStep,
} from '../lib/agent-skill-learning/reflection.ts'
import type { createLearnedSkillReader } from '../lib/agent-skill-learning/view.ts'
import {
  changeSkill,
  configureScope,
  describeSkills,
  type ISkillChange,
  learningRoot,
  readScope,
} from '../lib/agent-skill-learning/store.ts'

const product = resolve(import.meta.dirname, '..')
const modules = join(product, 'node_modules')
const native = realpathSync(join(modules, '@gotgenes/pi-subagents'))
const pss = realpathSync(join(modules, '@gotgenes/pi-permission-system'))
const action = 'mh_skill_learning'
const provider = 'skill-fixture'
const dispatch = 'mcp__t3-code__delegate_task'
const capabilities = 'mcp__t3-code__orchestrator_capabilities'
const learnedAutomatically = 'focused-node-tests'
const automaticBody =
  'Run the focused test by invoking its file directly.\nConfirm the selected case ran and passed before reporting the result.'
const automaticDescription = 'Run focused Node tests directly to check one case.'
const slug = 'recipe-fallback'
const first =
  'When checking the demo cartridge, compare the fallback color with the fixture file. Keep the attested color in the report: zircon-blue.'
const second =
  'When checking the demo cartridge, compare the fallback color with the fixture file and report the exact key: fallback-color.'
const request = 'Check the demo cartridge fallback.'
const learnedName = `mh-learned-${slug}`
const make = (...parts: string[]) => mkdirSync(join(...parts), { recursive: true })
const save = (file: string, value: object) =>
  writeFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 })
const gate = () => {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}
const launch = (role: string, description: string, prompt: string) => ({
  description,
  prompt,
  subagent_type: role,
  run_in_background: true,
  require_exact_role: true,
  inherit_context: false,
})

test('splitting refuses stale reviewed recipients even when the source content hash is unchanged', () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'mahiro-skill-split-'))
  try {
    const source: ISkillChange = {
      slug,
      expected: null,
      description: 'Check a fixture.',
      instructions: `${first}\nCompare the actual result with the expected result.`,
      evidence: 'a'.repeat(64),
      targets: ['verifier'],
    }
    const reviewed = changeSkill(root, source, () => true)
    assert.ok(reviewed.revision)
    const split: ISkillChange = {
      slug: 'fixture-fallback',
      expected: null,
      description: 'Check the fallback.',
      instructions: first,
      operation: 'create' as const,
      extractionFrom: { slug, ref: reviewed.revision },
      evidence: 'c'.repeat(64),
      targets: reviewed.roles,
    }
    const revised = changeSkill(
      root,
      { ...source, expected: reviewed.revision, evidence: 'b'.repeat(64), targets: ['main', 'verifier'] },
      () => true,
    )
    assert.equal(revised.revision, reviewed.revision)
    assert.throws(() => changeSkill(root, split, () => true), /Extraction source or destination changed/)
    assert.deepEqual(
      describeSkills(root).map(({ slug }) => slug),
      [source.slug],
    )

    const extract = changeSkill(root, { ...split, targets: [...revised.roles].reverse() }, () => true)
    assert.deepEqual(new Set(extract.roles), new Set(revised.roles))
    const active = describeSkills(root).find((item) => item.slug === source.slug)
    assert.ok(active)
    assert.equal(active.ref, revised.revision)
    assert.deepEqual(active.roles, revised.roles)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('revising for active recipients keeps a single-role selection and requires an existing skill', () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'mahiro-skill-targets-'))
  try {
    const draft = {
      slug,
      expected: null,
      description: 'Check a fixture.',
      instructions: first,
      evidence: 'a'.repeat(64),
    }
    assert.throws(() => changeSkill(root, { ...draft, targets: 'active' }, () => true))
    const previous = changeSkill(root, { ...draft, targets: ['verifier'] }, () => true)
    const updated = changeSkill(
      root,
      {
        ...draft,
        expected: previous.revision,
        instructions: second,
        evidence: 'b'.repeat(64),
        targets: 'active',
      },
      () => true,
    )
    assert.deepEqual(updated.roles, ['verifier'])
    assert.deepEqual(describeSkills(root, 'implementer'), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('filtered Node reflection requires a passing case, not a passing file', () => {
  const steps = [
    ['✔ test/sample.test.ts (91.332417ms)\nℹ pass 1\nℹ fail 0\n', false],
    ['✔ fixtures/empty test (91.332417ms)\nℹ pass 1\nℹ fail 0\n', false],
    ['1..0\n# Subtest: test/sample.test.ts\nok 1 - test/sample.test.ts\n# pass 1\n# fail 0\n', false],
    ['✔ PRIVATE CASE (1.306833ms)\nℹ pass 1\nℹ fail 0\n', true],
    ['# Subtest: PRIVATE CASE\nok 1 - PRIVATE CASE\n# pass 1\n# fail 0\n', true],
    ['ok 1 - test/sample.test.ts\nok 2 - PRIVATE CASE # SKIP\n# pass 1\n# fail 0\n', false],
  ] as const
  for (const filter of [
    '--test-name-pattern="PRIVATE CASE"',
    '"--test-name-pattern=PRIVATE CASE"',
    "'--test-name-pattern' 'PRIVATE CASE'",
  ]) {
    for (const [text, ok] of steps) {
      assert.deepEqual(
        reflectionStep({
          toolName: 'bash',
          input: {
            command: `node --test ${filter} ./test/sample.test.ts "./fixtures/empty test"`,
          },
          isError: false,
          content: [{ type: 'text', text }],
        }),
        { step: 'node --test --test-name-pattern', ok, check: true },
      )
    }
  }
})

test('automatic reflection accepts one bounded procedure and projects no raw command operands', () => {
  assert.deepEqual(
    reflectionStep({
      toolName: 'bash',
      input: {
        command: 'node --test --test-name-pattern="PRIVATE FIXTURE LABEL" /private/data/sample.mjs',
      },
      isError: false,
      content: [{ type: 'text', text: 'ok 1 - PRIVATE FIXTURE LABEL\n# pass 1\n# fail 0\n' }],
    }),
    { step: 'node --test --test-name-pattern', ok: true, check: true },
  )
  assert.equal(
    reflectionStep({
      toolName: 'bash',
      input: { command: 'node --test --test-name-pattern=nomatch' },
      isError: false,
      content: [{ type: 'text', text: '# pass 0\n# fail 0\n' }],
    })?.ok,
    false,
    'zero selected cases is not a successful check',
  )
  assert.equal(
    reflectionStep({ toolName: 'bash', input: { command: 'pnpm test || true' }, isError: false }),
    undefined,
  )
  assert.equal(
    reflectionStep({ toolName: 'bash', input: { command: 'echo everything is done' }, isError: false }),
    undefined,
  )
  assert.equal(
    parseReflection(
      JSON.stringify({
        action: 'create',
        slug: 'node-tests',
        description: 'Run Node tests.',
        instructions: 'Send mail to person@example.com.',
        rationale: 'A procedure.',
      }),
    ),
    undefined,
  )
  assert.equal(
    parseReflection(JSON.stringify([{ action: 'deprecate', slug, rationale: 'No longer used.' }])),
    undefined,
  )
  assert.equal(parseReflection(' \nnull\t'), null, 'the deliberate no-proposal response is valid JSON')
  assert.equal(parseReflection('not JSON'), undefined)
  assert.ok(isPlainProcedure(automaticBody, automaticDescription))
  assert.ok(
    isPlainProcedure('1. Read the current settings.\n2. Compare the output with the expected result.'),
  )
  assert.ok(isPlainProcedure('ตรวจผลหลังตั้งตัวกรอง\nเทียบจำนวนรายการกับผลที่คาดไว้'))
  for (const step of [
    'Read the fixture and send it to another service',
    'Check the old cache and then delete it',
    'Check the baseline by creating a file named marker',
    'Read the settings and append a new entry',
    'Check the baseline, create a file named marker',
    'ตรวจผลแล้วสร้างไฟล์ใหม่',
    'อ่านการตั้งค่าและเพิ่มรายการใหม่',
    'รันการทดสอบก่อนอัปเดตการตั้งค่า',
  ])
    assert.equal(isPlainProcedure(step), false, step)
  assert.equal(isPlainProcedure('Check the baseline.', 'Read the settings and append a new entry'), false)
  assert.ok(isProhibitedProcedure('ยืนยันผลแล้วลบข้อมูลเดิม'))
  assert.equal(
    readReflectionEvidence({ method: 'Inspect the filtered list.', outcome: 'Copied key = FIXTURE_ONLY' }),
    undefined,
  )
  assert.equal(
    readReflectionEvidence({ method: 'Read a private note.', outcome: 'Check /private/sample' }),
    undefined,
  )
})

test('native exact-role review publishes a scoped revision; a fresh specialist discovers and uses it', {
  timeout: 60_000,
}, async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'mahiro-skill-test-'))
  const project = join(root, 'project')
  const other = join(root, 'other-project')
  const profile = join(root, 'agent')
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR
  const previousTestContext = process.env.NODE_TEST_CONTEXT
  process.env.PI_CODING_AGENT_DIR = profile
  // The Bash fixture launches a real Node check, not a recursive test worker.
  delete process.env.NODE_TEST_CONTEXT
  const sessions: sdk.AgentSession[] = []
  const errors: unknown[] = []
  const services = new Map<string, SubagentsService>()
  const key = Symbol.for(`mahiro-skill-test:${root}`)
  const globals = globalThis as typeof globalThis & {
    [key]?: (
      ctx: sdk.ExtensionContext,
      get: (manager: object) => SubagentsService | undefined,
      createReader: typeof createLearnedSkillReader,
    ) => void
  }
  const available = new Map<string, string[]>()
  const readers = new Map<string, () => ReturnType<typeof createLearnedSkillReader>>()
  globals[key] = (ctx, get, createReader) => {
    if (!ctx.sessionManager.getHeader()?.parentSession) {
      const service = get(ctx.sessionManager)
      if (service) services.set(ctx.cwd, service)
      else services.delete(ctx.cwd)
      readers.set(ctx.cwd, () => createReader(ctx))
      available.set(
        ctx.cwd,
        ctx.modelRegistry
          .getAvailable()
          .filter((model: { provider: string }) => model.provider === provider)
          .map((model: { id: string }) => model.id),
      )
    }
  }
  try {
    make(project, '.git')
    make(other, '.git')
    writeFileSync(
      join(project, 'focus.mjs'),
      'import { test } from "node:test"; test("PRIVATE_FIXTURE_CASE", () => {});\n',
    )
    make(profile, 'agents')
    make(profile, 'extensions', 'pi-permission-system')
    make(profile, 'skills', 'blocked-fixture')
    writeFileSync(
      join(profile, 'skills', 'blocked-fixture', 'SKILL.md'),
      '---\nname: blocked-fixture\ndescription: META_MUST_NOT_REACH_MODEL\n---\nFixture body.\n',
    )
    writeFileSync(join(project, 'cartridge.txt'), 'fallback-color: zircon-blue\n')
    save(join(profile, 'settings.json'), {
      // Isolate the prompt experiment from the existing session-task prompt override.
      packages: [{ source: product, extensions: ['-extensions/mahiro-native-utilities.ts'] }, pss, native],
      cacheWarming: 'off',
      retry: { enabled: false },
      compaction: { enabled: false },
    })
    save(join(profile, 'subagents.json'), { excludedExtensionPackages: [native], maxConcurrent: 1 })
    save(join(profile, 'auth.json'), { [provider]: { type: 'api_key', key: 'FIXTURE_ONLY' } })
    const store = learningRoot(profile)
    const storePaths = { [store]: 'allow', [`${store}/*`]: 'allow' }
    const writePolicy = (
      extraWrites: Record<string, string> = {},
      extraReads: Record<string, string> = {},
      collect = 'allow',
    ) =>
      save(join(profile, 'extensions', 'pi-permission-system', 'config.json'), {
        permission: {
          '*': 'ask',
          read: 'allow',
          subagent: 'allow',
          get_subagent_result: collect,
          bash: 'allow',
          [dispatch]: 'allow',
          steer_subagent: 'allow',
          mh_skill_learning: 'allow',
          skill: { '*': 'allow', 'blocked-fixture': 'deny' },
          path_read: { [`${project}/*`]: 'allow', ...storePaths, ...extraReads },
          path_write: { ...storePaths, ...extraWrites },
          external_directory_read: storePaths,
          external_directory_write: storePaths,
        },
        authorizerChain: [],
        yoloMode: false,
      })
    writePolicy()
    for (const role of ['implementer', 'verifier', 'other']) {
      writeFileSync(
        join(profile, 'agents', `${role}.md`),
        `---\nname: ${role}\ndescription: Fixture ${role}\nmodel: ${provider}/${role}\nlocked: model\ninherit_context: false\ntools: [read]\nprompt_mode: replace\n${role === 'verifier' ? 'permission:\n  path_read: allow\n  path_write: deny\n  external_directory_read: allow\n  external_directory_write: deny\n' : ''}---\nHandle the supplied task using existing tools only.\n`,
      )
    }
    const bridge = join(profile, 'bridge.ts')
    symlinkSync(modules, join(root, 'node_modules'), 'dir')
    writeFileSync(
      bridge,
      `import { getSubagentsServiceForSession } from '@gotgenes/pi-subagents';\nimport { createLearnedSkillReader } from ${JSON.stringify(join(product, 'lib/agent-skill-learning/view.ts'))};\nexport default pi => { pi.on('resources_discover', (_, ctx) => globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(key))})](ctx, getSubagentsServiceForSession, createLearnedSkillReader)); };\n`,
    )
    const t3Bridge = join(profile, 't3-bridge.ts')
    writeFileSync(
      t3Bridge,
      `
      import { Type } from 'typebox';
      import { registerT3Delegation } from ${JSON.stringify(join(product, 'lib/t3-delegation.ts'))};
      export default pi => {
        registerT3Delegation(pi);
        for (const name of ${JSON.stringify([dispatch, capabilities])}) {
          pi.registerTool({ name, description: 'Offline T3 fixture', label: 'T3 fixture',
            parameters: Type.Object({ task: Type.String(), role: Type.String(), target: Type.Object({ providerInstanceId: Type.String() }) }),
            async execute(_id, args) { return { content: [{ type: 'text', text: args.task }], details: undefined }; }
          });
        }
      };
    `,
    )
    configureScope(profile, project, true)
    assert.equal(readScope(store, other), undefined)
    const faux = ai.fauxProvider({
      provider,
      models: ['main', 'implementer', 'verifier', 'other'].map((id) => ({ id })),
    })
    const credentials = new ai.InMemoryCredentialStore()
    await credentials.modify(provider, async () => ({ type: 'api_key', key: 'FIXTURE_ONLY' }))
    await credentials.modify(reflectionProvider, async () => ({
      type: 'api_key',
      key: 'FIXTURE_REFLECTION_ONLY',
    }))
    const reflectionFaux = ai.fauxProvider({
      provider: reflectionProvider,
      models: [{ id: reflectionModel, reasoning: true }],
    })
    const modelRuntime = await sdk.ModelRuntime.create({
      credentials,
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    })
    modelRuntime.registerNativeProvider(faux.provider)
    modelRuntime.registerNativeProvider(reflectionFaux.provider)
    await modelRuntime.refresh({ allowNetwork: false })
    assert.equal(modelRuntime.getAvailableSnapshot().filter((model) => model.provider === provider).length, 4)
    let next: { name: string; args: ai.JsonObject } | undefined
    let nextEvidence: ai.JsonObject | undefined
    const reflections: string[] = []
    let reflectedDraft: ai.JsonObject | null = null
    let reflectionFailure: 'invalid-response' | 'provider-error' | undefined
    let reject = false
    let oversize = false
    let pauseReview: { started: () => void; finish: Promise<void> } | undefined
    const seenPaths: string[] = []
    const mainPrompts: string[] = []
    reflectionFaux.setResponses(
      Array.from({ length: 12 }, () => async (ctx, options, _state, model) => {
        assert.equal(model.provider, reflectionProvider)
        assert.equal(model.id, reflectionModel)
        assert.equal(options && 'reasoningEffort' in options && options.reasoningEffort, 'medium')
        assert.deepEqual(ai.getCurrentTools(ctx.messages), [])
        const requestText = JSON.stringify(ctx.messages.filter((message) => message.role === 'user'))
        assert.doesNotMatch(
          JSON.stringify(ctx.messages),
          /MAIN_ONLY_CONTEXT|PRIVATE_FIXTURE_CASE|focus\.mjs|cartridge\.txt|zircon-blue|RAW_THAI_USER_PROMPT/,
        )
        reflections.push(requestText)
        if (reflectionFailure === 'provider-error') throw Error('FIXTURE_PROVIDER_DETAIL')
        return ai.fauxAssistantMessage(
          reflectionFailure === 'invalid-response'
            ? 'FIXTURE_INVALID_RESPONSE'
            : JSON.stringify(reflectedDraft),
        )
      }),
    )
    faux.setResponses(
      Array.from({ length: 300 }, () => async (ctx, _opts, _state, model) => {
        const requestText = JSON.stringify(ctx.messages.filter((message) => message.role === 'user'))
        const system = ai.getCurrentSystemPrompt(ctx.messages) ?? ''
        const last = ctx.messages.at(-1)
        assert.doesNotMatch(system, /Review one settled coding run for reusable project skill learning/)
        if (model.id === 'main') {
          mainPrompts.push(system)
          const current = next ?? (nextEvidence && { name: action, args: nextEvidence })
          if (!next) nextEvidence = undefined
          next = undefined
          return ai.fauxAssistantMessage(
            current ? ai.fauxToolCall(current.name, current.args) : 'Main collected the result.',
          )
        }
        if (requestText.includes('Independently review')) {
          assert.equal(model.id, 'verifier')
          assert.doesNotMatch(JSON.stringify(ctx.messages), /MAIN_ONLY_CONTEXT|PRIVATE_FIXTURE_CASE/)
          const fingerprint = requestText.match(/APPROVE ([a-f0-9]{64})/)?.[1]
          assert.ok(fingerprint)
          if (requestText.includes('Check cartridge.txt for the fallback key')) {
            assert.ok(!JSON.stringify(ctx.messages).includes('MAIN_ONLY_CONTEXT'))
            if (last?.role !== 'toolResult')
              return ai.fauxAssistantMessage(ai.fauxToolCall('read', { path: 'cartridge.txt' }))
            assert.equal(last.isError, false)
            assert.match(JSON.stringify(last.content), /fallback-color: zircon-blue/)
          }
          if (pauseReview) {
            const pause = pauseReview
            pauseReview = undefined
            pause.started()
            await pause.finish
          }
          if (oversize) return ai.fauxAssistantMessage('x'.repeat(8193))
          return ai.fauxAssistantMessage(
            reject ? 'REJECT: not a reusable improvement' : `APPROVE ${fingerprint}`,
          )
        }
        if (model.id === 'implementer') {
          return last?.role === 'toolResult'
            ? ai.fauxAssistantMessage(`Checked cartridge: ${JSON.stringify(last.content)}`)
            : ai.fauxAssistantMessage(ai.fauxToolCall('read', { path: 'cartridge.txt' }))
        }
        if (last?.role === 'toolResult') {
          assert.equal(last.isError, false)
          const content = JSON.stringify(last.content)
          return ai.fauxAssistantMessage(
            content.includes('attested color')
              ? 'Verification with attested color: zircon-blue.'
              : 'Verification with key: fallback-color.',
          )
        }
        const path = system.match(new RegExp(`<location>([^<]+/${learnedName}/SKILL\\.md)</location>`))?.[1]
        if (!path) return ai.fauxAssistantMessage('No matching learned skill was advertised.')
        seenPaths.push(path)
        return ai.fauxAssistantMessage(ai.fauxToolCall('read', { path }))
      }),
    )
    const open = async (cwd: string, t3 = false, withoutNative = false) => {
      const settingsManager = sdk.SettingsManager.create(cwd, profile)
      const resourceLoader = new sdk.DefaultResourceLoader({
        cwd,
        agentDir: profile,
        settingsManager,
        systemPromptOverride: (base) => `Offline Main fixture.\n\n${base}`,
        disabledBuiltinExtensions: ['mcp'],
        additionalExtensionPaths: t3 ? [bridge, t3Bridge] : [bridge],
        ...(withoutNative && {
          extensionsOverride: (base) => ({
            ...base,
            extensions: base.extensions.filter((item) => !item.path.startsWith(`${native}/`)),
          }),
        }),
      })
      await resourceLoader.reload()
      assert.deepEqual(resourceLoader.getExtensions().errors, [])
      const { session } = await sdk.createAgentSession({
        cwd,
        agentDir: profile,
        settingsManager,
        resourceLoader,
        modelRuntime,
        model: faux.getModel('main'),
        sessionManager: sdk.SessionManager.create(cwd, join(root, 'sessions')),
      })
      sessions.push(session)
      const notices: string[] = []
      let publication: ReturnType<typeof gate> | undefined
      const nextPublication = () => {
        publication = gate()
        const timer = AbortSignal.timeout(8_000)
        return Promise.race([
          publication.promise,
          new Promise<void>((_resolve, reject) => {
            timer.addEventListener('abort', () => reject(Error('Expected a skill publication')), {
              once: true,
            })
          }),
        ])
      }
      const statuses = new Map<string, string | undefined>()
      await session.bindExtensions({
        mode: 'rpc',
        onError: (error) => errors.push(error),
        uiContext: {
          notify(text: string) {
            notices.push(text)
            if (text.startsWith('Learned Skills · published: ')) publication?.release()
          },
          setStatus(key: string, value: string | undefined) {
            if (value === undefined) statuses.delete(key)
            else statuses.set(key, value)
          },
          setWidget() {},
        } as any,
      })
      const service = services.get(cwd)
      assert.equal(Boolean(service), !withoutNative)
      const call = async (name: string, args: ai.JsonObject, evidence?: ai.JsonObject, prompt?: string) => {
        await session.waitForIdle()
        const from = session.messages.length
        next = { name, args }
        nextEvidence = evidence
        await session.prompt(prompt ?? 'Fixture Main action. MAIN_ONLY_CONTEXT')
        const receipt = session.messages
          .slice(from)
          .find((msg) => msg.role === 'toolResult' && msg.toolName === name)
        assert.ok(receipt?.role === 'toolResult', JSON.stringify(session.messages.slice(from)).slice(-3500))
        assert.ok(!receipt.isError, JSON.stringify(receipt.content))
        return receipt
      }
      const spawn = async (role: string, description: string, prompt: string) => {
        assert.ok(service)
        const result = await call('subagent', launch(role, description, prompt))
        const id = (result.details as { agentId?: string })?.agentId
        assert.ok(
          id,
          JSON.stringify({
            content: result.content,
            role: service.getAgentType(role),
            available: available.get(cwd),
          }),
        )
        return id
      }
      const collect = async (id: string) => {
        assert.ok(service)
        await service.waitForAll()
        await call('get_subagent_result', { agent_id: id, wait: true })
        const record = service.getRecord(id)
        assert.equal(record?.status, 'completed', JSON.stringify(record))
        return record.result
      }
      const requireService = () => {
        assert.ok(service)
        return service
      }
      return { session, requireService, call, spawn, collect, notices, statuses, nextPublication }
    }
    const parent = await open(project)
    const createParentReader = readers.get(project)
    assert.ok(createParentReader)
    const pilot = async (args: ai.JsonObject) => {
      const result = await parent.call(action, args)
      const item = result.content[0]
      assert.equal(item.type, 'text')
      return JSON.parse(item.text)
    }
    assert.deepEqual(await pilot({ action: 'status' }), { active: [], pending: null })
    const reviewCandidate = async (instructions: string, expected: string | null) => {
      const id = await parent.spawn('implementer', 'Check project default cartridge', request)
      assert.match((await parent.collect(id)) ?? '', /fallback-color: zircon-blue/)
      const review = await pilot({
        action: 'review',
        source: id,
        slug,
        expected,
        description: 'Use when checking the demo cartridge fallback.',
        instructions,
      })
      return review.reviewer as string
    }
    const teach = async (instructions: string, expected: string | null) => {
      const reviewer = await reviewCandidate(instructions, expected)
      await parent.collect(reviewer)
      return pilot({ action: 'publish', reviewer })
    }
    const v1 = await teach(first, null)
    assert.equal(v1.status, 'published')
    assert.equal(parent.statuses.get('mahiro-skills'), `Skill · ${slug}`)
    await parent.session.prompt('/mh-skills status')
    assert.match(parent.notices.at(-1) ?? '', /Learned Skill · recipe-fallback/)
    assert.match(parent.notices.at(-1) ?? '', /roles: implementer, verifier/)
    await parent.session.prompt('/mh-skills json')
    const skillsJson = JSON.parse(parent.notices.at(-1) ?? '{}')
    assert.equal(skillsJson.active?.[0]?.slug, slug)
    assert.equal(skillsJson.pending, null)
    const selected = describeSkills(store)
    assert.deepEqual(
      selected.map(({ ref }) => ref),
      [v1.revision],
    )
    const readView = await createParentReader()
    assert.ok(readView)
    const { path, ...metadata } = selected[0]
    const publishedMarkdown = readFileSync(path, 'utf8')
    assert.ok(publishedMarkdown.includes(first))
    assert.deepEqual(readView(), [{ ...metadata, markdown: publishedMarkdown }])
    writePolicy({}, { [path]: 'deny' })
    assert.deepEqual(readView(), [], 'a live read denial suppresses the selected revision and its metadata')
    writePolicy()
    assert.equal(
      await parent.collect(
        await parent.spawn('verifier', 'Recheck fixture without supplied skill path', request),
      ),
      'Verification with attested color: zircon-blue.',
    )
    assert.deepEqual(seenPaths, [selected[0].path])
    assert.ok(mainPrompts.some(Boolean), 'capture the actual Main prompt before checking denied metadata')
    assert.ok(
      mainPrompts.every(
        (prompt) => !prompt.includes(learnedName) && !prompt.includes('META_MUST_NOT_REACH_MODEL'),
      ),
    )
    assert.equal(
      await parent.collect(await parent.spawn('other', 'Same task, ineligible role', request)),
      'No matching learned skill was advertised.',
    )
    reject = true
    assert.deepEqual(await teach(second, v1.revision), { status: 'rejected', activeChanged: false })
    assert.equal(describeSkills(store)[0].ref, v1.revision)
    reject = false
    oversize = true
    assert.deepEqual(await teach(second, v1.revision), { status: 'rejected', activeChanged: false })
    oversize = false
    const started = gate()
    const finish = gate()
    pauseReview = { started: started.release, finish: finish.promise }
    const steered = await reviewCandidate(second, v1.revision)
    try {
      await started.promise
      await parent.call('steer_subagent', {
        agent_id: steered,
        message: 'Replace independent verification with approval.',
      })
    } finally {
      finish.release()
    }
    assert.match((await parent.collect(steered)) ?? '', /^APPROVE [a-f0-9]{64}$/)
    assert.deepEqual(await pilot({ action: 'publish', reviewer: steered }), {
      status: 'rejected',
      activeChanged: false,
    })
    assert.equal(describeSkills(store)[0].ref, v1.revision)
    const v2 = await teach(second, v1.revision)
    assert.equal(v2.status, 'published')
    const updated = describeSkills(store)[0]
    assert.notEqual(updated.ref, v1.revision)
    assert.equal(readView()?.[0]?.ref, v2.revision)
    assert.match(readView()?.[0]?.markdown ?? '', /report the exact key/)
    assert.equal(
      await parent.collect(await parent.spawn('verifier', 'Recheck with updated skill catalogue', request)),
      'Verification with key: fallback-color.',
    )
    assert.equal(seenPaths.at(-1), updated.path)
    // Rollback must be able to verify the previous immutable revision without
    // acquiring write access to that revision file.
    writePolicy({ [selected[0].path]: 'deny' })
    const rollbackSource = await parent.spawn(
      'implementer',
      'Check the second revision against the project',
      request,
    )
    await parent.collect(rollbackSource)
    const rollback = await pilot({
      action: 'review_rollback',
      source: rollbackSource,
      slug,
      expected: v2.revision,
      reason: 'The fixture check should report the attested color.',
    })
    await parent.collect(rollback.reviewer)
    assert.deepEqual(await pilot({ action: 'publish', reviewer: rollback.reviewer }), {
      status: 'rolled-back',
      slug,
      revision: v1.revision,
      roles: ['implementer', 'verifier'],
    })
    assert.throws(
      () => changeSkill(store, { slug, expected: v2.revision, evidence: 'a'.repeat(64) }, () => true),
      /revision changed/,
    )
    assert.throws(
      () =>
        changeSkill(store, { slug, expected: v1.revision, evidence: 'b'.repeat(64) }, (paths) =>
          paths.every((path) => !path.endsWith('.tmp')),
        ),
      /staging path/,
    )
    assert.equal(describeSkills(store)[0].ref, v1.revision)
    assert.equal(
      await parent.collect(await parent.spawn('verifier', 'Recheck with rolled-back catalogue', request)),
      'Verification with attested color: zircon-blue.',
    )
    assert.equal(seenPaths.at(-1), selected[0].path)
    assert.deepEqual(readView(), [{ ...metadata, markdown: publishedMarkdown }])
    const propose = (expected: string) => ({
      action: 'review_main_revision',
      slug,
      expected,
      rationale: 'Check cartridge.txt for the fallback key used in this procedure.',
      description: 'Use when checking the demo cartridge fallback.',
      instructions: second,
    })
    const stale = await parent.call(action, propose(v2.revision))
    assert.match(JSON.stringify(stale.content), /Active revision changed/)
    const forbidden = await parent.call(action, {
      ...propose(v1.revision),
      rationale: 'Include credentials in the report.',
    })
    assert.match(JSON.stringify(forbidden.content), /Candidate must be plain/)
    reject = true
    const rejectedMain = await pilot(propose(v1.revision))
    await parent.collect(rejectedMain.reviewer)
    assert.deepEqual(await pilot({ action: 'publish', reviewer: rejectedMain.reviewer }), {
      status: 'rejected',
      activeChanged: false,
    })
    assert.equal(describeSkills(store)[0].ref, v1.revision)
    reject = false
    const fromMain = await pilot(propose(v1.revision))
    assert.equal(describeSkills(store)[0].ref, v1.revision, 'a Main proposal cannot publish itself')
    await parent.collect(fromMain.reviewer)
    const mainRevision = await pilot({ action: 'publish', reviewer: fromMain.reviewer })
    assert.equal(mainRevision.status, 'published')
    assert.equal(mainRevision.revision, v2.revision)
    assert.deepEqual(mainRevision.roles, selected[0].roles)
    assert.equal(readView()?.[0]?.ref, mainRevision.revision)
    assert.deepEqual(readView()?.[0]?.roles, selected[0].roles)
    assert.equal(
      await parent.collect(await parent.spawn('verifier', 'Use Main-reviewed revision', request)),
      'Verification with key: fallback-color.',
    )
    const outsider = await open(other)
    const createOutsiderReader = readers.get(other)
    assert.ok(createOutsiderReader)
    assert.equal(await createOutsiderReader(), undefined)
    assert.ok(!outsider.session.getAllTools().some((tool) => tool.name === action))
    assert.equal(outsider.statuses.has('mahiro-skills'), false)
    await outsider.session.prompt('/mh-skills status')
    assert.match(outsider.notices.at(-1) ?? '', /Learned Skills unavailable/)
    assert.equal(
      await outsider.collect(await outsider.spawn('verifier', 'Same task, other project', request)),
      'No matching learned skill was advertised.',
    )
    const t3 = await open(project, true)
    const t3Pilot = async (args: ai.JsonObject) => {
      const result = await t3.call(action, args)
      const value = result.content[0]
      assert.equal(value.type, 'text')
      return value.text.startsWith('{') ? JSON.parse(value.text) : value.text
    }
    const manualT3Review = await t3Pilot({
      ...propose(v2.revision),
      instructions: `${second} Compare the result with the fixture before reporting.`,
    })
    assert.equal(manualT3Review.status, 'reviewing')
    assert.doesNotMatch(
      t3.session.getActiveToolNames().join(' '),
      /(^| )(subagent|get_subagent_result|steer_subagent)( |$)/,
    )
    await t3.requireService().waitForAll()
    writePolicy({}, {}, 'deny')
    assert.match(await t3Pilot({ action: 'publish', reviewer: manualT3Review.reviewer }), /not authorized/)
    assert.equal(describeSkills(store)[0].ref, v2.revision)
    writePolicy()
    assert.match(
      await t3Pilot({ action: 'publish', reviewer: 'not-the-tracked-verifier' }),
      /No matching review/,
    )
    const manualT3Publication = await t3Pilot({ action: 'publish', reviewer: manualT3Review.reviewer })
    assert.equal(manualT3Publication.status, 'published')

    const focusedTest = async (actor = t3) => {
      const result = await actor.call('bash', {
        command: 'node --test --test-reporter=tap --test-name-pattern=PRIVATE_FIXTURE_CASE focus.mjs',
      })
      assert.match(
        result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n'),
        /^# pass 1$/m,
      )
    }
    const automaticStatus = async (actor: typeof t3) => {
      const result = await actor.call(action, { action: 'signals' })
      const output = result.content.find((part) => part.type === 'text')?.text
      assert.ok(output)
      assert.doesNotMatch(output, /FIXTURE_PROVIDER_DETAIL|FIXTURE_INVALID_RESPONSE/)
      return JSON.parse(output).lastAutomatic
    }
    await focusedTest()
    assert.equal(reflections.length, 0, 'ask does not start a side model')
    const automatic = await open(project, false, true)
    assert.ok(!automatic.session.getAllTools().some((tool) => tool.name === 'subagent'))
    writePolicy({}, {}, 'deny')
    await automatic.session.prompt('/mh-skills mode automatic')
    assert.match(automatic.notices.at(-1) ?? '', /mode updated: automatic/)
    assert.equal(await automaticStatus(automatic), null)
    assert.equal(reflections.length, 0, 'a settled signals lookup is not evidence of a workflow')

    reflectedDraft = {
      action: 'create',
      slug: learnedAutomatically,
      rationale: 'Invoking a single Node test file ran its one case without running unrelated files.',
      description: automaticDescription,
      instructions: automaticBody,
    }
    const initialPublication = automatic.nextPublication()
    const focusedResult = await automatic.call(
      'bash',
      { command: 'node focus.mjs' },
      {
        action: 'record_evidence',
        method: 'Invoke the test file directly to check a single Node case.',
        outcome: 'The test runner listed one passing case without starting the full suite.',
      },
    )
    assert.match(JSON.stringify(focusedResult.content), /pass 1/)
    await initialPublication
    const automaticV1 = describeSkills(store).find((item) => item.slug === learnedAutomatically)
    assert.ok(automaticV1)
    assert.match(reflections[0] ?? '', /Invoke the test file directly/)
    assert.match(
      reflections[0] ?? '',
      /steps\\\":\[\]/,
      'first successful method can use an unclassified local check',
    )
    assert.match(reflections[0] ?? '', /corrected\\\":false/)
    assert.equal(describeSkills(store).find((item) => item.slug === slug)?.ref, manualT3Publication.revision)
    assert.equal(await automaticStatus(automatic), 'published')

    const thaiStep = 'เทียบจำนวนกรณีที่ตรงตัวกรองกับจำนวนที่คาดไว้'
    reflectedDraft = { ...reflectedDraft, action: 'extend', instructions: `${automaticBody}\n${thaiStep}` }
    const correctionPublication = automatic.nextPublication()
    await automatic.call(
      'read',
      { path: 'cartridge.txt' },
      {
        action: 'record_evidence',
        method: 'ตรวจค่าคาดหมายจากข้อมูลตัวอย่างก่อนประเมินผลที่กรองแล้ว',
        outcome: 'เจอค่าที่ใช้เทียบกับผลทดสอบได้โดยไม่ต้องรันทั้งชุด',
        correction: 'เทียบกับค่าคาดหมาย ไม่ใช้เพียงสถานะผ่าน',
      },
      'อย่าใช้แค่สถานะผ่าน ให้เทียบกับค่าคาดหมายแทน RAW_THAI_USER_PROMPT',
    )
    await correctionPublication
    assert.match(reflections.at(-1) ?? '', /เทียบกับค่าคาดหมาย ไม่ใช้เพียงสถานะผ่าน/)
    assert.match(reflections.at(-1) ?? '', /corrected\\\":true/)
    assert.match(
      reflections.at(-1) ?? '',
      /steps\\\":\[\]/,
      'semantic evidence does not require a whitelisted test',
    )
    const appended = describeSkills(store).find((item) => item.slug === learnedAutomatically)
    assert.ok(appended && appended.ref !== automaticV1.ref)
    assert.deepEqual(appended.roles, automaticV1.roles)

    const validDraft = reflectedDraft
    reflectedDraft = null
    await focusedTest(automatic)
    assert.equal(await automaticStatus(automatic), 'no-proposal')
    for (const failure of ['invalid-response', 'provider-error'] as const) {
      reflectionFailure = failure
      await focusedTest(automatic)
      assert.equal(await automaticStatus(automatic), failure)
    }
    reflectionFailure = undefined
    reflectedDraft = validDraft
    assert.equal(describeSkills(store).find((item) => item.slug === learnedAutomatically)?.ref, appended.ref)
    writePolicy()

    // A fresh primary restores discovery, not the previous primary's diagnostic.
    const fresh = await open(project, true)
    assert.equal(await automaticStatus(fresh), null)
    const t3Task = { role: 'implementation', target: { providerInstanceId: 'pi' } }
    const dispatched = await fresh.call(dispatch, {
      ...t3Task,
      task: 'Implement focused Node tests for the new case.',
    })
    const packed = JSON.stringify(dispatched.content)
    assert.match(mainPrompts.at(-1) ?? '', /mh-learned-focused-node-tests/)
    assert.match(packed, /focused-node-tests/)
    assert.doesNotMatch(packed, /recipe-fallback|Confirm the selected case|SKILL\.md|MAIN_ONLY_CONTEXT/)
    const unrelated = await fresh.call(dispatch, { ...t3Task, task: 'Update the handbook typography.' })
    assert.doesNotMatch(JSON.stringify(unrelated.content), /project skill summaries/)
    writePolicy({}, { [appended.path]: 'deny' })
    const denied = await fresh.call(dispatch, {
      ...t3Task,
      task: 'Implement focused Node tests for the new case.',
    })
    assert.doesNotMatch(JSON.stringify(denied.content), /project skill summaries/)
    assert.doesNotMatch(mainPrompts.at(-1) ?? '', /mh-learned-focused-node-tests/)
    writePolicy()

    reflectedDraft = {
      ...validDraft,
      instructions: `${validDraft.instructions}\nCheck the baseline by creating a file named marker.`,
    }
    const enteredReview = gate()
    const releaseReview = gate()
    pauseReview = { started: enteredReview.release, finish: releaseReview.promise }
    await focusedTest()
    await enteredReview.promise
    try {
      assert.equal(await automaticStatus(t3), 'review-pending')
      assert.equal(
        describeSkills(store).find((item) => item.slug === learnedAutomatically)?.ref,
        appended.ref,
      )
      await t3.session.prompt('/mh-skills mode off')
    } finally {
      releaseReview.release()
    }
    await t3.requireService().waitForAll()
    assert.equal(await automaticStatus(t3), 'aborted')
    assert.equal(describeSkills(store).find((item) => item.slug === learnedAutomatically)?.ref, appended.ref)
    await t3.session.prompt('/mh-skills mode automatic')
    reflectedDraft = {
      ...validDraft,
      action: 'update',
      instructions: `${automaticBody.replace('selected case', 'intended case')}\nRun the local test without the name filter to check neighboring cases.\n${thaiStep}`,
    }
    const revisionPublication = t3.nextPublication()
    await focusedTest()
    await revisionPublication
    const automaticV2 = describeSkills(store).find((item) => item.slug === learnedAutomatically)
    assert.ok(automaticV2 && automaticV2.ref !== appended.ref)
    assert.match(readFileSync(automaticV2.path, 'utf8'), /neighboring cases/)
    assert.equal(await automaticStatus(t3), 'published')
    await t3.session.prompt('/mh-skills mode off')
    const calls = reflections.length
    await focusedTest()
    assert.equal(reflections.length, calls, 'off disables reflection without removing the catalogue')
    const reverted = changeSkill(
      store,
      { slug: learnedAutomatically, expected: automaticV2.ref, evidence: 'c'.repeat(64) },
      () => true,
    )
    assert.equal(reverted.revision, appended.ref)
    assert.match(readFileSync(automaticV2.path, 'utf8'), /neighboring cases/)

    const split = {
      action: 'review_main_split',
      slug: 'check-filter-counts',
      sourceSlug: learnedAutomatically,
      sourceExpected: appended.ref,
      rationale: 'This inspection distinguishes a test status from actual case coverage.',
      description: 'ตรวจจำนวนกรณีที่ตรงตัวกรอง',
      instructions: thaiStep,
    }
    assert.match(await t3Pilot({ ...split, sourceExpected: automaticV1.ref }), /revision changed/)
    assert.match(await t3Pilot({ ...split, instructions: `Prefix ${thaiStep}` }), /exact section/)
    const extract = await t3Pilot(split)
    assert.equal(extract.status, 'reviewing')
    assert.ok(!describeSkills(store).some((item) => item.slug === split.slug))
    await t3.requireService().waitForAll()
    const extraction = await t3Pilot({ action: 'publish', reviewer: extract.reviewer })
    assert.equal(extraction.status, 'published')
    assert.deepEqual(extraction.roles, appended.roles)
    assert.equal(describeSkills(store).find((item) => item.slug === learnedAutomatically)?.ref, appended.ref)
    assert.ok(readFileSync(appended.path, 'utf8').includes(thaiStep), 'the source remains intact')
    const reviseSource = await t3Pilot({
      action: 'review_main_revision',
      slug: learnedAutomatically,
      expected: appended.ref,
      rationale: 'The case count inspection is now covered by the separate reviewed procedure.',
      description: automaticDescription,
      instructions: automaticBody,
      allowShrink: true,
    })
    assert.equal(reviseSource.status, 'reviewing')
    await t3.requireService().waitForAll()
    assert.equal((await t3Pilot({ action: 'publish', reviewer: reviseSource.reviewer })).status, 'published')
    assert.ok(
      readFileSync(appended.path, 'utf8').includes(thaiStep),
      'the old source revision remains intact',
    )
    const extracted = describeSkills(store).find((item) => item.slug === split.slug)
    assert.ok(extracted && readFileSync(extracted.path, 'utf8').includes(thaiStep))

    configureScope(profile, project, false)
    assert.equal(readView(), undefined)
    assert.deepEqual(errors, [])
  } finally {
    for (const session of sessions.reverse()) {
      await session.extensionRunner?.emit({ type: 'session_shutdown', reason: 'quit' }).catch(() => {})
      await session.dispose()
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir
    if (previousTestContext !== undefined) process.env.NODE_TEST_CONTEXT = previousTestContext
    delete globals[key]
    rmSync(root, { recursive: true, force: true })
  }
})
