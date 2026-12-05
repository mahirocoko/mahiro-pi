/**
 * Read-only offline Pi JSONL session benchmark for `mahiro-fast`.
 * Analyzes local Pi session transcripts without modifying any session or runtime state.
 */

import { createReadStream } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { createInterface } from 'node:readline'

export const DEFAULT_MAX_FILE_MB = 15
export const DEFAULT_BLOAT_BYTES = 8_800
export const DEFAULT_RECENT_LIMIT = 30
const MAX_PLAUSIBLE_GAP_MS = 10 * 60 * 1000

const READ_EXPLORE_TOOLS = new Set(['read', 'grep', 'find', 'ls', 'mh_fast_outline', 'mh_fast_slices'])
const EDIT_WRITE_TOOLS = new Set(['edit', 'write', 'mh_fast_apply_edits'])
const BASH_CHECK_TOOLS = new Set(['bash', 'mh_fast_run_checks'])
const FAST_TOOL_NAMES = new Set([
  'mh_fast_outline',
  'mh_fast_slices',
  'mh_fast_apply_edits',
  'mh_fast_run_checks',
])
const SNAPSHOT_MARKER = '[mahiro-fast snapshot]'
const CODEMODE_TOOL_PATTERN =
  /\b(read|bash|mcp|grep|ls|find|edit|write|mh_fast_outline|mh_fast_slices|mh_fast_apply_edits|mh_fast_run_checks)\s*\(/g

export type SessionKind = 'main' | 'subagent'
export type SessionCohort = 'baseline' | 'fast_enabled'

export interface IBenchmarkOptions {
  sessionsDir?: string
  recent?: number
  maxFileMb?: number
  bloatBytes?: number
}

export interface ILatencySummary {
  count: number
  totalMs: number
  p50Ms: number
  p75Ms: number
  p90Ms: number
  maxMs: number
}

export interface IByteSummary {
  count: number
  overBloatCount: number
  overBloatRate: number
  p50Bytes: number
  p90Bytes: number
  maxBytes: number
}

export interface IStreakSummary {
  streaks: number
  extraTurns: number
  maxLength: number
}

export interface ICohortMetrics {
  sessions: number
  assistantTurns: number
  toolTurns: number
  toolCalls: number
  singleToolCallTurnRate: number
  llmLatency: ILatencySummary
  toolLatency: ILatencySummary
  llmWallShare: number
  promptCacheHitRate: number
  usageTokens: {
    input: number
    cacheRead: number
    cacheWrite: number
    output: number
  }
  codemodeCalls: number
  codemodeShare: number
  codemodeOps: Record<string, number>
  codemodeResultBytes: IByteSummary
  allToolResultBytes: IByteSummary
  fastToolCalls: Record<string, number>
  readExploreStreaks: IStreakSummary
  editWriteStreaks: IStreakSummary
  bashStreaks: IStreakSummary
  coldStartFirst3Turns: {
    turns: number
    toolCalls: Record<string, number>
  }
}

export interface IBenchmarkReport {
  generatedAt: string
  sessionsDir: string
  config: {
    recent: number
    maxFileMb: number
    bloatBytes: number
  }
  discoveredFiles: number
  skipped: {
    tooLarge: number
    symlinks: number
    unreadableOrEmpty: number
  }
  overall: ICohortMetrics
  byKind: {
    main: ICohortMetrics
    subagent: ICohortMetrics
  }
  byCohort: {
    mainBaseline: ICohortMetrics
    mainFastEnabled: ICohortMetrics
    subagentBaseline: ICohortMetrics
    subagentFastEnabled: ICohortMetrics
  }
}

interface ISessionCandidate {
  filePath: string
  mtimeMs: number
  sizeBytes: number
  kindHint: SessionKind
}

interface IParsedSessionStats {
  kind: SessionKind
  cohort: SessionCohort
  assistantTurns: number
  toolTurns: number
  toolCalls: number
  singleToolCallTurns: number
  llmDurationsMs: number[]
  toolDurationsMs: number[]
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  codemodeCalls: number
  codemodeOps: Record<string, number>
  codemodeResultSizes: number[]
  allToolResultSizes: number[]
  fastToolCalls: Record<string, number>
  readExploreStreakLengths: number[]
  editWriteStreakLengths: number[]
  bashStreakLengths: number[]
  coldStartTurns: number
  coldStartCalls: Record<string, number>
}

interface IAccumulator {
  sessions: number
  assistantTurns: number
  toolTurns: number
  toolCalls: number
  singleToolCallTurns: number
  llmDurationsMs: number[]
  toolDurationsMs: number[]
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  codemodeCalls: number
  codemodeOps: Record<string, number>
  codemodeResultSizes: number[]
  allToolResultSizes: number[]
  fastToolCalls: Record<string, number>
  readExploreStreakLengths: number[]
  editWriteStreakLengths: number[]
  bashStreakLengths: number[]
  coldStartTurns: number
  coldStartCalls: Record<string, number>
}

function createAccumulator(): IAccumulator {
  return {
    sessions: 0,
    assistantTurns: 0,
    toolTurns: 0,
    toolCalls: 0,
    singleToolCallTurns: 0,
    llmDurationsMs: [],
    toolDurationsMs: [],
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    codemodeCalls: 0,
    codemodeOps: {},
    codemodeResultSizes: [],
    allToolResultSizes: [],
    fastToolCalls: {},
    readExploreStreakLengths: [],
    editWriteStreakLengths: [],
    bashStreakLengths: [],
    coldStartTurns: 0,
    coldStartCalls: {},
  }
}

function incrementCounter(map: Record<string, number>, key: string, delta = 1): void {
  map[key] = (map[key] ?? 0) + delta
}

function mergeCounters(target: Record<string, number>, source: Record<string, number>): void {
  for (const [key, value] of Object.entries(source)) {
    target[key] = (target[key] ?? 0) + value
  }
}

function mergeStats(acc: IAccumulator, s: IParsedSessionStats): void {
  acc.sessions += 1
  acc.assistantTurns += s.assistantTurns
  acc.toolTurns += s.toolTurns
  acc.toolCalls += s.toolCalls
  acc.singleToolCallTurns += s.singleToolCallTurns
  acc.llmDurationsMs.push(...s.llmDurationsMs)
  acc.toolDurationsMs.push(...s.toolDurationsMs)
  acc.inputTokens += s.inputTokens
  acc.cacheReadTokens += s.cacheReadTokens
  acc.cacheWriteTokens += s.cacheWriteTokens
  acc.outputTokens += s.outputTokens
  acc.codemodeCalls += s.codemodeCalls
  mergeCounters(acc.codemodeOps, s.codemodeOps)
  acc.codemodeResultSizes.push(...s.codemodeResultSizes)
  acc.allToolResultSizes.push(...s.allToolResultSizes)
  mergeCounters(acc.fastToolCalls, s.fastToolCalls)
  acc.readExploreStreakLengths.push(...s.readExploreStreakLengths)
  acc.editWriteStreakLengths.push(...s.editWriteStreakLengths)
  acc.bashStreakLengths.push(...s.bashStreakLengths)
  acc.coldStartTurns += s.coldStartTurns
  mergeCounters(acc.coldStartCalls, s.coldStartCalls)
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx] ?? 0
}

function summarizeLatencies(values: number[]): ILatencySummary {
  const sorted = [...values].sort((a, b) => a - b)
  const totalMs = sorted.reduce((sum, v) => sum + v, 0)
  return {
    count: sorted.length,
    totalMs,
    p50Ms: percentile(sorted, 50),
    p75Ms: percentile(sorted, 75),
    p90Ms: percentile(sorted, 90),
    maxMs: sorted.length > 0 ? (sorted[sorted.length - 1] ?? 0) : 0,
  }
}

function summarizeBytes(values: number[], bloatBytes: number): IByteSummary {
  const sorted = [...values].sort((a, b) => a - b)
  let overBloatCount = 0
  for (const v of sorted) {
    if (v > bloatBytes) overBloatCount += 1
  }
  return {
    count: sorted.length,
    overBloatCount,
    overBloatRate: sorted.length > 0 ? overBloatCount / sorted.length : 0,
    p50Bytes: percentile(sorted, 50),
    p90Bytes: percentile(sorted, 90),
    maxBytes: sorted.length > 0 ? (sorted[sorted.length - 1] ?? 0) : 0,
  }
}

function summarizeStreaks(lengths: readonly number[]): IStreakSummary {
  let streaks = 0
  let extraTurns = 0
  let maxLength = 0
  for (const len of lengths) {
    if (len >= 2) {
      streaks += 1
      extraTurns += len - 1
      if (len > maxLength) maxLength = len
    }
  }
  return { streaks, extraTurns, maxLength }
}

function finalizeCohort(acc: IAccumulator, bloatBytes: number): ICohortMetrics {
  const llmLatency = summarizeLatencies(acc.llmDurationsMs)
  const toolLatency = summarizeLatencies(acc.toolDurationsMs)
  const totalMeasuredWall = llmLatency.totalMs + toolLatency.totalMs
  const totalPromptTokens = acc.inputTokens + acc.cacheReadTokens + acc.cacheWriteTokens
  return {
    sessions: acc.sessions,
    assistantTurns: acc.assistantTurns,
    toolTurns: acc.toolTurns,
    toolCalls: acc.toolCalls,
    singleToolCallTurnRate: acc.toolTurns > 0 ? acc.singleToolCallTurns / acc.toolTurns : 0,
    llmLatency,
    toolLatency,
    llmWallShare: totalMeasuredWall > 0 ? llmLatency.totalMs / totalMeasuredWall : 0,
    promptCacheHitRate: totalPromptTokens > 0 ? acc.cacheReadTokens / totalPromptTokens : 0,
    usageTokens: {
      input: acc.inputTokens,
      cacheRead: acc.cacheReadTokens,
      cacheWrite: acc.cacheWriteTokens,
      output: acc.outputTokens,
    },
    codemodeCalls: acc.codemodeCalls,
    codemodeShare: acc.toolCalls > 0 ? acc.codemodeCalls / acc.toolCalls : 0,
    codemodeOps: acc.codemodeOps,
    codemodeResultBytes: summarizeBytes(acc.codemodeResultSizes, bloatBytes),
    allToolResultBytes: summarizeBytes(acc.allToolResultSizes, bloatBytes),
    fastToolCalls: acc.fastToolCalls,
    readExploreStreaks: summarizeStreaks(acc.readExploreStreakLengths),
    editWriteStreaks: summarizeStreaks(acc.editWriteStreakLengths),
    bashStreaks: summarizeStreaks(acc.bashStreakLengths),
    coldStartFirst3Turns: {
      turns: acc.coldStartTurns,
      toolCalls: acc.coldStartCalls,
    },
  }
}

export function resolveDefaultSessionsDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const agentDir = env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent')
  return join(agentDir, 'sessions')
}

function classifyPathKind(filePath: string): SessionKind {
  const normalized = filePath.split(sep).join('/')
  return normalized.includes('/tasks/') ? 'subagent' : 'main'
}

async function discoverCandidates(
  dir: string,
  maxBytes: number,
  out: ISessionCandidate[],
  skipped: { tooLarge: number; symlinks: number },
): Promise<void> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const fullPath = join(dir, entry.name)
    if (entry.isSymbolicLink()) {
      skipped.symlinks += 1
      continue
    }
    if (entry.isDirectory()) {
      await discoverCandidates(fullPath, maxBytes, out, skipped)
      continue
    }
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
    try {
      const st = await lstat(fullPath)
      if (st.isSymbolicLink()) {
        skipped.symlinks += 1
        continue
      }
      if (st.size > maxBytes) {
        skipped.tooLarge += 1
        continue
      }
      out.push({
        filePath: fullPath,
        mtimeMs: st.mtimeMs,
        sizeBytes: st.size,
        kindHint: classifyPathKind(fullPath),
      })
    } catch {
      // Ignore unreadable file metadata.
    }
  }
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function extractTextBytesFromContent(content: unknown): number {
  if (typeof content === 'string') return Buffer.byteLength(content, 'utf8')
  if (!Array.isArray(content)) return 0
  let bytes = 0
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const rec = block as Record<string, unknown>
    if (typeof rec.text === 'string') {
      bytes += Buffer.byteLength(rec.text, 'utf8')
    } else if (typeof rec.thinking === 'string') {
      bytes += Buffer.byteLength(rec.thinking, 'utf8')
    }
  }
  return bytes
}

function contentContainsMarker(content: unknown, marker: string): boolean {
  if (typeof content === 'string') return content.includes(marker)
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const rec = block as Record<string, unknown>
    if (typeof rec.text === 'string' && rec.text.includes(marker)) return true
  }
  return false
}

function extractCodemodeOps(args: unknown): { ops: string[]; usedFastTool: boolean } {
  if (!args || typeof args !== 'object') return { ops: [], usedFastTool: false }
  const code = (args as Record<string, unknown>).code
  if (typeof code !== 'string') return { ops: [], usedFastTool: false }
  const ops: string[] = []
  let usedFastTool = false
  CODEMODE_TOOL_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = CODEMODE_TOOL_PATTERN.exec(code)) !== null) {
    const op = match[1]
    if (!op) continue
    ops.push(op)
    if (FAST_TOOL_NAMES.has(op)) usedFastTool = true
  }
  return { ops, usedFastTool }
}

async function parseSessionFile(candidate: ISessionCandidate): Promise<IParsedSessionStats | null> {
  let kind: SessionKind = candidate.kindHint
  let usedFast = false
  let assistantTurns = 0
  let toolTurns = 0
  let toolCalls = 0
  let singleToolCallTurns = 0
  const llmDurationsMs: number[] = []
  const toolDurationsMs: number[] = []
  let inputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let outputTokens = 0
  let codemodeCalls = 0
  const codemodeOps: Record<string, number> = {}
  const codemodeResultSizes: number[] = []
  const allToolResultSizes: number[] = []
  const fastToolCalls: Record<string, number> = {}
  const readExploreStreakLengths: number[] = []
  const editWriteStreakLengths: number[] = []
  const bashStreakLengths: number[] = []
  let coldStartTurns = 0
  const coldStartCalls: Record<string, number> = {}

  let activeReadStreak = 0
  let activeEditStreak = 0
  let activeBashStreak = 0

  const flushStreaks = (keepRead: boolean, keepEdit: boolean, keepBash: boolean): void => {
    if (!keepRead && activeReadStreak > 0) {
      readExploreStreakLengths.push(activeReadStreak)
      activeReadStreak = 0
    }
    if (!keepEdit && activeEditStreak > 0) {
      editWriteStreakLengths.push(activeEditStreak)
      activeEditStreak = 0
    }
    if (!keepBash && activeBashStreak > 0) {
      bashStreakLengths.push(activeBashStreak)
      activeBashStreak = 0
    }
  }

  let sawEntry = false
  let lastTriggerRole: 'user' | 'toolResult' | 'assistantWithTools' | null = null
  let lastTriggerTs: number | undefined

  const stream = createReadStream(candidate.filePath, { encoding: 'utf8' })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })

  try {
    for await (const rawLine of rl) {
      const line = rawLine.trim()
      if (!line) continue
      let entry: Record<string, unknown>
      try {
        entry = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      sawEntry = true

      if (entry.type === 'session') {
        if (typeof entry.parentSession === 'string' && entry.parentSession.length > 0) {
          kind = 'subagent'
        }
        continue
      }

      if (entry.type === 'custom' && typeof entry.customType === 'string') {
        if (entry.customType.includes('mahiro-fast')) usedFast = true
      }

      if (entry.type !== 'message') continue
      const message = entry.message as Record<string, unknown> | undefined
      if (!message || typeof message !== 'object') continue

      const role = message.role
      const entryTs = parseTimestampMs(message.timestamp) ?? parseTimestampMs(entry.timestamp)

      if (role === 'user') {
        if (contentContainsMarker(message.content, SNAPSHOT_MARKER)) usedFast = true
        lastTriggerRole = 'user'
        lastTriggerTs = entryTs
        continue
      }

      if (role === 'toolResult') {
        const resultBytes = extractTextBytesFromContent(message.content)
        allToolResultSizes.push(resultBytes)
        const toolName = typeof message.toolName === 'string' ? message.toolName : ''
        if (toolName === 'codemode') {
          codemodeResultSizes.push(resultBytes)
        }
        if (FAST_TOOL_NAMES.has(toolName)) {
          usedFast = true
        }
        if (
          lastTriggerRole === 'assistantWithTools' &&
          lastTriggerTs !== undefined &&
          entryTs !== undefined
        ) {
          const dt = entryTs - lastTriggerTs
          if (dt >= 0 && dt <= MAX_PLAUSIBLE_GAP_MS) {
            toolDurationsMs.push(dt)
          }
        }
        lastTriggerRole = 'toolResult'
        lastTriggerTs = entryTs
        continue
      }

      if (role === 'assistant') {
        assistantTurns += 1
        if (
          (lastTriggerRole === 'user' || lastTriggerRole === 'toolResult') &&
          lastTriggerTs !== undefined &&
          entryTs !== undefined
        ) {
          const dt = entryTs - lastTriggerTs
          if (dt >= 0 && dt <= MAX_PLAUSIBLE_GAP_MS) {
            llmDurationsMs.push(dt)
          }
        }

        const usage = message.usage as Record<string, unknown> | undefined
        if (usage && typeof usage === 'object') {
          if (typeof usage.input === 'number') inputTokens += usage.input
          if (typeof usage.cacheRead === 'number') cacheReadTokens += usage.cacheRead
          if (typeof usage.cacheWrite === 'number') cacheWriteTokens += usage.cacheWrite
          if (typeof usage.output === 'number') outputTokens += usage.output
        }

        const blocks = Array.isArray(message.content) ? message.content : []
        const callNames: string[] = []
        for (const block of blocks) {
          if (!block || typeof block !== 'object') continue
          const rec = block as Record<string, unknown>
          if (rec.type !== 'toolCall' || typeof rec.name !== 'string') continue
          const name = rec.name
          callNames.push(name)
          toolCalls += 1
          if (FAST_TOOL_NAMES.has(name)) {
            usedFast = true
            incrementCounter(fastToolCalls, name)
          }
          if (name === 'codemode') {
            codemodeCalls += 1
            const parsed = extractCodemodeOps(rec.arguments)
            for (const op of parsed.ops) {
              incrementCounter(codemodeOps, op)
              if (FAST_TOOL_NAMES.has(op)) {
                incrementCounter(fastToolCalls, op)
              }
            }
            if (parsed.usedFastTool) usedFast = true
          }
          if (assistantTurns <= 3) {
            incrementCounter(coldStartCalls, name)
          }
        }

        if (assistantTurns <= 3) {
          coldStartTurns += 1
        }

        if (callNames.length > 0) {
          toolTurns += 1
          if (callNames.length === 1) singleToolCallTurns += 1

          const allRead = callNames.every((name) => READ_EXPLORE_TOOLS.has(name))
          const allEdit = callNames.every((name) => EDIT_WRITE_TOOLS.has(name))
          const allBash = callNames.every((name) => BASH_CHECK_TOOLS.has(name))

          flushStreaks(allRead, allEdit, allBash)
          if (allRead) activeReadStreak += 1
          if (allEdit) activeEditStreak += 1
          if (allBash) activeBashStreak += 1

          lastTriggerRole = 'assistantWithTools'
          lastTriggerTs = entryTs
        } else {
          flushStreaks(false, false, false)
          lastTriggerRole = null
          lastTriggerTs = undefined
        }
      }
    }
  } finally {
    rl.close()
    stream.destroy()
  }

  flushStreaks(false, false, false)

  if (!sawEntry || assistantTurns === 0) return null

  return {
    kind,
    cohort: usedFast ? 'fast_enabled' : 'baseline',
    assistantTurns,
    toolTurns,
    toolCalls,
    singleToolCallTurns,
    llmDurationsMs,
    toolDurationsMs,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    codemodeCalls,
    codemodeOps,
    codemodeResultSizes,
    allToolResultSizes,
    fastToolCalls,
    readExploreStreakLengths,
    editWriteStreakLengths,
    bashStreakLengths,
    coldStartTurns,
    coldStartCalls,
  }
}

/**
 * Runs the read-only Pi JSONL session benchmark over `options.sessionsDir`.
 */
export async function runSessionBenchmark(options: IBenchmarkOptions = {}): Promise<IBenchmarkReport> {
  const sessionsDir = options.sessionsDir ?? resolveDefaultSessionsDir()
  const recent = options.recent ?? DEFAULT_RECENT_LIMIT
  const maxFileMb = options.maxFileMb ?? DEFAULT_MAX_FILE_MB
  const bloatBytes = options.bloatBytes ?? DEFAULT_BLOAT_BYTES
  const maxBytes = maxFileMb * 1024 * 1024

  const candidates: ISessionCandidate[] = []
  const skipped = { tooLarge: 0, symlinks: 0, unreadableOrEmpty: 0 }

  await discoverCandidates(sessionsDir, maxBytes, candidates, skipped)
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)

  const mainCandidates = candidates.filter((c) => c.kindHint === 'main')
  const subagentCandidates = candidates.filter((c) => c.kindHint === 'subagent')

  const selected = [
    ...(recent > 0 ? mainCandidates.slice(0, recent) : mainCandidates),
    ...(recent > 0 ? subagentCandidates.slice(0, recent) : subagentCandidates),
  ]

  const overallAcc = createAccumulator()
  const mainAcc = createAccumulator()
  const subagentAcc = createAccumulator()
  const mainBaselineAcc = createAccumulator()
  const mainFastAcc = createAccumulator()
  const subagentBaselineAcc = createAccumulator()
  const subagentFastAcc = createAccumulator()

  for (const candidate of selected) {
    let stats: IParsedSessionStats | null = null
    try {
      stats = await parseSessionFile(candidate)
    } catch {
      skipped.unreadableOrEmpty += 1
      continue
    }
    if (!stats) {
      skipped.unreadableOrEmpty += 1
      continue
    }

    mergeStats(overallAcc, stats)
    if (stats.kind === 'main') {
      mergeStats(mainAcc, stats)
      mergeStats(stats.cohort === 'fast_enabled' ? mainFastAcc : mainBaselineAcc, stats)
    } else {
      mergeStats(subagentAcc, stats)
      mergeStats(stats.cohort === 'fast_enabled' ? subagentFastAcc : subagentBaselineAcc, stats)
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    sessionsDir,
    config: {
      recent,
      maxFileMb,
      bloatBytes,
    },
    discoveredFiles: candidates.length,
    skipped,
    overall: finalizeCohort(overallAcc, bloatBytes),
    byKind: {
      main: finalizeCohort(mainAcc, bloatBytes),
      subagent: finalizeCohort(subagentAcc, bloatBytes),
    },
    byCohort: {
      mainBaseline: finalizeCohort(mainBaselineAcc, bloatBytes),
      mainFastEnabled: finalizeCohort(mainFastAcc, bloatBytes),
      subagentBaseline: finalizeCohort(subagentBaselineAcc, bloatBytes),
      subagentFastEnabled: finalizeCohort(subagentFastAcc, bloatBytes),
    },
  }
}

function formatMs(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)}KB`
}

function formatCohortBlock(label: string, m: ICohortMetrics): string {
  if (m.sessions === 0) return `${label}: 0 sessions`
  const fastCalls = Object.entries(m.fastToolCalls)
    .map(([k, v]) => `${k}=${v}`)
    .join(', ')
  return [
    `${label}: sessions=${m.sessions}, assistantTurns=${m.assistantTurns}, toolTurns=${m.toolTurns}, toolCalls=${m.toolCalls}`,
    `  wall: llmShare=${(m.llmWallShare * 100).toFixed(1)}%, llm(p50=${formatMs(m.llmLatency.p50Ms)}, p75=${formatMs(m.llmLatency.p75Ms)}, p90=${formatMs(m.llmLatency.p90Ms)}, total=${formatMs(m.llmLatency.totalMs)}), tool(p50=${formatMs(m.toolLatency.p50Ms)}, p90=${formatMs(m.toolLatency.p90Ms)})`,
    `  cacheHit=${(m.promptCacheHitRate * 100).toFixed(1)}%, singleToolTurn=${(m.singleToolCallTurnRate * 100).toFixed(1)}%, codemode=${m.codemodeCalls} (${(m.codemodeShare * 100).toFixed(1)}%)`,
    `  bloat: codemode(>limit=${m.codemodeResultBytes.overBloatCount}/${m.codemodeResultBytes.count} [${(m.codemodeResultBytes.overBloatRate * 100).toFixed(1)}%], p90=${formatKb(m.codemodeResultBytes.p90Bytes)}, max=${formatKb(m.codemodeResultBytes.maxBytes)}), allTools(>limit=${m.allToolResultBytes.overBloatCount}/${m.allToolResultBytes.count})`,
    `  streaks: readExplore=${m.readExploreStreaks.streaks} (extra=${m.readExploreStreaks.extraTurns}, max=${m.readExploreStreaks.maxLength}), editWrite=${m.editWriteStreaks.streaks} (extra=${m.editWriteStreaks.extraTurns}), bash=${m.bashStreaks.streaks} (extra=${m.bashStreaks.extraTurns})`,
    `  fastTools: ${fastCalls || 'none'}`,
  ].join('\n')
}

export function formatBenchmarkReport(report: IBenchmarkReport): string {
  return [
    `mahiro-fast offline session benchmark (${report.sessionsDir})`,
    `config: recent=${report.config.recent}/kind, maxFileMb=${report.config.maxFileMb}, bloatBytes=${report.config.bloatBytes} | discovered=${report.discoveredFiles}, skipped(tooLarge=${report.skipped.tooLarge}, symlinks=${report.skipped.symlinks}, empty=${report.skipped.unreadableOrEmpty})`,
    '',
    formatCohortBlock('overall', report.overall),
    '',
    formatCohortBlock('main (all)', report.byKind.main),
    formatCohortBlock('main (baseline)', report.byCohort.mainBaseline),
    formatCohortBlock('main (fast-enabled)', report.byCohort.mainFastEnabled),
    '',
    formatCohortBlock('subagent (all)', report.byKind.subagent),
    formatCohortBlock('subagent (baseline)', report.byCohort.subagentBaseline),
    formatCohortBlock('subagent (fast-enabled)', report.byCohort.subagentFastEnabled),
  ].join('\n')
}
