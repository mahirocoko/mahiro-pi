import assert from 'node:assert/strict'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import {
  parseYoloArgs,
  PSS_AUTO_APPROVE_COMMAND,
  readYoloPreference,
  registerYoloControl,
  writeYoloPreference,
  YOLO_COMMAND,
} from '../lib/yolo-control.ts'

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

function createFixture(options?: { hasPssCommand?: boolean; isSubagentChild?: boolean }) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'yolo-control-'))
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>()
  const bus = new Map<string, Array<(payload: unknown) => unknown>>()
  const commands = new Map<
    string,
    {
      description?: string
      getArgumentCompletions?: (prefix: string) => unknown[] | null
      handler: (args: string, ctx: ExtensionContext) => Promise<void> | void
    }
  >()
  const sent: Array<{ text: string; options: unknown }> = []
  let pssLoaded = options?.hasPssCommand ?? true
  let subagent = options?.isSubagentChild ?? false

  const pi = {
    on(name: string, fn: (event: unknown, ctx: unknown) => unknown) {
      const list = handlers.get(name) ?? []
      list.push(fn)
      handlers.set(name, list)
    },
    events: {
      on(name: string, fn: (payload: unknown) => unknown) {
        const list = bus.get(name) ?? []
        list.push(fn)
        bus.set(name, list)
        return () => {}
      },
    },
    getCommands: () => (pssLoaded ? [{ name: PSS_AUTO_APPROVE_COMMAND }] : []),
    sendUserMessage: async (text: string, sendOptions: unknown) => {
      sent.push({ text, options: sendOptions })
    },
    registerCommand: (
      name: string,
      def: {
        description?: string
        getArgumentCompletions?: (prefix: string) => unknown[] | null
        handler: (args: string, ctx: ExtensionContext) => Promise<void> | void
      },
    ) => {
      commands.set(name, def)
    },
  } as unknown as ExtensionAPI

  registerYoloControl(pi, {
    resolveAgentDir: () => dir,
    isSubagentChild: () => subagent,
  })

  const makeCtx = (mode: 'tui' | 'rpc' | 'print' | 'json' = 'rpc', hasUI = true, sessionId = 's1') => {
    const notices: Array<{ text: string; level?: string }> = []
    const ctx = {
      mode,
      hasUI,
      sessionManager: { getSessionId: () => sessionId },
      ui: {
        notify(text: string, level?: string) {
          notices.push({ text, level })
        },
      },
    } as unknown as ExtensionContext
    return { ctx, notices }
  }

  return {
    dir,
    sent,
    commands,
    setPssLoaded(value: boolean) {
      pssLoaded = value
    },
    setSubagent(value: boolean) {
      subagent = value
    },
    makeCtx,
    async emit(name: string, event: unknown, ctx: unknown) {
      for (const fn of handlers.get(name) ?? []) await fn(event, ctx)
      await flush()
    },
    async busEmit(name: string, payload: unknown) {
      for (const fn of bus.get(name) ?? []) await fn(payload)
      await flush()
    },
    async run(args: string, ctx: ExtensionContext) {
      const cmd = commands.get(YOLO_COMMAND)
      assert.ok(cmd)
      await cmd.handler(args, ctx)
      await flush()
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('parseYoloArgs parses profile, scoped session, status, help, and rejects invalid arguments', () => {
  assert.deepEqual(parseYoloArgs(''), { kind: 'status' })
  assert.deepEqual(parseYoloArgs('  status  '), { kind: 'status' })
  assert.deepEqual(parseYoloArgs('help'), { kind: 'help' })
  assert.deepEqual(parseYoloArgs('on'), { kind: 'profile', enabled: true })
  assert.deepEqual(parseYoloArgs(' OFF '), { kind: 'profile', enabled: false })
  assert.deepEqual(parseYoloArgs('on own'), { kind: 'session', pssArgs: 'on own' })
  assert.deepEqual(parseYoloArgs('ON forwarded'), { kind: 'session', pssArgs: 'on forwarded' })
  assert.deepEqual(parseYoloArgs('on agent reviewer'), { kind: 'session', pssArgs: 'on agent reviewer' })
  assert.deepEqual(parseYoloArgs('off agent Code_Reviewer:1'), {
    kind: 'session',
    pssArgs: 'off agent Code_Reviewer:1',
  })
  for (const invalid of [
    'on; rm -rf /',
    'on agent ../bad',
    'foo',
    'status extra',
    'on own extra',
    'on agent',
  ]) {
    assert.deepEqual(parseYoloArgs(invalid), { kind: 'usage' }, invalid)
  }
})

test('readYoloPreference and writeYoloPreference enforce strict read-only absent, round-trip modes, and symlink/schema rejection', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'yolo-store-'))
  try {
    assert.deepEqual(readYoloPreference(dir), { status: 'absent', enabled: false })
    assert.deepEqual(readdirSync(dir), [], 'reading absent preference must not create files')

    const written = writeYoloPreference(dir, true)
    assert.equal(lstatSync(join(dir, 'preferences')).mode & 0o777, 0o700)
    assert.equal(lstatSync(join(dir, 'preferences', 'yolo')).mode & 0o777, 0o700)
    assert.equal(lstatSync(written).mode & 0o777, 0o600)
    assert.deepEqual(readYoloPreference(dir), { status: 'ok', enabled: true })

    writeYoloPreference(dir, false)
    assert.deepEqual(readYoloPreference(dir), { status: 'ok', enabled: false })

    writeFileSync(written, '{not json', { mode: 0o600 })
    assert.deepEqual(readYoloPreference(dir), { status: 'invalid', enabled: false })

    writeFileSync(written, JSON.stringify({ version: 2, enabled: true }), { mode: 0o600 })
    assert.deepEqual(readYoloPreference(dir), { status: 'invalid', enabled: false })

    writeFileSync(written, ' '.repeat(600), { mode: 0o600 })
    assert.deepEqual(readYoloPreference(dir), { status: 'invalid', enabled: false })

    rmSync(written)
    symlinkSync('/tmp', written)
    assert.deepEqual(readYoloPreference(dir), { status: 'invalid', enabled: false })
    assert.throws(() => writeYoloPreference(dir, true), /Unsafe/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  const symlinkDir = mkdtempSync(join(realpathSync(tmpdir()), 'yolo-sym-'))
  try {
    mkdirSync(join(symlinkDir, 'real'), { mode: 0o700 })
    symlinkSync(join(symlinkDir, 'real'), join(symlinkDir, 'preferences'))
    assert.deepEqual(readYoloPreference(symlinkDir), { status: 'invalid', enabled: false })
    assert.throws(() => writeYoloPreference(symlinkDir, true), /Unsafe/)
  } finally {
    rmSync(symlinkDir, { recursive: true, force: true })
  }
})

test('registerYoloControl handles /mh-yolo commands and guards missing PSS or subagent children', async () => {
  const f = createFixture()
  try {
    const { ctx, notices } = f.makeCtx('rpc', true, 's-cmd')

    await f.run('on', ctx)
    assert.deepEqual(readYoloPreference(f.dir), { status: 'ok', enabled: true })
    assert.deepEqual(f.sent, [
      { text: `/${PSS_AUTO_APPROVE_COMMAND} on`, options: { expandPromptTemplates: true } },
    ])
    assert.match(notices.at(-1)?.text ?? '', /Profile YOLO saved: on/)

    await f.run('on own', ctx)
    assert.deepEqual(readYoloPreference(f.dir), { status: 'ok', enabled: true })
    assert.deepEqual(f.sent.at(-1), {
      text: `/${PSS_AUTO_APPROVE_COMMAND} on own`,
      options: { expandPromptTemplates: true },
    })

    await f.run('', ctx)
    assert.match(notices.at(-1)?.text ?? '', /Mahiro YOLO profile default: on/)
    assert.deepEqual(f.sent.at(-1), {
      text: `/${PSS_AUTO_APPROVE_COMMAND} status`,
      options: { expandPromptTemplates: true },
    })

    await f.run('off', ctx)
    assert.deepEqual(readYoloPreference(f.dir), { status: 'ok', enabled: false })
    assert.deepEqual(f.sent.at(-1), {
      text: `/${PSS_AUTO_APPROVE_COMMAND} off`,
      options: { expandPromptTemplates: true },
    })

    const countBeforeMissing = f.sent.length
    f.setPssLoaded(false)
    await f.run('on', ctx)
    assert.deepEqual(readYoloPreference(f.dir), { status: 'ok', enabled: true })
    assert.equal(f.sent.length, countBeforeMissing, 'must never leak slash command into model prompt')
    assert.equal(notices.at(-1)?.level, 'warning')

    f.setPssLoaded(true)
    f.setSubagent(true)
    const countBeforeChild = f.sent.length
    await f.run('off', ctx)
    assert.equal(f.sent.length, countBeforeChild)
    assert.deepEqual(readYoloPreference(f.dir), { status: 'ok', enabled: true })
    assert.match(notices.at(-1)?.text ?? '', /primary serving session/)
  } finally {
    f.cleanup()
  }
})

test('registerYoloControl auto-applies enabled profile YOLO once per primary session and respects toggles/headless/children', async () => {
  const f = createFixture({ hasPssCommand: true })
  try {
    // 1. Absent preference -> does nothing and creates nothing.
    const sAbsent = f.makeCtx('rpc', true, 's-absent')
    await f.emit('session_start', {}, sAbsent.ctx)
    await f.emit('resources_discover', {}, sAbsent.ctx)
    await f.busEmit('permissions:ready', { sessionId: 's-absent' })
    assert.equal(f.sent.length, 0)
    assert.deepEqual(readYoloPreference(f.dir), { status: 'absent', enabled: false })

    // 2. Enabled preference -> auto-applies once per primary tui/rpc session even if permissions:ready also fires.
    writeYoloPreference(f.dir, true)
    const sRpc = f.makeCtx('rpc', true, 's-rpc')
    await f.emit('session_start', {}, sRpc.ctx)
    await f.emit('resources_discover', {}, sRpc.ctx)
    await f.busEmit('permissions:ready', { sessionId: 's-rpc' })
    assert.deepEqual(f.sent, [
      { text: `/${PSS_AUTO_APPROVE_COMMAND} on`, options: { expandPromptTemplates: true } },
    ])

    // 3. Deferred PSS command registration applies cleanly once permissions:ready fires on a fresh session.
    f.setPssLoaded(false)
    const sLate = f.makeCtx('tui', true, 's-late')
    await f.emit('session_start', {}, sLate.ctx)
    await f.emit('resources_discover', {}, sLate.ctx)
    assert.equal(f.sent.length, 1)
    f.setPssLoaded(true)
    await f.busEmit('permissions:ready', { sessionId: 's-late' })
    assert.equal(f.sent.length, 2)

    // 4. Explicit /mh-yolo off prevents startup hooks in the same session from re-enabling it.
    const sManual = f.makeCtx('rpc', true, 's-manual')
    await f.emit('session_start', {}, sManual.ctx)
    await f.run('off', sManual.ctx)
    const sentAfterManual = f.sent.length
    writeYoloPreference(f.dir, true)
    await f.emit('resources_discover', {}, sManual.ctx)
    await f.busEmit('permissions:ready', { sessionId: 's-manual' })
    assert.equal(f.sent.length, sentAfterManual)

    // 5. Headless and subagent sessions stay silent.
    for (const [mode, hasUI] of [
      ['print', true],
      ['json', true],
      ['rpc', false],
      ['tui', false],
    ] as const) {
      const h = f.makeCtx(mode, hasUI, `headless-${mode}-${hasUI}`)
      await f.emit('session_start', {}, h.ctx)
      await f.emit('resources_discover', {}, h.ctx)
    }
    assert.equal(f.sent.length, sentAfterManual)

    f.setSubagent(true)
    const child = f.makeCtx('rpc', true, 'child-1')
    await f.emit('session_start', {}, child.ctx)
    await f.emit('resources_discover', {}, child.ctx)
    assert.equal(f.sent.length, sentAfterManual)
  } finally {
    f.cleanup()
  }
})
