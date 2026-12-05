/**
 * Metacharacter-free command tokenization and shell-wrapper blocking for mh_fast_run_checks.
 */

import { basename } from 'node:path'
import { isSecretPath } from '../../guards/secret-paths.mjs'

export const BLOCKED_CHECK_WRAPPERS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ash',
  'ksh',
  'csh',
  'tcsh',
  'fish',
  'cmd',
  'cmd.exe',
  'powershell',
  'pwsh',
  'sudo',
  'su',
  'doas',
  'env',
  'xargs',
  'eval',
  'exec',
  'nohup',
  'setsid',
  'osascript',
  'open',
  'script',
  'expect',
  'screen',
  'tmux',
  'chroot',
  'nsenter',
])

export interface IVerifiedCheckCommand {
  name: string
  command: string
  normalizedCommand: string
  argv: string[]
  cwd: string
  displayCwd: string
}

const UNSAFE_UNQUOTED_SHELL_CHARS = new Set([
  ';',
  '&',
  '|',
  '>',
  '<',
  '`',
  '$',
  '(',
  ')',
  '{',
  '}',
  '*',
  '?',
  '[',
  ']',
  '~',
  '\\',
  '#',
  '!',
])

export function formatShellSafeToken(token: string): string {
  if (/^[A-Za-z0-9_.,:/@=+-]+$/.test(token)) {
    return token
  }
  if (!token.includes("'")) {
    return `'${token}'`
  }
  if (!token.includes('"')) {
    return `"${token}"`
  }
  return `'${token.replaceAll("'", "'\"'\"'")}'`
}

/**
 * Parse a single metacharacter-free command into argv for `spawn(..., { shell: false })`.
 * Rejects shell operators, globs, expansions, inline env assignments, and blocked shell/exec wrappers.
 */
export function tokenizeSafeCheckCommand(rawCommand: string): {
  command: string
  normalizedCommand: string
  argv: string[]
} {
  if (typeof rawCommand !== 'string') {
    throw new Error('Check command must be a string')
  }
  if (rawCommand.includes('\0') || rawCommand.includes('\n') || rawCommand.includes('\r')) {
    throw new Error('Multi-line or NUL commands are not allowed in mh_fast_run_checks')
  }
  const command = rawCommand.trim()
  if (command.length === 0) {
    throw new Error('Check command cannot be empty')
  }

  const argv: string[] = []
  let current = ''
  let hasToken = false
  let quote: "'" | '"' | null = null

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!
    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        current += ch
      }
      continue
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '$' || ch === '`' || ch === '\\') {
        throw new Error(`Unsupported shell expansion or escape '${ch}' inside double quotes: ${command}`)
      } else {
        current += ch
      }
      continue
    }

    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        argv.push(current)
        current = ''
        hasToken = false
      }
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }

    if (UNSAFE_UNQUOTED_SHELL_CHARS.has(ch)) {
      throw new Error(
        `Shell metacharacter or glob '${ch}' is not allowed in mh_fast_run_checks; use native bash if shell features are required`,
      )
    }

    current += ch
    hasToken = true
  }

  if (quote !== null) {
    throw new Error(`Unclosed ${quote} quote in check command: ${command}`)
  }
  if (hasToken) {
    argv.push(current)
  }

  if (argv.length === 0 || !argv[0]) {
    throw new Error('Check command has no executable')
  }

  const exeToken = argv[0]
  if (exeToken.includes('=')) {
    throw new Error(`Inline environment assignments are not allowed in mh_fast_run_checks: ${exeToken}`)
  }

  const exeBase = basename(exeToken.replaceAll('\\', '/')).toLowerCase()
  const exeStem = exeBase.endsWith('.exe') ? exeBase.slice(0, -4) : exeBase
  if (BLOCKED_CHECK_WRAPPERS.has(exeBase) || BLOCKED_CHECK_WRAPPERS.has(exeStem)) {
    throw new Error(
      `Wrapper/shell executable '${exeToken}' is blocked in mh_fast_run_checks; run concrete tool binaries directly or use native bash`,
    )
  }
  if (isSecretPath(exeToken)) {
    throw new Error(`Blocked secret executable path: ${exeToken}`)
  }

  const normalizedCommand = argv.map((part) => formatShellSafeToken(part)).join(' ')
  return { command, normalizedCommand, argv }
}
