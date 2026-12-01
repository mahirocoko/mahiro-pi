import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { nodes as sharedNodes } from '../lib/kernel/registry.mjs'
import type { KernelRegistry } from '../lib/kernel/types.ts'
import { configuredHelper, reduceLocal, sha256, type TrimHelper } from '../lib/trim/local.ts'
import { bashById, newestBash, page, previewSelection } from '../lib/trim/log.ts'

const nodes = sharedNodes as KernelRegistry
const command = 'mh-trim'
const usage =
  '/mh-trim on | off | status | preview <query> | show <id> [byte offset] | original <id> [byte offset]'
const receiptType = 'mahiro-trim-preview-v1'
const maxPreviews = 4

type Manager = ExtensionContext['sessionManager']

function recover(manager: Manager, id: string) {
  const entry = manager.getEntry(id)
  if (entry?.type !== 'custom' || entry.customType !== receiptType) return
  const data: unknown = entry.data
  if (
    !data ||
    typeof data !== 'object' ||
    !('sessionId' in data) ||
    data.sessionId !== manager.getSessionId() ||
    !('source' in data) ||
    typeof data.source !== 'string' ||
    !('digest' in data) ||
    typeof data.digest !== 'string' ||
    !('isError' in data) ||
    typeof data.isError !== 'boolean'
  )
    return
  const source = bashById(manager, data.source)
  if (!source || source.isError !== data.isError) return
  const bytes = Buffer.from(source.text)
  if (bytes.toString('utf8') !== source.text || sha256(bytes) !== data.digest) return
  return { bytes, digest: data.digest, status: source.status }
}

/** Optional primary-session preview. Never intercepts or replaces tool results. */
export function registerTrim(pi: ExtensionAPI, configured?: TrimHelper) {
  const helper = configuredHelper(configured)
  let manager: Manager | undefined
  let sessionId: string | undefined
  let enabled = false
  let pending: AbortController | undefined
  const previews = new Map<string, Buffer>()
  const primary = (ctx: ExtensionContext) =>
    ctx.hasUI &&
    (ctx.mode === 'tui' || ctx.mode === 'rpc') &&
    nodes.get(ctx.sessionManager.getSessionId())?.isPrimarySession(ctx) === true
  const notify = (ctx: ExtensionContext, text: string) => ctx.ui.notify(text, 'info')
  const status = (ctx: ExtensionContext) => {
    const label = enabled ? 'Trim on' : 'Trim off'
    ctx.ui.setStatus(command, enabled ? label : undefined)
    notify(ctx, `${label}${helper ? '' : ' · helper not configured'}`)
  }
  const show = (ctx: ExtensionContext, action: 'show' | 'original', id: string, offset: number) => {
    const original = recover(ctx.sessionManager, id)
    const bytes = action === 'show' ? previews.get(id) : original?.bytes
    const segment = bytes && page(bytes, offset)
    if (!original || !bytes || !segment) {
      notify(ctx, 'Trim: unavailable result or invalid UTF-8 byte offset in this session.')
      return
    }
    const next = segment.end < bytes.length ? `\nNext: /${command} ${action} ${id} ${segment.end}` : ''
    const title = action === 'show' ? 'Trim preview (not the full result)' : 'Trim original (JSON string)'
    const detail =
      action === 'show'
        ? `\nOriginal: /${command} original ${id} · ${original.bytes.length} bytes`
        : `\nOriginal SHA-256: ${original.digest}`
    const text = action === 'show' ? segment.text : JSON.stringify(segment.text)
    notify(
      ctx,
      `${title} · bytes [${offset}, ${segment.end})/${bytes.length} · Recorded Bash status: ${original.status}${detail}${next}\n${text}`,
    )
  }
  const preview = async (ctx: ExtensionContext, query: string) => {
    if (!enabled || !helper || !ctx.isIdle() || pending) {
      notify(ctx, !enabled ? 'Trim is off.' : 'Trim: wait for the current operation to finish.')
      return
    }
    if (!ctx.sessionManager.getSessionFile()) {
      notify(ctx, 'Trim requires a saved Pi session for exact recovery. Original tool result left unchanged.')
      return
    }
    const source = newestBash(ctx.sessionManager)
    if (!source) {
      notify(ctx, 'Trim: no eligible complete Bash log. Original tool results were left unchanged.')
      return
    }
    const original = Buffer.from(source.text)
    if (original.toString('utf8') !== source.text) {
      notify(ctx, 'Trim: cannot preserve the exact original. Original tool result left unchanged.')
      return
    }
    const leaf = ctx.sessionManager.getLeafId()
    const run = new AbortController()
    pending = run
    try {
      const output = await reduceLocal(helper, source.text, query, run.signal)
      if (run.signal.aborted || pending !== run || manager !== ctx.sessionManager || !primary(ctx)) return
      if (!ctx.isIdle() || leaf !== manager.getLeafId() || sessionId !== manager.getSessionId()) {
        notify(ctx, 'Trim: the active branch advanced. No preview was published.')
        return
      }
      const selected = output === undefined ? undefined : previewSelection(source.text, output)
      if (!selected) {
        notify(ctx, 'Trim: no verified reduction. Original tool result left unchanged.')
        return
      }
      pi.appendEntry(receiptType, {
        sessionId: manager.getSessionId(),
        source: source.id,
        digest: sha256(original),
        isError: source.isError,
      })
      const id = manager.getLeafId()
      if (!id || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || !recover(manager, id)?.bytes.equals(original)) {
        notify(ctx, 'Trim: exact recovery could not be verified. Original tool result left unchanged.')
        return
      }
      previews.set(id, Buffer.from(selected))
      if (previews.size > maxPreviews) {
        const oldest = previews.keys().next().value
        if (oldest !== undefined) previews.delete(oldest)
      }
      show(ctx, 'show', id, 0)
    } catch {
      notify(ctx, 'Trim: preview unavailable. Original tool result left unchanged.')
    } finally {
      if (pending === run) pending = undefined
    }
  }
  const control = async (raw: string, ctx: ExtensionContext) => {
    if (
      !primary(ctx) ||
      (manager && (manager !== ctx.sessionManager || sessionId !== manager.getSessionId()))
    ) {
      if (ctx.hasUI) notify(ctx, 'Trim requires a current Mahiro Pi primary session.')
      return
    }
    manager = ctx.sessionManager
    sessionId = manager.getSessionId()
    const args = raw.trim()
    if (!args || args === 'status' || args === 'on' || args === 'off') {
      if (args === 'on') enabled = !!helper
      if (args === 'off') {
        enabled = false
        pending?.abort()
      }
      status(ctx)
      return
    }
    const read = /^(show|original)[ \t]+([a-zA-Z0-9_-]{1,64})(?:[ \t]+(\d{1,6}))?$/.exec(args)
    if (read) {
      show(ctx, read[1] === 'show' ? 'show' : 'original', read[2], Number(read[3] ?? 0))
      return
    }
    const ask = /^preview[ \t]+([^\r\n]+)$/.exec(args)
    if (ask && Buffer.byteLength(ask[1]) <= 512) await preview(ctx, ask[1])
    else notify(ctx, `Usage: ${usage}`)
  }
  pi.registerCommand(command, {
    description: 'Enable, disable, or explicitly preview a long Bash log with local trim-2',
    handler: control,
  })
  // Same standalone RPC path as Orch when command expansion is disabled.
  pi.on('input', async (event, ctx) => {
    if (ctx.mode !== 'rpc' || event.source !== 'rpc' || event.images?.length) return
    const match = /^\/mh-trim(?:[ \t]+([\s\S]*))?$/.exec(event.text.trim())
    if (!match) return
    try {
      await control(match[1] ?? '', ctx)
    } catch {
      notify(ctx, 'Trim: command unavailable. Original tool results were left unchanged.')
    }
    return { action: 'handled' }
  })
  pi.on('session_shutdown', (_event, ctx) => {
    if (ctx.sessionManager !== manager) return
    pending?.abort()
    pending = undefined
    enabled = false
    previews.clear()
    sessionId = undefined
    manager = undefined
    ctx.ui.setStatus(command, undefined)
  })
}

export default function mahiroTrim(pi: ExtensionAPI) {
  registerTrim(pi)
}
