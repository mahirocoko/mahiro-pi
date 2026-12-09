# Fast Exploration and Snapshot (`mahiro-fast`)

`extensions/mahiro-fast.ts` is part of the default 10-entry `package.json` `pi.extensions`
manifest (inspired by `agy-fast`), ordered before `mahiro-agent-memory.ts` so its immutable
snapshot joins the base system prompt before managed memory sets `forceSystemPrompt`.

## Default loading and permissions

The extension loads automatically through the package manifest in installed profiles
(`pnpm install:profile`). Exact canonical `extensions/mahiro-fast.ts` entries left in
`settings.json` from earlier releases are stripped during profile upgrades.

Optional PSS rules in `extensions/pi-permission-system/config.json` can explicitly permit the
fast tools under ordinary public PSS policy (note that `mh_fast_run_checks` additionally requires
exact PSS `bash` `allow` rules per command):

```json
{
  "permission": {
    "mh_fast_outline": "allow",
    "mh_fast_slices": "allow",
    "mh_fast_apply_edits": "allow",
    "mh_fast_run_checks": "allow"
  }
}
```

## Components

1. **Immutable `SessionStart` workspace snapshot (`<= 1,500 B` UTF-8)**
   - Built once per `(sessionId, cwd)` and injected into
     `event.systemPromptOptions.sections['mahiro-fast-snapshot']`.
   - Keeps the exact snapshot string unchanged across turns so prompt caching stays intact.
   - Includes git branch/short status/recent commit headers, a bounded 2-level directory tree,
     `package.json` scripts (up to `12`), and detected manifest markers (`pyproject.toml`,
     `Cargo.toml`, `go.mod`).
   - Skips home/filesystem roots (`~`, `/`, Windows drive roots) and managed-memory workers
     (`forceSystemPrompt` or worker prompt markers).
   - Opt out via `--mahiro-fast-no-snapshot`, `MAHIRO_PI_FAST_SNAPSHOT=off`, or
     `/mh-fast off`.

2. **Read-only structural and slice tools (`executionMode: 'parallel'`)**
   - `mh_fast_outline`: extracts symbols, exports, classes, functions, types, interfaces, and
     Markdown/TOML/YAML/JSON headings/keys across up to `24` paths per call before reading full
     lines.
   - `mh_fast_slices`: reads targeted line ranges across up to `24` slices per call
     (`"path:start-end"` strings or `{ path, startLine?, endLine? }` objects; omitted
     `startLine` starts at line `1`, and omitted `endLine` reads up to `200` lines from
     `startLine`) concurrently across multiple files.
   - Both tools enforce a strict **`8,800 B` UTF-8** inline output cap and spill overflow
     chunks into `0o700`/`0o600` files (`2 MiB` max per file, `20` files, `24 h` TTL).
   - Spill behavior can be configured with `MAHIRO_PI_FAST_SPILL=off` or
     `MAHIRO_PI_FAST_CACHE_DIR` (absolute path; relative values fall back to the default
     agent cache directory).

3. **`mh_fast_apply_edits` (multi-file atomic search-and-replace editor)**
   - Sequential (`executionMode: 'sequential'`) multi-file exact literal replacement across up to
     `24` edits (`dryRun` supported), strictly returning `8,800 B` UTF-8 inline summaries with
     private spill overflow on large diffs.
   - Whole-batch preflight validates path containment, secret paths, symlinks (`lstatSync` +
     `O_NOFOLLOW`), `.git/` internals, and PSS permissions (`path_read`, `path_write`, `read`,
     `edit`, `write`) before modifying any file.
   - Commits staged files via same-directory atomic temp files + `renameSync` while re-verifying
     `stat` fingerprints (`dev`, `ino`, `size`, `mtimeNs`) against TOCTOU concurrent edits, and
     automatically restores all touched files on mid-batch failure.

4. **`mh_fast_run_checks` (concurrent `shell: false` check runner)**
   - Runs up to `12` direct commands (`string` or `{ name, command, cwd, timeoutMs }`) with
     bounded concurrency (`1..6`, default `4`), `failFast`, per-check timeout (default `60s`, max
     `300s`), and POSIX `-pid` process-group termination + `1.5s` `SIGKILL` grace cleanup.
   - Tokenizes commands safely without invoking a shell (`shell: false`), blocking metacharacters,
     wrappers (`sh`, `bash`, `env`, `sudo`, etc.), glob/tilde expansion, and escaping `..` path traversal.
   - Folds noisy output via priority-aware UTF-8 Head-Tail folding (preserving failing/timed-out
     checks first) within the `8,800 B` UTF-8 inline cap and spills full logs privately (`0o600`
     under `0o700` state directory).

5. **`/mh-fast` control command (interactive and RPC)**
   - `/mh-fast status` — report snapshot enablement, cached byte count, registered tools, and active cwd.
   - `/mh-fast on` / `/mh-fast off` — toggle snapshot injection for the current session.
   - `/mh-fast refresh` — rebuild and re-cache the snapshot explicitly.
   - `/mh-fast snapshot` — preview the current workspace snapshot without forcing injection.
   - On RPC hosts (`ctx.mode === 'rpc'`), registered `input` listener handles `/mh-fast ...` directly.

## Permission and secret guarantees

- `@gotgenes/pi-permission-system` (`PSS`) remains the sole policy owner; every invocation
  requires active PSS readiness and tool/path authorization, including calls nested inside
  `codemode` or child turns.
- Whole-batch preflight checks all requested paths against PSS (`path_read` / `path_write`,
  explicit `read` / `edit` / `write`, and ancestor directory patterns) and
  [`lib/guards/secret-paths.mjs`](../lib/guards/secret-paths.mjs) (`isSecretPath`) plus `.git/`
  internals before reading or modifying any file bytes.
- File reads and edits reject symlinks anywhere inside `cwd`, open descriptors with `O_NOFOLLOW`,
  reject binary/NUL/UTF-16 content and oversized files, and never count forwarded permission
  prompts as local turn approvals (`FastTurnApprovals` resets on `turn_end`).
- `mh_fast_run_checks` enforces strict fail-closed per-command PSS `bash` `allow` rules with
  `external_directory` / path-operand checks and intentionally never bypasses `ask` or `deny` via
  turn approval caching.
- Snapshot scanning filters `.env`/secret/outside-workspace entries before emitting file lists
  and increments its `+N more` counter only for permitted visible files.

## Offline session benchmark

Analyze local Pi JSONL session logs (read-only) to measure `codemode` bloat (including nested
`mh_fast_*` calls inside `codemode`), consecutive read/explore/edit/bash streaks, and cold-start
orientation overhead:

```bash
node lib/fast/benchmark.mjs --help
node lib/fast/benchmark.mjs --recent 30 --max-file-mb 15 --bloat-bytes 8800
node lib/fast/benchmark.mjs --dir /path/to/sessions --json
```

See [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) for MIT attribution to `INK-Q/agy-fast`.
