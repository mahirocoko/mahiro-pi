import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { PermissionsService } from '@gotgenes/pi-permission-system'
import { formatBenchmarkReport, runSessionBenchmark } from '../lib/fast/benchmark.ts'
import {
  computeWaterFillBudgets,
  DEFAULT_INLINE_MAX_BYTES,
  DEFAULT_SNAPSHOT_MAX_BYTES,
  fitSectionsToByteBudget,
  sliceUtf8Bytes,
  sliceUtf8BytesTail,
  truncateUtf8WithNotice,
  utf8ByteLength,
} from '../lib/fast/budget.ts'
import { detectOutlineLanguage, extractFileOutline, packOutlineToBudget } from '../lib/fast/outline.ts'
import {
  assertFastReadPathAllowed,
  assertFastToolAuthorized,
  FastTurnApprovals,
  isSnapshotPathAllowed,
  MAX_FAST_TEXT_FILE_BYTES,
  readVerifiedTextFile,
  resolvePermissionsService,
} from '../lib/fast/security.ts'
import { parseSliceSpec, runFastOutline, runFastSlices } from '../lib/fast/slices.ts'
import { buildWorkspaceSnapshot } from '../lib/fast/snapshot.ts'
import {
  isSpillEnabled,
  resolveSpillDir,
  rotateSpillFiles,
  SPILL_MAX_FILE_BYTES,
  writeSpillFile,
} from '../lib/fast/spill.ts'

const SESSION_SERVICES_KEY = Symbol.for('@gotgenes/pi-permission-system:session-services')

type RuleState = 'allow' | 'deny' | 'ask'

function withTempDir(prefix: string, fn: (dir: string) => void | Promise<void>): Promise<void> | void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  let asyncResult: Promise<void> | undefined
  try {
    const out = fn(dir)
    if (out && typeof (out as Promise<void>).then === 'function') {
      asyncResult = (out as Promise<void>).finally(() => {
        rmSync(dir, { recursive: true, force: true })
      })
      return asyncResult
    }
  } finally {
    if (!asyncResult) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

function createMockPermissionsService(
  resolver: (surface: string, value?: string) => { state: RuleState; reason?: string },
): PermissionsService {
  return {
    checkPermission(surface: string, value?: string) {
      const resolved = resolver(surface, value)
      return {
        toolName: surface,
        matchedSurface: surface,
        state: resolved.state,
        reason: resolved.reason,
        source: 'tool',
        origin: 'global',
      }
    },
    isToolFullyDenied(toolName: string) {
      return resolver(toolName).state === 'deny'
    },
    registerToolInputFormatter() {
      return () => {}
    },
    registerToolInputExtractor() {
      return () => {}
    },
  } as unknown as PermissionsService
}

function registerSessionService(sessionId: string, service: PermissionsService): () => void {
  const store = globalThis as Record<symbol, unknown>
  let map = store[SESSION_SERVICES_KEY] as Map<string, PermissionsService> | undefined
  if (!map) {
    map = new Map<string, PermissionsService>()
    store[SESSION_SERVICES_KEY] = map
  }
  map.set(sessionId, service)
  return () => {
    if (map?.get(sessionId) === service) {
      map.delete(sessionId)
    }
  }
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 15_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

describe('lib/fast/budget', () => {
  it('handles UTF-8 byte measurements and boundary-safe slicing', () => {
    const text = 'abcสวัสดีxyz'
    assert.equal(utf8ByteLength(text), Buffer.byteLength(text, 'utf8'))

    const head = sliceUtf8Bytes(text, 6)
    assert.equal(head, 'abcส')
    assert.ok(utf8ByteLength(head) <= 6)

    const tail6 = sliceUtf8BytesTail(text, 6)
    assert.equal(tail6, 'ีxyz')
    assert.ok(utf8ByteLength(tail6) <= 6)

    const tail9 = sliceUtf8BytesTail(text, 9)
    assert.equal(tail9, 'ดีxyz')
    assert.ok(utf8ByteLength(tail9) <= 9)

    const truncated = truncateUtf8WithNotice('hello world from mahiro-fast', 22, '\n...[cut]')
    assert.ok(utf8ByteLength(truncated) <= 22)
    assert.ok(truncated.endsWith('\n...[cut]'))
  })

  it('allocates water-fill budgets fairly and fits sections under limit', () => {
    const alloc = computeWaterFillBudgets([100, 1000, 50], 450)
    assert.equal(alloc[0], 100)
    assert.equal(alloc[2], 50)
    assert.ok((alloc[1] ?? 0) <= 300)
    assert.ok(alloc.reduce((a, b) => a + b, 0) <= 450)

    const fitted = fitSectionsToByteBudget(
      [
        { header: '== a.ts ==', body: 'line 1\nline 2\nline 3' },
        { header: '== b.ts ==', body: 'x'.repeat(500) },
      ],
      160,
    )
    assert.ok(fitted.bytes <= 160)
    assert.equal(fitted.bytes, utf8ByteLength(fitted.text))
    assert.ok(fitted.truncatedCount >= 1)
  })
})

describe('lib/fast/security', () => {
  it('tracks non-forwarded turn approvals and clears on demand', () => {
    const approvals = new FastTurnApprovals()
    approvals.recordDecision({
      surface: 'mh_fast_outline',
      value: 'mh_fast_outline',
      result: 'allow',
      forwarding: { target: 'parent' },
    })
    assert.equal(approvals.allowsTool('mh_fast_outline'), false)

    approvals.recordDecision({ surface: 'mh_fast_outline', value: 'mh_fast_outline', result: 'deny' })
    assert.equal(approvals.allowsTool('mh_fast_outline'), false)

    approvals.recordDecision({ surface: 'mh_fast_outline', value: 'mh_fast_outline', result: 'allow' })
    approvals.recordDecision({
      surface: 'path_read',
      value: '/repo/src/allowed.ts',
      result: 'allow',
    })
    assert.equal(approvals.allowsTool('mh_fast_outline'), true)
    assert.equal(approvals.allowsPath('path_read', '/repo/src/allowed.ts', '/repo'), true)
    assert.equal(approvals.allowsPath('path_read', '/repo/src/other.ts', '/repo'), false)

    approvals.clear()
    assert.equal(approvals.allowsTool('mh_fast_outline'), false)
    assert.equal(approvals.allowsPath('path_read', '/repo/src/allowed.ts', '/repo'), false)
  })

  it('fails closed in assertFastToolAuthorized unless PSS allows or non-forwarded turn approval exists', () => {
    const sid = 'test-fast-tool-auth-sid'
    assert.equal(resolvePermissionsService(sid), undefined)
    assert.throws(() => assertFastToolAuthorized('mh_fast_outline', sid), /permission service/i)

    const denyService = createMockPermissionsService(() => ({ state: 'deny', reason: 'blocked policy' }))
    const cleanupDeny = registerSessionService(sid, denyService)
    try {
      assert.throws(() => assertFastToolAuthorized('mh_fast_outline', sid), /blocked policy/)
    } finally {
      cleanupDeny()
    }

    const askService = createMockPermissionsService((surface) =>
      surface === 'mh_fast_outline' ? { state: 'ask' } : { state: 'allow' },
    )
    const cleanupAsk = registerSessionService(sid, askService)
    try {
      const approvals = new FastTurnApprovals()
      assert.throws(() => assertFastToolAuthorized('mh_fast_outline', sid, approvals), /approval/i)
      approvals.recordDecision({ surface: 'mh_fast_outline', value: 'mh_fast_outline', result: 'allow' })
      const resolved = assertFastToolAuthorized('mh_fast_outline', sid, approvals)
      assert.equal(resolved, askService)
    } finally {
      cleanupAsk()
    }
  })

  it('blocks secrets, symlink escapes, ancestor denies, and avoids missing-file existence oracles', async () => {
    await withTempDir('fast-sec-', async (dir) => {
      const repo = join(dir, 'repo')
      const outside = join(dir, 'outside.txt')
      mkdirSync(join(repo, 'src'), { recursive: true })
      mkdirSync(join(repo, 'private', 'nested'), { recursive: true })
      writeFileSync(join(repo, '.env'), 'SECRET=1\n', 'utf8')
      writeFileSync(join(repo, 'src', 'ok.ts'), 'export const ok = 1\n', 'utf8')
      writeFileSync(join(repo, 'private', 'nested', 'item.ts'), 'export const hidden = true\n', 'utf8')
      writeFileSync(outside, 'outside data\n', 'utf8')
      symlinkSync(join(repo, '.env'), join(repo, 'src', 'link-env.ts'))
      symlinkSync(outside, join(repo, 'src', 'link-outside.ts'))

      const service = createMockPermissionsService((surface, value) => {
        if (surface === 'path_read' && value) {
          const normalized = value.replace(/\\/g, '/')
          if (normalized.endsWith('/private') || normalized.includes('/private/')) {
            return { state: 'deny', reason: 'private denied' }
          }
          if (normalized.endsWith('/no-oracle-secret.ts')) {
            return { state: 'deny', reason: 'policy denied' }
          }
        }
        return { state: 'allow' }
      })

      const verified = assertFastReadPathAllowed('src/ok.ts', repo, service)
      assert.equal(verified.displayPath, 'src/ok.ts')
      const readBack = readVerifiedTextFile(verified)
      assert.equal(readBack.text, 'export const ok = 1\n')
      assert.equal(readBack.byteLength, Buffer.byteLength('export const ok = 1\n', 'utf8'))

      assert.throws(() => assertFastReadPathAllowed('.env', repo, service))
      assert.throws(() => assertFastReadPathAllowed('src/link-env.ts', repo, service))
      assert.throws(() => assertFastReadPathAllowed('src/link-outside.ts', repo, service))
      assert.throws(
        () => assertFastReadPathAllowed('private/nested/item.ts', repo, service),
        /private denied/,
      )

      // Missing vs existing PSS-denied path fails lexically with identical reason (no fs existence oracle)
      let errMissing: unknown
      let errExisting: unknown
      try {
        assertFastReadPathAllowed('src/no-oracle-secret.ts', repo, service)
      } catch (err) {
        errMissing = err
      }
      writeFileSync(join(repo, 'src', 'no-oracle-secret.ts'), 'x', 'utf8')
      try {
        assertFastReadPathAllowed('src/no-oracle-secret.ts', repo, service)
      } catch (err) {
        errExisting = err
      }
      assert.equal((errMissing as Error)?.message, (errExisting as Error)?.message)
      assert.doesNotMatch(String((errMissing as Error)?.message), /ENOENT/)

      assert.equal(isSnapshotPathAllowed(join(repo, '.env'), repo, service), false)
      assert.equal(isSnapshotPathAllowed(join(repo, 'private', 'nested', 'item.ts'), repo, service), false)
      assert.equal(isSnapshotPathAllowed(join(repo, 'src', 'ok.ts'), repo, service), true)
    })
  })

  it('rejects symlink targets via O_NOFOLLOW, binary payloads, UTF-16 BOM, and oversized files', async () => {
    await withTempDir('fast-read-', async (dir) => {
      const textFile = join(dir, 'text.ts')
      const binFile = join(dir, 'bin.dat')
      const utf16File = join(dir, 'u16.ts')
      const bigFile = join(dir, 'big.ts')
      const symlinkTarget = join(dir, 'link.ts')

      writeFileSync(textFile, 'const x = 1\n', 'utf8')
      writeFileSync(binFile, Buffer.from([0x61, 0x00, 0x62]))
      writeFileSync(utf16File, Buffer.from([0xff, 0xfe, 0x61, 0x00]))
      writeFileSync(bigFile, 'a'.repeat(128), 'utf8')
      symlinkSync(textFile, symlinkTarget)

      assert.throws(() =>
        readVerifiedTextFile({
          rawPath: 'link.ts',
          displayPath: 'link.ts',
          lexicalPath: symlinkTarget,
          realPath: symlinkTarget,
          lexicalBase: dir,
          realBase: dir,
        }),
      )

      for (const bad of [binFile, utf16File]) {
        assert.throws(() =>
          readVerifiedTextFile({
            rawPath: bad,
            displayPath: bad,
            lexicalPath: bad,
            realPath: bad,
            lexicalBase: dir,
            realBase: dir,
          }),
        )
      }

      assert.throws(() =>
        readVerifiedTextFile(
          {
            rawPath: bigFile,
            displayPath: 'big.ts',
            lexicalPath: bigFile,
            realPath: bigFile,
            lexicalBase: dir,
            realBase: dir,
          },
          64,
        ),
      )
      assert.ok(MAX_FAST_TEXT_FILE_BYTES >= 10 * 1024 * 1024)
    })
  })
})

describe('lib/fast/spill', () => {
  it('enforces spill toggle, absolute cache dir validation, permissions, cap, and rotation', async () => {
    await withTempDir('fast-spill-', async (dir) => {
      assert.equal(isSpillEnabled({}), true)
      assert.equal(isSpillEnabled({ MAHIRO_PI_FAST_SPILL: 'off' }), false)
      assert.equal(isSpillEnabled({ MAHIRO_PI_FAST_SPILL: '0' }), false)

      const defaultDir = resolveSpillDir({ env: { MAHIRO_PI_FAST_CACHE_DIR: 'relative/unsafe' } })
      assert.ok(!defaultDir.startsWith('relative'))

      const spillDir = join(dir, 'cache')
      const written = writeSpillFile('hello spill', 'outline', { spillDir })
      assert.ok(written)
      assert.equal(written.truncated, false)
      assert.equal(readFileSync(written.path, 'utf8'), 'hello spill')
      if (process.platform !== 'win32') {
        assert.equal(statSync(spillDir).mode & 0o777, 0o700)
        assert.equal(statSync(written.path).mode & 0o777, 0o600)
      }

      const oversized = writeSpillFile('z'.repeat(SPILL_MAX_FILE_BYTES + 2048), 'big', { spillDir })
      assert.ok(oversized)
      assert.equal(oversized.truncated, true)
      assert.ok(oversized.bytes <= SPILL_MAX_FILE_BYTES)

      // Create extra files and verify TTL + maxFiles rotation
      const stale = join(spillDir, 'stale.txt')
      writeFileSync(stale, 'old', 'utf8')
      const past = new Date(Date.now() - 48 * 60 * 60 * 1000)
      utimesSync(stale, past, past)
      for (let i = 0; i < 4; i += 1) {
        const f = join(spillDir, `keep-${i}.txt`)
        writeFileSync(f, `k${i}`, 'utf8')
        chmodSync(f, 0o600)
      }
      rotateSpillFiles(spillDir, 2, 60_000, Date.now())
      assert.throws(() => lstatSync(stale))
    })
  })
})

describe('lib/fast/snapshot', () => {
  it('builds secret-safe git+tree+script snapshots within 1500 bytes and skips broad roots', async () => {
    const slashSnap = await buildWorkspaceSnapshot({ cwd: '/' })
    assert.match(slashSnap, /broad tree scan skipped/)
    const homeSnap = await buildWorkspaceSnapshot({ cwd: homedir() })
    assert.match(homeSnap, /broad tree scan skipped/)

    await withTempDir('fast-snap-', async (repo) => {
      runGit(repo, ['init'])
      runGit(repo, ['config', 'user.email', 'test@example.com'])
      runGit(repo, ['config', 'user.name', 'Test User'])

      writeFileSync(
        join(repo, 'package.json'),
        JSON.stringify({
          name: 'fixture-app',
          scripts: { test: 'node --test', build: 'tsc --noEmit' },
        }),
        'utf8',
      )
      writeFileSync(join(repo, 'pyproject.toml'), '[project]\nname = "fixture-py"\n', 'utf8')
      mkdirSync(join(repo, 'src'), { recursive: true })
      mkdirSync(join(repo, 'secrets'), { recursive: true })
      mkdirSync(join(repo, 'node_modules', 'pkg'), { recursive: true })
      writeFileSync(join(repo, 'src', 'keep.ts'), 'export const a = 1\n', 'utf8')
      writeFileSync(join(repo, 'src', 'old.ts'), 'export const b = 2\n', 'utf8')
      writeFileSync(join(repo, 'src', 'del.ts'), 'export const d = 3\n', 'utf8')

      runGit(repo, ['add', 'package.json', 'pyproject.toml', 'src/keep.ts', 'src/old.ts', 'src/del.ts'])
      runGit(repo, ['commit', '-m', 'init'])

      // Secrets and denied files should never appear or inflate (+N more)
      writeFileSync(join(repo, '.env'), 'API_KEY=supersecret\n', 'utf8')
      writeFileSync(join(repo, 'secrets', 'token.json'), '{"t":1}\n', 'utf8')
      writeFileSync(join(repo, 'src', 'pss-blocked.ts'), 'blocked\n', 'utf8')
      writeFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports={}\n', 'utf8')

      // Rename, delete, plus 13 visible dirty files -> 15 allowed git status changes (> 12 cap => +3 more)
      runGit(repo, ['mv', 'src/old.ts', 'src/renamed.ts'])
      rmSync(join(repo, 'src', 'del.ts'))
      for (let i = 0; i < 13; i += 1) {
        writeFileSync(
          join(repo, 'src', `extra-${String(i).padStart(2, '0')}.ts`),
          `export const n${i} = ${i}\n`,
        )
      }

      const service = createMockPermissionsService((surface, value) => {
        if (surface === 'path_read' && value && value.endsWith('pss-blocked.ts')) {
          return { state: 'deny' }
        }
        return { state: 'allow' }
      })

      const snap = await buildWorkspaceSnapshot({ cwd: repo, service })
      assert.ok(utf8ByteLength(snap) <= DEFAULT_SNAPSHOT_MAX_BYTES)
      assert.match(snap, /\[mahiro-fast snapshot\]/)
      assert.match(snap, /scripts: test, build/)
      assert.match(snap, /manifests: package\.json, pyproject\.toml/)
      assert.match(snap, /R src\/renamed\.ts/)
      assert.match(snap, /D src\/del\.ts/)
      assert.match(snap, /\(\+3 more\)/)
      assert.doesNotMatch(snap, /\.env/)
      assert.doesNotMatch(snap, /secrets\//)
      assert.doesNotMatch(snap, /pss-blocked/)
      assert.doesNotMatch(snap, /node_modules/)
    })
  })
})

describe('lib/fast/outline & lib/fast/slices', () => {
  it('extracts outlines across languages and packs within byte budget', () => {
    assert.equal(detectOutlineLanguage('a.ts'), 'ts-js')
    assert.equal(detectOutlineLanguage('b.py'), 'python')
    assert.equal(detectOutlineLanguage('c.go'), 'go')
    assert.equal(detectOutlineLanguage('d.rs'), 'rust')

    const tsOutline = extractFileOutline(
      'src/app.ts',
      [
        'export interface IConfig { enabled: boolean }',
        'export class Runner {',
        '  run(id: string): void {',
        '    console.log(id)',
        '  }',
        '}',
        'export const helper = (n: number) => {',
        '  return n + 1',
        '}',
      ].join('\n'),
    )
    assert.equal(tsOutline.language, 'ts-js')
    assert.ok(tsOutline.symbols.some((s) => s.name === 'IConfig'))
    assert.ok(tsOutline.symbols.some((s) => s.name === 'Runner'))
    assert.ok(tsOutline.symbols.some((s) => s.name === 'run' && s.kind === 'method'))
    assert.ok(tsOutline.symbols.some((s) => s.name === 'helper'))

    const pyOutline = extractFileOutline('main.py', 'class Worker:\n    def step(self):\n        pass\n')
    assert.ok(pyOutline.symbols.some((s) => s.name === 'Worker'))
    assert.ok(pyOutline.symbols.some((s) => s.name === 'step'))

    const packed = packOutlineToBudget([tsOutline, pyOutline], 140)
    assert.ok(packed.bytes <= 140)
  })

  it('parses slice specs, fails closed on whole batch before leaking content, and spills oversize output', async () => {
    assert.deepEqual(parseSliceSpec('src/a.ts:10-25'), { path: 'src/a.ts', startLine: 10, endLine: 25 })
    assert.deepEqual(parseSliceSpec({ path: 'src/a.ts' }), { path: 'src/a.ts', startLine: 1, endLine: 200 })
    assert.throws(() => parseSliceSpec('src/a.ts:30-10'))
    assert.throws(() => parseSliceSpec({ path: 'src/a.ts', startLine: 0 }))

    await withTempDir('fast-tools-', async (dir) => {
      const repo = join(dir, 'repo')
      const spillDir = join(dir, 'spill')
      mkdirSync(join(repo, 'src'), { recursive: true })
      const lines = Array.from({ length: 400 }, (_, i) => `export const line_${i + 1} = "${'v'.repeat(40)}"`)
      writeFileSync(join(repo, 'src', 'large.ts'), `${lines.join('\n')}\n`, 'utf8')
      writeFileSync(join(repo, '.env'), 'SECRET=fail-batch\n', 'utf8')

      const sid = 'fast-core-tools-sid'
      const service = createMockPermissionsService((surface, value) => {
        if (surface === 'path_read' && value?.endsWith('/blocked.ts')) {
          return { state: 'deny', reason: 'blocked file' }
        }
        return { state: 'allow' }
      })
      const cleanup = registerSessionService(sid, service)

      try {
        // Whole-batch fail-closed preflight: 1st file valid, 2nd blocked -> zero output leaked
        await assert.rejects(
          () => runFastOutline({ paths: ['src/large.ts', '.env'] }, { cwd: repo, sessionId: sid, spillDir }),
          /secret/i,
        )
        await assert.rejects(
          () =>
            runFastSlices(
              { slices: ['src/large.ts:1-5', { path: 'src/blocked.ts', startLine: 1, endLine: 5 }] },
              { cwd: repo, sessionId: sid, spillDir },
            ),
          /blocked file/,
        )

        const outlineRes = await runFastOutline(
          { paths: ['src/large.ts'], maxBytes: 1200 },
          { cwd: repo, sessionId: sid, spillDir },
        )
        assert.ok(utf8ByteLength(outlineRes.text) <= 1200)
        assert.ok(outlineRes.spillPath)
        assert.match(outlineRes.text, /spill:/i)

        const slicesRes = await runFastSlices(
          { slices: ['src/large.ts:10-20'] },
          { cwd: repo, sessionId: sid, spillDir },
        )
        assert.ok(utf8ByteLength(slicesRes.text) <= DEFAULT_INLINE_MAX_BYTES)
        assert.match(slicesRes.text, /10\| export const line_10/)
        assert.match(slicesRes.text, /20\| export const line_20/)
        assert.equal(slicesRes.spillPath, undefined)
      } finally {
        cleanup()
      }
    })
  })
})

describe('lib/fast/benchmark', () => {
  it('summarizes baseline vs fast_enabled main/subagent cohorts and skips symlinks or oversized files', async () => {
    await withTempDir('fast-bench-', async (sessionsDir) => {
      mkdirSync(join(sessionsDir, 'tasks'), { recursive: true })

      const baselineLines = [
        JSON.stringify({ type: 'session', version: 3, id: 's-base', cwd: '/tmp/app' }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          timestamp: '2026-12-04T00:00:00.000Z',
          message: { role: 'user', content: [{ type: 'text', text: 'inspect' }], timestamp: 1_000 },
        }),
        JSON.stringify({
          type: 'message',
          id: 'm2',
          timestamp: '2026-12-04T00:00:05.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: 'a.ts' } }],
            usage: { input: 100, cacheRead: 900, cacheWrite: 0, output: 50 },
            timestamp: 6_000,
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'm3',
          timestamp: '2026-12-04T00:00:06.000Z',
          message: {
            role: 'toolResult',
            toolCallId: 'tc1',
            toolName: 'read',
            content: [{ type: 'text', text: 'x'.repeat(200) }],
            timestamp: 7_000,
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'm3b',
          timestamp: '2026-12-04T00:00:07.500Z',
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'tc1b', name: 'grep', arguments: { pattern: 'foo' } }],
            usage: { input: 120, cacheRead: 900, cacheWrite: 0, output: 40 },
            timestamp: 8_000,
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'm3c',
          timestamp: '2026-12-04T00:00:08.500Z',
          message: {
            role: 'toolResult',
            toolCallId: 'tc1b',
            toolName: 'grep',
            content: [{ type: 'text', text: 'src/a.ts:1:foo' }],
            timestamp: 8_500,
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'm4',
          timestamp: '2026-12-04T00:00:10.000Z',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'toolCall',
                id: 'tc2',
                name: 'codemode',
                arguments: { code: 'await read("a.ts"); await grep("foo");' },
              },
            ],
            timestamp: 11_000,
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'm5',
          timestamp: '2026-12-04T00:00:11.000Z',
          message: {
            role: 'toolResult',
            toolCallId: 'tc2',
            toolName: 'codemode',
            content: [{ type: 'text', text: 'z'.repeat(9500) }],
            timestamp: 12_000,
          },
        }),
      ]
      writeFileSync(join(sessionsDir, 'main-base.jsonl'), `${baselineLines.join('\n')}\n`, 'utf8')

      const fastLines = [
        JSON.stringify({ type: 'session', version: 3, id: 's-fast', cwd: '/tmp/app' }),
        JSON.stringify({
          type: 'message',
          id: 'f1',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'toolCall',
                id: 'ftc1',
                name: 'mh_fast_outline',
                arguments: { paths: ['src/index.ts'] },
              },
            ],
            timestamp: 20_000,
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'f2',
          message: {
            role: 'toolResult',
            toolCallId: 'ftc1',
            toolName: 'mh_fast_outline',
            content: [{ type: 'text', text: '== src/index.ts ==' }],
            timestamp: 20_100,
          },
        }),
      ]
      writeFileSync(join(sessionsDir, 'main-fast.jsonl'), `${fastLines.join('\n')}\n`, 'utf8')

      const subLines = [
        JSON.stringify({ type: 'session', version: 3, id: 's-sub', cwd: '/tmp/app' }),
        JSON.stringify({
          type: 'message',
          id: 'u1',
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'stc1', name: 'bash', arguments: { command: 'ls' } }],
            timestamp: 30_000,
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'u2',
          message: {
            role: 'toolResult',
            toolCallId: 'stc1',
            toolName: 'bash',
            content: [{ type: 'text', text: 'ok' }],
            timestamp: 30_050,
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'u3',
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'stc2', name: 'bash', arguments: { command: 'pwd' } }],
            timestamp: 32_000,
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'u4',
          message: {
            role: 'toolResult',
            toolCallId: 'stc2',
            toolName: 'bash',
            content: [{ type: 'text', text: '/tmp/app' }],
            timestamp: 32_050,
          },
        }),
      ]
      writeFileSync(join(sessionsDir, 'tasks', 'sub-1.jsonl'), `${subLines.join('\n')}\n`, 'utf8')

      writeFileSync(join(sessionsDir, 'too-big.jsonl'), `${'a'.repeat(30_000)}\n`, 'utf8')
      symlinkSync(join(sessionsDir, 'main-base.jsonl'), join(sessionsDir, 'sym-ignored.jsonl'))

      const report = await runSessionBenchmark({
        sessionsDir,
        maxFileMb: 0.02,
        recent: 10,
      })

      assert.equal(report.byKind.main.sessions, 2)
      assert.equal(report.byKind.subagent.sessions, 1)
      assert.equal(report.skipped.symlinks, 1)
      assert.equal(report.skipped.tooLarge, 1)

      assert.equal(report.byCohort.mainBaseline.sessions, 1)
      assert.equal(report.byCohort.mainBaseline.codemodeResultBytes.overBloatCount, 1)
      assert.equal(report.byCohort.mainBaseline.readExploreStreaks.streaks, 1)
      assert.equal(report.byCohort.mainBaseline.readExploreStreaks.extraTurns, 1)

      assert.equal(report.byCohort.mainFastEnabled.sessions, 1)
      assert.equal(
        Object.values(report.byCohort.mainFastEnabled.fastToolCalls).reduce((sum, count) => sum + count, 0),
        1,
      )

      assert.equal(report.byCohort.subagentBaseline.sessions, 1)
      assert.equal(report.byCohort.subagentBaseline.bashStreaks.streaks, 1)

      const formatted = formatBenchmarkReport(report)
      assert.match(formatted, /mahiro-fast offline session benchmark/)
      assert.match(formatted, /main \(baseline\)/)
      assert.match(formatted, /main \(fast-enabled\)/)
      assert.match(formatted, /subagent \(baseline\)/)
    })
  })
})
