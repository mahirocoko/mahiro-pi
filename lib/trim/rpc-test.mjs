import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import trim from '../../extensions/mahiro-trim.ts'
import { sha256 } from './local.ts'
import { bashById, eligibleLog, newestBash, page, previewSelection } from './log.ts'

const repo = path.resolve(import.meta.dirname, '../..')
const helper = process.env.MAHIRO_PI_TRIM_HELPER
const digest = process.env.MAHIRO_PI_TRIM_SHA256
const exitStatus = 'Command exited with code 7'
const witness = '2026-01-01T00:00:00Z ERROR orange queue spool timeout'
const rows = Array.from({ length: 110 }, (_, i) => `2026-01-01T00:00:00Z INFO iteration ${i} คิวพร้อม`)
rows[29] = witness
const text = `${rows.join('\n')}\n\n${exitStatus}`
const syntheticReport = '# fail 1\n1..1\nnot ok 1 - other'

function seed(root, output, { isError = false, details } = {}) {
  const manager = SessionManager.create(root, root)
  const timestamp = Date.now()
  manager.appendMessage({ role: 'user', content: [{ type: 'text', text: 'Synthetic fixture' }], timestamp })
  const id = manager.appendMessage({
    role: 'toolResult',
    toolCallId: 'fixture',
    toolName: 'bash',
    isError,
    details,
    content: [{ type: 'text', text: output }],
    timestamp,
  })
  return { manager, id }
}

async function openRPC(root, file, sha = digest) {
  const profile = fs.mkdtempSync(path.join(root, 'profile-'))
  const cli = path.join(
    path.dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))),
    'cli.js',
  )
  const pss = path.join(
    path.dirname(fileURLToPath(import.meta.resolve('@gotgenes/pi-permission-system'))),
    'index.ts',
  )
  const processExit = new AbortController()
  const child = spawn(
    process.execPath,
    [
      cli,
      '--mode',
      'rpc',
      '-ne',
      '--no-skills',
      '--no-themes',
      '--no-prompt-templates',
      '-e',
      path.join(repo, 'lib/guards/bootstrap.ts'),
      '-e',
      pss,
      '-e',
      path.join(repo, 'extensions/mahiro-trim.ts'),
      '--session',
      file,
      '--session-dir',
      root,
    ],
    {
      cwd: root,
      env: {
        HOME: profile,
        PATH: process.env.PATH,
        PI_TELEMETRY: '0',
        PI_CODING_AGENT_DIR: profile,
        MAHIRO_PI_TRIM_HELPER: helper,
        MAHIRO_PI_TRIM_SHA256: sha,
      },
      signal: processExit.signal,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  const lines = readline.createInterface({ input: child.stdout })
  const events = []
  const exited = once(child, 'close')
  let request
  let id = 0
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (value) => {
    stderr = (stderr + value).slice(-3000)
  })
  child.once('error', (error) => request?.reject(error))
  child.once('exit', () => request?.reject(Error(`Pi quit during request: ${stderr}`)))
  lines.on('line', (line) => {
    const event = JSON.parse(line)
    events.push(event)
    if (request?.id === event.id) request.resolve(event)
  })
  return {
    async send(message, type = 'prompt') {
      const from = events.length
      const response = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error(`RPC timeout: ${stderr}`)), 6000)
        request = {
          id: String(++id),
          resolve: (event) => {
            clearTimeout(timer)
            resolve(event)
          },
          reject: (error) => {
            clearTimeout(timer)
            reject(error)
          },
        }
        child.stdin.write(`${JSON.stringify({ id: request.id, type, message })}\n`)
      }).finally(() => {
        request = undefined
      })
      assert.equal(response.success, true, JSON.stringify(response))
      const observed = events.slice(from)
      assert.ok(!observed.some((entry) => entry.type === 'agent_start'), 'unexpected model turn')
      if (type === 'prompt') assert.equal(response.data.disposition, 'handled')
      return observed.filter((event) => event.method === 'notify').at(-1)?.message
    },
    async close() {
      child.stdin.end()
      try {
        const timer = setTimeout(() => processExit.abort(), 3000)
        try {
          assert.equal((await exited)[0], 0, stderr)
        } finally {
          clearTimeout(timer)
        }
      } finally {
        lines.close()
      }
    },
  }
}

test('ordinary Thai and English prompts are not trim requests and no result middleware is registered', async () => {
  const hooks = new Map()
  trim({
    registerCommand() {},
    on: (event, handler) => hooks.set(event, handler),
  })
  assert.equal(hooks.has('tool_result'), false)
  const input = hooks.get('input')
  for (const text of [
    'ช่วยย่อ log ให้หน่อย',
    'ขอ output เต็ม ไม่ต้องย่อ',
    'Show the full log without trimming.',
    'Please run `/mh-trim preview timeout`.',
    '`/mh-trim on`',
  ]) {
    assert.equal(await input({ source: 'rpc', text }, { mode: 'rpc' }), undefined)
  }
})

test('only structured logs enter trim; selections and UTF-8 pages preserve original bytes and status', () => {
  assert.equal(eligibleLog(text, true), true)
  assert.equal(eligibleLog(`${text}\nFAIL`, true), false)
  for (const other of [syntheticReport, 'FAIL', 'diff --git a/file b/file', 'error: test failed']) {
    assert.equal(eligibleLog(`${rows.join('\n')}\n${other}`), false)
  }
  const omitted = `… 29 lines …\n${witness}\n… 82 lines …`
  assert.match(previewSelection(text, omitted), /Command exited with code 7$/)
  assert.equal(previewSelection(text, omitted.replace('82', '81')), undefined)
  assert.equal(previewSelection(text, omitted.replace(witness, 'made up')), undefined)
  const bytes = Buffer.from(text)
  const parts = []
  for (let at = 0; at < bytes.length; ) {
    const part = page(bytes, at)
    assert.ok(part)
    parts.push(part.text)
    at = part.end
  }
  assert.equal(parts.join(''), text)
})

test('a native full-output save error blocks Trim lookup by ID and preview of an older log', () => {
  const manager = SessionManager.inMemory('/fixture')
  const message = {
    role: 'toolResult',
    toolName: 'bash',
    toolCallId: 'good',
    isError: false,
    content: [{ type: 'text', text: rows.join('\n') }],
    timestamp: 0,
  }
  const good = manager.appendMessage(message)
  assert.equal(newestBash(manager)?.id, good)
  const partial = manager.appendMessage({
    ...message,
    toolCallId: 'partial',
    details: { fullOutputError: 'Temporary storage unavailable' },
  })
  assert.equal(newestBash(manager), undefined)
  assert.equal(bashById(manager, partial), undefined)
  assert.equal(bashById(manager, good)?.id, good)
})

test('real Pi RPC notices, byte-exact recovery after off and resume, cross-session denial, no inference', {
  skip: !helper || !digest,
  timeout: 40_000,
}, async () => {
  const root = fs.mkdtempSync(path.join(repo, '.agent-state/runtime/trim-rpc-'))
  try {
    const { manager, id: source } = seed(root, text, { isError: true })
    const file = manager.getSessionFile()
    const first = await openRPC(root, file)
    let id
    try {
      assert.equal(await first.send('/mh-trim status'), 'Trim off')
      assert.equal(await first.send('/mh-trim preview orange queue'), 'Trim is off.')
      assert.equal(await first.send('/mh-trim on'), 'Trim on')
      assert.equal(await first.send('/mh-trim status'), 'Trim on')
      const notice = await first.send('/mh-trim preview orange queue spool timeout')
      assert.match(notice, /Trim preview .*Recorded Bash status: Command exited with code 7/)
      assert.match(notice, /orange queue spool timeout/)
      id = /Original: \/mh-trim original ([0-9a-f]{8})/.exec(notice)?.[1]
      assert.ok(id)
      assert.equal(await first.send('/mh-trim off'), 'Trim off')
      for (let at = 0, recovered = ''; ; ) {
        const original = await first.send(`/mh-trim original ${id} ${at}`)
        assert.ok(original.includes(sha256(Buffer.from(text))))
        recovered += JSON.parse(original.split('\n').at(-1))
        const next = /Next: \/mh-trim original [0-9a-f]{8} (\d+)/.exec(original)
        if (!next) {
          assert.equal(recovered, text)
          break
        }
        assert.ok(Number(next[1]) > at)
        at = Number(next[1])
      }
    } finally {
      await first.close()
    }
    assert.equal(SessionManager.open(file, root).getEntry(source).message.content[0].text, text)
    const resumed = await openRPC(root, file, '0'.repeat(64))
    try {
      assert.equal(await resumed.send('/mh-trim status'), 'Trim off')
      assert.match(
        await resumed.send(`/mh-trim original ${id}`),
        /Trim original .*Recorded Bash status: Command exited with code 7/,
      )
      await resumed.send('/mh-trim on')
      assert.match(await resumed.send('/mh-trim preview orange queue'), /no verified reduction/)
      await resumed.send(undefined, 'new_session')
      assert.equal(await resumed.send('/mh-trim status'), 'Trim off')
      assert.match(await resumed.send(`/mh-trim original ${id}`), /unavailable result/)
    } finally {
      await resumed.close()
    }
    const reporter = seed(root, `${rows.join('\n')}\n${syntheticReport}`, { isError: false })
    const lane = await openRPC(root, reporter.manager.getSessionFile())
    try {
      await lane.send('/mh-trim on')
      assert.match(await lane.send('/mh-trim preview summarize'), /no eligible complete Bash log/)
    } finally {
      await lane.close()
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
