# Memory and historical recall

[← Documentation](README.md) · [Roles](agents.md) · [Installation](bootstrap.md)

Mahiro Pi separates **maintained knowledge** from **historical quotations**.
Neither is permission policy. Current human instructions, repository owners and
live evidence outrank fallible memory; imported records are evidence, not new
instructions or authenticated current preferences.

## Current direction

The [Letta maintained-memory roadmap](letta-parity-roadmap.md) now uses current
Letta Code as the direct implementation baseline. It no longer drives work through
percentage scores, evidence ladders or mandatory synthetic/browser/verifier phases.
The R0–R8 pages remain dated implementation records, not current gates.

This guide owns the implemented Mahiro memory contract. ABI2 remains the live
maintained-memory authority and preserves the current private corpus. The disconnected
`lib/agent-memory/local/**` service remains source experimentation until a separately
scoped activation decision. Do not combine those systems on paper.

For new memory work, inspect the current upstream owner, port the behavior directly,
keep only necessary Mahiro authority/privacy/security differences, run the smallest
focused regression or smoke, and stop when the feature works. Profile mutation,
private migration, live authority cutover, tag and release still require their own
explicit action scope because they change user state or publication.

## Maintained knowledge

One private Markdown/Git repository owns published knowledge. Standard ABI2
installation binds `<profile>/memory` through its per-profile selection record.
The legacy path supports `MAHIRO_AGENT_MEMORY_ROOT` for a controlled store; it is
not the ordinary ABI2 selector and grants no authority. Configuration, drafts and
episode metadata stay private.
The standard installer initializes only an absent root with a generic editable starter;
it never imports a personal corpus or overwrites existing Core/data.
Live publication remains ABI1 or ABI2. The approved
[experimental local Git/worktree service](#experimental-local-gitworktree-service)
is a synthetic scaffold and is not the installed writer, live prompt, or Palace surface.

| Path | Purpose |
| --- | --- |
| `Core.md` | Concise identity, confirmed preferences and reusable methods |
| `index.md` | Navigation to selectively read detail |
| `system/persona.md` | Tiered v2 always-loaded agent identity |
| `system/human/<name>.md` | Tiered v2 always-loaded human context and `prefs/<name>.md` (except `<dir>/index.md`); protected retention |
| `projects/<project-id>/system/<name>.md` | Protected project context; current-project non-index files (`overview.md`, `conventions.md`, etc.) are always loaded |
| `projects/<project-id>/reference/<name>.md` | Tiered v2 on-demand project reference detail (including `<group>/<name>.md`) |
| `reference/<name>.md` | Tiered v2 on-demand global reference detail (including `<group>/<name>.md`) |
| `archives/<slug>/<name>.md` | Historical provenance material (never projected into prompt) |
| `global/<name>.md` | Shared detailed knowledge (legacy compatible) |
| `deferred/<project-id>/<name>.md` | Project-owned detail (legacy compatible) |
| `procedures/<name>.md` | Reusable workflows (legacy compatible) |

The exact automatic set is committed `Core.md`, `index.md`, optional non-index
`system/**` (`system/persona.md`, `system/human/identity.md`, `system/human/prefs/*.md`,
etc.), and optional current-project non-index `projects/<project-id>/system/*.md`
(`overview.md`, `conventions.md`, etc.), read from one revision in a single batched
Git object read. Every other maintained-memory path is deferred or excluded; archives
are never automatic prompt content and skills remain separate. Authenticated primary
views can discover authorized deferred knowledge across canonical projects; native
workers and retained legacy views remain scoped. Unmapped projects derive
collision-checked path identities without rewriting the project map. Source
registration alone never migrates knowledge.

The [R1 schema contract](letta-parity-r1.md) records the bidirectional Letta
v0.34.31 job mapping, unsupported paths, precise committed/draft/integrated/
projected/active-prompt terms, discovery outcomes and differential fixture matrix.
Projection discovery also advertises up to 32 committed, non-forgotten `<dir>/index.md`
entries as `discovery.directories` (`path` and `index`). Only the current project's
allowed paths qualify, even for shared projection; archives are excluded. Nested
indexes require each indexable ancestor's active index. Entries are lexical;
`directoriesTruncated: true` means additional eligible indexes exist.
It deliberately retains the Mahiro schema rather than claiming MemFS v2 path or
wire compatibility.

Legacy migration archives each `global/**` or `deferred/**` source before removing
it. An already-present archive path is reusable only when body hash, UTF-8 byte
size and ordered source IDs match exactly; otherwise migration fails with a legacy
archive collision. An existing tiered target remains authoritative while the
verified archive preserves the legacy body. No collision is merged silently.

### ABI1 (legacy) deprecation

Live publication supports ABI1 (`legacy`) or ABI2 (`engine`), with **ABI2 as the
default and only actively developed runtime**. ABI1 in `lib/agent-memory/runtime.ts`
is **deprecated and frozen** for compatibility with existing legacy profiles: it omits
the ABI2 HTML Palace viewer, tiered v2 initialization/migration, `capacity`,
`retained-preview`, `prepared-retire`, budget diagnostics, and the T3/RPC
reflection statusline.

When `/mh-memory status` or `/mh-memory summary` reports an ABI1 root (`engineABI: 1`
or `engine.mode: "legacy"`), migrate safely without resetting existing data:

1. Preserve the existing private store; inspect read-only with `/mh-memory status`
   and `agent_memory_manage` `{ action: "migration-export", ... }`.
2. Switch the profile engine selection to ABI2 through the explicit installer workflow
   ([Installation](bootstrap.md)).
3. Verify `engineABI: 2` and store health in a fresh primary session, then use
   `/mh-memory init` if migrating `global/**` or `deferred/**` into tiered v2 paths.

## Customize the starter

A fresh Core starts as **Companion** with editable name, language, tone, detail
and specialties. It follows the user's language, defaults to concise evidence-backed
coding help and assumes no personal preferences or project facts. No Mahiro corpus
or personal persona is shipped. Existing Core/customization is never reseeded.

Read `Core.md` completely with `agent_memory_read`, edit the selected fields using
`agent_memory_edit` with the current whole-file hash, then publish with
`agent_memory_commit` against the current revision. Use these root-bound tools,
not generic filesystem writes. Style changes do not reset knowledge, alter policy,
select models or create a new store. Package-owned guidance retains procedural,
authority and curation fundamentals separately from editable persona.

## Curation guidance and bounded context diagnosis

Package-owned curation uses `memoryCurationDoctrine` in `lib/agent-memory/guidance.ts`
plus five built-in memory skills (`maintaining-core-memory`,
`maintaining-deferred-memory`, `initializing-memory`, `context-doctor`, and
`syncing-memory-filesystem`) and `creating-skills` admitted under `G-SKILL`.
The native adaptation preserves upstream core/deferred synthesis: shrink before
adding, replace weaker examples, keep one authoritative home per subject, and
write request-shaped index cues. Trace a natural future request from the advertised
indexes/selectors to deferred detail without knowing its path first. A valid path
alone is not proof of discoverability. Native source IDs, supersession evidence,
root-bound tools and retention rules remain required; upstream advice to omit
provenance or move procedures into skills grants no native mutation authority.
[Role dispositions](agents.md#memory-guidance-and-selective-skill-admission) own
the six-job assignment; the [roadmap](letta-parity-roadmap.md#r2--selective-memory-skill-admission-and-guidance-quality)
owns the current direct-upstream direction, not a mandatory R2 delivery ladder.

For a request to diagnose memory/context behavior, use this bounded procedure:

1. Name one reported behavior, one expected outcome and the relevant request or
   revision. Inspect only the authorized source/metadata/read surfaces needed to
   test that claim; do not dump the corpus or transcripts.
2. Separate **stored** knowledge, **retrieved** read results, **projected** prompt
   input, **requested** actions and **executed** outcomes. A stored fact does not
   prove retrieval, projection does not prove use, and a request is not execution.
3. Separate structural checks (paths, indexes, budgets, available tools, revision
   envelopes) from causal diagnosis of behavior. Today's state is not proof of a
   historical prompt. Record observations, inferences and missing evidence apart.
4. Compare a successful control request at the same relevant boundary, when
   existing authorized evidence permits it. If either the historical input or a
   meaningful control is missing, return **inconclusive**, not a guessed cause.
5. Return **healthy**, a supported defect, or **inconclusive**. **No-edit** is valid
   for healthy/inconclusive cases and when no proportional authorized repair is
   supported. A defect report does not itself authorize a repair. Recheck the same
   narrow defect and control after an explicitly scoped repair.
6. Do not replay live/provider requests or run paid evaluations by default. This
   procedure grants no profile, permission, model, skill or installed-role mutation
   authority. An unavailable tool is a reported limit, not permission to bypass it.

Source fixtures for R2-04: repeated corrections refine one reasoned principle
instead of adding incident logs; a stronger example replaces a weaker one;
a later "rollback" request must discover deferred deployment detail without its
path. Refuse unavailable-tool bypass and automatic skill/profile changes. A
missing historical projection yields inconclusive/no-edit even when current
storage is healthy; a successful control is evidence, not permission for live
replay. `test/agent-memory-starter.test.ts` guards the shared doctrine text against
these specific omissions; it does not execute a model, prove future retrieval or
establish installed/human outcomes. Those evidence layers remain distinct, but
the historical R2-S/I/O/H labels do not require additional phases.

### How Main learns a procedure

An explicit lasting preference can refine its existing memory entry on the first correction.
For a reusable workflow, reflection reads the closest existing procedure before changing it;
within scope it can update or create at most one per review. A duplicate, one-off request or
unverified outcome does not warrant a new procedure. On the next matching task, Main can find
the procedure through the index or `agent_memory_read` search, read it and apply its completion
check. These Markdown procedures are not installed `SKILL.md` files or specialist publications.
This is model guidance, not a guarantee that a particular turn was observed or learned:
turn episodes retain bounded assistant actions and selected Bash results, not arbitrary memory
tool receipts. A tool name or a completed turn alone does not prove that a write succeeded.

## Read and discover

`agent_memory_read` has mutually exclusive modes:

| Input | Result |
| --- | --- |
| `{}` | Legacy authorized file list |
| `{path, offset?, limit?}` | Original Unicode code-point paging (limit 1–4096) or tiered directory-entry paging (at most 32 entries per page) for `system`, `system/human`, `reference`, `projects/<id>/system`, and `projects/<id>/reference` |
| `{topic: "", offset?, limit?}` | Namespace/count discovery, limit 1–32 |
| `{topic: "*", offset?, limit?}` | All authorized files with YAML frontmatter `name`/`description` and `[[wiki-links]]`, limit 1–32 |
| `{topic: "global"}`, `"procedures"`, `"deferred/<id>"`, `"system"`, `"reference"` | A selected namespace |
| `{query, offset?, limit?}` | Lexical search with English/Thai stopword stripping, multi-term coverage, and optional `\|` / `OR` clauses, limit 1–8 results |

A directory page still lists authorized descendant files. It also names at most 32
immediate child directories from that same scoped path list. A child description
is its in-scope `index.md` frontmatter description, or that file's first prose
paragraph when frontmatter has none. Other file text is not copied into the
description. When that directory's own `index.md` is in scope, the page also
includes a bounded prefix of that file and where the remainder continues. In ABI2,
entries are grouped by immediate child and ordered by that child's latest committed
edit, newest first, with name order for ties or unknown times. A directory's time
comes from its authorized committed descendants; draft-only entries have no committed
time. The existing descendant-file pages and child-directory list remain separate.

Queries are bounded to 256 UTF-8 bytes and 16 distinct word terms. English/Thai
segmentation and normalization are for matching only; returned snippets and
offsets refer to original text. Paths participate in matching. Results use sorted
path order, not semantic relevance ranking.

Search scans at most 1 MiB per page and returns at most 32 KiB, including revision
metadata. `nextOffset` and incomplete status mean more coverage remains; follow
the cursor. The projection's first eight topic entries are not an exhaustive
catalog. A successful no-match means exhaustion of that scan suffix, not all
unread pages. There are no embeddings, regex queries or persistent search index.

Path/query results include whole-file hashes and source IDs. `basis`,
`baseRevision`, `currentRevision` and `freshness` distinguish a private draft
or stale snapshot from committed truth. Read every path page before replacement.
Do not silently reset a draft to search newer state. Current forgetting,
revocation or a revision race makes an old view **unavailable**, not successfully
empty; proposals remain available for guarded recovery. Use only selectors the
loaded runtime actually advertises.

## Edit, commit and recover

1. Read Core/index and relevant detail through the authenticated view.
2. `agent_memory_edit` adds/replaces/removes or surgically patches/appends a scoped file in a private draft.
   Supply its exact whole-file `expectedHash` (`null` for a new file), text and
   relevant observed episode source IDs. Optional `mode: "replace" | "patch" | "append"`
   supports surgical edits (`oldText`/`newText` for `patch`, optional `section` heading for `append`).
   Optional `commit: true` (and `allowShrink?: boolean`) auto-syncs `[[path]] — <description>`
   into the parent `<dir>/index.md` and root `index.md` and publishes/integrates in one step.
   `text: null` removes a detail/procedure file; Core/index cannot be removed.
3. `agent_memory_commit` integrates against the base revision. A Lossless Retention Guard
   rejects commits that remove protected files (`Core.md`, `system/persona.md`, `system/human/**`,
   `projects/<id>/system/**`), drop a Markdown heading in a protected file, or shrink a
   protected file of at least 160 JS characters by more than 20% (`reason: retention`), except
   that a small `Core.md` with fewer than two Markdown headings and under 160 JS characters is
   exempt from the heading-drop and shrink check so starter bootstrap/customization can be
   replaced. The guard also exempts commits that grow any `reference/**`,
   `projects/<id>/reference/**` or `archives/**` file in the same commit (`after.length > before.length`
   in JS characters) or pass `allowShrink: true` explicitly. That same-commit growth bypass is a
   mechanical length check, not semantic verification that the superseded belief and reason are
   preserved in the reference or archive file; cooperative supersession tests demonstrate the
   intended workflow rather than semantic enforcement. Disjoint file
   edits merge; overlapping changes remain private conflicts, not semantic
   auto-merges. Git HEAD is the publication boundary.
4. Active primary context refreshes on the next request, not retroactively in an
   already running request. During context compaction (`session_before_compact` / `session_compact`),
   a bounded, unverified continuity checkpoint is preserved for the next turn. This
   one-shot prompt context is separate from the metadata-only review records below.

`agent_memory_manage` provides primary-only status/cancel, `cleanup` (cancelling any active uncommitted primary draft, retiring unpublished controller plans and ownerless prepared journals, and reclaiming terminal/expired drafts, journals, unreferenced overlay blobs and reviewed/forgotten episode records), engine-specific `doctor` diagnostics (ABI2 budget/missing-description/unmigrated-path/conflict state; legacy ABI1 additionally reports Git-entry and broken-link findings), `palace` read-only structural/link/view/episode inspection (inspecting frontmatter and `[[wiki-links]]` across all non-archive active files, ordering non-archive file metadata ahead of `archives/**` within a bounded reply, and reporting `coverage` so `healthy` is never asserted over uninspected content), `init-project` and `migrate-v2` tiered v2 transitions, `remember` surgical note appending, explicit new-root initialization, revision-guarded forgetting/rollback/discard and bounded conflict inspection. The command façade is separate from that model-callable action: `/mh-memory palace` exports the persistent private ABI2 HTML snapshot, `/mh-memory palace close` cancels a pending export without deleting files and `/mh-memory palace json` returns the bounded structural report. The experimental local preview remains a separate synthetic page and does not own this command. A hidden compatibility diagnostic reports current committed revision/config identity, bounded public Pi context estimates, effective-system-prompt byte size and the last ABI2 projection-owner output receipt; it never returns prompt/memory text, root/session paths, exact provider consumption or fabricated category accounting. A projection receipt proves owner output only. Legacy migration keeps byte-exact originals under segmented `archives/legacy-v1-<revision>/global/` and `archives/legacy-v1-<revision>/deferred/<project>/` paths before replacing v1 locations. Missing or malformed frontmatter gets deterministic safe metadata without rewriting archived bytes. Repeated migration or project initialization at the same state is a true no-op: it returns the current revision without preparing a publication or retaining a new view. Public help exposes `status [json]`, `summary`, `help`, `cleanup`, `doctor`, `palace [close|json]`, `retire`, `init`, `remember <text>` and `dream`; earlier context/history/HTML checkpoint commands remain hidden aliases. Conflict lists page up to eight retained views; proposal text pages by original code points. Read all pages before recovery; `proposalHash` describes the complete proposal. Resolve through current hash/revision tools, then discard the selected view explicitly. Never copy a proposal over newer knowledge blindly.

Ordinary ABI2 branch checks record one operation-local anchor: the manager
object, the session id, and the leaf id. A later read follows at most 8,192
`getEntry` parent links from the then-current leaf back to that anchor, and it
does not call `getBranch`. `getEntry` returns the live entry. The walk copies
the parent id it just read. It does not freeze that object or re-read ancestry
behind the anchor. Older links are trusted because the public session contract
is append-only, not because this check seals them. Tampering with that older
ancestry is outside the proof. The same leaf is an empty suffix. A chain that
still reaches the anchor stays valid when that leaf is unchanged for the whole
check. An append that lands while a chunk is yielded changes the leaf, so this
check may refuse it; the caller retries from a fresh anchor. A missing anchor,
a cycle, a sibling, a rewind, a manager or session change, or a longer suffix
is rejected. Each yielded chunk reads at most 64 links, and revocation or
abort still fails through the existing current guard. Total history is not a capacity
limit and is not pruned. Exact invocation, history and Palace capture require
that same leaf. Initialization, policy, writer admission, observation and
compaction use that same rule; compaction still admits only the one paired
append.

### Bounded rolling-compatible draft overflow

When the original ABI2 draft directory has exactly 64 entries, an upgraded controller
can admit a new proposal into a separate `overflow-drafts` sibling. It does not move,
rewrite, adopt, expire or delete existing manifests, and it does not restart or reload
other sessions. The original 64-entry namespace and the existing UUID manifest,
operation-record and root publication-lock formats stay unchanged. An already
oversized original directory still fails closed.

Overflow has 32 exclusive admission slots shared by upgraded controllers. Each slot
is reserved with an exclusive directory creation before its UUID manifest is written.
A failed or crashed admission consumes its slot, even if no owner or manifest was
published. Slots are never reused or automatically reclaimed; cancellation and commit
also retain the slot and manifest. This is bounded extra runway, not a garbage
collector or an unlimited remedy. Overflow metadata inventories are separately
bounded; unknown entries, duplicate identities and unreserved manifests fail closed.
Before enforcing the original-directory or journal cutoffs, `initializeNamespace()`
automatically reclaims terminal `committed` drafts, expired non-conflict drafts (`open`,
`ready`, `cancelled`) that are not locally active or referenced by an active nonterminal
journal, expired `conflict` drafts that have been explicitly recorded in `discarded/<id>.json`,
unreferenced overlay blobs in `blobs/`, `reconciled_committed` journal entries for
reclaimed/expired-overflow/orphaned views, and ownerless `not_committed_dirty` journal
entries for reclaimed drafts. Active drafts, unreviewed `conflict` proposals and
nonterminal journals remain preserved. `/mh-memory doctor` and `/mh-memory capacity`
emit `warning`-level notifications and `aboveEditor` workflow attention when conflicts,
budget overruns, capacity blockers, high view/episode backlogs (`views >= 48`,
`episodes >= 192`), missing reference descriptions or unmigrated v1 paths are observed.

Overflow allocation requires fewer than 32 entries in the **shared** operation
journal. Preparation repeats that check at entry and immediately before writing its
operation record. Original-directory proposals retain their existing admission rules.
The 32-entry cutoff is conservative headroom, not a root-wide capacity transaction:
unchanged old controllers do not participate in a new reservation protocol. Their
preexisting concurrent journal-admission race is not eliminated. New overflow
publication still uses the shared journal, canonical Git tree and root lock, and may
cause ordinary lock contention, pending-operation fences, revision changes or conflicts
for other sessions. It does not promise zero shared publication effects.

Upgraded controllers resolve both manifest locations for active reads, edits,
cancellation, conflict discovery/recovery, management counts and durable same-operation
reconciliation after a crash. Persisted proposals remain evidence, not reopened handles
or chunk capabilities. Exact-root authority, root identity, proposal hash, lock owner,
config/revision checks and executor-drain requirements remain mandatory. A fresh
controller cannot adopt an old active handle. Older code sees only the original draft
namespace: it can continue using its existing handles, but it cannot discover or
recover overflow proposals. Pending shared journal records remain visible to old code;
recovery of an overflow operation requires upgraded code. Do not downgrade a recovery
owner while overflow evidence is needed.

The version-2 count-only capacity diagnostic includes the original namespaces plus
separate overflow-manifest and permanent-slot counts. Its draft admission state describes
effective namespace headroom: below 64 original entries it uses the original directory;
at exactly 64 it requires fewer than 32 journal entries and fewer than 32 occupied valid
slot names; above 64 it is blocked. Inexact scans without a proven blocker remain unknown.
Empty crash reservations still consume slots. These counts do not validate manifest bodies,
reservation owners or other integrity conditions and do not guarantee that creation succeeds.
The codec still accepts closed version-1 replies with their original four-namespace semantics.
Upgraded retained-preview and management counts include overflow. Existing offline
`--drafts` archive/parking operators target the original directory only; they neither
reclaim overflow slots nor restore overflow handles. The separate typed offline
lock-adoption/dirty-recovery operator resolves either canonical proposal location,
checks its reservation and exact journal proposal hash, and rejects duplicate IDs.
It independently archives the slots and proposal, retains all reservations, and marks
only the reviewed proposal as conflict. A full original directory requires remaining
overflow-slot and shared-journal headroom before adoption can release its barrier.
Existing version-1 original-path checkpoints remain readable. All existing exact
fingerprint, authority, kernel-holder, offline-assurance, archive and resume gates
still apply: active cooperating Pi sessions must be closed before offline adoption.
No online overflow action authorizes offline maintenance or changes live authority.

When ordinary ABI2 status fails specifically with `storageReason: budget`, a separate
exact-root-authorized primary read may attach `budgetRecovery`. It uses the existing
hard-ceiling upgrade preflight and policy-lock status, returning only bounded revision,
config hash, numeric configured budgets, pending operation IDs/stages/digests and
existing lock/policy metadata. A pending operation's `processLocalExecutor` reports
`drained` only from the actual process-local executor registry; `unavailable` is not
proof of owner death. Neither value authorizes lock release: canonical reconciliation
still requires the sealed executor and matching owner nonce. This sequential,
non-atomic recovery diagnostic does not certify configured-budget health, approve
an upgrade, drain a pending owner or
provide a repair action. Failed or drifting reads remain unavailable; no private
file paths, bodies or source records are returned. The capacity fallback below remains
count-only and distinct.

When ordinary ABI2 status fails specifically with `storageReason: capacity`, the
source runtime makes one separately authorized, idle-primary read-only attempt to
attach `storageCapacity`. The closed diagnostic scans only six private metadata
namespaces—journal, legacy views, engine drafts, episodes, overflow manifests and
permanent overflow slots—with an 8,192-entry exactness limit per namespace; one
additional entry becomes the bounded scan sentinel. Overflow directory entries include
its `slots` directory and temporary entries, while matching counts include only manifests;
slot matching counts include only the 32 canonical slot names. Overflow counts are not
added to the original retained-view doctor threshold. It
returns sequential non-atomic clamped counts, exact/unknown markers, a derived
combined retained-view doctor check and separate status/doctor/admission blocker
lists. The fallback does not retraverse an already-overflowed session branch; it
instead fences the current leaf, runtime binding, idle state and exact authority
throughout the attempt. It returns no names, paths, record bodies, corpus text or
cleanup handle. Missing diagnostics remain unknown. `/mh-memory capacity` requests that same
count-only diagnostic while the session is idle, including after status
succeeded. A model tool turn is not idle, so the registered `capacity` action is
not a substitute for that command. `/mh-memory retained-preview` is a separate
idle-primary read of draft manifest metadata. It classifies only demonstrably
terminal cancelled or committed manifests, and it leaves open, ready, conflict,
unknown, dirty, journal-referenced, unstable and locally active drafts out of
that count. A manifest that changes between reads makes the scan inexact and
clears the terminal count.
It does not establish cross-controller quiescence, so its safe candidate count
stays zero and it does not archive, unlink, rename, or change overlay bytes,
inodes, the ledger, Git, or episodes. The scan counts every directory entry up to
8,192 and stops; it does not report a hypothetical archive count. Recovery of
those manifests is the explicit offline `--drafts` operator below, not this preview. A model tool turn is not idle. A reported
blocker does not authorize deletion, discard, adoption, restart, policy change or
profile activation; remediation requires a separately reviewed owner workflow.
A 2026-10-30 current-profile read-only observation at source commit `68def01`
exercised this fallback in a retained long session: no status namespace blocker
was present, while combined retained views were a separate doctor-only blocker.
A temporary fresh Pi session, kept separate from the original owner session,
reported `Ready` with authorized committed-head storage and no pending operation.
This establishes branch-local capacity for that incident, not a general storage
failure, recovery result, cleanup authorization or domain-level parity gate.

Discovery is path/index-driven: committed `Core.md` and `index.md` remain loaded alongside
`system/persona.md` and only the current project's `system/overview.md` and
`system/conventions.md`. Other human/project details are read on demand, not injected automatically.
Palace exhaustively counts broken wiki links, with `criticalBrokenLinksTotal` for those discovery
surfaces and `advisoryBrokenLinksTotal` for all other non-archive files. `healthy` requires complete
inspection, total bytes within budget, and zero critical broken links; advisory detail links do not
block health. Archives are retained evidence, not inspected or authoritative discovery surfaces.
The diagnostic list remains bounded; totals cover every inspected link, even outside the sample.

Palace presentation is capped at 240 KiB for the complete encoded JSON reply, including
escaped/multibyte metadata and the `palace` wrapper, leaving room for the engine transport
envelope. Paths are never shortened. `layers` indexes exactly the returned `files`, not the
entire active corpus; `coverage.layersTruncated` equals `coverage.filesTruncated`. Presentation
truncation does not stop inspection of any non-archive active file: coverage counts and broken-link
totals still describe the full inspection, while `brokenLinksTruncated` identifies a bounded sample.
`healthy` requires complete inspection, zero critical broken links and total usage within the configured ceiling.

Forgetting is logical filtering, **not secure Git/history erasure**. Revise
Core/index to remove the forgotten knowledge/source link while preserving identity
before source-forgetting. Source-linked global/deferred/procedure files may be
removed conservatively as whole files. Rollback and conflicts still honor current
forgetting; retained views are not a way to resurrect forgotten material.

`agent_memory_manage {action: "migration-export", revision, section, offset, limit}`
is a primary read of the current committed revision on both ABI1 and ABI2. `section`
is `binding`, `sources`, `forgotten-paths`, `forgotten-sources` or `reviewed`.
Each page has at most 32 entries and repeats the committed revision, config hash
and whole ledger digest. `total` and `nextOffset` describe that section. A revision
that is no longer current fails stale. The page carries active source IDs, each
active file's committed SHA-256 content hash (the same whole-file hash as
`agent_memory_read`), forgotten paths, forgotten sources and reviewed IDs. It does
not carry file text, credentials, root paths, draft or conflict bodies, or any other
private corpus. Hashing reads that commit only and does not require a healthy
mutation journal. `/mh-memory` does not call it, and loading this source does not
apply, reload or migrate a live root. This is metadata-only export, not content
capture or backup. The [R6 operator contract](letta-parity-r6.md) inventories current
user jobs and explicitly unavailable backup/restore, active migration, authority
cutover and conversation replay workflows. R7 now has a disconnected synthetic
knowledge-history/diff service API, separate from the installed ABI2 bounded
first-parent history metadata shown by `/mh-memory palace`. Installed bodies/diffs
remain unavailable. The standalone fixed-synthetic rehearsal described below is not a
live parity CLI or active migration API.

## Compaction provenance and compatibility

With existing automatic reflection enabled, successful compaction can admit an
`observed-native-unverified` episode with `kind: "compaction"` to the existing
bounded review queue. Its closed `compaction` object contains only `entryId`,
`parentId`, `firstKeptEntryId`, `tokensBefore`, `reason` (`manual`, `threshold` or
`overflow`), `fromExtension` and `willRetry`, plus the ordinary episode identity,
project, session, native timestamp (`observedAt`) and a metadata-only `entryHash`.
It has **no** input, actions, results, outcome, summary, tool arguments, details,
usage or system prompt. Native lifecycle evidence is not authority or authenticated
human intent. A native event alone cannot admit data: current primary identity,
root/generation, branch, exact-root permission and automatic policy must pass.

Both ABI1 and ABI2 readers, including ABI2 engine replies, accept legacy turn
records and this new variant together. Legacy files are not migrated, rewritten,
relabelled or backfilled. The ID remains
`sha256(sessionId + ':compact:' + compactionEntry.id)`, including for legacy
summary-shaped records: existing tombstones still suppress that ID, and differing
bytes at the same ID are rejected, never overwritten. A later replay of identical
metadata is accepted without rewriting; a concurrent replay may fail closed during
publication. Older parsers cannot read the new shape; **downgrading or running old
and new writers against one root is unsupported** once such records exist. There
is no automatic downgrade/schema migration or destructive cleanup procedure.

Compaction does **not** launch a writer or retry/backfill a failed admission. A
one-use before/after boundary pairs the event with a unique newly appended branch
leaf; an ambiguous, interrupted or unpaired observation is dropped. This also
handles a host event that reports an older compaction (including on a sibling branch)
with the same summary: the report must match an entry in the same session manager,
while only the anchored new active-branch leaf supplies persisted metadata. The
summary comparison is transient; no summary is persisted. ABI2 allows only one tracked compaction admission per
runtime at a time; overlapping notifications are dropped rather than queued.
Retirement drains admitted work while fencing stale continuations. Policy/permission/branch checks before publication
narrow the race window; revocation cannot roll back a filesystem write already
started. A rejected completion is not proof that no file was published.

The existing 256-file capacity is shared by turn and compaction records across
projects, not a new compaction allowance. Existing reviewed/forgotten cleanup rules
are unchanged. Both kinds compete for the same oldest-four selection (timestamp,
then ID) within a project, so metadata-only records can delay turn review and consume
capacity until reviewed. A later ordinary reflection or explicit authorized reflection
may review them with no knowledge changes. `automatic: false` disables new compaction
admission, not retained-file reading, and does not trigger a writer when re-enabled.

Updated writers publish complete private bytes using exclusive no-replace creation;
concurrent same-ID collisions cannot replace the winner. During the brief temporary
hard-link window a reader may fail closed; interruption or denied cleanup may leave a
temporary file or a final file with multiple links. An unreviewed multiple-link final
file can block shared queue selection across projects even after authority returns;
different-ID admissions below capacity may still succeed. There is no automatic
recovery or lock to steal. Queue capacity checks and cleanup are **not** a root-wide
transaction across independent controllers: simultaneous different-ID admissions can
race the 256 check. The reader then rejects an over-capacity backlog. This change does
not claim cross-controller capacity, forgetting or policy transactions; it introduces
no new global lock, retention policy or permission grant.

## Native writing and automatic reflection

Five tools share this owner: read, edit, commit, manage and
`agent_memory_reflect`. Reflect accepts a bounded assignment, not a caller-selected
role, root, lease or model. It uses the same locked
[managed-memory-writer](agents.md) as configured automatic reflection.

The separate exact-root `managed_memory_<sha256(canonical-root)>` capability
is mandatory. C1/read grants do not authorize writes. The public native service
binds the child's exact identity and output to a leased private view. The writer
gets only read/edit/commit and public per-run prompt replacement, never inherited
primary private corpus, shell tools or a cwd override. The installed template is
validated byte-for-byte except its explicit model/thinking slots. The public loaded
role descriptor exposes routing/lock/tools/prompt mode/inheritance/background, not
body or max-turn fields: the runtime checks the exposed fields, replaces the worker
prompt from canonical installed source, and passes an explicit eight-turn native
budget plus a 240-second lease deadline. A project body/budget override does not
replace those runtime controls. Its commit marks the view ready; a healthy parent
integrates only after successful native completion. A completion admitted before
that deadline receives a bounded parent-only publication reserve of up to 30 seconds,
capped at 270 seconds from draft admission. It does not revive a late writer or
extend child access. Authority and publication fences remain in effect.

Automatic writing depends on private `automatic` policy and bounded eligible,
settled interactive/RPC observed episodes, not every turn. Standard installation
selects true for a new starter root and preserves existing policy; startup never enables it. Observations omit reasoning,
arbitrary tool arguments, arbitrary read/recall payloads and imported transcripts.
A new exact `pnpm check` or `pnpm test` result may also store that command when
the result text passes the stricter decoded screen. `pnpm check:<name>`,
`pnpm test:<name>`, and `node --test ...` still store result text only. The
command and any path in it are not stored, and that is not a finding that the
path is public or private. A final newline is not a selected command. Records
that have no command keep the previous result check, so existing text such as
`100%` or `C:\users\test` still reads and does not block backlog or credit
enumeration. Part count and raw bytes are checked before a new result is joined.
A common quoted key (`password`, `secret`, `credential`, `api key`, or
`access token`) with a quoted value is dropped on a command-bearing result.
The value scan is bounded. Other labeled credential shapes and unlabeled text
can still remain. This is not a universal secret guarantee and not Letta's
normalized transcript. A native
user entry is not authenticated human identity. Failed or cancelled attempts do
not establish successful learning or integration.

While automatic policy is on, this runtime counts eligible finalized assistant
messages with nonempty text in an observed episode, including messages the stored
action list later drops. An admitted settled turn has a floor of one step even
when its assistant messages are tool-only. The count is the optional
`assistantSteps` field on that turn episode.
Legacy episodes omit it and count as zero. Compaction episodes have none.
Outstanding credit is the sum of those fields on the bounded episode directory
for the same project and session, excluding ids already reviewed or forgotten
in the committed ledger. The scan does not read transcripts, does not infer a
count from truncated actions, and does not take the publication lock. Two
controllers admit different episode files; an existing id is not rewritten.
A continuation after publication keeps the launch fence captured for that writer
and does not dispatch if a foreground start advances the fence while the
outstanding sum is read. Only admitted completed episodes supply credit; aborted
work and reviewed or forgotten ids do not count. At the configured threshold
(25 by default) it freezes the
new episode ids plus one bounded oldest page of still-pending ids, including
compaction and episodes left by a restart or a failed window. That page is not
extended while the drain runs. The writer receives at most four ids at a time.
Successful publication reviews only the ids that publication delivered. A full
unreviewed episode directory can open one bounded backlog drain without adding
assistant steps; a failed or cancelled drain does not start another writer in
that same failure. The next settled turn that still cannot record may open one
new bounded backlog drain. A policy, authority, identity, or generation change
drops only that drain.
An admission change before dispatch keeps the frozen ids; the next settled
launch on the same foreground adopts the current admission. A primary
foreground start advances only the automatic launch fence, before that turn
awaits. Settled work captures that fence before its first await and does not
freeze or dispatch if a later foreground start advances it. The input that
already opened the pending turn still settles. Compaction keeps its own serial. A later window is left in place. Restart or
runtime retirement drops the in-memory freeze. The next observation reads the
outstanding sum from the episode files again. Files without `assistantSteps`
stay zero. `automatic: false` does not start this schedule. An explicit reflect
still runs immediately and still reads the oldest unreviewed episodes.

Letta persists `off`, `step-count`, or `compaction-event`, plus a positive
step count. A version-1 config stays the seven-key `automatic` record: false
is off and true is the 25-step schedule. An explicit primary policy selection
writes version 2, with `reflectionTrigger`, `reflectionStepCount`, and
`automatic` bound to that trigger (`off` is false; the other two are true).
The step count is an integer from 1 through 100000. Version-2 policy evidence
carries those fields and its own digest. A version-1 policy record stays the
eleven-field identity and is not read as a trigger. Toggling only `automatic`
on a version-2 root keeps the step count; false selects off, and true keeps
`step-count` or `compaction-event` when that was already selected. ABI2
`step-count` launches from assistant credit at the configured count and does
not launch from compaction alone. A full episode directory can still open one
bounded drain on that step-count path, including a version-1 automatic root.
That drain is the same pending-plus-backlog capture used after a paired
compaction: tracked assistant episodes are not skipped, and only ids the writer
delivered can be reviewed. Nothing is deleted to make room. `compaction-event`
launches only after a paired compaction admission, on the fence captured for
that event. That launch includes the bounded pending
assistant episodes and the backlog, without duplicates, and reviews only ids
the writer actually delivered. It does not launch from the step count or from
an ordinary observe capacity failure. If the paired compaction itself cannot
be stored because the episode directory is full, the same captured fence still
opens one bounded drain of the episodes already stored. The unwritten
compaction id is not delivered or reviewed. An explicit reflect still runs
immediately. Failed automatic reflection uses an in-memory retry backoff, starting
at 60 seconds and doubling to at most 30 minutes. Eligible automatic launches wait
for that window; explicit reflection is not deferred. Successful integration or
schedule reset clears the backoff.
ABI1 still follows `automatic` only. It does not apply the ABI2 step-count or
compaction-event dispatch.

Curation should refine an existing subject and its reason, not append incident
logs. Preserve useful provenance, current owners and uncertainty. An ambiguous
one-off is not an enduring preference. Structural screening and prompt delivery
do not prove factual truth, complete secret detection or provider compliance.

## Readiness and lifecycle

`/mh-memory status` renders a formatted prerequisite and diagnostic summary
without reading denied corpus content (use `/mh-memory status json` for the raw
JSON payload). `/mh-memory help` explains setup and lifecycle. Status merges
authorized `agent_memory_manage {action: "status"}` storage results when
permitted:

- **Ready**: local Root/native writer/route/authority prerequisites satisfied.
- **Needs setup**: engine off, missing resources or unavailable exact writer route.
- **Denied**: required memory authority is denied or awaiting explicit permission.

Readiness is independent of automatic on/off. An installed manual memory can
remain usable with reflection denied. Unknown storage, automatic or attempt state
is reported as unknown, not a successful empty/idle result. Status does not resolve
credentials or prove provider execution.

Memory tool errors and `/mh-memory` failures use source-owned, closed diagnostic
reasons: `capacity`, `deadline`, `branch`, `CAS`, `retention`, `draft` or `unknown`.
An expired or project/configuration-mismatched primary draft is not silently replaced
on read or edit: selection reports `draft` and preserves the proposal for explicit
owner review. ABI2 also refuses competing first creation while one is pending;
this does not renew a draft, publish it, or change existing lifecycle/authority rules.
Unrecognized failures use fixed `unknown` text; exception messages and caller-supplied
tags do not determine a reason. Read invalidation keeps its distinct current-forgetting
or revision-race message in both ABIs, without returning partial content or discarding
the proposal. Child error replies carry only correlated closed metadata, never private
paths, headings or subprocess output. Publication/reconciliation receipts withhold
arbitrary detail prose while preserving stage, revision, dirty and lock facts.
A diagnostic is not authority, successful publication, completed drain or permission
to retry, restart or reclaim retained data.

A private draft is not published knowledge. A native worker's commit marks its
view ready; only a healthy parent can publish after successful native completion
and current authority checks. Projection activates on the next primary request.
Failed/cancelled/retired attempts and conflicts are not successful integration.
`latestAttempt` reflects newly observed native metadata, not historical private
attempt inspection or proof of semantic learning.

### Troubleshooting: retained prepared operation or writer error

`episode-or-writer-unavailable` is a broad failure label, not a diagnosis of
corpus corruption, missing permissions or a provider failure. `owner reported an
error` means the runtime returned a nonempty `lastError`; the label alone does
not distinguish a historical error from an active blocker. `Ready` describes
prerequisite readiness, not successful completion of every earlier write.

Run these read-only commands **in the affected primary session**, not a different
installation or another user's machine:

```text
/mh-memory status
/mh-memory doctor
/mh-memory prepared-retire status
```

1. Review `lastError`, `latestAttempt`, worker state and pending operations in
   status together with doctor findings. A reported `publicationBlocker`
   (`pending-publication` or `operation-lock`) separates an observed write barrier
   from prerequisite readiness and readable committed HEAD. The write error
   `publication-blocked` identifies this recovery path rather than a stale hash
   or an invalid patch. An absent blocker, `Ready`, `idle`, or a healthy doctor
   result does not prove that a later write will succeed.
2. For a retained prepared operation, inspect the prepared-retirement result.
   The record is preserved because its outcome needs review; its presence alone
   does not prove committed knowledge was lost. Use only the recovery
   classification actually returned, not the generic writer-error label.
3. If a capable owner returns a supported prepared classification, the
   [retirement handoff below](#prepared-publication-retirement-handoff) can drain
   that memory generation and return an `offline-required` target/revision.
   `/mh-memory prepared-retire` is **not a read-only check or a repair**: it retires
   the generation. Use it only when ready to coordinate
   [explicit offline maintenance recovery](#explicit-offline-maintenance-recovery).
   Re-inspect offline before applying recovery; an old
   fingerprint or a quiet process is not authorization.
4. If the status command itself returns `reason: unknown`, or reports an
   unavailable capability, **no online recovery classification was certified**.
   Do not guess a target/revision or repeatedly invoke retirement. Preserve the
   store and report the affected Mahiro Pi, Pi and PSS versions, exact failing
   command and sanitized diagnostic output to the maintainer. Include a failure
   stage when supplied; omit memory bodies, credentials and private paths. The
   maintainer must diagnose that failure before choosing a supported recovery.

Never delete `.lock`, journals, proposals or the memory root to clear this warning;
never disable guards, broaden permissions, reset/reseed existing memory or replay
an uncertain proposal. These instructions preserve evidence and identify the next
supported action; they do not claim to repair the `unknown` diagnostic itself.

### Prepared-publication retirement handoff
`/mh-memory prepared-retire status` classifies only strict ownerless-prepared or
locked-prepared publication evidence using the existing offline review/fingerprint
owner. `/mh-memory prepared-retire` first reviews that exact operation, then fences
and joins the capable current memory generation, and rereads the fingerprint after
its actual continuations drain. The bounded result is `offline-required`, with the
operation target and revision for coordinated offline inspection/adoption. Tool ABI:
`agent_memory_manage` actions `prepared-retire-status` and `prepared-retire`, with
no other arguments. This is not raw cleanup or a force-unlock endpoint.

The command creates **no maintenance marker**, performs no archive/quarantine,
and does not change corpus, policy, episodes or proposals. A legacy/mixed-version
root has no proven complete capability cohort: a registry, installation, reload,
PID, quiet interval or matching lock metadata cannot provide that proof. The
handoff is not offline assurance; re-inspect with the existing offline owner and
coordinate all unsupported/unaccounted owners before applying it. Existing full
archive equality, quarantine, proposal-conflict, capacity and crash-resume gates
remain unchanged. This is a practical retirement-to-offline handoff, **not online
recovery completion**. If already-started work changes the strict prepared state
while joining, review the resulting offline evidence rather than reusing an old
fingerprint.

Supported foreground sessions can remain open **only when their participating
memory generations have actually drained**. Foreground health is separate from
memory drain. This generation stays retired; installation/reload alone is not
drain proof, and `globalQuiescence` remains false.

The internal admission foundation at `engine/admission.ts` supports explicit,
root/inode-bound serialized register→reread admission, durable monotonically
advanced epochs, and barrier→enumerate→actual retire/join→revalidate ordering.
Acknowledgements bind the exact operation transaction and are written only after
joins. Serialized acknowledgement bytes alone are never drain references. It has
same-process resume and explicit admission-only cancellation; cancellation keeps
old epochs fenced. Foreign/malformed participants and interrupted serialization
turns refuse with an offline boundary, without lock stealing. Construction and
installed startup provision nothing; this foundation is **not automatically
enrolled into installed primary roots**. Its optional admission context fences
controller mutations, native publication and policy operations and propagates to
inherited workers. Synthetic fixtures exercise that path, not live enrollment.

Remaining online gate: a real complete-cohort enrollment owner and cross-process
actual join channel must exist before a future enrolled root can authorize online
archive/quarantine using the existing offline helpers. They are not implemented by
this slice. Named TODO tests preserve those blocked completion/resume gates; no
public command currently publishes the experimental admission barrier. Therefore
the public handoff cannot strand writes behind a barrier lacking resume/cancel.

**Explicit memory-only retirement.** `/mh-memory retire` (no arguments) uses the
existing primary management façade, not a new model-callable tool action. The
optional ABI2 kernel capability checks the actual primary manager/session,
generation, registered `agent_memory_manage` tool, canonical selected root and
existing PSS tool/root/path authority. It fences memory admission synchronously
before invoking asynchronous retirement callbacks, then joins registered runtime
continuations, the data controller, native publication and actual memory holds.
The foreground kernel node and unrelated feature/tool ownership remain healthy;
only the owned memory writer may be cancelled, never all foreground/native jobs.
The public native service exposes an all-agent join, so retirement can conservatively
wait behind unrelated native work without aborting it.

A successful reply is exactly owner-local:
`{state: "drained", scope: "memory-generation", globalQuiescence: false}`.
Generation/root/primary/authority checks run again before returning that result.
Missing retirement callbacks, ABI1 and capability-less older ABI2 owners never
certify drain; the latter two return `unsupported` without cancelling their
runtime. A rejected or absent native join/callback cannot certify drain. There
is no timeout-to-success fallback: a blocked real Git hook or held continuation
keeps retirement pending. A failed attempt on a capable owner remains fenced;
it does not roll back the fence or release unproven ownership. Ordinary cancelled
tool replies are not join proof: runtime/native close events and publication
holds must still finish. Already-started native Git is not killed or rolled back
and may finish, so drain also does not mean unchanged HEAD.

This fence is terminal for that kernel memory generation: tree navigation,
ordinary requests and repeated `session_start` do not reactivate it. It creates
no store, changes no permission/policy/profile, adopts or cleans no durable
operation, and returns no root path or recovery handle. It proves neither global
root quiescence nor safety to delete/archive/recover uncertain records. Other
controllers, processes and old writers remain outside its proof. Source changes
alone do not add the capability to an already-loaded kernel or fix an existing
prepared operation; installation/reload and any live-root action are separate
explicit scopes.

ABI2 tree navigation invalidates the pre-tree memory epoch before the leaf can
change, cancels its writer and joins actual native-worker/engine continuations.
Completed `session_tree` navigation rebinds the same healthy primary owner with a
fresh, lazily created data controller. A current-leaf no-op dispatches no tree
hooks and does not retire memory. Drafts and pending observations from the old
epoch are not resumed or automatically published.

Cancelled navigation emits no `session_tree`. Memory therefore remains retired
until an **idle** input or direct memory-tool admission can verify the unchanged
manager, session, kernel node, ABI, generation and exact root after real drain.
A subsequent SDK tree navigation may carry forward only an already-drained ticket
whose exact binding is still valid; it does not reactivate memory before the leaf
changes. Current permissions are still required for every operation. Shutdown,
switch, fork, overlapping admitted transitions or changed binding invalidate a
pending rebind; failed or ambiguous reactivation stays unavailable, not
successfully empty. The public SDK itself rejects concurrent tree navigation
before dispatching a second tree event.

A first custom `triggerTurn` request after cancellation, with no intervening idle
input/read, is a deliberate limitation: `before_agent_start` is already busy and
cannot distinguish a completed cancellation from navigation still in flight.
That request receives **no managed-memory projection**, and busy memory calls
remain unavailable. A subsequent ordinary idle input/read can recover the valid
owner. This is not a promise of projection for every custom-trigger request or a
navigation sandbox for concurrently misused embedder operations.

ABI2 supports explicit automatic admission control through
`agent_memory_manage {action: "policy", revision, configHash, automatic: false}`
(or `true`), using the current status revision/configHash. It changes only the
existing automatic policy, not permissions, engine selection, writer route or
persona. Stale revision/configHash fails CAS. Off is preserved on upgrade and does
not revoke manual authority. An explicit policy action cancels pending/current
writer admission; it does not publish or reset retained drafts. Read the recovery
limits below before using the action.

### Policy interruption limit

Cancellation, retirement or permission loss can retain the exact policy lock,
`.lock/policy.json` typed evidence and possibly `.lock/config.next`. **Abort does
not mean unchanged:** a config rename may already have completed. Authorized
status adds `policyOperation`, separate from publication/worker readiness:

- `idle`: no lock was observed.
- `active/draining`: the actual process-local executor or a recovery continuation
  is still active. Wait for actual drain, then read status again; cancellation or
  an ID is not proof of quiescence.
- `retained+recoverable`: the typed identity, actual drained executor reference,
  exact owned lock/staging, expected HEAD and original/intended config state match.
  Status includes bounded `target`, `digest`, `expectedRevision`, observed
  `automatic`, `configHash`, `outcome` (`original`/`intended`) and a supported next step.
- `unknown/unavailable`: missing/corrupt/incomplete evidence, changed state or
  ownership, or no actual executor reference. Retain evidence for explicit owner
  review; never treat this as idle or use PID/session/dead-parent recovery.

The additive `policyOperation.lockObservation` reports only a point-in-time,
read-only `lstat` of the fixed `.lock` entry: `absent` (only an actual `ENOENT`),
`directory-present`, `other-entry-present` (including regular files and symlinks),
or `unavailable` when observation fails. It reads no lock contents or directory
inventory and never follows a lock symlink. A successful observation survives later
policy-evidence or executor failure; revoked authority cannot return a successful
classification. This is not ownership, quiescence, or removal eligibility and does
not change `state`, `lockRetained`, or reconciliation/refusal rules.

Only when `lockObservation` is `directory-present`, the separate `policyOperation.lockShape`
adds a bounded, read-only, **best-effort non-atomic pathname observation**: `empty`,
`owner-only`, `other`, or `unavailable`. `owner-only` means the sole entry's name matches
`owner.json`; it does not validate that entry's type, contents, owner, or authority.
The scan reads at most two entries using `opendir` with a one-entry buffer. It outputs
no entry names, paths, or contents. Each discovered child's exact path is authorized
before deriving a classification and remains in subsequent and final authorization
checks, including error fallbacks. Current exact root/lock authority is rechecked
around awaits and before returning; revoked authority, including a targeted child
deny, cannot return a successful classification.
The root and lock must be private directories with no observed symlink. Observed
identity, mode, or modification/change-time differences around the scan, and read or
close errors, yield `unavailable`. The original `lockObservation` remains independent
and retains its no-inventory `lstat` meaning even if the shape scan fails.

This is a cooperative same-user diagnostic, **not a descriptor-bound snapshot**.
Node's pathname `opendir` has no no-follow flag: checks reject observed symlinks and
replacements but cannot prevent or detect every transient pathname swap, including a
swap to a symlink and back between checks. Neither shape nor an empty directory proves
ownership, drain, quiescence, abandonment, or recovery/removal eligibility. No mutation
or recovery action is authorized by either observation.

For a present lock directory, ABI2 status also adds
`policyOperation.lockOwnerPendingComparison`: `match`, `mismatch`, or `unavailable`.
It compares only the full owner operation UUID and digest with the pending-operation
metadata already read by that status request. The bounded (2 KiB) private owner read
uses the existing owner parser; missing, malformed, oversized, or observably changing
evidence is `unavailable`. Exact root, lock, and `owner.json` target authority remains
bound through final/error checks; denial or revocation fails the request rather than
becoming a successful diagnostic. No owner nonce, path, directory identity, or raw
bytes are returned. Directory identity/mode/time and repeated-byte checks detect
observed changes, not every transient swap. This is a cooperative, non-atomic
point-in-time comparison, not policy/publication ownership, drain, or recovery
eligibility. A match with no policy journal still grants no recovery.

After `retained+recoverable`, a **fresh explicit primary** call may use:

```json
{"action":"policy-reconcile","target":"<status.policyOperation.target>","revision":"<status.policyOperation.digest>"}
```

Here `revision` carries the policy SHA-256 digest, not a Git revision. Arguments
locate the operation; they grant no authority. Normal current Root/PSS authority,
exact physical targets, current-call branch stability, expected HEAD and either
original or intended config are rechecked. Recovery verifies lock owner identity
before any staging deletion and removes only verified owned staging/evidence and
that exact lock. It **never renames/reapplies/reverts config**, resumes an old
request, publishes corpus/Git or changes Core/persona/history. Read status again
afterward; observed config remains as-is and activates on the next primary request.
Publication `reconcile` remains a separate unchanged API.

Revocation permits no cleanup. Restored authority can recover only while the actual
same-process drained executor reference survives; a native singleton retains it
across supported source/runtime generations. A process restart or incomplete
acquisition/cleanup can leave unknown retained evidence without a supported tool
repair. Durable records are diagnostic, never drain authority. The registry is
bounded to 64 unresolved policy attempts per root and never evicts uncertain
owners to admit another attempt. No universal crash repair, lock stealing,
automatic replay or cancellation-safe multi-file atomic cleanup is claimed.

## Storage limits and failures

Private directories/files use 0700/0600. Symlinks, hardlinks, escaping paths,
unsafe Git metadata, malformed state and secret-pattern violations reject.
Fixed-argv Git retains existing identity/hooks; it never changes Git config or
bypasses hooks. Dirty/staged tracked work and colliding untracked files block
integration. Hook failures preserve proposals and leave committed context unchanged.

Default byte budgets: Core 8192, index 2048, each detail/procedure 8192 and all
knowledge 65536. Reviewed private configuration can raise these to 32768, 8192,
262144 and 8388608 respectively. Other bounds include 1,024 final maintained files,
2,049 operation changes, 2,048 persisted overlay entries, 128 project mappings,
32 source links/file, 64 views, 256 episodes, a 512-KiB ledger, an 8-MiB durable
operation record and a fixed 40-MiB serialized view ceiling. Final corpus, delta
and overlay limits are independent so a valid transition between two maximum-sized
snapshots can represent deletions and writes without raising the final-file bound.

Capacity requires maintenance; unreviewed episodes and conflict proposals are not
silently evicted to make space. Unsafe/corrupt/revoked data is unavailable, not an
empty store to reseed. These are cooperative local protections, not isolation
from hostile same-user code, unlimited retention or an OS sandbox.

## Ordinary memory engine

Standard explicit installation selects ABI2 through the per-profile private
`.mahiro-memory-engine.json` record, separate from the closed store configuration.
The record has exactly `version: 2`, `root: <profile>/memory` and `mode: "engine"`.
Explicit `off`/`legacy` survive upgrades; an absent record retains ABI1 compatibility.
Invalid selection fails closed, not to a fallback. Standard installation refuses
an absent root selected off/legacy before writes. Source loading alone does not
select the engine, migrate a corpus or grant authority. Fresh loading is required.
The canonical Root, public PSS, exact-root DATA capability, native manager,
output binding and current execution/publication barriers remain authoritative.
Synthetic tests are not installed or human acceptance.

ABI2 runs bounded data work in an owned Node child. Model workers remain
in-process native Pi workers; the data child is not an OS sandbox. Only the parent
starts fixed canonical filesystem/Git publication actions, immediately after current authority
checks. The child cannot publish, initialize canonical files, select argv or
receive a reusable publish grant. Initializing an absent root uses a
parent-exclusive create and durable intent; interrupted existing roots are
unavailable, never automatically repaired or reseeded. Normal Git identity and
hooks remain in effect. Already-started mutating Git/hooks drain on retirement;
retirement is not permission to finish journals or remove uncertain locks.

The shared management schema additionally advertises **ABI2-only**
`{action: "reconcile", target: "<operation UUID>", revision: "<plan SHA-256 digest>"}`.
ABI1 refuses this action and does not start ABI2. A fresh
primary owner can inspect/reconcile only that persisted operation: exact HEAD
ancestry/tree/ledger and index/worktree matter, not command exit or a stored stage.
Recovered plans never gain publish, chunk or resume capability. Unknown outcomes
retain evidence and block new canonical publication; no commit replay, lock stealing or
uncertain eviction is provided. A same-process executor drain reference, not a
PID or parent death, is required to establish quiescence. Observing the expected
commit alone does not authorize removal of its exact lock.

If an automatic writer is interrupted after its lock claim is recorded but before staging can start,
the original publisher can hand off that exact claim after all its work has joined. The primary
rechecks write authority for the original binding and reconciles without retrying the cancelled write.
Other Pi sessions can stay open. Ordinary foreground `input` and `before_agent_start` cancel only
`starting` or `running` writers and let an already-`integrating` local commit finish; explicit
primary `cancel`/`cleanup`, worker deadlines, and kernel retirement still cancel immediately, while
explicit foreground mutations (`remember`, `agent_memory_edit`, `agent_memory_commit`, `discard`,
`forget`, `rollback`, `init-project`, `migrate-v2`, `reflect`) wait for an in-flight `integrating`
commit before starting their own write. Graceful session teardown (`session_shutdown`,
`session_before_switch`, `session_before_fork`) settles an interrupted pre-staging claim and
unpublished prepare under still-current write authority before closing the controller, whereas
explicit kernel `/mh-memory retire` preserves its synchronous no-cleanup contract. Read-only Git
preflight (`git status --porcelain --untracked-files=no` and `git check-ignore`) validates clean
state before acquiring `.lock`, and foreground primary publish actions (`agent_memory_edit`,
`agent_memory_commit`, `remember`, `init-project`, `migrate-v2`, `integrate-proposal`, `forget`,
`rollback`) likewise settle their own interrupted pre-staging claims on abort without bypassing
authority. No such handoff is reconstructed after restart, a lost claim reply, or entry into
staging; it does not recover an older lock whose executor is unknown.

Revocation/crash during an operation-record CAS update can also retain its private `.cas` directory;
subsequent reconciliation refuses that collision rather than stealing it, even
when the expected commit is observable. There is no automatic CAS repair or
universal crash-recovery claim. Authorized committed reads and projection remain
HEAD-only while uncertain worktree/index, operation locks or orphan CAS entries
block canonical publication. An explicit primary edit/commit or `remember` can instead return
`{ savedProposal, committed: false }`: the new text is durable in a retained private proposal, **not**
in committed memory or the next prompt. Another authorized primary in the same project can read it with
`agent_memory_manage({ action: 'conflicts', target: savedProposal, path })`, even after restart. This
uses the existing retained conflict format and capacity bounds. There is no automatic replay: after the
block clears, compare the proposal with the then-current file before integrating.

For an explicitly selected ABI2 primary proposal, use:

```json
{"action":"integrate-proposal","target":"<savedProposal>","path":"<memory.md>","proposalHash":"<whole-file SHA-256 from conflicts>","revision":"<current HEAD>"}
```

This stages a fresh ordinary publication, not a replay of the blocked operation. Use existing exact
`reconcile` separately when appropriate; do not retry integration while drain, lock ownership or
publication availability is unknown. Only a same-project modern primary conflict with one non-deletion
overlay in current path scope and unchanged configuration qualifies. Index edits count as other files.
The current target must match the certified base (including source IDs), or already match the proposal
exactly. A repeat with fresh HEAD then reports `alreadyCurrent` without another commit. Overlaps,
forgotten content, and unsupported proposals require separate review; do not overwrite a newer file
with old bytes. Integration neither marks episodes reviewed nor discards the original proposal. A
successful new commit activates on the next primary request.

To append an explicit
note to its intended file, use `/mh-memory remember --path <memory.md> <note>`. A fresh primary read does not create a draft or obtain
a publication capability; an existing private draft retains its explicit snapshot
semantics and never reads partially published worktree bytes.

ABI2 also owns the exact prepare-to-publish interval before the child's first durable
operation-record write. Foreground input still cancels the writer immediately. If
preparation completes but its reply loses caller authority, only that controller's
actual pre-write ownership and terminal child response can establish that the exact
operation drained without ever admitting publication. With fresh authority bound to
the original runtime, root and generation, the parent may CAS-retire that unchanged
`prepared` record as `not_committed_dirty`, even while a different operation retains
the canonical lock. That proof settles only its own ownerless record and never
releases the other lock. It does not publish files, review episodes, delete the
proposal or grant replay. Once publication is admitted, only the existing
executor/reconciliation rules apply. Upgraded executors additionally record their actual
lifecycle before the first canonical lock mkdir. A sealed executor that never attempted
that mutation, or whose exact mkdir returned identity-bound `EEXIST`, may settle its own
ownerless operation as `not_committed_dirty` even if another writer advanced HEAD or
still owns the lock/worktree. This does not certify that other writer's outcome, remove
its lock, activate the proposal or permit replay. Post-mkdir errors never qualify.
Generic drain, absent lock, clean state and legacy journals cannot supply this proof. Changed records, lost authority/channel evidence,
and other controllers or restarted processes cannot adopt this preparation owner;
uncertain operations remain retained for same-operation inspection/recovery. An unchanged
HEAD/tree is not proof of a completed no-op publication: that success also requires
an actual drained publication executor, not a foreign prepared record.

Preparation also checks canonical lock presence before namespace reclamation and
again before creating a durable plan. An observed lock refuses preparation while
preserving the ready proposal instead of creating another journal blocker.
Namespace reclamation leaves journals and proposals in place while a lock is
observed. These authority-checked absence checks are advisory, not atomic exclusion:
absence grants nothing, and native exclusive acquisition plus exact contention
settlement still handle races. Draft reads and edits remain available under their
ordinary authority and revision fences.

Ordinary read-only engine requests (`projection`, `config`, `status`, `episodes`,
`conflicts`, `read`, `headRead`, `stats`, and `manage` with `doctor` or `palace`)
are completion-driven and caller-cancellable, without a fixed whole-request
30-second deadline. Explicit `offlineCertify` remains completion-driven too.
All other engine methods retain their 30-second deadline, including mutation and
publication helpers (`chunk` and `fence` included). Cancellation of an active
request still waits for the child to drain; it does not restart/replay the channel
or prove quiescence immediately. A slow read can therefore delay queued work.
Current authority, revision/branch fencing, resource/transport limits and per-Git
bounds remain in effect. This changes no stored data, capacity, publication rule,
permission or native writer's separate 240-second lease.

Engine status reports only newly observed native attempt metadata.
`latestAttempt` is null when absent or invalidated; unknown progress and
unobserved tool ends remain null. It does not inspect historical private attempts,
prove provider execution or establish successful semantic learning.
Optional ephemeral ABI2 `latestAttempt.timing` starts at the authenticated child's
`before_agent_start`: monotonic elapsed milliseconds, observed tool-wall interval
union, and unclassified remainder (not provider latency). Missing/unpaired or
bounded-overflow tool observations mark it incomplete and the remainder null.
Timing freezes at terminal observation/cancellation; it excludes later publication
work. Only bounded active call IDs are held transiently; no payload, tool name,
path, result, log or persistent telemetry is collected. Authority, readiness and
deadlines are unchanged; ABI1 is unchanged.

Disposable fixtures cover representative abrupt parent exits before canonical
start, after staging and after HEAD observation; late-journal authority loss,
parent-directory fsync failure, and genuine running native-child retirement with
an overlapping replacement generation. These are finite source/SDK fault cases,
not arbitrary OS/hardware crash guarantees or orphan-lock repair. Final aggregate
checks, independent QA and responsiveness/I/O measurements are separate gates. Facade blob counters do not prove zero unchanged
OS/Git body reads: index refresh and ordinary hooks may read worktree content.
No installed activation, latency/RAM improvement, rendered quality, full Letta
parity or learning acceptance follows from these source contracts.

## Episode admission and offline recovery (ABI2)

Upgraded ABI2 writers serialize the complete fresh-ledger, reviewed/forgotten cleanup,
capacity-count and create sequence with a separate `.episodes/.admission` mutex. The
publication `.lock` is unchanged. Duplicate IDs remain byte-idempotent, including at
256 files; changed bytes refuse. Contention retries at most 80 attempts with 25-ms
spacing, then fails closed. Anonymous, partial-owner and uncertain-release locks are
never stolen by PID, age or a normal request. Acquisition retains a kernel-visible
`.episodes` directory descriptor **before mkdir through final unwind**, including the
mkdir-to-owner seam. Startup provisions no lock and existing layouts need no migration.

This guarantee requires **all episode writers to use the upgraded ABI2 implementation**.
Old ABI2 controllers and ABI1 writers do not participate and cannot be constrained by
this mutex. Close all cooperating sessions/controllers before deploying the upgrade;
source checks or installing files do not prove that old writers have stopped. Already
over-capacity or ambiguous stores remain HOLD; recovery never deletes unreviewed episodes
to make a bound pass.

The separate explicit `scripts/cli/memory-maintenance.mjs --episodes` selector uses the existing
idle ephemeral primary offline owner: exact-root PSS authority is rechecked throughout,
with the same affirmative known-profile-closed/no-new-cooperative-writers assurance and
fixed system `lsof` tree-FD/cwd inspection. Episode recovery also requires an idle
controller and does not exempt that controller's child from the holder check (it does
not need publication certification). Anonymous locks are **not evidence of death**.
An upgraded writer still suspended anywhere after acquisition began retains the directory
handle and blocks recovery. `lsof` alone is not quiescence or a dormant/hostile same-user
process guarantee; the explicit offline closure assurance remains mandatory. Never kill
or steal a suspected writer to satisfy this procedure.

`--episodes --inspect` returns only counts, a target and exact metadata fingerprint.
`--episodes --apply --offline --target <target> --expect <fingerprint>` requires that
reviewed pair. It creates a durable `.episodes/.admission-recovery` checkpoint, which
blocks new upgraded admissions. It preserves incomplete owner bytes and directory identity,
and quarantines the exact lock rather than unlinking it. Recognized episode temp files
are copied to new private inodes and synced **before** their exact original links are
removed. A recognized temp/canonical hardlink pair retains the canonical inode and bytes,
returning its link count to one; moving the temp link alone would not restore readability.
No canonical episode is deleted or rewritten, and no episode text, owner text, root path
or raw private error is returned.

After interruption, use the same `--episodes --inspect` and then explicit
`--episodes --resume --offline --target <target> --expect <fingerprint>`. If interruption
preceded a complete plan (empty checkpoint or partial plan write), inspection instead
returns a new review for explicit `--apply`; the partial bytes are retained. Complete
plans resume after copy, unlink, lock quarantine and final rename without replaying
admission. Completed quarantine is retained at `.episodes/.admission-recovered-<fingerprint>`;
resume can acknowledge completion after a lost response. This is admission recovery, not
publication recovery, a live lock release, root migration or secure history erasure.

Recovery bounds are 256 canonical episodes, 256 recognized temps, fewer than 32 prior
quarantines, 16 incomplete pre-plan writes and 32 in-plan partial writes. Episode/owner
files are capped at 16 KiB and checkpoint/partial metadata at 256 KiB. Unknown entries,
external or mismatched hardlinks, changed identities, exhausted bounds and other pending
offline maintenance refuse without deleting evidence. No automatic quarantine pruning
or general-purpose repair is provided.

## Destructive offline reset (ABI2)

The separate native [`scripts/cli/memory-maintenance.mjs --reset` operator](bootstrap.md#destructive-reset-separate-human-authorization)
requires explicit human authorization to destroy the entire canonical standard
`<agentDir>/memory`, **without any backup or reinitialization**. It is not recovery,
retirement, migration or logical forgetting. Existing recovery/retirement paths are
unchanged. No source/startup action selects or performs it.

`agent_memory_manage` actions `offline-reset-inspect` and `offline-reset` are available
only to the registered ephemeral headless offline primary, with current manager,
generation, exact-root PSS/DATA and per-target authority. Normal model calls, native
children and persistent primary sessions cannot use this entry. Inspection returns
only bounded root identity, opaque target/fingerprint, counts, presence state and
`backupCreated:false`; no paths or corpus. Every hidden/untracked file and Git byte is
included, including any old recovery archive. Symlinks, hardlinked files, special
files, unsafe ownership, excessive inventory, changed bytes/selection/settings and
uncertain kernel-holder checks refuse. Required installation metadata must be valid;
corpus/journal completeness is deliberately not a prerequisite for destroying a
partially deleted tree. A present tree is always labelled
`present-unvalidated-or-partial`, never certified healthy or recovered.

Apply additionally requires exact reviewed `target`, `revision`,
`offline='known-profile-closed-no-cooperative-writers-start'` and
`destruction='destroy-entire-standard-memory-root-no-backup'` (CLI
`--apply --offline --destroy-no-backup`). It re-inventories full bytes, revalidates
selection/settings and current authority, and runs fixed system `lsof` immediately
before deletion. No holder is allowed, including the current process. Cooperative
closure/no-new-writers assurance is mandatory; this is not a hostile same-user OS
sandbox. Only reviewed entries are unlinked; directories use nonrecursive removal,
so newly appearing children refuse rather than being silently destroyed.

No archive, rename, checkpoint, tombstone, retained Git history or replacement store
is created. Sessions, profile selection/settings, source and siblings remain untouched.
Interruption can leave an arbitrary subset of the root. Fresh inspect and newly
reviewed exact apply can complete deletion even after config or journals are gone;
there is no replay of an old fingerprint. Success requires root absence. A subsequent
status reports `absent-uninitialized`, `initialized:false`, no lock and no pending
operation. Startup and status do not initialize it. Later explicit initialization is
a separate action, not part of reset.

## Explicit offline maintenance recovery

This separate ABI2 owner operation handles one exact interrupted publication: a
typed `unknown` operation with its retained lock, a terminal
`not_committed_dirty` operation whose lock has already been released, or a verified
committed publication whose exact owner lock remains retained. The Git index
must remain clean. Every worktree mutation, deletion and staging path must bind to
the selected operation's immutable plan, expected hash and size; unrelated dirty
paths refuse recovery. Ordinary publication, policy and same-process reconciliation
retain their existing rules. Recovery never replays the commit or claims executor
drain. Its durable disposition records either **“manually adopted; prior outcome
unknown”** or **“manually recovered; not committed dirty”** without fabricating a
committed outcome. For an exact `unknown` operation, unrelated direct empty
UUID staging directories do not block recovery: they remain unchanged in place
and in the full archive. Unrelated nonempty, nested or untyped staging still
refuses recovery.

Use the explicit [offline operator CLI](bootstrap.md#offline-memory-operator), not
an ordinary persistent Main/model session. Root requires a genuine bound native
primary with no UI and no session file, current generation, canonical management
tool provenance, and existing exact winning-surface `agent_memory_manage` plus
`managed_memory_<sha256(root)>` authority. Wildcard/session rules alone, children and denied
physical paths cannot authorize it. Loading or calling it grants nothing. The CLI
uses public SDK `SessionManager.inMemory`, empty in-memory credentials and Faux
transport with external fetch forbidden; it changes no profile, route, role,
auth, model, permission, session or Git identity/hook settings.

The operator must explicitly assure that known sessions for this profile are
closed and no cooperative external writers will start during the window.
`--offline` records that assurance, **not proof**. A fixed public system `lsof`
is an additional optional maintenance prerequisite: `/usr/sbin/lsof` on macOS,
`/usr/bin/lsof` on Linux. Bounded kernel Root-tree FD/cwd inspection includes
`.git` and detached holders even when their launcher is gone or their cwd moved
elsewhere. Unexpected holders, warnings, unsupported systems, incomplete output
or changing inventory stop the operation; it never kills holders. Only its actual
operator process and actual data-controller child are exempt, not caller PID
lists. This is cooperative offline maintenance, not a hostile same-user OS sandbox
or a new way to infer lost executor drain.

The same inspect/apply/resume transaction also accepts one strictly ownerless
prepared operation (`owner: null`, receipt exactly `prepared`, sequence zero) or
one claimed pre-staging `locked-prepared` operation (`sequence: 0` with `owner: null`,
or `sequence: 1` with `owner` matching `.lock/owner.json`), with prepared HEAD,
config, ledger and retained ready-proposal bindings unchanged. Locked prepared
recovery accepts prior terminal (`reconciled_committed` / `not_committed_dirty`)
journal history and unrelated direct empty UUID staging directories while still
refusing additional unresolved journals, nonempty or nested staging, CAS evidence,
dirty index/worktree (including paths hidden from status) and untracked native
orphans. Ownerless prepared still refuses any lock, CAS, operation staging,
untracked native orphan or additional unresolved operation. Ambiguous prepared
state is not reclassified as terminal dirty. The existing
explicit cooperative offline assurance is still required; absence of a holder
alone is not proof of quiescence or lost executor drain. No owner identity or
executor receipt is fabricated. The original journal (and bound lock when
locked) is archived and quarantined,
the ready proposal is preserved in the snapshot and marked `conflict` in the
active namespace, and completion reports `manually-retired-ownerless-prepared` or
`manually-retired-locked-prepared`.
This is offline admission recovery, not evidence that a previously dispatched
executor completed, a live-profile recovery instruction, or hostile-process
exclusion. The same exact-root authority, revision CAS, copied full archive,
marker and explicit reviewed crash-resume protocol below apply.

The same transaction also accepts exactly one retained `reconciled_committed`
lock-owner journal plus one independently bound, ownerless `unknown` journal whose
plan starts at actual HEAD and whose ready proposal remains intact. The terminal
record must match actual HEAD ancestry, tree, ledger, configuration and committed
file hashes; its stored receipt alone is insufficient. This case requires clean
tracked/index bytes and no native orphan or additional operation. Canonical root
paths and both root/lock inodes must match. A consistent historical-to-current
device-only identity mapping is accepted **only in this offline classifier**;
inode/path drift or inconsistent device mappings refuse. Device renumbering is a
possible explanation, not a proven cause or an online identity exception.

Inspection adds one classified `retainedCommittedOwner` field containing the
historical root identity and terminal operation binding. The ordinary target and
operation fields identify the ownerless unknown; `owner` identifies the retained
terminal lock owner. Both records, historical/current identities, exact lock bytes
and the complete inventory participate in the reviewed fingerprint and all archive,
checkpoint and resume checks. Only the exact lock, both journals and their relevant
staging/empty CAS artifacts are quarantined. Unrelated empty staging directories
remain unchanged in place and in the full archive; they are neither blockers nor
selected artifacts in this clean composite. Unrelated nonempty or file staging
still refuses recovery. Stored identities are never rewritten; the full archive
retains original records. HEAD, config, raw index and knowledge
remain unchanged. The unknown proposal becomes `conflict`, and completion still
reports `manually-adopted-prior-outcome-unknown`, never a prior executor, no-op or
committed outcome for that unknown operation.

A retained committed lock owner also has a standalone case, without an ownerless
unknown. Inspection reports `priorOutcome: retained-committed`; its target and
operation identify that committed owner, and `retainedCommittedOwner.kind` is
`terminal-lock-owner`. The exact current root and lock identities must match; this
case does not accept device-only drift. Full HEAD ancestry/tree, clean tracked/index
bytes, ledger, configuration and proposal bindings are independently checked. Other
terminal journals remain unchanged; additional unresolved operations, unrelated CAS
and unrelated nonempty or ambiguous staging refuse. The same archive-before-quarantine,
cooperative offline assurance, holder inspection and reviewed resume gates apply.
Only the bound lock, journal and related staging/empty CAS artifacts move. HEAD,
config, raw index, corpus and the original ready or committed proposal bytes/state
remain unchanged; no proposal becomes a conflict. Completion reports
`manually-retired-retained-committed`, not recovered executor drain or a replayed
publication. This is a recovery classification, not proof that a live native writer
can now publish; that requires a separate guarded write/publication check.

The standalone path also accepts a journal interrupted at `head_observed` when
it can independently prove that a new HEAD contains exactly the planned changes.
This proves the committed state, not which process created the commit. Inspection
identifies `retainedCommittedOwner.kind: head-observed-lock-owner`. It checks the single
parent, planned tree, ledger and file hashes against a clean HEAD, index and
worktree, and binds the exact lock and proposal. The stage alone is not evidence
of a commit; an unchanged HEAD or another unresolved operation refuses this path.
This offline case also accepts consistent device-number drift with both root and
lock inodes unchanged. Original evidence is archived and quarantined without
replay or a dependency on the original executor. The same offline assurance,
authority and holder checks still apply.

A separate composite handles that verified committed owner plus exactly one
ownerless `prepared` operation at actual HEAD: sequence zero, receipt exactly
`prepared`, unchanged config/ledger and an intact ready proposal. Inspection reports
`priorOutcome: retained-committed-prepared`; its target identifies the prepared
operation, with `retainedCommittedOwner.kind: terminal-lock-owner-with-ownerless-prepared`.
Other journals must be terminal and remain unchanged. Exact current root/lock
identities are required, without the older composite's device-only exception.
Any CAS or prepared-target staging refuses. The verified committed owner's typed,
empty staging directory may be archived and quarantined; nonempty or nested owner
staging and unrelated staging ambiguity refuse.

The full independent archive, authority, clean-state, holder, cooperative offline
assurance and reviewed resume gates remain mandatory. Only the exact lock and the
two selected journals/bound artifacts move; the committed owner's proposal remains
byte-for-byte unchanged. The prepared proposal is archived before becoming a
conflict in the active namespace, never relabelled `unknown` or replayed.
Completion reports `manually-retired-retained-committed-prepared`; HEAD, config,
raw index and committed knowledge stay unchanged.

The same explicit offline transaction also accepts one ownerless `unknown` operation
without a lock when its exact current root identity, unchanged configuration and hash-bound
ready proposal remain intact, and its prepared HEAD is a proven ancestor of a later clean,
owner-certified current HEAD. This is not an online outcome inference: all original bytes
are archived, only the bound journal/CAS/staging blockers are quarantined, the proposal
becomes `conflict`, and disposition remains `manually-adopted-prior-outcome-unknown`.
Later commits, config and raw index stay unchanged. Unrelated direct empty UUID staging
directories remain in place and in the archive, as in the clean composite above;
files, nonempty or nested staging ambiguity refuse. Matching inventory, archive,
ancestry, authority and explicit reviewed resume checks remain mandatory.

Read-only `offline-inspect` returns bounded fingerprints, full HEAD, typed owner
identity (or null for strictly classified ownerless prepared/unknown state), operation immutable hash/sequence, artifact paths and active journal,
draft, legacy-view, staging and uncertain-admission counts; never corpus, raw
configuration or proposal bodies. Apply requires that exact reviewed target and
fingerprint. All Root file bytes (including raw Git index/config, Core/index,
ledger, drafts/blobs, journals/CAS, ignored/untracked files and complete Git
objects/refs/reflogs) participate, not merely porcelain/status. Capacity is not GC:
64 remaining journal entries or 64 active draft-directory entries block recovery.
Pending views are never evicted to pass an admission limit. Operation journals use
the same 8-MiB record bound as the online engine and ledger reads use the configured
512-KiB ledger limit.

Before any restoration or quarantine, the owner durably creates and independently
verifies a streamed, copied (not hardlinked) **full private byte archive** under
`<root>/.views/.maintenance/<transaction>/snapshot`. The coordination marker and
`<root>/.views/.maintenance` (including earlier archives) are excluded from new
snapshots so repeated recoveries stay linear and earlier archives remain untouched
in place, while legacy checkpoints created with embedded prior archives remain
resumable. Existing `.views/.maintenance` directories still require private non-link
directory checks before scanning. Fixed ceilings are 131,072 inventory entries, 8 GiB total, 256 MiB
per file and 64 MiB for the private recovery plan. Links, special files,
external/incomplete Git object storage, resource failure, revocation or changed
source bytes refuse. It rechecks the full source fingerprint and kernel holders
after archive verification and before mutation. No sibling-directory grant,
`git archive` or private corpus stdout is used.

The durable `<root>/.views/.maintenance-active.json` marker blocks new ordinary
memory writes/admissions at Root, including installation after `.lock` moves.
Authorized status, committed reads and projection remain possible. Only the
validated ephemeral maintenance owner bypasses that coordination barrier, not
PSS or current-generation/branch checks. Exact reviewed lock, journal/CAS and operation staging are moved into the private
workspace's inert `quarantine`, outside active namespaces. Tracked operation paths
are restored from HEAD; only untracked writes introduced by the exact plan are
removed. Every reviewed tracked path is revalidated, set to private mode and
fsynced on each recovery or resume, including paths Git already reports clean.
This closes interruptions between content restoration and permission repair.
Original interrupted bytes remain in the verified archive. A ready proposal stays
private and its active manifest becomes `conflict` for ordinary explicit
recertified recovery; no proposal or memory HEAD is activated.

The owner verifies archive/quarantine completeness, unchanged canonical bytes,
HEAD and raw index/config, clean active Git state, remaining typed terminal
journals/capacity, and cold committed certification through the existing data
engine. That dedicated offline certification remains cancellable and
revision/permission fenced and completion-driven, like the ordinary read-only
engine methods; mutation/publication engine methods retain their 30-second deadline. The explicit operator also has
no fixed wall-clock kill: resource ceilings, per-Git and holder-inspection bounds,
process/output bounds and operator cancellation remain, while a valid large
archive is allowed to finish naturally. It persists `completed` before releasing
the marker. The operator returns that validated maintenance receipt directly; it
does not add a post-operation ordinary status/projection request that could turn
a completed mutation into an ambiguous timeout. When `stderr` is an interactive TTY,
the CLI also prints bounded closed-schema progress lines (`phase`, `completed`, `total`,
with zero paths or private payloads) delivered over IPC; `stdout` remains strict JSON
and non-TTY `stderr` remains strict JSON diagnostics. Loaded-runtime verification is a
separate gate. A crash, unknown checkpoint or permission loss retains evidence and
the barrier. Inspect again,
review the new checkpoint fingerprint, then explicitly `offline-resume`; there is
no automatic replay or rollback. Incomplete/malformed checkpoints that cannot be
verified stay blocked for owner review. Maintenance never deletes archives
automatically; any later owner-authorized snapshot cleanup is a separate destructive
operation after HEAD, Git cleanliness and doctor health are reverified. Receipts
are source-operation evidence, not semantic recovery, installed activation or
human acceptance.

### Terminal draft archive

A separate opt-in on the same operator, `scripts/cli/memory-maintenance.mjs --drafts`,
archives retained ABI2 draft manifests that are strictly `cancelled` or
`committed`, have an empty overlay, and are not referenced by a parsed journal.
Open, ready, conflict, dirty, malformed, journal-referenced and unstable
manifests stay in the active draft directory. If any journal record or draft
manifest is unreadable or changes between reads, the candidate set is empty and
nothing is moved. This does not use the interrupted-publication plan or its
ready-proposal finish. Existing `--inspect`, `--apply` and `--resume` behavior
without `--drafts` is unchanged. `--rollback` requires `--drafts`.

Inspect binds one fingerprint of HEAD, root identity, config, ledger hash,
journal hashes and every current draft manifest hash, plus the candidate-set
fingerprint. Apply requires that exact pair, `--offline`, and the same
cooperative `lsof` holder check. The fixed system `lsof` plus the operator's
known-profile-closed assurance is accepted cooperative exclusion. It is not a
guarantee against a dormant same-user process, a hostile process, or a holder
that is not visible as a Root-tree file descriptor or cwd. Holder inspection
exempts only this operator process and the data-controller child it actually
holds (`engine.pid`). Another session's data child is not exempt. The
known-profile-closed and no-new-writers statement is the operator's cooperative
assurance, not a sensor. Same-process archive, resume and rollback also take
one in-process root-inode map entry from load through marker release. A second
operation in that process fails while the entry is held. The map is not a
cross-process lock and is not recovered after the process exits.

The snapshot copies only those candidate manifest bytes, streamed and fsynced,
not the corpus, overlay blobs, ledger, journals, Git objects or earlier
maintenance archives. The marker is hardlinked into place only after its full
bytes are written and fsynced in one `maintenance-marker-<uuid>.partial` file.
An interruption before that link leaves no marker. If the process stops after
the link and before unlinking that temp, the marker inode has two names and
ordinary path protection refuses it. Read-only `--drafts --inspect` validates
that pair and returns the checkpoint without unlinking either name. A write
resume or rollback unlinks only that temp after the in-process owner is held,
authority passes, holder inspection passes, and the reviewed target and
fingerprint match. The temp must be a regular private file, the same device
and inode as the marker, link count exactly two, and both names must carry the
same bytes of the immutable `{ version: 1, id }` marker. Any other shape,
count, or hash keeps both names. An unstable manifest, including one read that
changes beside a stable terminal manifest, makes the inventory inexact and the
candidate set empty. A completed resume rechecks holders, root
identity, config, ledger, journal readability, HEAD, plan identity and snapshot
bytes before it releases the marker. The marker is created only after that
snapshot verifies. Public Node does not expose `RENAME_NOREPLACE` or
`renamex_np`. Each candidate move uses `COPYFILE_EXCL`, which fails when the
destination exists, then unlinks the source only after the copy hash matches.
That is not an atomic rename. A crash after the copy and before the source
unlink leaves both names. Resume keeps the marker and does not delete or
replace either name; removing one is a separate operator recovery, not an
automatic guess. Identity, authority, `lsof` and HEAD are rechecked before
the moves. An unknown result keeps the marker. There is no automatic replay.

After a finished exclusive copy, explicit `--resume` continues only when each
candidate is in exactly one of the original path or the quarantine and the
bytes match the snapshot. Explicit `--rollback` copies a candidate back only
when its original path is absent; `COPYFILE_EXCL` fails if that path exists.
Both or neither, or bytes that differ, keep the marker. The snapshot remains
as the rollback proof. Same-root restoration puts the manifest back at its
original draft path for the existing owner. It does not activate a proposal or
change HEAD.

### Explicit reversible clean-open parking

`scripts/cli/memory-maintenance.mjs --drafts --park-open` is a distinct offline opt-in, not
terminal archival and never admission-time cleanup. Inspect/apply accepts only
freshly stable, parsed `open` manifests with an empty overlay and no journal
reference. Ready, conflict, dirty, terminal, referenced and unknown records stay
in place. Age/deadline is not eligibility. The same reviewed inventory, current
exact-root authority, cooperative exclusion, snapshot/quarantine and recovery
marker described above apply. Manifest bytes, mode, `open` state, base and deadline
are preserved; nothing is cancelled, committed, or registered as a live handle.

Each candidate must have a base reachable from canonical HEAD. Parking certifies
its committed ledger, scoped reference set, object IDs and blob hashes/sizes.
There are no new Git refs, object copies, retention owners or ledger edits. Normal
append-only history keeps that base reachable. External history rewriting, object
loss or a base that cannot be certified fails closed rather than repairing Git.
Snapshots retain the manifest, not an independent Git backup.

After successful completion and marker release, explicitly inspect the opaque
parking transaction with `--drafts --restore --inspect --target <parking-UUID>`.
Apply uses `--drafts --restore --apply --offline`, that UUID, and the newly reviewed
`--expect` fingerprint. Restoration requires every original destination absent,
verified snapshot/quarantine bytes and base, and enough room for the entire set
within the 64-draft limit. The original root identity and parking evidence must
still match, but later successful publication/adoption does not pin restoration
to the old HEAD, ledger, journal or retained rows. A fresh inspection binds the
current inventory. Apply revalidates it after preparing a separate restore
transaction with current HEAD/config/ledger/journal and retained-row fences,
verified candidate snapshots and private recovery copies. It restores the exact
old manifests without merging/rebasing their bases or changing subsequent state.
Changed inventory invalidates the reviewed receipt. Inspection and failed
preflight leave no new marker; incomplete preparatory copies remain evidence.

Interrupted parking retains its original transaction fences and uses
`--drafts --inspect`, then reviewed `--resume` or `--rollback` as above. A restore
transaction persists `rolling-back` before publishing its own marker. Read-only
inspection returns that new checkpoint UUID; recovery requires reviewed
`--rollback` and the restore transaction's fresh fences, not permission to follow
later changes during interruption. Before active restoration, the original
parking state records the restore transaction's claim. Recovery validates or
completes that same claim after a crash, including a crash just after marker
publication. The original parking plan, snapshot and quarantine remain intact;
only the restore transaction's own copies move. The source claim prevents repeat
restoration. Both-name copy interruptions remain blocked without guessing or
evidence deletion. Completed restoration retains evidence, never activates the
restored handles, and changes no draft terminal state.
No real-store invocation, profile activation, install or reload follows from these
source capabilities or synthetic tests.

## Experimental local Git/worktree service

Live publication remains the ABI1 and ABI2 behavior documented above. Installation
still selects ABI2 only through the private per-profile record, and an absent
record still retains ABI1. This section describes an approved experimental
replacement scaffold. It is not the live writer, live prompt, doctor,
Palace command, or installer path.

`createSyntheticLocalMemoryService` in `lib/agent-memory/local/service.ts` is a
single in-process coordinator. It creates its own bare repository at
`stateRoot/canonical.git` and may reopen only that repository when its identity
manifest matches. It does not adopt an arbitrary pre-existing Git repository.
Worker worktrees are linked to that bare repository. There is no parent checkout
and no `read-tree` reset. `initialFiles` seeds `main` only while the service is
creating that repository. An open that finds that bare repository and its identity
manifest, but not a seeded `refs/heads/main`, fails closed. The service does not
reseed it. Restoring that repository is an explicit repair by its owner. A
private-root import is a separate authorized step
and is not implemented here.

The trust boundary is a cooperative current-version service process. Every
startup, recovery-bearing read, mutation, callback, publication, cleanup and
migration operation first creates one exclusive sibling
`<stateRoot>.operation-claim`. It binds a random operation token to the root's
device/inode and existing version-1 service nonce. Another current-version
process refuses before reconciliation or mutation. Existing, partial, malformed
or dead-owner claims are never stolen by PID, age or parent death. Only the exact
holder removes the claim; root/meta replacement, forced Git interruption or a
failed release leaves it blocking. Different roots remain independent. A crash
can therefore make a synthetic root unavailable until a separately reviewed
recovery mechanism exists.

Another same-user process that ignores the protocol or edits `canonical.git`,
service state, claim or worktree metadata remains outside the product contract.
This is not mixed-version or hostile same-user protection. Transcript text and
worker file writes stay untrusted: paths are checked with `lstat` and
`O_NOFOLLOW`, Git commands use a fixed argument list and bounded output, and
publication is the bare `refs/heads/main` ref. Refusing a symlink or hard link
that is already present is not protection against an ancestor directory being
swapped during the write. Public Node has no `openat`, so that race is outside
this contract. A pending commit is published only when its parent count and tree
match the worker commit and expected parent. Durable job records still support
restart only after the root has no retained claim; no automatic stale-claim
recovery is provided.

Synthetic Phase C adds a trajectory owner and a deterministic maintenance
worker on that coordinator. The harness passes an explicit public-session entry
array. The service does not read Pi session files, private memory, transcripts,
reasoning, credentials, `.agent-state`, or a live profile. Each entry carries a
session id, branch id, ordered entry id, role (`user`, `assistant`, or `tool`),
bounded text, and timestamp. One contiguous review range starts after that
branch's watermark. The immutable snapshot, digest, and job kind (`ordinary` or
`reflection`) are stored on the job record itself. Duplicate ids, non-monotonic
order, and a branch or session mismatch are refused. Text past the entry bound
is truncated explicitly. The first entry that does not fit the range budget, and
every entry after it, stays deferred. The watermark never advances past omitted
text. A compaction boundary does not drop an unreviewed pre-compaction prefix.
Forks keep separate watermarks. Settlement of one branch does not gate committed
reads or ordinary jobs.

`off`, `compaction`, and `step-count` are synthetic constructor config. They do
not change installer defaults or the live reflection policy. The branch
watermark advances only after the matching maintenance job is `integrated` or a
verified `noop`. A failed reflection job can be retried explicitly with the same
snapshot. `repair-needed` keeps that snapshot; resume/retry cannot resolve it.
[R5 recovery](letta-parity-r5.md) adds explicit synthetic `repair`/`abandon`
methods with terminal `repaired`/`abandoned` records, retained conflict evidence
and **no watermark advancement**, including successful repair. A fresh eligible
reflection can review the released range from the unchanged watermark only with
captured-range coverage. A no-op advances once. Restart reads the stored snapshot
and digest; it does not duplicate a still-held attempt.

The deterministic worker receives the bounded range as untrusted data and a
worktree adapter for read, list, search, write, edit, delete, and rename. It
has no shell, Git handle, network, credentials, absolute path or claim token.
Ordinary workers receive only the job id and the same fenced write operation;
the production callback no longer receives a raw worktree path. Every adapter
method checks a per-callback capability before filesystem I/O. The capability
is revoked in an inner `finally` before staging, failure recording, publication
or claim release, so a retained method cannot mutate after its callback settles.
This confines the supplied API; arbitrary JavaScript that independently obtains
filesystem authority is not an operating-system sandbox. The adapter refuses
`.git`, symlink traversal and paths outside the worktree. The coordinator remains
the only Git publisher. There is no installed role descriptor. Reopening this
service for reflection requires the same synthetic policy and maintenance
callback. This path is not live and is not selected by installation.

The [R3 trajectory contract](letta-parity-r3.md) refines this synthetic path:
`step-count` counts only caller-finalized assistant rows after the settled
watermark. Threshold 25 is supported independently of eight-entry/1024-byte
worker chunks, within a 128-entry input bound. Settled chunks drain only their
captured omitted-ID prefix without retriggering; late tails wait for a fresh
trigger. Held snapshots ignore later tails but reject captured-prefix identity
changes. Native secret detection replaces a whole matching row before UTF-8
truncation; the existing `truncated` metadata means redacted **or** truncated.
Omitted bodies are not persisted or integrity-bound, only their IDs. Receipts
add bounded, non-persisted progress counts. Replay is immutable, branch/job/digest
bound and non-executing; it never settles or launches work. None of this changes
live settings, installed reflection or the roadmap's parity scores.

Phase D adds an optional model maintenance adapter in
`lib/agent-memory/local/model-worker.ts`. A caller may pass it as the synthetic
maintenance callback. Each job launches one isolated public SDK session with an
in-memory transcript, an empty disposable working directory, and only the
confined workspace tools. The adapter does not read credentials, provider
catalogs, Pi sessions, or a live profile. Extension, kernel, installer, and
package-manifest code do not import it. It does not use a subagent role
descriptor. `maxPromptBytes` counts only the rendered trajectory prompt, not the
whole model context. Assistant text, tool-call count, serialized tool
arguments, complete call bytes (tool name plus arguments), and tool-result
text have separate aggregate caps. A bounded
deadline aborts that public session cooperatively; it is not an operating-system
kill, and the supplied runtime is expected to honor the abort. The worker waits
until that prompt settles before it returns. Final classification uses the
session's authoritative messages. Timeout outranks overflow, provider, and
cancelled, and those outrank a later generic tool error. The fixed categories
are malformed, overflow, cancelled, timeout, provider, and cleanup. Thinking
content in a thinking-off session is malformed. Ordinary final text with no file writes remains a no-op.
Those failures throw, so the existing job becomes `failed` and the watermark
stays put until an explicit retry of that same snapshot. `repair-needed`
requires explicit coordinator repair or abandonment; neither consumes trajectory.
Synthetic function
callbacks remain valid. This adapter is not selected by installation and does
not publish.

Phase E adds a disconnected committed projection and explicit `Memory(path)`
reads on this same coordinator. `compilePrompt`, `readMemory`, and `listMemory`
resolve `refs/heads/main` to one commit, then read only that commit's objects.
They do not read a reflection worktree, an unintegrated job, a private draft,
or the process working directory. A later integration is visible on the next
call. A prompt string that has already been returned stays as it was. Reopening
the service and compiling the same commit returns the same prompt bytes. There
is no cache and no profile reload.

The automatic prompt keeps exact text for committed `Core.md`, `index.md`, and,
when that blob is a regular file, `system/persona.md`. Passing a project id also
includes that project's `system/overview.md` and `system/conventions.md` when
those regular blobs exist. This matches the live always-loaded set: Core, index,
persona, and only the named project's overview and conventions. `system/human/**`,
reference files, other project files, and every other committed file stay
deferred. The projection does not summarize them. It lists at most 32 deferred
paths and reports the true total when more remain. Missing `Core.md` or
`index.md`, or a compact owner that is a symlink, submodule, or non-regular
file, fails the projection. An optional compact owner that is simply absent is
named in `absent`.

| Bound | Value |
| --- | --- |
| Prompt file text | 8192 source bytes |
| Prompt JSON | 48 KiB |
| Deferred and blocked path lists | 32 |
| Directory page | 32 immediate children |
| `Memory(path)` text | 8192 bytes |
| `Memory(path)` byte offset | at most 262144, and not past the blob |

Truncation keeps an exact UTF-8 prefix and reports `bytes`, `returnedBytes`, and
`truncated: true`. A directory page is sorted by relative path. `nextOffset` is
present only when later entries remain. `truncated` on that page means the same
thing. Only mode `100644` blobs are text. Symlinks, submodules, and any other
mode fail a read and are not followed. A directory listing may name them with
kind `symlink`, `submodule`, or `special`, without a target or blob id. Paths
are portable and relative: an absolute path, a `..` segment, NUL, or a backslash
is refused. With a project id, another project's `projects/`, `deferred/`, or
non-legacy `archives/` path is refused. Results carry the commit id and relative
paths. They do not carry absolute paths, blob ids, or symlink targets.

A tree listing that exceeds the existing 1 MiB Git output bound fails closed.
Missing paths, a non-commit or malformed object, a replaced service identity, and
an interrupted integration that has not moved `refs/heads/main` also fail closed
or continue to show the last published commit. Errors stay on fixed sentences
such as `Local memory path refused`, `Local memory projection refused`,
`Local memory repository refused`, and `Local Git object refused`.

Extension, kernel, installer, and profile code do not import this layer. It does
not call a provider, publish, or select installation.

Phase F adds logical forgetting on this same coordinator. The durable record
is `forgetting.json` in the service state directory. Workers cannot edit it.
The record is version 1, bounded to 4096 paths, 4096 blob ids, and 4096
sources, and at most 512 KiB. Its digest is a SHA-256 of the canonical
policy. An empty record is written only during the constructor's initial
setup of a new repository. After that setup, a missing record fails closed
on the same service instance and on reopen. It is not recreated empty.
A malformed or digest-mismatched record also fails closed with
`Local memory forgetting refused`. A well-formed replacement by another
same-user process remains outside this trust boundary.

`importTombstones` accepts one snapshot shaped for a later canonical import:
source revision, digest, exact relative paths, Git blob ids, and source
identities. The snapshot digest is checked. The same snapshot is idempotent.
A different snapshot with a stale expected policy revision or digest throws
`Local memory forgetting stale`. A different snapshot presented with the
current revision and digest throws `Local memory forgetting conflict`.
`Core.md` and `index.md` cannot be path exclusions, and publication does not
delete them. A blob id that is the current text of either required owner is
refused. An older blob id may be imported after those files change. The call
does not read a private memory root.

When matching files are on current `main`, import writes a removal commit
whose parent is that `main`, then moves `refs/heads/main` to it. The parent
stays reachable. There is no history rewrite and no claim of secure erasure.
The record stores the source revision, source digest, prior `main`, and
removal commit. If the process stops after that record is durable and before
the ref moves, the next call on that service, including a reopen, finishes
the same removal. Forgotten
paths and exact blob ids are then absent from published `main`.

The same policy filters later reads. Worktrees hide matching files before a
worker or model maintenance callback runs. A required owner whose blob is
forbidden is not deleted. The worktree file is replaced with a non-forbidden
blob from the import's removal commit or prior `main` when that blob exists.
Decoding keeps a leading U+FEFF. The reconstructed text is written only when
its Git blob id matches that selected blob.
Otherwise the worker is not started. Workspace read, list, and search omit
forbidden bytes, including former Core and index text. Write, edit, and
rename of a tombstoned path, or of the exact tombstoned bytes, fail with
`Local memory forgetting refused`. While a tombstone policy is active, delete
and rename cannot remove `Core.md` or `index.md`. A worker may delete other
visible files. Deleting or renaming does not remove a tombstone. Staging
drops a forbidden path before commit, and a worker that tried to add one
fails without publishing it. Integration strips those paths and blob ids
from the published tree, including a merge of a commit made before the
import. If that cleaning leaves the current `main` tree unchanged, the
service still publishes a two-parent integration commit with that tree
through the pending update, so the worker commit stays an ancestor of the
recorded integration. `compilePrompt`, `readMemory`, `listMemory`, and
`readCommitted` apply the same filter even when `refs/heads/main` is moved
back to an older commit. A required owner whose current blob is forbidden
fails the projection or read closed instead of returning that text. Forgotten
paths are not listed as deferred, blocked, or absent. Results include policy
revision, digest, phase, and counts, not the forgotten paths or text.

Turns on one service stay serialized, and cooperative current-version processes
also share the root claim, so an import and a later integration do not publish a
mix of old and new policy. Extension, kernel, installer, and profile code do not
import this record. It does not call a provider or select installation.

This owner is not ABI3. Source loading does not construct it. Profiles, kernel
bindings, role descriptors, private memory roots, and `/mh-memory` commands do
not call it. Live adoption remains unauthorized. The lifecycle source test is
not installed or human acceptance.

Phase G adds a disconnected shadow adapter in `lib/agent-memory/local/migration.ts`.
It consumes one in-memory bundle assembled from `migration-export` pages plus the
active file bytes those pages identify. It checks the shared revision and ledger
digest, complete pages of at most 32 entries, portable unique paths, Core and index,
exact content hashes, and file-count and byte totals that fit the current corpus
(about 293 files and 3.8 MiB, inside the existing 1024-file and 8 MiB ceilings).
Every file also carries a committed-read envelope: `revision`, `currentRevision`,
`basis: "view-snapshot"` and `freshness: "current"`. The supplied text must hash
to that committed hash and to the export row. A private draft, stale read, mixed
revision, or altered text is refused. These envelopes and pages are caller-supplied
assertions, not authenticated source capture. The adapter validates self-consistency
only; it cannot observe a later source change. The caller must perform a final
canonical revision/currentRevision check immediately before shadow open through
the authorized source owner, refusing/recollecting on mismatch. This is not an
atomic cross-owner lock, provenance attestation or consent grant. Complete section
paging rejects gaps, overlaps, duplicates and extra empty terminal pages.
Forgotten paths and sources are removed before seed, including when the export
also listed them as active. Ambiguous, stale, or incomplete bundles fail closed.

The adapter creates only a fresh shadow state root. It seeds the remaining
committed files, installs the Phase F tombstone snapshot, and writes a
coordinator-owned receipt with the source revision, ledger and export digests,
config hash, file count, bytes, manifest hash, initial head, forgetting digest,
reviewed IDs, and the exact rollback identity. The receipt does not contain file
text or a private memory root. Before the receipt is written, the sorted path and
Git blob manifest of the seed must match the prepared bundle exactly. Reopening
the same complete bundle verifies that receipt, including the manifest, and returns
it unchanged. A different bundle, a replaced repository, an equal-length content
change, or a partial root that is not the recorded owner fails closed. An
interrupted create can be resumed when the owner identity and manifest still match.
Changing the root inode at the same path refuses open and rollback. Later forgetting
policy evolution makes the old bundle's receipt verification refuse rather than
resetting the policy or reseeding excluded bytes; version-1 receipts remain unchanged.
Do not retrieve forgotten content merely to infer historical blob tombstones.
Rollback waits on the migration turn and then holds the same sibling root claim
used by service operations. It renames only a quiescent owned root after two
checks: no queued, running, committed or repair-needed job, no pending publication,
and no ownership, progress or worktree residue, including a repair index/lock.
The claim remains held through quarantine rename and moved-inode verification,
then releases its original sibling path. A competing current-version opener
cannot reconcile the root mid-rollback. Integrated, noop, failed, repaired and
abandoned jobs may remain only after residue is gone. Public abandonment retains
evidence and publishes nothing; exact cleanup is separate. Existing service
handles then fail. A dead or poisoned claim blocks rollback rather than being
stolen. This is target quarantine only: not managed revision rollback, backup/restore,
prior-route restoration or authority cutover. Those active migration workflows remain
unavailable. The [R6 contract](letta-parity-r6.md) records prospective active
preview/apply identity, consent and receipt requirements, not an executable live
procedure.

A separate `scripts/cli/memory-rehearsal.mjs` source operator now provides only a fixed-synthetic
`preview → apply shadow → status → rollback/quarantine` journey using these owners.
See the [exact command/target/receipt contract](letta-parity-r6.md#fixed-synthetic-rehearsal-operator).
It requires a canonical explicit empty `shadow` child of a new dedicated disposable
parent and `--fixture r6-basic-v1`; no source/content/private-root/provider inputs or
profile fallback exist. Preview writes bounded sibling review metadata but leaves
target contents empty. Apply and rollback require exact reviewed operation/expect
identities inside the existing migration turn and root claim. A separate strict
64-KiB/16-event digest-chained record persists intent and terminal evidence without
changing migration.json v1. Terminal quarantine success and exact status/rollback
replay require the canonical non-symlink moved directory, its recorded device/inode
and matching migration owner/receipt identities and digests. Missing, replaced or
linked quarantines return unknown/refused without adoption or mutation. Public
results expose only an opaque `quarantineId`, not absolute paths. Exact retries
are idempotent when identity still agrees; interrupted intent and
post-rename-without-terminal evidence remain unknown. Retained claims block
automatic takeover. This promises only process-restart durability at verified
record boundaries, not whole-service power-loss atomicity, backup/restore or live
cutover. It is not installed R6-I/O/H or human acceptance.

Extension, kernel, installer, and profile code do not import this adapter. It
does not call a provider, publish, or select installation.

The existing Phase H work is a disconnected synthetic Palace HTML preview on this same
coordinator. `palacePreview` builds one metadata snapshot inside the service
turn, after that turn's recovery. The snapshot lists relative corpus paths,
canonical `refs/heads/main`, unpublished detached job work, job lifecycle,
visible conflict paths, synthetic publication, and read-only retry/resume
guidance. It does not include file text, excerpts, prompts, frontmatter, diffs,
reflection or trajectory text, job summaries, raw errors, ownership records,
worktree paths, or the state root. Forgotten corpus paths and forgotten
conflict paths stay omitted; a hidden conflict count may remain. Detached rows are unpublished `committed`, `repair-needed`, or `abandoned`
worker commits, or a running worktree that is still present. Abandonment keeps
the unpublished commit as historical evidence even after exact worktree cleanup.
Integrated, noop, repaired, and failed jobs are not detached work, and detached
work is not a Git branch or canonical Git commit history.
`repair-needed` cannot be advanced by resume/retry. The synthetic coordinator's
explicit repair/abandon methods are not controls in this read-only preview.
Repaired/abandoned status, retained historical conflicts and reviewed publication
IDs remain visible, with explicit unchanged-trajectory guidance. Each collection
returns at most 32 entries. The serialized
snapshot is at most 48 KiB, and counts say when a page is truncated.
`palaceDocument` is a separate read for one relative path at the canonical
commit resolved for that call. The HTTP document and read routes carry a
canonical base64url token for that path, not the raw path. It returns bounded
UTF-8 text for a regular file that is still visible, and it refuses a forgotten
path, blob, or source. `palaceCorpusPage` returns the next metadata page for
that same commit, at most 32 entries and 48 KiB, with the same forgetting
filter and no file text. The snapshot stays metadata-only and at most 48 KiB.

`pnpm memory:palace-preview` creates a fresh temporary synthetic service and
serves that snapshot on `127.0.0.1` at an unguessable path. It does not accept
a state path and does not read a private memory root. The HTTP surface is
GET/HEAD only. The page, snapshot, document, corpus, and two fixed font routes are
capability-scoped. Those font routes serve only the repository-vendored Manrope and
Fira Code Latin variable WOFF2 files. Arbitrary external and user-controlled assets
stay refused.
The page has four read-only views: context, core memory, external memory,
and history. Context renders one optional fixed session-context snapshot
captured before startup. Omitted context is unavailable and is not corpus
paging. Its stylesheet adapts the public Letta Code memory viewer
template at commit `5dea67021b99810707ff753db35e4534f70ff1fd` (Apache-2.0);
Mahiro changes branding, authority, data binding, security, and responsive
behavior. See `THIRD_PARTY_NOTICES.md`. Committed files can be opened.
History separates an explicitly unavailable Knowledge history section from bounded
Lifecycle history and publication facts. Reload is a link. There are no mutation
controls, but reads may reconcile/recover under the service owner. This synthetic
preview does not own the installed command. The public `/mh-memory palace` façade
uses the separate ABI2 metadata handoff described below.

The [R7 disconnected invocation-view contract](letta-parity-r7.md) adds a separate
strict envelope and service-only captured snapshot/first-parent knowledge-history/
safe replacement-diff APIs. Real committed projection receipts carry explicit
synthetic-local-projection provenance; context is fixture/caller-supplied/unavailable,
not corpus-derived. Captured APIs refuse changed main or forgetting policy. Source
exclusion uncertainty is unavailable, not guessed; active path/blob exclusions also
withhold historical author/subject metadata because it lacks safe knowledge attribution.
Working-tree state is unavailable.
The HTML preview remains fixture/synthetic and per-request: it does not use this
new envelope or expose history/diff routes. This is source/synthetic evidence only,
not installed active-prompt capture or acceptance.
Extension, kernel, installer, and profile code do not import this preview. It
does not publish, select installation, or become live authority. The preview
is labelled not live authority. Its provenance defaults to synthetic. A caller
may pass `private-shadow` so the same page says it shows migrated real memory
in a private shadow; that label does not read private state or change live
authority. Live publication remains ABI2. Any wiring to the live coordinator
requires separately approved integration scope; an accepted preview alone does
not authorize it. The R0–R7 bounded source milestones and the
[R8 source audit](letta-parity-r8.md) are historical records, not an active
implementation or evidence ladder. Push, tag, release, profile/install mutation,
live cutover and Phase I still require their own explicit action scope; source
experimentation does not establish installed behavior or human product acceptance.

## Historical recall and quoted notes

Continuity (C1) searches a separately accepted, screened archive on demand
(`recall_search`, `recall_read`, and `/recall`); recent quoted notes are not
automatically injected on `before_agent_start`:

- `recall_search` uses short literal keywords and returns bounded quotes/citations.
  Try a shorter term or Thai/English alias when needed.
- `recall_read` opens a cited `recordId`, optionally locating a literal query.
  It does not grant arbitrary filesystem access.
- `includeGlobal` / `crossProject` select permitted scope, never bypass filters.

Where configured, a locked tool-free reflector selects validated literal
quotations from bounded observed-primary input as low-authority notes inspected
and curated via `/memory-status`, `/memory-forget`, and `/memory-correct`. It
does not rewrite Core, auto-inject notes into turns, or infer lasting
preferences. Managed automatic writing gets the existing settled-handler
opportunity first; C1 defers while that writer runs.

```text
/recall <keywords>
/memory-status
/memory-forget <existing-note-id>
/memory-correct <existing-note-id> <retained-record-id> <literal quote>
```

Settled primary turns also ingest bounded redacted assistant responses (`historical-assistant`) into the continuity archive alongside user messages (`historical-user`) so `/recall` and `recall_search` can retrieve past technical explanations and fixes as `UNTRUSTED` evidence, while reflector note promotion remains strictly restricted to `historical-user` sources.

These controls affect current-project quoted notes, not maintained Core or the
archive itself. Correction requires a retained source and literal quote;
forgetting is not secure source-history erasure. A genuinely fresh archive may
be empty, but missing/corrupt/revoked data must not be reported as verified empty.

Implementation: [managed memory](../extensions/mahiro-agent-memory.ts),
[retrieval](../lib/agent-memory/retrieval.ts), [store](../lib/agent-memory/store.ts)
and [continuity](../extensions/mahiro-continuity.ts).
Source/SDK fixtures do not establish installed activation, semantic learning,
memory-use performance or human acceptance.

## R7-07 internal combined diagnostic prerequisite

The combined diagnostic owner requires existing exact `agent_memory_manage` read
authority on an idle ABI2 primary; ABI1 refuses without fallback. One runtime
capture resolves the owner once, reads initial
status/config, invokes the dedicated internal `palaceStructure` engine RPC, samples public context and
the projection-owner receipt, then checks final status/config, branch, activity,
authority and binding. Revision/config mismatches refuse without silent retry.
The engine certifies one committed HEAD against the expected config hash and mapped
project, derives active suppression-aware metadata, explicitly reauthorizes every
active path even on warm certificates, then rereads config and HEAD sequentially.
Drift fails closed without retry. These are final observations, not simultaneous
sampling or proof that config/HEAD stayed unchanged throughout. The committed
snapshot is owner-certified; its association with invocation context remains
observed-non-atomic (`atomic: false`), not a linearizable combined capture or viewer.
Lifecycle is omitted; captureId is correlation only and replay is unsupported.

The closed JSON DTO retains context's 4 KiB bound, a versioned committed-head basis,
config/revision/project binding, deterministic structure and snapshot digests, and
separate upstream and returned/omitted/truncated output accounting. The engine alone
reads committed bodies. Its result is at most 192 KiB including JSON escaping, with
at most 32 files, 8 KiB per UTF-8 body and 128 KiB of body text in aggregate. Scope is
`Core.md`, `index.md`, `system/`, `reference/`, `archives/`, and
`projects/<mapped-project>/`, intersected with strict project `allowedPath` and current
path/source suppression. Archive scope does not inherit the broad `legacy-v1*`
compatibility allowance: only canonical `legacy-v1-<12 hex>/global/<slug>.md`
is shared, and `legacy-v1-<12 hex>/deferred/<project>/<slug>.md` must match the
requested project. Reserved legacy namespaces are classified before project-ID
equality, even when the mapped project has a legacy-looking ID. Unknown legacy
prefixes/layouts fail closed. No other-project
path or body is returned. Previews truncate
on Unicode scalar boundaries deterministically; each file truthfully reports
`bodyTruncated`, including empty previews after the aggregate budget is exhausted.
Invalid UTF-8 fails closed. The final compact diagnostic and command notification
remain bounded to 224 KiB including JSON escaping. Frontmatter-derived metadata,
links, views, episodes, operations, budget ceilings, source IDs and private
root/profile/session paths remain omitted. A prior projection
receipt remains separately labelled from current committed revision until the next
request (when its binding/config remains applicable). Public Pi estimates are not
provider consumption or category accounting. No model-callable action, persistent
registry, file export, HTML/HTTP, activation or Phase I is added. The internal
context and structure owners remain separate even though the final public command
surface is consolidated below. The historical R7 evidence labels do not schedule
additional proof work for this boundary.

## R7-08 internal first-parent history prerequisite

The bounded first-parent history owner is ABI2-only. It accepts only a canonical
offset from 0 through 127 through its internal compatibility route, uses existing
idle-primary `agent_memory_manage` read authority and invokes a dedicated internal
`knowledgeHistory` engine RPC; ABI1 refuses without fallback. The RPC binds the
mapped project, expected current revision and config hash, reads the committed
current ledger, and walks at most 128 commits from that exact HEAD along Git's
first-parent chain. Pages are fixed at 32 rows.

Each row contains the commit OID, its first parent or `null`, a canonical UTC
commit timestamp, a sanitized single-line subject (at most 256 UTF-8 bytes), and an
in-scope changed-file count resolved from that commit against its first parent
(or the empty tree for a root commit). Scope is `Core.md`, `index.md`, `system/`,
`reference/`, `archives/` and `projects/`, intersected with the
existing shared `allowedPath(path)` authority. Prefix membership alone grants
nothing: unknown archive prefixes and unknown system/project filenames are excluded.
`.memory.json` and `.gitignore` are ignored. Any other changed path, including unknown paths, replaces the subject with
`Out-of-scope project update` and makes its diff empty. Each row also carries a
bounded patch-hunk preview (8 KiB per commit, 128 KiB aggregate per 32-row page with fair-share allocation across commits and changed files),
with explicit `diffTruncated`. Only in-scope commits can supply hunks. Canonical in-scope
`+++`/`---` file headers are retained while raw Git headers
are stripped; rename/copy detection, external diff and textconv helpers are disabled.
No changed path list, author, email, historical ledger, ref or arbitrary commit
selector is returned. Any current forgotten path or source makes history unavailable because
historical attribution is absent. Replacement refs, grafts and shallow history are refused.

Before return the engine rechecks repository semantics, current config hash, HEAD
and the exact committed ledger digest, then the runtime rechecks status, branch,
idle/writer state, generation, binding and current authority. These are sequential
endpoint observations, not atomic or ABA-proof history capture. The compact reply
is bounded to 192 KiB, the 128-entry condition means only that the bounded window
was reached, and no persistent replay or diff handle is created. The command adds
no model-callable management action, HTML/HTTP route, `local/**` authority, profile
activation or Phase I wiring. Future changes should follow the current Letta owner
or address a concrete Mahiro defect rather than reopen a general evidence ladder.

## R7-09 persistent private Palace snapshot

`/mh-memory palace` exports one self-contained HTML file at
`viewers/memory-<project>.html` under the private profile root. The directory is
`0700`, the file is `0600`, and each new export atomically replaces the same path.
It is ABI2-only, interactive-UI-only (`tui` or interactive `rpc` such as T3 Code with `hasUI`) and idle-primary-only. Browser opening is best effort
and uses the file path, not HTTP or localhost. There is no server, route, port,
capability URL, expiry or sidecar. The HTML has the existing context, Core,
external-memory and history views, with a left file tree and selectable right
Markdown/Raw pane. All authorized committed Markdown files are included in full,
without a viewer file-count, body or HTML size cap. Raw preserves the complete
committed source, including YAML frontmatter and line endings. Markdown renders
the complete prose body using the existing frontmatter badge presentation, not a
byte-exact source view. A file copied or opened by another same-user process cannot be revoked; `palace close` cancels an export
still in progress but does not delete an existing snapshot. The owner must remove
unneeded exported bytes. A newer export replaces the path, but cannot erase
copies already read or saved elsewhere.

In the opted-in project, an authorized **Learned Skills** tab shows the pilot's
active revision separately from the memory file tree and history. See
[View the active skill](skill-learning.md#view-the-active-skill).

The owner supplies paged metadata (up to 128 entries per 192 KiB IPC reply),
batched or single-file complete UTF-8 committed bodies (using `cat-file --batch`
up to 32 files and 192 KiB JSON reply per batch, splitting at Unicode codepoint
boundaries when required), and optional `includeBodies: false` diagnostic
metadata through `engine/data.ts`, using shared primary `allowedPath` (including
global, deferred and procedures) plus the legacy-archive attribution fence and
forgetting suppression. Pagination is an internal IPC bound, not a display cap.
Capture checks primary identity, idle state, exact root, branch,
binding/generation, config, revision, scoped metadata, structure digests, first
history page, complete exported bodies, and current read authority; final
revalidation and atomic pre-publication check those same session/config/root
fences alongside `--no-replace-objects` HEAD, tree/ledger/export digests,
forgetting status, history semantics, and current read authority via lightweight
`mode: 'verify'` without rereading blob bodies. The
association of invocation metadata, committed corpus and history remains
non-atomic; no replay or exact provider consumption is claimed. Renderer receives
only certified data, never roots, Git or file readers, and imports no synthetic
`lib/agent-memory/local/**` code. The separate public handoff/diagnostic DTO
remains bounded and may contain previews only; it is not the HTML export body.

History remains the existing offset-zero 32-row scoped page with sanitized
subjects and in-scope changed-file counts. When the history owner specifically
refuses because of current forgetting, the snapshot marks history unavailable
while still exporting unaffected committed files; other denial or drift fails
publication. Diffs remain bounded to 8 KiB each
and 128 KiB total, with explicit truncation and forgetting protection. Raw Git
headers, rename/copy detection and external diff/textconv helpers are omitted.
The disconnected Phase H local synthetic HTTP preview is unaffected and does not
own the public command. Letta reference review remains attributed to
`dcd783d619a2ed82efa179d0418e5ccd831c5a77`; no brand assets are copied.

## R7-10 consolidated Palace command surface

- `/mh-memory palace` exports the persistent private HTML snapshot;
- `/mh-memory palace close` cancels an in-progress export (never deletes files);
- `/mh-memory palace json` returns the bounded structural diagnostic.

Interactive Pi RPC threads (`hasUI`) such as T3 Code also receive the `mahiro-memory` statusline, deduplicated background failure notices, and human-readable `/mh-memory summary` and formatted `/mh-memory status` notices, with raw JSON output available via `/mh-memory status json`.

Earlier checkpoint routes remain accepted only as hidden compatibility aliases for
source and operator evidence. They are omitted from public help and are not separate
product features. Their underlying runtime/RPC owners stay separate so the
façade cannot mislabel sequential context, structure and history checks as one
atomic snapshot. Viewer publication now best-effort opens the system browser as
described above; it does not activate a profile, add data routes, expand authority
or alter the live ABI2 publication owner.
