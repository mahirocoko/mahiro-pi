import { objectShape, validId } from '../continuity/records.ts'
import { assertCurrent, type MemoryEngineController, type OperationContext } from './engine/controller.ts'
import type { Input, Method, Output } from './engine/protocol.ts'
import { MemoryPublisher } from './engine/publisher.ts'
import { allowedDirectory, allowedPath, ensureTieredFrontmatter } from './engine/schema.ts'
import type { EngineAccess } from './experimental-contracts.ts'
import { memoryFailure } from './reasons.ts'
import { extractFrontmatterAndLinks } from './retrieval.ts'

export interface Draft {
  view: string
  base: string
  configHash: string
  project: string
  deadline: number
}

export interface EditResolveResult {
  context: OperationContext
  access: EngineAccess
  engine: MemoryEngineController
  project: string
  request: <M extends Method>(method: M, input: Input<M>) => Promise<Output<M>>
}

/**
 * Validates and executes an ABI2 `agent_memory_edit` operation, updating
 * enclosing indexes and publishing through `MemoryPublisher` when `commit` is requested.
 */
export async function executeMemoryEdit(params: {
  f: EditResolveResult
  selected: Draft
  args: unknown
  clearPrimaryDraft: () => void
  retirePrimaryUnpublished: (view?: string, stagedFrom?: string, publisher?: MemoryPublisher) => Promise<void>
}) {
  const { f, selected, args, clearPrimaryDraft, retirePrimaryUnpublished } = params
  if (
    !objectShape(args, [
      'path',
      'expectedHash',
      'text',
      'sources',
      'mode',
      'oldText',
      'newText',
      'section',
      'commit',
      'allowShrink',
    ]) ||
    typeof args.path !== 'string' ||
    !(
      typeof args.expectedHash === 'string' ||
      args.expectedHash === null ||
      (args.expectedHash === undefined && args.mode === 'append')
    ) ||
    !(
      typeof args.text === 'string' ||
      args.text === null ||
      (args.text === undefined && (args.mode === 'patch' || args.mode === 'append'))
    ) ||
    !(args.sources === undefined || Array.isArray(args.sources)) ||
    (Array.isArray(args.sources) && args.sources.some((source) => typeof source !== 'string')) ||
    (args.mode !== undefined && !['replace', 'patch', 'append'].includes(args.mode as string)) ||
    (args.oldText !== undefined && typeof args.oldText !== 'string') ||
    (args.newText !== undefined && typeof args.newText !== 'string') ||
    (args.section !== undefined && typeof args.section !== 'string') ||
    (args.commit !== undefined && typeof args.commit !== 'boolean') ||
    (args.allowShrink !== undefined && typeof args.allowShrink !== 'boolean')
  )
    throw memoryFailure('invalid-arguments', 'Invalid memory edit arguments')
  const strippedPath = args.path.startsWith('/') ? args.path.replace(/^\/+/, '') : args.path
  const normalizedPath =
    args.path.startsWith('/') &&
    (allowedPath(strippedPath) || allowedDirectory(strippedPath.replace(/\/+$/, ''), undefined, true))
      ? strippedPath
      : args.path
  const normalizedText =
    args.expectedHash === null &&
    typeof args.text === 'string' &&
    (args.mode === undefined || args.mode === 'replace')
      ? ensureTieredFrontmatter(normalizedPath, args.text)
      : args.text
  const normalizedSources = Array.isArray(args.sources)
    ? [...new Set(args.sources.filter((source): source is string => validId(source)))].sort().slice(0, 32)
    : []
  const result = await f.request('edit', {
    view: selected.view,
    path: normalizedPath,
    ...(args.expectedHash !== undefined ? { expectedHash: args.expectedHash } : {}),
    ...(normalizedText !== undefined ? { text: normalizedText } : {}),
    sources: normalizedSources,
    ...(typeof args.mode === 'string' ? { mode: args.mode as 'replace' | 'patch' | 'append' } : {}),
    ...(typeof args.oldText === 'string' ? { oldText: args.oldText } : {}),
    ...(typeof args.newText === 'string' ? { newText: args.newText } : {}),
    ...(typeof args.section === 'string' ? { section: args.section } : {}),
  })
  if (args.commit === true) {
    if (
      normalizedText !== null &&
      !['Core.md', 'index.md'].includes(normalizedPath) &&
      !normalizedPath.endsWith('/index.md')
    ) {
      const scope = f.access.kind === 'primary' ? undefined : f.project
      const indexEntries: { indexPath: string; targetPath: string; summary: string }[] = []
      const draftTarget = (await f.request('read', {
        view: selected.view,
        selection: { path: normalizedPath, offset: 0, limit: 4096 },
      })) as { text?: string }
      const targetBody =
        typeof draftTarget.text === 'string'
          ? draftTarget.text
          : typeof normalizedText === 'string'
            ? normalizedText
            : undefined
      const description =
        (targetBody ? extractFrontmatterAndLinks(targetBody).description : undefined) ??
        `Maintained memory notes for ${normalizedPath}`
      if (normalizedPath.includes('/')) {
        const dirParts = normalizedPath.slice(0, normalizedPath.lastIndexOf('/')).split('/')
        for (let i = 1; i < dirParts.length; i++) {
          const ancestorDir = dirParts.slice(0, i).join('/')
          const childDir = dirParts.slice(0, i + 1).join('/')
          const ancestorIndex = `${ancestorDir}/index.md`
          const childIndex = `${childDir}/index.md`
          if (allowedPath(ancestorIndex, scope) && allowedPath(childIndex, scope)) {
            indexEntries.push({
              indexPath: ancestorIndex,
              targetPath: childIndex,
              summary: `Index for ${childDir}`,
            })
          }
        }
        const parentIndex = `${dirParts.join('/')}/index.md`
        if (allowedPath(parentIndex, scope)) {
          indexEntries.push({
            indexPath: parentIndex,
            targetPath: normalizedPath,
            summary: description,
          })
        }
      }
      indexEntries.push({
        indexPath: 'index.md',
        targetPath: normalizedPath,
        summary: description,
      })
      for (const { indexPath, targetPath, summary } of indexEntries) {
        const idxFile = (await f.request('read', {
          view: selected.view,
          selection: { path: indexPath, offset: 0, limit: 4096 },
        })) as { missing?: boolean; hash?: string | null; text?: string }
        if (idxFile.missing) {
          const title = indexPath.endsWith('/index.md')
            ? `${indexPath.slice(0, -'/index.md'.length)} index`
            : 'Index'
          await f.request('edit', {
            view: selected.view,
            path: indexPath,
            expectedHash: null,
            text: `# ${title}\n\n- [[${targetPath}]] — ${summary}\n`,
            sources: normalizedSources,
          })
        } else if (
          idxFile.hash &&
          typeof idxFile.text === 'string' &&
          !idxFile.text.includes(`[[${targetPath}]]`)
        ) {
          await f.request('edit', {
            view: selected.view,
            path: indexPath,
            expectedHash: idxFile.hash,
            text: `- [[${targetPath}]] — ${summary}`,
            sources: normalizedSources,
            mode: 'append',
          })
        }
      }
    }
    await f.request('ready', { view: selected.view })
    if (f.access.kind === 'worker') {
      assertCurrent(f.context)
      f.access.value.ready = true
      return {
        path: normalizedPath,
        ...result,
        draft: false,
        readyForIntegration: true,
        activeContextChanged: false,
      }
    }
    let prepared: Output<'prepare'>
    let published: Awaited<ReturnType<MemoryPublisher['publish']>>
    const publisher = new MemoryPublisher(f.engine)
    try {
      prepared = await f.request('prepare', {
        view: selected.view,
        reviewed: [],
        retainIfBlocked: true,
        ...(args.allowShrink === true ? { allowShrink: true } : {}),
      })
      clearPrimaryDraft()
      if (!('plan' in prepared)) return { path: normalizedPath, ...result, ...prepared }
      published = await publisher.publish(prepared.plan, f.context)
    } catch (error) {
      clearPrimaryDraft()
      await retirePrimaryUnpublished(selected.view, undefined, publisher)
      throw error
    }
    if (published.stage !== 'reconciled_committed') {
      await retirePrimaryUnpublished(selected.view, undefined, publisher)
      throw Error('Publication unavailable; proposal retained')
    }
    return {
      path: normalizedPath,
      ...result,
      draft: false,
      committed: true,
      revision: published.revision,
      changed: prepared.plan.changes.filter((change) => change.path !== '.memory.json').length,
      contextActivation: 'next-primary-request',
    }
  }
  return { path: normalizedPath, ...result, draft: true, activeContextChanged: false }
}

/**
 * Validates and finalizes an ABI2 `agent_memory_commit` call, marking worker drafts
 * ready for parent integration or publishing primary drafts to HEAD.
 */
export async function executeMemoryCommit(params: {
  f: EditResolveResult
  selected: Draft
  args: unknown
  clearPrimaryDraft: () => void
  retirePrimaryUnpublished: (view?: string, stagedFrom?: string, publisher?: MemoryPublisher) => Promise<void>
}) {
  const { f, selected, args, clearPrimaryDraft, retirePrimaryUnpublished } = params
  if (
    !objectShape(args, ['revision', 'allowShrink']) ||
    typeof args.revision !== 'string' ||
    (args.allowShrink !== undefined && typeof args.allowShrink !== 'boolean')
  )
    throw Error('Expected base revision')
  if (args.revision !== selected.base) throw memoryFailure('CAS', 'Expected base revision')
  await f.request('ready', { view: selected.view })
  if (f.access.kind === 'worker') {
    assertCurrent(f.context)
    f.access.value.ready = true
    return { readyForIntegration: true, activeContextChanged: false }
  }
  let prepared: Output<'prepare'>
  let result: Awaited<ReturnType<MemoryPublisher['publish']>>
  const publisher = new MemoryPublisher(f.engine)
  try {
    prepared = await f.request('prepare', {
      view: selected.view,
      reviewed: [],
      retainIfBlocked: true,
      ...(args.allowShrink === true ? { allowShrink: true } : {}),
    })
    clearPrimaryDraft()
    if (!('plan' in prepared)) return prepared
    result = await publisher.publish(prepared.plan, f.context)
  } catch (error) {
    clearPrimaryDraft()
    await retirePrimaryUnpublished(selected.view, undefined, publisher)
    throw error
  }
  if (result.stage !== 'reconciled_committed') {
    await retirePrimaryUnpublished(selected.view, undefined, publisher)
    throw Error('Publication unavailable; proposal retained')
  }
  return {
    revision: result.revision,
    changed: prepared.plan.changes.filter((change) => change.path !== '.memory.json').length,
    contextActivation: 'next-primary-request',
  }
}
