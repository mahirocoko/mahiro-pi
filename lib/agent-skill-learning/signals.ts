import { createHash } from 'node:crypto'
import { basename } from 'node:path'

export type SkillSignalKind = 'correction' | 'technique' | 'outdated_skill'

export interface WorkStep {
  tool: string
  summary: string
  failed?: true
  error?: string
  loadedSkill?: string
  readOnlyLookup?: true
}

export interface SkillSignal {
  id: string
  kind: SkillSignalKind
  suggestedAction: 'create' | 'update' | 'extend'
  targetSlug?: string
  summary: string
  evidenceSteps: WorkStep[]
  createdAt: string
}

const SLUG_PATTERN = '[a-z][a-z0-9]*(?:-[a-z0-9]+)*'
const SKILL_TOOL_NAME_RE = new RegExp(`^mh-learned-(${SLUG_PATTERN})$`)
const SKILL_PATH_RE = new RegExp(`^(?:.*/)?revisions/([a-f0-9]{64})/mh-learned-(${SLUG_PATTERN})/SKILL\\.md$`)
const BASH_SKILL_FILE_RE = new RegExp(
  `(?<![^\\s'"\`;|&<>()=])(?:(?:[^\\s'"\`;|&<>()]*/)?revisions/([a-f0-9]{64})/(?=mh-learned-)|(?:[^\\s'"\`;|&<>()]*/))?mh-learned-(${SLUG_PATTERN})/SKILL\\.md(?![\\w.])`,
  'gu',
)
const READ_COMMAND_RE = /(?:^|[\s;&|('"])(?:cat|sed|head|tail|nl|bat|less|more|awk|type|Get-Content|gc)\s/u
const SED_IN_PLACE_RE = /(?:^|[\s;&|('"])sed\s(?:.*\s)?-(?:[A-Za-z]*i|-in-place)/u
const COMMAND_SEPARATOR_RE = /&&|\|\||[;|\n]/u

const TRANSIENT_ERROR_RE =
  /\b(?:ENOENT|EACCES|EPERM|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|401|403|429)\b|command not found|not logged in|rate limit|unauthorized|network error|timed out/i

const USER_CORRECTION_RE =
  /\b(?:don't|do not|never|stop)\s+(?:use|run|call|do)\b|\b(?:instead\s+of|always\s+use|wrong\s+(?:command|flag|path|step|order))\b|\buse\b[^.!?\n]{1,40}\binstead\b|(?:อย่าใช้|ไม่เอา|ห้ามใช้|ผิดขั้นตอน|แก้เป็น|ต้องใช้|ให้ใช้[^.!?\n]{1,40}แทน)/iu

/**
 * Strip URLs, host/user paths, credential/secret tokens, and control characters
 * from signal summaries so diagnostics never leak sensitive context.
 */
export function redactSignalText(raw: string, maxLen = 180): string {
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(
      /(^|[\s="'(])(?:(?:\$HOME|\$\{HOME\}|~)\/|\/(?:Users|home|var|private|etc)\/)[^\s'"`;|&<>()]*/g,
      '$1[path]',
    )
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, '[redacted-key]')
    .replace(/\b(?:sk-(?:proj-)?[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]{16,})\b/gi, '[redacted-token]')
    .replace(/\b(?:password|credentials?|secret|token)\s*[:=]\s*\S+/gi, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...`
}

function normalizePosixPath(value: string): string {
  return value.replaceAll('\\', '/')
}

/**
 * Detect whether a completed tool call genuinely loaded a project learned skill
 * via `skill`, `read`, or read-only shell commands (`cat`, `head`, `sed`, etc.).
 */
export function detectSkillLoad(
  event: { toolName: string; isError: boolean; input: Record<string, unknown> },
  catalogRoot: string,
): { slug: string; ref?: string } | undefined {
  if (event.isError) return undefined
  if (event.toolName === 'skill') {
    const raw =
      typeof event.input.skill === 'string'
        ? event.input.skill
        : typeof event.input.name === 'string'
          ? event.input.name
          : ''
    const match = SKILL_TOOL_NAME_RE.exec(raw.trim())
    return match ? { slug: match[1] } : undefined
  }
  const normalizedRoot = normalizePosixPath(catalogRoot).replace(/\/+$/, '')
  if (event.toolName === 'read') {
    const rawPath = typeof event.input.path === 'string' ? normalizePosixPath(event.input.path.trim()) : ''
    if (!rawPath.startsWith(`${normalizedRoot}/revisions/`)) return undefined
    const match = SKILL_PATH_RE.exec(rawPath)
    return match ? { slug: match[2], ref: match[1] } : undefined
  }
  if (event.toolName === 'bash') {
    const command = typeof event.input.command === 'string' ? normalizePosixPath(event.input.command) : ''
    if (!command.includes('mh-learned-')) return undefined
    for (const part of command.split(COMMAND_SEPARATOR_RE)) {
      if (!READ_COMMAND_RE.test(part) || SED_IN_PLACE_RE.test(part)) continue
      const readPart = part.split('>', 1)[0] ?? ''
      for (const match of readPart.matchAll(BASH_SKILL_FILE_RE)) {
        const ref = match[1]
        const slug = match[2]
        if (slug) return ref ? { slug, ref } : { slug }
      }
    }
  }
  return undefined
}

const EXPLORATION_TOOLS = new Set(['read', 'grep', 'find', 'ls'])
const READ_ONLY_SHELL_COMMANDS = new Set([
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'ag',
  'ack',
  'fd',
  'find',
  'ls',
  'll',
  'la',
  'tree',
  'cat',
  'head',
  'tail',
  'nl',
  'bat',
  'less',
  'more',
  'wc',
  'stat',
  'file',
  'which',
  'whereis',
  'command',
  'type',
  'pwd',
  'dirname',
  'basename',
  'realpath',
  'readlink',
  'test',
  '[',
  '[[',
  'get-childitem',
  'get-content',
  'select-string',
])
const READ_ONLY_GIT_SUBCOMMANDS = new Set(['grep', 'status', 'diff', 'log', 'show', 'rev-parse'])
const GIT_FLAGS_WITH_VALUE = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
])
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

function splitShellSegments(command: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (quote !== "'" && ch === '\\') {
      current += ch
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === ';' || ch === '\n') {
      if (current.trim()) segments.push(current.trim())
      current = ''
      continue
    }
    if ((ch === '&' || ch === '|') && command[i + 1] === ch) {
      if (current.trim()) segments.push(current.trim())
      current = ''
      i += 1
      continue
    }
    if (ch === '|') {
      if (current.trim()) segments.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) segments.push(current.trim())
  return segments
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (quote !== "'" && ch === '\\') {
      current += ch
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current) tokens.push(current)
  return tokens
}

function unquoteToken(token: string): string {
  if (
    token.length >= 2 &&
    ((token[0] === "'" && token.at(-1) === "'") || (token[0] === '"' && token.at(-1) === '"'))
  )
    return token.slice(1, -1)
  return token
}

function stripShellPrefixTokens(tokens: readonly string[]): string[] {
  let idx = 0
  while (idx < tokens.length) {
    const raw = tokens[idx]!
    if (raw === 'env' || ENV_ASSIGN_RE.test(raw)) {
      idx += 1
      continue
    }
    break
  }
  return tokens.slice(idx)
}

function isAssignmentOrCd(segment: string): boolean {
  const tokens = tokenizeShellSegment(segment)
  if (!tokens.length) return true
  if (unquoteToken(tokens[0]!) === 'cd') return true
  if (tokens[0] === 'export') return tokens.slice(1).every((token) => ENV_ASSIGN_RE.test(token))
  return stripShellPrefixTokens(tokens).length === 0
}

function hasNonNullOutputRedirect(segment: string): boolean {
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (quote !== "'" && ch === '\\') {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch !== '>') continue
    const fd = i > 0 ? segment[i - 1] : ''
    let after = segment.slice(i + 1)
    if (after.startsWith('>')) after = after.slice(1)
    const trimmedAfter = after.trimStart()
    if (
      fd === '2' &&
      (/^\/dev\/null(?=$|[\s;|&)])/.test(trimmedAfter) || /^&1(?=$|[\s;|&)])/.test(trimmedAfter))
    )
      continue
    if ((fd === '' || fd === '1') && /^&2(?=$|[\s;|&)])/.test(trimmedAfter)) continue
    return true
  }
  return false
}

function isReadOnlyGitInvocation(tokens: readonly string[]): boolean {
  let i = 1
  while (i < tokens.length) {
    const token = unquoteToken(tokens[i]!)
    if (GIT_FLAGS_WITH_VALUE.has(token)) {
      i += 2
      continue
    }
    if (token.startsWith('-')) {
      i += 1
      continue
    }
    return READ_ONLY_GIT_SUBCOMMANDS.has(token.toLowerCase())
  }
  return false
}

function isReadOnlyShellSegment(segment: string): boolean {
  if (hasNonNullOutputRedirect(segment)) return false
  const cmdTokens = stripShellPrefixTokens(tokenizeShellSegment(segment))
  if (!cmdTokens.length) return false
  const head = basename(unquoteToken(cmdTokens[0]!)).toLowerCase()
  if (READ_ONLY_SHELL_COMMANDS.has(head)) return true
  if (head === 'git') return isReadOnlyGitInvocation(cmdTokens)
  return false
}

function isReadOnlyShellCommand(command: string): boolean {
  const nonTrivial = splitShellSegments(command).filter((segment) => !isAssignmentOrCd(segment))
  return nonTrivial.length > 0 && nonTrivial.every(isReadOnlyShellSegment)
}

function summarizeShellCommand(command: string): string {
  const segments = splitShellSegments(command)
  const target = segments.find((segment) => !isAssignmentOrCd(segment)) ?? segments[0] ?? command
  const rawTokens = tokenizeShellSegment(target)
  const stripped = stripShellPrefixTokens(rawTokens)
  const chosen = (stripped.length ? stripped : rawTokens).slice(0, 4).map((token) => {
    if (token.length <= 64) return token
    const first = token[0]
    if ((first === "'" || first === '"') && token.at(-1) === first) return `${token.slice(0, 60)}...${first}`
    return `${token.slice(0, 61)}...`
  })
  return redactSignalText(chosen.join(' '), 120)
}

function summarizeInput(toolName: string, input: Record<string, unknown>): string {
  if (toolName === 'bash' || toolName === 'powershell') {
    const cmd = typeof input.command === 'string' ? input.command.trim() : ''
    if (!cmd) return toolName
    return summarizeShellCommand(cmd) || toolName
  }
  if (toolName === 'subagent') {
    const role = typeof input.subagent_type === 'string' ? input.subagent_type.trim() : 'agent'
    const desc = typeof input.description === 'string' ? input.description.trim() : ''
    return redactSignalText(desc ? `${role}: ${desc}` : role, 120)
  }
  if (['read', 'edit', 'write', 'grep', 'find', 'ls'].includes(toolName)) {
    const rawPath = typeof input.path === 'string' ? input.path.trim() : ''
    const fileLabel = rawPath ? basename(rawPath) : ''
    const pattern = typeof input.pattern === 'string' ? input.pattern.trim() : ''
    const detail = [fileLabel, pattern].filter(Boolean).join(' ')
    return redactSignalText(detail ? `${toolName} ${detail}` : toolName, 120)
  }
  return redactSignalText(toolName, 120)
}

function firstErrorLine(content?: ReadonlyArray<{ type: string; text?: string }>): string | undefined {
  if (!content) return undefined
  for (const item of content) {
    if (item.type === 'text' && typeof item.text === 'string') {
      const first = item.text
        .split('\n')
        .map((line) => line.trim())
        .find(Boolean)
      if (first) return redactSignalText(first, 160)
    }
  }
  return undefined
}

/**
 * Convert a tool result event into a compact redacted `WorkStep`, omitting `mh_skill_learning`
 * self-inspection calls and attaching detected skill loads.
 */
export function extractWorkStep(
  event: {
    toolName: string
    isError: boolean
    input: Record<string, unknown>
    content?: ReadonlyArray<{ type: string; text?: string }>
  },
  catalogRoot: string,
): WorkStep | undefined {
  if (event.toolName === 'mh_skill_learning') return undefined
  const loaded = detectSkillLoad(event, catalogRoot)
  const error = event.isError ? firstErrorLine(event.content) : undefined
  const command =
    (event.toolName === 'bash' || event.toolName === 'powershell') && typeof event.input.command === 'string'
      ? event.input.command
      : undefined
  const readOnlyLookup =
    EXPLORATION_TOOLS.has(event.toolName) || (command !== undefined && isReadOnlyShellCommand(command))
  return {
    tool: event.toolName,
    summary: loaded ? `${event.toolName} ${loaded.slug}` : summarizeInput(event.toolName, event.input),
    ...(event.isError ? { failed: true as const } : {}),
    ...(error ? { error } : {}),
    ...(loaded ? { loadedSkill: loaded.slug } : {}),
    ...(readOnlyLookup ? { readOnlyLookup: true as const } : {}),
  }
}

function isReadOnlyLookupStep(step: WorkStep): boolean {
  if (step.readOnlyLookup === true) return true
  if (EXPLORATION_TOOLS.has(step.tool)) return true
  if (step.tool === 'bash' || step.tool === 'powershell') return isReadOnlyShellCommand(step.summary)
  return false
}

/**
 * Retain every actionable failed step alongside its immediate recovery successor first,
 * then fill remaining budget up to `limit` with the newest steps (preserving order).
 */
export function trimWorkSteps(steps: readonly WorkStep[], limit = 80): WorkStep[] {
  if (steps.length <= limit) return [...steps]
  const kept = new Set<number>()
  steps.forEach((step, index) => {
    if (
      !step.failed ||
      isTransientEnvironmentError(step.error) ||
      isReadOnlyLookupStep(step) ||
      kept.size >= limit
    )
      return
    kept.add(index)
    if (index + 1 < steps.length && kept.size < limit) kept.add(index + 1)
  })
  for (let index = steps.length - 1; index >= 0 && kept.size < limit; index -= 1) kept.add(index)
  return steps.filter((_, index) => kept.has(index))
}

/**
 * Detect explicit procedural corrections or "use X instead of Y" guidance in English or Thai.
 */
export function detectUserCorrection(prompt: string): boolean {
  return USER_CORRECTION_RE.test(prompt)
}

/**
 * Return `true` when an error message reflects a missing tool, auth failure,
 * permission denial, or transient network issue rather than a reusable procedure pitfall.
 */
export function isTransientEnvironmentError(error: string | undefined): boolean {
  if (!error) return false
  return TRANSIENT_ERROR_RE.test(error)
}

function fingerprint(kind: SkillSignalKind, targetSlug: string | undefined, key: string): string {
  return createHash('sha256')
    .update(JSON.stringify([kind, targetSlug ?? null, key]))
    .digest('hex')
    .slice(0, 16)
}

function isRecoveryPair(prev: WorkStep, next: WorkStep): boolean {
  if (!prev.failed || next.failed) return false
  if (isTransientEnvironmentError(prev.error)) return false
  if (isReadOnlyLookupStep(prev) || isReadOnlyLookupStep(next)) return false
  return next.tool !== prev.tool || next.summary !== prev.summary
}

const ACTION_TOOLS = new Set(['bash', 'powershell', 'edit', 'write', 'subagent'])

/**
 * Distill at most one deduplicated `outdated_skill`, `technique`, or `correction`
 * signal from a settled turn's work steps and user prompt flags.
 */
export function evaluateTurnSignals(input: {
  steps: readonly WorkStep[]
  userCorrected: boolean
  loadedSkills: ReadonlySet<string>
  activeSlugs: ReadonlySet<string>
  seenFingerprints: ReadonlySet<string>
  maxSkills?: number
  now?: string
}): SkillSignal | null {
  const { steps, userCorrected, loadedSkills, activeSlugs, seenFingerprints } = input
  const maxSkills = input.maxSkills ?? 32
  const createdAt = input.now ?? new Date().toISOString()

  const loadedActiveSlug = [...loadedSkills].find((slug) => activeSlugs.has(slug))
  let recoveryIndex = -1
  for (let i = 0; i < steps.length - 1; i += 1) {
    if (isRecoveryPair(steps[i]!, steps[i + 1]!)) {
      recoveryIndex = i
      break
    }
  }

  if (loadedActiveSlug) {
    let loadedAt = steps.findIndex((step) => step.loadedSkill === loadedActiveSlug)
    if (loadedAt < 0) loadedAt = 0
    let postLoadRecovery = -1
    for (let i = loadedAt; i < steps.length - 1; i += 1) {
      if (isRecoveryPair(steps[i]!, steps[i + 1]!)) {
        postLoadRecovery = i
        break
      }
    }
    if (postLoadRecovery >= 0 || userCorrected) {
      const evidenceSteps =
        postLoadRecovery >= 0 ? [steps[postLoadRecovery]!, steps[postLoadRecovery + 1]!] : steps.slice(-2)
      const key =
        postLoadRecovery >= 0
          ? `${steps[postLoadRecovery]!.summary}->${steps[postLoadRecovery + 1]!.summary}`
          : 'user-correction'
      const id = fingerprint('outdated_skill', loadedActiveSlug, key)
      if (seenFingerprints.has(id)) return null
      const summary = redactSignalText(
        postLoadRecovery >= 0
          ? `Loaded skill ${loadedActiveSlug} hit failure (${steps[postLoadRecovery]!.summary}) before ${steps[postLoadRecovery + 1]!.summary} worked`
          : `User corrected workflow after loading ${loadedActiveSlug}`,
      )
      return {
        id,
        kind: 'outdated_skill',
        suggestedAction: 'update',
        targetSlug: loadedActiveSlug,
        summary,
        evidenceSteps,
        createdAt,
      }
    }
  }

  if (recoveryIndex >= 0) {
    const failed = steps[recoveryIndex]!
    const recovered = steps[recoveryIndex + 1]!
    const suggestedAction: 'create' | 'extend' = activeSlugs.size >= maxSkills ? 'extend' : 'create'
    const key = `${failed.summary}->${recovered.summary}`
    const id = fingerprint('technique', undefined, key)
    if (seenFingerprints.has(id)) return null
    const summary = redactSignalText(`Recovered from failed ${failed.summary} with ${recovered.summary}`)
    return {
      id,
      kind: 'technique',
      suggestedAction,
      summary,
      evidenceSteps: [failed, recovered],
      createdAt,
    }
  }

  if (userCorrected && steps.some((step) => !step.failed && ACTION_TOOLS.has(step.tool))) {
    const successSteps = steps.filter((step) => !step.failed && ACTION_TOOLS.has(step.tool)).slice(-2)
    const key = successSteps.map((step) => step.summary).join(';')
    const id = fingerprint('correction', undefined, key)
    if (seenFingerprints.has(id)) return null
    const summary = redactSignalText(
      `User corrected procedure followed by ${successSteps.map((s) => s.summary).join(', ')}`,
    )
    return {
      id,
      kind: 'correction',
      suggestedAction: 'create',
      summary,
      evidenceSteps: successSteps,
      createdAt,
    }
  }

  return null
}
