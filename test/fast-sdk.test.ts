import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import * as ai from '@earendil-works/pi-ai'
import * as sdk from '@earendil-works/pi-coding-agent'
import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent'
import registerFast from '../extensions/mahiro-fast.ts'
import { utf8ByteLength } from '../lib/fast/budget.ts'

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 15_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

async function withSdkFixture(
  options: {
    noSnapshotFlag?: boolean
    envFastSnapshot?: string
    initialPermission?: Record<string, unknown>
  },
  fn: (harness: {
    root: string
    cwd: string
    agentDir: string
    spillDir: string
    session: sdk.AgentSession
    faux: ReturnType<typeof ai.fauxProvider>
    notices: string[]
    setPermission: (permission: Record<string, unknown>) => void
    emitDecision: (payload: unknown) => void
    queueSelect: (...choices: string[]) => void
    reloadSession: () => Promise<void>
  }) => Promise<void>,
): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mahiro-fast-sdk-')))
  const cwd = join(root, 'repo')
  const agentDir = join(root, 'agent')
  const spillDir = join(root, 'spill')
  const sessionsDir = join(root, 'sessions')
  const outsideFile = join(root, 'outside.txt')
  const permissionConfigPath = join(agentDir, 'extensions', 'pi-permission-system', 'config.json')

  mkdirSync(join(cwd, 'src'), { recursive: true, mode: 0o700 })
  mkdirSync(dirname(permissionConfigPath), { recursive: true, mode: 0o700 })
  mkdirSync(spillDir, { recursive: true, mode: 0o700 })
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 })

  writeFileSync(
    join(cwd, 'package.json'),
    JSON.stringify({ name: 'fast-sdk-fixture', scripts: { test: 'node --test' } }),
    'utf8',
  )
  writeFileSync(
    join(cwd, 'src', 'sample.ts'),
    [
      'export interface ISampleConfig {',
      '  name: string',
      '}',
      '',
      'export function greetSample(cfg: ISampleConfig): string {',
      '  return `hello ${cfg.name}`',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )
  writeFileSync(join(cwd, 'src', 'blocked.ts'), 'export const blocked = "SECRET"\n', 'utf8')
  writeFileSync(join(cwd, '.env'), 'SECRET_TOKEN=fixture_do_not_leak\n', 'utf8')
  writeFileSync(outsideFile, 'OUTSIDE_SECRET=do_not_escape\n', 'utf8')
  symlinkSync(join(cwd, '.env'), join(cwd, 'src', 'link-env.ts'))
  symlinkSync(outsideFile, join(cwd, 'src', 'link-outside.ts'))

  runGit(cwd, ['init'])
  runGit(cwd, ['config', 'user.email', 'test@example.com'])
  runGit(cwd, ['config', 'user.name', 'Test User'])
  runGit(cwd, ['add', 'package.json', 'src/sample.ts', 'src/blocked.ts'])
  runGit(cwd, ['commit', '-m', 'init fixture'])

  let permMtimeMs = Date.now()
  const setPermission = (permission: Record<string, unknown>) => {
    writeFileSync(
      permissionConfigPath,
      JSON.stringify({
        authorizerChain: [],
        yoloMode: false,
        permission,
      }),
      { mode: 0o600 },
    )
    permMtimeMs += 2_000
    const ts = new Date(permMtimeMs)
    utimesSync(permissionConfigPath, ts, ts)
  }

  setPermission(
    options.initialPermission ?? {
      '*': 'deny',
      read: 'allow',
      codemode: 'allow',
      mh_fast_outline: 'allow',
      mh_fast_slices: 'allow',
      path_read: {
        '*': 'allow',
        [join(cwd, '.env')]: 'deny',
        [join(cwd, 'src', 'blocked.ts')]: 'deny',
      },
    },
  )

  const prevEnv = {
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    MAHIRO_PI_FAST_CACHE_DIR: process.env.MAHIRO_PI_FAST_CACHE_DIR,
    MAHIRO_PI_FAST_SNAPSHOT: process.env.MAHIRO_PI_FAST_SNAPSHOT,
    fetch: globalThis.fetch,
  }

  process.env.PI_CODING_AGENT_DIR = agentDir
  process.env.MAHIRO_PI_FAST_CACHE_DIR = spillDir
  if (options.envFastSnapshot !== undefined) {
    process.env.MAHIRO_PI_FAST_SNAPSHOT = options.envFastSnapshot
  } else {
    delete process.env.MAHIRO_PI_FAST_SNAPSHOT
  }

  globalThis.fetch = (async () => {
    throw new Error('network disabled in mahiro-fast SDK test')
  }) as typeof globalThis.fetch

  const pssPath = realpathSync(join(process.cwd(), 'node_modules', '@gotgenes', 'pi-permission-system'))
  const settingsManager = sdk.SettingsManager.inMemory({
    packages: [pssPath],
    defaultTools: ['+codemode'],
    cacheWarming: 'off',
    compaction: { enabled: false },
    retry: { enabled: false },
  })

  const credentials = new ai.InMemoryCredentialStore()
  await credentials.modify('openai', async () => ({
    type: 'api_key',
    key: 'SYNTHETIC_FIXTURE_ONLY_NOT_A_CREDENTIAL',
  }))

  const modelRuntime = await sdk.ModelRuntime.create({
    credentials,
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  })
  const faux = ai.fauxProvider({
    provider: 'openai',
    models: [{ id: 'fast-fixture', reasoning: true, contextWindow: 64_000 }],
  })
  modelRuntime.registerNativeProvider(faux.provider)
  const refresh = await modelRuntime.refresh({ allowNetwork: false })
  assert.equal(refresh.aborted, false)
  assert.equal(refresh.errors.size, 0)

  const notices: string[] = []
  const selectQueue: string[] = []
  let activeSession: sdk.AgentSession | undefined
  let emitPermissionDecision: (payload: unknown) => void = () => {
    throw new Error('event emitter not initialized')
  }

  const fastFactory: ExtensionFactory = (pi: ExtensionAPI) => {
    const wrappedPi = new Proxy(pi, {
      get(target, prop, receiver) {
        if (prop === 'getFlag') {
          return (name: string) => {
            if (name === 'mahiro-fast-no-snapshot' && options.noSnapshotFlag) {
              return true
            }
            return target.getFlag(name)
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    registerFast(wrappedPi)
  }

  const openSession = async () => {
    const loader = new sdk.DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
      disabledBuiltinExtensions: ['mcp'],
      extensionFactories: [
        { name: 'codemode', builtin: true, factory: sdk.createCodemodeExtension() },
        fastFactory,
        (pi) => {
          emitPermissionDecision = (payload: unknown) => {
            pi.events.emit('permissions:decision', payload)
          }
        },
      ],
    })
    await loader.reload()
    assert.deepEqual(loader.getExtensions().errors, [])

    const created = await sdk.createAgentSession({
      cwd,
      agentDir,
      settingsManager,
      resourceLoader: loader,
      modelRuntime,
      model: faux.getModel('fast-fixture'),
      sessionManager: sdk.SessionManager.create(cwd, sessionsDir),
    })
    activeSession = created.session
    await activeSession.bindExtensions({
      mode: 'rpc',
      uiContext: {
        notify(text: string) {
          notices.push(text)
        },
        async select(_title: string, choices: string[]) {
          if (selectQueue.length > 0) {
            return selectQueue.shift()
          }
          return choices.find((choice) => choice.toLowerCase().startsWith('no'))
        },
        async input() {
          return undefined
        },
        setStatus() {},
        setWidget() {},
        setWorkingMessage() {},
      } as never,
    })
  }

  const closeSession = async () => {
    if (!activeSession) return
    try {
      await activeSession.extensionRunner.emit({
        type: 'session_shutdown',
        reason: 'quit',
      })
    } finally {
      activeSession.dispose()
      activeSession = undefined
    }
  }

  try {
    await openSession()
    await fn({
      root,
      cwd,
      agentDir,
      spillDir,
      get session() {
        if (!activeSession) throw new Error('session closed')
        return activeSession
      },
      faux,
      notices,
      setPermission,
      emitDecision: (payload) => emitPermissionDecision(payload),
      queueSelect: (...choices) => {
        selectQueue.push(...choices)
      },
      reloadSession: async () => {
        await closeSession()
        await openSession()
      },
    })
  } finally {
    await closeSession()
    globalThis.fetch = prevEnv.fetch
    if (prevEnv.PI_CODING_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = prevEnv.PI_CODING_AGENT_DIR
    if (prevEnv.MAHIRO_PI_FAST_CACHE_DIR === undefined) delete process.env.MAHIRO_PI_FAST_CACHE_DIR
    else process.env.MAHIRO_PI_FAST_CACHE_DIR = prevEnv.MAHIRO_PI_FAST_CACHE_DIR
    if (prevEnv.MAHIRO_PI_FAST_SNAPSHOT === undefined) delete process.env.MAHIRO_PI_FAST_SNAPSHOT
    else process.env.MAHIRO_PI_FAST_SNAPSHOT = prevEnv.MAHIRO_PI_FAST_SNAPSHOT
    rmSync(root, { recursive: true, force: true })
  }
}

describe('extensions/mahiro-fast SDK integration', () => {
  it('injects cache-stable SessionStart snapshot, supports /mh-fast commands, and suppresses worker prompts', async () => {
    await withSdkFixture({}, async (h) => {
      const capturedPrompts: string[] = []
      h.faux.setResponses([
        (ctx) => {
          capturedPrompts.push(ai.getCurrentSystemPrompt(ctx.messages))
          return ai.fauxAssistantMessage('Turn 1 ok')
        },
        (ctx) => {
          capturedPrompts.push(ai.getCurrentSystemPrompt(ctx.messages))
          return ai.fauxAssistantMessage('Turn 2 ok')
        },
        (ctx) => {
          capturedPrompts.push(ai.getCurrentSystemPrompt(ctx.messages))
          return ai.fauxAssistantMessage('Turn 3 ok')
        },
        (ctx) => {
          capturedPrompts.push(ai.getCurrentSystemPrompt(ctx.messages))
          return ai.fauxAssistantMessage('Turn 4 ok')
        },
      ])

      await h.session.prompt('First turn inspect')
      assert.ok(capturedPrompts[0]?.includes('[mahiro-fast snapshot]'))
      assert.doesNotMatch(capturedPrompts[0] ?? '', /\.env/)

      // Mutate workspace without /mh-fast refresh -> Turn 2 systemPrompt must remain byte-identical (cache-friendly)
      writeFileSync(join(h.cwd, 'src', 'new-file-after-start.ts'), 'export const later = true\n', 'utf8')
      await h.session.prompt('Second turn inspect')
      assert.equal(capturedPrompts[1], capturedPrompts[0])

      // /mh-fast status & snapshot & extra-arg rejection
      await h.session.prompt('/mh-fast status')
      assert.match(h.notices.at(-1) ?? '', /snapshot=on/)
      await h.session.prompt('/mh-fast snapshot')
      assert.match(h.notices.at(-1) ?? '', /\[mahiro-fast snapshot\]/)
      await h.session.prompt('/mh-fast status extra')
      assert.match(h.notices.at(-1) ?? '', /Usage: \/mh-fast/)

      // /mh-fast refresh rebuilds cached snapshot -> visible on Turn 3
      await h.session.prompt('/mh-fast refresh')
      await h.session.prompt('Third turn after refresh')
      assert.notEqual(capturedPrompts[2], capturedPrompts[1])
      assert.match(capturedPrompts[2] ?? '', /new-file-after-start\.ts/)

      // /mh-fast off deletes section on Turn 4, /mh-fast on restores it
      await h.session.prompt('/mh-fast off')
      await h.session.prompt('Fourth turn off')
      assert.doesNotMatch(capturedPrompts[3] ?? '', /\[mahiro-fast snapshot\]/)
      await h.session.prompt('/mh-fast on')

      // Check before_agent_start contract directly for byte bound and worker/forceSystemPrompt suppression
      const sections: Record<string, string> = { 'mahiro-fast-snapshot': 'stale' }
      const normalRes = await h.session.extensionRunner.emitBeforeAgentStart(
        { messageType: 'user', prompt: 'normal', images: [] },
        { cwd: h.cwd, customPrompt: '', contextFiles: [], sections },
      )
      const normalSnapshot = normalRes?.systemPromptOptions?.sections?.['mahiro-fast-snapshot']
      assert.ok(normalSnapshot)
      assert.ok(utf8ByteLength(normalSnapshot) <= 1_500)

      const forcedSections: Record<string, string> = { 'mahiro-fast-snapshot': 'stale' }
      const forcedRes = await h.session.extensionRunner.emitBeforeAgentStart(
        { messageType: 'user', prompt: 'forced', images: [] },
        {
          cwd: h.cwd,
          customPrompt: '',
          forceSystemPrompt: 'OVERRIDE',
          contextFiles: [],
          sections: forcedSections,
        },
      )
      assert.equal(forcedRes?.systemPromptOptions?.sections?.['mahiro-fast-snapshot'], undefined)

      const workerSections: Record<string, string> = { 'mahiro-fast-snapshot': 'stale' }
      const workerRes = await h.session.extensionRunner.emitBeforeAgentStart(
        {
          messageType: 'user',
          prompt: 'run worker task',
          images: [],
        },
        {
          cwd: h.cwd,
          customPrompt: '<active_agent name="managed-memory-writer">task</active_agent>',
          contextFiles: [],
          sections: workerSections,
        },
      )
      assert.equal(workerRes?.systemPromptOptions?.sections?.['mahiro-fast-snapshot'], undefined)
    })
  })

  it('honors mahiro-fast-no-snapshot flag and MAHIRO_PI_FAST_SNAPSHOT=off', async () => {
    await withSdkFixture({ noSnapshotFlag: true }, async (h) => {
      const sections: Record<string, string> = {}
      const res = await h.session.extensionRunner.emitBeforeAgentStart(
        { messageType: 'user', prompt: 'check flag', images: [] },
        { cwd: h.cwd, customPrompt: '', contextFiles: [], sections },
      )
      assert.equal(res?.systemPromptOptions?.sections?.['mahiro-fast-snapshot'], undefined)
    })

    await withSdkFixture({ envFastSnapshot: 'off' }, async (h) => {
      const sections: Record<string, string> = {}
      const res = await h.session.extensionRunner.emitBeforeAgentStart(
        { messageType: 'user', prompt: 'check env', images: [] },
        { cwd: h.cwd, customPrompt: '', contextFiles: [], sections },
      )
      assert.equal(res?.systemPromptOptions?.sections?.['mahiro-fast-snapshot'], undefined)
    })
  })

  it('enforces real PSS on direct and codemode mh_fast_* calls, turn approvals, and RPC input gating', async () => {
    await withSdkFixture({}, async (h) => {
      let messages: sdk.AgentSession['messages'] = []
      h.faux.setResponses([
        ai.fauxAssistantMessage(
          [
            ai.fauxToolCall('mh_fast_outline', { paths: ['src/sample.ts'] }),
            ai.fauxToolCall('mh_fast_slices', { slices: ['src/sample.ts:1-8'] }),
            ai.fauxToolCall('codemode', {
              code: [
                'const out = await tools.mh_fast_outline({ paths: ["src/sample.ts"] });',
                'const sl = await tools.mh_fast_slices({ slices: ["src/sample.ts:5-7"] });',
                'let envErr = "";',
                'try { await tools.mh_fast_outline({ paths: [".env"] }); } catch (e) { envErr = String(e); }',
                'let symErr = "";',
                'try { await tools.mh_fast_slices({ slices: ["src/link-outside.ts:1-3"] }); } catch (e) { symErr = String(e); }',
                'text(JSON.stringify({ out, sl, envErr, symErr }));',
              ].join('\n'),
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        (ctx) => {
          messages = ctx.messages
          return ai.fauxAssistantMessage('Direct + codemode done')
        },
      ])

      await h.session.prompt('Exercise direct and codemode fast tools')
      const recent = messages.filter((m) => m.role === 'toolResult').slice(-3)
      const directOutline = recent.find((m) => m.toolName === 'mh_fast_outline')
      const directSlices = recent.find((m) => m.toolName === 'mh_fast_slices')
      const codemodeRes = recent.find((m) => m.toolName === 'codemode')
      assert.ok(directOutline && !directOutline.isError)
      assert.ok(directSlices && !directSlices.isError)
      assert.ok(codemodeRes && !codemodeRes.isError)
      assert.match(JSON.stringify(directOutline.content), /greetSample/)
      assert.match(JSON.stringify(directSlices.content), /5\| export function greetSample/)
      const codemodeText = JSON.stringify(codemodeRes.content)
      assert.match(codemodeText, /greetSample/)
      assert.match(codemodeText, /secret|Secret/i)
      assert.match(codemodeText, /outside|escape|Denied|cannot/i)

      // Sub-case 1: Real PSS deny + ask -> "No" must fail closed on both direct and codemode calls
      h.setPermission({
        '*': 'deny',
        read: 'allow',
        codemode: 'allow',
        mh_fast_outline: 'deny',
        mh_fast_slices: 'ask',
        path_read: { '*': 'allow', [join(h.cwd, 'src', 'blocked.ts')]: 'deny' },
      })
      h.queueSelect('No', 'No')

      let blockedMessages: sdk.AgentSession['messages'] = []
      h.faux.setResponses([
        ai.fauxAssistantMessage(
          [
            ai.fauxToolCall('mh_fast_outline', { paths: ['src/sample.ts'] }),
            ai.fauxToolCall('mh_fast_slices', { slices: ['src/sample.ts:1-4'] }),
            ai.fauxToolCall('codemode', {
              code: [
                'let outBlocked = "";',
                'try { await tools.mh_fast_outline({ paths: ["src/sample.ts"] }); } catch (e) { outBlocked = String(e); }',
                'let askBlocked = "";',
                'try { await tools.mh_fast_slices({ slices: ["src/sample.ts:1-4"] }); } catch (e) { askBlocked = String(e); }',
                'text(JSON.stringify({ outBlocked, askBlocked }));',
              ].join('\n'),
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        (ctx) => {
          blockedMessages = ctx.messages
          return ai.fauxAssistantMessage('Blocked ok')
        },
      ])
      await h.session.prompt('Check fail-closed deny and ask with No response')
      const blockedRecent = blockedMessages.filter((m) => m.role === 'toolResult').slice(-3)
      assert.equal(blockedRecent.find((m) => m.toolName === 'mh_fast_outline')?.isError, true)
      assert.equal(blockedRecent.find((m) => m.toolName === 'mh_fast_slices')?.isError, true)
      const nestedBlockedText = JSON.stringify(blockedRecent.find((m) => m.toolName === 'codemode')?.content)
      assert.match(nestedBlockedText, /does not exist|not a function|denied/i)
      assert.match(nestedBlockedText, /denied|approval|rejected|No/i)

      // Sub-case 2: Real PSS ask -> "Yes" bridge approves once in this turn, then next turn re-prompts and rejects on "No"
      h.queueSelect('Yes')
      let pssYesMessages: sdk.AgentSession['messages'] = []
      h.faux.setResponses([
        ai.fauxAssistantMessage(
          [
            ai.fauxToolCall('codemode', {
              code: [
                'const first = await tools.mh_fast_slices({ slices: ["src/sample.ts:1-3"] });',
                'text(typeof first === "string" ? first : JSON.stringify(first));',
              ].join('\n'),
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        (ctx) => {
          pssYesMessages = ctx.messages
          return ai.fauxAssistantMessage('PSS Yes ok')
        },
      ])
      await h.session.prompt('Check real PSS ask Yes approval inside codemode')
      const pssYesRes = pssYesMessages.filter((m) => m.role === 'toolResult').at(-1)
      assert.ok(pssYesRes && !pssYesRes.isError)
      assert.match(JSON.stringify(pssYesRes.content), /ISampleConfig/)

      h.queueSelect('No')
      let pssResetMessages: sdk.AgentSession['messages'] = []
      h.faux.setResponses([
        ai.fauxAssistantMessage(
          [
            ai.fauxToolCall('codemode', {
              code: [
                'let afterResetErr = "";',
                'try { await tools.mh_fast_slices({ slices: ["src/sample.ts:1-3"] }); } catch (e) { afterResetErr = String(e); }',
                'text(afterResetErr);',
              ].join('\n'),
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        (ctx) => {
          pssResetMessages = ctx.messages
          return ai.fauxAssistantMessage('PSS next turn blocked ok')
        },
      ])
      await h.session.prompt('Check next turn re-prompts and blocks on No')
      const pssResetRes = pssResetMessages.filter((m) => m.role === 'toolResult').at(-1)
      assert.ok(pssResetRes && !pssResetRes.isError)
      assert.match(JSON.stringify(pssResetRes.content), /denied|approval|rejected|No/i)

      // Sub-case 3: path_read ask inside codemode -> mh_fast_slices tests forwarded ignore, live allow, and turn_end reset
      const askOnlyPath = join(h.cwd, 'src', 'ask-only.ts')
      writeFileSync(askOnlyPath, 'export const askOnlySecret = "ASK_ONLY_OK"\n', 'utf8')
      h.setPermission({
        '*': 'deny',
        read: 'allow',
        codemode: 'allow',
        mh_fast_outline: 'allow',
        mh_fast_slices: 'allow',
        path_read: {
          '*': 'allow',
          [join(h.cwd, 'src', 'blocked.ts')]: 'deny',
          [askOnlyPath]: 'ask',
        },
      })

      let forwardedMessages: sdk.AgentSession['messages'] = []
      h.faux.setResponses([
        ai.fauxAssistantMessage(
          [
            ai.fauxToolCall('codemode', {
              code: [
                'let forwardedErr = "";',
                'try { await tools.mh_fast_slices({ slices: ["src/ask-only.ts:1-2"] }); } catch (e) { forwardedErr = String(e); }',
                'text(forwardedErr);',
              ].join('\n'),
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        (ctx) => {
          forwardedMessages = ctx.messages
          return ai.fauxAssistantMessage('Forwarded rejected ok')
        },
      ])
      h.emitDecision({
        surface: 'path_read',
        value: askOnlyPath,
        result: 'allow',
        forwarding: { target: 'child' },
      })
      await h.session.prompt('Check forwarded path_read decision does not authorize')
      const forwardedCodeRes = forwardedMessages.filter((m) => m.role === 'toolResult').at(-1)
      assert.ok(forwardedCodeRes && !forwardedCodeRes.isError)
      assert.match(JSON.stringify(forwardedCodeRes.content), /approval|ask/i)

      let askAllowedMessages: sdk.AgentSession['messages'] = []
      h.faux.setResponses([
        ai.fauxAssistantMessage(
          [
            ai.fauxToolCall('codemode', {
              code: [
                'const first = await tools.mh_fast_slices({ slices: ["src/ask-only.ts:1-2"] });',
                'text(typeof first === "string" ? first : JSON.stringify(first));',
              ].join('\n'),
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        (ctx) => {
          askAllowedMessages = ctx.messages
          return ai.fauxAssistantMessage('Turn allowed ok')
        },
      ])
      h.emitDecision({ surface: 'path_read', value: askOnlyPath, result: 'allow' })
      await h.session.prompt('Check live turn path_read allow authorizes slices')
      const askCodeRes = askAllowedMessages.filter((m) => m.role === 'toolResult').at(-1)
      assert.ok(askCodeRes && !askCodeRes.isError)
      assert.match(JSON.stringify(askCodeRes.content), /ASK_ONLY_OK/)

      let postTurnMessages: sdk.AgentSession['messages'] = []
      h.faux.setResponses([
        ai.fauxAssistantMessage(
          [
            ai.fauxToolCall('codemode', {
              code: [
                'let postTurnErr = "";',
                'try { await tools.mh_fast_slices({ slices: ["src/ask-only.ts:1-2"] }); } catch (e) { postTurnErr = String(e); }',
                'text(postTurnErr);',
              ].join('\n'),
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        (ctx) => {
          postTurnMessages = ctx.messages
          return ai.fauxAssistantMessage('Post turn reset ok')
        },
      ])
      await h.session.prompt('Check turn_end cleared path_read turn approval')
      const postTurnCodeRes = postTurnMessages.filter((m) => m.role === 'toolResult').at(-1)
      assert.ok(postTurnCodeRes && !postTurnCodeRes.isError)
      assert.match(JSON.stringify(postTurnCodeRes.content), /approval|ask/i)
    })

    // Direct input-handler RPC vs non-RPC gating verification
    let inputHandler: ((event: unknown, ctx: unknown) => Promise<{ action: string }>) | undefined
    const registeredCommands: string[] = []
    const notices: string[] = []
    const spyPi = {
      registerFlag() {},
      getFlag() {
        return false
      },
      registerCommand(name: string) {
        registeredCommands.push(name)
      },
      registerTool() {},
      events: { on() {}, off() {}, emit() {} },
      on(event: string, fn: (e: unknown, c: unknown) => Promise<{ action: string }>) {
        if (event === 'input') {
          inputHandler = fn
        }
      },
    } as unknown as ExtensionAPI

    registerFast(spyPi)
    assert.ok(registeredCommands.includes('mh-fast'))
    assert.ok(inputHandler)

    const fakeCtx = (mode: string) => ({
      mode,
      cwd: process.cwd(),
      hasUI: true,
      ui: { notify: (msg: string) => notices.push(msg) },
      sessionManager: { getSessionId: () => 'spy-sid' },
    })

    // Non-rpc mode or non-rpc source or images -> must continue untouched
    assert.deepEqual(
      await inputHandler({ text: '/mh-fast status', source: 'rpc', images: [] }, fakeCtx('interactive')),
      { action: 'continue' },
    )
    assert.deepEqual(
      await inputHandler({ text: '/mh-fast status', source: 'interactive', images: [] }, fakeCtx('rpc')),
      { action: 'continue' },
    )
    assert.deepEqual(
      await inputHandler(
        { text: '/mh-fast status', source: 'rpc', images: [{ type: 'image' }] },
        fakeCtx('rpc'),
      ),
      { action: 'continue' },
    )
    assert.deepEqual(
      await inputHandler({ text: '/mh-fast status', source: 'rpc', images: [] }, fakeCtx('rpc')),
      { action: 'handled' },
    )
    assert.match(notices.at(-1) ?? '', /snapshot=/)
  })

  it('exercises Phase 2 mh_fast_apply_edits and mh_fast_run_checks direct, codemode, and fail-closed PSS enforcement', async () => {
    await withSdkFixture({}, async (h) => {
      const { spawnSync } = await import('node:child_process')
      const { readFileSync } = await import('node:fs')
      const { join } = await import('node:path')

      const gitInit = spawnSync('git', ['init', '-q'], { cwd: h.cwd, encoding: 'utf8', timeout: 15_000 })
      assert.equal(gitInit.status, 0, gitInit.stderr)

      h.setPermission({
        '*': 'deny',
        read: 'allow',
        codemode: 'allow',
        mh_fast_outline: 'allow',
        mh_fast_slices: 'allow',
        mh_fast_apply_edits: 'allow',
        mh_fast_run_checks: 'allow',
        path_read: 'allow',
        path_write: 'allow',
        bash: { 'node *': 'allow' },
      })

      await h.session.prompt('/mh-fast status')
      const statusNotice = h.notices.at(-1) ?? ''
      assert.match(statusNotice, /mh_fast_outline/)
      assert.match(statusNotice, /mh_fast_slices/)
      assert.match(statusNotice, /mh_fast_apply_edits/)
      assert.match(statusNotice, /mh_fast_run_checks/)

      const samplePath = join(h.cwd, 'src', 'sample.ts')
      const originalSample = readFileSync(samplePath, 'utf8')
      const firstLine = originalSample.split('\n')[0] ?? originalSample

      let captureMessages: sdk.AgentSession['messages'] = []
      h.faux.setResponses([
        ai.fauxAssistantMessage(
          [
            ai.fauxToolCall('mh_fast_apply_edits', {
              edits: [
                {
                  path: 'src/sample.ts',
                  oldText: firstLine,
                  newText: `${firstLine} // phase2-direct`,
                },
              ],
            }),
            ai.fauxToolCall('mh_fast_apply_edits', {
              edits: [{ path: '.env', oldText: 'SECRET_TOKEN', newText: 'HACK' }],
            }),
            ai.fauxToolCall('mh_fast_apply_edits', {
              edits: [{ path: '.git/config', oldText: '[core]', newText: '[evil]' }],
            }),
            ai.fauxToolCall('mh_fast_apply_edits', {
              edits: [{ path: 'src/link-outside.ts', oldText: 'OUTSIDE_SECRET', newText: 'HACK' }],
            }),
            ai.fauxToolCall('mh_fast_run_checks', {
              checks: [{ name: 'node-ok', command: 'node -e \'console.log("phase2-ok")\'' }],
            }),
            ai.fauxToolCall('mh_fast_run_checks', {
              checks: [{ name: 'bad-chain', command: 'node -v && echo injected' }],
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        (ctx) => {
          captureMessages = ctx.messages
          return ai.fauxAssistantMessage(
            [
              ai.fauxToolCall('codemode', {
                code: [
                  'const editRes = await tools.mh_fast_apply_edits({',
                  '  edits: [{ path: "src/sample.ts", oldText: "// phase2-direct", newText: "// phase2-codemode" }],',
                  '});',
                  'const checkRes = await tools.mh_fast_run_checks({',
                  '  checks: [{ name: "cm-node", command: "node -e \'console.log(\\"cm-phase2-ok\\")\'" }],',
                  '});',
                  'text((typeof editRes === "string" ? editRes : JSON.stringify(editRes)) + "\\n" + (typeof checkRes === "string" ? checkRes : JSON.stringify(checkRes)));',
                ].join('\n'),
              }),
            ],
            { stopReason: 'toolUse' },
          )
        },
        (ctx) => {
          captureMessages = ctx.messages
          return ai.fauxAssistantMessage('Phase 2 direct and codemode complete.')
        },
      ])

      await h.session.prompt('Run phase 2 direct and codemode tools')

      const toolResults = captureMessages.filter((m) => m.role === 'toolResult')
      const updatedSample = readFileSync(samplePath, 'utf8')
      assert.match(updatedSample, /\/\/ phase2-codemode/)

      const joinedErrors = toolResults
        .filter((m) => m.isError)
        .map((m) => JSON.stringify(m.content))
        .join('\n')
      assert.match(joinedErrors, /Blocked secret path/)
      assert.match(joinedErrors, /Blocked protected \.git path/)
      assert.match(joinedErrors, /Refusing to edit symlink/)
      assert.match(joinedErrors, /shell metacharacter|Refusing/i)

      const codemodeOut = toolResults.at(-1)
      assert.ok(codemodeOut && !codemodeOut.isError)
      assert.match(JSON.stringify(codemodeOut.content), /cm-phase2-ok/)

      h.setPermission({
        '*': 'deny',
        read: 'allow',
        codemode: 'allow',
        mh_fast_apply_edits: 'deny',
        mh_fast_run_checks: 'allow',
        path_read: 'allow',
        path_write: 'allow',
        bash: { '*': 'ask' },
      })

      h.queueSelect('Yes')
      h.emitDecision({
        surface: 'bash',
        value: 'node -e \'console.log("should-not-run")\'',
        result: 'allow',
      })

      let blockedMessages: sdk.AgentSession['messages'] = []
      h.faux.setResponses([
        ai.fauxAssistantMessage(
          [
            ai.fauxToolCall('mh_fast_apply_edits', {
              edits: [
                {
                  path: 'src/sample.ts',
                  oldText: '// phase2-codemode',
                  newText: '// should-never-apply',
                },
              ],
            }),
            ai.fauxToolCall('mh_fast_run_checks', {
              checks: [{ name: 'bash-ask', command: 'node -e \'console.log("should-not-run")\'' }],
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        (ctx) => {
          blockedMessages = ctx.messages
          return ai.fauxAssistantMessage('Blocked as expected.')
        },
      ])

      await h.session.prompt('Verify fail-closed Phase 2 permissions')

      const sampleAfterDeny = readFileSync(samplePath, 'utf8')
      assert.equal(sampleAfterDeny.includes('should-never-apply'), false)

      const blockedErrors = blockedMessages.filter((m) => m.role === 'toolResult').slice(-2)
      assert.equal(blockedErrors.length, 2)
      assert.equal(blockedErrors[0]?.isError, true)
      assert.equal(blockedErrors[1]?.isError, true)
      const blockedText = blockedErrors.map((m) => JSON.stringify(m.content)).join('\n')
      assert.match(blockedText, /Tool mh_fast_apply_edits not found|denied by PSS permission policy/)
      assert.match(blockedText, /PSS bash ask/)
    })
  })
})
