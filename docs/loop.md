# `/mh-loop` trial

`/mh-loop` runs the checks you choose after Pi finishes an iteration. If a check
fails and budget remains, Pi puts the check report in the conversation and
continues the same objective. Only a complete passing check run reports
`verified_pass`; a model's claim that it finished is not verification.

## Opt in

This extension is not in the default manifest or installer. Load it explicitly
in a primary Pi session with the Mahiro package and its Pi Permission System
(PSS) dependency already configured:

```sh
pi -e ./extensions/mahiro-loop.ts
```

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

## Offline validation

With the worktree's reviewed public dependencies installed, run:

```sh
node --test --test-reporter=spec test/loop-core.test.ts
node --test --test-reporter=spec lib/guards/test/loop-offline-test.mjs
```

The offline SDK fixture uses disposable profiles and deterministic Faux
inference. It does not validate an installed profile, a rendered TUI, or a live
provider.
