import type { ExtensionContext, ToolInfo } from '@earendil-works/pi-coding-agent'
import type { SubagentsService } from '@gotgenes/pi-subagents'
import type { ManagedMemoryABI } from '../agent-memory/experimental-contracts.ts'
import type { IGuardNode } from '../continuity/runtime.ts'
import type { OwnUIOwner } from '../claude-ui-owner.ts'
import type { UsageOwner } from '../usage-owner.ts'

type Operation = 'read' | 'write'
type Tool = ToolInfo | undefined
interface StateABI {
  version: number
  generation: object
  assertAccess(tool: Tool, ctx: ExtensionContext, root: string, operation?: Operation): void
  authorize(
    tool: Tool,
    ctx: ExtensionContext,
    root: string,
    operation?: Operation,
    signal?: AbortSignal,
  ): Promise<void>
}
export interface KernelNode {
  generation: object
  healthy(): boolean
  ownsContext(ctx: Pick<ExtensionContext, 'sessionManager'>): boolean
  ownsChildControlTool?(manager: object, tool: Tool): boolean
  context: { finalArgs<T>(name: string, input: T, ctx: ExtensionContext): Promise<T> }
  execution?: {
    finalArgs(
      name: string,
      input: Record<string, unknown>,
      ctx: ExtensionContext,
    ): Promise<Record<string, unknown>>
  }
  guard?: { healthy(): boolean }
  isPrimarySession(ctx: Pick<ExtensionContext, 'sessionManager'> & { signal?: AbortSignal }): boolean
  rtk: {
    assertAccess(tool: Tool, ctx: ExtensionContext, root: string, operation?: string): void
    transform: ReturnType<typeof import('../rtk.ts').registerRTK>['transform']
  }
  ownUI: OwnUIOwner
  usage: UsageOwner
  goal: StateABI
  managedMemory: ManagedMemoryABI & { permission(root: string): string }
  continuity: IGuardNode['continuity'] & { learningPermission(root: string): string }
}
interface MemoryLease {
  ownerId: string
  generation: object
  root: string
  jobId: string
  service: SubagentsService
  value: Parameters<ManagedMemoryABI['bindWorker']>[4]
  active(): boolean
  version: 1 | 2
  parentTool: NonNullable<Tool>
  parentContext: ExtensionContext
}
export type KernelRegistry = Map<string, KernelNode> & {
  nativeChildren?: Set<string>
  nativeParents?: Map<string, string>
  memoryLeases?: Map<string, MemoryLease>
}
