# Auditing memory

A broken link, missing index, or conflicting instruction is direct evidence;
no conversation incident or provider trace is required to diagnose it.

Start with `agent_memory_manage` (`{ "action": "doctor" }`, `{ "action": "palace" }`,
and `{ "action": "status" }`), then inspect relevant file contents and links via
`agent_memory_read` to check:

- **Structure:** required root files (`Core.md`, `index.md`), directory indexes
  (`<dir>/index.md`), YAML frontmatter (`name` and `description` on non-index
  tiered v2 files), and whether any topic is split across fragmented duplicate files.
- **Organization:** duplicate or contradictory facts/instructions, stale content,
  and filenames or descriptions that misrepresent a file's purpose (for example,
  personal facts hidden in a separate `notes.md` instead of `system/human/identity.md`).
- **Discoverability:** broken `[[...]]` links, orphan files not linked from
  `index.md` or `<dir>/index.md`, and deferred memory (`reference/**`,
  `projects/<id>/reference/**`) with no useful request-shaped discovery cue from
  root `index.md` or `<dir>/index.md`.
- **Core-memory size & budget:** which always-loaded files (`Core.md`, `index.md`,
  `system/**`, `projects/<id>/system/**`) dominate the byte/character budget,
  whether detail is duplicated or misplaced, and what must remain in context to
  guide behavior on every turn.

Use bounded inventories and targeted reads (`agent_memory_read`) for large stores;
expand coverage when the requested audit needs it. State which directories and
checks were covered. Historical quotes from `recall_search` and `recall_read`
can help resolve a stale fact or explain a retrieval failure, but are not needed
to report structural defects.

Respect the Tiered v2 layout:

- **Always-loaded tier:** `Core.md`, `index.md`, non-index `system/**`
  (`system/persona.md`, `system/human/identity.md`, `system/human/prefs/*.md`),
  and the active project's non-index `projects/<id>/system/**` (`overview.md`,
  `conventions.md`).
- **Deferred tier:** `<dir>/index.md`, `reference/**`, `projects/<id>/reference/**`,
  `procedures/**`, and `archives/**`.
- **Index rule:** `Core.md`, root `index.md`, and `<dir>/index.md` have no required
  frontmatter. Non-index tiered files use `name` and `description` frontmatter.
  Every indexed child directory requires its own `<dir>/index.md` and every
  indexable ancestor's `index.md`.

## Repair and verify

Use the root-bound memory-editing workflow (`agent_memory_read` → `agent_memory_edit`
→ `agent_memory_commit`):

1. Read the current target files first via `agent_memory_read` to obtain `hash`
   (`expectedHash`) and `currentRevision`.
2. Fix stale facts at their source, consolidate fragmented files into their
   canonical owner, resolve contradictions and redundant content, and repair
   broken `[[...]]` discovery links in `<dir>/index.md` and root `index.md`.
3. Preserve superseded beliefs and their reasons in a reference or archive in
   the same draft. Follow the [retention contract](../../../docs/agent-memory.md#edit-commit-and-recover)
   for protected headings, shrink thresholds and exemptions.
4. Publish with `agent_memory_commit({ "revision": "<draftBaseRevision>" })`.
   Use `sources` only on `agent_memory_edit` for observed episode IDs during
   background reflection, not as commit arguments or as free-form citations.
   If there are no supported fixes, make no commit.
5. Re-read the committed revision and use `agent_memory_manage({ "action": "doctor" })`
   to check the affected findings. Report unrelated or uninspected findings separately.
