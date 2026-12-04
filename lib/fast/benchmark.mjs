#!/usr/bin/env node
/**
 * Read-only CLI wrapper for the offline `mahiro-fast` session benchmark.
 * Usage: node lib/fast/benchmark.mjs [--dir PATH] [--recent N] [--max-file-mb N] [--bloat-bytes N] [--json] [--help]
 */

import { parseArgs } from 'node:util'
import {
  DEFAULT_BLOAT_BYTES,
  DEFAULT_MAX_FILE_MB,
  DEFAULT_RECENT_LIMIT,
  formatBenchmarkReport,
  resolveDefaultSessionsDir,
  runSessionBenchmark,
} from './benchmark.ts'

function parsePositiveInt(value, fallback, allowZero = false) {
  if (value === undefined) return fallback
  const parsed = Number.parseInt(value, 10)
  if (!Number.isFinite(parsed) || (allowZero ? parsed < 0 : parsed <= 0)) {
    throw new Error(`Invalid numeric flag value: ${value}`)
  }
  return parsed
}

function printHelp() {
  const defaultDir = resolveDefaultSessionsDir()
  process.stdout.write(
    [
      'mahiro-fast offline Pi JSONL session benchmark (read-only)',
      '',
      'Options:',
      `  --dir <path>           Sessions root directory (default: ${defaultDir})`,
      `  --recent <n>           Max recent files per cohort (main/subagent), 0 for all (default: ${DEFAULT_RECENT_LIMIT})`,
      `  --max-file-mb <n>      Skip JSONL files larger than N MiB (default: ${DEFAULT_MAX_FILE_MB})`,
      `  --bloat-bytes <n>      Tool result bloat threshold in UTF-8 bytes (default: ${DEFAULT_BLOAT_BYTES})`,
      '  --json                 Emit machine-readable JSON instead of text summary',
      '  --help                 Show this help message',
      '',
    ].join('\n'),
  )
}

async function main() {
  const { values } = parseArgs({
    options: {
      dir: { type: 'string' },
      recent: { type: 'string' },
      'max-file-mb': { type: 'string' },
      'bloat-bytes': { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    strict: true,
    allowPositionals: false,
  })

  if (values.help) {
    printHelp()
    return
  }

  const report = await runSessionBenchmark({
    sessionsDir: values.dir,
    recent: parsePositiveInt(values.recent, DEFAULT_RECENT_LIMIT, true),
    maxFileMb: parsePositiveInt(values['max-file-mb'], DEFAULT_MAX_FILE_MB),
    bloatBytes: parsePositiveInt(values['bloat-bytes'], DEFAULT_BLOAT_BYTES),
  })

  if (values.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    process.stdout.write(`${formatBenchmarkReport(report)}\n`)
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
