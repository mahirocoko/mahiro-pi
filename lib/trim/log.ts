import type { ExtensionContext } from '@earendil-works/pi-coding-agent'

const level = /^(?:trace|debug|info|notice|warn(?:ing)?|error|fatal|critical)$/i
const timestamp = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d[\d.,:+Z-]*[ \t]+\[?(\w+)\]?[ \t]+/
const unsafeDisplay =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u
const marker = /^… ([1-9][0-9]*) lines? …$/

const lines = (text: string) => {
  const split = text.split('\n')
  if (split.at(-1) === '') split.pop()
  return split
}

export function eligibleLog(text: string, isError = false) {
  if (text.length > 64 * 1024) return false
  const size = Buffer.byteLength(text)
  if (size < 1536 || size > 64 * 1024 || unsafeDisplay.test(text) || /\r(?!\n)/.test(text)) return false
  const rows = lines(text)
  if (rows.length < 20 || rows.length > 1500) return false
  if (isError && !/^Command exited with code [1-9][0-9]*$/.test(rows.at(-1) ?? '')) return false
  return rows.every((row, index) => {
    if (isError && index === rows.length - 1) return true
    const value = row.trim()
    if (!value) return true
    const match = timestamp.exec(value)
    if (match && level.test(match[1])) return true
    if (!value.startsWith('{')) return false
    try {
      const item: unknown = JSON.parse(value)
      if (!item || typeof item !== 'object' || Array.isArray(item) || !('level' in item)) return false
      return typeof item.level === 'string' && level.test(item.level)
    } catch {
      return false
    }
  })
}

type Manager = ExtensionContext['sessionManager']
type Entry = NonNullable<ReturnType<Manager['getEntry']>>
const isBash = (entry: Entry) =>
  entry.type === 'message' && entry.message?.role === 'toolResult' && entry.message.toolName === 'bash'

function readBash(entry: Entry) {
  if (entry.type !== 'message' || entry.message?.role !== 'toolResult' || entry.message.toolName !== 'bash')
    return
  const { content, details, isError } = entry.message
  if (
    !Array.isArray(content) ||
    content.length !== 1 ||
    content[0]?.type !== 'text' ||
    typeof content[0].text !== 'string' ||
    typeof isError !== 'boolean' ||
    (details &&
      typeof details === 'object' &&
      ('truncation' in details || 'fullOutputPath' in details || 'fullOutputError' in details)) ||
    !eligibleLog(content[0].text, isError)
  )
    return
  // Pi keeps the result status and textual exit suffix in the session entry,
  // not the machine-readable exit_code from the native execution envelope.
  const status = isError ? content[0].text.match(/Command exited with code [1-9][0-9]*$/)?.[0] : 'Succeeded'
  if (!status) return
  return { id: entry.id, text: content[0].text, status, isError }
}

export function bashById(manager: Manager, id: string) {
  const entry = manager.getEntry(id)
  return entry && readBash(entry)
}

export function newestBash(manager: Manager) {
  let entry = manager.getLeafEntry()
  for (let i = 0; i < 128 && entry; i++) {
    if (isBash(entry) || (entry.type === 'message' && entry.message?.role === 'bashExecution'))
      return readBash(entry)
    entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined
  }
}

// Check that elision counts accurately describe the exact source ordinals.
// Keep the final non-blank record. A broken result never replaces the original.
export function previewSelection(original: string, selected: string) {
  if (original === selected || original.endsWith('\n') !== selected.endsWith('\n')) return
  const source = lines(original)
  const kept = new Set<number>()
  let i = 0
  for (const row of lines(selected)) {
    const count = marker.exec(row.replace(/\r$/, ''))
    if (count) {
      const skip = Number(count[1])
      if (skip > source.length - i) return
      i += skip
      continue
    }
    if (i === source.length || source[i] !== row) return
    kept.add(i++)
  }
  if (i !== source.length || !kept.size) return
  const terminal = source.findLastIndex((row) => row.trim() !== '')
  if (terminal < 0) return
  kept.add(terminal)
  const out: string[] = []
  let skip = 0
  const flush = () => {
    if (skip) out.push(`… ${skip} ${skip === 1 ? 'line' : 'lines'} …`)
    skip = 0
  }
  for (const [index, row] of source.entries()) {
    if (kept.has(index)) {
      flush()
      out.push(row)
    } else skip++
  }
  flush()
  const preview = out.join('\n') + (original.endsWith('\n') ? '\n' : '')
  return Buffer.byteLength(preview) < Buffer.byteLength(original) ? preview : undefined
}

export function page(bytes: Buffer, offset: number, size = 1024) {
  const continuation = (index: number) => (bytes[index] & 0xc0) === 0x80
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= bytes.length || continuation(offset)) return
  let end = Math.min(offset + size, bytes.length)
  while (end < bytes.length && continuation(end)) end--
  return { text: bytes.subarray(offset, end).toString('utf8'), end }
}
