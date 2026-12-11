import { uuidPattern } from './engine/schema.ts'

export type MemoryFailureKind =
  | 'projection-unavailable'
  | 'worker-conflict'
  | 'worker-deadline'
  | 'worker-integration-unavailable'
  | 'worker-not-ready'
  | 'worker-unsuccessful'
  | 'episode-capacity'
  | 'episode-or-writer-unavailable'

const failureMessages: Record<MemoryFailureKind, string> = {
  'projection-unavailable':
    'Managed memory projection unavailable; check /mh-memory status before relying on stale memory context.',
  'worker-conflict':
    'Background memory reflection could not merge its changes; proposal retained. Run /mh-memory conflicts from the proposal’s project to see the affected files and why they conflict.',
  'worker-deadline':
    'Background memory reflection timed out before completion; unreviewed episodes remain queued. Run /mh-memory status to inspect.',
  'worker-integration-unavailable':
    'Background memory integration failed; run /mh-memory status or /mh-memory doctor to check blockers.',
  'worker-not-ready':
    'Background memory writer finished without committing a ready proposal; run /mh-memory status to inspect.',
  'worker-unsuccessful':
    'Background memory reflection ended unsuccessfully; unreviewed episodes remain queued. Run /mh-memory status to inspect.',
  'episode-capacity':
    'Managed memory episode backlog is full (256 unreviewed records); run /mh-memory dream or /mh-memory cleanup.',
  'episode-or-writer-unavailable':
    'Background memory episode observation or writer dispatch failed; run /mh-memory status to inspect.',
}

/** Fixed, privacy-safe warning text for persistent background memory failures. */
export function formatMemoryFailureNotice(kind: MemoryFailureKind, target?: string): string {
  if (kind === 'worker-conflict' && target && uuidPattern.test(target))
    return `Background memory reflection could not merge its changes; proposal retained. Run /mh-memory conflicts ${target} to see the affected files and why they conflict.`
  return failureMessages[kind]
}

export interface MemoryFailureNoticeTracker {
  report(scope: string, kind: MemoryFailureKind, target?: string): string | null
  clear(scope?: string): void
}

/** Deduplicates repeated background memory failures per scope until cleared by recovery or reset. */
export function createMemoryFailureNoticeTracker(): MemoryFailureNoticeTracker {
  const reported = new Map<string, MemoryFailureKind>()
  return {
    report(scope: string, kind: MemoryFailureKind, target?: string): string | null {
      if (reported.get(scope) === kind) return null
      reported.set(scope, kind)
      return formatMemoryFailureNotice(kind, target)
    },
    clear(scope?: string): void {
      if (scope === undefined) {
        reported.clear()
        return
      }
      reported.delete(scope)
    },
  }
}
