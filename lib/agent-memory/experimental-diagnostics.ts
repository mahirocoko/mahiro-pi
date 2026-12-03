import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import { assertCurrent, type MemoryEngineController, type OperationContext } from './engine/controller.ts'
import { executorDrained } from './engine/executor.ts'
import { memoryPolicyStatus } from './engine/policy.ts'
import type { Output } from './engine/protocol.ts'
import type { EngineAccess, MemoryABIV2 } from './experimental-contracts.ts'
import { memoryFailure } from './reasons.ts'

export interface DiagnosticOwnerResult {
  abi: MemoryABIV2
  tool: Parameters<MemoryABIV2['authorize']>[0]
  root: string
  context: OperationContext
  access: EngineAccess
  engine: MemoryEngineController
  barrier: () => Promise<Output<'config'>>
}

/**
 * Owns idle primary ABI2 storage diagnostics: count-only capacity diagnostics,
 * budget recovery preflight, and retained-draft classification preview.
 */
export function createDiagnosticsCoordinator(deps: {
  isBusy: () => boolean
  owner: (
    ctx: ExtensionContext,
    name: string,
    operation: 'read' | 'write',
    signal?: AbortSignal,
  ) => DiagnosticOwnerResult
}) {
  const capacityDiagnostic = async (ctx: ExtensionContext, signal?: AbortSignal) => {
    signal?.throwIfAborted()
    ctx.signal?.throwIfAborted()
    if (!ctx.isIdle() || deps.isBusy()) throw Error('Idle ABI2 primary capacity diagnostic required')
    const leaf = ctx.sessionManager.getLeafId()
    const f = deps.owner(ctx, 'agent_memory_manage', 'read', signal ?? ctx.signal)
    const current = f.context.current
    f.context.current = (targets) => {
      signal?.throwIfAborted()
      ctx.signal?.throwIfAborted()
      return ctx.isIdle() && !deps.isBusy() && ctx.sessionManager.getLeafId() === leaf && current(targets)
    }
    assertCurrent(f.context)
    await f.abi.authorize(f.tool, ctx, f.root, 'read')
    assertCurrent(f.context)
    if (f.access.kind !== 'primary' || !f.abi.isPrimarySession(ctx))
      throw Error('Primary capacity diagnostic required')
    // This fallback diagnoses private metadata capacity. It does not walk the
    // session branch. The child still rechecks config/HEAD and every private
    // metadata target under current authority.
    const result = await f.engine.request('capacityDiagnostic', {}, f.context)
    assertCurrent(f.context)
    return result
  }

  const budgetDiagnostic = async (ctx: ExtensionContext, signal?: AbortSignal) => {
    signal?.throwIfAborted()
    ctx.signal?.throwIfAborted()
    const leaf = ctx.sessionManager.getLeafId()
    const f = deps.owner(ctx, 'agent_memory_manage', 'read', signal ?? ctx.signal)
    const current = f.context.current
    f.context.current = (targets) => ctx.sessionManager.getLeafId() === leaf && current(targets)
    assertCurrent(f.context)
    await f.abi.authorize(f.tool, ctx, f.root, 'read')
    assertCurrent(f.context)
    if (f.access.kind !== 'primary' || !f.abi.isPrimarySession(ctx))
      throw Error('Primary budget diagnostic required')
    const before = await f.barrier()
    const preflight = await f.engine.request('upgradePreflight', {}, f.context)
    const policyOperation = await memoryPolicyStatus(f.engine, f.context, preflight.pendingOperations)
    const after = await f.barrier()
    const final = await f.engine.request('upgradePreflight', {}, f.context)
    if (
      before.configHash !== after.configHash ||
      before.configHash !== preflight.configHash ||
      preflight.configHash !== final.configHash ||
      preflight.revision !== final.revision ||
      JSON.stringify(preflight.pendingOperations) !== JSON.stringify(final.pendingOperations)
    )
      throw memoryFailure('CAS', 'Budget diagnostic state changed')
    assertCurrent(f.context)
    return {
      kind: 'abi2-budget-recovery-diagnostic' as const,
      revision: preflight.revision,
      configHash: preflight.configHash,
      configuredBudget: {
        coreBytes: before.config.coreBytes,
        indexBytes: before.config.indexBytes,
        fileBytes: before.config.fileBytes,
        totalBytes: before.config.totalBytes,
      },
      pendingOperations: preflight.pendingOperations.map((operation) => ({
        ...operation,
        // Process-local observation only: never lock ownership or release authority.
        processLocalExecutor: executorDrained(f.root, operation.id, operation.digest)
          ? ('drained' as const)
          : ('unavailable' as const),
      })),
      policyOperation,
      association: 'sequential-non-atomic' as const,
      configuredHealth: 'uncertified' as const,
    }
  }

  const retainedDraftPreview = async (ctx: ExtensionContext, signal?: AbortSignal) => {
    signal?.throwIfAborted()
    ctx.signal?.throwIfAborted()
    if (!ctx.isIdle() || deps.isBusy()) throw Error('Idle ABI2 primary retained draft preview required')
    const leaf = ctx.sessionManager.getLeafId()
    const f = deps.owner(ctx, 'agent_memory_manage', 'read', signal ?? ctx.signal)
    const current = f.context.current
    f.context.current = (targets) => {
      signal?.throwIfAborted()
      ctx.signal?.throwIfAborted()
      return ctx.isIdle() && !deps.isBusy() && ctx.sessionManager.getLeafId() === leaf && current(targets)
    }
    assertCurrent(f.context)
    await f.abi.authorize(f.tool, ctx, f.root, 'read')
    assertCurrent(f.context)
    if (f.access.kind !== 'primary' || !f.abi.isPrimarySession(ctx))
      throw Error('Primary retained draft preview required')
    // Classification only. It does not archive, unlink, or prove another controller is idle.
    const result = await f.engine.request('retainedDraftPreview', {}, f.context)
    assertCurrent(f.context)
    return result
  }

  return {
    capacityDiagnostic,
    budgetDiagnostic,
    retainedDraftPreview,
  }
}
