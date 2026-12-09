# Workflow tools

[← Documentation](README.md) · [Installation](getting-started.md) · [Permissions](guards.md)

These optional records help coordinate work. They do not replace a task board,
execute agents or authenticate human intent from command text. References to
artifacts, people, models or Goals remain opaque caller metadata — recorded
commands and checks are descriptive and **never executed**, not automatic reads,
invocations, evidence ingestion or permissions.

| Feature | Entry points | Purpose |
| --- | --- | --- |
| Goals | `/mh-goal`, `mh_get_goal`, `mh_create_goal`, `mh_update_goal`, `mh_clear_goal` | Explicit mission, criteria, evidence and blockers |

For lightweight branch-local steps and editable pre-handoff staging, use
[`/mh-todos` and `/mh-queue`](utilities.md#session-steps) in native utilities.
Those records use native session branch journals, not the canonical profile
workflow store below. They do not execute workers or replace task-board/human
acceptance. The shared storage/primary-session rules in this guide apply to
Goals, not those session-local utilities.

## On-demand workflow inspector

`/mh` opens a bounded control-center picker in the primary interactive TUI session, or prints a compact multi-surface digest notice (and `/mh <name>` per-surface summaries) in interactive RPC clients such as T3 Code (`hasUI`). Session
steps, staging, usage, appearance, RTK, maintained memory and Goal entries delegate their existing
owner handlers and interactive submenus (with `← Back` navigation and scope labels). Goal, RTK and maintained-memory
entries use the **same existing feature command owner** for status and owner-authorized controls;
steps/staging open their existing picker and appearance opens its existing settings. The feature owner still
performs its own authorization/read path; the hub does not read state files,
execute tools, send slash strings to the model or maintain a second database.
Missing entries mean unavailable navigation, not empty or completed workflows.
Closing or selecting the picker creates nothing and does not accept human gates.
Callbacks are bound to exact session-manager/session/cwd ownership and checked
again after asynchronous selection. Before-navigation events invalidate pending
pickers, not future navigation if another extension cancels the transition.
Actual replacement rebinds surfaces; shutdown permanently retires old factories.

Tool activity uses one compact identity row: feature, then `requested` before
execution, followed by action/operation and a bounded subject when supplied. The
call marker stays neutral because Pi's HTML exporter replays completed calls through
a partial call context; partial/result truth therefore belongs to the result row.
A semantic neutral `●` call marker and subordinate `⎿` result prefix/indent provide
native terminal hierarchy, not success signals. At narrow widths framing and padding
are omitted to prioritize state and the non-acceptance disclaimer. The subordinate result does not repeat
the feature label. Its state is `Partial · pending`, `Error`, or neutral
`Returned · not acceptance`; partial errors retain both facts. An ordinary return
is not green workflow success, worker completion or human acceptance.

Collapsed results have a state row and at most one summary or fallback-text row
(plus a bounded diff or content preview for successful memory edits).
Structured errors/reasons and nonzero blockers/issues/conflicts take priority over
state, revision, next action and optional identifiers/counts, independent of field
order. Nested paths remain internal ordering keys; visible facts use leaf labels
such as `stage`, `rev`, `current rev` and `base rev`, with identical visible facts
deduplicated. Long hex revisions are abbreviated only in this collapsed summary. Native
expansion exposes all captured text (with honest non-text placeholders) and exact
serialized details under compact Output/Details labels, retaining the same truthful
state. Display text is sanitized and width-bounded without changing tool execution
or stored raw results.
Public TUI geometry loads at session lifecycle; until available the renderer uses
a width-safe placeholder. No footer/header colors, persistent feature rows,
provider/auth lookup or appearance Save behavior are changed. Appearance Save
must never persist workflow, policy or memory state.

A single shared, at-most-two-row attention widget appears for meaningful structured
blocker, stale, setup or unavailable observations returned by an existing owner
operation. It labels the value as **observed status**, links to that feature's exact
status command and explicitly identifies the row as informational rather than a
permission gate. It is not a live state monitor, worker signal or acceptance record.
It does not poll, perform additional reads, parse command prose, or persist another
workflow store. Plain
text responses and thrown exceptions are not converted into invented metadata.
A healthy/empty observation clears only that feature's own displayed attention.
In interactive RPC (`hasUI`) such as T3 Code, the same bounded observation publishes a single-line `mahiro-attention` status entry without importing terminal geometry or calling `setWidget`.
Active primary `Goal` state likewise mirrors onto the `mahiro-goal` RPC status line (with human-readable `/mh-goal summary`, while `/mh-goal status` retains JSON).
The next agent run, navigation and shutdown expire the projection; generation,
manager/session/cwd and observation ordering prevent stale callbacks from
replacing or clearing a newer owner's projection. Task and staging widgets
retain their own existing bounded owners.

Integration owners can use `registerWorkflowSurface(pi, { id, label, open })` from
`lib/workflow-hub.ts`; `open` must delegate an existing owner-authorized handler.
The returned disposer permanently retires that registration. The public command
API exposes discovery metadata, not a command invoker, so this explicit callback
registration is deliberate. Tools can spread `workflowRenderers(name)` from
`lib/workflow-ui.ts` and register `registerWorkflowPresentation(pi)` for lazy
geometry initialization. These are presentation APIs, not execution wrappers.

## Shared authority and storage

Read the current native-session record before mutation. Updates use fresh
internal read tickets and expected revisions; arguments cannot fabricate a human
actor or override canonical identity. Authorized empty reads create nothing.
Creation requires explicit human direction, not merely loading a skill or resource.

Explicit profile installation provisions the named tools and their canonical
feature-data namespaces. No per-repository configuration is required. The
independently bootstrapped feature kernel checks current registered tool identity,
SessionManager/header/generation and ordinary public PSS decisions. Wildcard and
yolo allows apply according to PSS precedence; exact DATA winning-surface
attestation is not an additional requirement for these workflow tools. Explicit
tool and applicable path restrictions remain in force. Memory and UI preferences
have separate authority contracts; see [guards](guards.md#feature-authority-and-failures).

State lives beneath the private profile, never a caller-selected path:

```text
<profile>/workflow/goals/<sha256(canonical-project-UTF8)>/{state.json,state.lock}
```

Each feature has its own closed native v1 envelope, revision/sequence and session
ownership. Optional retained legacy config under `<profile>/extensions/<feature>/`
is validated freshness metadata, not a required project whitelist. Profile binding
uses `PI_CODING_AGENT_DIR`, otherwise `~/.pi/agent`. Canonical profile, source,
project and protected storage must respect separation checks; aliases reject.

Primary unparented native sessions are supported. Known children are excluded;
parent-linked human forks conservatively reject too. Branch/tree navigation does
not rewind canonical state. New sessions do not auto-attach an existing record.
Lifecycle/navigation changes invalidate retained mutation and UI tickets.

Transactions use owned private 0700 directories and single-link 0600 regular files,
bounded queues, exclusive never-stolen locks, whole-state CAS, validated temporaries,
fsync and atomic rename. Sequences survive clear/recreate to prevent ABA.
Cleanup removes only owned identities. These are cooperative local checks, not
hostile same-user/extension isolation or network-filesystem guarantees. A failure
after rename may leave published bytes with unconfirmed durability. Do not force
unlock or overwrite newer state; recovery requires reviewed owner work.

## Goals

Use `/mh-goal <objective>` to create a new mission and start work in the same
session. For example, `/mh-goal Fix the flaky parser test and verify it with the
focused suite`. Confirm the full objective in the existing UI dialog. After the
Goal is saved, a primary session that stayed idle through confirmation requests
one native agent turn to start the first authorized action. It needs a selected
model and no pending messages. If work was already running or a run started
during confirmation, the command saves the Goal without requesting a kickoff;
send a normal message when ready to work on it.

Use `/mh-goal help` for command syntax and `/mh-goal-status` for a read-only alias.
Status, management commands (including resume), and model-tool creation do not
start agent turns. The kickoff does not add scope, permission, retries or a
continuation loop.

- `mh_get_goal` reads this session's canonical Goal and establishes a ticket.
- `mh_create_goal` creates an explicitly requested mission. `replace: true`
  requires the current revision, preserves Goal ID/history and resets plan/blockers.
- `mh_update_goal` updates phase/next action, plan, rules, evidence and blockers,
  or performs audited completion. Explicit revision/movement needs human direction.
- `mh_clear_goal` destructively removes the current or exact selected same-project
  Goal only after public UI confirmation of its actual ID/revision.

Agent criteria require concrete evidence before claiming. Agents cannot verify
human criteria. Completion requires no open blockers, every required human
criterion verified and every required agent criterion claimed **with evidence**.
Optional criteria, plan completion and rules are not extra completion gates.
Ordinary edits of completed Goals reject; explicit revision can reopen them.
Pause stops the active clock; resume refuses open blockers or blocked criteria.
Duration is host-clock accumulation, not provider usage or execution proof.

`move_goal` preserves ID/history and moves only within the same profile/project
to an empty native session. There is no cross-project move or automatic import.
An explicit invalid/missing Goal ID never falls back to the current one.

Every `/mh-goal` command mutation, including creation, verification and force
completion, requires public UI confirmation. Ordinary model plan/evidence/phase
updates and eligible audited completion do not acquire a universal new UI gate.
Create/revise/move guidance is not mechanical requester authentication.
No UI, decline or a changed target after confirmation means no write.

An authorized active primary Goal contributes a bounded reminder to the request.
Only the fresh, matching create-command kickoff adds a run-local instruction to
start. On that run, Goal also appends the guidance to any earlier flat system
prompt, preserving its content. The visible kickoff marker is a native custom
message, not a user message;
reading it later does not re-arm the kickoff. Neither the reminder nor the kickoff
rewrites Core, grants permission, or verifies completion.

Optional `pnpm goal:preview --project /canonical/project --agent-dir /private/profile`
prints legacy configuration and capability names only; it has no apply option.
Source: [registration](../extensions/mahiro-goal.ts), [model](../lib/goal/model.ts)
and [runtime](../lib/goal/runtime.ts).

Offline source/SDK/Faux tests validate only their exercised contracts. They do
not prove live installation, provider behavior, rendered workflow quality or
human product acceptance.
