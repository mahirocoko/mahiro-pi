# Project skill learning

[← Documentation](README.md) · [Agents and skills](agents.md) · [Permissions](guards.md)

Project skill learning starts off. It stores Markdown-only procedures per
eligible Git repository and its linked worktrees. Explicit `automatic` mode can
publish narrowly scoped inspection and checking procedures without a native
verifier. Manual and higher-impact changes use exact native review. T3 Main can
request and collect its tracked review through `mh_skill_learning` without
reactivating native delegation tools. Learning is separate from maintained
memory (`~/.pi/agent/memory`) and authored skills; it adds no mailbox or child tool.

## Enable profile-wide or per project

From an installed checkout, you can turn skill learning on **across the whole profile** (every trusted Git
repository and its linked worktrees automatically participate while keeping an
isolated per-repository catalog created lazily on the first write) or enroll and
override individual repositories:

```sh
# Profile-wide defaults, isolated project catalogs
node scripts/cli/skill-learning.mjs profile /canonical/profile enable [--mode off|ask|verify-auto|automatic]
node scripts/cli/skill-learning.mjs profile /canonical/profile status
node scripts/cli/skill-learning.mjs profile /canonical/profile mode verify-auto
node scripts/cli/skill-learning.mjs profile /canonical/profile disable

# Per-project enrollment, override, or opt-out
node scripts/cli/skill-learning.mjs enable /canonical/profile /canonical/project [--mode off|ask|verify-auto|automatic]
node scripts/cli/skill-learning.mjs status /canonical/profile /canonical/project
node scripts/cli/skill-learning.mjs mode /canonical/profile /canonical/project automatic
```

Pass the exact main checkout root of each trusted Git repository when explicitly
enrolling or opting out (`scope.json` v2 stores profile `defaults` alongside up
to 32 explicit project records; existing v1 `scope.json` files are read
seamlessly and keep using the top-level catalog, while newly added or
profile-inherited projects use isolated `projects/<hash>/` catalogs). Linked Git
worktrees of any enrolled or profile-inherited repository are resolved
automatically to their canonical main root. No per-project directory is created
at startup or during read-only inspection.

Open a Main session in a trusted repository (or one of its linked worktrees) and
run `mh_skill_learning` with `action: status`, or use `/mh-skills`:

- `/mh-skills [status|json]` — inspect active skills, scope source (`profile` vs
  `project`), profile defaults, capacity (`N/32`), learning mode, pending
  reviews/signals, and load telemetry.
- `/mh-skills signals` — inspect detected `correction`, `technique`, and
  `outdated_skill` hints queued from settled turns.
- `/mh-skills mode [off|ask|verify-auto|automatic]` — read or override this
  repository's learning mode (`ask` is default when omitted).
- `/mh-skills profile [on|off|ask|verify-auto|automatic]` — read or update the
  profile-wide defaults (`enabled` + default mode) directly from an authorized
  primary session.
- In interactive Pi TUI (`tui`) and RPC (`rpc` / T3 Code) sessions with `hasUI`,
  `mahiro-skills` publishes a compact plain-text status label: `Skill · reviewing`
  whenever a verifier review is pending (including for a first skill), `Skill · <slug>`,
  `Skills · <N> active`, or `Skills · <N> hint(s)` (with trailing `· <N> hint(s)`
  suffixes) when signals or skills exist, and `Skills · on`, `Skills · auto`, or
  `Skills · off` when no review, active skill, or hint exists (omitted for
  unenrolled projects, subagent children, and non-UI runs).

Before relying on unattended learning, check the existing PSS policy for the
project:

- Main needs an effective `allow` for `mh_skill_learning` and directional access
  to `preferences/agent-skill-learning` (read for the scope, and applicable read
  or read/write for the catalog, revisions, locks, telemetry, dismissed signals,
  and staging files). The default profile installer does not add these grants.
- Exact review also needs the pinned, patched Subagents package, the exact
  `verifier` role and its configured model, and PSS admission for its dispatch
  and collection (`subagent`, `get_subagent_result`). Implementer-backed reviews
  also require the exact `implementer` route. The low-risk automatic lane does
  not require these roles, tools, rights, or the native service.
- Recipients need `skill`, `read`, and directional read access to selected
  revisions in the profile outside the project. Discovery does not require
  write access.

An unresolved path approval or explicit denial blocks unattended learning or
discovery. Enabling skill learning does not edit permissions; do not add a
blanket allow to make a trial pass.

## Operations and verification gates

Up to **32 active skills** (and 256 historical changes) are supported per enrolled
project, with up to **4,800** Markdown body characters per skill. Online proposals
must pass bounded plain-Markdown safety filters (no secrets, URLs, home/absolute
paths, executable code fences, or authority directives). These manual routes
require an **independent exact-role native `verifier` review** before `publish`:

1. **Specialist result (`review`)**: After collecting an exact-role `implementer`
   report via `get_subagent_result`, Main submits a candidate for `create`,
   `update`, or `extend`, optionally choosing target `roles` (defaulting to
   `implementer`, `verifier`, or preserving active roles on revision).
2. **Main creation (`review_main_create`)**: Main proposes a new skill with a
   short repository-checkable `rationale`, optional `roles` (defaults to `main`,
   `implementer`, `verifier`), and optional `signalId`. Only verifier approval
   publishes it.
3. **Main revision (`review_main_revision`)**: Main proposes an `update` or
   `extend` of an existing active skill (`description`, `instructions`,
   `rationale`, and optional `signalId`). Non-ASCII / shrink protection (`revisionKeepsSkill`, inspired by
   OpenBot) rejects accidental truncation (>25% loss on `update`, >5% on `extend`,
   or dropped non-ASCII characters such as Thai instructions) unless
   `allowShrink: true` is explicitly supplied. Automatic proposals cannot request
   this override or change the recipient roles of a revision.
4. **Staged split (`review_main_split`)**: Give the new `slug`, `sourceSlug`, exact
   active `sourceExpected`, `description`, `rationale`, and an exact excerpt
   (`instructions`, on whole-line boundaries) from the learned skill. Review
   and publish the extraction first. It inherits the source's active roles;
   publication rechecks both the source revision and its role set under the
   catalog lock and leaves the source active and unchanged. Then use a separate
   `review_main_revision` to remove the now duplicated steps from the source.
   Check that the extracted skill is active before proposing that second change.
   Immutable revisions remain available for rollback. This does not split authored skills.
5. **Deprecation (`review_deprecate`) and rollback (`review_rollback`)**: Unused
   or outdated skills can be retired from active prompt discovery via
   verifier-gated `review_deprecate` while keeping immutable revision files on
   disk; active skills can be rolled back to their preceding revision via
   verifier-gated `review_rollback`, while restoring a deprecated skill or
   performing offline rollback uses the operator CLI (`scripts/cli/skill-learning.mjs rollback`).

For a manual review, call `mh_skill_learning { action: "publish", reviewer: "…" }`
with the ID returned by the review. It collects only that exact, tracked native
verifier from the same session and project. A running review returns `reviewing`;
wait for completion rather than repeatedly calling `publish`. No verifier text
or arbitrary native result is returned through the skill tool. Existing
`get_subagent_result` collection still works in standalone Pi; the `review`
action that cites an implementer report continues to require that report's
native collection. Main proposals do not require an implementer report.

## Automatic learning

Choose `automatic` explicitly. Upgrading, enrolling with defaults, and existing
`verify-auto` settings do **not** select it. After an eligible, normally settled
primary run, Pi can make one bounded no-tool request to
`openai-codex/gpt-6.2-sol` at `medium` reasoning via its model registry. It does
not inherit Main's model or fall back to another model. The request (and any
subsequent native review) can consume model usage.

- **Evidence:** Main may use `record_evidence` after successful tool work or an
  explicit procedural correction. It supplies a short generalized `method` and
  observed `outcome`, and may paraphrase an actual `correction` in English or
  Thai (one note per run, up to 240 characters per field). This covers first-use
  techniques and work beyond the recognized local checks. Main's note is an
  attestation, not a second test. Recognized checks can also provide bounded
  operation and result categories without a note. Thin, routine or unsupported
  evidence should yield no proposal.
- **Privacy:** The reflection gets only the validated note, bounded check
  categories, correction/load indicators, and authorized learned-skill
  context. The extension does not copy raw prompts, assistant messages,
  transcript history, arbitrary output, tool arguments, other file contents,
  or maintained memory into the side call. Do not put such data in a note;
  note tool calls are visible in the originating Pi session. Only the accepted
  Markdown and ordinary catalog metadata are persisted in the catalog.
- **Without review:** A new, short plain inspection/check procedure, or a
  strictly append-only extension in the same form (unchanged description,
  previous steps and roles), can publish directly. The regular PSS path checks,
  primary-session and branch fences, catalog lock, and revision compare-and-swap
  still apply. Automatic proposals cannot pick new roles, replace retained
  history, bypass shrink limits, or add privileged or destructive instructions.
- **With review:** Other admissible proposals, including ambiguous or combined
  steps, in-place rewrites, and deprecation, still need an exact independent
  native `verifier` with the required permissions. T3 delegation does not substitute
  for it. Splits and rollbacks are explicit operations. Missing model/reviewer/authority,
  abort, stale catalog or invalid evidence leaves the catalog unchanged. An accepted
  change can become active without another Main turn.
- **Diagnostics:** `mh_skill_learning` with `action: "signals"` returns
  `lastAutomatic` (`null` before an eligible attempt), also shown by
  `/mh-skills signals`. `no-proposal` means the model explicitly returned JSON
  `null`; it is not `invalid-response`, `model-unavailable`, or `provider-error`.
  The status also distinguishes an ineligible catalog or proposal, interruption,
  staleness, and review pending, rejected, or failed. `publication-refused`
  includes catalog conflicts and write checks; `published` and `deprecated`
  report completed changes. The extension keeps just the latest status in memory
  for this session and project; changing branches or closing the session clears
  it. Normal Pi transcripts can retain tool replies, but the diagnostic adds no
  proposal, evidence text, reviewer identity, or error detail. In a TUI, use the
  slash command to inspect a running attempt without starting a new Main turn,
  which can make the reflection stale.

The semantic review, preference for revision, and retention guard follow
[OpenBot's skill review and writer at `8a75b9bd0`](https://github.com/nightly-labs/openbot/tree/8a75b9bd0/src/backend/agent).
As with Letta reflection, a reusable workflow is distinct from a fact or durable
preference. Existing maintained `procedures/` keep their owner and contents;
there is no migration or automatic comparison against private memory. If a
procedure already has a canonical owner, do not create a parallel learned copy.

## Discovery and use

Authorized Main and native specialists discover eligible skills by name and
description, then read the selected immutable revision when relevant. On the
next turn and in fresh sessions, prompt discovery drops superseded, deprecated,
or denied selections. `off` stops learning but preserves this discovery; disable
enrollment to suspend fresh discovery as well.

When T3 delegation is active, a local Pi implementation/review/test dispatch
with an explicit `pi` target can receive up to three task-matched summaries for
its corresponding role. Both Main and the intended role must have read access.
Only the slug and description are appended: no body, revision path, session
transcript or maintained memory, and no access grant. Other providers, explicit
cross-project or cross-environment targets and unrelated briefs do not receive
summaries. A T3 child may independently discover a revision only if its own
session is eligible for that content.

## Signal detection and usage telemetry

In `ask` and `verify-auto`, `lib/agent-skill-learning/` tracks bounded, redacted
tool steps (retaining failed steps alongside their immediate recovery successor)
and settled-turn outcomes:

- **Signal classes**:
  - `outdated_skill` — a loaded learned skill still encountered a non-transient
    same-tool/same-operation failure→recovery or a user correction.
  - `technique` — a non-transient failed step was followed by a distinct
    successful recovery step of the same tool and operation (matching normalized
    package-manager `run`/`exec`/`dlx` targets, `node` scripts/evals, `python`
    `-m`/scripts, `bash` scripts/`-c`, or `tsx` scripts with fixed arguments,
    failing closed on unknown flags, `python -c`, or absolute/redacted paths
    rather than switching to an unrelated command or tool).
  - `correction` — an English or Thai procedural correction in the user prompt
    followed by successful workspace actions.
  Routine read-only search/lookup misses (`rg`, `grep`, `git grep`, `read`,
  `find`, `ls`, etc.), compound lookup commands (`echo`/`printf` without
  non-null output redirects or command/process substitutions such as `$(...)`,
  `<(...)`, or `>(...)`), and diagnostic read-only follow-ups are filtered out of
  recovery detection so normal exploration does not produce false-positive hints.
- **Modes**:
  - `off` — no step capture, signal notifications, or turn hints.
  - `ask` — emits one concise notification on `agent_settled` and queues the
    suggestion under `/mh-skills signals` / `mh_skill_learning { action: "signals" }`.
  - `verify-auto` — queues the suggestion and injects a hidden contextual hint on
    the next `before_agent_start` prompting Main to review through the verifier
    or dismiss (`dismiss_signal`). Neither mode ever bypasses verifier review.
- **Dismissal deduplication & load telemetry**: Dismissed or published 16-hex
  signal fingerprints are persisted in `dismissed-signals.json`. Successful
  skill loads via `skill`, `read`, or read-only shell commands (`cat`, `head`,
  `sed`, etc., ignoring write flags and failed calls) are recorded best-effort
  into `telemetry.json` when write access is authorized (read-only children stay
  untouched without throwing) and displayed in `/mh-skills` and Memory Palace.

## View the active skill

Run `/mh-memory palace` from an enrolled project or worktree and open **Learned
Skills**. The tab shows each active skill's slug, description, eligible roles,
load count (when recorded), selected revision, and rendered Markdown instructions
as a read-only export snapshot. Re-export after a revision, deprecation,
rollback, or permission change. Existing HTML files are not recalled or erased.

## Operator recovery

```sh
node scripts/cli/skill-learning.mjs deprecate /canonical/profile /canonical/project slug exact-current-revision "Reason"
node scripts/cli/skill-learning.mjs rollback /canonical/profile /canonical/project slug exact-current-revision
node scripts/cli/skill-learning.mjs disable /canonical/profile /canonical/project
```

`deprecate` moves the active skill to deprecated metadata without deleting
revision bytes. `rollback` restores the preceding revision (or un-deprecates a
deprecated skill / clears an initial selection). `disable` suspends learning and
fresh discovery without deleting the catalog. Neither operation can unsend
content already read by a child.

## Verification

- `node --test test/agent-skill-learning.test.ts` covers the core v1 security
  boundaries (exact-role dispatch, steering/bypass resistance, Main exclusion on
  specialist-only skills, cross-project isolation, and `mh-skills` RPC/viewers),
  plus first-use automatic learning without a native service, Thai correction
  evidence, the exact side model and effort, T3 manual/risky review, staged
  splitting, next-session discovery, and revision rollback.
- `node --test test/agent-skill-learning-v2.test.ts` covers multi-project
  enrollment, linked Git worktrees, multi-skill capacity, shrink/non-ASCII guards,
  deprecation/rollback, `signals.ts` detection/redaction, `main` live prompt sync,
  telemetry recording, and CLI subcommands using the public Pi SDK and offline
  Faux transport.
