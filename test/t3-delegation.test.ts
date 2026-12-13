import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BeforeAgentStartEvent, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { nodes } from '../lib/kernel/registry.mjs'
import type { KernelNode, KernelRegistry } from '../lib/kernel/types.ts'
import { registerT3Delegation } from '../lib/t3-delegation.ts'

test('only current Pi Main with both active T3 tools suppresses native delegation', () => {
  const id = 't3-delegation-test'
  const manager = { getSessionId: () => id }
  const registry = nodes as KernelRegistry
  registry.set(id, {
    isPrimarySession: (ctx: ExtensionContext) => ctx.sessionManager === manager,
  } as KernelNode)

  const native = ['subagent', 'get_subagent_result', 'steer_subagent']
  const other = ['read', 'bash', 'agent_memory_read', 'mh_orchestrate_dispatch', 'mcp__t3-code__task_status']
  const delegate = 'mcp__t3-code__delegate_task'
  const capabilities = 'mcp__t3-code__orchestrator_capabilities'
  const t3 = [delegate, capabilities]
  let active = [...native, ...other]
  const registered = active.map((name) => ({ name, exposure: 'direct' }))
  let writes = 0
  let before: ((event: BeforeAgentStartEvent, ctx: ExtensionContext) => unknown) | undefined
  registerT3Delegation({
    on(event: string, handler: typeof before) {
      assert.equal(event, 'before_agent_start')
      before = handler
    },
    getActiveTools: () => active,
    getAllTools: () => registered,
    setActiveTools(names: string[]) {
      writes++
      active = names
    },
  } as unknown as ExtensionAPI)
  const run = (sessionManager = manager, forced?: string) => {
    assert.ok(before)
    const options: BeforeAgentStartEvent['systemPromptOptions'] = {
      cwd: '/fixture',
      appendSystemPrompt: '',
      contextFiles: [],
      selectedTools: active.slice(),
      hiddenTools: [],
      toolSnippets: {},
      toolGuidelines: {},
      promptGuidelines: [],
      skills: [],
      sections: { t3_code_orchestration: 'Host routing rules' },
      forceSystemPrompt: forced,
    }
    before({ systemPromptOptions: options } as BeforeAgentStartEvent, { sessionManager } as ExtensionContext)
    return options
  }

  try {
    assert.deepEqual(run().sections, { t3_code_orchestration: 'Host routing rules' })
    assert.deepEqual(active, [...native, ...other])
    assert.equal(writes, 0)

    // Late discovery: one tool, or a registered but inactive second tool, does not count.
    registered.push({ name: delegate, exposure: 'direct' }, { name: capabilities, exposure: 'direct' })
    active.push(delegate)
    run()
    assert.equal(writes, 0)
    active.push(capabilities)
    run({ ...manager })
    assert.equal(writes, 0, 'non-primary manager with the same session ID is unchanged')

    const primary = run(manager, 'Host routing rules\nExisting projected context')
    assert.deepEqual(active, [...other, ...t3])
    assert.equal(writes, 1)
    assert.ok(native.every((name) => registered.some((tool) => tool.name === name)))
    assert.equal(primary.sections.t3_code_orchestration, 'Host routing rules')
    assert.match(primary.sections.mahiro_t3_delegation, /Native-first guidance applies only/)
    assert.ok(primary.forceSystemPrompt?.startsWith('Host routing rules\nExisting projected context\n\n'))
    assert.ok(primary.forceSystemPrompt?.includes(primary.sections.mahiro_t3_delegation))
    run()
    assert.equal(writes, 1, 'repeated prompts do not rewrite the tool selection')

    active = active.filter((name) => name !== capabilities)
    assert.deepEqual(run().sections, { t3_code_orchestration: 'Host routing rules' })
    assert.deepEqual(active, [...other, delegate, ...native])
    assert.equal(writes, 2, 'only the tools previously removed by this policy return')
  } finally {
    registry.delete(id)
  }
})
