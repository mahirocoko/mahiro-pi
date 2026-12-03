import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import type { ExtensionAPI, ExtensionContext, BeforeAgentStartEvent } from '@earendil-works/pi-coding-agent'
import type { KernelNode, KernelRegistry } from '../lib/kernel/types.ts'
import { nodes } from '../lib/kernel/registry.mjs'
import {
  registerTerraPersistence,
  resolvePersistenceModels,
  TERRA_PERSISTENCE_GUIDANCE as guidance,
  TERRA_PERSISTENCE_SECTION as section,
} from '../lib/terra-persistence.ts'
import { registerSessionTasks } from '../lib/session-work/tasks.ts'

const registry = nodes as KernelRegistry

test('exact-model/run/identity gates strip only the owned section and never start work', async () => {
  type Handler = (event: any, ctx: ExtensionContext) => unknown
  const handlers = new Map<string, Handler>()
  let disabled = false
  const pi = {
    registerFlag() {},
    getFlag: () => disabled,
    on(name: string, handler: Handler) {
      handlers.set(name, handler)
    },
  } as unknown as ExtensionAPI
  registerTerraPersistence(pi)
  assert.deepEqual([...handlers.keys()], ['before_agent_start'], 'no continuation or execution hooks')
  const manager = { getSessionId: () => 'terra-unit' }
  let primary = true
  registry.set('terra-unit', {
    isPrimarySession: (ctx: ExtensionContext) => primary && ctx.sessionManager === manager,
  } as unknown as KernelNode)
  const modelIds = new Map([
    ['terra', 'gpt-6.1-terra'],
    ['terra-preview', 'gpt-6.1-terra-preview'],
    ['sol-preview', 'gpt-6.2-sol-preview'],
    ['astra', 'gpt-6.2-astra'],
  ])
  try {
    for (const variant of [
      'terra',
      'sol',
      'repeat',
      'terra-preview',
      'sol-preview',
      'astra',
      'other-provider',
      'undefined-model',
      'custom',
      'child',
      'wrong-manager',
      'role',
      'memory-worker',
      'disabled',
      'forced',
      'missing-kernel',
    ]) {
      disabled = variant === 'disabled'
      primary = variant !== 'child'
      const options: BeforeAgentStartEvent['systemPromptOptions'] = {
        cwd: '/fixture',
        customPrompt: 'Persona',
        appendSystemPrompt: 'Append owner',
        sections: { other: 'Other section', [section]: 'stale' },
        contextFiles: [{ path: '/Core.md', content: 'Core unchanged' }],
        selectedTools: [],
        hiddenTools: [],
        toolSnippets: {},
        toolGuidelines: {},
        promptGuidelines: [],
        skills: [],
      }
      if (variant === 'forced') options.forceSystemPrompt = 'Opaque owner text'
      const before = structuredClone(options)
      const ctx = {
        sessionManager: variant === 'wrong-manager' ? { ...manager } : manager,
        model:
          variant === 'undefined-model'
            ? undefined
            : {
                provider: variant === 'other-provider' ? 'azure' : 'openai',
                id: modelIds.get(variant) ?? 'gpt-6.2-sol',
              },
      } as unknown as ExtensionContext
      if (variant === 'missing-kernel') registry.delete('terra-unit')
      const event = {
        messageType: variant === 'custom' ? 'custom' : 'user',
        prompt: 'Do the authorized work',
        images: [{ type: 'image', data: 'unchanged' }],
        systemPrompt:
          variant === 'role'
            ? '<active_agent name="implementer"/>'
            : variant === 'memory-worker'
              ? "You maintain the primary companion's private managed knowledge"
              : 'Persona',
        systemPromptOptions: options,
      }
      assert.equal(handlers.get('before_agent_start')!(event, ctx), undefined)
      const expected = structuredClone(before)
      delete expected.sections[section]
      if (variant === 'terra' || variant === 'sol' || variant === 'repeat')
        expected.sections[section] = guidance
      assert.deepEqual(options, expected, variant)
      assert.equal(event.prompt, 'Do the authorized work')
      assert.equal(event.images[0].data, 'unchanged')
    }
  } finally {
    registry.delete('terra-unit')
  }
})

test('advisory encodes checkpoint positives and question/stop/approval negatives, not behavior proof', () => {
  for (const phrase of [
    'promising to start',
    'recommending that same work',
    'permission already granted',
    'hypothetical worst case',
    'non-destructive, in-scope inspection or checks',
    'uncertainty alone as a proven blocker',
    'Do not infer permission from lack of evidence',
    'bypass a required safety boundary',
    'consequential uncertainty changes the next action',
    'cannot be resolved safely within scope',
    'investigation, implementation and verification',
    'intermediate checkpoint',
    'scan, plan, partial edit or test',
    'Questions remain questions',
    'research-only, plan-only, no-edit',
    'human stop/pause',
    'actual blocker',
    'changed scope',
    'required approval',
    'do not guess through a blocker',
    'Do not manufacture extra work',
    'commit, push, publish',
    'profile change or automatic continuation',
    'limitations or risks that matter to the decision',
    'partial completion, blockers, important boundaries and actual side effects',
    'Do not list unrelated things not done unless asked or necessary for understanding',
    'unrun checks or human acceptance',
    "match the existing owner's shape",
    'new invariant, identity gate, or test matrix',
    'failing check requires it',
    'drop that new rule',
    'one focused check for the behavior you changed',
    'neighboring path, such as a render path',
    'prove caution',
    'Protected repository fences stay in force',
    'real case it must support',
    'restored session or a replaced process',
    'passing fixture that only matches a new assumption',
    'whole-collection work on every render row',
    'load check, a unit test, or an expectation as a live render',
    'visible behavior that is still unverified',
    'requested user-facing control',
    'calls it a sub-feature',
  ])
    assert.ok(guidance.includes(phrase), phrase)
  assert.ok(guidance.length < 3200)
})

test('public SDK/Faux: section survives memory-like replacement then real Todos override; switches and reload are clean', async () => {
  const sdk = await import('@earendil-works/pi-coding-agent')
  const ai = await import('@earendil-works/pi-ai')
  const base = resolve('.agent-state/runtime')
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(join(base, 'terra-persistence-'))
  const modelRuntime = await sdk.ModelRuntime.create({
    credentials: new ai.InMemoryCredentialStore(),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  })
  // Exact identifiers, deterministic Faux transport only: no live inference/auth/network.
  const faux = ai.fauxProvider({
    provider: 'openai',
    models: [{ id: 'gpt-6.1-terra' }, { id: 'gpt-6.2-sol' }, { id: 'gpt-6.2-astra' }],
  })
  modelRuntime.registerNativeProvider(faux.provider)
  const errors: unknown[] = []
  let disabled = false
  let memoryEnabled = true
  let runtime: Awaited<ReturnType<typeof sdk.createAgentSessionRuntime>> | undefined
  const savedFetch = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error('External network forbidden')
  }
  try {
    runtime = await sdk.createAgentSessionRuntime(
      async ({ sessionManager, sessionStartEvent }) => {
        const settingsManager = sdk.SettingsManager.inMemory({
          defaultTools: [],
          cacheWarming: 'off',
          compaction: { enabled: false },
          retry: { enabled: false },
        })
        const services = await sdk.createAgentSessionServices({
          cwd: dir,
          agentDir: dir,
          settingsManager,
          modelRuntime,
          resourceLoaderOptions: {
            noExtensions: true,
            noSkills: true,
            noContextFiles: true,
            noThemes: true,
            noPromptTemplates: true,
            disabledBuiltinExtensions: ['mcp', 'codemode', 'tool-search', 'llama.cpp'],
            systemPrompt: 'Canonical persona',
            extensionFactories: [
              (pi) => {
                // Identity fixture stands in for the kernel, not an alternate production classifier.
                let generation: object
                pi.on('session_start', (_event, ctx) => {
                  generation = {}
                  const manager = ctx.sessionManager
                  registry.set(manager.getSessionId(), {
                    generation,
                    isPrimarySession: (candidate: ExtensionContext) =>
                      candidate.sessionManager === manager && !manager.getHeader()?.parentSession,
                  } as unknown as KernelNode)
                })
                pi.on('session_shutdown', (_event, ctx) => {
                  const id = ctx.sessionManager.getSessionId()
                  if (registry.get(id)?.generation === generation) registry.delete(id)
                })
                const getFlag = pi.getFlag.bind(pi)
                pi.getFlag = (name) =>
                  name === 'mahiro-terra-persistence-disable' ? disabled : getFlag(name)
                registerTerraPersistence(pi)
              },
              (pi) => {
                // Same public replacement pattern as upstream maintained-memory owner.
                pi.on('before_agent_start', (event) => {
                  event.systemPromptOptions.sections.fixture_other = 'OTHER SECTION'
                  if (memoryEnabled)
                    return {
                      systemPrompt: `${event.systemPrompt}\n<mahiro-managed-memory>CORE FIXTURE</mahiro-managed-memory>`,
                    }
                })
              },
              registerSessionTasks,
            ],
          },
        })
        assert.deepEqual(services.resourceLoader.getExtensions().errors, [])
        const result = await sdk.createAgentSessionFromServices({
          services,
          sessionManager,
          sessionStartEvent,
          model: faux.getModel('gpt-6.1-terra'),
          noTools: 'all',
        })
        await result.session.bindExtensions({ onError: (error) => errors.push(error) })
        return { ...result, services, diagnostics: services.diagnostics }
      },
      { cwd: dir, agentDir: dir, sessionManager: sdk.SessionManager.inMemory(dir) },
    )
    async function request(text: string, expected: boolean) {
      let calls = 0
      let serialized = ''
      const start = runtime!.session.messages.length
      faux.setResponses([
        (context) => {
          calls++
          serialized = JSON.stringify(context)
          return ai.fauxAssistantMessage('Checkpoint only: deliberately no automatic continuation.')
        },
      ])
      await runtime!.session.prompt(text)
      assert.equal(calls, 1, 'a partial response never forces another request')
      assert.equal(
        serialized.split('Persistence advisory (subordinate guidance').length - 1,
        expected ? 1 : 0,
        text,
      )
      assert.match(serialized, /Canonical persona/)
      assert.match(serialized, /OTHER SECTION/)
      assert.equal(serialized.includes('CORE FIXTURE'), memoryEnabled)
      assert.match(serialized, /Session-step guidance/)
      const messages = runtime!.session.messages.slice(start)
      const assistant = messages.findLast((message) => message.role === 'assistant')
      assert.equal(assistant?.stopReason, 'stop')
      assert.match(
        JSON.stringify(assistant?.content),
        /Checkpoint only: deliberately no automatic continuation/,
      )
    }
    await request('Scan then implement then verify within approved scope on Terra', true)
    await runtime.session.setModel(faux.getModel('gpt-6.2-sol')!)
    await request('Switch to Sol', true)
    await runtime.session.setModel(faux.getModel('gpt-6.2-astra')!)
    await request('Astra is not selected for the advisory', false)
    await runtime.session.setModel(faux.getModel('gpt-6.2-sol')!)
    await request('Sol again', true)
    disabled = true
    await request('Disabled pilot', false)
    disabled = false
    memoryEnabled = false
    await request('No memory replacement', true)
    await runtime.session.reload()
    await request('Fresh extension generation', true)
    assert.deepEqual(errors, [])
  } finally {
    await runtime?.dispose()
    globalThis.fetch = savedFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolvePersistenceModels supports custom flags/env while preserving default exact matching', () => {
  assert.deepEqual(
    [...resolvePersistenceModels(undefined, '')],
    ['openai/gpt-6.1-terra', 'openai/gpt-6.2-sol'],
  )
  assert.deepEqual([...resolvePersistenceModels(false, '')], ['openai/gpt-6.1-terra', 'openai/gpt-6.2-sol'])
  assert.deepEqual(
    [...resolvePersistenceModels(' openai/gpt-6.3-terra , gpt-6.2-astra,  ', '')],
    ['openai/gpt-6.3-terra', 'gpt-6.2-astra'],
  )
  assert.deepEqual(
    [...resolvePersistenceModels('', 'anthropic/claude-opus-5-5, gpt-6.2-sol')],
    ['anthropic/claude-opus-5-5', 'gpt-6.2-sol'],
  )

  const events = new Map<string, ((event: any, ctx: any) => unknown)[]>()
  let customModels = 'openai/gpt-6.3-terra'
  const pi = {
    registerFlag() {},
    getFlag: (name: string) => (name === 'mahiro-terra-persistence-models' ? customModels : false),
    on(name: string, fn: any) {
      events.set(name, [...(events.get(name) ?? []), fn])
    },
  } as unknown as ExtensionAPI
  registerTerraPersistence(pi)
  const manager = { getSessionId: () => 'terra-custom-unit' }
  registry.set('terra-custom-unit', {
    isPrimarySession: (ctx: ExtensionContext) => ctx.sessionManager === manager,
  } as unknown as KernelNode)
  try {
    const sections: Record<string, string> = {}
    const run = events.get('before_agent_start')![0]!
    run(
      {
        messageType: 'user',
        prompt: 'Work',
        systemPrompt: 'Persona',
        systemPromptOptions: { sections },
      },
      { sessionManager: manager, model: { provider: 'openai', id: 'gpt-6.3-terra' } },
    )
    assert.equal(sections[section], guidance)
    customModels = 'gpt-6.2-astra'
    run(
      {
        messageType: 'user',
        prompt: 'Work',
        systemPrompt: 'Persona',
        systemPromptOptions: { sections },
      },
      { sessionManager: manager, model: { provider: 'openai', id: 'gpt-6.3-terra' } },
    )
    assert.equal(sections[section], undefined)
  } finally {
    registry.delete('terra-custom-unit')
  }
})
