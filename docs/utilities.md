# Native utilities

[← Documentation](README.md)

## Persistence advisory for GPT-6.1+ models

The existing bootstrap registers one shared persistence advisory for ordinary
primary user runs on GPT-6.1+ models (major `> 6`, or major `6` with minor `>= 1`,
including `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6.2-sol`, `gpt-6.2-astra`,
preview/fast/healthcare variants, and prefixed gateway forms such as
`openai/gpt-6.2-sol` or `global.openai.gpt-6.2-astra`). Pre-6.1 GPT models
(`gpt-5.6-sol`, `gpt-6`, `gpt-6-sol`, `gpt-6-astra`, `gpt-6-luna`, `gpt-6.0-*`),
`gpt-oss-*`, non-GPT models, custom-message runs, child/fork/worker contexts,
forced opaque prompts, and unavailable kernel identity skip it. No model or
profile is changed. The existing native boolean flag
`--mahiro-persistence-disable` disables the advisory, and
`--mahiro-persistence-models` (or `MAHIRO_PI_PERSISTENCE_MODELS`) overrides
default GPT-6.1+ matching with exact comma-separated `provider/model` or `model`
IDs. Source availability does not activate it in an already-running session until
reloaded or a new session starts.

The advisory distinguishes intermediate checkpoints from completion, asks for
already-authorized investigation/implementation/verification rather than repeated
promises or permission questions. It asks the model to assess actual actions and
evidence, investigate uncertainty safely within scope rather than invent a blocker
or approval gate, and treat explicit human risk/tradeoff acceptance (such as
downtime or skipping further rehearsals) as the binding risk boundary so
agent-created temporary holds, guards, or scripts are cleared or updated when
needed rather than blocking execution. Once the cause and authorized action are
clear, it steers toward direct execution rather than extra rehearsals or
status-only handoffs, and toward fixing clear, safe, in-scope root causes on
defect reports inside an active scope without a read-only limit, while preserving
questions, explicit read-only/plan/no-edit limits, actual blockers, safety
boundaries, and required approvals. Uncertainty is not permission to bypass a
boundary. For a local behavior fix it says to match the existing owner's shape:
do not add a new invariant, identity gate, or test matrix unless a current
contract or a failing check requires it. If that new rule would block the change
or contradict a repository rule, drop that new rule. Use one focused check for
the behavior that changed. Do not copy a fence into a neighboring path, such as a
render path, to prove caution. Protected repository fences stay in force. Start
from the behavior that already works and the real case it must support. Drop a new
check that rejects a normal lifecycle, such as a restored session or a replaced
process. A passing fixture that only matches a new assumption does not prove that
case. Do not repeat whole-collection work on every render row, or treat a load
check, a unit test, or an expectation as a live render. Before handoff, name the
visible behavior that is still unverified. Do not drop a requested user-facing
control because an internal label calls it a sub-feature. Reporting focuses on the
outcome, work done and decision-relevant limitations or risks, including partial
completion, blockers, important boundaries and actual side effects. Unrelated
non-actions need not be listed unless asked for or needed for understanding. It
grants no extra scope, Goal, commit, publish, installation or automatic
continuation. It does not execute tools, inspect responses, enqueue follow-ups or
retry runs.

Owner: `lib/persistence-advisory.ts`, registered by the existing
`lib/guards/bootstrap.ts` entry without changing manifest order. It mutates only
`systemPromptOptions.sections.mahiro_persistence_advisory` through the public
`before_agent_start` hook. It runs before maintained-memory and session-step
prompt replacements so their normal primary composition retains the rendered
section. An already-forced opaque prompt is deliberately not rewritten; a later
owner that discards the full prompt can omit the advisory. Model selection is
checked afresh at each run start, not on a mid-run physical/virtual route change.

Focused public SDK/Faux fixtures verify default GPT-6.1+ matching and exclusions,
model switches, explicit overrides, disable/reload, section preservation, a
memory-style prompt replacement followed by the real session-step owner, and no
forced continuation after a partial response. Memory composition here is a fixture
of its public hook pattern, not live private-memory or provider acceptance. Prompt
wording assertions do not prove live model compliance, and no follow-up reduction,
latency/cost benefit, or behavioral resolution is claimed.

## Realign

`/realign [focus]` asks the assistant to reorient around current repository rules
and evidence. The optional focus narrows that guidance. It uses native generated
custom guidance, not a forged human message, and does not edit memory, create a
Goal, change policy or authorize a commit.

Native busy delivery and conservative input/child skips retain their own
boundaries. Disable this resource's realign behavior with the native boolean flag
`--mahiro-realign-disable`.

## Run-start clock metadata

Host-local time/timezone metadata may accompany the start of an eligible native
run, separately from the original user's text and attachments. It is the
**run-start clock**, not keypress/receipt time, authenticated human identity,
instructional evidence or permission.

Disable it with `--mahiro-user-timestamps-disable`. No new global
configuration is created. Realign and clock metadata do not execute tools
or overwrite the user input.

## Copy code

`/mh-copy-code` lists assistant text on the current session branch and copies
one choice: the full response, or a single fenced code block. Closed and
unclosed fences are both listed. A response with no fence is still offered in
full. The list is built when the picker opens, including after branch
navigation.

The name is separate from native `/copy`. If the live command registry does not
contain exactly one extension command named `mh-copy-code`, nothing is copied.

In the interactive TUI, confirming a row copies that text through the public
clipboard API. Cancelling copies nothing. Outside the TUI, the command reports
only how many responses and code blocks are on the branch and does not touch
the clipboard. The copied text is not written to the editor, a log, or another
sink. The native editor, Shift+Enter newline, and image paste stay in place.
This command does not edit or steer the native queue. Syntax highlighting is
not applied.

Owners: `extensions/mahiro-native-utilities.ts`, `lib/native-utilities.ts` and
`lib/copy-code.ts`.

## Session steps

`/mh-todos` is the only public command for branch-local lightweight tracking
through the existing native utilities feature. The internal journal remains
`mahiro-session-tasks-v1`; this naming change does not create another task runtime.
The `/mh` hub labels this surface **Todos**. It is not a task-board replacement,
worker scheduler, RPC service, Goal or acceptance record. Loading creates no steps or configuration.
No separate upstream task package or executor is installed.

The assistant can naturally choose tracking for useful multi-step work without
being asked to name commands: investigate/fix/test a bug, implement across files
and verify, or compare alternatives and deliver a change. It should list/reuse
relevant steps before creating more. Casual chat, explanations, quick lookups and
single-step edits do not need tasks. Actual user instructions not to track win;
this guidance does not expand authorized scope or create a Goal.

A bounded generated advisory is appended to the **current run's** system prompt
before an ordinary primary user run, even when the journal is empty. It preserves
the latest prompt (including maintained memory/persona) and is not human evidence,
a synthetic user message or a persisted transcript entry. It does not parse the
request, create/update steps, change reminder settings or execute work. Custom
message runs and known child/worker contexts skip this proactive guidance.
Explicit view `off` also disables this advisory and reminders, without deleting
steps or disabling explicit inspection.

Four namespaced model tools provide the same core operations:

| Tool | Arguments and result |
| --- | --- |
| `mh_task_create` | `subject`, optional `description`, `owner`, string/null `metadata`; returns a stable ID and revision |
| `mh_task_get` | `id`; returns current fields, `blockedBy`, reciprocal `blocks` and `open_blockers` |
| `mh_task_list` | `{}`; returns this branch's steps and view configuration |
| `mh_task_update` | `id`, latest `expected_revision`, optional fields, `blockedBy`, `status` or `delete: true` |

Read `mh_task_get` or `mh_task_list` before updating with the latest revision;
reread after a conflict. Mark in-progress when actually starting and completed
only after doing the scoped step and checking its result; record evidence or
remaining limitations in the description. Status is `pending`, `in_progress` or `completed`; setting
pending/in-progress reopens a completed step. Metadata null removes that key.
Dependencies must reference existing other steps; cycles reject. Starting despite
open blockers returns a warning, not a refusal or worker launch. Deletion,
completed-step clearing and expiration remove affected dependency edges and bump
surviving affected revisions. A completed step is only a session-step claim,
never model execution success, task-board completion or human acceptance.

In TUI mode, the command opens a quiet rectangular card with an inset
`● Todos (done/total)` heading. Stable groups show completed steps first (muted
and struck through), then in-progress, then pending; initial selection is the
first unfinished step. One blank row separates visible completed and unfinished
groups. The bounded tree list shows inline active detail, explicit blocker cues
and overflow counts. `↑↓` moves, Enter manages, Esc closes; `c` creates,
`v`/`r`/`m` opens view/retention/reminder settings and `x` clears completed steps.
Thai/CJK/emoji labels and narrow terminals use public width-aware TUI helpers.
The low-priority footer names branch-local ownership, the tsk/acceptance boundary
and each available keyboard destination; clear-completed appears only when applicable.
Reload/resume reconstructs the existing active-branch journal without stronger durability
promises or changes to retention. Bare `/mh-todos` retains the native selector
flow in RPC and other non-TUI contexts. In RPC clients that display Pi extension
statuses, the composer can show `Todos done/total · active title` (or a pending
count when no step is in progress). The line follows the active branch and is
hidden when view is `off` or no steps are open.

Send `/mh-todos status` as a standalone command for a read-only native notice:
branch totals by status, up to 12 step titles with their statuses and open
dependency counts, and a count of any remaining steps. The notice works even
with view `off`, omits descriptions and metadata, and does not start a model run.

Dependency editing uses a toggle list with complete IDs so similarly titled steps remain
distinguishable. The command supports create, title/description edits,
dependencies, status/reopen, delete, clear completed and session-local settings:

- **View:** default `quiet` (up to three open steps), `compact` (up to five) or
  `off`. The frameless read-only widget above the editor uses compact one-column
  side padding and shares the dialog's progress and status markers: it previews
  up to two completed steps before open steps and names any hidden overflow. Use
  `/mh-todos` to manage them; widget rows do not take keyboard focus. A
  completed-only batch hides the widget rather than leaving permanent clutter;
  full completed records remain in the picker and `mh_task_list`/`mh_task_get`,
  and can be reopened.
- **Retention:** default `never`. Optional `four-turns` expires a completed step
  at its fourth subsequent native `turn_start`, including the final assistant
  turn following a tool call. Explicit creation after a fully settled completed
  batch also clears that batch in this mode; within-run creation preserves it.
- **Reminders:** default off. When enabled, one transient request-only reminder
  follows a gap of two native turns for in-progress steps or four for pending-only
  steps. A tracking-tool call resets the gap. Titles are bounded untrusted data,
  not instructions. Reminders do not rewrite Core or persist as user messages.

## Editable staging queue

`/mh-queue` manages **extension-owned staging**, not atomic editing of Pi's
already-native queued messages. Capture defaults **off**. No automatic capture,
handoff, resend, native queue inspection or execution is enabled on load.

- Use **Stage text** for an isolated modal editor: Ctrl+S saves, Esc cancels.
  The underlying native draft, caret and attachments are never read or replaced.
- `/mh-queue capture off|steer|followUp` explicitly controls capture of future
  **busy interactive** submissions. Idle input, slash commands, RPC and extension
  submissions remain native. Captured text/images are recorded in the staging
  journal before the input is consumed; a failed append leaves the original native path.
- Select a staged row to edit text, explicitly remove images, move/change lane,
  hand off once or discard. Text editing retains images; it never repeats their
  base64 in unrelated edits or task operations. New rows append at the tail;
  movement explicitly selects a 1-based position across staged rows. Each lane's
  unattempted rows hand off in displayed FIFO order; move a row first to change
  that order. Native lane scheduling/steering priority remains Pi-owned.
- **Hand off once** requires confirmation and records a stable attempt ID before
  calling public `sendMessage`. The row locks against editing/retry immediately.
  The void return and aggregate native pending state are **not acknowledgements**.
- **Unconfirmed** means retained intent without a matching native branch entry.
  **Recorded** means an observed native custom-message entry with this exact row
  and attempt ID. Neither means model receipt, completion, execution or acceptance.
  Unrelated pending messages cannot acknowledge a staged row. Duplicate matching
  observations are idempotent. Recorded rows leave the compact widget but remain
  available for receipt inspection/discard in the picker.
- Missing/delayed receipts stay retained and locked across reload/fork; no timeout
  deletes or resends them. There is deliberately no force-retry command. Discard
  of an attempted row does not cancel native work; manually recreating/resending
  it can duplicate delivery. Native Esc and native queue commands retain ownership
  of already-native pending work, which this feature cannot edit or cancel.

### Storage, lifecycle and limits

Both features use public session custom-entry **operation journals**, replayed
from the current branch. Reload/resume rehydrates; native forks inherit only the
branch prefix at the fork point and then diverge independently. New sessions are
empty. In-memory sessions survive same-manager reload only, not process loss.
Normal native session persistence is host-owned, not a separate filesystem
transaction/durability guarantee. Historical image payloads remain in the native
session history after removal/discard; those actions are not secure erasure.

All writes revalidate current manager/generation and journal revision after
asynchronous UI boundaries. A stale modal or failed append rejects without
rewriting a newer row. No automatic repair overwrites malformed journals. The
journals stop at 10,000 operations each; start a new session at capacity. Steps
are bounded to 64, with 32 dependencies, 16 metadata keys, 500-character subjects
and 8,000-character descriptions. Staging retains at most 32 rows, 32,000 text
characters and eight images/row: roughly 2 MiB decoded images/row, 16 MiB live
and 32 MiB cumulative staged image history per branch (base64 limits apply).

Configuration stays in this native session branch, not `/mh-ui`, own-UI
preferences or global profile state. Explicit profile installation adds the four
named tracking-tool grants; loading source provisions no permissions. Model
calls remain under normal native permission enforcement. The interactive pickers
require UI and text modals require native TUI mode; headless loading never takes
over the composer. Widgets are above-editor, muted and width-bounded; they do
not change the authored header, footer, colors or native usage cells.

Owners: `lib/session-work/{journal,task-model,tasks,queue-model,queue,view}.ts`,
registered only through `lib/native-utilities.ts`. Source/model and real public
SDK/Faux fixtures cover exercised lifecycle and correlation behavior; scripted
public UI is not actual native terminal, provider or human visual acceptance.

## Code Map

`mh_code_map` returns bounded repository-navigation guidance from caller-supplied
metadata. It does not search files, build an index, infer an outline or verify
source. It has no slash command.

```json
{"intent":"exact","query":"createWebActivityPublisher","path_hints":["lib/worker-activity-web.ts"]}
```

Intents are `semantic`, `exact` and `outline`. Guidance points to a subsequent
real search or bounded read. Path/language hints, navigation entries, optional
large-read guidance and Goal/Evidence references remain metadata, not proof a
file exists, permission to read it or evidence attachment. Formatting is bounded
to 3000 characters; registration/formatting do not scan workspace source.

Execution requires an existing public PSS allow for `mh_code_map` and a healthy
canonical context. Ordinary wildcard and session-rule decisions apply under PSS
precedence; explicit tool restrictions remain in force. Explicit profile
installation provisions the named tool grant without granting file access.
Code Map does not perform the proposed source search.

Owner: [registration](../extensions/mahiro-code-map.ts) and
[guidance formatter](../lib/code-map.ts). Source availability does not prove
that the running profile loaded these controls.

## Profile YOLO control (`/mh-yolo`)

`/mh-yolo [on|off|status|help]` and scoped session overrides
(`/mh-yolo on|off own|forwarded|agent <name>`) provide a user-only command
wrapper over PSS 46.1.1's `/permission-system:auto-approve` command (with no
model-facing tool). Running `/mh-yolo on` or `/mh-yolo off` persists the profile
default atomically to `<agentDir>/preferences/yolo/state.json` (`0600`) and
applies it to the active session.

New primary TUI and interactive RPC sessions inspect that state file read-only
on startup (provisioning nothing when absent) and activate PSS session
`auto-approve` (`own` + `forwarded`) when enabled, surfacing PSS's
`auto-approve` status cell on T3 Code and TUI. Explicit `deny` rules,
`authorizerChain` links, Root guard secret-file rules and RTK's independent
recorded-allow requirement remain in force; subagent children and headless
sessions neither apply nor mutate the profile preference.

Owner: [yolo control](../lib/yolo-control.ts), registered through
[native utilities](../extensions/mahiro-native-utilities.ts).
