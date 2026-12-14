import { randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import {
  changeSkill,
  configureProfileDefaults,
  configureProjectMode,
  configureScope,
  describeSkills,
  isLearningMode,
  learningModes,
  learningRoot,
  readProfileDefaults,
  readScopeEntry,
  readSkillTelemetry,
} from '../../lib/agent-skill-learning/store.ts'

const args = process.argv.slice(2)
const [action, profile, second, ...rest] = args

function printUsage() {
  const modes = learningModes.join('|')
  console.error(
    [
      'Usage: node scripts/cli/skill-learning.mjs profile /canonical/profile status',
      `       node scripts/cli/skill-learning.mjs profile /canonical/profile enable [--mode ${modes}]`,
      '       node scripts/cli/skill-learning.mjs profile /canonical/profile disable',
      `       node scripts/cli/skill-learning.mjs profile /canonical/profile mode <${modes}>`,
      `       node scripts/cli/skill-learning.mjs enable /canonical/profile /canonical/project [--mode ${modes}]`,
      '       node scripts/cli/skill-learning.mjs disable /canonical/profile /canonical/project',
      '       node scripts/cli/skill-learning.mjs status /canonical/profile /canonical/project',
      `       node scripts/cli/skill-learning.mjs mode /canonical/profile /canonical/project <${modes}>`,
      '       node scripts/cli/skill-learning.mjs deprecate /canonical/profile /canonical/project <slug> <exact-current-revision> <reason>',
      '       node scripts/cli/skill-learning.mjs rollback /canonical/profile /canonical/project <slug> <exact-current-revision>',
    ].join('\n'),
  )
  process.exit(2)
}

if (!action || !profile || resolve(profile) !== profile) printUsage()

if (action === 'profile') {
  const subaction = second
  if (!subaction || !['status', 'enable', 'disable', 'mode'].includes(subaction)) printUsage()
  let enableMode
  let nextMode
  if (subaction === 'enable') {
    if (rest.length === 2 && rest[0] === '--mode' && isLearningMode(rest[1])) enableMode = rest[1]
    else if (rest.length !== 0) printUsage()
  } else if (subaction === 'status' || subaction === 'disable') {
    if (rest.length !== 0) printUsage()
  } else if (subaction === 'mode') {
    if (rest.length !== 1 || !isLearningMode(rest[0])) printUsage()
    nextMode = rest[0]
  }
  try {
    const root = learningRoot(profile)
    if (subaction === 'status') {
      console.log(JSON.stringify(readProfileDefaults(root)))
    } else if (subaction === 'enable') {
      console.log(JSON.stringify(configureProfileDefaults(profile, { enabled: true, mode: enableMode })))
    } else if (subaction === 'disable') {
      console.log(JSON.stringify(configureProfileDefaults(profile, { enabled: false })))
    } else {
      const current = readProfileDefaults(root)
      console.log(
        JSON.stringify(configureProfileDefaults(profile, { enabled: current.enabled, mode: nextMode })),
      )
    }
  } catch (error) {
    console.error(
      error instanceof Error && !('code' in error) ? error.message : 'Skill pilot operation failed',
    )
    process.exitCode = 1
  }
} else {
  const project = second
  if (
    !project ||
    resolve(project) !== project ||
    !['enable', 'disable', 'status', 'mode', 'deprecate', 'rollback'].includes(action)
  )
    printUsage()

  let enableMode
  let nextMode
  let slug
  let exact
  let reason

  if (action === 'enable') {
    if (rest.length === 2 && rest[0] === '--mode' && isLearningMode(rest[1])) enableMode = rest[1]
    else if (rest.length !== 0) printUsage()
  } else if (action === 'disable' || action === 'status') {
    if (rest.length !== 0) printUsage()
  } else if (action === 'mode') {
    if (rest.length !== 1 || !isLearningMode(rest[0])) printUsage()
    nextMode = rest[0]
  } else if (action === 'deprecate') {
    if (rest.length !== 3 || !rest[0] || !rest[1] || !rest[2]) printUsage()
    ;[slug, exact, reason] = rest
  } else if (action === 'rollback') {
    if (rest.length !== 2 || !rest[0] || !rest[1]) printUsage()
    ;[slug, exact] = rest
  }

  try {
    const root = learningRoot(profile)
    const inScope = () => readScopeEntry(root, project)
    if (action === 'enable' || action === 'disable') {
      configureScope(profile, project, action === 'enable', enableMode)
    }
    const entry = inScope()
    if (action === 'mode') {
      if (!entry) throw Error('Pilot not enabled for this project')
      const updated = configureProjectMode(root, entry.project, nextMode)
      console.log(JSON.stringify({ enabled: true, mode: updated }))
    } else if (action === 'deprecate') {
      if (!entry) throw Error('Pilot not enabled for this project')
      const deprecated = changeSkill(
        entry.catalogRoot,
        {
          slug,
          expected: exact,
          deprecateReason: reason,
          evidence: randomBytes(32).toString('hex'),
        },
        () => Boolean(inScope()),
      )
      console.log(JSON.stringify({ status: 'deprecated', ...deprecated }))
    } else if (action === 'rollback') {
      if (!entry) throw Error('Pilot not enabled for this project')
      const restored = changeSkill(
        entry.catalogRoot,
        { slug, expected: exact, evidence: randomBytes(32).toString('hex') },
        () => Boolean(inScope()),
      )
      console.log(JSON.stringify({ status: 'rolled-back', ...restored }))
    } else {
      console.log(
        JSON.stringify({
          enabled: Boolean(entry),
          source: entry?.source ?? null,
          mode: entry?.mode ?? null,
          profileDefaults: readProfileDefaults(root),
          active: entry ? describeSkills(entry.catalogRoot).map(({ path: _path, ...skill }) => skill) : [],
          telemetry: entry ? readSkillTelemetry(entry.catalogRoot) : {},
        }),
      )
    }
  } catch (error) {
    console.error(
      error instanceof Error && !('code' in error) ? error.message : 'Skill pilot operation failed',
    )
    process.exitCode = 1
  }
}
