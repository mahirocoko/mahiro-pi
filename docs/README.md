# Documentation

[← Mahiro Pi](../README.md)

## Install and configure

- [Installation and upgrades](getting-started.md) — requirements, preview/apply,
  optional repo commit-skill selection, profile choice, CLI versus package upgrades,
  memory readiness and intentional fresh loading.
- [Profile installation contract](bootstrap.md) — exact grants, supported commit-skill exclusion,
  default-deny consent, optional BASIC read policy and reviewed advanced composition.
- [Guards and permissions](guards.md) — public PSS, effective Bash approval,
  final checks and the limits of file-access enforcement.

## Use the package

- [UI and theme](claude-ui.md) — header, tool rows, edit/write previews and appearance Save.
- [Status and notifications](status.md) — compact footer, `/mh-usage`, activity,
  supported cached quota boundaries and completion voice.
- [RTK](rtk.md) — off/on native execution, usage dashboard, explicit previews and permission boundaries.
- [Fast exploration and edits](fast.md) — immutable `SessionStart` workspace snapshot, bounded `mh_fast_outline`, `mh_fast_slices`, `mh_fast_apply_edits` and `mh_fast_run_checks` tools under PSS/secret guards and offline JSONL benchmark.
- [Memory and historical recall](agent-memory.md) — live ABI1/ABI2 maintained knowledge, discovery,
  editable starter, ordinary engine, readiness/policy limits, scoped writing,
  conflict recovery, bounded ABI2 metadata diagnostics/HTML handoff and separate quotation controls.
- [Letta maintained-memory roadmap](letta-parity-roadmap.md) — current direct-upstream
  direction: follow the latest Letta Code owner, keep only necessary Mahiro security/
  authority adaptations and use the smallest relevant regression. The R0–R8 pages are
  retained as dated implementation history, not active percentage or evidence gates:
  [R0](letta-parity-r0.md), [R1](letta-parity-r1.md),
  [R3](letta-parity-r3.md), [R4](letta-parity-r4.md), [R5](letta-parity-r5.md),
  [R6](letta-parity-r6.md), [R7](letta-parity-r7.md), [R8](letta-parity-r8.md).
- [Agents and skills](agents.md) — package-owned role registration and commit authorization.
- [Project skill learning](skill-learning.md) — opt-in automatic learning for narrow project procedures, exact review for higher-impact changes and staged splits, and discovery across Git worktrees.
- [Orchestrator trial](orchestrator.md) — optional per-session toggle and one guarded background writer.
- [Bounded loop trial](loop.md) — opt-in in-session continuation and a standalone runner with independent review.
- [Workflow tools](workflows.md) — [on-demand `/mh` inspector](workflows.md#on-demand-workflow-inspector),
  readable tool cards and [Goals](workflows.md#goals).
- [Utilities](utilities.md) — persistence advisory, [session steps](utilities.md#session-steps) (`/mh-todos`), `/mh` control center and `/mh-yolo`.
- [Herdr integrations](integrations.md) — optional worker counts and private Web observation.
- [Identity assets](identity-assets.md) — selected black-cat character mark, production poses,
  export manifest, usage constraints and legal boundary.

## Develop and release

- [Development and release](development.md) — [Pi CLI and SDK baseline](development.md#pi-cli-and-sdk-baseline),
  scoped checks, explicit heavy release tiers, disposable fixtures, whole-state budget and source artifacts.
- [v0.25.0 source release record](releases/0.25.0.md) — automatic project skill learning, T3 delegation, retained memory review and loop upgrade behavior.
- [v0.24.0 source release record](releases/0.24.0.md) — opt-in `/mh-loop` bounded in-session continuation extension, shared loop core, and standalone `pnpm loop:run` outer loop runner with independent read-only verifier.
- [v0.23.0 source release record](releases/0.23.0.md) — remove unused workflow extensions, disconnected synthetic local memory, and unused native-utility commands while promoting `mahiro-fast` into the default 10-entry manifest.
- [v0.22.3 source release record](releases/0.22.3.md) — remove automatic continuity `before_agent_start` note injection while keeping explicit recall on demand, and tighten skill-learning same-operation recovery matching, read-only lookup filtering, and credential/path redaction.
- [v0.22.2 source release record](releases/0.22.2.md) — batched ABI2 Palace export/verify and history patch reads, plus formatted plain-Unicode `/mh-memory status` output with raw `/mh-memory status json`.
- [v0.22.1 source release record](releases/0.22.1.md) — managed-memory `.git` metadata capacity hardening,
  bare dream drain and writer diagnostics, and exact-canonical opt-in extension preservation during
  profile installation.
- [v0.22.0 source release record](releases/0.22.0.md) — opt-in `mahiro-fast` accelerator and check runner, GPT-6.1+ persistence advisory, skill-learning signal filtering and repo script/module cleanup.
- [v0.21.1 source release record](releases/0.21.1.md) — show plain-text mahiro-skills status badges across both Pi TUI footer and T3 Code RPC, including 0-skill enabled repos.
- [v0.21.0 source release record](releases/0.21.0.md) — plain-text RPC status labels on T3 Code, multi-skill worktree-aware skill learning, turn signals, load telemetry and profile-wide defaults.
- [v0.20.0 source release record](releases/0.20.0.md) — PSS 46.1.1 and subagents 26.0.2 patches, profile-wide /mh-yolo and policy status badge, batched memory reads, cross-project episode backlog drain and hardened ABI2 recovery.
- [v0.19.1 source release record](releases/0.19.1.md) — faster offline memory recovery without archive re-nesting, TTY progress reporting and faster reflection capacity checks.
- [v0.19.0 source release record](releases/0.19.0.md) — durable explicit Memory saves, selected proposal integration and the Pi 1.7.0 tested baseline.
- [v0.18.0 source release record](releases/0.18.0.md) — opt-in Trim-2 log previews, Main-reviewed skill revisions and Learned Skills in Memory Palace.
- [v0.17.2 source release record](releases/0.17.2.md) — recover a verified commit after an interrupted memory publication.
- [v0.17.1 source release record](releases/0.17.1.md) — open the active learned skill from Memory Palace.
- [v0.17.0 source release record](releases/0.17.0.md) — opt-in, project-scoped learning from native specialist results.
- [v0.16.2 source release record](releases/0.16.2.md) — Todo progress and richer Orch worker status in T3 Code.
- [v0.16.1 source release record](releases/0.16.1.md) — explicit Orch controls from T3 Code.
- [v0.16.0 source release record](releases/0.16.0.md) — start an approved Goal in the same Pi session.
- [v0.15.0 source release record](releases/0.15.0.md) — optional guarded single-writer orchestration trial.
- [v0.14.4 source release record](releases/0.14.4.md) — fail-fast release prerequisites and
  explicit TAP reporters without removing verification tiers.
- [v0.14.3 source release record](releases/0.14.3.md) — PSS 42.0.2 forwarding-spelling fix,
  preserved approval patch and verified fresh installed runtime.
- [v0.14.2 source release record](releases/0.14.2.md) — memory failure isolation, retained-owner
  recovery and preserved proposal evidence.
- [v0.14.1 source release record](releases/0.14.1.md) — concurrent memory publication recovery,
  exact pre-lock lifecycle proof and bounded publication inspection.
- [v0.14.0 source release record](releases/0.14.0.md) — native RTK usage dashboard, scoped CLI
  estimates, daily statistics and explicit upstream command reports.
- [v0.13.0 source release record](releases/0.13.0.md) — opt-in native RTK off/on filtering,
  principal-bound candidate approval and no duplicate execution after failure.
- [v0.12.14 source release record](releases/0.12.14.md) — refreshed public Pi/PSS/subagent pins,
  preserved approval/child-control patches and stable installed package references.
- [v0.12.13 source release record](releases/0.12.13.md) — complete offline Palace Markdown/Raw
  snapshots, trusted budget diagnostics and owner-preserving publication recovery.
- [v0.12.12 source release record](releases/0.12.12.md) — the reflector inherits the current
  primary model at dispatch; only the exact prior canonical fixed descriptor migrates on reviewed install.
- [v0.12.11 source release record](releases/0.12.11.md) — new managed-memory writers inherit the current
  primary model at dispatch; existing fixed routes stay fixed unless explicitly changed.
- [v0.12.10 source release record](releases/0.12.10.md) — 32-row knowledge history with 8 KiB/128 KiB
  fair-share multi-file diff budgets, automatic v2 `config.json` budget upgrade during `/mh-memory init`,
  and self-healing draft/reflection handling for `/mh-memory init` and `/mh-memory palace`.
- [v0.12.9 source release record](releases/0.12.9.md) — `agent_memory_edit` `sources` normalization
  and deduplication, primary-session unpublished plan retirement on failure, and one-step
  `/mh-memory cleanup` (`agent_memory_manage` `{ action: "cleanup" }`) for draft/journal/blob recovery.
- [v0.12.8 source release record](releases/0.12.8.md) — persistent per-project Palace HTML
  snapshots under `<profileDir>/viewers/memory-<project>.html`, expanded 8 KiB/128 KiB committed
  body preview budgets with fair-share allocation, and live `/mh-memory palace` TUI progress
  indicators.
- [v0.12.7 source release record](releases/0.12.7.md) — readable diff and content previews for
  maintained-memory tools, specific call/result metadata across workflow tools, and unified
  `workflowRenderers` presentation for `recall_search`, `recall_read` and `mh_code_map`.
- [v0.12.6 source release record](releases/0.12.6.md) — automatic ABI2 namespace capacity
  reclamation, bounded certificate/preparation eviction, worker draft cancellation and
  workflow attention warnings for `/mh-memory doctor` and `/mh-memory capacity`.
- [v0.12.5 source release record](releases/0.12.5.md) — tiered `system/**` and
  `projects/<id>/system/**` prompt projection, six built-in memory and skill-authoring
  skills, natural-language/`OR` query retrieval, one-step `agent_memory_edit` commit
  with index auto-sync, nested project reference directories and right-aligned footer statuses.
- [v0.12.4 source release record](releases/0.12.4.md) — Palace history file headers and
  single-commit banner, cross-project directory discovery, `init-project` index seeding,
  reflection retry backoff and memory tool normalization/diagnostics.
- [v0.12.3 source release record](releases/0.12.3.md) — `/mh` Control Center submenus,
  two-column `SelectList` alignment, keyboard Back navigation, unified Codex CLI quota toggle
  and maintained-memory curation/init refinements.
- [v0.12.2 source release record](releases/0.12.2.md) — reflection statusline progress,
  leased-view worker prompt injection, turn-budget ready integration and readable project slugs.
- [v0.12.1 source release record](releases/0.12.1.md) — default Memo starter persona for fresh
  maintained-memory initialization and Tiered v2 starter migration.
- [v0.12.0 source release record](releases/0.12.0.md) — Letta-aligned maintained-memory
  discovery, session-scoped reflection scheduling, Palace Web viewer and unified Herdr observer.
- [v0.11.0 source release record](releases/0.11.0.md) — bounded test state, path/index memory
  repair and compact truthful MH activity cards.
- [v0.10.1 source release record](releases/0.10.1.md) — optional repo commit-skill selection and
  clearer informational workflow attention.
- [v0.10.0 source release record](releases/0.10.0.md) — theme choices, diff and Todos refinements,
  memory continuity and bounded persistence guidance.
- [v0.9.1 source release record](releases/0.9.1.md) — makes `/mh-todos` the sole
  public branch-todo command.
- [v0.9.0 source release record](releases/0.9.0.md) — `/mh-todos`, reference-aligned
  branch todo card and `/mh-tasks` compatibility alias.
- [v0.8.0 source release record](releases/0.8.0.md) — native session-task overview,
  width-safe hierarchy, keyboard navigation and dependency selection.
- [v0.7.1 source release record](releases/0.7.1.md) — lossless legacy migration at corpus scale,
  operation-bound offline recovery, bounded publication performance and no-op management.
- [v0.7.0 source release record](releases/0.7.0.md) — thin Root enforcement, independent
  feature kernel, Hybrid MemFS v2, safe offline recovery and persistent Usage preferences.
- [v0.6.1 source release record](releases/0.6.1.md) — native MCP registry admission with
  existing policy gates, exposure-aware dispatch and explicit fresh-process activation.
- [v0.6.0 source release record](releases/0.6.0.md) — workflow cards and owner navigation,
  task adoption, cached usage and explicit read-only CLI quota, inline footer hierarchy.
- [v0.5.0 source release record](releases/0.5.0.md) — historical ordinary memory installation,
  editable starter and portable writer route; bounded policy recovery limits and
  source/SDK verification does not imply installed or human acceptance.
- [v0.4.0 source record](releases/0.4.0.md) — historical branch-local steps and
  editable staging; not the current installation contract.
- [v0.3.0 release record](releases/0.3.0.md) — dated delivered scope. Its historical
  runtime-only appearance limitation predates the current guarded Save contract;
  use [UI documentation](claude-ui.md) for current behavior.
- [Third-party notices](../THIRD_PARTY_NOTICES.md) — palette attribution and license notice.

Source and offline fixtures establish only their checked layer. Installation,
fresh loading, provider behavior and rendered/human acceptance are separate.
