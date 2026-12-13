import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { nodes } from './kernel/registry.mjs'
import type { KernelRegistry } from './kernel/types.ts'

const nativeDelegationTools = new Set(['subagent', 'get_subagent_result', 'steer_subagent'])
const t3DelegationTools = ['mcp__t3-code__delegate_task', 'mcp__t3-code__orchestrator_capabilities']
const section = 'mahiro_t3_delegation'
const guidance =
  'Native-first guidance applies only when the native delegation tools are exposed. In this T3 Main session they are not exposed: for authorized delegation, use T3 Code’s orchestrator_capabilities and delegate_task as directed by the host. Follow the host’s instructions for route selection, errors and fallback; this does not authorize delegation or replace an exact native role.'

export function registerT3Delegation(pi: ExtensionAPI) {
  const suppressed = new WeakMap<ExtensionContext['sessionManager'], Set<string>>()
  pi.on('before_agent_start', (event, ctx) => {
    const manager = ctx.sessionManager
    if (!(nodes as KernelRegistry).get(manager.getSessionId())?.isPrimarySession(ctx)) return

    // The T3 bridge retries discovery at session_start and reconciles its
    // loadout before prompts. Inspect actual tools, not a launch flag or env.
    const active = pi.getActiveTools()
    const registered = pi.getAllTools()
    const t3Main = t3DelegationTools.every(
      (name) =>
        active.includes(name) && registered.some((tool) => tool.name === name && tool.exposure !== 'hidden'),
    )
    const options = event.systemPromptOptions
    if (!t3Main) {
      const previous = suppressed.get(manager)
      if (!previous) return
      suppressed.delete(manager)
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
