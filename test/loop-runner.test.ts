import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { preflightRunnerChecks, runRunnerChecks } from '../lib/loop/runner/checks.ts'
import {
  captureWorkspaceDiffSummary,
  captureWorkspaceFingerprint,
  inspectGitWorktree,
} from '../lib/loop/runner/git.ts'
import { parseRunnerArgs, runOuterLoop } from '../lib/loop/runner/index.ts'
import { acquireLoopLock, loadRunState, releaseLoopLock } from '../lib/loop/runner/journal.ts'
import { parseWriterBlockSignal, runPiRpcTurn } from '../lib/loop/runner/rpc-client.ts'
import type { IRunnerCliCommand } from '../lib/loop/runner/types.ts'
import { parseVerifierVerdict, runIndependentVerifier } from '../lib/loop/runner/verifier.ts'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../scripts/cli/loop-run.mjs', import.meta.url))
const fakeSource = [
  '#!/usr/bin/env node',
  'import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs"',
  'import { createInterface } from "node:readline"',
  'const args = process.argv.slice(2)',
  'const verifier = args.includes("--no-session")',
  'const role = verifier ? "verifier" : "writer"',
  'const mode = process.env[verifier ? "FAKE_VERIFIER" : "FAKE_WRITER"] || "pass"',
  'const logPath = ".agent-state/fake-events.jsonl"',
  'mkdirSync(".agent-state", { recursive: true })',
  'const log = (record) => appendFileSync(logPath, JSON.stringify(record) + "\\n")',
  'const send = (record) => process.stdout.write(JSON.stringify(record) + "\\r\\n")',
  'const input = createInterface({ input: process.stdin })',
  'input.on("line", (line) => {',
  '  const request = JSON.parse(line)',
  '  log({ role, args, request })',
  '  if (request.type === "get_last_assistant_text") return send({ type: "response", id: request.id, success: true, data: { text: "ข้อความสำรอง" } })',
  '  if (request.type !== "prompt") return',
  '  if (mode === "silent") { setInterval(() => {}, 1000); return }',
  '  if (mode === "refuse-term") { process.on("SIGTERM", () => log({ role, args, request: { type: "term" } })); setInterval(() => {}, 1000); return }',
  '  if (mode === "handled") return send({ type: "response", id: request.id, success: true, data: { disposition: "handled" } })',
  '  if (mode === "rejected") return send({ type: "response", id: request.id, success: false, error: "prompt refused" })',
  '  send({ type: "response", id: request.id, success: true, data: { disposition: "started" } })',
  '  send({ type: "agent_start" })',
  '  if (mode === "dialog") return send({ type: "extension_ui_request", method: "confirm", id: "dialog-id", title: "Allow changes?" })',
  '  if (mode === "extension-error") return send({ type: "extension_error", error: "extension failed" })',
  '  if (mode === "early-exit") { setImmediate(() => process.exit(0)); return }',
  '  process.stdout.write("startup note\\n")',
  '  process.stderr.write("startup diagnostic\\n")',
  '  send({ type: "extension_ui_request", method: "notify", message: "Hello" })',
  '  send({ type: "tool_execution_start", toolName: "read" })',
  '  let text = "เสร็จแล้ว🧪\\u2028still on the same line"',
  '  if (verifier) {',
  '    if (mode === "mutate") writeFileSync("verifier-side-effect.txt", "unexpected")',
  '    const calls = readFileSync(logPath, "utf8").trim().split("\\n").map(JSON.parse)',
  '    const first = calls.filter(({ role, request }) => role === "verifier" && request.type === "prompt").length === 1',
  '    const fail = mode === "fail" || (mode === "fail-once" && first)',
  '    text = mode === "bad-verdict" ? "looks fine" : "```json\\n" + JSON.stringify(fail ? { verdict: "FAIL", summary: "Needs an edge case", findings: ["Add coverage for the empty input"] } : { verdict: "PASS", summary: "Verified", checked: ["example"] }) + "\\n```"',
  '  } else if (mode === "blocked") {',
  '    text = "```mahiro-loop-block\\n{\\"reason\\":\\"human_gate\\",\\"summary\\":\\"Approve the contract\\"}\\n```"',
  '  } else if (mode === "fix-second") {',
  '    if (existsSync("work.txt")) writeFileSync("work.txt", "fixed")',
  '    else writeFileSync("work.txt", "broken")',
  '  }',
  '  const message = { role: "assistant", stopReason: mode === "provider-error" ? "error" : "stop", errorMessage: "provider failed", content: mode === "fallback" ? [] : [{ type: "text", text }] }',
  '  const bytes = Buffer.from(JSON.stringify({ type: "message_end", message }) + "\\r\\n")',
  '  const split = bytes.indexOf(Buffer.from("🧪")) + 2',
  '  process.stdout.write(bytes.subarray(0, split))',
  '  setImmediate(() => {',
  '    process.stdout.write(bytes.subarray(split))',
  '    send({ type: "agent_end", messages: mode === "pass" ? [] : [message] })',
  '    send({ type: "agent_settled", aborted: mode === "native-aborted" })',
  '  })',
  '})',
  '',
].join('\n')

async function fixture<T>(run: (cwd: string, fake: string) => T | Promise<T>): Promise<T> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mahiro-outer-loop-')))
  try {
    const cwd = join(root, 'workspace')
    const fake = join(root, 'fake-pi.mjs')
    mkdirSync(cwd)
    writeFileSync(fake, fakeSource, { mode: 0o700 })
    return await run(cwd, fake)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, timeout: 10_000, stdio: 'pipe' }).toString()
}

interface IFakeLogEntry {
  role: string
  args: string[]
  request: { type: string; message?: string; id?: string; cancelled?: boolean }
}

function log(cwd: string): IFakeLogEntry[] {
  return readFileSync(join(cwd, '.agent-state', 'fake-events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}

function fresh(cwd: string, fake: string, ...flags: string[]): IRunnerCliCommand {
  const command = parseRunnerArgs([
    '--cwd',
    cwd,
    '--allow-dirty',
    '--check',
    `${process.execPath} --version`,
    ...flags,
    '--',
    'Fix the example',
  ])
  assert.equal(command.kind, 'run')
  command.config.piBin = process.execPath
  command.config.piArgsPrefix = [fake]
  return command
}

function environment(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...process.env, FAKE_WRITER: undefined, FAKE_VERIFIER: undefined, ...overrides }
}

test('runner CLI parses defaults, ranges, scopes and role-specific precedence', () => {
  const command = parseRunnerArgs(
    [
      '-c',
      'node --test',
      '--cwd',
      'child',
      '--writer-model',
      'writer',
      '--model',
      'both',
      '--thinking',
      'high',
      '--verifier-thinking',
      'low',
      '--max-mins',
      '120',
      '--turn-timeout-sec',
      '10',
      '--',
      'Fix',
      'it',
    ],
    tmpdir(),
  )
  assert.equal(command.kind, 'run')
  const { config } = command
  assert.equal(config.cwd, join(tmpdir(), 'child'))
  assert.equal(config.loopConfig.objective, 'Fix it')
  assert.equal(config.loopConfig.maxWallMs, 7_200_000)
  assert.equal(config.turnTimeoutMs, 10_000)
  assert.equal(config.writerModel, 'writer')
  assert.equal(config.verifierModel, 'both')
  assert.equal(config.writerThinking, 'high')
  assert.equal(config.verifierThinking, 'low')
  assert.equal(config.verifierEnabled, true)
  assert.equal(config.requireCleanGit, true)
  assert.equal(parseRunnerArgs(['--help']).kind, 'help')
  assert.equal(parseRunnerArgs(['--resume', 'run-123', '--dry-run']).kind, 'resume')
  for (const flags of [
    ['--extra'],
    ['--check'],
    ['--check', '--json'],
    ['--check', 'node'],
    ['--', 'no checks'],
    ['--resume', '../oops'],
    ['--resume', 'run-123', '-c', 'node'],
    ['--resume', 'run-123', '--', ''],
    ['-c', 'node', 'stray', '--', 'objective'],
    ['-c', 'node', '--thinking', 'auto', '--', 'objective'],
    ['-c', 'node', '--max-iters', '21', '--', 'objective'],
    ['-c', 'node', '--turn-timeout-sec', '1801', '--', 'objective'],
  ])
    assert.equal(parseRunnerArgs(flags).kind, 'error', flags.join(' '))
})

test('host check preflight rejects wrappers, metacharacters and cwd escapes; results remain complete', async () => {
  await fixture(async (cwd) => {
    symlinkSync(tmpdir(), join(cwd, 'escape'), 'dir')
    mkdirSync(join(cwd, '.ssh'))
    for (const spec of [
      { command: 'bash --version' },
      { command: 'node --version; date' },
      { command: '.env' },
      { command: 'node --version', cwd: 'escape' },
      { command: 'node --version', cwd: '.ssh' },
    ])
      assert.throws(() => preflightRunnerChecks([spec], cwd))
    writeFileSync(join(cwd, 'bad.mjs'), 'process.stderr.write("bad result"); process.exitCode = 3\n')
    const checks = preflightRunnerChecks(
      [{ command: `${process.execPath} bad.mjs` }, { command: `${process.execPath} --version` }],
      cwd,
    )
    const options = { defaultTimeoutMs: 3000, remainingWallMs: 5000 }
    const stopped = await runRunnerChecks(checks, { ...options, failFast: true })
    assert.deepEqual(
      stopped.results.map(({ status, exitCode }) => [status, exitCode]),
      [
        ['failed', 3],
        ['skipped', null],
      ],
    )
    assert.match(stopped.text ?? '', /bad result/u)
    const all = await runRunnerChecks(checks, { ...options, failFast: false })
    assert.deepEqual(
      all.results.map(({ status }) => status),
      ['failed', 'passed'],
    )
  })
})

test('host checks clamp timeout and bound captured UTF-8 output', async () => {
  await fixture(async (cwd) => {
    writeFileSync(join(cwd, 'busy.mjs'), 'setInterval(() => {}, 1000)\n')
    writeFileSync(join(cwd, 'loud.mjs'), 'process.stdout.write("🧪".repeat(250000))\n')
    const loud = preflightRunnerChecks([{ command: `${process.execPath} loud.mjs` }], cwd)
    const captured = await runRunnerChecks(loud, {
      defaultTimeoutMs: 4000,
      remainingWallMs: 4000,
      failFast: false,
    })
    assert.equal(captured.allPassed, true)
    assert.equal(Buffer.byteLength(captured.results[0]!.output), 512 * 1024)
    assert.ok(Buffer.byteLength(captured.text ?? '') <= 8800)
    const busy = preflightRunnerChecks([{ command: `${process.execPath} busy.mjs` }], cwd)
    const timed = await runRunnerChecks(busy, {
      defaultTimeoutMs: 4000,
      remainingWallMs: 100,
      failFast: false,
    })
    assert.equal(timed.results[0]?.status, 'timed_out')
  })
})

test('Git baseline handles an unborn repo and keeps journal paths out of verification evidence', async () => {
  await fixture(async (cwd) => {
    git(cwd, 'init', '--quiet')
    mkdirSync(join(cwd, '.agent-state'))
    const runtime = join(cwd, '.agent-state', 'not-ignored')
    const odd = join(cwd, 'file -> name\n🧪')
    writeFileSync(runtime, 'initial')
    const baseline = await inspectGitWorktree(cwd)
    assert.equal(baseline.isGitRepo, true)
    assert.equal(baseline.head, undefined)
    assert.ok(baseline.statusLines.some((line) => line.includes('.agent-state')))
    assert.deepEqual(baseline.dirtyLines, [])
    const original = await captureWorkspaceFingerprint(cwd)
    writeFileSync(runtime, 'changed')
    assert.equal(await captureWorkspaceFingerprint(cwd), original)
    writeFileSync(odd, 'first')
    const untracked = await captureWorkspaceFingerprint(cwd)
    writeFileSync(odd, 'second')
    assert.notEqual(await captureWorkspaceFingerprint(cwd), untracked)
    git(cwd, 'add', '--', odd)
    const staged = await captureWorkspaceFingerprint(cwd)
    writeFileSync(odd, 'third')
    assert.notEqual(await captureWorkspaceFingerprint(cwd), staged)
    const diff = await captureWorkspaceDiffSummary(cwd)
    assert.doesNotMatch(diff.statusSummary, /agent-state/u)
    assert.match(diff.diffExcerpt, /third/u)
    assert.match(diff.diffStat, /file -> name/u)
  })
})

test('non-Git fingerprint hashes files and symlink targets without following them', async () => {
  await fixture(async (cwd, fake) => {
    const alias = join(cwd, 'alias')
    symlinkSync(fake, alias)
    mkdirSync(join(cwd, 'node_modules'))
    const initial = await captureWorkspaceFingerprint(cwd)
    writeFileSync(fake, 'new content outside workspace')
    writeFileSync(join(cwd, 'node_modules', 'ignored'), 'ignored')
    assert.equal(await captureWorkspaceFingerprint(cwd), initial)
    rmSync(alias)
    symlinkSync(`${fake}.other`, alias)
    assert.notEqual(await captureWorkspaceFingerprint(cwd), initial)
  })
})

test('RPC assembles split UTF-8 JSONL and falls back to the last assistant message', async () => {
  await fixture(async (cwd, fake) => {
    const run = (mode: string) =>
      runPiRpcTurn({
        piBin: process.execPath,
        piArgsPrefix: [fake],
        cliArgs: ['--mode', 'rpc'],
        cwd,
        prompt: 'hello',
        timeoutMs: 3000,
        env: environment({ FAKE_WRITER: mode }),
      })
    const passed = await run('pass')
    assert.equal(passed.outcome, 'completed')
    assert.equal(passed.assistantText, 'เสร็จแล้ว🧪\u2028still on the same line')
    assert.equal(passed.agentSettled, true)
    assert.equal(passed.agentStarts, 1)
    assert.equal(passed.agentEnds, 1)
    assert.equal(passed.toolStarts, 1)
    assert.deepEqual(passed.passiveUiMethods, ['notify'])
    assert.match(passed.nonJsonStdout, /startup note/u)
    assert.match(passed.stderrTail, /startup diagnostic/u)
    assert.equal((await run('fallback')).assistantText, 'ข้อความสำรอง')
  })
})

test('RPC fails closed on dialogs, rejected prompts, provider errors and incomplete lifecycles', async () => {
  await fixture(async (cwd, fake) => {
    const run = (mode: string) =>
      runPiRpcTurn({
        piBin: process.execPath,
        piArgsPrefix: [fake],
        cliArgs: [],
        cwd,
        prompt: 'hello',
        timeoutMs: 3000,
        env: environment({ FAKE_WRITER: mode }),
      })
    const dialog = await run('dialog')
    assert.equal(dialog.outcome, 'error')
    assert.match(dialog.error ?? '', /confirm.*Allow changes/u)
    assert.deepEqual(dialog.unexpectedDialogs, [{ method: 'confirm', title: 'Allow changes?' }])
    assert.deepEqual(
      log(cwd)
        .slice(-2)
        .map(({ request }) => request),
      [{ type: 'extension_ui_response', id: 'dialog-id', cancelled: true }, { type: 'abort' }],
    )
    for (const mode of ['handled', 'rejected', 'early-exit', 'extension-error', 'provider-error']) {
      assert.equal((await run(mode)).outcome, 'error', mode)
    }
    assert.equal((await run('native-aborted')).outcome, 'aborted')
  })
})

test('RPC escalates for a timed-out process that ignores TERM and respects host cancellation', async () => {
  await fixture(async (cwd, fake) => {
    const options = {
      piBin: process.execPath,
      piArgsPrefix: [fake],
      cliArgs: [],
      cwd,
      prompt: 'hello',
      env: environment({ FAKE_WRITER: 'silent' }),
    }
    const shift = await runPiRpcTurn({
      ...options,
      env: environment({ FAKE_WRITER: 'refuse-term' }),
      timeoutMs: 250,
    })
    assert.equal(shift.timedOut, true)
    assert.equal(shift.outcome, 'error')
    if (process.platform !== 'win32') assert.ok(log(cwd).some(({ request }) => request.type === 'term'))
    const stop = new AbortController()
    const turn = runPiRpcTurn({ ...options, timeoutMs: 6000, signal: stop.signal })
    stop.abort()
    assert.equal((await turn).outcome, 'aborted')
  })
})

test('structured block and verdict parsers use the last fence and reject invalid claims', () => {
  const block = '```mahiro-loop-block\n{"reason":"blocked","summary":"Need evidence"}\n```'
  assert.deepEqual(parseWriterBlockSignal(block), { reason: 'blocked', summary: 'Need evidence' })
  assert.equal(parseWriterBlockSignal(`${block}\n\`\`\`mahiro-loop-block\nnull\n\`\`\``), undefined)
  assert.equal(parseVerifierVerdict('{"verdict":"PASS","summary":" good "}').ok, true)
  assert.equal(
    parseVerifierVerdict(
      '```json\n{}\n```\n```json\n{"verdict":"FAIL","summary":"bad","findings":["oops"]}\n```',
    ).ok,
    true,
  )
  for (const invalid of [
    '',
    '[]',
    '{"verdict":"OK","summary":"good"}',
    '{"verdict":"PASS","summary":" "}',
    '{"verdict":"PASS","summary":"good","findings":["a"]}',
    '{"verdict":"FAIL","summary":"bad"}',
    '{"verdict":"FAIL","summary":"bad","findings":[" "]}',
    '{"verdict":"PASS","summary":"good","checked":[5]}',
  ])
    assert.equal(parseVerifierVerdict(invalid).ok, false, invalid)
})

test('verifier uses a fresh read-only configuration and rejects mutation before accepting PASS', async () => {
  await fixture(async (cwd, fake) => {
    const result = await runIndependentVerifier({
      cwd,
      piBin: process.execPath,
      piArgsPrefix: [fake],
      model: 'review-model',
      thinking: 'low',
      agentDir: '/fixture-profile',
      objective: 'Review',
      iteration: 1,
      maxIterations: 3,
      diffSummary: { statusSummary: '', diffStat: '', diffExcerpt: '' },
      verifySnapshot: { allPassed: true, results: [], text: 'Host checks passed' },
      timeoutMs: 4500,
      env: environment({ FAKE_VERIFIER: 'mutate' }),
    })
    assert.deepEqual(result, { status: 'error', summary: 'Read-only verifier mutated workspace files.' })
    assert.deepEqual(log(cwd)[0]?.args, [
      '--mode',
      'rpc',
      '--no-session',
      '--tools',
      'read,grep,find,ls',
      '--no-extensions',
      '--no-mcp',
      '--no-skills',
      '--no-prompt-templates',
      '--agent-dir',
      '/fixture-profile',
      '--model',
      'review-model',
      '--thinking',
      'low',
    ])
  })
})

test('runner retries independent findings in a fresh writer and journals the verified pass', async () => {
  await fixture(async (cwd, fake) => {
    const result = await runOuterLoop(
      fresh(cwd, fake, '--writer-model', 'writer', '--verifier-model', 'reviewer'),
      { env: environment({ FAKE_VERIFIER: 'fail-once' }) },
    )
    assert.equal(result.exitCode, 0, result.summary)
    assert.equal(result.state?.loopState.stopReason, 'verified_pass')
    assert.equal(result.state?.loopState.iteration, 2)
    const messages = log(cwd).filter(({ request }) => request.type === 'prompt')
    assert.deepEqual(
      messages.map(({ role }) => role),
      ['writer', 'verifier', 'writer', 'verifier'],
    )
    assert.match(
      messages[2]?.request.message ?? '',
      /Previous verification:[\s\S]*Add coverage for the empty input/u,
    )
    assert.ok(messages[0]?.args.includes('--session-dir'))
    assert.ok(messages[0]?.args.includes('writer'))
    assert.ok(messages[1]?.args.includes('reviewer'))
    assert.equal(existsSync(join(result.runDir!, '..', 'active.lock.json')), false)
    const first = JSON.parse(readFileSync(join(result.runDir!, 'iterations', 'iter-01.json'), 'utf8'))
    assert.equal(first.independentReview.status, 'failed')
    assert.equal(first.action, 'continue')
    assert.equal(statSync(join(result.runDir!, 'state.json')).mode & 0o777, 0o600)
    assert.equal(statSync(result.runDir!).mode & 0o777, 0o700)
    const resume = parseRunnerArgs(['--cwd', cwd, '--resume', result.runId!, '--dry-run'])
    assert.equal((await runOuterLoop(resume)).exitCode, 2)
  })
})

test('runner does not launch the enabled verifier until every host check passes', async () => {
  await fixture(async (cwd, fake) => {
    writeFileSync(
      join(cwd, 'check.mjs'),
      'if ((await import("node:fs")).readFileSync("work.txt", "utf8") !== "fixed") process.exitCode = 1\n',
    )
    const command = fresh(cwd, fake, '--check', `${process.execPath} check.mjs`)
    const result = await runOuterLoop(command, { env: environment({ FAKE_WRITER: 'fix-second' }) })
    assert.equal(result.exitCode, 0, result.summary)
    assert.equal(result.state?.loopState.iteration, 2)
    assert.deepEqual(
      log(cwd)
        .filter(({ request }) => request.type === 'prompt')
        .map(({ role }) => role),
      ['writer', 'writer', 'verifier'],
    )
  })
})

test('runner halts before checks for writer blockers and fails closed on bad verifier output', async () => {
  await fixture(async (cwd, fake) => {
    const command = fresh(cwd, fake, '--check', 'missing-test-executable')
    const result = await runOuterLoop(command, { env: environment({ FAKE_WRITER: 'blocked' }) })
    assert.equal(result.state?.loopState.stopReason, 'model_blocked')
    const record = JSON.parse(readFileSync(join(result.runDir!, 'iterations', 'iter-01.json'), 'utf8'))
    assert.equal(record.checks, undefined)
    const invalid = await runOuterLoop(fresh(cwd, fake), {
      env: environment({ FAKE_VERIFIER: 'bad-verdict' }),
    })
    assert.equal(invalid.exitCode, 1)
    assert.equal(invalid.state?.loopState.stopReason, 'verify_denied')
    const repeated = await runOuterLoop(fresh(cwd, fake), { env: environment({ FAKE_VERIFIER: 'fail' }) })
    assert.equal(repeated.state?.loopState.stopReason, 'same_failure_limit')
    const exhausted = await runOuterLoop(fresh(cwd, fake, '--max-iters', '1'), {
      env: environment({ FAKE_VERIFIER: 'fail' }),
    })
    assert.equal(exhausted.state?.loopState.stopReason, 'max_iterations')
  })
})

test('dry-run and failing preflight leave no journal or child side effects', async () => {
  await fixture(async (cwd, fake) => {
    const args = ['--cwd', cwd, '--check', 'node --version', '--pi-bin', fake, '--dry-run', '--', 'Example']
    const outside = await runOuterLoop(parseRunnerArgs(args))
    assert.equal(outside.exitCode, 2)
    git(cwd, 'init', '--quiet')
    const good = await runOuterLoop(parseRunnerArgs(args))
    assert.equal(good.exitCode, 0)
    assert.equal(good.dryRun, true)
    assert.equal(existsSync(join(cwd, '.agent-state')), false)
    writeFileSync(join(cwd, 'untracked.txt'), '')
    assert.equal((await runOuterLoop(parseRunnerArgs(args))).exitCode, 2)
    const bad = await runOuterLoop(fresh(cwd, fake, '--check', 'bash --version'))
    assert.equal(bad.exitCode, 2)
    assert.equal(existsSync(join(cwd, '.agent-state')), false)
  })
})

test('journal rejects live, malformed and foreign stale locks, plus symlinked paths', async () => {
  await fixture((cwd, fake) => {
    const lock = acquireLoopLock(cwd, 'run-first')
    assert.throws(() => acquireLoopLock(cwd, 'run-first', { allowResumeRunId: 'run-first' }), /already owns/u)
    writeFileSync(lock.lockPath, JSON.stringify({ runId: 'run-other', pid: process.pid }))
    releaseLoopLock(lock)
    assert.equal(existsSync(lock.lockPath), true)
    writeFileSync(lock.lockPath, JSON.stringify({ runId: 'run-first', pid: 2_147_483_647 }))
    assert.throws(() => acquireLoopLock(cwd, 'run-other'), /--resume run-first/u)
    const recovered = acquireLoopLock(cwd, 'run-first', { allowResumeRunId: 'run-first' })
    releaseLoopLock(recovered)
    assert.equal(existsSync(lock.lockPath), false)
    writeFileSync(lock.lockPath, 'junk')
    assert.throws(
      () => acquireLoopLock(cwd, 'run-first', { allowResumeRunId: 'run-first' }),
      /valid loop lock/u,
    )
    rmSync(join(cwd, '.agent-state'), { recursive: true })
    symlinkSync(join(fake, '..'), join(cwd, '.agent-state'), 'dir')
    assert.throws(() => acquireLoopLock(cwd, 'run-first'), /not a real directory/u)
  })
})

test('explicit resume recovers a stale owner, keeping the iteration, feedback and failure history', async () => {
  await fixture(async (cwd, fake) => {
    const stop = new AbortController()
    const result = await runOuterLoop(fresh(cwd, fake), {
      env: environment({ FAKE_VERIFIER: 'fail-once' }),
      signal: stop.signal,
      clock: () => 100,
      onProgress: (message) => {
        if (message.endsWith('; continuing')) stop.abort()
      },
    })
    assert.equal(result.state?.loopState.stopReason, 'aborted')
    assert.equal(result.state?.loopState.iteration, 2)
    const runId = result.runId!
    const stale = join(result.runDir!, '..', 'active.lock.json')
    writeFileSync(stale, JSON.stringify({ runId, pid: 2_147_483_647 }))
    const dry = parseRunnerArgs(['--cwd', cwd, '--resume', runId, '--dry-run'])
    assert.equal((await runOuterLoop(dry)).exitCode, 0)
    assert.equal(existsSync(stale), true)
    const resume = parseRunnerArgs(['--cwd', cwd, '--resume', runId, '--pi-bin', process.execPath])
    assert.equal(resume.kind, 'resume')
    resume.piArgsPrefix = [fake]
    const resumed = await runOuterLoop(resume, {
      env: environment({ FAKE_VERIFIER: 'fail-once' }),
      clock: () => 1000,
    })
    assert.equal(resumed.exitCode, 0, resumed.summary)
    const saved = loadRunState(cwd, runId)
    assert.equal(saved.loopState.iteration, 2)
    assert.equal(saved.loopState.startedAtMs, 1000)
    assert.equal(saved.loopState.lastFailureSignature, result.state?.loopState.lastFailureSignature)
    assert.equal(saved.loopState.consecutiveSameFailure, 1)
    assert.equal(saved.loopState.history.length, 3)
    assert.match(saved.lastFeedback ?? '', /Add coverage/u)
    assert.equal(existsSync(stale), false)
  })
})

test('clean-Git runs resume across dirty worktree edits while verifying repo root and HEAD', async () => {
  await fixture(async (cwd, fake) => {
    git(cwd, 'init', '--quiet')
    writeFileSync(join(cwd, 'work.txt'), 'initial')
    git(cwd, 'add', 'work.txt')
    git(
      cwd,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '-m',
      'initial',
    )
    const startCommand = parseRunnerArgs([
      '--cwd',
      cwd,
      '--check',
      `${process.execPath} --version`,
      '--',
      'Finish dirty worktree',
    ])
    assert.equal(startCommand.kind, 'run')
    startCommand.config.piBin = process.execPath
    startCommand.config.piArgsPrefix = [fake]

    const stopFirst = new AbortController()
    const first = await runOuterLoop(startCommand, {
      env: environment({ FAKE_WRITER: 'fix-second', FAKE_VERIFIER: 'fail-once' }),
      signal: stopFirst.signal,
      onProgress: (message) => {
        if (message.endsWith('; continuing')) stopFirst.abort()
      },
    })
    assert.equal(first.state?.loopState.stopReason, 'aborted')
    assert.equal(readFileSync(join(cwd, 'work.txt'), 'utf8'), 'fixed')

    const resumeDry = parseRunnerArgs(['--cwd', cwd, '--resume', first.runId!, '--dry-run'])
    assert.equal((await runOuterLoop(resumeDry)).exitCode, 0)

    const resumeRun = parseRunnerArgs(['--cwd', cwd, '--resume', first.runId!, '--pi-bin', process.execPath])
    assert.equal(resumeRun.kind, 'resume')
    resumeRun.piArgsPrefix = [fake]
    const resumed = await runOuterLoop(resumeRun, { env: environment({ FAKE_WRITER: 'fix-second' }) })
    assert.equal(resumed.exitCode, 0, resumed.summary)
    assert.equal(resumed.state?.loopState.stopReason, 'verified_pass')

    const dirtyNew = await runOuterLoop(startCommand)
    assert.equal(dirtyNew.exitCode, 2)
    assert.match(dirtyNew.summary, /not clean/u)

    git(cwd, 'checkout', '--', 'work.txt')
    const stopSecond = new AbortController()
    const second = await runOuterLoop(startCommand, {
      env: environment({ FAKE_WRITER: 'fix-second', FAKE_VERIFIER: 'fail' }),
      signal: stopSecond.signal,
      onProgress: (message) => {
        if (message.endsWith('; continuing')) stopSecond.abort()
      },
    })
    assert.equal(second.state?.loopState.stopReason, 'aborted', second.summary)
    git(cwd, 'add', 'work.txt')
    git(
      cwd,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '-m',
      'moved head',
    )
    const movedHead = parseRunnerArgs(['--cwd', cwd, '--resume', second.runId!, '--dry-run'])
    const blocked = await runOuterLoop(movedHead)
    assert.equal(blocked.exitCode, 2)
    assert.match(blocked.summary, /HEAD changed/u)
  })
})

test('resume allows interrupted final iteration while rejecting exhausted max_iterations and bad baselines', async () => {
  await fixture(async (cwd, fake) => {
    const stop = new AbortController()
    const interrupted = await runOuterLoop(fresh(cwd, fake, '--max-iters', '2'), {
      env: environment({ FAKE_VERIFIER: 'fail-once' }),
      signal: stop.signal,
      onProgress: (message) => {
        if (message.endsWith('; continuing')) stop.abort()
      },
    })
    assert.equal(interrupted.state?.loopState.stopReason, 'aborted')
    assert.equal(interrupted.state?.loopState.iteration, 2)

    const resumeFinal = parseRunnerArgs([
      '--cwd',
      cwd,
      '--resume',
      interrupted.runId!,
      '--pi-bin',
      process.execPath,
    ])
    assert.equal(resumeFinal.kind, 'resume')
    resumeFinal.piArgsPrefix = [fake]
    const completed = await runOuterLoop(resumeFinal, { env: environment({}) })
    assert.equal(completed.exitCode, 0, completed.summary)
    assert.equal(completed.state?.loopState.iteration, 2)
    assert.equal(completed.state?.loopState.stopReason, 'verified_pass')

    const exhausted = await runOuterLoop(fresh(cwd, fake, '--max-iters', '2', '--max-same-fail', '3'), {
      env: environment({ FAKE_VERIFIER: 'fail' }),
    })
    assert.equal(exhausted.state?.loopState.stopReason, 'max_iterations')
    const resumeExhausted = parseRunnerArgs(['--cwd', cwd, '--resume', exhausted.runId!, '--dry-run'])
    assert.equal((await runOuterLoop(resumeExhausted)).exitCode, 2)

    const statePath = join(interrupted.runDir!, 'state.json')
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
    parsed.baseline = { ...parsed.baseline, dirtyLines: [123] }
    writeFileSync(statePath, `${JSON.stringify(parsed, null, 2)}\n`)
    assert.throws(
      () => loadRunState(cwd, interrupted.runId!),
      /Invalid loop journal state or workspace binding/u,
    )
  })
})

test('captureWorkspaceFingerprint hashes untracked nested git directories safely', async () => {
  await fixture(async (cwd) => {
    git(cwd, 'init', '--quiet')
    const nested = join(cwd, 'nested')
    mkdirSync(nested)
    git(nested, 'init', '--quiet')
    writeFileSync(join(nested, 'note.txt'), 'one')
    const before = await captureWorkspaceFingerprint(cwd)
    writeFileSync(join(nested, 'note.txt'), 'two')
    const after = await captureWorkspaceFingerprint(cwd)
    assert.notEqual(after, before)
  })
})

test('CLI prints one JSON result to stdout and sends progress to stderr', async () => {
  await fixture(async (cwd, fake) => {
    const args = [
      cli,
      '--allow-dirty',
      '--no-verifier',
      '--json',
      '--pi-bin',
      fake,
      '--check',
      `${process.execPath} --version`,
      '--',
      'Offline CLI example',
    ]
    const result = await exec(process.execPath, args, { cwd, timeout: 10_000, env: environment({}) })
    assert.equal(result.stdout.trim().split('\n').length, 1)
    assert.equal(JSON.parse(result.stdout).state.loopState.stopReason, 'verified_pass')
    assert.deepEqual(
      log(cwd).map(({ role }) => role),
      ['writer'],
    )
    assert.match(result.stderr, /starting Loop 1\/5/u)
    await assert.rejects(
      exec(process.execPath, [cli, '--json', '--unknown'], { cwd, timeout: 5000 }),
      (error: unknown) => {
        const failed = error as { code: number; stdout: string }
        return failed.code === 2 && JSON.parse(failed.stdout).exitCode === 2
      },
    )
  })
})
