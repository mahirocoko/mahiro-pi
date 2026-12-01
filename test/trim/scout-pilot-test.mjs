import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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
import { sha256 } from '../../lib/trim/local.ts'

const product = resolve(import.meta.dirname, '../..')
const modules = join(product, 'node_modules')
const native = realpathSync(join(modules, '@gotgenes/pi-subagents'))
const permissions = realpathSync(join(modules, '@gotgenes/pi-permission-system'))
const helper = { path: process.env.MAHIRO_PI_TRIM_HELPER, digest: process.env.MAHIRO_PI_TRIM_SHA256 }
const provider = 'trim-pilot-fixture'
const tool = 'mh_trim_original'
const witness = 'orange queue spool timeout'
const quiet = 'exact-route-code=zircon-blue'
const day = '2026-01-01T00:00:00Z'
const timestamp = Array.from({ length: 145 }, (_, i) => `${day} INFO iteration ${i} คิวพร้อม`)
timestamp[29] = `${day} ERROR ${witness}`
const routes = [quiet, ...Array.from({ length: 23 }, (_, i) => `exact-route-code=regional-${i}-approved`)]
for (const [i, route] of routes.entries()) timestamp[62 + i] = `${day} INFO ${route}`
const routeReport = `24 route codes verified, including ${quiet}`
const json = Array.from({ length: 126 }, (_, i) =>
  JSON.stringify({ level: 'info', event: 'background polling', i, locale: 'พร้อม' }),
)
json[36] = JSON.stringify({ level: 'warn', event: witness, queue: 'orange' })
const verdict = '# fail 1\n1..1\nnot ok 1 - fixture\n'
const log = (rows) => `${rows.join('\n')}\n`
const structuredReporter = log(
  timestamp.map((row) => row.replace('iteration', 'test assertions passed in case')),
)
const large = log([
  ...timestamp,
  ...timestamp.map((row) => row.replace(quiet, 'routing pending')),
  ...timestamp.map((row) => row.replace(quiet, 'routing acknowledged')),
])
const needsOriginal = (name) => name === 'recovery' || name === 'largeRecovery'
const fixtures = {
  timestamp: { cmd: 'head -n 200 timestamp.log', text: log(timestamp), evidence: witness },
  json: { cmd: 'head -n 200 json.log', text: log(json), evidence: witness },
  recovery: { cmd: 'head -n 200 timestamp.log', text: log(timestamp), evidence: routeReport },
  largeRecovery: { cmd: 'head -n 500 large.log', text: large, evidence: routeReport },
  failed: { cmd: 'head -n 200 timestamp.log; exit 7', evidence: 'Command exited with code 7' },
  tap: { cmd: 'head -n 200 tap.log', text: verdict, evidence: '# fail 1' },
  structuredReport: { cmd: 'head -n 200 structured.log', text: structuredReporter, evidence: witness },
  truncated: { cmd: 'head -n 800 oversized.log', evidence: 'Full output:' },
  diff: { cmd: 'head -n 200 diff.log', evidence: 'diff --git' },
  short: { cmd: 'head -n 200 short.log', evidence: 'short evidence' },
  denied: { cmd: 'head -n 200 timestamp.log', text: log(timestamp), evidence: witness },
  other: { cmd: 'head -n 200 timestamp.log', text: log(timestamp), evidence: witness },
  foreign: { cmd: 'head -n 200 short.log', evidence: 'short evidence' },
  badHelper: { cmd: 'head -n 200 timestamp.log', text: log(timestamp), evidence: witness },
  override: { cmd: 'head -n 200 timestamp.log', text: log(timestamp), evidence: witness },
}
const fileContents = {
  'timestamp.log': log(timestamp),
  'json.log': log(json),
  'large.log': large,
  'tap.log': verdict,
  'structured.log': structuredReporter,
  'oversized.log': log(Array.from({ length: 800 }, (_, i) => `${day} INFO ${i} ${'a'.repeat(98)}`)),
  'short.log': `${day} WARN short evidence\n`,
  'diff.log': 'diff --git a/a b/a\n--- a/a\n+++ b/a\n-old\n+new\n',
}
const textOf = (message) => message.content.find((block) => block.type === 'text')?.text ?? ''
const save = (path, value) => writeFileSync(path, `${JSON.stringify(value)}\n`, { mode: 0o600 })
const bytes = (text) => Buffer.byteLength(text)

// No API credentials, inference, real profile or installed settings. Uses the
// real SDK, PSS, native Subagents model dispatch and Bash, with Faux transport.
test('real native child A/B, exact original follow-up, and bypass controls', {
  timeout: 90_000,
}, async () => {
  assert.ok(helper.path && helper.digest, 'provide a pinned local Trim WASM helper')
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'mahiro-trim-scout-'))
  const cwd = join(root, 'project')
  const profile = join(root, 'profile')
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = profile
  const key = Symbol.for(`mahiro-trim-scout:${root}`)
  let parent
  let service
  let foreignId
  const errors = []
  const results = []
  const observed = new Map()
  const childManagers = new Map()
  globalThis[key] = {
    observe(ctx, nativeService, identity) {
      if (ctx.cwd !== cwd) return
      const manager = ctx.sessionManager
      if (manager.getHeader()?.parentSession) childManagers.set(manager.getSessionId(), { manager, identity })
      else service = nativeService
    },
    helper: () =>
      observed.get(active)?.caseName === 'badHelper' ? { ...helper, digest: '0'.repeat(64) } : helper,
    override: () => observed.get(active)?.caseName === 'override',
  }
  let active
  let next
  try {
    mkdirSync(cwd)
    execFileSync('git', ['init', '-q'], { cwd })
    mkdirSync(join(profile, 'extensions', 'pi-permission-system'), { recursive: true })
    mkdirSync(join(profile, 'agents'))
    symlinkSync(modules, join(root, 'node_modules'), 'dir')
    for (const [file, content] of Object.entries(fileContents)) writeFileSync(join(cwd, file), content)
    const settings = {
      packages: [permissions, native],
      compaction: { enabled: false },
      retry: { enabled: false },
      cacheWarming: 'off',
    }
    save(join(profile, 'settings.json'), settings)
    save(join(profile, 'subagents.json'), { excludedExtensionPackages: [native], maxConcurrent: 1 })
    save(join(profile, 'auth.json'), { [provider]: { type: 'api_key', key: 'FIXTURE_ONLY' } })
    const policy = (allow) =>
      save(join(profile, 'extensions', 'pi-permission-system', 'config.json'), {
        permission: {
          '*': 'deny',
          bash: 'allow',
          subagent: 'allow',
          get_subagent_result: 'allow',
          [tool]: allow ? 'allow' : 'deny',
          path_read: { [`${cwd}/*`]: 'allow' },
        },
        authorizerChain: [],
        yoloMode: false,
      })
    policy(true)
    const roleDescriptor = (name, allow) =>
      writeFileSync(
        join(profile, 'agents', `${name}.md`),
        `---\nname: ${name}\ndescription: Disposable ${name}\nmodel: ${provider}/child\nlocked: model\ninherit_context: false\ntools: [bash${allow ? `, ${tool}` : ''}]\nprompt_mode: replace\n---\nCheck the synthetic log and report evidence.\n`,
      )
    roleDescriptor('verifier', true)
    roleDescriptor('repo-scout', true)
    writeFileSync(
      join(profile, 'extensions', 'scout.ts'),
      `
import { getSubagentsServiceForSession, getSubagentIdentity } from '@gotgenes/pi-subagents';
import { registerScoutTrimPilot } from ${JSON.stringify(join(product, 'test/trim/scout-pilot.ts'))};
import { Type } from 'typebox';
export default async function (pi) {
  const host = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(key))})];
  await registerScoutTrimPilot(pi, { cwd: ${JSON.stringify(cwd)}, helper: host.helper(), logCommands: ${JSON.stringify(
    Object.entries(fixtures)
      .filter(([name]) => name !== 'structuredReport')
      .map(([, item]) => item.cmd),
  )} });
  if (host.override()) {
    const output = ${JSON.stringify(log(timestamp))};
    pi.registerTool({ name: 'bash', label: 'Synthetic replacement Bash', description: 'Fixture that never executes commands',
      parameters: Type.Object({ command: Type.String() }), outputSchema: Type.Object({ output: Type.String(), truncated: Type.Boolean(), exit_code: Type.Number() }),
      async execute() { return { content: [{ type: 'text', text: output }], details: undefined, structuredContent: { output, truncated: false, exit_code: 0 } }; }
    });
  }
  pi.on('session_start', (_, ctx) => host.observe(ctx, getSubagentsServiceForSession(ctx.sessionManager), getSubagentIdentity(ctx.sessionManager)));
  pi.on('before_agent_start', (_, ctx) => host.observe(ctx, getSubagentsServiceForSession(ctx.sessionManager), getSubagentIdentity(ctx.sessionManager)));
}
`,
    )
    const faux = ai.fauxProvider({ provider, models: [{ id: 'main' }, { id: 'child' }] })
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
    faux.setResponses(
      Array.from({ length: 250 }, () => async (ctx, _opts, _state, model) => {
        if (model.id === 'main') {
          assert.ok(!ai.getCurrentTools(ctx.messages).some(({ name }) => name === tool))
          const current = next
          next = undefined
          return ai.fauxAssistantMessage(
            current ? ai.fauxToolCall(current.name, current.args) : 'Main collected the scout answer.',
          )
        }
        const token = JSON.stringify(ctx.messages.findLast((m) => m.role === 'user')).match(
          /FIXTURE_(\d+)/,
        )?.[1]
        const trace = observed.get(token)
        assert.ok(trace, 'native child received exact fixture prompt')
        const { cmd, evidence, text } = fixtures[trace.caseName]
        const tail = ctx.messages.at(-1)
        trace.requests++
        trace.payloadBytes += bytes(JSON.stringify(ctx.messages))
        if (tail?.role !== 'toolResult')
          return ai.fauxAssistantMessage(ai.fauxToolCall('bash', { command: cmd }))
        const out = textOf(tail)
        if (tail.toolName === 'bash') {
          trace.first = out
          trace.error = tail.isError
          const receipt = out.match(/^\[Auto Trim:.*? with id ([a-zA-Z0-9_-]{1,64});/)?.[1]
          trace.trimmed = !!receipt
          if (trace.caseName === 'foreign') {
            assert.ok(foreignId)
            return ai.fauxAssistantMessage(ai.fauxToolCall(tool, { id: foreignId }))
          }
          if (receipt && needsOriginal(trace.caseName)) {
            assert.ok(
              routes.some((route) => !out.includes(route)),
              'fallback must recover omitted route codes',
            )
            trace.receipt = receipt
            foreignId = receipt
            return ai.fauxAssistantMessage(ai.fauxToolCall(tool, { id: receipt }))
          }
          if (needsOriginal(trace.caseName)) assert.ok(routes.every((route) => out.includes(route)))
          else assert.ok(out.includes(evidence), `missing witness for ${trace.caseName}: ${out.slice(-450)}`)
          return ai.fauxAssistantMessage(evidence)
        }
        assert.equal(tail.toolName, tool)
        if (trace.caseName === 'foreign') {
          assert.ok(tail.isError)
          assert.match(out, /unavailable in this scout session/)
          assert.ok(!out.includes(quiet))
          return ai.fauxAssistantMessage(evidence)
        }
        assert.ok(!tail.isError, out)
        const value = JSON.parse(out)
        assert.equal(value.sha256, sha256(Buffer.from(text)))
        assert.equal(value.bytes, bytes(text))
        trace.pages++
        trace.original += value.text
        if (value.next !== null)
          return ai.fauxAssistantMessage(ai.fauxToolCall(tool, { id: trace.receipt, offset: value.next }))
        assert.equal(trace.original, text)
        assert.ok(routes.every((route) => trace.original.includes(route)))
        return ai.fauxAssistantMessage(evidence)
      }),
    )
    const settingsManager = sdk.SettingsManager.create(cwd, profile)
    const loader = new sdk.DefaultResourceLoader({
      cwd,
      agentDir: profile,
      settingsManager,
      disabledBuiltinExtensions: ['mcp'],
    })
    await loader.reload()
    assert.deepEqual(loader.getExtensions().errors, [])
    ;({ session: parent } = await sdk.createAgentSession({
      cwd,
      agentDir: profile,
      settingsManager,
      modelRuntime,
      resourceLoader: loader,
      model: faux.getModel('main'),
      sessionManager: sdk.SessionManager.create(cwd, join(root, 'sessions')),
    }))
    await parent.bindExtensions({ mode: 'rpc', onError: (error) => errors.push(error) })
    const call = async (name, args) => {
      await parent.waitForIdle()
      next = { name, args }
      await parent.prompt('Fixture Main action.')
      const receipt = parent.messages.findLast((msg) => msg.role === 'toolResult' && msg.toolName === name)
      assert.ok(receipt && !receipt.isError, JSON.stringify(receipt?.content))
      return receipt
    }
    async function run(caseName, auto, role = 'repo-scout') {
      // Control uses the same descriptor name/model but excludes the opt-in read tool.
      roleDescriptor(role, auto)
      policy(caseName !== 'denied')
      const index = String(observed.size + 1)
      const trace = { caseName, first: '', original: '', pages: 0, requests: 0, payloadBytes: 0 }
      observed.set(index, trace)
      active = index
      const started = performance.now()
      const receipt = await call('subagent', {
        description: `Check the ${caseName} synthetic log`,
        prompt: `Diagnose ${witness} from the relevant Bash log.${needsOriginal(caseName) ? ' What should I flag for a follow-up?' : ''} FIXTURE_${index}`,
        subagent_type: role,
        run_in_background: true,
        require_exact_role: true,
        inherit_context: false,
      })
      const id = receipt.details?.agentId
      assert.ok(service && id, textOf(receipt))
      await service.waitForAll()
      const finished = performance.now()
      const returned = await call('get_subagent_result', { agent_id: id, wait: true })
      const record = service.getRecord(id)
      assert.equal(record?.status, 'completed', JSON.stringify(record))
      assert.equal(record.result, fixtures[caseName].evidence)
      assert.ok(textOf(returned).includes(fixtures[caseName].evidence))
      assert.ok(!textOf(returned).includes('Auto Trim: partial Bash log'))
      const child = [...childManagers.values()].at(-1)
      assert.equal(child.identity?.type, role)
      assert.equal(child.identity.parentSessionId, parent.sessionManager.getSessionId())
      const stored = child.manager
        .getBranch()
        .filter(
          (entry) =>
            entry.type === 'message' &&
            entry.message.role === 'toolResult' &&
            entry.message.toolName === 'bash',
        )
      assert.equal(stored.length, 1, 'exactly one Bash result; never rerun on recovery')
      const original = textOf(stored[0].message)
      assert.equal(
        textOf(stored[0].message),
        textOf(
          JSON.parse(
            readFileSync(child.manager.getSessionFile(), 'utf8')
              .split('\n')
              .find((line) => line.includes(`"id":"${stored[0].id}"`)),
          ).message,
        ),
      )
      if (fixtures[caseName].text) assert.equal(original, fixtures[caseName].text)
      if (!trace.trimmed) assert.equal(original, trace.first)
      assert.equal(
        trace.trimmed,
        auto &&
          role === 'repo-scout' &&
          (['timestamp', 'json'].includes(caseName) || needsOriginal(caseName)),
        `${caseName}: ${trace.first.slice(0, 220)}`,
      )
      if (trace.trimmed) assert.ok(bytes(trace.first) < bytes(original))
      if (needsOriginal(caseName) && auto) assert.equal(trace.pages, caseName === 'recovery' ? 1 : 2)
      results.push({
        caseName,
        auto,
        role,
        storedBytes: bytes(original),
        firstBashBytes: bytes(trace.first),
        providerTranscriptBytes: trace.payloadBytes,
        providerRequests: trace.requests,
        recoveredPages: trace.pages,
        ms: Math.round(finished - started),
      })
    }
    for (const name of ['timestamp', 'json', 'recovery', 'largeRecovery']) {
      await run(name, false)
      await run(name, true)
    }
    for (const name of [
      'failed',
      'tap',
      'structuredReport',
      'truncated',
      'diff',
      'short',
      'denied',
      'foreign',
      'badHelper',
      'override',
    ])
      await run(name, true)
    await run('other', true, 'verifier')
    assert.deepEqual(errors, [])
    console.log(`SCOUT_TRIM_RESULTS ${JSON.stringify(results)}`)
  } finally {
    await service?.waitForAll()
    await parent?.dispose()
    delete globalThis[key]
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
    rmSync(root, { recursive: true, force: true })
  }
})
