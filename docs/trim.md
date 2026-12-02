# `/mh-trim`: opt-in long-log preview

`/mh-trim` is an optional Pi extension, not part of the default package manifest
or installer. It previews an existing Bash result for the human. It does not
rerun the command, edit the original, or reduce what the model receives.

## Build and load

Use Go 1.23 or newer and a local Git repository containing the pinned public
[Caveman trim-2 source and model](https://github.com/JuliusBrussee/caveman/tree/41d4d9afb04a62a4ced3285326998b44895493b1/engine/trim2).
From the Mahiro Pi checkout, choose a new output directory:

```sh
sh lib/trim/build.sh /absolute/path/to/caveman /absolute/path/to/new-helper-dir
export MAHIRO_PI_TRIM_HELPER=/absolute/path/to/new-helper-dir/trim2.wasm
export MAHIRO_PI_TRIM_SHA256=<sha256-printed-by-the-builder>
```

Use the printed lowercase digest as the value (without angle brackets). The
builder uses only pinned Git bytes and the local Go toolchain. The model is
embedded in the WebAssembly helper. Preview runs locally with anonymous input
and output, no filesystem, network or provider access. It does not require
Caveman to be installed, an extra model download at use time, or a provider
change.

For a trial, add `-e /absolute/path/to/mahiro-pi/extensions/mahiro-trim.ts`
to a **new** Pi launch that already loads the Mahiro kernel and its PSS owner.
For T3 Code, configure the same explicit extension argument and helper
variables on the Pi process that drives the thread.

For deliberate installation in one Pi profile, keep the helper at a fixed
operator-owned path. Use Pi's supported auto-discovery location, for example
`<agent-dir>/extensions/mahiro-trim/index.ts`, with an explicit configuration:

```ts
import { registerTrim } from '/absolute/path/to/mahiro-pi/extensions/mahiro-trim.ts'

export default (pi) => {
  registerTrim(pi, {
    path: '/absolute/path/to/helper-dir/trim2.wasm',
    digest: '<sha256-printed-by-the-builder>',
  })
}
```

Use one loading method, not both. Auto-discovery works for fresh Pi processes
using that profile, including T3-launched Pi. It does not change the package
manifest, edit existing permissions or reload any running process. Trim still
starts Off.

## Use it in Pi or T3 Code

Send each command as a standalone message, without backticks or attachments.
T3 receives a native Pi notice, not an assistant reply.

| Command | Effect |
| --- | --- |
| `/mh-trim status` | Read the mode without changing it. A new session or reload starts off. |
| `/mh-trim on` | Enable explicit requests if a helper path and digest are configured. Does not trim anything automatically. |
| `/mh-trim preview <query>` | Preview the most recent eligible Bash result on the active branch. Use a diagnostic query such as `why did the spool time out?`. |
| `/mh-trim show <id> [byte offset]` | Read another page of that preview in the same running Pi session. |
| `/mh-trim original <id> [byte offset]` | Read pages of the exact saved result, including after Off or reopening the same saved session. |
| `/mh-trim off` | Stop new previews. Existing original IDs remain usable. |

The latest Bash result must be a complete, saved UTF-8 tool result: 20–1,500
lines, 1.5–64 KiB, with timestamped level records or JSON objects with a recognized
`level`. Blank lines and Pi's recorded nonzero-exit suffix are allowed. Plain
text, diffs, ordinary test reporters, interactive `!` output, partial/truncated
results (including when Pi could not save the full output) and unsupported formats
stay unchanged. The latest ineligible result never silently selects an older log.
Ordinary requests in any language do not
trigger the preview. If the helper fails, the selected lines cannot be checked,
or the original cannot be recovered, no preview is shown.

The receipt binds the source entry and its SHA-256 to the saved Pi session. It
contains no copied log. Follow the `Next` offsets to retrieve each JSON-string
page of the original; decode and concatenate the pages in order to get the
same UTF-8 bytes. This means the bytes of the complete **stored Bash tool
result**, including Pi's textual exit status, not an independent capture of
shell stdout/stderr. The receipt works within that saved session, not another
thread or fork. The preview pages themselves are kept in process (at most four
previews), not stored with the receipt. Removing the Pi session or extension
also removes this recovery path. T3 can retain notices in thread history, so
preview and original pages remain subject to the usual thread-sharing rules.

## Native scout pilot (development only)

`test/trim/scout-pilot.ts` is a separate experiment; installing or turning on
`/mh-trim` does not load or enable it. The isolated harness enrolls one project,
a native `repo-scout` role with Bash and `mh_trim_original` explicitly selected,
and specific read-only diagnostic commands. It does not change the real scout
role, which may not have Bash, or grant permission to any command or tool.

Only complete, successful structured output from an enrolled Bash command can
be projected as a preview for the child model. Pi stores the native result
unchanged. While the child is running, its recovery tool reads up to 16 KiB per
call from the newest 128 entries on the same saved branch, returning a UTF-8
byte offset for the next page and a SHA-256 for the whole original. Missing
identity, a denied or absent recovery tool, a failed helper or an unverifiable
original leaves the full tool result in context. This experiment assumes the
harness's controlled extension composition; it does not attest what later
third-party context middleware may change. It is not a new default for native
or T3 children.

With the pinned helper configured as above, run the disposable native A/B:

```sh
node --import ./test/public-dependency-loader.mjs --test --test-reporter=spec test/trim/scout-pilot-test.mjs
```

This exercises native spawn and collection, PSS, and Bash with deterministic
Faux responses. The reported transcript bytes are not billable token counts or
proof of a live model's decision to recover a missing line.

## Focused check

With the helper environment above set and the declared public dependencies
installed, run:

```sh
mkdir -p .agent-state/runtime
node --test --test-reporter=spec lib/trim/rpc-test.mjs
```

The check launches isolated Pi RPC processes, reconstructs a Thai/English
fixture byte for byte after Off, reopens the same session, and denies the old
receipt in a new session. It does not load the daily profile or contact a
model provider.
