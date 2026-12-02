---
name: git-commit
description: Creates an explicitly authorized, scoped Git commit through Pi's native git-commit agent or applies an explicitly requested subject-only correction to the latest local commit. Use when the user asks to commit changes, correct a commit subject, says git-commit or cmt, or invokes /skill:git-commit. Do not commit merely because a task is finished or this skill is discussed.
---

# Git commit

Turn the user's approved diff into one verified commit. Keep repository scope,
sensitive files and the stored message explicit; never equate a successful tool
submission with a completed commit.

## Confirm authorization and scope

- Require an explicit request to create a commit. Asking to add or edit this
  skill/agent is not commit authorization.
- Resolve the actual repository root and branch. Agree on the diff scope before
  staging; an earlier approval does not cover newly added feature work.
- For an approved "commit all", include every safe change in that repository,
  including intentional recap state. Do not substitute a nested-repo-only commit.
- Inspect status and filenames before content. Exclude credentials, dotenv files,
  installed copies, caches and private runtime evidence; do not open suspected
  secrets merely to confirm their sensitivity. Stop if a staged sensitive or
  unrelated path cannot be safely separated within the approved scope.

## Choose the commit subject

Resolve the exact subject before handing it to the agent:

1. Use the user's explicit subject or requested subject edit over repository
   formatting defaults. Apply a clear `old → new` fragment to the existing
   subject, preserving the rest. For example, `fix: 🐛 refin → fix: refin`
   changes `fix: 🐛 refine controls` to `fix: refine controls`, not `fix: refin`.
2. When composing a subject, follow the target repository's written commit rules.
   Use emoji only if those rules call for them; history alone is not a rule.
   Otherwise, use one space after the colon and no emoji: `feat: add image`.
   Keep the subject concise; omit an invented scope or trailing period.

## Delegate through native Pi

Use the native `subagent` tool with the installed `git-commit` role. Pass the
approved repository, explicit user authorization, allowed paths, exact subject,
relevant repo conventions and checks already performed. Have the agent use the
subject as given, without restyling it. Require no source edits, installs, nested
agents, push, tags or release. The role is authored in this package; runtime role
registration remains separate from automatic package skill loading.

If the role/tool is unavailable or stops before any commit attempt, Main may use
the same manual sequence below. Do not launch another executor or retry with a
different command spelling after an actual denied commit attempt.

## Commit sequence

1. Verify `git rev-parse --show-toplevel`, branch and status. Inspect approved safe
   staged/unstaged diffs and recent messages with Git commands only. Preserve
   unrelated work and follow repo-local commit conventions before fallback taste.
2. Stage explicit paths. Check the complete staged path list, diff and whitespace
   before committing. Do not use broad `git add .` or `git add -A`.
3. Create a new commit with one direct command beginning with `git commit`, from
   the verified repository cwd. Keep staging and checks in earlier tool calls;
   do not prefix the commit with `cd`, `git -C` or a compound command.
4. Verify `git status --short`, the resulting hash and `git log -1 --format=%B`.
   Compare the stored subject to the exact subject passed to the agent before
   reporting success. Report actual committed scope, remaining changes and any
   failure.

## Correct the latest local subject

Do not treat a complaint about formatting as permission to amend. If the user
explicitly requests a subject correction and the latest local commit is the
unambiguous target, pin its hash and pass the exact replacement to the same
agent. Use `git commit --amend --only` without staging changes; preserve any
message body. Verify the new subject and unchanged parent(s), tree, and index.
Stop if the target is ambiguous, is no longer HEAD, or is known to be published.

## Message and failure boundaries

Keep stored messages free of generated-by lines, bot signatures, attribution
trailers and orphan markers. No runtime guard rewrites commit messages. If a
higher-priority instruction requires attribution, stop and report the conflict
rather than assuming later sanitization. Inspect the stored message after commit.

On denial, hook failure, unexpected committed scope, subject mismatch or
forbidden stored attribution, stop and report the actual index/commit state.
Do not bypass guards, skip hooks, change Git config, switch executors or silently
amend history.
Explain the concrete repair and obtain the required authorization before any
follow-up; an ordinary new commit is not a repair for bad earlier history.

Never create an empty commit. Require separate explicit permission for amend,
push, tags, releases, destructive Git or broader scope. Skill activation and
agent delegation do not grant those permissions.
