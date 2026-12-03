import assert from 'node:assert/strict'
import test from 'node:test'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import {
  formatPermissionPolicyStatus,
  PERMISSION_STATUS_KEY,
  registerPermissionStatus,
} from '../lib/permission-status.ts'

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

function mockPi() {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>()
  const bus = new Map<string, Array<(payload: unknown) => unknown>>()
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
  } as unknown as ExtensionAPI
  return {
    pi,
    async emit(name: string, event: unknown, ctx: unknown) {
      for (const fn of handlers.get(name) ?? []) await fn(event, ctx)
      await flush()
    },
    async busEmit(name: string, payload: unknown) {
      for (const fn of bus.get(name) ?? []) await fn(payload)
      await flush()
    },
  }
}

function mockCtx(mode: 'rpc' | 'tui' | 'print' | 'json', hasUI: boolean, sessionId = 's1') {
  const calls: Array<[string, string | undefined]> = []
  const ctx = {
    mode,
    hasUI,
    sessionManager: { getSessionId: () => sessionId },
    ui: {
      setStatus(key: string, value: string | undefined) {
        calls.push([key, value])
      },
    },
  } as unknown as ExtensionContext
  return { ctx, calls }
}

test('formatPermissionPolicyStatus formats all PSS default postures', () => {
  assert.equal(
    formatPermissionPolicyStatus({ universal: 'allow', externalDirectory: 'allow', bash: 'allow' }),
    '⚡ Auto-allow',
  )
  assert.equal(
    formatPermissionPolicyStatus({ universal: 'allow', externalDirectory: 'ask', bash: 'allow' }),
    '⚡ Auto-allow (cwd)',
  )
  assert.equal(
    formatPermissionPolicyStatus({ universal: 'deny', externalDirectory: 'deny', bash: 'deny' }),
    '🔒 Policy deny',
  )
  assert.equal(
    formatPermissionPolicyStatus({ universal: 'allow', externalDirectory: 'allow', bash: 'allow' }, 'rpc'),
    'Auto-allow',
  )
  assert.equal(
    formatPermissionPolicyStatus({ universal: 'allow', externalDirectory: 'ask', bash: 'allow' }, 'rpc'),
    'Auto-allow (cwd)',
  )
  assert.equal(
    formatPermissionPolicyStatus({ universal: 'deny', externalDirectory: 'deny', bash: 'deny' }, 'rpc'),
    'Policy deny',
  )
  assert.equal(
    formatPermissionPolicyStatus({ universal: 'ask', externalDirectory: 'ask', bash: 'ask' }),
    undefined,
  )
  assert.equal(
    formatPermissionPolicyStatus({ universal: 'allow', externalDirectory: 'allow', bash: 'ask' }),
    undefined,
  )
})

test('registerPermissionStatus publishes in rpc and tui, updates across turns, and clears on shutdown', async () => {
  let state = { '*': 'allow', external_directory: 'ask', bash: 'allow' }
  const { pi, emit, busEmit } = mockPi()
  registerPermissionStatus(pi, {
    resolveService: () => ({
      checkPermission: () => ({ toolName: '*', state: 'allow', source: 'default', origin: 'global' }),
      getToolPermission: (tool: string) =>
        (state[tool as keyof typeof state] ?? 'ask') as 'allow' | 'ask' | 'deny',
    }),
  })

  const rpc = mockCtx('rpc', true, 'rpc-1')
  await emit('session_start', {}, rpc.ctx)
  assert.deepEqual(rpc.calls, [[PERMISSION_STATUS_KEY, 'Auto-allow (cwd)']])

  state = { '*': 'allow', external_directory: 'allow', bash: 'allow' }
  await emit('before_agent_start', {}, rpc.ctx)
  assert.equal(rpc.calls.at(-1)?.[1], 'Auto-allow')

  await emit('before_agent_start', {}, rpc.ctx)
  assert.equal(rpc.calls.length, 2, 'unchanged policy avoids redundant setStatus calls')

  state = { '*': 'deny', external_directory: 'ask', bash: 'deny' }
  await emit('resources_discover', {}, rpc.ctx)
  assert.equal(rpc.calls.at(-1)?.[1], 'Policy deny')

  state = { '*': 'ask', external_directory: 'ask', bash: 'ask' }
  await busEmit('permissions:ready', { sessionId: 'other-session' })
  assert.equal(rpc.calls.at(-1)?.[1], 'Policy deny', 'unrelated permissions:ready is ignored')

  await busEmit('permissions:ready', { sessionId: 'rpc-1' })
  assert.deepEqual(rpc.calls.at(-1), [PERMISSION_STATUS_KEY, undefined])

  await emit('session_shutdown', {}, rpc.ctx)
  assert.deepEqual(rpc.calls.at(-1), [PERMISSION_STATUS_KEY, undefined])

  state = { '*': 'allow', external_directory: 'allow', bash: 'allow' }
  const tui = mockCtx('tui', true, 'tui-1')
  await emit('session_start', {}, tui.ctx)
  assert.deepEqual(tui.calls, [[PERMISSION_STATUS_KEY, '⚡ Auto-allow']])
})

test('registerPermissionStatus stays silent in headless/no-UI modes, missing PSS, and stale generations', async () => {
  const { pi, emit } = mockPi()
  let resolveSlow!: (value: undefined) => void
  let callCount = 0
  registerPermissionStatus(pi, {
    resolveService: (sessionId) => {
      callCount++
      if (sessionId === 'slow') {
        return new Promise<undefined>((resolve) => {
          resolveSlow = resolve
        })
      }
      return {
        checkPermission: () => ({ toolName: '*', state: 'allow', source: 'default', origin: 'global' }),
        getToolPermission: () => 'allow',
      }
    },
  })

  for (const [mode, hasUI] of [
    ['print', true],
    ['json', true],
    ['rpc', false],
    ['tui', false],
  ] as const) {
    const headless = mockCtx(mode, hasUI, `${mode}-${hasUI}`)
    await emit('session_start', {}, headless.ctx)
    await emit('before_agent_start', {}, headless.ctx)
    await emit('session_shutdown', {}, headless.ctx)
    assert.deepEqual(headless.calls, [], `${mode}/${hasUI} stays silent`)
  }
  assert.equal(callCount, 0)

  const slow = mockCtx('rpc', true, 'slow')
  const fast = mockCtx('rpc', true, 'fast')
  await emit('session_start', {}, slow.ctx)
  await emit('session_start', {}, fast.ctx)
  resolveSlow(undefined)
  await flush()
  assert.deepEqual(slow.calls, [[PERMISSION_STATUS_KEY, undefined]])
  assert.deepEqual(fast.calls, [[PERMISSION_STATUS_KEY, 'Auto-allow']])
})
