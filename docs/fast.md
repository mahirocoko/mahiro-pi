# Fast Exploration and Snapshot (`mahiro-fast`)

`extensions/mahiro-fast.ts` is an **opt-in** Pi accelerator extension inspired by `agy-fast`.
It stays outside the default 13-entry `package.json` `pi.extensions` manifest and loads only
when explicitly enabled.

## Opt-in usage

Run Pi directly with the extension flag or add `./extensions/mahiro-fast.ts` to your local
Pi settings:

```bash
pi -e ./extensions/mahiro-fast.ts
```

Optional PSS rules in `extensions/pi-permission-system/config.json` can explicitly permit the
read-only fast tools under ordinary public PSS policy:

```json
{
  "permission": {
    "mh_fast_outline": "allow",
    "mh_fast_slices": "allow"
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

3. **`/mh-fast` control command (interactive and RPC)**
   - `/mh-fast status` — report snapshot enablement, cached byte count, and active cwd.
   - `/mh-fast on` / `/mh-fast off` — toggle snapshot injection for the current session.
   - `/mh-fast refresh` — rebuild and re-cache the snapshot explicitly.
   - `/mh-fast snapshot` — preview the current workspace snapshot without forcing injection.

## Permission and secret guarantees

- `@gotgenes/pi-permission-system` (`PSS`) remains the sole policy owner; every invocation
  requires active PSS readiness and tool/path authorization, including calls nested inside
  `codemode` or child turns.
- Whole-batch preflight checks all requested paths against PSS (`path_read`, `read`, and
  ancestor directory patterns) and [`lib/guards/secret-paths.mjs`](../lib/guards/secret-paths.mjs)
  (`isSecretPath`) before reading any file bytes.
- File reads resolve symlinks strictly within `cwd`, open descriptors with `O_NOFOLLOW`, reject
  binary/NUL/UTF-16 content and oversized files, and never count forwarded permission prompts as
  local turn approvals (`FastTurnApprovals` resets on `turn_end`).
- Snapshot scanning filters `.env`/secret/outside-workspace entries before emitting file lists
  and increments its `+N more` counter only for permitted visible files.

## Offline session benchmark

Analyze local Pi JSONL session logs (read-only) to measure `codemode` bloat, consecutive
read/explore streaks, and cold-start orientation overhead:

```bash
node lib/fast/benchmark.mjs --help
node lib/fast/benchmark.mjs --recent 30 --max-file-mb 15 --bloat-bytes 8800
node lib/fast/benchmark.mjs --dir /path/to/sessions --json
```

See [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) for MIT attribution to `INK-Q/agy-fast`.
