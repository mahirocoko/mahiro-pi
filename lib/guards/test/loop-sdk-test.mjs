import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { once } from 'node:events'
import test from 'node:test'
import * as ai from '@earendil-works/pi-ai'
import * as sdk from '@earendil-works/pi-coding-agent'

const primary = path.resolve(import.meta.dirname, '../../..')
const provider = 'loop-offline'
const fixtureKey = 'SYNTHETIC_FIXTURE_ONLY'
const arm = '/mh-loop --check "node check.mjs"'
const loopInstructions = /<mahiro-loop>|mh_loop_stop|Continue the same objective|Address the failure/
const checkSource = `
import fs from 'node:fs'
const n = fs.readFileSync('runs.log', 'utf8').trim().split('\\n').filter(Boolean).length + 1
const target = fs.readFileSync('target.txt', 'utf8').trim()
fs.appendFileSync('runs.log', process.pid + '\\n')
if (target.startsWith('held-')) {
  while (fs.readFileSync('target.txt', 'utf8').trim() === target) {
    await new Promise((done) => setTimeout(done, 10))
  }
}
switch (target.replace(/^held-/, '')) {
  case 'pass': console.log('CHECK_OK'); break
  case 'slow': await new Promise((done) => setTimeout(done, 25_000)); break
  case 'distinct': console.log('AssertionError at example.ts:' + n + ':7'); process.exitCode = 1; break
  default:
    console.log('2026-07-05T12:10:0' + n + '.012Z 01:02:0' + n + ' ' + n + 'ms duration_ms ' + n + '.2 /tmp/job-' + n + '/out AssertionError at example.ts:42:7')
    process.exitCode = 1
}
`

function textOf(message) {
  return typeof message?.content === 'string'
    ? message.content
    : message?.content?.map((part) => part.text ?? '').join('')
}

test('Phase 1 trial on disposable native SDK sessions', { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(path.dirname(primary), 'loop-sdk-'))
  const pss = fs.realpathSync(path.join(primary, 'node_modules/@gotgenes/pi-permission-system'))
  const subagents = fs.realpathSync(path.join(primary, 'node_modules/@gotgenes/pi-subagents'))
  let network = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    network++
    throw Error('Offline fixture: no network')
  }
  const sessions = []
  const errors = []
  const symbols = []
  try {
    const faux = ai.fauxProvider({ provider, models: [{ id: 'loop' }] })
    const credentials = new ai.InMemoryCredentialStore()
    await credentials.modify(provider, async () => ({ type: 'api_key', key: fixtureKey }))
    const modelRuntime = await sdk.ModelRuntime.create({
      credentials,
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    })
    modelRuntime.registerNativeProvider(faux.provider)

    const create = async (
      name,
      {
        mode = 'rpc',
        tool = 'allow',
        bash = 'allow',
        parentSession,
        forced = false,
        onInput,
        onAfterInput,
        onAfterBeforeSettle,
        onAgentStart,
      } = {},
    ) => {
      const cwd = path.join(root, name, 'project')
      const agentDir = path.join(root, name, 'agent')
      process.env.PI_CODING_AGENT_DIR = agentDir
      const permissionDir = path.join(agentDir, 'extensions/pi-permission-system')
      fs.mkdirSync(cwd, { recursive: true })
      fs.mkdirSync(permissionDir, { recursive: true })
      fs.writeFileSync(
        path.join(agentDir, 'settings.json'),
        JSON.stringify({
          packages: [
            // Exclude unrelated session-step guidance so the forced fixture has an exact baseline.
            { source: primary, extensions: ['-extensions/mahiro-native-utilities.ts'] },
            pss,
            subagents,
          ],
          cacheWarming: 'off',
          retry: { enabled: false },
          compaction: { enabled: false },
        }),
      )
      fs.writeFileSync(
        path.join(agentDir, 'subagents.json'),
        JSON.stringify({ excludedExtensionPackages: [subagents] }),
      )
      const target = (value) => fs.writeFileSync(path.join(cwd, 'target.txt'), value)
      const runs = path.join(cwd, 'runs.log')
      fs.writeFileSync(path.join(cwd, 'check.mjs'), checkSource)
      fs.writeFileSync(runs, '')
      target('fail')
      const policy = ({ tool: toolState = tool, bash: bashState = bash } = {}) => {
        fs.writeFileSync(
          path.join(permissionDir, 'config.json'),
          JSON.stringify({
            authorizerChain: [],
            yoloMode: false,
            permission: {
              '*': 'allow',
              mh_fast_run_checks: toolState,
              bash: { 'node check.mjs': bashState },
            },
          }),
        )
      }
      policy()
      const lane = {
        requests: [],
        notices: [],
        statuses: new Map(),
        timeline: [],
        boundary: 0,
        settledAborted: undefined,
      }
      const observer = path.join(root, name, 'observer.ts')
      const symbol = Symbol.for(`loop-sdk:${root}:${name}`)
      symbols.push(symbol)
      globalThis[symbol] = (pi) => {
        if (onInput) pi.on('input', onInput)
        if (onAgentStart) pi.on('agent_start', onAgentStart)
        pi.on('before_agent_start', (event) => {
          if (forced) event.systemPromptOptions.forceSystemPrompt = 'SYNTHETIC_FORCED_BASE'
        })
        pi.on('agent_before_settle', (event) => {
          lane.timeline.push('boundary')
          return {
            entries: [
              ...event.entries,
              { type: 'custom', customType: 'fixture-earlier-handler', data: ++lane.boundary },
            ],
          }
        })
        pi.on('agent_settled', (event) => {
          lane.settledAborted = event.aborted
          lane.timeline.push('settled')
        })
      }
      fs.writeFileSync(
        observer,
        `export default pi => globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(symbol))})](pi)\n`,
      )
      const additionalExtensionPaths = [observer, path.join(primary, 'extensions/mahiro-loop.ts')]
      if (onAfterInput || onAfterBeforeSettle) {
        const afterObserver = path.join(root, name, 'after-observer.ts')
        const afterSymbol = Symbol.for(`loop-sdk:${root}:${name}:after`)
        symbols.push(afterSymbol)
        globalThis[afterSymbol] = (pi) => {
          if (onAfterInput) pi.on('input', onAfterInput)
          if (onAfterBeforeSettle) pi.on('agent_before_settle', onAfterBeforeSettle)
        }
        fs.writeFileSync(
          afterObserver,
          `export default pi => globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(afterSymbol))})](pi)\n`,
        )
        additionalExtensionPaths.push(afterObserver)
      }
      const settingsManager = sdk.SettingsManager.create(cwd, agentDir)
      const resourceLoader = new sdk.DefaultResourceLoader({
        cwd,
        agentDir,
        settingsManager,
        noSkills: true,
        noThemes: true,
        noPromptTemplates: true,
        noContextFiles: true,
        disabledBuiltinExtensions: ['mcp'],
        additionalExtensionPaths,
      })
      await resourceLoader.reload()
      assert.deepEqual(resourceLoader.getExtensions().errors, [])
      const sessionManager = sdk.SessionManager.create(cwd, path.join(root, name, 'sessions'), {
        parentSession,
      })
      const { session } = await sdk.createAgentSession({
        cwd,
        agentDir,
        settingsManager,
        resourceLoader,
        modelRuntime,
        model: faux.getModel('loop'),
        sessionManager,
      })
      sessions.push(session)
      await session.bindExtensions({
        mode,
        onError: (error) => errors.push(error),
        uiContext: {
          notify(text) {
            lane.notices.push(text)
          },
          setStatus(key, value) {
            lane.statuses.set(key, value)
          },
          setWidget() {},
          setWorkingMessage() {},
          setFooter() {},
          setHeader() {},
          getTheme() {},
        },
      })
      const respond = (response = () => ai.fauxAssistantMessage('Synthetic answer.')) => {
        faux.setResponses(
          Array.from({ length: 20 }, () => (ctx) => {
            const request = {
              system: ai.getCurrentSystemPrompt(ctx.messages),
              messages: ctx.messages,
              lastUser: textOf(ctx.messages.findLast(({ role }) => role === 'user')),
            }
            lane.requests.push(request)
            lane.timeline.push('request')
            return response(request, lane.requests.length)
          }),
        )
      }
      respond()
      const submit = async (text, { rpcInput = false } = {}) => {
        let disposition
        await session.prompt(text, {
          source: mode === 'rpc' ? 'rpc' : 'interactive',
          expandPromptTemplates: !rpcInput,
          preflightResult: (value) => (disposition = value),
        })
        return disposition
      }
      const entries = (type) => sessionManager.getBranch().filter((entry) => entry.customType === type)
      const last = () => entries('mahiro-loop-state').at(-1)?.data
      const status = () => lane.statuses.get('mahiro-loop')
      return {
        lane,
        session,
        sessionManager,
        target,
        policy,
        runs,
        respond,
        submit,
        entries,
        last,
        status,
        pids: () => fs.readFileSync(runs, 'utf8').trim().split('\n').filter(Boolean).map(Number),
        notice: () => lane.notices.at(-1),
      }
    }

    await t.test(
      'registered command arms; earlier boundary entries survive fail → edit → pass before settle',
      async () => {
        const run = await create('fix', { mode: 'tui', forced: true })
        run.respond((_request, n) =>
          n === 2
            ? ai.fauxAssistantMessage(
                ai.fauxToolCall('edit', {
                  path: 'target.txt',
                  edits: [{ oldText: 'fail', newText: 'pass' }],
                }),
              )
            : ai.fauxAssistantMessage('Synthetic answer.'),
        )
        assert.equal(await run.submit(arm), 'handled')
        assert.equal(run.status(), 'Loop armed')
        assert.equal(run.lane.requests.length, 0)
        await run.submit('Fix the fixture check.')
        assert.deepEqual(run.lane.timeline, [
          'request',
          'boundary',
          'request',
          'request',
          'boundary',
          'settled',
        ])
        for (const [index, iteration] of [1, 2, 2].entries()) {
          const { system, messages } = run.lane.requests[index]
          assert.equal(system, 'SYNTHETIC_FORCED_BASE')
          assert.match(
            messages.map(textOf).join('\n'),
            new RegExp(`<mahiro-loop>\\nBounded loop ${iteration}/5`),
          )
        }
        assert.match(
          run.lane.requests[1].messages.map(textOf).join('\n'),
          /Verification failed.*iteration 2\/5/,
        )
        assert.equal(run.pids().length, 2)
        assert.deepEqual(
          run.entries('fixture-earlier-handler').map(({ data }) => data),
          [1, 2],
        )
        assert.equal(run.entries('mahiro-loop-feedback').length, 1)
        assert.equal(run.last().stopReason, 'verified_pass')
        assert.equal(run.last().iteration, 2)
        assert.equal(run.status(), undefined)
        await run.submit('Ordinary turn with no loop.')
        const ordinary = run.lane.requests.at(-1)
        assert.equal(ordinary.system, 'SYNTHETIC_FORCED_BASE')
        assert.doesNotMatch(ordinary.messages.map(textOf).join('\n'), loopInstructions)
        assert.equal(run.pids().length, 2)
        assert.equal(await run.submit('/mh-loop status'), 'handled')
        assert.equal(run.notice(), 'Loop inactive.')

        const inlineSettled = new Promise((resolve) => {
          const unsubscribe = run.session.subscribe(({ type }) => {
            if (type !== 'agent_settled') return
            unsubscribe()
            resolve()
          })
        })
        assert.equal(await run.submit(`${arm} -- Registered command inline objective.`), 'handled')
        await inlineSettled
        assert.equal(run.lane.requests.at(-1).lastUser, 'Registered command inline objective.')
        assert.equal(run.last().stopReason, 'verified_pass')
      },
    )

    await t.test('noisy repeated failure stops and distinct failure hits the iteration cap', async () => {
      const repeat = await create('repeat')
      await repeat.submit(arm)
      await repeat.submit('Synthetic repeat.')
      assert.equal(repeat.lane.requests.length, 2)
      assert.equal(repeat.pids().length, 2)
      assert.equal(repeat.last().consecutiveSameFailure, 2)
      assert.equal(repeat.last().stopReason, 'same_failure_limit')
      assert.equal(repeat.entries('mahiro-loop-feedback').length, 1)
      await repeat.submit('Ordinary turn after failure.')
      const ordinary = repeat.lane.requests.at(-1)
      assert.equal(ordinary.lastUser, 'Ordinary turn after failure.')
      assert.doesNotMatch(ordinary.system, loopInstructions)
      assert.doesNotMatch(ordinary.messages.map(textOf).join('\n'), loopInstructions)
      assert.equal(repeat.pids().length, 2)

      const capped = await create('cap')
      capped.target('distinct')
      await capped.submit(`${arm} --max-iters 2`)
      await capped.submit('Synthetic distinct failures.')
      assert.equal(capped.lane.requests.length, 2)
      assert.equal(capped.pids().length, 2)
      assert.equal(capped.last().stopReason, 'max_iterations')
      assert.equal(capped.last().consecutiveSameFailure, 1)
    })

    await t.test('model stop records a human gate before any check can run', async () => {
      const run = await create('model-stop')
      run.respond(() =>
        ai.fauxAssistantMessage(
          ai.fauxToolCall('mh_loop_stop', { reason: 'human_gate', summary: 'Needs owner decision.' }),
        ),
      )
      await run.submit(arm)
      await run.submit('Find the human gate.')
      assert.equal(run.lane.requests.length, 1)
      assert.equal(run.pids().length, 0)
      assert.equal(run.last().stopReason, 'model_blocked')
      assert.match(run.notice(), /human_gate: Needs owner decision\./)
    })

    await t.test(
      'PSS tool and command ask/deny refuse arming; a live policy change prevents verification',
      async () => {
        for (const surface of ['tool', 'bash']) {
          for (const state of ['ask', 'deny']) {
            const run = await create(`${surface}-${state}`, { [surface]: state })
            assert.equal(await run.submit(`${arm} -- Must not run.`), 'handled')
            assert.match(run.notice(), /Loop not armed/)
            assert.equal(run.status(), undefined)
            assert.equal(run.lane.requests.length, 0)
            assert.equal(run.pids().length, 0)
          }
        }
        const run = await create('policy-change')
        await run.submit(arm)
        run.respond(() => {
          run.policy({ bash: 'deny' })
          return ai.fauxAssistantMessage('The fixture changed policy during the turn.')
        })
        await run.submit('Run only if the check is still permitted.')
        assert.equal(run.last().stopReason, 'verify_denied')
        assert.match(run.notice(), /PSS bash deny/)
        assert.equal(run.lane.requests.length, 1)
        assert.equal(run.pids().length, 0)
      },
    )

    await t.test(
      'RPC input handler arms, transforms an inline objective, reports status and disarms',
      async () => {
        const run = await create('rpc')
        const input = (text) => run.submit(text, { rpcInput: true })
        assert.equal(await input(`  ${arm}\n`), 'handled')
        assert.equal(await input('/mh-loop status'), 'handled')
        assert.match(run.notice(), /^Loop armed/)
        assert.equal(await input('/mh-loop stop'), 'handled')
        assert.equal(run.last().stopReason, 'user_stopped')
        assert.equal(run.status(), undefined)
        assert.equal(run.lane.requests.length, 0)
        run.target('pass')
        assert.equal(await input(`${arm} -- Raw objective\nKeep the extra line.`), 'started')
        assert.equal(run.lane.requests.length, 1)
        assert.equal(run.lane.requests[0].lastUser, 'Raw objective\nKeep the extra line.')
        assert.doesNotMatch(run.lane.requests[0].system, /<mahiro-loop>/)
        assert.match(run.lane.requests[0].messages.map(textOf).join('\n'), /<mahiro-loop>\nBounded loop 1\/5/)
        assert.equal(run.last().stopReason, 'verified_pass')
        assert.equal(await input('/mh-loop status'), 'handled')
        assert.match(run.notice(), /verified_pass/)
        await input('Normal RPC prompt.')
        const ordinary = run.lane.requests.at(-1)
        assert.doesNotMatch(ordinary.system, /<mahiro-loop>/)
        assert.doesNotMatch(ordinary.messages.map(textOf).join('\n'), /<mahiro-loop>/)
        assert.equal(run.pids().length, 1)
      },
    )

    await t.test('stop during verification drains the child and prevents re-arming until idle', async () => {
      const run = await create('stop-verification')
      run.target('slow')
      await run.submit(arm)
      const watcher = fs.watch(run.runs)
      const started = once(watcher, 'change', { signal: AbortSignal.timeout(4_000) })
      const prompt = run.submit('Wait for the verification child.')
      try {
        await started
        assert.equal(run.status(), 'Loop 1/5 · verify')
        assert.equal(await run.submit(`${arm} -- Do not start a second run.`), 'handled')
        assert.match(run.notice(), /busy/)
      } finally {
        watcher.close()
        await run.submit('/mh-loop stop', { rpcInput: true })
        await prompt
      }
      const [pid] = run.pids()
      assert.ok(pid)
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
      assert.equal(run.last().stopReason, 'user_stopped')
      assert.equal(run.status(), undefined)
      assert.equal(run.lane.requests.length, 1)
    })

    for (const forced of [false, true]) {
      const promptKind = forced ? 'forced' : 'structured'
      await t.test(
        `queued follow-up receives no active guidance with a ${promptKind} system prompt`,
        async () => {
          const run = await create(`queued-follow-up-${promptKind}`, { forced })
          run.target('held-fail')
          await run.submit(arm)
          const watcher = fs.watch(run.runs)
          const started = once(watcher, 'change', { signal: AbortSignal.timeout(4_000) })
          const prompt = run.submit('Hold the verification check.')
          try {
            await started
            assert.equal(run.status(), 'Loop 1/5 · verify')
            await run.session.followUp('Queued unrelated follow-up.')
          } finally {
            watcher.close()
            run.target('fail')
            await prompt
          }
          const { requests } = run.lane
          assert.equal(requests.length, 2)
          assert.equal(run.pids().length, 1)
          assert.equal(run.entries('mahiro-loop-feedback').length, 0)
          assert.equal(requests[1].lastUser, 'Queued unrelated follow-up.')
          assert.doesNotMatch(requests[1].system, loopInstructions)
          if (forced) assert.equal(requests[1].system, 'SYNTHETIC_FORCED_BASE')
          assert.doesNotMatch(requests[1].messages.map(textOf).join('\n'), loopInstructions)
          assert.equal(run.last().stopReason, 'user_stopped')
          assert.equal(run.last().iteration, 1)
          assert.equal(run.status(), undefined)
          assert.match(run.notice(), /Pending user message queued/)
        },
      )

      await t.test(
        `streaming-queued follow-up stops the ${promptKind} loop before its next request`,
        async () => {
          const run = await create(`streaming-follow-up-${promptKind}`, { forced })
          run.target('pass')
          await run.submit(arm)
          const followUp = 'Unrelated follow-up queued while streaming.'
          let queued
          const unsubscribe = run.session.subscribe((event) => {
            if (event.type !== 'message_update' || event.assistantMessageEvent.type !== 'text_delta') return
            unsubscribe()
            queued = run.session.followUp(followUp)
          })
          try {
            await run.submit('Stream the first loop iteration.')
            assert.ok(queued, 'The first response streamed a text delta.')
            assert.equal(await queued, 'queued')
          } finally {
            unsubscribe()
          }
          const { requests, timeline } = run.lane
          assert.deepEqual(timeline, ['request', 'request', 'boundary', 'settled'])
          assert.equal(requests.length, 2)
          assert.match(requests[0].messages.map(textOf).join('\n'), /<mahiro-loop>\nBounded loop 1\/5/)
          assert.equal(requests[1].lastUser, followUp)
          assert.doesNotMatch(requests[1].system, loopInstructions)
          if (forced) assert.equal(requests[1].system, 'SYNTHETIC_FORCED_BASE')
          assert.doesNotMatch(requests[1].messages.map(textOf).join('\n'), loopInstructions)
          assert.equal(run.pids().length, 0)
          assert.equal(run.entries('mahiro-loop-state').length, 1)
          assert.equal(run.last().stopReason, 'user_stopped')
          assert.equal(run.last().iteration, 1)
          assert.equal(run.status(), undefined)
          assert.match(run.notice(), /Pending user message queued/)
        },
      )
    }

    await t.test(
      'checkpoint write failure on streaming-queued follow-up still stops loop without verification',
      async () => {
        const run = await create('streaming-follow-up-checkpoint-fail')
        run.target('pass')
        await run.submit(arm)
        const originalAppendCustomEntry = run.sessionManager.appendCustomEntry.bind(run.sessionManager)
        let intercepted = 0
        run.sessionManager.appendCustomEntry = (customType, data) => {
          if (customType === 'mahiro-loop-state' && intercepted === 0) {
            intercepted += 1
            throw new Error('EIO')
          }
          return originalAppendCustomEntry(customType, data)
        }
        const followUp = 'Unrelated follow-up queued while streaming.'
        let queued
        const unsubscribe = run.session.subscribe((event) => {
          if (event.type !== 'message_update' || event.assistantMessageEvent.type !== 'text_delta') return
          unsubscribe()
          queued = run.session.followUp(followUp)
        })
        try {
          await run.submit('Stream the first loop iteration.')
          assert.ok(queued, 'The first response streamed a text delta.')
          assert.equal(await queued, 'queued')
        } finally {
          unsubscribe()
        }
        const { requests, timeline } = run.lane
        assert.equal(intercepted, 1)
        assert.deepEqual(timeline, ['request', 'request', 'boundary', 'settled'])
        assert.equal(requests.length, 2)
        assert.match(requests[0].messages.map(textOf).join('\n'), /<mahiro-loop>\nBounded loop 1\/5/)
        assert.equal(requests[1].lastUser, followUp)
        assert.doesNotMatch(requests[1].system, loopInstructions)
        assert.doesNotMatch(requests[1].messages.map(textOf).join('\n'), loopInstructions)
        assert.equal(run.pids().length, 0)
        assert.equal(run.entries('mahiro-loop-state').length, 0)
        assert.equal(run.status(), undefined)
        assert.match(run.notice(), /Pending user message queued/)
        assert.match(run.notice(), /checkpoint failed: EIO/)
        assert.equal(await run.submit('/mh-loop status'), 'handled')
        assert.match(run.notice(), /Pending user message queued/)
        assert.doesNotMatch(run.notice(), /checkpoint failed/)
        await run.submit('Ordinary turn after failed checkpoint.')
        assert.equal(requests.length, 3)
        const third = requests.at(-1)
        assert.doesNotMatch(third.system, loopInstructions)
        assert.doesNotMatch(third.messages.map(textOf).join('\n'), loopInstructions)
        assert.equal(run.pids().length, 0)
      },
    )

    await t.test(
      'checkpoint write failure on continuation still runs the next iteration and verifies pass',
      async () => {
        const run = await create('continuation-checkpoint-fail')
        run.respond((_request, n) =>
          n === 2
            ? ai.fauxAssistantMessage(
                ai.fauxToolCall('edit', {
                  path: 'target.txt',
                  edits: [{ oldText: 'fail', newText: 'pass' }],
                }),
              )
            : ai.fauxAssistantMessage('Synthetic answer.'),
        )
        await run.submit(arm)
        const originalAppendCustomEntry = run.sessionManager.appendCustomEntry.bind(run.sessionManager)
        let intercepted = 0
        run.sessionManager.appendCustomEntry = (customType, data) => {
          if (customType === 'mahiro-loop-state' && intercepted === 0) {
            intercepted += 1
            throw new Error('EIO')
          }
          return originalAppendCustomEntry(customType, data)
        }
        await run.submit('Fix after failed continuation checkpoint.')
        assert.equal(intercepted, 1)
        assert.ok(run.lane.notices.some((text) => /checkpoint failed: EIO/.test(text)))
        assert.equal(run.entries('mahiro-loop-feedback').length, 1)
        assert.equal(run.entries('mahiro-loop-state').length, 1)
        assert.equal(run.last().stopReason, 'verified_pass')
        assert.equal(run.last().iteration, 2)
        assert.equal(run.pids().length, 2)
        assert.equal(run.status(), undefined)
        await run.submit('Ordinary turn after continuation checkpoint failure.')
        const ordinary = run.lane.requests.at(-1)
        assert.doesNotMatch(ordinary.system, loopInstructions)
        assert.doesNotMatch(ordinary.messages.map(textOf).join('\n'), loopInstructions)
        assert.equal(run.pids().length, 2)
      },
    )

    await t.test(
      'feedback write failure during continuation settles as continuation_failed instead of verify_denied',
      async () => {
        const run = await create('continuation-feedback-fail')
        await run.submit(arm)
        const originalAppendCustomMessageEntry = run.sessionManager.appendCustomMessageEntry.bind(
          run.sessionManager,
        )
        let intercepted = 0
        run.sessionManager.appendCustomMessageEntry = (customType, content, display, details) => {
          if (customType === 'mahiro-loop-feedback' && intercepted === 0) {
            intercepted += 1
            throw new Error('EIO')
          }
          return originalAppendCustomMessageEntry(customType, content, display, details)
        }
        await assert.rejects(() => run.submit('Fail once with broken feedback persistence.'), /EIO/)
        assert.equal(intercepted, 1)
        assert.equal(run.lane.requests.length, 1)
        assert.equal(run.pids().length, 1)
        assert.equal(run.entries('mahiro-loop-feedback').length, 0)
        assert.equal(run.entries('mahiro-loop-state').length, 1)
        assert.equal(run.last().stopReason, 'continuation_failed')
        assert.equal(run.last().iteration, 1)
        assert.equal(run.last().consecutiveSameFailure, 1)
        assert.ok(run.last().lastFailureSignature)
        assert.equal(run.status(), undefined)
        assert.match(run.notice(), /continuation_failed/)
        assert.doesNotMatch(run.notice(), /verify_denied|Verification did not return a complete result/)
        assert.equal(await run.submit('/mh-loop status'), 'handled')
        assert.match(run.notice(), /continuation_failed/)
        await run.submit('Ordinary turn after failed continuation feedback.')
        assert.equal(run.lane.requests.length, 2)
        const ordinary = run.lane.requests.at(-1)
        assert.doesNotMatch(ordinary.system, loopInstructions)
        assert.doesNotMatch(ordinary.messages.map(textOf).join('\n'), loopInstructions)
        assert.equal(run.pids().length, 1)
      },
    )

    await t.test(
      'stop issued when continuation feedback commits cancels iteration 2 before any second request',
      async () => {
        for (const [label, mode, rpcInput] of [
          ['command', 'tui', false],
          ['rpc-input', 'rpc', true],
        ]) {
          const run = await create(`loop-stop-on-feedback-${label}`, { mode })
          await run.submit(arm)
          let triggered = false
          let stopPromise
          const unsubscribe = run.session.subscribe((event) => {
            if (
              !triggered &&
              event.type === 'entry_appended' &&
              event.entry?.customType === 'mahiro-loop-feedback'
            ) {
              triggered = true
              stopPromise = run.submit('/mh-loop stop', { rpcInput })
            }
          })
          try {
            await run.submit(`Fix on feedback stop (${label}).`)
            if (stopPromise) assert.equal(await stopPromise, 'handled')
          } finally {
            unsubscribe()
          }
          assert.equal(triggered, true)
          assert.equal(run.lane.requests.length, 1)
          assert.equal(run.pids().length, 1)
          assert.equal(run.entries('mahiro-loop-feedback').length, 1)
          assert.equal(run.entries('mahiro-loop-state').length, 1)
          assert.equal(run.last().stopReason, 'user_stopped')
          assert.equal(run.last().iteration, 1)
          assert.equal(run.last().consecutiveSameFailure, 1)
          assert.ok(run.last().lastFailureSignature)
          assert.equal(run.status(), undefined)

          assert.equal(await run.submit('/mh-loop status', { rpcInput }), 'handled')
          assert.match(run.notice(), /^Loop 1\/5: user_stopped$/)

          await run.submit(`Ordinary turn after stopped feedback (${label}).`)
          assert.equal(run.lane.requests.length, 2)
          const ordinary = run.lane.requests.at(-1)
          assert.doesNotMatch(ordinary.system, loopInstructions)
          assert.doesNotMatch(ordinary.messages.map(textOf).join('\n'), loopInstructions)
          assert.equal(run.pids().length, 1)

          assert.equal(await run.submit('/mh-loop status', { rpcInput }), 'handled')
          assert.equal(run.notice(), 'Loop inactive.')
        }
      },
    )

    await t.test(
      'queued input when continuation feedback commits skips iteration 2 and runs without loop guidance',
      async () => {
        for (const [label, kind, forced] of [
          ['followUp', 'followUp', false],
          ['followUp-forced', 'followUp', true],
          ['steer', 'steer', false],
          ['steer-forced', 'steer', true],
        ]) {
          const run = await create(`loop-queue-on-feedback-${label}`, {
            forced,
            onInput: (event) => {
              if (event.text.startsWith('/mh-loop')) return { action: 'continue' }
              return { action: 'transform', text: `${event.text} [transformed]` }
            },
          })
          await run.submit(arm)
          const queuedText = `Queued user turn (${label})`
          let triggered = false
          let queued
          const unsubscribe = run.session.subscribe((event) => {
            if (
              !triggered &&
              event.type === 'entry_appended' &&
              event.entry?.customType === 'mahiro-loop-feedback'
            ) {
              triggered = true
              queued = run.session[kind](queuedText)
            }
          })
          try {
            await run.submit(`Fix on queued feedback (${label}).`)
          } finally {
            unsubscribe()
          }
          assert.equal(triggered, true)
          assert.equal(await queued, 'queued')
          const expectedRequestsBeforeOrdinary = kind === 'followUp' ? 3 : 2
          assert.equal(run.lane.requests.length, expectedRequestsBeforeOrdinary)
          for (const req of run.lane.requests.slice(1)) {
            assert.doesNotMatch(req.system, loopInstructions)
            assert.doesNotMatch(req.messages.map(textOf).join('\n'), loopInstructions)
            if (forced) {
              assert.equal(req.system, 'SYNTHETIC_FORCED_BASE')
            }
          }
          assert.equal(run.lane.requests.at(-1).lastUser, `${queuedText} [transformed]`)
          assert.equal(run.pids().length, 1)
          assert.equal(run.entries('mahiro-loop-feedback').length, 1)
          assert.equal(run.entries('mahiro-loop-state').length, 1)
          assert.equal(run.last().stopReason, 'user_stopped')
          assert.equal(run.last().iteration, 1)
          assert.equal(run.last().consecutiveSameFailure, 1)
          assert.ok(run.last().lastFailureSignature)
          assert.equal(run.status(), undefined)
          assert.match(run.notice(), /Pending user message queued/)

          assert.equal(await run.submit('/mh-loop status'), 'handled')
          assert.match(run.notice(), /^Loop 1\/5: user_stopped — Pending user message queued$/)

          await run.submit(`Ordinary turn after queued feedback (${label}).`)
          assert.equal(run.lane.requests.length, expectedRequestsBeforeOrdinary + 1)
          const ordinary = run.lane.requests.at(-1)
          assert.doesNotMatch(ordinary.system, loopInstructions)
          assert.doesNotMatch(ordinary.messages.map(textOf).join('\n'), loopInstructions)
          assert.equal(run.pids().length, 1)

          assert.equal(await run.submit('/mh-loop status'), 'handled')
          assert.equal(run.notice(), 'Loop inactive.')
        }
      },
    )

    await t.test(
      'rpc queued prompt during async input handler stops continuation without double transforming',
      async () => {
        for (const streamingBehavior of ['followUp', 'steer']) {
          const run = await create(`loop-rpc-async-queue-${streamingBehavior}`, {
            mode: 'rpc',
            onInput: async (event) => {
              await Promise.resolve()
              if (event.text.startsWith('/mh-loop')) return { action: 'continue' }
              return { action: 'transform', text: `${event.text} [transformed]` }
            },
          })
          await run.submit(arm)
          const queuedText = `Queued RPC prompt (${streamingBehavior})`
          let triggered = false
          let disposition
          let queuedPromise
          const unsubscribe = run.session.subscribe((event) => {
            if (
              !triggered &&
              event.type === 'entry_appended' &&
              event.entry?.customType === 'mahiro-loop-feedback'
            ) {
              triggered = true
              queuedPromise = run.session.prompt(queuedText, {
                source: 'rpc',
                streamingBehavior,
                preflightResult: (value) => {
                  disposition = value
                },
              })
            }
          })
          try {
            await run.submit(`Fix with async RPC ${streamingBehavior}.`)
          } finally {
            unsubscribe()
          }
          await queuedPromise
          assert.equal(triggered, true)
          assert.equal(disposition, 'queued')
          assert.ok(run.lane.requests.length >= 2)
          for (const req of run.lane.requests.slice(1)) {
            assert.doesNotMatch(req.system, loopInstructions)
            assert.doesNotMatch(req.messages.map(textOf).join('\n'), loopInstructions)
          }
          const userTurns = run.lane.requests.map((req) => req.lastUser)
          assert.ok(userTurns.includes(`${queuedText} [transformed]`))
          assert.equal(
            userTurns.some((text) => text?.includes('[transformed] [transformed]')),
            false,
          )
          assert.equal(run.pids().length, 1)
          assert.equal(run.entries('mahiro-loop-feedback').length, 1)
          assert.equal(run.entries('mahiro-loop-state').length, 1)
          assert.equal(run.last().stopReason, 'user_stopped')
          assert.equal(run.last().iteration, 1)
          assert.equal(run.status(), undefined)
        }
      },
    )

    await t.test(
      'stopping when iteration 2 checkpoint appends aborts continuation before request 2',
      async () => {
        for (const [label, mode, rpcInput] of [
          ['command', 'tui', false],
          ['rpc-input', 'rpc', true],
        ]) {
          const run = await create(`loop-stop-on-iter2-checkpoint-${label}`, { mode })
          await run.submit(arm, { rpcInput })
          let triggered = false
          let stopPromise
          const unsubscribe = run.session.subscribe((event) => {
            if (
              !triggered &&
              event.type === 'entry_appended' &&
              event.entry?.customType === 'mahiro-loop-state' &&
              event.entry?.data?.iteration === 2 &&
              event.entry?.data?.status === 'running'
            ) {
              triggered = true
              stopPromise = run.submit('/mh-loop stop', { rpcInput })
            }
          })
          try {
            await run.submit(`Fix with iter2 stop (${label}).`)
          } finally {
            unsubscribe()
          }
          assert.equal(triggered, true)
          assert.equal(await stopPromise, 'handled')
          assert.equal(run.lane.requests.length, 1)
          assert.equal(run.pids().length, 1)
          assert.equal(run.last().stopReason, 'user_stopped')
          assert.equal(run.last().iteration, 1)
          assert.equal(run.status(), undefined)

          assert.equal(await run.submit('/mh-loop status', { rpcInput }), 'handled')
          assert.match(run.notice(), /^Loop 1\/5: user_stopped/)

          await run.submit(`Ordinary turn after iter2 stop (${label}).`)
          assert.equal(run.lane.requests.length, 2)
          const ordinary = run.lane.requests.at(-1)
          assert.doesNotMatch(ordinary.system, loopInstructions)
          assert.doesNotMatch(ordinary.messages.map(textOf).join('\n'), loopInstructions)
          assert.equal(run.pids().length, 1)

          assert.equal(await run.submit('/mh-loop status', { rpcInput }), 'handled')
          assert.equal(run.notice(), 'Loop inactive.')
        }
      },
    )

    await t.test(
      're-arming on terminal settlement checkpoint respects settling and queued follow-up',
      async () => {
        {
          const run = await create('loop-rearm-blocked-during-followup-settle')
          await run.submit(arm)
          let queuedTriggered = false
          let rearmTriggered = false
          let queuedPromise
          let rearmPromise
          const unsubscribe = run.session.subscribe((event) => {
            if (
              !queuedTriggered &&
              event.type === 'entry_appended' &&
              event.entry?.customType === 'mahiro-loop-feedback'
            ) {
              queuedTriggered = true
              queuedPromise = run.session.followUp('Queued followUp blocks rearm')
            } else if (
              queuedTriggered &&
              !rearmTriggered &&
              event.type === 'entry_appended' &&
              event.entry?.customType === 'mahiro-loop-state' &&
              event.entry?.data?.status === 'stopped' &&
              event.entry?.data?.stopReason === 'user_stopped'
            ) {
              rearmTriggered = true
              rearmPromise = run.submit(arm)
            }
          })
          try {
            await run.submit('Fix with queued followUp and rearm attempt.')
          } finally {
            unsubscribe()
          }
          assert.equal(queuedTriggered, true)
          assert.equal(rearmTriggered, true)
          assert.equal(await queuedPromise, 'queued')
          assert.equal(await rearmPromise, 'handled')
          assert.ok(run.lane.notices.some((text) => text.includes('Pi is busy.')))
          assert.ok(run.lane.requests.length >= 2)
          for (const req of run.lane.requests.slice(1)) {
            assert.doesNotMatch(req.system, loopInstructions)
            assert.doesNotMatch(req.messages.map(textOf).join('\n'), loopInstructions)
          }
          assert.equal(run.lane.requests.at(-1).lastUser, 'Queued followUp blocks rearm')
          assert.equal(run.pids().length, 1)
          assert.equal(run.entries('mahiro-loop-state').length, 1)
          assert.equal(run.last().status, 'stopped')
          assert.equal(run.last().stopReason, 'user_stopped')
          assert.equal(run.last().iteration, 1)
          assert.equal(run.status(), undefined)
        }

        {
          const run = await create('loop-rearm-after-stop-on-feedback-settle')
          await run.submit(arm)
          let stopTriggered = false
          let rearmTriggered = false
          let stopPromise
          let rearmDisposition
          let rearmPromise
          const unsubscribe = run.session.subscribe((event) => {
            if (
              !stopTriggered &&
              event.type === 'entry_appended' &&
              event.entry?.customType === 'mahiro-loop-feedback'
            ) {
              stopTriggered = true
              stopPromise = run.submit('/mh-loop stop')
            } else if (
              stopTriggered &&
              !rearmTriggered &&
              event.type === 'entry_appended' &&
              event.entry?.customType === 'mahiro-loop-state' &&
              event.entry?.data?.status === 'stopped' &&
              event.entry?.data?.stopReason === 'user_stopped'
            ) {
              rearmTriggered = true
              rearmPromise = run.session.prompt(arm, {
                source: 'interactive',
                expandPromptTemplates: true,
                preflightResult: (value) => {
                  rearmDisposition = value
                },
              })
            }
          })
          try {
            await run.submit('Fix with stop on feedback then rearm on settlement.')
          } finally {
            unsubscribe()
          }
          assert.equal(stopTriggered, true)
          assert.equal(rearmTriggered, true)
          assert.equal(await stopPromise, 'handled')
          await rearmPromise
          assert.equal(rearmDisposition, 'handled')
          assert.equal(run.lane.requests.length, 1)
          assert.equal(run.pids().length, 1)
          assert.equal(run.last().status, 'stopped')
          assert.equal(run.last().stopReason, 'user_stopped')
          assert.equal(run.last().iteration, 1)
          assert.equal(run.status(), 'Loop armed')
          assert.match(run.notice(), /^Loop armed/)

          run.target('pass')
          await run.submit('Run the newly armed loop.')
          assert.equal(run.lane.requests.length, 2)
          assert.equal(run.pids().length, 2)
          assert.equal(run.last().status, 'passed')
          assert.equal(run.last().stopReason, 'verified_pass')
          assert.equal(run.last().iteration, 1)
          assert.equal(run.status(), undefined)
        }
      },
    )

    await t.test('a native abort while the model is running settles without a check', async () => {
      const run = await create('abort')
      await run.submit(arm)
      run.respond(() => {
        void run.session.abort()
        return ai.fauxAssistantMessage('Synthetic aborted request.')
      })
      await run.submit('Abort before verification.')
      assert.equal(run.last().stopReason, 'aborted')
      assert.equal(run.status(), undefined)
      assert.equal(run.pids().length, 0)
    })

    for (const outcome of ['pass', 'fail']) {
      await t.test(`native abort during an in-flight check that would ${outcome}`, async () => {
        const run = await create(`abort-verification-${outcome}`)
        run.target(`held-${outcome}`)
        await run.submit(arm)
        const watcher = fs.watch(run.runs)
        const started = once(watcher, 'change', { signal: AbortSignal.timeout(4_000) })
        const prompt = run.submit('Abort while verification is still in flight.')
        let abort
        try {
          await started
          assert.equal(run.status(), 'Loop 1/5 · verify')
          abort = run.session.abort()
        } finally {
          watcher.close()
          run.target(outcome)
          await Promise.all([prompt, abort])
        }
        const checkpoints = run.entries('mahiro-loop-state').map(({ data }) => data)
        assert.equal(checkpoints.filter(({ stopReason }) => stopReason === 'verified_pass').length, 0)
        assert.deepEqual(
          checkpoints.flatMap(({ stopReason }) => (stopReason ? [stopReason] : [])),
          ['aborted'],
        )
        assert.equal(run.last().iteration, 1)
        assert.equal(run.status(), undefined)
        assert.equal(run.lane.requests.length, 1)
        assert.equal(run.pids().length, 1)
      })
    }

    await t.test(
      'a non-primary session cannot arm, inject guidance, use the stop tool or continue',
      async () => {
        const run = await create('child', { parentSession: 'synthetic-parent.jsonl' })
        assert.equal(await run.submit(`${arm} -- Child must not start.`, { rpcInput: true }), 'handled')
        assert.match(run.notice(), /current guarded primary session/)
        assert.equal(run.lane.requests.length, 0)
        run.respond((_request, n) =>
          n === 1
            ? ai.fauxAssistantMessage(
                ai.fauxToolCall('mh_loop_stop', { reason: 'blocked', summary: 'Child only.' }),
              )
            : ai.fauxAssistantMessage('Child normal response.'),
        )
        await run.submit('Child normal turn.')
        const toolResult = run.session.messages.find(
          (entry) => entry.role === 'toolResult' && entry.toolName === 'mh_loop_stop',
        )
        assert.equal(toolResult?.details.accepted, false)
        for (const { system, messages } of run.lane.requests) {
          assert.doesNotMatch(system, /<mahiro-loop>/)
          assert.doesNotMatch(messages.map(textOf).join('\n'), /<mahiro-loop>/)
        }
        assert.equal(run.entries('mahiro-loop-state').length, 0)
        assert.equal(run.pids().length, 0)
      },
    )

    await t.test('refuses overlapping and repeated arming while already armed', async () => {
      let releaseFirst
      let resolveEnteredFirst
      const enteredFirst = new Promise((resolve) => {
        resolveEnteredFirst = resolve
      })
      const run = await create('overlapping-rpc-arm', {
        mode: 'rpc',
        onAfterInput: async (event) => {
          if (!event.text.startsWith('First objective.')) return
          resolveEnteredFirst()
          await new Promise((resolve) => {
            releaseFirst = resolve
          })
        },
      })
      run.target('pass')
      const first = run.submit(`${arm} --max-iters 2 -- First objective.`, { rpcInput: true })
      await enteredFirst
      assert.equal(run.status(), 'Loop armed')
      assert.equal(
        await run.submit(`${arm} --max-iters 7 -- Second objective.`, { rpcInput: true }),
        'handled',
      )
      assert.match(run.notice(), /already armed/)
      releaseFirst()
      await first
      assert.equal(run.lane.requests.length, 1)
      assert.match(run.lane.requests[0].messages.map(textOf).join('\n'), /<mahiro-loop>\nBounded loop 1\/2/)
      assert.equal(run.lane.requests[0].lastUser, 'First objective.')
      assert.equal(run.last().stopReason, 'verified_pass')
      assert.equal(run.last().iteration, 1)
      assert.equal(run.pids().length, 1)

      assert.equal(await run.submit(`${arm} --max-iters 2`, { rpcInput: true }), 'handled')
      assert.equal(run.status(), 'Loop armed')
      assert.equal(await run.submit(`${arm} --max-iters 7`, { rpcInput: true }), 'handled')
      assert.match(run.notice(), /already armed/)
      assert.equal(await run.submit('/mh-loop status', { rpcInput: true }), 'handled')
      assert.match(run.notice(), /max 2 iterations/)
      assert.equal(await run.submit('/mh-loop stop', { rpcInput: true }), 'handled')
      assert.equal(run.status(), undefined)
      assert.equal(run.entries('mahiro-loop-state').length, 2)
      assert.equal(run.last().stopReason, 'user_stopped')
    })

    await t.test(
      'aborted follow-up after deferred verified_pass settles as aborted instead of verified_pass',
      async () => {
        for (const kind of ['extension_agent_start', 'session_agent_start', 'control']) {
          let run
          let triggered = false
          let queued
          let abortPromise
          run = await create(`deferred-follow-up-${kind}`, {
            onAfterBeforeSettle: async () => {
              if (triggered) return
              triggered = true
              queued = run.session.followUp('Queued follow-up after deferred verified_pass.')
              await queued
            },
            onAgentStart:
              kind === 'extension_agent_start'
                ? (_event, ctx) => {
                    if (triggered) ctx.abort()
                  }
                : undefined,
          })
          run.target('pass')
          await run.submit(arm)
          const unsubscribe =
            kind === 'session_agent_start'
              ? run.session.subscribe((event) => {
                  if (event.type === 'agent_start' && triggered && !abortPromise) {
                    abortPromise = run.session.abort()
                  }
                })
              : () => {}
          try {
            await run.submit('Run pass check with follow-up queued on boundary commit.')
            if (abortPromise) await abortPromise
          } finally {
            unsubscribe()
          }
          assert.equal(triggered, true)
          assert.equal(await queued, 'queued')
          const checkpoints = run.entries('mahiro-loop-state').map(({ data }) => data)
          assert.equal(run.pids().length, 1)
          assert.equal(run.status(), undefined)
          assert.equal(run.last().iteration, 1)
          if (kind === 'control') {
            assert.equal(run.lane.settledAborted, false)
            assert.equal(run.lane.requests.length, 2)
            assert.equal(run.lane.requests[1].lastUser, 'Queued follow-up after deferred verified_pass.')
            assert.doesNotMatch(run.lane.requests[1].system, loopInstructions)
            assert.doesNotMatch(run.lane.requests[1].messages.map(textOf).join('\n'), loopInstructions)
            assert.deepEqual(
              checkpoints.flatMap(({ stopReason }) => (stopReason ? [stopReason] : [])),
              ['verified_pass'],
            )
          } else {
            assert.equal(run.lane.settledAborted, true)
            assert.equal(run.lane.requests.length, 1)
            assert.equal(checkpoints.filter(({ stopReason }) => stopReason === 'verified_pass').length, 0)
            assert.deepEqual(
              checkpoints.flatMap(({ stopReason }) => (stopReason ? [stopReason] : [])),
              ['aborted'],
            )
          }
        }
      },
    )

    await t.test(
      'errored follow-up after deferred verified_pass settles as provider_error instead of verified_pass',
      async () => {
        for (const kind of ['prepare_request', 'provider_stream']) {
          let run
          let triggered = false
          let queued
          run = await create(`deferred-follow-up-error-${kind}`, {
            onAfterBeforeSettle: async () => {
              if (triggered) return
              triggered = true
              queued = run.session.followUp('Queued follow-up after deferred verified_pass.')
              await queued
            },
          })
          run.target('pass')
          await run.submit(arm)
          let prepareCalls = 0
          if (kind === 'prepare_request') {
            const originalPrepareRequest = run.session.agent.prepareRequest
            assert.equal(typeof originalPrepareRequest, 'function')
            run.session.agent.prepareRequest = async (...args) => {
              prepareCalls++
              if (prepareCalls === 2) throw new Error('Synthetic follow-up request preparation failure.')
              return await Reflect.apply(originalPrepareRequest, run.session.agent, args)
            }
          } else {
            run.respond((_request, n) => {
              if (n === 2) throw new Error('Synthetic pre-stream provider error.')
              return ai.fauxAssistantMessage('Synthetic answer.')
            })
          }
          await run.submit('Run pass check with follow-up that errors before streaming.')
          assert.equal(triggered, true)
          assert.equal(await queued, 'queued')
          assert.equal(run.lane.settledAborted, false)
          assert.equal(run.pids().length, 1)
          assert.equal(run.status(), undefined)
          if (kind === 'prepare_request') {
            assert.equal(prepareCalls, 2)
            assert.equal(run.lane.requests.length, 1)
          } else {
            assert.equal(run.lane.requests.length, 2)
          }
          const checkpoints = run.entries('mahiro-loop-state').map(({ data }) => data)
          assert.equal(checkpoints.filter(({ stopReason }) => stopReason === 'verified_pass').length, 0)
          assert.deepEqual(
            checkpoints.flatMap(({ stopReason }) => (stopReason ? [stopReason] : [])),
            ['provider_error'],
          )
          assert.equal(run.last().status, 'stopped')
          assert.equal(run.last().stopReason, 'provider_error')
          assert.equal(run.last().iteration, 1)

          assert.equal(await run.submit('/mh-loop status'), 'handled')
          assert.match(run.notice(), /^Loop 1\/5: provider_error$/)

          await run.submit('Ordinary turn after follow-up startup error.')
          const ordinary = run.lane.requests.at(-1)
          assert.equal(ordinary.lastUser, 'Ordinary turn after follow-up startup error.')
          assert.doesNotMatch(ordinary.system, loopInstructions)
          assert.doesNotMatch(ordinary.messages.map(textOf).join('\n'), loopInstructions)
          assert.equal(run.pids().length, 1)

          assert.equal(await run.submit('/mh-loop status'), 'handled')
          assert.equal(run.notice(), 'Loop inactive.')
        }
      },
    )

    await t.test('request preparation failure on continuation settles as continuation_failed', async () => {
      const run = await create('continuation-prepare-request-fail')
      await run.submit(arm)
      const originalPrepareRequest = run.session.agent.prepareRequest
      assert.equal(typeof originalPrepareRequest, 'function')
      let prepareCalls = 0
      run.session.agent.prepareRequest = async (...args) => {
        prepareCalls++
        if (prepareCalls === 2) throw new Error('Synthetic request preparation failure.')
        return await Reflect.apply(originalPrepareRequest, run.session.agent, args)
      }
      await run.submit('Fail request preparation on continuation.')
      assert.equal(prepareCalls, 2)
      assert.equal(run.lane.requests.length, 1)
      assert.equal(run.pids().length, 1)
      assert.equal(run.entries('mahiro-loop-feedback').length, 1)
      assert.equal(run.entries('mahiro-loop-state').length, 1)
      assert.equal(run.last().status, 'stopped')
      assert.equal(run.last().stopReason, 'continuation_failed')
      assert.equal(run.last().iteration, 1)
      assert.equal(run.last().consecutiveSameFailure, 1)
      assert.ok(run.last().lastFailureSignature)
      assert.equal(run.status(), undefined)

      assert.equal(await run.submit('/mh-loop status'), 'handled')
      assert.match(run.notice(), /^Loop 1\/5: continuation_failed/)

      await run.submit('Ordinary turn after prepareRequest failure.')
      assert.equal(run.lane.requests.length, 2)
      const ordinary = run.lane.requests.at(-1)
      assert.doesNotMatch(ordinary.system, loopInstructions)
      assert.doesNotMatch(ordinary.messages.map(textOf).join('\n'), loopInstructions)
      assert.equal(await run.submit('/mh-loop status'), 'handled')
      assert.equal(run.notice(), 'Loop inactive.')
    })

    await t.test(
      'request preparation failure on initial iteration settles as provider_error without verification',
      async () => {
        const run = await create('initial-prepare-request-fail')
        run.target('pass')
        await run.submit(arm)
        const originalPrepareRequest = run.session.agent.prepareRequest
        assert.equal(typeof originalPrepareRequest, 'function')
        let prepareCalls = 0
        run.session.agent.prepareRequest = async (...args) => {
          prepareCalls++
          if (prepareCalls === 1) throw new Error('Synthetic initial request preparation failure.')
          return await Reflect.apply(originalPrepareRequest, run.session.agent, args)
        }
        await run.submit('Fail request preparation on iteration 1.')
        assert.equal(prepareCalls, 1)
        assert.equal(run.lane.requests.length, 0)
        assert.equal(run.pids().length, 0)
        assert.equal(run.entries('mahiro-loop-state').length, 1)
        assert.equal(run.last().status, 'stopped')
        assert.equal(run.last().stopReason, 'provider_error')
        assert.equal(run.last().iteration, 1)
        assert.equal(run.status(), undefined)

        assert.equal(await run.submit('/mh-loop status'), 'handled')
        assert.match(run.notice(), /^Loop 1\/5: provider_error$/)

        await run.submit('Ordinary turn after initial prepareRequest failure.')
        assert.equal(run.lane.requests.length, 1)
        const ordinary = run.lane.requests.at(-1)
        assert.doesNotMatch(ordinary.system, loopInstructions)
        assert.doesNotMatch(ordinary.messages.map(textOf).join('\n'), loopInstructions)
        assert.equal(run.pids().length, 0)
        assert.equal(await run.submit('/mh-loop status'), 'handled')
        assert.equal(run.notice(), 'Loop inactive.')
      },
    )
    assert.deepEqual(errors, [])
    assert.equal(network, 0)
  } finally {
    for (const session of sessions.reverse()) await session.dispose()
    for (const symbol of symbols) delete globalThis[symbol]
    globalThis.fetch = originalFetch
  }
})
