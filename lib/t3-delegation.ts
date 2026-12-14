import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { nodes } from './kernel/registry.mjs'
import type { KernelRegistry } from './kernel/types.ts'

const nativeDelegationTools = new Set(['subagent', 'get_subagent_result', 'steer_subagent'])
export const t3DispatchTool = 'mcp__t3-code__delegate_task'
const t3DelegationTools = [t3DispatchTool, 'mcp__t3-code__orchestrator_capabilities']

export function t3DelegationActive(pi: ExtensionAPI) {
  const active = pi.getActiveTools()
  const registered = pi.getAllTools()
  return t3DelegationTools.every(
    (name) =>
      active.includes(name) && registered.some((tool) => tool.name === name && tool.exposure !== 'hidden'),
  )
}
const section = 'mahiro_t3_delegation'
const guidance = [
  'Native-first guidance applies only when native delegation tools are exposed. In T3 Main, host instructions take priority; this guidance grants no authority and does not replace exact native roles.',
  'The default T3 Pi Main (GPT-6.3 Astra, medium) handles small fixes itself.',
  'When authorized delegation is warranted, check orchestrator_capabilities as directed by the host, honor explicit overrides, and use delegate_task with target.providerInstanceId: pi and explicit target.model and target.options.thinking:',
  '- openai-codex/gpt-6.2-sol: medium for implementation; high for complex implementation or high-risk review.',
  '- openai-codex/gpt-6.1-terra: medium for exploration; high for routine review.',
  '- openai-codex/gpt-6.3-astra: high only for hard unresolved decisions.',
  'Report unavailable routes without silently falling back. Main can independently verify delegated edits; use a separate reviewer for code Main wrote.',
].join('\n')

export function registerT3Delegation(pi: ExtensionAPI) {
  const suppressed = new WeakMap<ExtensionContext['sessionManager'], Set<string>>()
  pi.on('before_agent_start', (event, ctx) => {
    const manager = ctx.sessionManager
    if (!(nodes as KernelRegistry).get(manager.getSessionId())?.isPrimarySession(ctx)) return

    // The T3 bridge retries discovery at session_start and reconciles its
    // loadout before prompts. Inspect actual tools, not a launch flag or env.
    const active = pi.getActiveTools()
    const options = event.systemPromptOptions
    if (!t3DelegationActive(pi)) {
      const previous = suppressed.get(manager)
      if (!previous) return
      suppressed.delete(manager)
      const registered = pi.getAllTools()
      const restore = [...previous].filter(
        (name) =>
          !active.includes(name) &&
          registered.some((tool) => tool.name === name && tool.exposure !== 'hidden'),
      )
      if (restore.length) pi.setActiveTools([...active, ...restore])
      return
    }

    const remove = active.filter((name) => nativeDelegationTools.has(name))
    if (remove.length) {
      const previous = suppressed.get(manager) ?? new Set<string>()
      for (const name of remove) previous.add(name)
      suppressed.set(manager, previous)
      pi.setActiveTools(active.filter((name) => !nativeDelegationTools.has(name)))
    }
    options.sections[section] = guidance
    // Primary memory can already have flattened the structured prompt. Keep
    // that text and the host's instructions intact; append only our guidance.
    if (options.forceSystemPrompt !== undefined)
      options.forceSystemPrompt += `\n\n<${section}>\n${guidance}\n</${section}>`
  })
}
