# Project skill learning

[← Documentation](README.md) · [Agents and skills](agents.md) · [Permissions](guards.md)

Project skill learning starts off. It stores verified Markdown-only procedures
per enrolled Git repository (and its linked Git worktrees) using Pi's existing
`subagent` and `get_subagent_result` routes. It remains separate from maintained
memory (`~/.pi/agent/memory`), adds no mailbox, and installs no tools in
children.

## Enable profile-wide or per project

From an installed checkout with the pinned, patched Subagents dependency, you
can turn skill learning on **across the whole profile** (every trusted Git
repository and its linked worktrees automatically participate while keeping an
isolated per-repository catalog created lazily on the first write) or enroll and
override individual repositories:

```sh
# Profile-wide defaults (Option A: profile enable + mode, per-project skill catalogs)
node scripts/cli/skill-learning.mjs profile /canonical/profile enable [--mode off|ask|verify-auto]
node scripts/cli/skill-learning.mjs profile /canonical/profile status
node scripts/cli/skill-learning.mjs profile /canonical/profile mode verify-auto
node scripts/cli/skill-learning.mjs profile /canonical/profile disable

# Per-project enrollment, override, or opt-out
node scripts/cli/skill-learning.mjs enable /canonical/profile /canonical/project [--mode off|ask|verify-auto]
node scripts/cli/skill-learning.mjs status /canonical/profile /canonical/project
node scripts/cli/skill-learning.mjs mode /canonical/profile /canonical/project verify-auto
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
- `/mh-skills mode [off|ask|verify-auto]` — read or override this repository's
  learning mode (`ask` is default when omitted).
- `/mh-skills profile [on|off|ask|verify-auto]` — read or update the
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

- Main needs an effective `allow` for `mh_skill_learning`, native dispatch and
  collection, and directional read/write access for `preferences/agent-skill-learning`
  (the scope record, catalog, revisions, locks, telemetry, dismissed signals, and
  sibling staging files). The default profile installer does not add these
  grants. A missing or non-allowed tool does not advertise learning.
- Existing `implementer` and `verifier` roles need their exact configured models.
  Recipients (`implementer`, `verifier`, and optionally `main`) need `skill` and
  `read` access for selected revisions, including the directional rules for the
  profile path outside the project. They do not need write access to that store.

An unresolved path approval or explicit denial blocks unattended learning or
discovery. Enabling skill learning does not edit permissions; do not add a
blanket allow to make a trial pass.

## Operations and verification gates

Up to **32 active skills** (and 256 historical changes) are supported per enrolled
project, with up to **4,800** Markdown body characters per skill. Every mutation
must pass bounded plain-Markdown safety filters (no secrets, URLs, home/absolute
paths, executable code fences, or authority directives) and an **independent
exact-role native `verifier` review** before `publish` can activate it:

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
   `allowShrink: true` is explicitly supplied.
4. **Live prompt synchronization**: Active skills that include `main` are
   attached to Main's system prompt via `before_agent_start` on the next turn
   without requiring a session restart; superseded, deprecated, or revoked
   revisions are pruned automatically from both Main and specialist prompts.
5. **Deprecation (`review_deprecate`) and rollback (`review_rollback`)**: Unused
   or outdated skills can be retired from active prompt discovery via
   verifier-gated `review_deprecate` while keeping immutable revision files on
   disk; active skills can be rolled back to their preceding revision via
   verifier-gated `review_rollback`, while restoring a deprecated skill or
   performing offline rollback uses the operator CLI (`scripts/cli/skill-learning.mjs rollback`).

## Signal detection and usage telemetry

During enrolled primary turns (`mode !== 'off'`), `lib/agent-skill-learning/`
tracks bounded, redacted tool steps (retaining failed steps alongside their
immediate recovery successor) and settled-turn outcomes:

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

Note: Unifying `skills/` directly into Git-backed MemFS (`reflection` / `skills/`)
remains a separate future alignment step and does not alter live ABI2
`~/.pi/agent/memory`.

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
  specialist-only skills, cross-project isolation, and `mh-skills` RPC/viewers).
- `node --test test/agent-skill-learning-v2.test.ts` covers multi-project
  enrollment, linked Git worktrees, multi-skill capacity, shrink/non-ASCII guards,
  deprecation/rollback, `signals.ts` detection/redaction, `main` live prompt sync,
  telemetry recording, and CLI subcommands using the public Pi SDK and offline
  Faux transport.
