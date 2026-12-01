import { createHash } from 'node:crypto'
import { constants, type FileHandle, open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { Worker } from 'node:worker_threads'

const maxModule = 12 * 1024 * 1024
export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export type TrimHelper = { path: string; digest: string }

export function configuredHelper(helper?: TrimHelper) {
  const path = helper ? helper.path : process.env.MAHIRO_PI_TRIM_HELPER
  const digest = helper ? helper.digest : process.env.MAHIRO_PI_TRIM_SHA256
  if (!path || !isAbsolute(path) || !digest || !/^[0-9a-f]{64}$/.test(digest)) return
  return { path, digest }
}

async function loadModule(path: string, digest: string, expired: () => boolean) {
  let handle: FileHandle | undefined
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    if (expired()) return
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size < 8 || stat.size > maxModule) return
    const bytes = Buffer.alloc(stat.size)
    let at = 0
    while (at < bytes.length) {
      if (expired()) return
      const read = await handle.read(bytes, at, bytes.length - at, at)
      if (read.bytesRead === 0) return
      at += read.bytesRead
    }
    if ((await handle.stat()).size !== bytes.length || sha256(bytes) !== digest) return
    return bytes
  } catch {
    return
  } finally {
    await handle?.close().catch(() => {})
  }
}

export async function reduceLocal(helper: TrimHelper, text: string, query: string, signal: AbortSignal) {
  if (signal.aborted) return
  const deadline = performance.now() + 3500
  const expired = () => signal.aborted || performance.now() >= deadline
  const moduleBytes = await loadModule(helper.path, helper.digest, expired)
  if (!moduleBytes || expired()) return
  return new Promise<string | undefined>((resolve) => {
    let worker: Worker
    try {
      worker = new Worker(new URL('./worker.mjs', import.meta.url), {
        workerData: { moduleBytes, text, query },
        env: {},
        execArgv: [],
        resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8 },
      })
    } catch {
      resolve(undefined)
      return
    }
    let settling = false
    const done = (value?: string) => {
      if (settling) return
      settling = true
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      void worker.terminate().then(
        () => resolve(expired() ? undefined : value),
        () => resolve(undefined),
      )
    }
    const cancel = () => done()
    const timer = setTimeout(cancel, Math.max(0, deadline - performance.now()))
    signal.addEventListener('abort', cancel, { once: true })
    worker.once('message', (result: unknown) => done(typeof result === 'string' ? result : undefined))
    worker.once('error', cancel)
    worker.once('exit', cancel)
    if (signal.aborted) cancel()
  })
}
