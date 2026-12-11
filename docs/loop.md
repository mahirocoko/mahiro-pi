# Bounded loops

`/mh-loop` runs the checks you choose after Pi finishes an iteration. If a check
fails and budget remains, Pi puts the check report in the conversation and
continues the same objective. Only a complete passing check run reports
`verified_pass`; a model's claim that it finished is not verification.

## Phase 1: opt into `/mh-loop`

This extension is not in the default manifest or installer. Load it explicitly
in a primary Pi session with the Mahiro package and its Pi Permission System
(PSS) dependency already configured:

```sh
pi -e ./extensions/mahiro-loop.ts
```

If you explicitly add the exact canonical path to `extensions/mahiro-loop.ts`
under `extensions` in your profile `settings.json`, `pnpm install:profile`
preserves that entry on upgrade without auto-enabling it (see
[Profile installation contract](bootstrap.md#what-is-preserved)).

Use a disposable profile for a first trial. The extension does not change the
profile, model, permission policy, or working directory. It cannot arm in a
child session. The existing [fast checks](fast.md) runner executes direct commands
without shell interpolation. Use commands you have reviewed and already
authorized for this workspace; a permitted executable can still have side effects.

PSS must resolve `mh_fast_run_checks` and every check's `bash` command to `allow`
both when arming and before any check starts. `ask`, `deny`, or an unavailable
permission service fails closed; the loop cannot open an approval dialog. Use
narrow command rules, not a blanket Bash allow. For example, merge the following
entries into the disposable profile's existing PSS `permission` map:

```json
{
  "mh_fast_run_checks": "allow",
  "bash": { "node --test test/loop-core.test.ts": "allow" }
}
```

PSS path rules and the fast runner's path, wrapper, and shell-syntax restrictions
still apply. A denied check does not trigger another model iteration.

## Arm, inspect, or stop

```text
/mh-loop --check "node --test test/loop-core.test.ts" -- Fix the failing loop-core tests.
/mh-loop --check "pnpm check:types" -c "pnpm check:docs" --max-iters 3
/mh-loop status
/mh-loop stop
/mh-loop help
```

With `-- <objective>`, the command starts that prompt immediately when Pi is
idle. Without an objective, it arms the next user prompt. In T3 Code, send the
command as a standalone RPC message without attachments or backticks. There is
one active loop per session; a second arm is refused while a loop is already
armed or while Pi is busy. `status`
shows the last result until the next normal prompt. `stop` disarms an unstarted
loop or prevents further loop iterations. During verification it also aborts the
check process group; it does not interrupt a still-streaming model response.
The footer shows `Loop armed`, `Loop <iteration>/<max>`, or the same progress
with `· verify` or `· settling`; it clears when the loop ends.

| Flag | Default | Range or behavior |
| --- | --- | --- |
| `--check`, `-c` | Required | 1–12 direct check commands |
| `--max-iters` | 5 | 1–20; includes the initial iteration |
| `--max-mins` | 15 | 1–120 minutes, starting at the first prompt |
| `--max-same-fail` | 2 | 1–5 consecutive matching failure signatures |
| `--timeout-sec` | 60 | 1–300 seconds per check, also bounded by remaining wall time |
| `--no-fail-fast` | Off | Run all checks instead of stopping the batch on failure |

A failure signature uses the name, outcome, exit code, and a bounded output
excerpt from each failed, timed-out, or errored check. Aborted and skipped
checks only contribute if none of those primary failures exist. Common
timestamp, duration, color, and temporary path noise is ignored. A different
diagnostic resets the consecutive-failure count. Continuation feedback is capped
at 6 KiB of UTF-8 text.

The model can call `mh_loop_stop` with `reason: human_gate`, `blocked`, or
`out_of_scope` and a short `summary` when the work needs a decision or cannot
continue as authorized. The loop then stops without running checks. This tool
cannot arm a loop, approve a permission request, or report a verified pass.

## Phase 1 limits

An iteration is a submission or loop-requested continuation through Pi's
settlement boundary, not an individual provider request. Pi can make native
requests for tools, retries, or other host work within an iteration. The wall
budget bounds verification and new loop continuations; it is not a provider
watchdog or a token cap. Once the budget expires, even a passing check result
cannot verify the loop. If another extension already owns the continuation,
the loop does not replace it. Pi owns the user input queue. If Pi drains input
queued while the model is streaming, `message_start` stops the loop before the
queued user turn runs. That turn receives no loop guidance and runs no loop
verification checks. The loop also checks for pending input at
`agent_before_settle`, before and after verification, and stops rather than
requesting another iteration.

This is an in-process loop, not a background worker or cross-session runner.
Reloading, switching, or shutting down retires the loop. Verification proposes
a terminal result in `agent_before_settle`; the loop writes its final checkpoint
in `agent_settled` so a native abort can override that result. If Pi starts a
queued follow-up instead, the loop finalizes the proposed result once that
follow-up begins a non-aborted, non-error assistant response (or in
`agent_settled` if startup aborts or errors before streaming). Continuation
boundary drafts return only `mahiro-loop-feedback`; audit checkpoints
(`mahiro-loop-state`) for a continued iteration are written in `context`
immediately before the continued request is sent, warning without blocking
continuation if checkpoint persistence fails. If Pi cannot persist continuation
feedback, fails request preparation before the continued response starts, or
settles before starting the next iteration, the loop settles as
`continuation_failed` rather than `verify_denied` or `provider_error`.
If `/mh-loop stop` arrives after continuation feedback is committed and before
the continued iteration begins streaming (including from the continuation audit
checkpoint event) with no queued user input, the loop aborts the pending
continuation before the provider request and settles at the completed iteration
as `user_stopped`. Because Pi owns the user input queue and never replays queued
user messages through `input` handlers a second time, `steer` queued before Pi
polls steering for the continued turn preempts iteration 2 directly and runs
without active loop guidance, while `followUp` (or a later-arriving `steer`)
queued after continuation feedback is already committed runs after Pi finishes
that committed turn. In both cases, when queued
input is visible in Pi's queue before the request (at `agent_start` or
`context`), the loop settles at the completed iteration as `user_stopped`, skips
the continuation audit checkpoint, omits active loop guidance from subsequent
requests, and runs no further checks; if an earlier async `input` handler delays
queuing until after the continued request has started streaming, the loop stops
when Pi delivers the queued message at `message_start` or before the next
settlement boundary. Persisted `mahiro-loop-feedback` entries frame check output
as diagnostic data only and add no continuation or `mh_loop_stop` instructions.
Neither feedback nor checkpoints can resume a loop. Active loop guidance is
injected ephemerally into each model request only while the loop is active.
Neither a queued follow-up nor an ordinary subsequent prompt receives active loop
guidance. Passing checks do not substitute for human review or acceptance.

## Phase 2: run outside a Pi session

`pnpm loop:run` is an explicit CLI, not a default extension or background service.
It starts a fresh Pi RPC writer for each iteration, runs the host checks, then
launches a separate read-only Pi RPC verifier if every check passed. The next
writer gets the same objective, current Git summary, and bounded failure feedback,
not the previous session. `verified_pass` requires passing checks and a valid
verifier `PASS` unless you explicitly use `--no-verifier`.

```sh
pnpm loop:run --check "node --test test/loop-core.test.ts" --dry-run -- Fix the failing loop-core tests.
pnpm loop:run --check "node --test test/loop-core.test.ts" -- Fix the failing loop-core tests.
pnpm loop:run --resume <run-id>
```

Use Node 22.19 or newer and a compatible `pi` executable. The runner launches
`pi` from `PATH` or the executable selected by `--pi-bin`, not the workspace SDK
pin. The [v0.24.0 live trial](releases/0.24.0.md#verification) used Pi **1.8.0**
for one successful iteration in a disposable repo; it did not cover Pi 1.9.1 or
live resume. Each new run requires at least one check and an objective after
`--`. The new-run limits in the Phase 1 table also apply here. Use `--help` for
the full flag list.

| Outer runner flag | Default and behavior |
| --- | --- |
| `--cwd <dir>` | Current directory; use the same workspace directory to resume |
| `--require-clean-git` / `--allow-dirty` | Require a clean Git worktree outside `.agent-state`; the opt-out also permits a non-Git workspace |
| `--verifier` / `--no-verifier` | Verifier on; the opt-out bases success on host checks alone |
| `--turn-timeout-sec <10..1800>` | 300 seconds per writer or verifier turn, capped by remaining wall time |
| `--model`, `--thinking` | Pi defaults; set both roles, or override with `--writer-model`, `--writer-thinking`, `--verifier-model`, or `--verifier-thinking` |
| `--pi-bin <bin>`, `--agent-dir <dir>` | `pi` and its normal profile lookup; use a trusted binary and profile |
| `--dry-run` | Inspect Git and validate checks or the resume checkpoint without creating a journal, locking, or starting checks or Pi |
| `--json` | One final JSON object on stdout; use `node scripts/cli/loop-run.mjs --json ...` to avoid pnpm's wrapper output |

Host checks are direct executable invocations, not shell commands or Phase 1
PSS-authorized tool calls. Review every command and run only in a trusted
workspace: checks can have side effects, and neither the writer nor the verifier
is in an OS sandbox. Writer permissions come from the selected Pi profile. An
interactive Pi dialog is cancelled and ends the turn instead of granting approval.
The writer can also stop with a fenced `mahiro-loop-block` JSON object containing
`reason` (`human_gate`, `blocked`, or `out_of_scope`) and a short `summary`.

The verifier has only Pi's `read`, `grep`, `find`, and `ls` tools, no saved session,
and no extensions, MCP, skills, or prompt templates. Its output must contain a
JSON verdict with a non-empty `summary` and specific `findings` on `FAIL`. A
reported `FAIL` with findings consumes the same retry budget as check failures.
Malformed output, an RPC error, timeout, or a detected mutation cannot pass.
The before/after fingerprint covers Git status, diffs, and visible untracked
file contents outside `.agent-state`. The non-Git fallback also skips `.git` and
`node_modules`. These snapshots do not prove that ignored Git files or external
paths were untouched, or that changes were not made and reverted between samples.

The workspace lock and run journals live under `.agent-state/runtime/loops/`.
Each run keeps `state.json`, bounded `iterations/iter-XX.json` reports, and writer
sessions in `sessions/`. Treat them as private; session logs can include workspace
content. The runner does not delete journals or roll back writer changes. A live
or malformed lock is refused. Only `--resume <run-id>` can take over that run's
valid dead-owner lock. Resume keeps the original objective, checks, Git policy,
iteration, and feedback, and grants a fresh wall-time budget. It rejects a passed
or exhausted run. Clean Git preflight applies when starting a new run; resuming a
clean-Git run verifies the same Git repository root and `HEAD` baseline while
allowing worktree edits left by earlier iterations of that run.
A resumed iteration starts a new writer, not a replay of earlier RPC input.
Repeat `--pi-bin` if you used a custom executable. A dead PID is not proof
that its writer has exited after a forced kill; confirm earlier work is no
longer running before reclaiming the lock.

Exit codes: `0` for `verified_pass`, help, or a successful dry run; `1` when a
started loop stops without a pass; `2` for argument or preflight errors. `SIGINT`
and `SIGTERM` cancel active work and release the owned lock after process cleanup.
A passing result does not replace human acceptance.

## Offline validation

With the worktree's reviewed public dependencies installed, run:

```sh
node --test --test-reporter=spec test/loop-core.test.ts test/loop-runner.test.ts
node --test --test-reporter=spec lib/guards/test/loop-offline-test.mjs
```

The outer-runner tests use a local fake Pi RPC child in temporary workspaces.
The offline SDK fixture uses disposable profiles and deterministic Faux
inference. It does not validate an installed profile, a rendered TUI, or a live
provider.
