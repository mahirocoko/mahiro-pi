/**
 * Multi-language structural symbol/section outliner for mahiro-fast.
 * Adapted in clean TypeScript from INK-Q/agy-fast (MIT).
 */

import { extname } from 'node:path'
import { fitSectionsToByteBudget } from './budget.ts'

export interface IOutlineSymbol {
  line: number
  endLine?: number
  kind: string
  name: string
  signature: string
  depth: number
}

export interface IFileOutlineResult {
  path: string
  language: string
  totalLines: number
  symbols: IOutlineSymbol[]
  fallbackLines: string[]
}

const TS_JS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const C_STYLE_EXTS = new Set(['.c', '.h', '.cc', '.cpp', '.hpp', '.java', '.kt', '.kts', '.cs', '.swift'])
const SHELL_EXTS = new Set(['.sh', '.bash', '.zsh'])
const MARKUP_EXTS = new Set(['.html', '.htm', '.vue', '.svelte'])
const STYLE_EXTS = new Set(['.css', '.scss', '.sass'])
const MARKDOWN_EXTS = new Set(['.md', '.mdx'])
const YAML_EXTS = new Set(['.yaml', '.yml'])
const JSON_EXTS = new Set(['.json', '.jsonc'])

/** Infer a concise language category from the file path. */
export function detectOutlineLanguage(filePath: string): string {
  const ext = extname(filePath).toLowerCase()
  if (TS_JS_EXTS.has(ext)) return 'ts-js'
  if (ext === '.py' || ext === '.pyi') return 'python'
  if (ext === '.go') return 'go'
  if (ext === '.rs') return 'rust'
  if (C_STYLE_EXTS.has(ext)) return 'c-style'
  if (ext === '.gd') return 'gdscript'
  if (SHELL_EXTS.has(ext)) return 'shell'
  if (MARKUP_EXTS.has(ext)) return 'markup'
  if (STYLE_EXTS.has(ext)) return 'css'
  if (MARKDOWN_EXTS.has(ext)) return 'markdown'
  if (JSON_EXTS.has(ext)) return 'json'
  if (YAML_EXTS.has(ext)) return 'yaml'
  if (ext === '.toml') return 'toml'
  return 'text'
}

function cleanSig(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, 110)
}

function countBracesOutsideStrings(line: string): number {
  let delta = 0
  let quote: string | null = null
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    const next = line[i + 1]
    if (!quote && ch === '/' && next === '/') {
      break
    }
    if (quote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '{') delta += 1
    else if (ch === '}') delta -= 1
  }
  return delta
}

function findMatchingBraceLine(lines: readonly string[], startIdx: number): number | undefined {
  let depth = 0
  let sawOpen = false
  const limit = Math.min(lines.length, startIdx + 2_000)
  for (let i = startIdx; i < limit; i += 1) {
    const d = countBracesOutsideStrings(lines[i]!)
    if (lines[i]!.includes('{')) {
      sawOpen = true
    }
    depth += d
    if (sawOpen && depth <= 0) {
      return i + 1
    }
  }
  return undefined
}

function extractTsJs(lines: readonly string[]): IOutlineSymbol[] {
  const symbols: IOutlineSymbol[] = []
  let braceDepth = 0
  let inBlockComment = false

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!
    const trimmed = raw.trim()
    const lineNum = i + 1

    if (inBlockComment) {
      if (trimmed.includes('*/')) {
        inBlockComment = false
      }
      continue
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) {
        inBlockComment = true
      }
      continue
    }
    if (trimmed.startsWith('//') || trimmed.length === 0) {
      braceDepth = Math.max(0, braceDepth + countBracesOutsideStrings(raw))
      continue
    }

    const depth = braceDepth > 0 ? 1 : 0
    let match: RegExpMatchArray | null = null

    if (
      (match = trimmed.match(
        /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?(class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
      ))
    ) {
      const endLine = trimmed.includes('{') ? findMatchingBraceLine(lines, i) : undefined
      symbols.push({
        line: lineNum,
        endLine,
        kind: match[1]!,
        name: match[2]!,
        signature: cleanSig(trimmed),
        depth,
      })
    } else if (
      (match = trimmed.match(
        /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/,
      ))
    ) {
      const endLine = findMatchingBraceLine(lines, i)
      symbols.push({
        line: lineNum,
        endLine,
        kind: 'fn',
        name: match[1]!,
        signature: cleanSig(trimmed),
        depth,
      })
    } else if (
      braceDepth === 0 &&
      (match = trimmed.match(
        /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/,
      ))
    ) {
      const endLine = trimmed.includes('{') ? findMatchingBraceLine(lines, i) : undefined
      symbols.push({
        line: lineNum,
        endLine,
        kind: 'fn',
        name: match[1]!,
        signature: cleanSig(trimmed),
        depth: 0,
      })
    } else if (
      braceDepth === 1 &&
      (match = trimmed.match(
        /^(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?::[^{;]+)?\{/,
      )) &&
      !['if', 'for', 'while', 'switch', 'catch'].includes(match[1]!)
    ) {
      const endLine = findMatchingBraceLine(lines, i)
      symbols.push({
        line: lineNum,
        endLine,
        kind: 'method',
        name: match[1]!,
        signature: cleanSig(trimmed),
        depth: 1,
      })
    }

    braceDepth = Math.max(0, braceDepth + countBracesOutsideStrings(raw))
  }

  return symbols
}

function extractPython(lines: readonly string[]): IOutlineSymbol[] {
  const symbols: IOutlineSymbol[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!
    const match = raw.match(/^([ \t]*)(?:(async\s+def|def|class)\s+([A-Za-z_]\w*)([^:#]*))/)
    if (!match) continue
    const indent = match[1]!.length
    const kind = match[2]!.includes('class') ? 'class' : 'def'
    symbols.push({
      line: i + 1,
      kind,
      name: match[3]!,
      signature: cleanSig(raw.trim()),
      depth: indent >= 2 ? 1 : 0,
    })
  }
  return symbols
}

function extractGo(lines: readonly string[]): IOutlineSymbol[] {
  const symbols: IOutlineSymbol[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim()
    let match: RegExpMatchArray | null = null
    if ((match = trimmed.match(/^func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)/))) {
      symbols.push({
        line: i + 1,
        endLine: findMatchingBraceLine(lines, i),
        kind: 'func',
        name: match[1]!,
        signature: cleanSig(trimmed),
        depth: 0,
      })
    } else if ((match = trimmed.match(/^type\s+([A-Za-z_]\w*)\s+(struct|interface)/))) {
      symbols.push({
        line: i + 1,
        endLine: findMatchingBraceLine(lines, i),
        kind: match[2]!,
        name: match[1]!,
        signature: cleanSig(trimmed),
        depth: 0,
      })
    }
  }
  return symbols
}

function extractRust(lines: readonly string[]): IOutlineSymbol[] {
  const symbols: IOutlineSymbol[] = []
  let braceDepth = 0
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!
    const trimmed = raw.trim()
    let match: RegExpMatchArray | null = null
    if (
      (match = trimmed.match(
        /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|trait|mod)\s+([A-Za-z_]\w*)/,
      ))
    ) {
      symbols.push({
        line: i + 1,
        endLine: trimmed.includes('{') ? findMatchingBraceLine(lines, i) : undefined,
        kind: match[1]!,
        name: match[2]!,
        signature: cleanSig(trimmed),
        depth: braceDepth > 0 ? 1 : 0,
      })
    } else if ((match = trimmed.match(/^impl(?:<[^>]+>)?\s+([^{]+)/))) {
      symbols.push({
        line: i + 1,
        endLine: findMatchingBraceLine(lines, i),
        kind: 'impl',
        name: match[1]!.trim(),
        signature: cleanSig(trimmed),
        depth: braceDepth > 0 ? 1 : 0,
      })
    }
    braceDepth = Math.max(0, braceDepth + countBracesOutsideStrings(raw))
  }
  return symbols
}

function extractCStyle(lines: readonly string[]): IOutlineSymbol[] {
  const symbols: IOutlineSymbol[] = []
  let braceDepth = 0
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!
    const trimmed = raw.trim()
    let match: RegExpMatchArray | null = null
    if (
      (match = trimmed.match(
        /^(?:(?:public|private|protected|internal|final|abstract|static|open|sealed|data)\s+)*(class|struct|interface|enum|protocol|extension|namespace)\s+([A-Za-z_]\w*)/,
      ))
    ) {
      symbols.push({
        line: i + 1,
        endLine: trimmed.includes('{') ? findMatchingBraceLine(lines, i) : undefined,
        kind: match[1]!,
        name: match[2]!,
        signature: cleanSig(trimmed),
        depth: braceDepth > 0 ? 1 : 0,
      })
    } else if (
      braceDepth <= 1 &&
      (match = trimmed.match(
        /^(?:func\s+|(?:[A-Za-z_][\w:<>*&\s\[\]?]+\s+)+)([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:->[^{]+)?\{/,
      )) &&
      !['if', 'for', 'while', 'switch', 'catch'].includes(match[1]!)
    ) {
      symbols.push({
        line: i + 1,
        endLine: findMatchingBraceLine(lines, i),
        kind: 'fn',
        name: match[1]!,
        signature: cleanSig(trimmed),
        depth: braceDepth > 0 ? 1 : 0,
      })
    }
    braceDepth = Math.max(0, braceDepth + countBracesOutsideStrings(raw))
  }
  return symbols
}

function extractGdScript(lines: readonly string[]): IOutlineSymbol[] {
  const symbols: IOutlineSymbol[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!
    const match = raw.match(/^(\s*)(?:static\s+)?(class_name|class|signal|enum|func)\s+([A-Za-z_]\w*)/)
    if (!match) continue
    symbols.push({
      line: i + 1,
      kind: match[2]!,
      name: match[3]!,
      signature: cleanSig(raw.trim()),
      depth: match[1]!.length > 0 ? 1 : 0,
    })
  }
  return symbols
}

function extractShell(lines: readonly string[]): IOutlineSymbol[] {
  const symbols: IOutlineSymbol[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim()
    const match = trimmed.match(/^(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\s*\)\s*\{?/)
    if (!match) continue
    symbols.push({
      line: i + 1,
      kind: 'fn',
      name: match[1]!,
      signature: cleanSig(trimmed),
      depth: 0,
    })
  }
  return symbols
}

function extractMarkdown(lines: readonly string[]): IOutlineSymbol[] {
  const symbols: IOutlineSymbol[] = []
  let inFence = false
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const match = trimmed.match(/^(#{1,4})\s+(.+?)\s*#*$/)
    if (!match) continue
    const level = match[1]!.length
    symbols.push({
      line: i + 1,
      kind: `h${level}`,
      name: match[2]!,
      signature: cleanSig(trimmed),
      depth: level > 1 ? 1 : 0,
    })
  }
  return symbols
}

function extractMarkup(lines: readonly string[]): IOutlineSymbol[] {
  const symbols: IOutlineSymbol[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim()
    const match = trimmed.match(/^<(script|style|template|section|main|header|nav)\b([^>]*)>/i)
    if (!match) continue
    symbols.push({
      line: i + 1,
      kind: 'tag',
      name: match[1]!.toLowerCase(),
      signature: cleanSig(trimmed),
      depth: 0,
    })
  }
  return symbols
}

function extractCss(lines: readonly string[]): IOutlineSymbol[] {
  const symbols: IOutlineSymbol[] = []
  let braceDepth = 0
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!
    const trimmed = raw.trim()
    if (braceDepth === 0 && (trimmed.startsWith('@') || trimmed.endsWith('{'))) {
      symbols.push({
        line: i + 1,
        kind: trimmed.startsWith('@') ? 'at-rule' : 'selector',
        name: cleanSig(trimmed.replace(/\{$/, '')),
        signature: cleanSig(trimmed),
        depth: 0,
      })
    }
    braceDepth = Math.max(0, braceDepth + countBracesOutsideStrings(raw))
  }
  return symbols
}

function extractStructuredKeys(lines: readonly string[], language: string): IOutlineSymbol[] {
  const symbols: IOutlineSymbol[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!
    if (language === 'toml') {
      const match = raw.trim().match(/^(\[\[?[^\]]+\]\]?)/)
      if (match) {
        symbols.push({
          line: i + 1,
          kind: 'section',
          name: match[1]!,
          signature: cleanSig(match[1]!),
          depth: match[1]!.startsWith('[[') ? 1 : 0,
        })
      }
      continue
    }

    if (language === 'yaml') {
      const match = raw.match(/^(  )?([A-Za-z0-9_.-]+):(?:\s|$)/)
      if (match) {
        symbols.push({
          line: i + 1,
          kind: 'key',
          name: match[2]!,
          signature: cleanSig(raw.trim()),
          depth: match[1] ? 1 : 0,
        })
      }
      continue
    }

    const match = raw.match(/^(  |    )?"([^"]+)":\s*/)
    if (match) {
      symbols.push({
        line: i + 1,
        kind: 'key',
        name: match[2]!,
        signature: cleanSig(raw.trim()),
        depth: match[1] && match[1].length >= 4 ? 1 : 0,
      })
    }
  }
  return symbols
}

/** Extract a concise structural outline for a source, markup, config, or Markdown file. */
export function extractFileOutline(displayPath: string, content: string): IFileOutlineResult {
  const lines = content.split(/\r?\n/)
  const language = detectOutlineLanguage(displayPath)

  let symbols: IOutlineSymbol[]
  switch (language) {
    case 'ts-js':
      symbols = extractTsJs(lines)
      break
    case 'python':
      symbols = extractPython(lines)
      break
    case 'go':
      symbols = extractGo(lines)
      break
    case 'rust':
      symbols = extractRust(lines)
      break
    case 'c-style':
      symbols = extractCStyle(lines)
      break
    case 'gdscript':
      symbols = extractGdScript(lines)
      break
    case 'shell':
      symbols = extractShell(lines)
      break
    case 'markdown':
      symbols = extractMarkdown(lines)
      break
    case 'markup':
      symbols = extractMarkup(lines)
      break
    case 'css':
      symbols = extractCss(lines)
      break
    case 'json':
    case 'yaml':
    case 'toml':
      symbols = extractStructuredKeys(lines, language)
      break
    default:
      symbols = []
      break
  }

  const fallbackLines =
    symbols.length > 0
      ? []
      : lines
          .slice(0, 20)
          .map((line, index) => `L${index + 1}: ${line}`)
          .filter((line) => line.trim().length > 0)

  return {
    path: displayPath,
    language,
    totalLines: lines.length,
    symbols,
    fallbackLines,
  }
}

function formatSymbols(symbols: readonly IOutlineSymbol[]): string {
  return symbols
    .map((symbol) => {
      const range =
        symbol.endLine && symbol.endLine > symbol.line
          ? `L${symbol.line}-${symbol.endLine}`
          : `L${symbol.line}`
      const indent = symbol.depth > 0 ? '  ' : ''
      return `${indent}${range} [${symbol.kind}] ${symbol.signature}`
    })
    .join('\n')
}

/** Format one or more file outlines inside maxBytes UTF-8 via depth-pruning then water-filling. */
export function packOutlineToBudget(
  outlines: readonly IFileOutlineResult[],
  maxBytes: number,
): { text: string; bytes: number; truncatedCount: number } {
  const renderSections = (depthOnlyZero: boolean) =>
    outlines.map((outline) => {
      const header = `=== ${outline.path} (${outline.totalLines} lines, ${outline.language}) ===`
      if (outline.symbols.length === 0) {
        return {
          header,
          body: outline.fallbackLines.length > 0 ? outline.fallbackLines.join('\n') : '(empty file)',
        }
      }
      const chosen = depthOnlyZero ? outline.symbols.filter((sym) => sym.depth === 0) : outline.symbols
      const list = chosen.length > 0 ? chosen : outline.symbols.slice(0, 25)
      const omitted = outline.symbols.length - list.length
      const suffix = omitted > 0 ? `\n... (+${omitted} nested symbols omitted)` : ''
      return {
        header,
        body: `${formatSymbols(list)}${suffix}`,
      }
    })

  const fullFit = fitSectionsToByteBudget(renderSections(false), maxBytes)
  if (fullFit.truncatedCount === 0) {
    return fullFit
  }
  const prunedFit = fitSectionsToByteBudget(renderSections(true), maxBytes)
  return prunedFit.truncatedCount < fullFit.truncatedCount ? prunedFit : fullFit
}
