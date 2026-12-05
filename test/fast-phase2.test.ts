import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { formatBenchmarkReport, runSessionBenchmark } from '../lib/fast/benchmark.ts'
import { DEFAULT_INLINE_MAX_BYTES, foldHeadTailUtf8, utf8ByteLength } from '../lib/fast/budget.ts'
import { runFastChecks } from '../lib/fast/checks.ts'
import { runFastApplyEdits } from '../lib/fast/edits.ts'
import {
  type IFastApprovalLedger,
  assertFastCheckCommandAllowed,
  assertFastReadPathAllowed,
  assertFastWritePathAllowed,
  isSnapshotPathAllowed,
  readVerifiedTextFileWithStat,
  tokenizeSafeCheckCommand,
} from '../lib/fast/security.ts'

import { type IMockPermissionDecision, withPssSession, withTempDir } from './fixtures/fast-test-harness.ts'

function defaultAllowResolver(surface: string): IMockPermissionDecision {
  if (surface === 'external_directory') {
    return { state: 'allow', matchedPattern: '*', source: 'default', origin: 'builtin' }
  }
  if (
    surface === 'mh_fast_apply_edits' ||
    surface === 'mh_fast_run_checks' ||
    surface === 'path_read' ||
    surface === 'path_write' ||
    surface === 'bash'
  ) {
    return { state: 'allow', matchedPattern: '*', source: 'rule', origin: 'project' }
  }
  return { state: 'allow', matchedPattern: '*', source: 'rule', origin: 'global' }
}

function createWorkspaceFixture(baseDir: string) {
  const workspace = join(baseDir, 'workspace')
  const outside = join(baseDir, 'outside')
  mkdirSync(join(workspace, 'src'), { recursive: true, mode: 0o700 })
  mkdirSync(outside, { recursive: true, mode: 0o700 })

  writeFileSync(join(workspace, 'src', 'a.ts'), 'export const a = 1\nexport const label = "alpha"\n', 'utf8')
  writeFileSync(join(workspace, 'src', 'b.ts'), 'export const b = 2\nexport const item = "foo"\n', 'utf8')
  writeFileSync(
    join(workspace, 'src', 'multi.ts'),
    'export const x = "dup"\nexport const y = "dup"\nexport const z = "dup"\n',
    'utf8',
  )
  writeFileSync(join(workspace, 'src', 'blocked.ts'), 'export const blocked = true\n', 'utf8')
  writeFileSync(join(workspace, '.env'), 'API_KEY=secret\n', 'utf8')
  writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE=1\n', 'utf8')
  symlinkSync(join(workspace, '.env'), join(workspace, 'src', 'link-env.ts'))
  symlinkSync(join(outside, 'secret.txt'), join(workspace, 'src', 'link-outside.ts'))

  const gitRes = spawnSync('git', ['init', '-q'], { cwd: workspace, encoding: 'utf8', timeout: 15_000 })
  assert.equal(gitRes.status, 0, `git init failed: ${gitRes.stderr}`)
  writeFileSync(join(workspace, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n', 'utf8')

  return { workspace, outside }
}

function createAlwaysAllowLedger(): IFastApprovalLedger {
  return {
    allowsTool: () => true,
    allowsPath: () => true,
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') {
      return false
    }
    throw error
  }
}

describe('Phase 2 budget folding (foldHeadTailUtf8)', () => {
  it('leaves under-budget ASCII and multibyte UTF-8 text unfolded', () => {
    const text = 'สวัสดี 🚀\nline 2\n'
    const result = foldHeadTailUtf8(text, DEFAULT_INLINE_MAX_BYTES)
    assert.equal(result.folded, false)
    assert.equal(result.text, text)
    assert.equal(result.omittedBytes, 0)
    assert.equal(result.omittedLines, 0)
    assert.equal(result.bytes, utf8ByteLength(text))
  })

  it('folds over-budget multibyte UTF-8 cleanly without broken surrogates and respects custom labels', () => {
    const lines = Array.from({ length: 120 }, (_, i) => `row-${String(i).padStart(3, '0')}: กขคง 🚀 payload`)
    const input = lines.join('\n')
    const result = foldHeadTailUtf8(input, 900, { label: 'lines' })

    assert.equal(result.folded, true)
    assert.ok(result.bytes <= 900)
    assert.equal(result.bytes, utf8ByteLength(result.text))
    assert.ok(result.omittedBytes > 0)
    assert.ok(result.omittedLines > 0)
    assert.match(result.text, /row-000/)
    assert.match(result.text, /row-119/)
    assert.match(result.text, /\[folded \d+ B \/ \d+ lines; lines\]/)
    assert.equal(Buffer.from(result.text, 'utf8').toString('utf8'), result.text)
    assert.equal(result.text.includes('\uFFFD'), false)
  })

  it('clamps tiny budgets (64, 24, 8, 0) safely without exceeding maxBytes', () => {
    const input = 'หัวข้อทดสอบ 🚀\n'.repeat(40)
    for (const budget of [64, 24, 8, 0]) {
      const result = foldHeadTailUtf8(input, budget)
      assert.ok(result.bytes <= budget, `budget=${budget} exceeded: ${result.bytes}`)
      assert.equal(result.bytes, utf8ByteLength(result.text))
      assert.equal(result.text.includes('\uFFFD'), false)
      if (budget === 0) {
        assert.equal(result.text, '')
      }
    }
  })
})

describe('Phase 2 atomic edits (runFastApplyEdits)', () => {
  it('applies multi-file edits atomically and preserves literal $ replacement sequences', async () => {
    await withTempDir(async (dir) => {
      const { workspace } = createWorkspaceFixture(dir)
      await withPssSession('p2-edit-literal', defaultAllowResolver, async () => {
        const res = await runFastApplyEdits(
          {
            edits: [
              {
                path: 'src/a.ts',
                oldText: 'export const label = "alpha"',
                newText: 'export const label = "$&-$1-$$-$\'"',
              },
              {
                path: 'src/b.ts',
                oldText: 'export const item = "foo"',
                newText: 'export const item = "bar-$`"',
              },
            ],
          },
          { cwd: workspace, sessionId: 'p2-edit-literal' },
        )

        assert.equal(res.dryRun, false)
        assert.equal(res.filesModified, 2)
        assert.equal(res.editsApplied, 2)
        assert.equal(res.totalReplacements, 2)
        assert.ok(readFileSync(join(workspace, 'src', 'a.ts'), 'utf8').includes('"$&-$1-$$-$\'"'))
        assert.ok(readFileSync(join(workspace, 'src', 'b.ts'), 'utf8').includes('"bar-$`"'))
      })
    })
  })

  it('handles sequential edits on the same file and reports NOOP when net bytes are unchanged', async () => {
    await withTempDir(async (dir) => {
      const { workspace } = createWorkspaceFixture(dir)
      const before = readFileSync(join(workspace, 'src', 'a.ts'), 'utf8')
      await withPssSession('p2-edit-noop', defaultAllowResolver, async () => {
        const res = await runFastApplyEdits(
          {
            edits: [
              { path: 'src/a.ts', oldText: '"alpha"', newText: '"beta"' },
              { path: 'src/a.ts', oldText: '"beta"', newText: '"alpha"' },
            ],
          },
          { cwd: workspace, sessionId: 'p2-edit-noop' },
        )

        assert.equal(res.filesModified, 0)
        assert.equal(res.editsApplied, 2)
        assert.match(res.text, /NOOP src\/a\.ts/)
        assert.match(res.text, /\(sequential edits resulted in no net byte changes\)/)
        assert.equal(readFileSync(join(workspace, 'src', 'a.ts'), 'utf8'), before)
      })
    })
  })

  it('supports replaceAll and enforces expectedOccurrences match/mismatch', async () => {
    await withTempDir(async (dir) => {
      const { workspace } = createWorkspaceFixture(dir)
      await withPssSession('p2-edit-replace-all', defaultAllowResolver, async () => {
        await assert.rejects(
          () =>
            runFastApplyEdits(
              { edits: [{ path: 'src/multi.ts', oldText: '"dup"', newText: '"one"' }] },
              { cwd: workspace, sessionId: 'p2-edit-replace-all' },
            ),
          /matched 3 times|expectedOccurrences/i,
        )

        await assert.rejects(
          () =>
            runFastApplyEdits(
              {
                edits: [
                  {
                    path: 'src/multi.ts',
                    oldText: '"dup"',
                    newText: '"one"',
                    replaceAll: true,
                    expectedOccurrences: 2,
                  },
                ],
              },
              { cwd: workspace, sessionId: 'p2-edit-replace-all' },
            ),
          /expectedOccurrences|found 3/i,
        )

        const ok = await runFastApplyEdits(
          {
            edits: [
              {
                path: 'src/multi.ts',
                oldText: '"dup"',
                newText: '"one"',
                replaceAll: true,
                expectedOccurrences: 3,
              },
            ],
          },
          { cwd: workspace, sessionId: 'p2-edit-replace-all' },
        )
        assert.equal(ok.totalReplacements, 3)
        assert.equal(readFileSync(join(workspace, 'src', 'multi.ts'), 'utf8').match(/"one"/g)?.length, 3)
      })
    })
  })

  it('supports dryRun without mutating files and emits CRLF mismatch hints', async () => {
    await withTempDir(async (dir) => {
      const { workspace } = createWorkspaceFixture(dir)
      writeFileSync(join(workspace, 'src', 'crlf.ts'), 'const k = 1;\r\nconst v = 2;\r\n', 'utf8')
      const origA = readFileSync(join(workspace, 'src', 'a.ts'), 'utf8')

      await withPssSession('p2-edit-dry', defaultAllowResolver, async () => {
        const dry = await runFastApplyEdits(
          {
            dryRun: true,
            edits: [{ path: 'src/a.ts', oldText: 'export const a = 1', newText: 'export const a = 99' }],
          },
          { cwd: workspace, sessionId: 'p2-edit-dry' },
        )
        assert.equal(dry.dryRun, true)
        assert.equal(dry.filesModified, 0)
        assert.match(dry.text, /^\[mh_fast_apply_edits dry-run\]/)
        assert.equal(readFileSync(join(workspace, 'src', 'a.ts'), 'utf8'), origA)

        await assert.rejects(
          () =>
            runFastApplyEdits(
              {
                edits: [
                  { path: 'src/crlf.ts', oldText: 'const k = 1;\nconst v = 2;', newText: 'const k = 3;' },
                ],
              },
              { cwd: workspace, sessionId: 'p2-edit-dry' },
            ),
          /CRLF|\\r\\n/i,
        )
      })
    })
  })

  it('validates the entire batch fail-closed before touching earlier valid files', async () => {
    await withTempDir(async (dir) => {
      const { workspace } = createWorkspaceFixture(dir)
      const origA = readFileSync(join(workspace, 'src', 'a.ts'), 'utf8')

      await withPssSession('p2-edit-batch-fail', defaultAllowResolver, async () => {
        await assert.rejects(
          () =>
            runFastApplyEdits(
              {
                edits: [
                  { path: 'src/a.ts', oldText: 'export const a = 1', newText: 'export const a = 42' },
                  { path: 'src/b.ts', oldText: 'NON_EXISTENT_SNIPPET', newText: 'x' },
                ],
              },
              { cwd: workspace, sessionId: 'p2-edit-batch-fail' },
            ),
          /oldText not found/i,
        )
        assert.equal(readFileSync(join(workspace, 'src', 'a.ts'), 'utf8'), origA)
      })
    })
  })

  it('rolls back committed files and preserves file mode on mid-commit failure or TOCTOU drift', async () => {
    await withTempDir(async (dir) => {
      const { workspace } = createWorkspaceFixture(dir)
      const fileA = join(workspace, 'src', 'a.ts')
      const fileB = join(workspace, 'src', 'b.ts')
      chmodSync(fileA, 0o755)
      const origA = readFileSync(fileA, 'utf8')
      const origB = readFileSync(fileB, 'utf8')

      await withPssSession('p2-edit-rollback', defaultAllowResolver, async () => {
        await assert.rejects(
          () =>
            runFastApplyEdits(
              {
                edits: [
                  { path: 'src/a.ts', oldText: 'export const a = 1', newText: 'export const a = 10' },
                  { path: 'src/b.ts', oldText: 'export const b = 2', newText: 'export const b = 20' },
                ],
              },
              {
                cwd: workspace,
                sessionId: 'p2-edit-rollback',
                _beforeCommitFile(_displayPath, index) {
                  if (index === 1) {
                    throw new Error('simulated commit crash')
                  }
                },
              },
            ),
          /Failed to apply edits at src\/b\.ts: simulated commit crash; rolled back 1 file\(s\)/,
        )
        assert.equal(readFileSync(fileA, 'utf8'), origA)
        assert.equal(readFileSync(fileB, 'utf8'), origB)
        assert.equal(statSync(fileA).mode & 0o777, 0o755)

        await assert.rejects(
          () =>
            runFastApplyEdits(
              {
                edits: [
                  { path: 'src/a.ts', oldText: 'export const a = 1', newText: 'export const a = 11' },
                  { path: 'src/b.ts', oldText: 'export const b = 2', newText: 'export const b = 22' },
                ],
              },
              {
                cwd: workspace,
                sessionId: 'p2-edit-rollback',
                _beforeCommitFile(displayPath) {
                  if (displayPath === 'src/b.ts') {
                    writeFileSync(fileB, `${origB}// external concurrent write\n`, 'utf8')
                  }
                },
              },
            ),
          /Failed to apply edits at src\/b\.ts: Concurrent modification detected \(TOCTOU\) for .*src\/b\.ts; rolled back 1 file\(s\)/,
        )
        assert.equal(readFileSync(fileA, 'utf8'), origA)
        assert.ok(readFileSync(fileB, 'utf8').includes('external concurrent write'))
      })
    })
  })

  it('blocks secret, symlink, .git, traversal, root, and PSS-disallowed write paths without existence oracles', async () => {
    await withTempDir(async (dir) => {
      const { workspace } = createWorkspaceFixture(dir)

      await withPssSession(
        'p2-edit-sec',
        (surface, value) => {
          if (surface === 'path_write' && value?.endsWith('denied.ts')) {
            return { state: 'deny', matchedPattern: '**/denied.ts', reason: 'write blocked' }
          }
          if (surface === 'edit' && value?.endsWith('blocked.ts')) {
            return { state: 'deny', matchedPattern: 'src/blocked.ts', reason: 'explicit edit block' }
          }
          if (surface === 'write' && value?.endsWith('wildcard-ok.ts')) {
            return { state: 'deny', matchedPattern: '*', reason: 'wildcard ignored for native write' }
          }
          return defaultAllowResolver(surface)
        },
        async (service) => {
          const check = (p: string, expected: RegExp) =>
            assert.throws(() => assertFastWritePathAllowed(p, workspace, service), expected)

          check('.env', /Blocked secret path/)
          check('.env.nonexistent', /Blocked secret path/)
          check(
            'src/link-env.ts',
            /Secret file alias read blocked|Blocked secret path|Refusing to edit symlink/,
          )
          check('src/link-outside.ts', /Refusing to edit symlink/)
          check('.git/config', /Blocked protected \.git path/)
          check('.git/hooks/pre-commit', /Blocked protected \.git path/)
          check('../outside/secret.txt', /Path escapes workspace root/)
          check('.', /Cannot edit workspace root directory/)
          check('src/missing-denied.ts', /PSS path_write deny/)
          check('src/blocked.ts', /PSS edit deny/)

          writeFileSync(join(workspace, 'src', 'wildcard-ok.ts'), 'export const w = 1\n', 'utf8')
          const verified = assertFastWritePathAllowed('src/wildcard-ok.ts', workspace, service)
          assert.equal(verified.displayPath, 'src/wildcard-ok.ts')
        },
      )
    })
  })

  it('rejects directory and leaf symlinks in read and edit without target existence oracles and blocks .git reads', async () => {
    await withTempDir(async (dir) => {
      const { workspace, outside } = createWorkspaceFixture(dir)
      const extExisting = join(outside, 'secret.txt')
      const extMissing = join(outside, 'missing-target.txt')
      symlinkSync(extExisting, join(workspace, 'src', 'ext-existing.ts'))
      symlinkSync(extMissing, join(workspace, 'src', 'ext-missing.ts'))
      symlinkSync(outside, join(workspace, 'src', 'dir-link'))
      symlinkSync(join(workspace, '.git', 'config'), join(workspace, 'src', 'link-git.ts'))

      await withPssSession('fast-symlink-oracle', defaultAllowResolver, (service) => {
        for (const rel of [
          'src/ext-existing.ts',
          'src/ext-missing.ts',
          'src/dir-link/secret.txt',
          'src/dir-link/missing-target.txt',
          'src/link-git.ts',
        ]) {
          assert.throws(() => assertFastReadPathAllowed(rel, workspace, service), {
            name: 'Error',
            message: `Refusing to read symlink: ${rel}`,
          })
          assert.throws(() => assertFastWritePathAllowed(rel, workspace, service), {
            name: 'Error',
            message: `Refusing to edit symlink: ${rel}`,
          })
        }

        assert.throws(
          () => assertFastReadPathAllowed('.git/HEAD', workspace, service),
          /Blocked protected \.git path/,
        )
        assert.throws(
          () => assertFastReadPathAllowed('.git/config', workspace, service),
          /Blocked protected \.git path/,
        )

        const verified = assertFastWritePathAllowed('src/a.ts', workspace, service)
        const withStat = readVerifiedTextFileWithStat(verified)
        assert.equal(typeof withStat.stat.dev, 'bigint')
        assert.equal(typeof withStat.stat.ino, 'bigint')
        assert.equal(typeof withStat.stat.size, 'bigint')
        assert.equal(typeof withStat.stat.mtimeNs, 'bigint')
        assert.ok(withStat.stat.mtimeNs > 0n)
      })
    })
  })
})

describe('Phase 2 command tokenization & execution (runFastChecks)', () => {
  it('accepts safe commands and blocks shell metacharacters, wrappers, inline env, globs, tilde, and unsafe quotes', () => {
    assert.deepEqual(tokenizeSafeCheckCommand("node -e 'console.log(123)'").argv, [
      'node',
      '-e',
      'console.log(123)',
    ])
    assert.equal(tokenizeSafeCheckCommand('pnpm check:fast').normalizedCommand, 'pnpm check:fast')

    const rejected = [
      'echo a; echo b',
      'echo a && echo b',
      'echo a || echo b',
      'echo a | cat',
      'echo `id`',
      'echo $(id)',
      'echo hi > out.txt',
      'cat < in.txt',
      'echo a\necho b',
      'echo "unclosed',
      "node -e 'unclosed",
      'sh -c "echo hi"',
      'bash -c "echo hi"',
      '/bin/sh -c true',
      '/usr/bin/env node -v',
      'sudo node -v',
      'NODE_ENV=test node -v',
      'ls src/*.ts',
      'cat ~/secret',
      'echo a?b',
      'node -e "console.log($HOME)"',
      'node -e "console.log(`id`)"',
      'node -e "a\\nb"',
    ]

    for (const cmd of rejected) {
      assert.throws(
        () => tokenizeSafeCheckCommand(cmd),
        /Refusing|Unclosed|Inline environment|metacharacter|shell wrapper|Wrapper\/shell|Unsupported shell expansion|glob|Double-quoted|Multi-line/i,
        cmd,
      )
    }
  })

  it('runs checks concurrently while preserving input order and reporting mixed pass/fail counts', async () => {
    await withTempDir(async (dir) => {
      const { workspace } = createWorkspaceFixture(dir)
      const helper = join(workspace, 'helper.mjs')
      writeFileSync(
        helper,
        [
          'const delay = Number(process.argv[2] ?? 0)',
          'const code = Number(process.argv[3] ?? 0)',
          'const tag = process.argv[4] ?? "ok"',
          'setTimeout(() => { console.log("DONE:" + tag); process.exit(code) }, delay)',
        ].join('\n'),
        'utf8',
      )

      await withPssSession('p2-checks-conc', defaultAllowResolver, async () => {
        const start = Date.now()
        const res = await runFastChecks(
          {
            concurrency: 4,
            checks: [
              { name: 'slow-pass', command: 'node helper.mjs 260 0 first' },
              { name: 'fast-fail', command: 'node helper.mjs 20 2 second' },
              { name: 'mid-pass', command: 'node helper.mjs 120 0 third' },
              { name: 'fast-pass', command: 'node helper.mjs 10 0 fourth' },
            ],
          },
          { cwd: workspace, sessionId: 'p2-checks-conc' },
        )
        const elapsed = Date.now() - start

        assert.ok(elapsed < 750, `expected concurrent run under 750ms, got ${elapsed}ms`)
        assert.equal(res.total, 4)
        assert.equal(res.passed, 3)
        assert.equal(res.failed, 1)
        assert.equal(res.allPassed, false)
        assert.deepEqual(
          res.results.map((r) => [r.name, r.status, r.exitCode]),
          [
            ['slow-pass', 'passed', 0],
            ['fast-fail', 'failed', 2],
            ['mid-pass', 'passed', 0],
            ['fast-pass', 'passed', 0],
          ],
        )
      })
    })
  })

  it('supports failFast skipping subsequent queued checks', async () => {
    await withTempDir(async (dir) => {
      const { workspace } = createWorkspaceFixture(dir)
      writeFileSync(
        join(workspace, 'step.mjs'),
        'const code = Number(process.argv[2] ?? 0); console.log("step:" + code); process.exit(code)\n',
        'utf8',
      )

      await withPssSession('p2-checks-failfast', defaultAllowResolver, async () => {
        const res = await runFastChecks(
          {
            concurrency: 1,
            failFast: true,
            checks: [
              { name: 'c1-fail', command: 'node step.mjs 1' },
              { name: 'c2-skip', command: 'node step.mjs 0' },
            ],
          },
          { cwd: workspace, sessionId: 'p2-checks-failfast' },
        )
        assert.equal(res.failed, 1)
        assert.equal(res.skipped, 1)
        assert.equal(res.results[1]?.status, 'skipped')
        assert.match(res.text, /\[SKIP\].*c2-skip/)
        assert.match(res.text, /skipped due to failFast/)
      })
    })
  })

  it('kills entire POSIX process group (-pid) on timeout and AbortSignal', async () => {
    await withTempDir(async (dir) => {
      const { workspace } = createWorkspaceFixture(dir)
      writeFileSync(
        join(workspace, 'spawn-grandchild.mjs'),
        [
          'import { spawn } from "node:child_process"',
          'import { writeFileSync } from "node:fs"',
          'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"])',
          'console.log("GRANDCHILD_PID:" + child.pid)',
          'if (process.argv[2]) writeFileSync(process.argv[2], String(child.pid), "utf8")',
          'setInterval(() => {}, 10000)',
        ].join('\n'),
        'utf8',
      )

      const waitForCondition = async (checkFn: () => boolean, deadlineMs = 3_000) => {
        const started = Date.now()
        while (!checkFn()) {
          if (Date.now() - started >= deadlineMs) {
            return false
          }
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        return true
      }

      await withPssSession('p2-checks-kill', defaultAllowResolver, async () => {
        const timed = await runFastChecks(
          {
            timeoutMs: 1_000,
            checks: [{ name: 'hang-timeout', command: 'node spawn-grandchild.mjs' }],
          },
          { cwd: workspace, sessionId: 'p2-checks-kill' },
        )
        assert.equal(timed.timedOut, 1)
        assert.equal(timed.results[0]?.status, 'timed_out')
        const timeoutPidMatch = timed.results[0]?.output.match(/GRANDCHILD_PID:(\d+)/)
        assert.ok(timeoutPidMatch?.[1], `missing grandchild pid in output: ${timed.results[0]?.output}`)
        const timeoutPid = Number(timeoutPidMatch[1])
        await waitForCondition(() => !isPidAlive(timeoutPid), 1_000)
        assert.equal(isPidAlive(timeoutPid), false, 'timeout grandchild survived')

        const readyFile = join(workspace, 'ready-abort.txt')
        const controller = new AbortController()
        const abortRun = runFastChecks(
          {
            timeoutMs: 10_000,
            checks: [{ name: 'hang-abort', command: 'node spawn-grandchild.mjs ready-abort.txt' }],
          },
          { cwd: workspace, sessionId: 'p2-checks-kill', signal: controller.signal },
        )

        const ready = await waitForCondition(
          () => existsSync(readyFile) && /^\d+$/.test(readFileSync(readyFile, 'utf8').trim()),
          3_000,
        )
        assert.equal(ready, true, 'abort grandchild did not signal readiness')
        const abortPid = Number(readFileSync(readyFile, 'utf8').trim())
        assert.equal(isPidAlive(abortPid), true, 'abort grandchild should be running before abort')

        controller.abort()
        await assert.rejects(() => abortRun, /^Error: Aborted$|Aborted/)
        await waitForCondition(() => !isPidAlive(abortPid), 1_000)
        assert.equal(isPidAlive(abortPid), false, 'abort grandchild survived')
      })
    })
  })

  it('folds inline output within maxBytes keeping failing details over noisy pass and spills full 0600 file', async () => {
    await withTempDir(async (dir) => {
      const { workspace } = createWorkspaceFixture(dir)
      const spillDir = join(dir, 'spills')
      writeFileSync(
        join(workspace, 'noisy-pass.mjs'),
        'for (let i = 0; i < 400; i++) console.log("PASS_NOISE_LINE_" + i + "_" + "x".repeat(40))\n',
        'utf8',
      )
      writeFileSync(
        join(workspace, 'noisy-fail.mjs'),
        [
          'console.log("FAIL_HEAD_MARKER")',
          'for (let i = 0; i < 200; i++) console.log("FAIL_MID_" + i + "_" + "y".repeat(40))',
          'console.log("FAIL_TAIL_MARKER")',
          'process.exit(1)',
        ].join('\n'),
        'utf8',
      )

      await withPssSession('p2-checks-fold', defaultAllowResolver, async () => {
        const res = await runFastChecks(
          {
            concurrency: 1,
            maxBytes: 3_600,
            checks: [
              { name: 'noisy-pass', command: 'node noisy-pass.mjs' },
              { name: 'noisy-fail', command: 'node noisy-fail.mjs' },
            ],
          },
          { cwd: workspace, sessionId: 'p2-checks-fold', spillDir },
        )

        assert.equal(res.truncated, true)
        assert.ok(res.bytes <= 3_600, `expected <= 3600 bytes, got ${res.bytes}`)
        assert.match(res.text, /FAIL_HEAD_MARKER/)
        assert.match(res.text, /FAIL_TAIL_MARKER/)
        assert.ok(res.spillPath, 'expected spillPath when folded')
        assert.ok(existsSync(res.spillPath))
        assert.equal(statSync(spillDir).mode & 0o777, 0o700)
        assert.equal(statSync(res.spillPath).mode & 0o777, 0o600)
        const spilled = readFileSync(res.spillPath, 'utf8')
        assert.match(spilled, /PASS_NOISE_LINE_399/)
        assert.match(spilled, /FAIL_TAIL_MARKER/)
      })
    })
  })

  it('guards KEY=VALUE, glued short flags, in-workspace/external executables, dangling symlinks, and pre-PSS probe order', async () => {
    await withTempDir(async (dir) => {
      const { workspace, outside } = createWorkspaceFixture(dir)
      const realWorkspace = realpathSync(workspace)
      const realOutside = realpathSync(outside)
      mkdirSync(join(workspace, 'bin'), { recursive: true, mode: 0o700 })
      mkdirSync(join(workspace, 'packages', 'app', 'sub'), { recursive: true, mode: 0o700 })
      writeFileSync(join(workspace, '..file'), 'ok\n', 'utf8')
      writeFileSync(join(workspace, 'packages', 'app', '..file'), 'ok\n', 'utf8')
      writeFileSync(join(workspace, 'packages', 'app', 'report.txt'), 'ok\n', 'utf8')
      writeFileSync(join(workspace, 'bin', 'local-check'), '#!/bin/sh\nexit 0\n', 'utf8')
      chmodSync(join(workspace, 'bin', 'local-check'), 0o700)
      writeFileSync(join(outside, 'ext-tool'), '#!/bin/sh\nexit 0\n', 'utf8')
      chmodSync(join(outside, 'ext-tool'), 0o700)
      symlinkSync(join(outside, 'ext-tool'), join(workspace, 'bin', 'escape-tool'))
      symlinkSync(join(outside, 'missing-dangling.txt'), join(workspace, 'dangling-outside'))
      symlinkSync(join(outside, 'secret.txt'), join(workspace, 'src', 'denied-link.ts'))
      symlinkSync(outside, join(workspace, 'src', 'dir-link'))

      // High 1: KEY=VALUE, glued/bundled short flags, `@`, `,`, `:`, and punctuation flag prefixes
      await withPssSession('fast-high1-flags', defaultAllowResolver, (service) => {
        for (const cmd of [
          'node src/a.ts OUT=/etc/passwd',
          'node src/a.ts ENV_FILE=.env',
          'node src/a.ts GIT_DIR=.git',
          'git -C/etc status',
          'git -C.git status',
          'sed -f.env src/a.ts',
          'node -I../outside/secret.txt src/a.ts',
          'tar -xzf/etc/passwd',
          'tar -xzf../outside/secret.txt',
          'tar -xzf.env',
          'tar -xzfsrc/dir-link/new-file.txt',
          'tool -I../outside/a=b',
          'tool -C.git/x=1',
          'tool -f.env/x=1',
          'tool -xzf/etc/x=1',
          'tool A=B=C=D=/etc/passwd',
          'tool A=B=C=D=.git/config',
          'tool FLAGS=-C.git',
          'tool -0/etc/passwd',
          'tool @/etc/passwd',
          `tool @${join(outside, 'secret.txt')}`,
          'tool @../outside/secret.txt',
          'tool @.env',
          'tool @.git/config',
          'curl -d@.env',
          'curl -d @.env',
          'tool -@.env',
          'tool --flag:@.env',
          'gcc -Wl,/etc/passwd',
          'gcc -Wl,/etc/passwd,--as-needed',
          'gcc -Wl,.env',
          'gcc -Wl,.git/config',
          'tool --config:/etc/passwd',
          'tool --config:.env',
          'tool -C:../outside/secret.txt',
          'tool -+/etc/passwd',
          'tool -../outside/secret.txt',
          'tool --/etc/passwd',
          'tool -/etc/passwd',
          'tool https://example.com,.env',
          'tool https://example.com,/etc/passwd',
          'tool https://example.com,.git/config',
          'tool https://example.com=.env',
          'tool https://example.com:@.env',
          'tool --url=https://example.com:@.env',
          'tool https://example.com:/etc/passwd',
          'tool https://example.com:8080/path:/etc/passwd',
          'tool --flag@.env',
          'tool --flag@/etc/passwd',
          'tool --flag@../outside/ok.txt',
          'tool +flag@.env',
          'tool +flag@/etc/passwd',
          'tool -d-@.env',
          'tool -d-/etc/passwd',
          'tool -d-../outside/ok.txt',
          'tool -f_@.env',
          'tool -f_@/etc/passwd',
          'tool -f_../outside/ok.txt',
          'tool --flag-/etc/passwd',
          'tool --flag_.env',
          'tool --flag_../outside/ok.txt',
          'tool +flag-/etc/passwd',
          'tool -+C/etc/passwd',
          'tool -+f.env',
          'tool --flag.x/etc/passwd',
          'tool --flag.x/.env',
          'tool --flag.git/config',
          'tool -f.x/etc/passwd',
          'tool +flag.x/etc/passwd',
          'tool --flag.x./etc/passwd',
          'tool -f.x./etc/passwd',
          'tool +flag.x./etc/passwd',
          'tool ++flag.x./etc/passwd',
          'tool --flag..x/etc/passwd',
          'tool -f..x/etc/passwd',
          'tool +flag..x/etc/passwd',
          'tool ++flag..x/etc/passwd',
          'tool -f.../etc/passwd',
          'tool --flag.x./etc/passwd=1',
          'tool -f.x./etc/passwd=1',
          'tool .git=1',
          'tool src/.git=1',
          'tool .git+b',
          'tool src/.git+b',
          'tool .git@1',
          'tool src/.git@1',
          'tool src/id_rsa+b',
          'tool src/foo.pem=1',
          'tool src/.ssh=1',
          'tool src/id_rsa@1',
          'tool .env=1',
          'tool .env@1',
        ]) {
          assert.throws(
            () => assertFastCheckCommandAllowed({ command: cmd }, workspace, service),
            /external_directory|Blocked secret|Blocked protected \.git/,
            `Expected failure for: ${cmd}`,
          )
        }
        for (const cmd of [
          'tool -f:x../outside/secret.txt',
          'tool -f@x../outside/secret.txt',
          'tool -f,x../outside/secret.txt',
          'tool -ab@x../outside/secret.txt',
        ]) {
          assert.throws(
            () => assertFastCheckCommandAllowed({ command: cmd }, workspace, service),
            /PSS external_directory/,
            `Expected external_directory failure for: ${cmd}`,
          )
        }
        for (const cmd of [
          'tool -f:x..env',
          'tool -f@x..env',
          'tool -f,x..env',
          'tool -f:x..env+ok',
          'tool --flag+x..env+ok',
        ]) {
          assert.throws(
            () => assertFastCheckCommandAllowed({ command: cmd }, workspace, service),
            /Blocked secret path operand/,
            `Expected secret failure for: ${cmd}`,
          )
        }
        for (const cmd of [
          'tool --flag.x/missing.txt',
          'tool -f.x/missing.txt',
          'tool --flag.x./missing.txt',
          'tool -f.x./missing.txt',
          'tool +flag.x./missing.txt',
          'tool --flag..x/missing.txt',
          'tool -f..x/missing.txt',
          'tool +flag..x/missing.txt',
        ]) {
          assert.throws(
            () => assertFastCheckCommandAllowed({ command: cmd, cwd: 'packages/app' }, workspace, service),
            /external_directory|Blocked secret|Blocked protected \.git/,
            `Expected subdir failure for: ${cmd}`,
          )
        }

        // Round 3 complexity caps in subdir cwd fail closed while legitimate multi-file syntactic paths pass.
        for (const cmd of [
          'tool --f0=a,b --f1=a,b --f2=a,b --f3=a,b --f4=a,b --f5=a,b --f6=a,b --f7=x,missing.txt --f8=p:q,y',
          `tool -${'a'.repeat(65)}missing.txt`,
          'tool p0 p1 p2 p3 p4 p5 p6 p7 p8 p9 p10 p11',
        ]) {
          assert.throws(
            () => assertFastCheckCommandAllowed({ command: cmd, cwd: 'packages/app' }, workspace, service),
            /too complex to validate safely/,
            `Expected fail-closed complexity error for: ${cmd}`,
          )
        }
        assert.equal(
          assertFastCheckCommandAllowed(
            {
              command:
                'vitest run src/a.ts src/b.ts src/c.ts src/d.ts src/e.ts src/f.ts src/g.ts src/h.ts src/i.ts src/j.ts src/k.ts src/l.ts',
              cwd: 'packages/app',
            },
            workspace,
            service,
          ).argv.length,
          14,
        )

        // Finding 1: file:// URLs mixed with post-authority delimiters and localhost host are inspected
        for (const cmd of [
          `tool file://${workspace}/src/a.ts:../outside/secret.txt`,
          `tool file://localhost${workspace}/src/a.ts:../outside/secret.txt`,
          `tool -f:file://${workspace}/src/a.ts:../outside/secret.txt`,
          `tool -ffile://${workspace}/src/a.ts:../outside/secret.txt`,
          `tool --url=file://${workspace}/src/a.ts:../outside/secret.txt`,
          `tool --flagFILE://${workspace}/src/a.ts:../outside/secret.txt`,
          `tool "--flagFILE://${workspace}/src/a.ts?a=1#../outside/secret.txt"`,
          `tool "--flagFILE://${workspace}/src/a.ts?a=1&../outside/secret.txt"`,
          `tool "++flagFILE://${workspace}/src/a.ts?a=1#../outside/secret.txt"`,
          `tool "barfile://${workspace}/src/a.ts?a=1#../outside/secret.txt"`,
          `tool FOO=file://${workspace}/src/a.ts:../outside/secret.txt`,
          `tool "file://${workspace}/src/a.ts#../outside/secret.txt"`,
          `tool "file://${workspace}/src/a.ts?file=../outside/secret.txt"`,
          `tool "file://${workspace}/src/a.ts?ok&../outside/secret.txt"`,
          `tool "file://${workspace}/src/a.ts#a&../outside/secret.txt"`,
          `tool "file://${workspace}/src/a.ts#L10&../outside/secret.txt"`,
        ]) {
          assert.throws(
            () => assertFastCheckCommandAllowed({ command: cmd }, workspace, service),
            /PSS external_directory/,
            `Expected external failure for: ${cmd}`,
          )
        }
        for (const cmd of [
          `tool file://${workspace}/src/a.ts:.env`,
          `tool "file://${workspace}/src/a.ts#.env"`,
          `tool "--flagFILE://${workspace}/src/a.ts?a=1#.env"`,
          `tool "++flagFILE://${workspace}/src/a.ts?a=1#.env"`,
          `tool "barfile://${workspace}/src/a.ts?a=1#.env"`,
          `tool "file://${workspace}/src/a.ts#a&.env#foo"`,
          `tool "file://${workspace}/src/a.ts#a&.env?foo=1"`,
        ]) {
          assert.throws(
            () => assertFastCheckCommandAllowed({ command: cmd }, workspace, service),
            /Blocked secret path operand/,
            `Expected secret failure for: ${cmd}`,
          )
        }
        for (const cmd of [
          `tool file://${workspace}/src/a.ts:.git/config`,
          `tool "--flagFILE://${workspace}/src/a.ts?a=1#.git/config"`,
          `tool "file://${workspace}/src/a.ts#a&.git/config"`,
        ]) {
          assert.throws(
            () => assertFastCheckCommandAllowed({ command: cmd }, workspace, service),
            /Blocked protected \.git operand/,
            `Expected .git failure for: ${cmd}`,
          )
        }

        // Finding 3: case-insensitive FILE:// external URL in subdir
        assert.throws(
          () =>
            assertFastCheckCommandAllowed(
              { command: 'tool FILE:///etc/passwd', cwd: 'packages/app' },
              workspace,
              service,
            ),
          /PSS external_directory/,
        )

        // Finding 5: root cwd operand complexity caps fail closed without false positives on valid flags/URLs
        for (const cmd of [
          `tool --${'a.'.repeat(500)}ok`,
          `tool -${'a'.repeat(10000)}`,
          `tool -${'a'.repeat(65)}missing.txt`,
        ]) {
          assert.throws(
            () => assertFastCheckCommandAllowed({ command: cmd }, workspace, service),
            /Check operand is too complex to validate safely/,
            `Expected root complexity failure for: ${cmd}`,
          )
        }
        for (const cmd of [
          `tool -I${workspace}/src/a.ts`,
          `node --url=https://example.com/${'a'.repeat(120)} src/a.ts`,
          `tool file://${workspace}/src/a.ts`,
          `tool "file://${workspace}/src/a.ts#L10"`,
          'tool --flaghttps://example.com/path',
          'tool ++flaghttps://example.com/path',
          'tool --flag-https://example.com/path',
          'tool --flag:https://example.com/path',
        ]) {
          assert.ok(assertFastCheckCommandAllowed({ command: cmd }, workspace, service).argv.length >= 2)
        }

        // Finding 4: multi-hyphen pure long flags and uppercase FILE:// pass cleanly in subdir cwd
        for (const cmd of [
          'node --a-b=1 --c-d=2 --e-f=3 --g-h=4 --i-j=5 --k-l=6 src/a.ts',
          'node --max-old-space-size=4096 --experimental-strip-types --disable-warning=ExperimentalWarning --enable-source-maps --trace-warnings --no-warnings src/a.ts',
          'node --max-old-space-size=4096 --experimental-strip-types=true --test-name-pattern=foo --disable-warning=ExperimentalWarning --reporter=verbose --env-name=test src/a.ts',
          `tool FILE://${workspace}/src/a.ts`,
        ]) {
          assert.ok(
            assertFastCheckCommandAllowed({ command: cmd, cwd: 'packages/app' }, workspace, service).argv
              .length >= 2,
            `Expected subdir pass for: ${cmd}`,
          )
        }
        assert.throws(
          () =>
            assertFastCheckCommandAllowed(
              {
                command: 'vitest --a-b-c --d-e-f --g-h-i --j-k-l --m-n-o --p-q-r --s-t-u src/a.ts',
                cwd: 'packages/app',
              },
              workspace,
              service,
            ),
          /too complex to validate safely/,
        )

        // Standard short flags, `--flag=value`, HTTP URLs, scoped packages, emails/versions, and colon tags remain allowed.
        const okFlag = assertFastCheckCommandAllowed(
          { command: 'node --reporter=src/a.ts -p src/b.ts' },
          workspace,
          service,
        )
        assert.equal(okFlag.argv[1], '--reporter=src/a.ts')
        assert.equal(
          assertFastCheckCommandAllowed(
            { command: 'node --url=https://example.com:8080/path -t foo:bar src/a.ts' },
            workspace,
            service,
          ).argv[1],
          '--url=https://example.com:8080/path',
        )
        assert.equal(
          assertFastCheckCommandAllowed(
            { command: "node --url='https://example.com:8080/path?a=1&b=2' src/a.ts" },
            workspace,
            service,
          ).argv[1],
          '--url=https://example.com:8080/path?a=1&b=2',
        )
        assert.equal(
          assertFastCheckCommandAllowed(
            {
              command:
                'node --email=user@example.com --pkg=foo@1.2.3 --no-pager --max-old-space-size=4096 src/a.ts',
            },
            workspace,
            service,
          ).argv[1],
          '--email=user@example.com',
        )
        assert.equal(
          assertFastCheckCommandAllowed({ command: 'pnpm test @scope/pkg' }, workspace, service).argv[2],
          '@scope/pkg',
        )
        assert.equal(
          assertFastCheckCommandAllowed({ command: 'eslint --ext .ts,.tsx src/a.ts' }, workspace, service)
            .argv[2],
          '.ts,.tsx',
        )
        assert.equal(
          assertFastCheckCommandAllowed({ command: 'node --config.json src/a.ts' }, workspace, service)
            .argv[1],
          '--config.json',
        )
        assert.equal(
          assertFastCheckCommandAllowed(
            { command: "node --url='https://example.com/search?q=hello+world' src/a.ts" },
            workspace,
            service,
          ).argv[1],
          '--url=https://example.com/search?q=hello+world',
        )
        // Low 2: root and subdir `..file` reside inside workspace, while `..` and `..\secret` fail closed.
        assert.equal(
          assertFastCheckCommandAllowed({ command: 'cat ..file' }, workspace, service).argv[1],
          '..file',
        )
        assert.equal(
          assertFastCheckCommandAllowed({ command: 'cat ..file', cwd: 'packages/app' }, workspace, service)
            .argv[1],
          '..file',
        )
        assert.throws(
          () => assertFastCheckCommandAllowed({ command: 'cat ..' }, workspace, service),
          /PSS external_directory/,
        )
        assert.throws(
          () => assertFastCheckCommandAllowed({ command: "tool '--opt=..\\secret'" }, workspace, service),
          /PSS external_directory/,
        )
      })

      await withPssSession(
        'fast-low2-dotdot-file-deny',
        (surface, value) => {
          if ((surface === 'path_read' || surface === 'path_write') && value?.endsWith('/..file')) {
            return { state: 'deny', matchedPattern: value, source: 'rule', origin: 'project' }
          }
          return defaultAllowResolver(surface)
        },
        (service) => {
          assert.throws(
            () => assertFastCheckCommandAllowed({ command: 'cat ..file' }, workspace, service),
            /PSS path_read deny/,
          )
        },
      )

      await withPssSession(
        'fast-high1-flags-path-deny',
        (surface, value) => {
          if (
            (surface === 'path_read' || surface === 'path_write') &&
            (value?.endsWith('/denied.ts') ||
              value?.endsWith('/packages/app/missing.txt') ||
              value?.endsWith('/z') ||
              value?.endsWith('/packages/app/z'))
          ) {
            return { state: 'deny', matchedPattern: value, source: 'rule', origin: 'project' }
          }
          return defaultAllowResolver(surface)
        },
        (service) => {
          for (const cmd of [
            'tool --flag-denied.ts',
            'tool --flag_denied.ts',
            'tool --flag+denied.ts',
            'tool ++flag-denied.ts',
            'tool --flag.x+denied.ts',
            'tool https://example.com+denied.ts',
            'tool --flag.denied.ts',
            'tool ++flag.denied.ts',
            'tool --flag..denied.ts',
            'tool --flag.denied.ts=1',
            'tool denied.ts=1',
            'tool src/denied.ts+b',
            'tool https://example.com+denied.ts+b',
            'tool --out=foo:a.txt,denied.ts=1',
            'tool --flag=src/denied.ts=1',
            'tool denied.ts@1',
            'tool src/denied.ts@bar',
            'tool https://example.com@denied.ts@bar',
            'tool -f:x.denied.ts',
            'tool -f@x.denied.ts',
            'tool -f,x.denied.ts',
            'tool -ab@x.denied.ts',
            'tool --flag+x.denied.ts+ok',
            'tool --flag:x.denied.ts:ok',
            'tool --flag,x.denied.ts,ok',
            'tool --flag@x.denied.ts@ok',
            'tool -f:x.denied.ts:ok',
            'tool -f,x.denied.ts,ok',
            'tool -f@x.denied.ts@ok',
          ]) {
            assert.throws(
              () => assertFastCheckCommandAllowed({ command: cmd }, workspace, service),
              /PSS path_read deny/,
              `Expected path_read deny for: ${cmd}`,
            )
          }
          for (const cmd of [
            'tool --flag.missing.txt',
            'tool ++flag.missing.txt',
            'tool -f:x.missing.txt',
            'tool -f@x.missing.txt',
            'tool -f,x.missing.txt',
            'tool -ab@x.missing.txt',
            'tool -ab:x.missing.txt',
            'tool -ab,x.missing.txt',
            'tool -f:x-missing.txt',
            'tool +f:x.missing.txt',
            'tool --flag+x.missing.txt+ok',
            'tool -f:x.missing.txt+ok',
          ]) {
            assert.throws(
              () => assertFastCheckCommandAllowed({ command: cmd, cwd: 'packages/app' }, workspace, service),
              /PSS path_read deny/,
              `Expected subdir path_read deny for: ${cmd}`,
            )
          }
          assert.equal(
            assertFastCheckCommandAllowed({ command: 'node --config.json src/a.ts' }, workspace, service)
              .argv[1],
            '--config.json',
          )
          assert.equal(
            assertFastCheckCommandAllowed(
              { command: "node --url='https://example.com/search?q=hello+world' src/a.ts" },
              workspace,
              service,
            ).argv[1],
            '--url=https://example.com/search?q=hello+world',
          )
          for (const cmd of [
            `tool file://${workspace}/src/denied.ts:ok`,
            `tool file://localhost${workspace}/src/denied.ts:ok`,
            `tool "file://${workspace}/src/denied.ts#L10"`,
            'tool -abz',
            'tool --flag.z',
            'tool --flag-z',
            'tool --flag_z',
          ]) {
            assert.throws(
              () => assertFastCheckCommandAllowed({ command: cmd }, workspace, service),
              /PSS path_read deny/,
              `Expected root path_read deny for: ${cmd}`,
            )
          }
          for (const cmd of ['tool -abz', 'tool --flag.z', 'tool --flag-z', 'tool --flag_z']) {
            assert.throws(
              () => assertFastCheckCommandAllowed({ command: cmd, cwd: 'packages/app' }, workspace, service),
              /PSS path_read deny/,
              `Expected subdir path_read deny for: ${cmd}`,
            )
          }
        },
      )

      // High 1: KEY=VALUE, glued/bundled short flags, and multi-positional rebasing in subdir cwd
      await withPssSession(
        'fast-high1-rebase',
        (surface, value) => {
          if (
            surface === 'bash' &&
            (value === 'tool OUT=packages/app/report.txt' ||
              value === 'tool OUT=packages/app/new-report.txt' ||
              value === 'git -Cpackages/app/sub status' ||
              value === 'git -Cpackages/app/missing-sub status' ||
              value === 'tar -xzfpackages/app/missing.tar' ||
              value === 'tar -xzfpackages/app/missing.tar packages/app/out.txt' ||
              value === 'git -Cpackages/app/sub mv packages/app/a.txt packages/app/b.txt' ||
              value === 'git -Cpackages/app/sub cp packages/app/a.txt packages/app/b.txt' ||
              value === 'git -C packages/app/sub mv packages/app/a.txt packages/app/b.txt' ||
              value === 'tar -xzfpackages/app/missing.tar -xzfpackages/app/out.tar' ||
              value === 'tar -xzfpackages/app/missing.tar -fpackages/app/out.tar' ||
              value === 'packages/app/script.sh packages/app/missing.txt' ||
              value === 'packages/app/bin/check packages/app/missing.txt' ||
              value === 'tool --flag-packages/app/missing.txt' ||
              value === 'tool --flag_packages/app/missing.txt' ||
              value === 'tool --flag+packages/app/missing.txt' ||
              value === 'tool --flag.x-packages/app/missing.txt' ||
              value === 'tool -f.xpackages/app/missing.txt' ||
              value === 'tool foo@packages/app/missing.txt' ||
              value === 'tool -Cpackages/app/missing.tar=out.txt' ||
              value === 'tool --out=foo:packages/app/a.txt,packages/app/b.txt' ||
              value === 'tool https://example.com:packages/app/a.txt,packages/app/missing.txt' ||
              value === 'tool --config=foo:packages/app/new-report.txt' ||
              value === 'tool --out=packages/app/a.txt,packages/app/b.txt' ||
              value === 'tool -f_packages/app/missing.txt' ||
              value === 'tool A=B=packages/app/report.txt' ||
              value === 'tool A=B=packages/app/new-report.txt' ||
              value === 'tool A=B=C=D=packages/app/new-report.txt' ||
              value === 'cp packages/app/a.txt packages/app/b.txt' ||
              value === 'git mv packages/app/a.txt packages/app/b.txt' ||
              value === 'tool --flag.packages/app/missing.txt' ||
              value === 'tool ++flag.packages/app/missing.txt' ||
              value === 'tool --flag.x.packages/app/missing.txt' ||
              value === 'tool --flag.packages/app/missing.txt=1' ||
              value === 'tool packages/app/missing.txt=bar' ||
              value === 'tool packages/app/missing.txt+bar' ||
              value === 'tool packages/app/missing.txt@bar' ||
              value === 'tool a.txt,https://example.com+packages/app/missing.txt' ||
              value === 'tool foo:https://example.com+packages/app/missing.txt' ||
              value === 'tool --url=foo:https://example.com+packages/app/missing.txt' ||
              value === 'tool https://example.com+packages/app/missing.txt+ok' ||
              value === 'tool https://example.com@packages/app/missing.txt@ok' ||
              value === 'tool a+packages/app/missing.txt' ||
              value === 'tool --flag=a+packages/app/missing.txt' ||
              value === 'tool foo:https://example.com@packages/app/missing.txt' ||
              value === 'tool a.txt,https://example.com@packages/app/missing.txt' ||
              value === 'tool -f sub mv packages/app/a.txt packages/app/b.txt' ||
              value === 'tool p0 p1 p2 p3 p4 p5 p6 packages/app/missing.txt' ||
              value === 'tool -abcdefghijklpackages/app/missing.txt' ||
              value === 'tool --flag+x.packages/app/missing.txt' ||
              value === 'tool --flag:x.packages/app/missing.txt' ||
              value === 'tool --flag@x.packages/app/missing.txt' ||
              value === 'tool --flag,x.packages/app/missing.txt' ||
              value === 'tool -f+x.packages/app/missing.txt' ||
              value === 'tool -ab+x.packages/app/missing.txt' ||
              value === 'tool -f:x.packages/app/missing.txt' ||
              value === 'tool -f@x.packages/app/missing.txt' ||
              value === 'tool -f,x.packages/app/missing.txt' ||
              value === 'tool -ab@x.packages/app/missing.txt' ||
              value === 'tool -ab:x.packages/app/missing.txt' ||
              value === 'tool -ab,x.packages/app/missing.txt' ||
              value === 'tool -f:x-packages/app/missing.txt' ||
              value === 'tool +f:x.packages/app/missing.txt' ||
              value === 'tool -f:x.packages/app/missing.txt+ok' ||
              value === 'tool -f:x.packages/app/missing.txt:ok' ||
              value === 'tool -f:x.packages/app/a.txt+packages/app/b.txt' ||
              value === 'tool ++flag+x.packages/app/missing.txt' ||
              value === 'tool --flag+x-packages/app/missing.txt' ||
              value === 'tool --flag:x_packages/app/missing.txt' ||
              value === 'tool --flag+x.packages/app/missing.txt+ok' ||
              value === 'tool --flag:x.packages/app/missing.txt=1' ||
              value === `tool file://${workspace}/src/a.ts:packages/app/missing.txt` ||
              value === `tool -f:file://${workspace}/src/a.ts:packages/app/missing.txt` ||
              value === `tool -ffile://${workspace}/src/a.ts:packages/app/missing.txt` ||
              value === `tool --url=file://${workspace}/src/a.ts:packages/app/missing.txt` ||
              value === `tool FOO=file://${workspace}/src/a.ts:packages/app/missing.txt` ||
              value === `tool 'file://${workspace}/src/a.ts#packages/app/missing.txt'` ||
              value === `tool '--flagFILE://${workspace}/src/a.ts?a=1#packages/app/missing.txt'` ||
              value === `tool 'file://${workspace}/src/a.ts#a&packages/app/missing.txt'` ||
              value === `tool '--url=file://${workspace}/src/a.ts?a=1&file=packages/app/missing.txt'` ||
              value === 'tool --flaghttps://example.com:packages/app/missing.txt' ||
              value === 'tool --flag-packages/app/missing.txt:https://example.com/path' ||
              value === 'tool --flag-packages/app/z=1' ||
              value === 'tool --flag_packages/app/z=1' ||
              value ===
                'node --a-packages/app/b=1 --c-d=2 --e-f=3 --g-h=4 --i-j=5 --k-l=6 packages/app/src/a.ts' ||
              value === 'tool -abhttps://example.com:packages/app/missing.txt' ||
              value === 'tool --flag-packages/app/missing.txt=1' ||
              value === 'tool -abpackages/app/z' ||
              value === `tool 'barfile://${workspace}/src/a.ts?a=1#packages/app/missing.txt'` ||
              value === `tool 'barfile://${workspace}/src/a.ts#packages/app/missing.txt'` ||
              value ===
                `tool 'barfile://${workspace}/src/a.ts?a=packages/app/missing.txt&b=packages/app/other.txt'` ||
              value ===
                `tool 'file://${workspace}/src/a.ts?a=packages/app/missing.txt&b=packages/app/other.txt'` ||
              value ===
                `tool '--flagFILE://${workspace}/src/a.ts?a=packages/app/missing.txt&b=packages/app/other.txt'` ||
              value === `tool '--flag-packages/app/a.txtFILE://${workspace}/src/a.ts#packages/app/b.txt'` ||
              value === 'tool packages/app/foo/bar:https://example.com/path' ||
              value === 'tool packages/app/foo/bar,https://example.com/path' ||
              value === `tool packages/app/foo/bar:file://${workspace}/src/a.ts` ||
              value === 'tool --flag=packages/app/foo/bar:https://example.com/path' ||
              value === `tool -fpackages/app/a.txtFILE://${workspace}/src/a.ts` ||
              value === `tool '-fpackages/app/a.txtFILE://${workspace}/src/a.ts#packages/app/b.txt'` ||
              value === `tool '-fpackages/app/a.txtFILE://${workspace}/src/a.ts#c.txt'` ||
              value === `tool '-file://${workspace}/src/a.ts#packages/app/missing.txt'` ||
              value === `tool '+file://${workspace}/src/a.ts#packages/app/missing.txt'` ||
              value === 'tool -https://example.com:packages/app/missing.txt' ||
              value ===
                `tool 'https://example.com/p?u=file://${workspace}/src/a.ts#packages/app/missing.txt'` ||
              value === `tool 'https://example.com=file://${workspace}/src/a.ts#packages/app/missing.txt'` ||
              value === 'tool https://example.com=packages/app/missing.txt' ||
              value === 'tool https://example.com:8080:packages/app/missing.txt' ||
              value ===
                `tool 'file://${workspace}/src/a.ts?u=https://example.com:8080/p#packages/app/missing.txt'`)
          ) {
            return { state: 'deny', matchedPattern: value, reason: 'rebased-deny' }
          }
          return defaultAllowResolver(surface)
        },
        (service) => {
          for (const cmd of [
            'tool OUT=report.txt',
            'tool OUT=./report.txt',
            'tool OUT=new-report.txt',
            'git -Csub status',
            'git -C./sub status',
            'git -Cmissing-sub status',
            'tar -xzfmissing.tar',
            'tar -xzfmissing.tar out.txt',
            'git -Csub mv a.txt b.txt',
            'git -Csub cp a.txt b.txt',
            'git -C sub mv a.txt b.txt',
            'tar -xzfmissing.tar -xzfout.tar',
            'tar -xzfmissing.tar -fout.tar',
            './script.sh missing.txt',
            'bin/check missing.txt',
            'tool --flag-missing.txt',
            'tool --flag_missing.txt',
            'tool --flag+missing.txt',
            'tool --flag.x-missing.txt',
            'tool -f.xmissing.txt',
            'tool foo@missing.txt',
            'tool -Cmissing.tar=out.txt',
            'tool --out=foo:a.txt,b.txt',
            'tool https://example.com:a.txt,missing.txt',
            'tool --config=foo:new-report.txt',
            'tool --out=a.txt,b.txt',
            'tool -f_missing.txt',
            'tool A=B=report.txt',
            'tool A=B=new-report.txt',
            'tool A=B=C=D=new-report.txt',
            'cp a.txt b.txt',
            'git mv a.txt b.txt',
            'tool --flag.missing.txt',
            'tool ++flag.missing.txt',
            'tool --flag.x.missing.txt',
            'tool --flag.missing.txt=1',
            'tool missing.txt=bar',
            'tool missing.txt+bar',
            'tool missing.txt@bar',
            'tool a.txt,https://example.com+missing.txt',
            'tool foo:https://example.com+missing.txt',
            'tool --url=foo:https://example.com+missing.txt',
            'tool https://example.com+missing.txt+ok',
            'tool https://example.com@missing.txt@ok',
            'tool a+missing.txt',
            'tool --flag=a+missing.txt',
            'tool foo:https://example.com@missing.txt',
            'tool a.txt,https://example.com@missing.txt',
            'tool -f sub mv a.txt b.txt',
            'tool p0 p1 p2 p3 p4 p5 p6 missing.txt',
            'tool -abcdefghijklmissing.txt',
            'tool --flag+x.missing.txt',
            'tool --flag:x.missing.txt',
            'tool --flag@x.missing.txt',
            'tool --flag,x.missing.txt',
            'tool -f+x.missing.txt',
            'tool -ab+x.missing.txt',
            'tool ++flag+x.missing.txt',
            'tool --flag+x-missing.txt',
            'tool --flag:x_missing.txt',
            'tool --flag+x.missing.txt+ok',
            'tool --flag:x.missing.txt=1',
            'tool -f:x.missing.txt',
            'tool -f@x.missing.txt',
            'tool -f,x.missing.txt',
            'tool -ab@x.missing.txt',
            'tool -ab:x.missing.txt',
            'tool -ab,x.missing.txt',
            'tool -f:x-missing.txt',
            'tool +f:x.missing.txt',
            'tool -f:x.missing.txt+ok',
            'tool -f:x.missing.txt:ok',
            'tool -f:x.a.txt+b.txt',
            `tool file://${workspace}/src/a.ts:missing.txt`,
            `tool -f:file://${workspace}/src/a.ts:missing.txt`,
            `tool -ffile://${workspace}/src/a.ts:missing.txt`,
            `tool --url=file://${workspace}/src/a.ts:missing.txt`,
            `tool FOO=file://${workspace}/src/a.ts:missing.txt`,
            `tool "file://${workspace}/src/a.ts#missing.txt"`,
            `tool "--flagFILE://${workspace}/src/a.ts?a=1#missing.txt"`,
            `tool "file://${workspace}/src/a.ts#a&missing.txt"`,
            `tool "--url=file://${workspace}/src/a.ts?a=1&file=missing.txt"`,
            'tool --flaghttps://example.com:missing.txt',
            'tool --flag-missing.txt:https://example.com/path',
            'tool --flag-z=1',
            'tool --flag_z=1',
            'node --a-b=1 --c-d=2 --e-f=3 --g-h=4 --i-j=5 --k-l=6 src/a.ts',
            'tool -abhttps://example.com:missing.txt',
            'tool --flag-missing.txt=1',
            'tool -abz',
            `tool "barfile://${workspace}/src/a.ts?a=1#missing.txt"`,
            `tool "barfile://${workspace}/src/a.ts#missing.txt"`,
            `tool "barfile://${workspace}/src/a.ts?a=missing.txt&b=other.txt"`,
            `tool "file://${workspace}/src/a.ts?a=missing.txt&b=other.txt"`,
            `tool "--flagFILE://${workspace}/src/a.ts?a=missing.txt&b=other.txt"`,
            `tool "--flag-a.txtFILE://${workspace}/src/a.ts#b.txt"`,
            'tool foo/bar:https://example.com/path',
            'tool foo/bar,https://example.com/path',
            `tool foo/bar:file://${workspace}/src/a.ts`,
            'tool --flag=foo/bar:https://example.com/path',
            `tool -fa.txtFILE://${workspace}/src/a.ts`,
            `tool "-fa.txtFILE://${workspace}/src/a.ts#b.txt"`,
            `tool "-fa.txtFILE://${workspace}/src/a.ts#c.txt"`,
            `tool "-file://${workspace}/src/a.ts#missing.txt"`,
            `tool "+file://${workspace}/src/a.ts#missing.txt"`,
            'tool -https://example.com:missing.txt',
            `tool "https://example.com/p?u=file://${workspace}/src/a.ts#missing.txt"`,
            `tool "https://example.com=file://${workspace}/src/a.ts#missing.txt"`,
            'tool https://example.com=missing.txt',
            'tool https://example.com:8080:missing.txt',
            `tool "file://${workspace}/src/a.ts?u=https://example.com:8080/p#missing.txt"`,
          ]) {
            assert.throws(
              () => assertFastCheckCommandAllowed({ command: cmd, cwd: 'packages/app' }, workspace, service),
              /PSS bash deny/,
              `Expected rebased deny for: ${cmd}`,
            )
          }
        },
      )

      // Speculative subdir rebasing must also fail closed on explicit path-scoped PSS `bash` `ask` rules.
      await withPssSession(
        'fast-high1-rebase-ask',
        (surface, value) => {
          if (surface === 'bash') {
            if (
              value === 'touch packages/app/missing.txt' ||
              value === 'tool OUT=packages/app/new-report.txt' ||
              value === 'git -Cpackages/app/missing-sub status' ||
              value === 'git -C packages/app/sub mv packages/app/a.txt packages/app/b.txt' ||
              value === 'tar -xzfpackages/app/missing.tar -xzfpackages/app/out.tar' ||
              value === 'packages/app/script.sh packages/app/missing.txt' ||
              value === 'tool --flag-packages/app/missing.txt' ||
              value === 'tool foo@packages/app/missing.txt' ||
              value === 'tool -Cpackages/app/missing.tar=out.txt' ||
              value === 'tool --out=foo:packages/app/a.txt,packages/app/b.txt' ||
              value === 'tool https://example.com:packages/app/a.txt,packages/app/missing.txt' ||
              value === 'tool --flag.packages/app/missing.txt' ||
              value === 'tool ++flag.packages/app/missing.txt' ||
              value === 'tool packages/app/missing.txt=bar' ||
              value === 'tool packages/app/missing.txt+bar' ||
              value === 'tool packages/app/missing.txt@bar' ||
              value === 'tool a.txt,https://example.com+packages/app/missing.txt' ||
              value === 'tool foo:https://example.com+packages/app/missing.txt' ||
              value === 'tool --url=foo:https://example.com+packages/app/missing.txt' ||
              value === 'tool https://example.com+packages/app/missing.txt+ok' ||
              value === 'tool https://example.com@packages/app/missing.txt@ok' ||
              value === 'tool a+packages/app/missing.txt' ||
              value === 'tool --flag=a+packages/app/missing.txt' ||
              value === 'tool foo:https://example.com@packages/app/missing.txt' ||
              value === 'tool a.txt,https://example.com@packages/app/missing.txt' ||
              value === 'tool --flag+x.packages/app/missing.txt' ||
              value === 'tool --flag:x.packages/app/missing.txt' ||
              value === 'tool --flag@x.packages/app/missing.txt' ||
              value === 'tool --flag,x.packages/app/missing.txt' ||
              value === 'tool -f+x.packages/app/missing.txt' ||
              value === 'tool -ab+x.packages/app/missing.txt' ||
              value === 'tool -f:x.packages/app/missing.txt' ||
              value === 'tool -f@x.packages/app/missing.txt' ||
              value === 'tool -f,x.packages/app/missing.txt' ||
              value === 'tool -ab@x.packages/app/missing.txt' ||
              value === 'tool -ab:x.packages/app/missing.txt' ||
              value === 'tool -ab,x.packages/app/missing.txt' ||
              value === 'tool -f:x-packages/app/missing.txt' ||
              value === 'tool +f:x.packages/app/missing.txt' ||
              value === 'tool -f:x.packages/app/missing.txt+ok' ||
              value === 'tool -f:x.packages/app/missing.txt:ok' ||
              value === 'tool -f:x.packages/app/a.txt+packages/app/b.txt' ||
              value === `tool file://${workspace}/src/a.ts:packages/app/missing.txt` ||
              value === `tool -f:file://${workspace}/src/a.ts:packages/app/missing.txt` ||
              value === `tool -ffile://${workspace}/src/a.ts:packages/app/missing.txt` ||
              value === `tool --url=file://${workspace}/src/a.ts:packages/app/missing.txt` ||
              value === `tool FOO=file://${workspace}/src/a.ts:packages/app/missing.txt` ||
              value === `tool 'file://${workspace}/src/a.ts#packages/app/missing.txt'` ||
              value === `tool '--flagFILE://${workspace}/src/a.ts?a=1#packages/app/missing.txt'` ||
              value === `tool 'file://${workspace}/src/a.ts#a&packages/app/missing.txt'` ||
              value === `tool '--url=file://${workspace}/src/a.ts?a=1&file=packages/app/missing.txt'` ||
              value === 'tool --flaghttps://example.com:packages/app/missing.txt' ||
              value === 'tool --flag-packages/app/missing.txt:https://example.com/path' ||
              value === 'tool --flag-packages/app/z=1' ||
              value === 'tool --flag_packages/app/z=1' ||
              value ===
                'node --a-packages/app/b=1 --c-d=2 --e-f=3 --g-h=4 --i-j=5 --k-l=6 packages/app/src/a.ts' ||
              value === 'tool -abhttps://example.com:packages/app/missing.txt' ||
              value === 'tool --flag-packages/app/missing.txt=1' ||
              value === 'tool -abpackages/app/z' ||
              value === `tool 'barfile://${workspace}/src/a.ts?a=1#packages/app/missing.txt'` ||
              value === `tool 'barfile://${workspace}/src/a.ts#packages/app/missing.txt'` ||
              value ===
                `tool 'barfile://${workspace}/src/a.ts?a=packages/app/missing.txt&b=packages/app/other.txt'` ||
              value ===
                `tool 'file://${workspace}/src/a.ts?a=packages/app/missing.txt&b=packages/app/other.txt'` ||
              value ===
                `tool '--flagFILE://${workspace}/src/a.ts?a=packages/app/missing.txt&b=packages/app/other.txt'` ||
              value === `tool '--flag-packages/app/a.txtFILE://${workspace}/src/a.ts#packages/app/b.txt'` ||
              value === 'tool packages/app/foo/bar:https://example.com/path' ||
              value === 'tool packages/app/foo/bar,https://example.com/path' ||
              value === `tool packages/app/foo/bar:file://${workspace}/src/a.ts` ||
              value === 'tool --flag=packages/app/foo/bar:https://example.com/path' ||
              value === `tool -fpackages/app/a.txtFILE://${workspace}/src/a.ts` ||
              value === `tool '-fpackages/app/a.txtFILE://${workspace}/src/a.ts#packages/app/b.txt'` ||
              value === `tool '-fpackages/app/a.txtFILE://${workspace}/src/a.ts#c.txt'` ||
              value === `tool '-file://${workspace}/src/a.ts#packages/app/missing.txt'` ||
              value === `tool '+file://${workspace}/src/a.ts#packages/app/missing.txt'` ||
              value === 'tool -https://example.com:packages/app/missing.txt' ||
              value ===
                `tool 'https://example.com/p?u=file://${workspace}/src/a.ts#packages/app/missing.txt'` ||
              value === `tool 'https://example.com=file://${workspace}/src/a.ts#packages/app/missing.txt'` ||
              value === 'tool https://example.com=packages/app/missing.txt' ||
              value === 'tool https://example.com:8080:packages/app/missing.txt' ||
              value ===
                `tool 'file://${workspace}/src/a.ts?u=https://example.com:8080/p#packages/app/missing.txt'`
            ) {
              return { state: 'ask', matchedPattern: value, source: 'rule', origin: 'project' }
            }
            return { state: 'allow', matchedPattern: '*', source: 'rule', origin: 'project' }
          }
          return defaultAllowResolver(surface)
        },
        (service) => {
          for (const cmd of [
            'touch missing.txt',
            'tool OUT=new-report.txt',
            'git -Cmissing-sub status',
            'git -C sub mv a.txt b.txt',
            'tar -xzfmissing.tar -xzfout.tar',
            './script.sh missing.txt',
            'tool --flag-missing.txt',
            'tool foo@missing.txt',
            'tool -Cmissing.tar=out.txt',
            'tool --out=foo:a.txt,b.txt',
            'tool https://example.com:a.txt,missing.txt',
            'tool --flag.missing.txt',
            'tool ++flag.missing.txt',
            'tool missing.txt=bar',
            'tool missing.txt+bar',
            'tool missing.txt@bar',
            'tool a.txt,https://example.com+missing.txt',
            'tool foo:https://example.com+missing.txt',
            'tool --url=foo:https://example.com+missing.txt',
            'tool https://example.com+missing.txt+ok',
            'tool https://example.com@missing.txt@ok',
            'tool a+missing.txt',
            'tool --flag=a+missing.txt',
            'tool foo:https://example.com@missing.txt',
            'tool a.txt,https://example.com@missing.txt',
            'tool --flag+x.missing.txt',
            'tool --flag:x.missing.txt',
            'tool --flag@x.missing.txt',
            'tool --flag,x.missing.txt',
            'tool -f+x.missing.txt',
            'tool -ab+x.missing.txt',
            'tool -f:x.missing.txt',
            'tool -f@x.missing.txt',
            'tool -f,x.missing.txt',
            'tool -ab@x.missing.txt',
            'tool -ab:x.missing.txt',
            'tool -ab,x.missing.txt',
            'tool -f:x-missing.txt',
            'tool +f:x.missing.txt',
            'tool -f:x.missing.txt+ok',
            'tool -f:x.missing.txt:ok',
            'tool -f:x.a.txt+b.txt',
            `tool file://${workspace}/src/a.ts:missing.txt`,
            `tool -f:file://${workspace}/src/a.ts:missing.txt`,
            `tool -ffile://${workspace}/src/a.ts:missing.txt`,
            `tool --url=file://${workspace}/src/a.ts:missing.txt`,
            `tool FOO=file://${workspace}/src/a.ts:missing.txt`,
            `tool "file://${workspace}/src/a.ts#missing.txt"`,
            `tool "--flagFILE://${workspace}/src/a.ts?a=1#missing.txt"`,
            `tool "file://${workspace}/src/a.ts#a&missing.txt"`,
            `tool "--url=file://${workspace}/src/a.ts?a=1&file=missing.txt"`,
            'tool --flaghttps://example.com:missing.txt',
            'tool --flag-missing.txt:https://example.com/path',
            'tool --flag-z=1',
            'tool --flag_z=1',
            'node --a-b=1 --c-d=2 --e-f=3 --g-h=4 --i-j=5 --k-l=6 src/a.ts',
            'tool -abhttps://example.com:missing.txt',
            'tool --flag-missing.txt=1',
            'tool -abz',
            `tool "barfile://${workspace}/src/a.ts?a=1#missing.txt"`,
            `tool "barfile://${workspace}/src/a.ts#missing.txt"`,
            `tool "barfile://${workspace}/src/a.ts?a=missing.txt&b=other.txt"`,
            `tool "file://${workspace}/src/a.ts?a=missing.txt&b=other.txt"`,
            `tool "--flagFILE://${workspace}/src/a.ts?a=missing.txt&b=other.txt"`,
            `tool "--flag-a.txtFILE://${workspace}/src/a.ts#b.txt"`,
            'tool foo/bar:https://example.com/path',
            'tool foo/bar,https://example.com/path',
            `tool foo/bar:file://${workspace}/src/a.ts`,
            'tool --flag=foo/bar:https://example.com/path',
            `tool -fa.txtFILE://${workspace}/src/a.ts`,
            `tool "-fa.txtFILE://${workspace}/src/a.ts#b.txt"`,
            `tool "-fa.txtFILE://${workspace}/src/a.ts#c.txt"`,
            `tool "-file://${workspace}/src/a.ts#missing.txt"`,
            `tool "+file://${workspace}/src/a.ts#missing.txt"`,
            'tool -https://example.com:missing.txt',
            `tool "https://example.com/p?u=file://${workspace}/src/a.ts#missing.txt"`,
            `tool "https://example.com=file://${workspace}/src/a.ts#missing.txt"`,
            'tool https://example.com=missing.txt',
            'tool https://example.com:8080:missing.txt',
            `tool "file://${workspace}/src/a.ts?u=https://example.com:8080/p#missing.txt"`,
          ]) {
            assert.throws(
              () => assertFastCheckCommandAllowed({ command: cmd, cwd: 'packages/app' }, workspace, service),
              /PSS bash ask/,
              `Expected rebased ask rejection for: ${cmd}`,
            )
          }
        },
      )

      // Negative false-positive guard: non-path flags and bare subcommands in subdir cwd remain allowed
      // under exact bash allow + wildcard deny or wildcard ask rules.
      await withPssSession(
        'fast-high1-rebase-no-fp',
        (surface, value) => {
          if (surface === 'bash') {
            if (
              value === 'vitest --reporter=verbose' ||
              value === 'pnpm test' ||
              value === 'tar -xzf archive.tar' ||
              value === 'git -C./sub status' ||
              value === 'git -C../sub status' ||
              value === 'git -Cpackages/app/sub status' ||
              value === 'git -Cpackages/sub status' ||
              value === 'node --config.json --verbose' ||
              value === "node --url='https://example.com/search?q=hello+world' --verbose" ||
              value === "node '--url=https://example.com/search?q=hello+world' --verbose" ||
              value === "tool '-uhttps://example.com/search?q=hello+world'" ||
              value === 'tool -uhttps://example.com/search?q=hello+world' ||
              value === "tool '-u:https://example.com/search?q=hello+world'" ||
              value === 'tool -u:https://example.com/search?q=hello+world'
            ) {
              return { state: 'allow', matchedPattern: value, source: 'rule', origin: 'project' }
            }
            return { state: 'deny', matchedPattern: '*', source: 'rule', origin: 'project' }
          }
          return defaultAllowResolver(surface)
        },
        (service) => {
          assert.equal(
            assertFastCheckCommandAllowed(
              { command: 'vitest --reporter=verbose', cwd: 'packages/app' },
              workspace,
              service,
            ).command,
            'vitest --reporter=verbose',
          )
          assert.equal(
            assertFastCheckCommandAllowed({ command: 'pnpm test', cwd: 'packages/app' }, workspace, service)
              .command,
            'pnpm test',
          )
          assert.equal(
            assertFastCheckCommandAllowed(
              { command: 'tar -xzf archive.tar', cwd: 'packages/app' },
              workspace,
              service,
            ).command,
            'tar -xzf archive.tar',
          )
          assert.equal(
            assertFastCheckCommandAllowed(
              { command: 'git -C./sub status', cwd: 'packages/app' },
              workspace,
              service,
            ).command,
            'git -C./sub status',
          )
          assert.equal(
            assertFastCheckCommandAllowed(
              { command: 'git -C../sub status', cwd: 'packages/app' },
              workspace,
              service,
            ).command,
            'git -C../sub status',
          )
          assert.equal(
            assertFastCheckCommandAllowed(
              { command: 'node --config.json --verbose', cwd: 'packages/app' },
              workspace,
              service,
            ).command,
            'node --config.json --verbose',
          )
          assert.equal(
            assertFastCheckCommandAllowed(
              {
                command: "node --url='https://example.com/search?q=hello+world' --verbose",
                cwd: 'packages/app',
              },
              workspace,
              service,
            ).command,
            "node --url='https://example.com/search?q=hello+world' --verbose",
          )
          assert.equal(
            assertFastCheckCommandAllowed(
              {
                command: "tool '-uhttps://example.com/search?q=hello+world'",
                cwd: 'packages/app',
              },
              workspace,
              service,
            ).command,
            "tool '-uhttps://example.com/search?q=hello+world'",
          )
          assert.equal(
            assertFastCheckCommandAllowed(
              {
                command: "tool '-u:https://example.com/search?q=hello+world'",
                cwd: 'packages/app',
              },
              workspace,
              service,
            ).command,
            "tool '-u:https://example.com/search?q=hello+world'",
          )
        },
      )

      const pureSubdirUrlCommands = [
        'tool -uhttps://example.com/path',
        'tool -abhttps://example.com/path',
        'tool -u:https://example.com/path',
        'tool -u,https://example.com/path',
        'tool -u+https://example.com/path',
        'tool -u@https://example.com/path',
        'tool --flaghttps://example.com/path',
        'tool ++flaghttps://example.com/path',
        'tool --flag-https://example.com/path',
        'tool --flag:https://example.com/path',
        'tool https://example.com:8080/path',
        'tool -https://example.com/path',
        `tool FILE://${workspace}/src/a.ts`,
      ]
      for (const mode of ['star-deny', 'specific-deny'] as const) {
        await withPssSession(
          `fast-round3-url-${mode}`,
          (surface, value) => {
            if (surface === 'bash') {
              if (value && pureSubdirUrlCommands.includes(value)) {
                return { state: 'allow', matchedPattern: value, source: 'rule', origin: 'project' }
              }
              return {
                state: 'deny',
                matchedPattern: mode === 'star-deny' ? '*' : (value ?? '*'),
                source: 'rule',
                origin: 'project',
              }
            }
            return defaultAllowResolver(surface)
          },
          (service) => {
            for (const cmd of pureSubdirUrlCommands) {
              assert.equal(
                assertFastCheckCommandAllowed({ command: cmd, cwd: 'packages/app' }, workspace, service)
                  .command,
                cmd,
                `Expected ${mode} allow in subdir cwd for: ${cmd}`,
              )
            }
          },
        )
      }
      await withPssSession(
        'fast-round3-url-bare-prefix',
        (surface, value) => {
          if (surface === 'bash') {
            if (
              value === 'tool foo:https://example.com/path' ||
              value === 'tool missing.txt:https://example.com/path'
            ) {
              return { state: 'allow', matchedPattern: value, source: 'rule', origin: 'project' }
            }
            if (
              value === 'tool packages/app/foo:https:/example.com/path' ||
              value === 'tool packages/app/missing.txt:https://example.com/path'
            ) {
              return { state: 'deny', matchedPattern: value, source: 'rule', origin: 'project' }
            }
            return { state: 'deny', matchedPattern: '*', source: 'rule', origin: 'project' }
          }
          return defaultAllowResolver(surface)
        },
        (service) => {
          assert.equal(
            assertFastCheckCommandAllowed(
              { command: 'tool foo:https://example.com/path', cwd: 'packages/app' },
              workspace,
              service,
            ).command,
            'tool foo:https://example.com/path',
            'Expected bare prefix before https:// to allow without mangled URL candidate',
          )
          assert.throws(
            () =>
              assertFastCheckCommandAllowed(
                { command: 'tool missing.txt:https://example.com/path', cwd: 'packages/app' },
                workspace,
                service,
              ),
            /PSS bash deny/,
            'Expected path-scoped deny on speculative rebased bare prefix before https://',
          )
        },
      )

      const slashUrlCommands = [
        'tool foo/bar:https://example.com/path',
        'tool foo/bar,https://example.com/path',
        `tool foo/bar:file://${workspace}/src/a.ts`,
        'tool --flag=foo/bar:https://example.com/path',
      ]
      const mangledSlashUrlCommands = [
        'tool packages/app/foo/bar:https:/example.com/path',
        'tool packages/app/foo/bar,https:/example.com/path',
        `tool packages/app/foo/bar:file:/${workspace}/src/a.ts`,
        'tool --flag=packages/app/foo/bar:https:/example.com/path',
      ]
      await withPssSession(
        'fast-round5-url-slash-prefix',
        (surface, value) => {
          if (surface === 'bash') {
            if (value && slashUrlCommands.includes(value)) {
              return { state: 'allow', matchedPattern: value, source: 'rule', origin: 'project' }
            }
            if (value && mangledSlashUrlCommands.includes(value)) {
              return { state: 'deny', matchedPattern: value, source: 'rule', origin: 'project' }
            }
            return { state: 'deny', matchedPattern: '*', source: 'rule', origin: 'project' }
          }
          return defaultAllowResolver(surface)
        },
        (service) => {
          for (const cmd of slashUrlCommands) {
            assert.equal(
              assertFastCheckCommandAllowed({ command: cmd, cwd: 'packages/app' }, workspace, service)
                .command,
              cmd,
              `Expected subdir allow without collapsed URL slashes for: ${cmd}`,
            )
          }
        },
      )

      const ipv6AllowCommands = new Set([
        "curl 'https://[2001:db8:85a3:8d3:1319:8a2e:370:7348]:8443/api/v1'",
        "curl 'https://[::1]:8080/api?target=src/app.ts'",
        "curl 'https://[::1]:8080/api?target=packages/app/src/app.ts'",
        "curl 'https://[::1]:8080/api?packages/app/target=src/app.ts'",
        "curl 'https://[::1]:8080/api?packages/app/target=packages/app/src/app.ts'",
        "curl '--url=http://[2001:db8::1]:9000/v1?file=lib/out.txt'",
        "curl '--url=http://[2001:db8::1]:9000/v1?file=packages/app/lib/out.txt'",
        "curl '--url=http://[2001:db8::1]:9000/v1?packages/app/file=lib/out.txt'",
        "curl '--url=http://[2001:db8::1]:9000/v1?packages/app/file=packages/app/lib/out.txt'",
      ])
      await withPssSession(
        'fast-ipv6-url-speculative-allow',
        (surface, value) => {
          if (surface === 'bash') {
            if (
              value &&
              (/\[[^\]]*packages\/app/.test(value) ||
                /:packages\/app\/(?:8080|8443|9000)/.test(value) ||
                (value.includes('2001:db8:85a3:8d3:1319:8a2e:370:7348') && value.includes('packages/app/')))
            ) {
              return { state: 'deny', matchedPattern: value, source: 'rule', origin: 'project' }
            }
            if (value && ipv6AllowCommands.has(value)) {
              return { state: 'allow', matchedPattern: value, source: 'rule', origin: 'project' }
            }
            if (value && value.includes('packages/app/')) {
              return { state: 'deny', matchedPattern: value, source: 'rule', origin: 'project' }
            }
            return { state: 'deny', matchedPattern: '*', source: 'rule', origin: 'project' }
          }
          return defaultAllowResolver(surface)
        },
        (service) => {
          for (const cmd of [
            "curl 'https://[2001:db8:85a3:8d3:1319:8a2e:370:7348]:8443/api/v1'",
            "curl 'https://[::1]:8080/api?target=src/app.ts'",
            "curl '--url=http://[2001:db8::1]:9000/v1?file=lib/out.txt'",
          ]) {
            assert.equal(
              assertFastCheckCommandAllowed({ command: cmd, cwd: 'packages/app' }, workspace, service)
                .command,
              cmd,
              `Expected IPv6 URL authority & port to remain intact for: ${cmd}`,
            )
          }
        },
      )

      await withPssSession(
        'fast-ipv6-url-speculative-deny',
        (surface, value) => {
          if (surface === 'bash') {
            if (value === "curl '--url=https://[::1]:8443/api?target=src/app.ts'") {
              return { state: 'allow', matchedPattern: value, source: 'rule', origin: 'project' }
            }
            if (value === "curl '--url=https://[::1]:8443/api?target=packages/app/src/app.ts'") {
              return { state: 'deny', matchedPattern: value, source: 'rule', origin: 'project' }
            }
            return { state: 'deny', matchedPattern: '*', source: 'rule', origin: 'project' }
          }
          return defaultAllowResolver(surface)
        },
        (service) => {
          assert.throws(
            () =>
              assertFastCheckCommandAllowed(
                { command: "curl '--url=https://[::1]:8443/api?target=src/app.ts'", cwd: 'packages/app' },
                workspace,
                service,
              ),
            /PSS bash deny/,
          )
        },
      )

      await withPssSession(
        'fast-ipv6-url-nonport-colon-deny',
        (surface, value) => {
          if (surface === 'bash') {
            if (value === "curl 'https://[::1]:src/app.ts'") {
              return { state: 'allow', matchedPattern: value, source: 'rule', origin: 'project' }
            }
            if (value === "curl 'https://[::1]:packages/app/src/app.ts'") {
              return { state: 'deny', matchedPattern: value, source: 'rule', origin: 'project' }
            }
            return { state: 'deny', matchedPattern: '*', source: 'rule', origin: 'project' }
          }
          return defaultAllowResolver(surface)
        },
        (service) => {
          assert.throws(
            () =>
              assertFastCheckCommandAllowed(
                { command: "curl 'https://[::1]:src/app.ts'", cwd: 'packages/app' },
                workspace,
                service,
              ),
            /PSS bash deny/,
          )
        },
      )
      await withPssSession('fast-round5-file-complexity', defaultAllowResolver, (service) => {
        assert.throws(
          () =>
            assertFastCheckCommandAllowed(
              { command: `tool "file://${workspace}/src/a.ts?a=1&b=2&c=3&d=4"`, cwd: 'packages/app' },
              workspace,
              service,
            ),
          /too complex to validate safely/,
          'Expected multi-param file:// complexity cap failure in subdir cwd',
        )
        assert.throws(
          () =>
            assertFastCheckCommandAllowed(
              { command: 'tool "https://example.com/p?a=1&b=2&c=3&d=4"', cwd: 'packages/app' },
              workspace,
              service,
            ),
          /too complex to validate safely/,
          'Expected multi-param https:// complexity cap failure in subdir cwd',
        )
      })
      await withPssSession(
        'fast-round6-root-barhttps',
        (surface) => {
          if (surface === 'external_directory') {
            return { state: 'deny', matchedPattern: '*', source: 'rule', origin: 'project' }
          }
          return defaultAllowResolver(surface)
        },
        (service) => {
          assert.throws(
            () =>
              assertFastCheckCommandAllowed(
                { command: 'tool barhttps://example.com/path' },
                workspace,
                service,
              ),
            /PSS external_directory/,
            'Expected root barhttps://example.com/path to block via external_directory',
          )
        },
      )

      await withPssSession(
        'fast-high1-rebase-no-fp-ask',
        (surface, value) => {
          if (surface === 'bash') {
            if (
              value === 'vitest --reporter=verbose' ||
              value === 'pnpm test' ||
              value === 'tar -xzf archive.tar' ||
              value === 'git -C./sub status' ||
              value === 'git -C../sub status' ||
              value === 'git -Cpackages/app/sub status' ||
              value === 'git -Cpackages/sub status' ||
              value === 'node --config.json --verbose' ||
              value === "node --url='https://example.com/search?q=hello+world' --verbose" ||
              value === "node '--url=https://example.com/search?q=hello+world' --verbose" ||
              value === "tool '-uhttps://example.com/search?q=hello+world'" ||
              value === 'tool -uhttps://example.com/search?q=hello+world' ||
              value === "tool '-u:https://example.com/search?q=hello+world'" ||
              value === 'tool -u:https://example.com/search?q=hello+world' ||
              value === 'cat report.txt'
            ) {
              return { state: 'allow', matchedPattern: value, source: 'rule', origin: 'project' }
            }
            return { state: 'ask', matchedPattern: '*', source: 'rule', origin: 'project' }
          }
          return defaultAllowResolver(surface)
        },
        (service) => {
          assert.equal(
            assertFastCheckCommandAllowed(
              { command: 'vitest --reporter=verbose', cwd: 'packages/app' },
              workspace,
              service,
            ).command,
            'vitest --reporter=verbose',
          )
          assert.equal(
            assertFastCheckCommandAllowed({ command: 'pnpm test', cwd: 'packages/app' }, workspace, service)
              .command,
            'pnpm test',
          )
          assert.equal(
            assertFastCheckCommandAllowed(
              { command: 'tar -xzf archive.tar', cwd: 'packages/app' },
              workspace,
              service,
            ).command,
            'tar -xzf archive.tar',
          )
          assert.equal(
            assertFastCheckCommandAllowed(
              { command: 'git -C./sub status', cwd: 'packages/app' },
              workspace,
              service,
            ).command,
            'git -C./sub status',
          )
          assert.equal(
            assertFastCheckCommandAllowed(
              { command: 'git -C../sub status', cwd: 'packages/app' },
              workspace,
              service,
            ).command,
            'git -C../sub status',
          )
          assert.equal(
            assertFastCheckCommandAllowed(
              { command: 'node --config.json --verbose', cwd: 'packages/app' },
              workspace,
              service,
            ).command,
            'node --config.json --verbose',
          )
          assert.equal(
            assertFastCheckCommandAllowed(
              {
                command: "node --url='https://example.com/search?q=hello+world' --verbose",
                cwd: 'packages/app',
              },
              workspace,
              service,
            ).command,
            "node --url='https://example.com/search?q=hello+world' --verbose",
          )
          // Existing subdir file intentionally fails closed under root-only allow when wildcard ask/deny applies.
          assert.throws(
            () =>
              assertFastCheckCommandAllowed(
                { command: 'cat report.txt', cwd: 'packages/app' },
                workspace,
                service,
              ),
            /PSS bash ask/,
          )
        },
      )

      // High 2: symlink operand still checks lexical workspace PSS even when external_directory is allowed,
      // and bare dangling symlinks resolve via readlinkSync to block outside targets.
      await withPssSession(
        'fast-high2-operands',
        (surface, value) => {
          if (surface === 'external_directory') {
            return { state: 'allow', matchedPattern: '*', source: 'rule', origin: 'project' }
          }
          if ((surface === 'path_read' || surface === 'path_write') && value?.endsWith('denied-link.ts')) {
            return { state: 'deny', matchedPattern: 'src/denied-link.ts', source: 'rule', origin: 'project' }
          }
          if (
            (surface === 'path_read' || surface === 'path_write') &&
            value === join(realOutside, 'secret.txt')
          ) {
            return { state: 'deny', matchedPattern: value, source: 'rule', origin: 'project' }
          }
          return defaultAllowResolver(surface)
        },
        (service) => {
          assert.throws(
            () => assertFastCheckCommandAllowed({ command: 'cat src/denied-link.ts' }, workspace, service),
            /PSS path_read deny/,
          )
          assert.throws(
            () =>
              assertFastCheckCommandAllowed(
                { command: `cat ${join(realOutside, 'secret.txt')}` },
                workspace,
                service,
              ),
            /PSS path_read deny/,
          )
        },
      )

      await withPssSession('fast-high2-dangling', defaultAllowResolver, (service) => {
        assert.throws(
          () => assertFastCheckCommandAllowed({ command: 'rm dangling-outside' }, workspace, service),
          /PSS external_directory/,
        )
      })

      // High 3: absolute executables (in-workspace vs outside-workspace vs escaping symlink)
      const extExe = join(outside, 'ext-tool')
      const localExe = join(workspace, 'bin', 'local-check')
      const realLocalExe = join(realWorkspace, 'bin', 'local-check')
      const escapingExe = join(workspace, 'bin', 'escape-tool')

      await withPssSession('fast-high3-default', defaultAllowResolver, (service) => {
        // Bare command needs no external_directory
        assert.equal(
          assertFastCheckCommandAllowed({ command: 'node -v' }, workspace, service).argv[0],
          'node',
        )

        // Outside absolute exe blocked without explicit non-builtin external_directory allow
        assert.throws(
          () => assertFastCheckCommandAllowed({ command: `${extExe} --version` }, workspace, service),
          /PSS external_directory/,
        )

        // Secret / .git absolute exe blocked
        assert.throws(
          () =>
            assertFastCheckCommandAllowed(
              { command: join(workspace, '.git', 'hooks', 'pre-commit') },
              workspace,
              service,
            ),
          /Blocked protected \.git executable path/,
        )
        assert.throws(
          () => assertFastCheckCommandAllowed({ command: join(workspace, '.env') }, workspace, service),
          /Blocked secret executable path/,
        )

        // In-workspace absolute exe (including macOS `/private/var` realpath form) allowed without external_directory
        assert.equal(
          assertFastCheckCommandAllowed({ command: localExe }, workspace, service).argv[0],
          localExe,
        )
        assert.equal(
          assertFastCheckCommandAllowed({ command: realLocalExe }, workspace, service).argv[0],
          realLocalExe,
        )
      })

      await withPssSession(
        'fast-high3-ext-allow',
        (surface, value) => {
          if (surface === 'external_directory') {
            return { state: 'allow', matchedPattern: '*', source: 'rule', origin: 'project' }
          }
          if (surface === 'path_write' && value?.endsWith('local-check')) {
            return { state: 'deny', matchedPattern: '**/local-check', source: 'rule', origin: 'project' }
          }
          return defaultAllowResolver(surface)
        },
        (service) => {
          // Outside absolute exe passes when explicit external_directory + path_read/path_write allow
          assert.equal(assertFastCheckCommandAllowed({ command: extExe }, workspace, service).argv[0], extExe)
          // In-workspace symlink escaping workspace is STILL hard-blocked even with external_directory allow
          assert.throws(
            () => assertFastCheckCommandAllowed({ command: escapingExe }, workspace, service),
            /Resolved check executable escapes workspace root/,
          )
          // In-workspace absolute exe enforces path_write
          assert.throws(
            () => assertFastCheckCommandAllowed({ command: realLocalExe }, workspace, service),
            /PSS path_write deny/,
          )
          // Outside-workspace .env parent directory segments remain secret-blocked even with external_directory allow
          assert.throws(
            () =>
              assertFastCheckCommandAllowed(
                { command: `cat ${join(outside, '.env', 'foo.txt')}` },
                workspace,
                service,
              ),
            /Blocked secret path operand/,
          )
          assert.throws(
            () =>
              assertFastCheckCommandAllowed(
                { command: join(outside, '.env', 'ext-tool') },
                workspace,
                service,
              ),
            /Blocked secret executable path/,
          )
        },
      )

      await withPssSession(
        'fast-high3-ext-path-deny',
        (surface, value) => {
          if (surface === 'external_directory') {
            return { state: 'allow', matchedPattern: '*', source: 'rule', origin: 'project' }
          }
          if (surface === 'path_read' && value?.endsWith('ext-tool')) {
            return { state: 'deny', matchedPattern: value, source: 'rule', origin: 'project' }
          }
          return defaultAllowResolver(surface)
        },
        (service) => {
          assert.throws(
            () => assertFastCheckCommandAllowed({ command: extExe }, workspace, service),
            /PSS path_read deny/,
          )
        },
      )

      // Medium 4: PSS bash runs before cwd/operand fs probes and path_read/path_write PSS checks,
      // nonexistent bare write targets match explicit rule, while non-path bare args (e.g. '260', 'first')
      // do not false-positive under wildcard `*` deny.
      const calledSurfaces: string[] = []
      await withPssSession(
        'fast-medium4-order',
        (surface) => {
          calledSurfaces.push(surface)
          if (surface === 'bash') {
            return { state: 'ask', matchedPattern: '*', source: 'default', origin: 'builtin' }
          }
          return defaultAllowResolver(surface)
        },
        (service) => {
          assert.throws(
            () =>
              assertFastCheckCommandAllowed(
                { command: 'node -v', cwd: 'missing-subdir' },
                workspace,
                service,
              ),
            /PSS bash ask/,
          )
          assert.throws(
            () =>
              assertFastCheckCommandAllowed(
                { command: 'node -v report.txt', cwd: 'packages/app' },
                workspace,
                service,
              ),
            /PSS bash ask/,
          )
          assert.throws(
            () =>
              assertFastCheckCommandAllowed(
                {
                  command:
                    'tool --f0=a,b --f1=a,b --f2=a,b --f3=a,b --f4=a,b --f5=a,b --f6=a,b --f7=x,missing.txt --f8=p:q,y',
                  cwd: 'packages/app',
                },
                workspace,
                service,
              ),
            /PSS bash ask/,
          )
          assert.ok(calledSurfaces.length > 0)
          assert.equal(
            calledSurfaces.every((surface) => surface === 'bash'),
            true,
            `Expected only 'bash' surface calls before approval, got: ${calledSurfaces.join(', ')}`,
          )
        },
      )

      await withPssSession(
        'fast-medium4-bare-targets',
        (surface, value) => {
          if (surface === 'path_write') {
            if (value === join(workspace, 'denied.ts') || value === join(realWorkspace, 'denied.ts')) {
              return { state: 'deny', matchedPattern: 'denied.ts', source: 'rule', origin: 'project' }
            }
            return { state: 'deny', matchedPattern: '*', source: 'rule', origin: 'project' }
          }
          return defaultAllowResolver(surface)
        },
        (service) => {
          assert.equal(
            assertFastCheckCommandAllowed({ command: 'node -v 260 first' }, workspace, service).argv[2],
            '260',
          )
          assert.throws(
            () => assertFastCheckCommandAllowed({ command: 'touch denied.ts' }, workspace, service),
            /PSS path_write deny/,
          )
        },
      )

      // Finding 2: 1-char external targets in short bundles and long flag delimiters (isolated from earlier x fixtures)
      symlinkSync(join(outside, 'secret.txt'), join(workspace, 'q'))
      await withPssSession('fast-round3-1char-external', defaultAllowResolver, (service) => {
        for (const cmd of ['tool -abq', 'tool --flag.q', 'tool --flag-q', 'tool --flag_q']) {
          assert.throws(
            () => assertFastCheckCommandAllowed({ command: cmd }, workspace, service),
            /PSS external_directory/,
            `Expected 1-char external failure for: ${cmd}`,
          )
        }
      })

      writeFileSync(join(workspace, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n', 'utf8')
      symlinkSync('../.git/config', join(workspace, 'src', 'git-link'))
      symlinkSync('../.git/missing', join(workspace, 'src', 'dangling-git'))
      symlinkSync('../../outside/missing.txt', join(workspace, 'src', 'dangling-outside'))
      symlinkSync('../.env', join(workspace, 'src', 'dangling-env'))
      await withPssSession('fast-round3-snapshot-git', defaultAllowResolver, (service) => {
        assert.equal(isSnapshotPathAllowed('src/a.ts', workspace, service), true)
        assert.equal(
          isSnapshotPathAllowed('src/missing-normal.ts', workspace, service, undefined, {
            allowMissing: true,
          }),
          true,
        )
        assert.equal(isSnapshotPathAllowed('.git', workspace, service), false)
        assert.equal(
          isSnapshotPathAllowed('.git', workspace, service, undefined, { allowMissing: true }),
          false,
        )
        assert.equal(isSnapshotPathAllowed('.git/HEAD', workspace, service), false)
        assert.equal(isSnapshotPathAllowed('.git/config', workspace, service), false)
        assert.equal(
          isSnapshotPathAllowed('sub/.git/config', workspace, service, undefined, { allowMissing: true }),
          false,
        )
        assert.equal(isSnapshotPathAllowed('.GIT/HEAD', workspace, service), false)
        assert.equal(isSnapshotPathAllowed('.git\\config', workspace, service), false)
        assert.equal(
          isSnapshotPathAllowed('.git/missing', workspace, service, undefined, { allowMissing: true }),
          false,
        )
        assert.equal(isSnapshotPathAllowed('src/git-link', workspace, service), false)
        assert.equal(
          isSnapshotPathAllowed('src/dangling-git', workspace, service, undefined, { allowMissing: true }),
          false,
        )
        assert.equal(
          isSnapshotPathAllowed('src/dangling-outside', workspace, service, undefined, {
            allowMissing: true,
          }),
          false,
        )
        assert.equal(
          isSnapshotPathAllowed('src/dangling-env', workspace, service, undefined, { allowMissing: true }),
          false,
        )
      })
    })
  })

  it('enforces fail-closed PSS bash without turn-cache bypass and guards secret/external operands and cwd', async () => {
    await withTempDir(async (dir) => {
      const { workspace, outside } = createWorkspaceFixture(dir)
      const echoArgScript = join(workspace, 'echo-arg.mjs')
      writeFileSync(echoArgScript, 'console.log("ARG:" + (process.argv[2] ?? ""))\n', 'utf8')
      writeFileSync(join(outside, 'note.txt'), 'ok\n', 'utf8')

      const ledger = createAlwaysAllowLedger()

      await withPssSession(
        'p2-checks-ask',
        (surface) =>
          surface === 'bash'
            ? { state: 'ask', matchedPattern: '*', reason: 'approval required per command' }
            : defaultAllowResolver(surface),
        async () => {
          await assert.rejects(
            () =>
              runFastChecks(
                { checks: ['node echo-arg.mjs ok'] },
                { cwd: workspace, sessionId: 'p2-checks-ask', approvals: ledger },
              ),
            /PSS bash ask/,
          )
        },
      )

      await withPssSession(
        'p2-checks-deny-tool',
        (surface) =>
          surface === 'mh_fast_run_checks'
            ? { state: 'deny', matchedPattern: 'mh_fast_run_checks', reason: 'tool denied' }
            : defaultAllowResolver(surface),
        async () => {
          await assert.rejects(
            () =>
              runFastChecks(
                { checks: ['node echo-arg.mjs ok'] },
                { cwd: workspace, sessionId: 'p2-checks-deny-tool', approvals: ledger },
              ),
            /denied by PSS permission policy/,
          )
        },
      )

      await withPssSession('p2-checks-operands', defaultAllowResolver, async (service) => {
        assert.throws(
          () => assertFastCheckCommandAllowed({ command: 'node echo-arg.mjs .env' }, workspace, service),
          /Blocked secret path/,
        )
        assert.throws(
          () => assertFastCheckCommandAllowed({ command: 'node echo-arg.mjs .git/HEAD' }, workspace, service),
          /Blocked protected \.git (?:path|operand)/,
        )
        assert.throws(
          () =>
            assertFastCheckCommandAllowed(
              { command: 'node echo-arg.mjs ok', cwd: '../outside' },
              workspace,
              service,
            ),
          /Check cwd escapes workspace root/,
        )
      })

      await withPssSession(
        'p2-checks-ext-builtin',
        (surface) =>
          surface === 'external_directory'
            ? { state: 'allow', source: 'default', origin: 'builtin' }
            : defaultAllowResolver(surface),
        async (service) => {
          assert.throws(
            () =>
              assertFastCheckCommandAllowed(
                { command: 'node echo-arg.mjs ../outside/note.txt' },
                workspace,
                service,
              ),
            /PSS external_directory/,
          )
        },
      )

      await withPssSession(
        'p2-checks-ext-explicit',
        (surface) =>
          surface === 'external_directory'
            ? { state: 'allow', matchedPattern: '*', source: 'rule', origin: 'project' }
            : defaultAllowResolver(surface),
        async () => {
          const ok = await runFastChecks(
            { checks: [{ name: 'ext-ok', command: 'node echo-arg.mjs ../outside/note.txt' }] },
            { cwd: workspace, sessionId: 'p2-checks-ext-explicit' },
          )
          assert.equal(ok.allPassed, true)
          assert.match(ok.text, /ARG:\.\.\/outside\/note\.txt/)
        },
      )
    })
  })
})

describe('Phase 2 benchmark accounting (runSessionBenchmark)', () => {
  it('counts all four mh_fast_* tools including nested codemode operations and bash streaks', async () => {
    await withTempDir(async (dir) => {
      const sessionsDir = join(dir, 'sessions')
      const workspace = join(dir, 'repo')
      mkdirSync(sessionsDir, { recursive: true, mode: 0o700 })
      mkdirSync(workspace, { recursive: true, mode: 0o700 })

      const entries = [
        {
          type: 'session',
          version: 3,
          id: 'bench-fast-p2',
          timestamp: '2026-06-01T10:00:00.000Z',
          cwd: workspace,
        },
        {
          type: 'message',
          id: 'm1',
          parentId: null,
          timestamp: '2026-06-01T10:00:01.000Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'toolCall', id: 'tc1', name: 'mh_fast_outline', arguments: { paths: ['src/a.ts'] } },
              {
                type: 'toolCall',
                id: 'tc2',
                name: 'mh_fast_slices',
                arguments: { slices: [{ path: 'src/a.ts', startLine: 1, endLine: 5 }] },
              },
              { type: 'toolCall', id: 'tc3', name: 'mh_fast_apply_edits', arguments: { edits: [] } },
              {
                type: 'toolCall',
                id: 'tc4',
                name: 'mh_fast_run_checks',
                arguments: { checks: ['pnpm check:fast'] },
              },
            ],
            usage: { input: 100, cacheRead: 20, cacheWrite: 10, output: 40 },
          },
        },
        {
          type: 'message',
          id: 'm2',
          parentId: 'm1',
          timestamp: '2026-06-01T10:00:02.000Z',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'toolCall',
                id: 'tc5',
                name: 'codemode',
                arguments: {
                  code: 'await mh_fast_outline({ paths: ["src/a.ts"] }); await mh_fast_apply_edits({ edits: [] }); await mh_fast_run_checks({ checks: ["pnpm test"] })',
                },
              },
            ],
            usage: { input: 80, cacheRead: 10, cacheWrite: 0, output: 30 },
          },
        },
        {
          type: 'message',
          id: 'm3',
          parentId: 'm2',
          timestamp: '2026-06-01T10:00:03.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'tc6', name: 'bash', arguments: { command: 'pnpm test' } }],
            usage: { input: 20, cacheRead: 0, cacheWrite: 0, output: 7 },
          },
        },
        {
          type: 'message',
          id: 'm4',
          parentId: 'm3',
          timestamp: '2026-06-01T10:00:04.000Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'toolCall', id: 'tc7', name: 'bash', arguments: { command: 'pnpm check:fast' } },
            ],
            usage: { input: 20, cacheRead: 0, cacheWrite: 0, output: 7 },
          },
        },
        {
          type: 'message',
          id: 'm5',
          parentId: 'm4',
          timestamp: '2026-06-01T10:00:05.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'tc8', name: 'bash', arguments: { command: 'git status' } }],
            usage: { input: 20, cacheRead: 0, cacheWrite: 0, output: 6 },
          },
        },
      ]

      writeFileSync(
        join(sessionsDir, 'bench-fast-p2.jsonl'),
        `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`,
        'utf8',
      )

      const report = await runSessionBenchmark({ sessionsDir, recent: 10 })
      const fastCohort = report.byCohort.mainFastEnabled
      assert.equal(fastCohort.sessions, 1)
      assert.deepEqual(fastCohort.fastToolCalls, {
        mh_fast_outline: 2,
        mh_fast_slices: 1,
        mh_fast_apply_edits: 2,
        mh_fast_run_checks: 2,
      })
      assert.equal(fastCohort.codemodeCalls, 1)
      assert.deepEqual(fastCohort.codemodeOps, {
        mh_fast_outline: 1,
        mh_fast_apply_edits: 1,
        mh_fast_run_checks: 1,
      })
      assert.deepEqual(fastCohort.bashStreaks, {
        streaks: 1,
        extraTurns: 2,
        maxLength: 3,
      })

      const formatted = formatBenchmarkReport(report)
      assert.match(
        formatted,
        /fastTools: mh_fast_outline=2, mh_fast_slices=1, mh_fast_apply_edits=2, mh_fast_run_checks=2/,
      )
    })
  })
})
