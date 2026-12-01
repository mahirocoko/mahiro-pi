import { randomFillSync } from 'node:crypto'
import { parentPort, workerData } from 'node:worker_threads'

// The pinned Go runtime needs clocks, randomness and anonymous stdin/stdout.
// There is no filesystem, environment, network, process launcher or Node WASI
// instance. Unknown imports fail at link time. Nothing from stderr is exposed.
const { moduleBytes, text, query } = workerData
const input = Buffer.from(JSON.stringify({ text, query }))
const output = []
let outputBytes = 0
let offset = 0
let memory
const exit = Symbol('exit')
const bytes = () => new Uint8Array(memory.buffer)
const view = () => new DataView(memory.buffer)
const u32 = (at, value) => view().setUint32(at, value, true)
const slice = (start, count) => {
  const mem = bytes()
  if (start >>> 0 !== start || count >>> 0 !== count || start + count > mem.length)
    throw Error('trim helper memory range')
  return mem.subarray(start, start + count)
}
const io = (ptr, count, written, transfer) => {
  if (count > 64 || count < 0) throw Error('trim helper iovec count')
  let total = 0
  for (let i = 0; i < count; i++) {
    const start = view().getUint32(ptr + 8 * i, true)
    const length = view().getUint32(ptr + 8 * i + 4, true)
    const n = transfer(slice(start, length))
    total += n
    if (n < length) break
  }
  u32(written, total)
  return 0
}
const empty = (count, size) => {
  u32(count, 0)
  u32(size, 0)
  return 0
}
const badf = () => 8
const host = {
  __proto__: null,
  sched_yield: () => 0,
  proc_exit(code) {
    if (code !== 0) throw Error('trim helper exited unsuccessfully')
    throw exit
  },
  args_get: () => 0,
  args_sizes_get: empty,
  environ_get: () => 0,
  environ_sizes_get: empty,
  clock_time_get(id, _precision, pointer) {
    const ns = id === 0 ? BigInt(Date.now()) * 1000000n : process.hrtime.bigint()
    view().setBigUint64(pointer, ns, true)
    return 0
  },
  random_get(pointer, count) {
    if (count > 4096) return 28
    randomFillSync(slice(pointer, count))
    return 0
  },
  poll_oneoff: () => 52,
  fd_close: badf,
  fd_prestat_get: badf,
  fd_prestat_dir_name: badf,
  fd_fdstat_set_flags: badf,
  fd_fdstat_get(fd, pointer) {
    if (fd < 0 || fd > 2) return badf()
    const stat = slice(pointer, 24)
    stat.fill(0)
    stat[0] = 2 // WASI character device
    return 0
  },
  fd_read(fd, ptr, count, written) {
    if (fd !== 0) return badf()
    return io(ptr, count, written, (chunk) => {
      const part = input.subarray(offset, offset + chunk.length)
      chunk.set(part)
      offset += part.length
      return part.length
    })
  },
  fd_write(fd, ptr, count, written) {
    if (fd !== 1 && fd !== 2) return badf()
    return io(ptr, count, written, (chunk) => {
      if (fd === 2) return chunk.length
      outputBytes += chunk.length
      if (outputBytes > 384 * 1024 || output.length >= 256) throw Error('trim helper output limit')
      output.push(Buffer.from(chunk))
      return chunk.length
    })
  },
}
// The pinned Go linker emits one internal memory (no maximum). Narrow that
// declaration before instantiation; refuse other memory shapes instead of
// permitting unbounded growth. WebAssembly still validates the entire module.
function boundLinearMemory(module) {
  let at = 8
  const uleb = (limit) => {
    let value = 0
    for (let shift = 0; shift <= 28 && at < limit; shift += 7) {
      const byte = module[at++]
      value += (byte & 127) * 2 ** shift
      if (!(byte & 128) && value <= 0xffffffff) return value
    }
    throw Error('trim helper invalid section')
  }
  while (at < module.length) {
    const start = at
    const section = module[at++]
    const size = uleb(module.length)
    const end = at + size
    if (end > module.length) break
    if (section === 5) {
      if (uleb(end) !== 1 || uleb(end) !== 0) break
      const minimum = uleb(end)
      const maximum = 1536 // 96 MiB in 64 KiB WebAssembly pages
      if (at !== end || minimum > maximum) break
      const encode = (n) => (n < 128 ? [n] : [(n & 127) | 128, n >>> 7])
      const payload = [1, 1, ...encode(minimum), ...encode(maximum)]
      return Buffer.concat([
        module.subarray(0, start),
        Buffer.from([5, payload.length, ...payload]),
        module.subarray(end),
      ])
    }
    at = end
  }
  throw Error('trim helper memory declaration unsupported')
}

try {
  const bounded = boundLinearMemory(moduleBytes)
  const { instance } = await WebAssembly.instantiate(bounded, {
    __proto__: null,
    wasi_snapshot_preview1: host,
  })
  memory = instance.exports.memory
  try {
    instance.exports._start()
  } catch (error) {
    if (error !== exit) throw error
  }
  const value = JSON.parse(Buffer.concat(output, outputBytes).toString('utf8'))
  parentPort.postMessage(typeof value === 'string' ? value : null)
} catch {
  parentPort.postMessage(null)
}
