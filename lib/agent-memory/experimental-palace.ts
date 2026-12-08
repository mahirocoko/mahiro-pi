import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import { createLearnedSkillReader } from '../agent-skill-learning/view.ts'
import { bytes } from '../continuity/records.ts'
import { type PalaceRenderInput, renderAbi2PalacePage } from '../palace-render/abi2-page.ts'
import { assertCurrent, type OperationContext } from './engine/controller.ts'
import { atomicPrivate } from './engine/io.ts'
import type { Input, Method, Output } from './engine/protocol.ts'
import type { EngineAccess, MemoryABIV2 } from './experimental-contracts.ts'
import type { RuntimeBinding } from './experimental-status.ts'
import { buildMemoryInvocationContext, type MemoryProjectionReceipt } from './invocation-context.ts'
import type { KnowledgeHistory } from './knowledge-history.ts'
import { buildPalaceDiagnostic } from './palace-diagnostic.ts'
import { buildPalaceHandoff } from './palace-handoff.ts'
import type { PalaceStructureFile } from './palace-structure.ts'
import { memoryFailure, memoryFailureCode } from './reasons.ts'
import { sameSessionAnchor, type SessionAnchor } from './session-branch.ts'

export interface PalaceResolveResult {
  abi: MemoryABIV2
  context: OperationContext
  access: EngineAccess
  project: string
  configHash: string
  barrier: () => Promise<Output<'config'>>
  request: <M extends Method>(method: M, input: Input<M>) => Promise<Output<M>>
}

interface PalaceViewerCapture {
  handoff: PalaceRenderInput
  token: number
  binding: RuntimeBinding
  admission: number
  branch: SessionAnchor
  project: string
  revision: string
  configHash: string
  ledgerDigest: string
  exportDigest: string
  historyAvailable: boolean
  historyJson: string | undefined
  files: PalaceStructureFile[]
}

interface PalaceViewerOpening {
  abort: AbortController
  done: Promise<void>
  finish(): void
}

function openSystemBrowser(url: string) {
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]]
  const child = spawn(command, args, { shell: false, stdio: 'ignore', detached: true })
  child.on('error', () => {})
  child.unref()
}

/**
 * Owns ABI2 Palace invocation capture, history reads, and guarded persistent
 * HTML export for the interactive primary session.
 */
export function createPalaceViewerCoordinator(deps: {
  config: { openBrowser?: (url: string, filePath?: string) => void | Promise<void> }
  isActive: () => boolean
  getEpoch: () => number
  getBinding: () => RuntimeBinding | undefined
  getAdmissionSerial: () => number
  isBusy: () => boolean
  getProjectionReceipt: () =>
    | (MemoryProjectionReceipt & { binding: RuntimeBinding; token: number; project: string })
    | undefined
  cancelJob: () => void
  branch: (ctx: ExtensionContext, anchor?: SessionAnchor, guard?: () => void) => Promise<SessionAnchor>
  resolve: (
    ctx: ExtensionContext,
    name: string,
    operation: 'read' | 'write',
    signal?: AbortSignal,
  ) => Promise<PalaceResolveResult>
}) {
  const { config } = deps
  let viewerSerial = 0
  let viewerOpening: PalaceViewerOpening | undefined

  const closeViewer = async (): Promise<boolean> => {
    const opening = viewerOpening
    if (opening) {
      viewerOpening = undefined
      opening.abort.abort()
      viewerSerial++
      await opening.done
    }
    return Boolean(opening)
  }

  const captureInvocation = async (ctx: ExtensionContext, combined = false) => {
    if (!ctx.isIdle() || deps.isBusy()) throw Error('Idle ABI2 primary invocation context required')
    const exactBranch = await deps.branch(ctx)
    const token = deps.getEpoch()
    const ownBinding = deps.getBinding()
    const f = await deps.resolve(ctx, 'agent_memory_manage', 'read', ctx.signal)
    if (
      f.access.kind !== 'primary' ||
      !f.abi.isPrimarySession(ctx) ||
      !ownBinding ||
      ownBinding !== deps.getBinding()
    )
      throw Error('Primary invocation context required')
    const status = await f.request('status', {})
    const palaceReply = combined
      ? await f.request('palaceStructure', { project: f.project, expectedConfigHash: f.configHash })
      : undefined
    const receipt = deps.getProjectionReceipt()
    let usage: unknown
    let systemPrompt: unknown
    try {
      usage = ctx.getContextUsage()
    } catch {
      usage = undefined
    }
    try {
      systemPrompt = ctx.getSystemPrompt()
    } catch {
      systemPrompt = undefined
    }
    if (!sameSessionAnchor(ctx, exactBranch))
      throw memoryFailure('branch', 'Invocation context changed during capture')
    const finalStatus = combined ? await f.request('status', {}) : undefined
    const finalConfig = await f.barrier()
    if (finalStatus && finalStatus.revision !== status.revision)
      throw memoryFailure('CAS', 'Palace revision mismatch during capture')
    if (finalConfig.configHash !== f.configHash)
      throw memoryFailure('CAS', 'Invocation configuration changed during capture')
    if (
      token !== deps.getEpoch() ||
      ownBinding !== deps.getBinding() ||
      !ctx.isIdle() ||
      deps.isBusy() ||
      !sameSessionAnchor(ctx, exactBranch)
    )
      throw memoryFailure('branch', 'Invocation context changed during capture')
    assertCurrent(f.context)
    const projection =
      receipt &&
      receipt.binding === ownBinding &&
      receipt.token === token &&
      receipt.project === f.project &&
      receipt.configHash === f.configHash
        ? {
            revision: receipt.revision,
            configHash: receipt.configHash,
            capturedAt: receipt.capturedAt,
            emittedBlockUtf8Bytes: receipt.emittedBlockUtf8Bytes,
          }
        : undefined
    const context = buildMemoryInvocationContext({
      revision: status.revision,
      configHash: f.configHash,
      model: ctx.model,
      usage,
      systemPrompt,
      projection,
    })
    if (combined) {
      if (!palaceReply) throw Error('Palace diagnostic unavailable')
      return buildPalaceDiagnostic(context, palaceReply)
    }
    return context
  }

  const knowledgeHistory = async (ctx: ExtensionContext, offset: number) => {
    if (!ctx.isIdle() || deps.isBusy()) throw Error('Idle ABI2 primary history required')
    const exactBranch = await deps.branch(ctx)
    const token = deps.getEpoch()
    const ownBinding = deps.getBinding()
    const serial = deps.getAdmissionSerial()
    const f = await deps.resolve(ctx, 'agent_memory_manage', 'read', ctx.signal)
    if (
      f.access.kind !== 'primary' ||
      !f.abi.isPrimarySession(ctx) ||
      !ownBinding ||
      ownBinding !== deps.getBinding()
    )
      throw Error('Primary history required')
    const current = f.context.current
    f.context.current = (targets) => serial === deps.getAdmissionSerial() && current(targets)
    const status = await f.request('status', {})
    const result = await f.request('knowledgeHistory', {
      project: f.project,
      expectedRevision: status.revision,
      expectedConfigHash: f.configHash,
      offset,
    })
    const finalStatus = await f.request('status', {})
    const finalConfig = await f.barrier()
    if (finalStatus.revision !== status.revision || finalConfig.configHash !== f.configHash)
      throw memoryFailure('CAS', 'History binding changed')
    if (
      token !== deps.getEpoch() ||
      ownBinding !== deps.getBinding() ||
      !ctx.isIdle() ||
      deps.isBusy() ||
      !sameSessionAnchor(ctx, exactBranch)
    )
      throw memoryFailure('branch', 'History invocation changed')
    assertCurrent(f.context)
    return result
  }

  const capturePalaceViewer = async (
    ctx: ExtensionContext,
    signal: AbortSignal,
  ): Promise<PalaceViewerCapture> => {
    if (signal.aborted || !ctx.isIdle() || deps.isBusy())
      throw Error('Idle ABI2 primary Palace viewer required')
    const exactBranch = await deps.branch(ctx)
    const token = deps.getEpoch()
    const ownBinding = deps.getBinding()
    const serial = deps.getAdmissionSerial()
    const f = await deps.resolve(ctx, 'agent_memory_manage', 'read', signal)
    if (
      f.access.kind !== 'primary' ||
      !f.abi.isPrimarySession(ctx) ||
      !ownBinding ||
      ownBinding !== deps.getBinding()
    )
      throw Error('Primary Palace viewer required')
    const current = f.context.current
    f.context.current = (targets) =>
      !signal.aborted && serial === deps.getAdmissionSerial() && current(targets)
    const status = await f.request('status', {})
    const palace = await f.request('palaceStructure', {
      project: f.project,
      expectedConfigHash: f.configHash,
      includeBodies: false,
    })
    if (palace.revision !== status.revision || palace.configHash !== f.configHash)
      throw memoryFailure('CAS', 'Palace viewer binding changed during capture')
    let history: KnowledgeHistory | undefined
    try {
      history = await f.request('knowledgeHistory', {
        project: f.project,
        expectedRevision: status.revision,
        expectedConfigHash: f.configHash,
        offset: 0,
      })
    } catch (error) {
      if (memoryFailureCode(error).readInvalidation !== 'forgetting') throw error
    }
    const receipt = deps.getProjectionReceipt()
    let usage: unknown
    let systemPrompt: unknown
    try {
      usage = ctx.getContextUsage()
    } catch {
      usage = undefined
    }
    try {
      systemPrompt = ctx.getSystemPrompt()
    } catch {
      systemPrompt = undefined
    }
    const files: PalaceStructureFile[] = []
    let offset = 0
    while (true) {
      const page = await f.request('palaceExport', {
        project: f.project,
        expectedRevision: status.revision,
        expectedConfigHash: f.configHash,
        offset,
      })
      if (
        page.revision !== status.revision ||
        page.configHash !== f.configHash ||
        !page.files ||
        page.total < files.length + page.files.length ||
        (page.files.length === 0 && page.nextOffset !== undefined)
      )
        throw Error('Palace export metadata mismatch')
      files.push(...page.files)
      if (page.nextOffset === undefined) {
        if (files.length !== page.total) throw Error('Palace export incomplete')
        break
      }
      if (page.nextOffset !== files.length) throw Error('Palace export page mismatch')
      offset = page.nextOffset
    }
    if (files.length) {
      let bodyOffset = 0
      let bodyCharOffset = 0
      let activeParts: string[] = []
      let activeHash: string | undefined
      let activeTotalCharacters: number | undefined
      let activeCharsRead = 0
      while (true) {
        const page = await f.request('palaceExport', {
          project: f.project,
          expectedRevision: status.revision,
          expectedConfigHash: f.configHash,
          offset: bodyOffset,
          characterOffset: bodyCharOffset,
          mode: 'bodies',
        })
        if (
          page.revision !== status.revision ||
          page.configHash !== f.configHash ||
          page.total !== files.length ||
          !page.chunks?.length
        )
          throw Error('Palace export body mismatch')
        let expectedOffset = bodyOffset
        let expectedCharOffset = bodyCharOffset
        for (const chunk of page.chunks) {
          const target = files[chunk.offset]
          if (
            !target ||
            chunk.offset !== expectedOffset ||
            chunk.characterOffset !== expectedCharOffset ||
            chunk.path !== target.path
          )
            throw Error('Palace export body mismatch')
          if (chunk.characterOffset === 0) {
            activeParts = []
            activeHash = chunk.hash
            activeTotalCharacters = chunk.totalCharacters
            activeCharsRead = 0
          } else if (
            activeHash !== chunk.hash ||
            activeTotalCharacters !== chunk.totalCharacters ||
            chunk.characterOffset !== activeCharsRead
          ) {
            throw Error('Palace export body mismatch')
          }
          activeParts.push(chunk.text)
          activeCharsRead += [...chunk.text].length
          if (activeCharsRead > chunk.totalCharacters) throw Error('Palace export body mismatch')
          if (activeCharsRead === chunk.totalCharacters) {
            const body = activeParts.join('')
            if (bytes(body) !== target.bytes) throw Error('Palace export body byte mismatch')
            target.body = body
            target.bodyTruncated = false
            activeParts = []
            activeHash = undefined
            activeTotalCharacters = undefined
            activeCharsRead = 0
            expectedOffset = chunk.offset + 1
            expectedCharOffset = 0
          } else {
            expectedOffset = chunk.offset
            expectedCharOffset = activeCharsRead
          }
        }
        if (page.nextChunk === undefined) {
          if (expectedOffset !== files.length || expectedCharOffset !== 0)
            throw Error('Palace export body incomplete')
          break
        }
        if (page.nextChunk.offset !== expectedOffset || page.nextChunk.characterOffset !== expectedCharOffset)
          throw Error('Palace export body page mismatch')
        bodyOffset = page.nextChunk.offset
        bodyCharOffset = page.nextChunk.characterOffset
      }
    }
    for (const file of files) {
      if (file.body === undefined || file.bodyTruncated !== false)
        throw Error('Palace export body incomplete')
    }
    const finalVerify = await f.request('palaceExport', {
      project: f.project,
      expectedRevision: status.revision,
      expectedConfigHash: f.configHash,
      offset: 0,
      mode: 'verify',
    })
    const finalConfig = await f.barrier()
    if (
      finalVerify.revision !== status.revision ||
      finalVerify.configHash !== f.configHash ||
      finalConfig.configHash !== f.configHash ||
      finalVerify.total !== files.length ||
      !finalVerify.ledgerDigest ||
      !finalVerify.exportDigest ||
      finalVerify.historyAvailable === undefined ||
      finalVerify.historyAvailable !== (history !== undefined) ||
      (history !== undefined && finalVerify.ledgerDigest !== history.ledgerDigest)
    )
      throw memoryFailure('CAS', 'Palace viewer binding changed during capture')
    if (
      signal.aborted ||
      token !== deps.getEpoch() ||
      serial !== deps.getAdmissionSerial() ||
      ownBinding !== deps.getBinding() ||
      !ctx.isIdle() ||
      deps.isBusy() ||
      !sameSessionAnchor(ctx, exactBranch)
    )
      throw memoryFailure('branch', 'Palace viewer invocation changed during capture')
    assertCurrent(f.context)
    const projection =
      receipt &&
      receipt.binding === ownBinding &&
      receipt.token === token &&
      receipt.project === f.project &&
      receipt.configHash === f.configHash
        ? {
            revision: receipt.revision,
            configHash: receipt.configHash,
            capturedAt: receipt.capturedAt,
            emittedBlockUtf8Bytes: receipt.emittedBlockUtf8Bytes,
          }
        : undefined
    const context = buildMemoryInvocationContext({
      revision: status.revision,
      configHash: f.configHash,
      model: ctx.model,
      usage,
      systemPrompt,
      projection,
    })
    const diagnostic = buildPalaceDiagnostic(context, palace)
    const handoff: PalaceRenderInput = history
      ? buildPalaceHandoff({ diagnostic, history, expiresAt: new Date(Date.now() + 600000) })
      : { diagnostic, historyUnavailable: true }
    return {
      handoff,
      token,
      binding: ownBinding,
      admission: serial,
      branch: exactBranch,
      project: f.project,
      revision: status.revision,
      configHash: f.configHash,
      ledgerDigest: finalVerify.ledgerDigest,
      exportDigest: finalVerify.exportDigest,
      historyAvailable: finalVerify.historyAvailable,
      historyJson: history ? JSON.stringify(history) : undefined,
      files,
    }
  }

  const validatePalaceViewer = async (
    ctx: ExtensionContext,
    capture: PalaceViewerCapture,
    signal: AbortSignal,
    currentViewer: () => boolean,
  ): Promise<boolean> => {
    const locallyCurrent = () =>
      currentViewer() &&
      !signal.aborted &&
      deps.isActive() &&
      capture.token === deps.getEpoch() &&
      capture.binding === deps.getBinding() &&
      capture.admission === deps.getAdmissionSerial() &&
      ctx.isIdle() &&
      !deps.isBusy()
    if (!locallyCurrent()) return false
    try {
      const f = await deps.resolve(ctx, 'agent_memory_manage', 'read', signal)
      if (
        f.access.kind !== 'primary' ||
        !f.abi.isPrimarySession(ctx) ||
        f.project !== capture.project ||
        f.configHash !== capture.configHash ||
        !locallyCurrent()
      )
        return false
      const original = f.context.current
      f.context.current = (targets) => locallyCurrent() && original(targets)
      const verify = await f.request('palaceExport', {
        project: capture.project,
        expectedRevision: capture.revision,
        expectedConfigHash: capture.configHash,
        offset: 0,
        mode: 'verify',
      })
      if (
        verify.revision !== capture.revision ||
        verify.configHash !== capture.configHash ||
        verify.total !== capture.files.length ||
        verify.ledgerDigest !== capture.ledgerDigest ||
        verify.exportDigest !== capture.exportDigest ||
        verify.historyAvailable !== capture.historyAvailable
      )
        return false
      const finalConfig = await f.barrier()
      if (
        finalConfig.configHash !== capture.configHash ||
        !sameSessionAnchor(ctx, capture.branch) ||
        !locallyCurrent()
      )
        return false
      assertCurrent(f.context)
      return true
    } catch {
      return false
    }
  }

  const openPalaceViewer = async (ctx: ExtensionContext) => {
    if ((ctx.mode !== 'tui' && ctx.mode !== 'rpc') || !ctx.hasUI)
      throw Error('Interactive Palace viewer required')
    if (viewerOpening) throw Error('Palace viewer export already active')
    let finishOpening!: () => void
    const abort = new AbortController()
    const opening: PalaceViewerOpening = {
      abort,
      done: new Promise<void>((resolve) => {
        finishOpening = resolve
      }),
      finish: () => finishOpening(),
    }
    viewerOpening = opening
    try {
      deps.cancelJob()
      const serial = ++viewerSerial
      const capture = await capturePalaceViewer(ctx, abort.signal)
      const readLearnedSkills = await createLearnedSkillReader(ctx)
      const learnedSkills = readLearnedSkills?.()
      const learnedSnapshot = learnedSkills?.length ? JSON.stringify(learnedSkills) : undefined
      const handoff = {
        ...capture.handoff,
        learnedSkills,
        diagnostic: {
          ...capture.handoff.diagnostic,
          structure: {
            ...capture.handoff.diagnostic.structure,
            files: capture.files,
            output: {
              total: capture.files.length,
              returned: capture.files.length,
              omitted: 0,
              truncated: false,
            },
          },
        },
      }
      const html = renderAbi2PalacePage(handoff)
      const ready = await validatePalaceViewer(
        ctx,
        capture,
        abort.signal,
        () => viewerOpening === opening && serial === viewerSerial,
      )
      if (!ready || viewerOpening !== opening || abort.signal.aborted || serial !== viewerSerial)
        throw Error('Palace viewer export admission changed')
      const filePath = join(dirname(capture.binding.root), 'viewers', `memory-${capture.project}.html`)
      const currentExport = () =>
        viewerOpening === opening &&
        serial === viewerSerial &&
        !abort.signal.aborted &&
        deps.isActive() &&
        capture.token === deps.getEpoch() &&
        capture.binding === deps.getBinding() &&
        capture.admission === deps.getAdmissionSerial() &&
        ctx.isIdle() &&
        !deps.isBusy() &&
        sameSessionAnchor(ctx, capture.branch) &&
        (learnedSnapshot === undefined || JSON.stringify(readLearnedSkills?.()) === learnedSnapshot)
      await atomicPrivate(
        filePath,
        html,
        async () => {
          if (
            !(await validatePalaceViewer(
              ctx,
              capture,
              abort.signal,
              () => viewerOpening === opening && serial === viewerSerial,
            ))
          )
            throw Error('Palace export changed before publication')
        },
        currentExport,
      )
      // The exported path persists until replaced by a later export or removed by its owner.
      // Closing or retirement cannot revoke copies already read or saved elsewhere.
      // A close during the post-rename directory sync suppresses browser opening.
      if (currentExport()) {
        try {
          void Promise.resolve(
            config.openBrowser ? config.openBrowser(filePath, filePath) : openSystemBrowser(filePath),
          ).catch(() => {})
        } catch {}
      }
      return {
        version: 1 as const,
        kind: 'abi2-palace-html-snapshot' as const,
        filePath,
        captureId: capture.handoff.diagnostic.captureId,
        revision: capture.revision,
        immutable: true as const,
        atomic: false as const,
        replay: 'unsupported' as const,
        persistent: true as const,
      }
    } finally {
      if (viewerOpening === opening) viewerOpening = undefined
      opening.finish()
    }
  }

  return {
    isOpening: () => Boolean(viewerOpening),
    closeViewer,
    captureInvocation,
    knowledgeHistory,
    openPalaceViewer,
  }
}
