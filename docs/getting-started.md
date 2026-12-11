# Installation and upgrades

[← Documentation](README.md) · [Advanced bootstrap contract](bootstrap.md)

## Requirements

- Node ≥22.19.0, pnpm **10.33.0**, and a Pi CLI. The declared Pi peer minimum
  is **1.3.0**; the workspace SDK baseline is **1.7.0**.
- A canonical local checkout of this repository, not a symlinked alias.
- Explicitly installed declared dependencies. The repository pins public
  permission-system **46.1.1** and subagents **26.0.2**, including its authored
  patches. The public Pi SDK/AI/TUI development pins are separate from the CLI.
  They do not change the peer floor or select a profile cache-warming policy.
- Your own Pi provider/auth setup, including an available exact physical model
  for the [managed writer](agents.md#managed-writer-route). Review provider access,
  cost and privacy intentionally. Local readiness is not provider execution.
  Installation never copies credentials or changes personal roles/primary models.

No sibling runtime or legacy checkout is required. Source releases are on
[GitHub](https://github.com/mahirocoko/mahiro-pi/releases), not npm.
The package remains `private: true` / `UNLICENSED`; public visibility is not a
license change. Palette attribution remains in
[third-party notices](../THIRD_PARTY_NOTICES.md).

## Install once

```sh
git clone https://github.com/mahirocoko/mahiro-pi.git
cd mahiro-pi
pnpm install --frozen-lockfile
pnpm install:profile --preview
pnpm install:profile
```

Read the preview before applying. This command is explicit consent to register
the canonical source and pinned public owners, install the three package-owned
roles and compose narrow feature-data authority. It is not a dependency installer
or startup hook. It does not reload an existing session.

The repo-owned git-commit skill is included by default. You can opt out with
`--without-git-commit-skill` on both preview and apply, or restore it with
`--with-git-commit-skill`. With neither flag, upgrades preserve the exact supported
exclusion. This does not remove the separate `agents/git-commit.md` system role.
See [the optional skill contract](bootstrap.md#optional-git-commit-package-skill)
for the supported configuration shape and retained guard restrictions.

The profile defaults to `PI_CODING_AGENT_DIR` when set, otherwise `~/.pi/agent`.
For another profile, select it explicitly on both commands:

```sh
pnpm install:profile --agent-dir /absolute/canonical/profile --preview
pnpm install:profile --agent-dir /absolute/canonical/profile
```

When you start Pi, select the same profile with
`pi --agent-dir /absolute/canonical/profile` or `PI_CODING_AGENT_DIR`. The install
flag alone does not change the default profile for later Pi launches.

Standard installation explicitly selects the ordinary ABI2 memory engine in
`<profile>/.mahiro-memory-engine.json`, separate from the closed memory-store
configuration. An absent selection record retains ABI1 compatibility; explicit `off`
or `legacy` selections are preserved. Invalid selection fails closed. For an
absent root with explicit off/legacy, standard installation refuses before writes;
review that selection or use an authorized legacy initializer, not a silent reset.
Selection is not a permission grant.

A fresh memory root receives a generic editable coding-companion starter through
the guarded native SDK pipeline with deterministic Faux transport:
**zero external inference**. Standard installation sets automatic reflection true
for that new root only; existing Core/persona/config/ledger/data and automatic
policy are preserved, not imported or reseeded.
[Customize the starter](agent-memory.md#customize-the-starter) using root-bound tools.
RTK defaults to `off` when no existing selection prevents it;
explicit `off` remains off. Review [memory](agent-memory.md) and [RTK](rtk.md).

Keep the checkout at that canonical path. Start Pi in the project where you want
to work. [Goals](workflows.md#goals) derive project state without per-repository
feature configuration. Existing sessions need an intentional fresh load; source
publication alone does not update their cached extensions.

## Check memory readiness

After a fresh load, run `/mh-memory status` (or `/mh-memory help`). **Ready** means
local prerequisites are satisfied, not that a provider ran or learning succeeded.
**Needs setup** identifies missing selection/route/native resources; **Denied**
identifies unavailable memory authority. When permitted, status also merges the
storage lifecycle: automatic on/off, draft/publication and latest observed attempt.
Unknown storage or attempt state is not idle or zero. Automatic policy is separate
from readiness and from engine off. See [lifecycle](agent-memory.md#readiness-and-lifecycle).

## If installation refuses

Do not disable guards or add a blanket allow. Retained restrictions are real:

- A top-level scalar `permission["*"]: "deny"` with missing selected exact grants
  blocks installation before writes. Only if you explicitly intend to remove
  **that scalar deny**, preview then apply with `--remove-default-deny`.
  The public fallback becomes unset/`ask`, never blanket allow.
- Already provisioned exact grants retain default deny without needing that flag.
- Specific required tool/DATA restrictions and uncertain wildcard restrictions
  still refuse. The flag cannot override them.
- A managed writer may vary only its canonical model/thinking slots. Other role
  body differences, unsafe filesystem paths or stale plans need review. No
  automatic chmod, unrelated role overwrite or auth repair is performed.
- Reflection denial is preserved and does not prevent manual-memory installation.
  Change a targeted deny only through supported public PSS configuration/approval
  under human authority. Historical quote-learning is not required or granted.
- An unavailable writer route needs your provider setup or an explicitly reviewed
  [paired route selection](agents.md#managed-writer-route), never fuzzy fallback.
- After an interrupted policy change, read authorized `policyOperation` status.
  `retained+recoverable` supports a fresh explicit primary `policy-reconcile`;
  active work must drain first and unknown/restarted operations stay retained for
  owner review. See the [policy interruption limit](agent-memory.md#policy-interruption-limit).

See [policy, preservation and recovery](bootstrap.md) for exact semantics.
Installation receipts describe applied owner steps, not a cross-owner atomic
transaction or proof that every later operation will be permitted.

## Appearance

The package registers a rendering-only UI adapter and optional dark themes
(`mahiro-claude-dark`, `mahiro-obsidian-dark`, `mahiro-ember-dark`,
`mahiro-nordic-dark`). It does not select a global theme.

```text
/mh-ui settings
/mh-ui theme follow
/mh-ui theme claude
/mh-ui theme obsidian
/mh-ui theme ember
/mh-ui theme nordic
/mh-ui live-tail off
```

Live preview, **Apply for this runtime** and `/mh-ui theme` commands are
**runtime-only**; they never autosave. **Save preferences** explicitly persists
only the supported own-UI appearance choices after the installer provisions the
exact own-UI DATA grant and the kernel's own-UI owner authorizes access. Authorized TUI
startup/resume/reload loads that record. Missing, denied or corrupt storage is
unavailable, never reported saved. `/mh-ui live-tail` is not saved, and own-UI
Save does not persist the host's global theme selection or arbitrary themes.

To keep the startup header without resource listings, choose native `/settings`
→ Quiet startup → `header` (`quietStartup: "header"`). That host setting persists
independently. See [UI details and limitations](claude-ui.md).

## Codex CLI usage across sessions

Run `/mh-usage codex on` once to explicitly select the external Codex CLI quota
source and save it for eligible primary TUI sessions in this profile, including
other projects. `/mh-usage codex off` stops it here and saves profile-wide off.
Existing sessions running this code adopt changed preferences on their bounded
five-second lifecycle checks, not an immediate broadcast. Old loaded code is not
updated by saving. This never enables native direct OpenAI quota.

The separate exact usage DATA grant is composed only by explicit installation.
If it is missing, denied or storage is unsafe, on stays off and reports not saved;
review an approved installation update instead of relaxing guards. Off always
cancels here even if saving fails. See [usage controls and limits](status.md#usage-inspector).

## Optional integrations

The default manifest has 10 ordered resources: bootstrap, one Root guard,
seven features and the rendering-only UI adapter. [Worker activity](integrations.md),
[orchestrator](orchestrator.md) and [bounded loops](loop.md) are separate opt-ins.
For native child metadata, use the exact canonical worker-activity resource in
Pi's public extension settings. Do not load a second child manager or Web
producer alongside it.

For Web, explicitly configure its owner-private profile target once, then activate
through an authorized fresh launch/reload. Every TUI session using that profile,
on either native runtime and from any cwd, publishes automatically; no per-session
start is needed. Directory privacy and consumer parent/PID binding remain required,
not repaired. [One-time setup](integrations.md#one-time-setup) owns activation and TTL.

## Other setup commands

`pnpm run setup --plan` / `pnpm run setup --apply` configure only the default
skill policy; they do not install roles, memory or the full package. Use
`pnpm run setup`, not pnpm's unrelated bare `pnpm setup`.

Advanced composition uses `pnpm run bootstrap --manifest /private/manifest.json
--plan`, followed by an explicitly reviewed `--apply --expect-plan <digest>`.
Optional reusable-skill copying belongs to the separate skill owner.
See [bootstrap](bootstrap.md); source loading never provisions a profile.

## Upgrade safely

Check which host your shell resolves with `command -v pi` and `pi --version`.
For installations supported by Pi's self-updater, `pi update` updates the CLI;
`pi update --extensions` is a different operation on registered Pi packages.
Use the owning package manager for a managed binary. See
[Pi's update commands](https://docs.pi.dev/latest/cli#update-pi-or-packages).
A host-only update does not update this checkout, the lockfile, or the profile
registration.
For the current upstream comparison and verification boundary, see
[Development](development.md#pi-cli-and-sdk-baseline).

To upgrade Mahiro Pi itself:

1. Read the target release notes and preserve existing local work.
2. Update the canonical checkout using an ordinary fast-forward when possible;
   resolve local differences instead of resetting them.
3. Explicitly refresh declared dependencies if the lock/patches changed.
4. Preview profile installation again. Review source identity, engine selection,
   role prerequisites and restrictions before apply. Ordinary upgrades preserve
   an installed canonical writer's selected route, Core/customization, data,
   automatic policy and explicit engine off/legacy. Non-route role differences block.
5. Fresh-load only intended sessions; run `/mh-memory status`. A prior cached
   session or an installation receipt is not proof of activation. Read the current
   [policy interruption limits](agent-memory.md#policy-interruption-limit) before
   relying on policy recovery.

Cached old extensions can retain retired checks or incompatible feature ABIs after
source/dependency updates. Current Root does not require version-bound package
provenance for ordinary native execution. Align source/dependencies/profile and
fresh-load intentionally; do not forge identity or relax Root/PSS. A reload banner alone does not prove
that transitive helper modules were replaced. If native tool health still fails,
stop and intentionally close/reopen Pi, resuming the intended conversation when
appropriate, before retrying a harmless native check. Do not repeatedly reload,
clear private loader caches or bypass Root/PSS. Process replacement requires its
own authorization; publication does not authorize it or establish activation.
