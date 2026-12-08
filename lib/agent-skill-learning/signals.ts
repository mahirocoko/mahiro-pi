import { createHash } from 'node:crypto'
import { basename } from 'node:path'

export type SkillSignalKind = 'correction' | 'technique' | 'outdated_skill'

export interface WorkStep {
  tool: string
  summary: string
  operation?: string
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

const DQUOTE_STR = String.raw`"(?:\\.|[^"\\])*(?:"|$)`
const SQUOTE_STR = String.raw`'[^']*(?:'|$)`
const ESC_DQUOTE_STR = String.raw`\\"(?:[^"\\]|\\\\\\"|\\\\(?!\\")|\\[^"\\])*(?:\\"|(?=")|\\?$)`
const ESC_SQUOTE_STR = String.raw`\\'(?:[^'\\]|\\\\\\'|\\\\(?!\\')|\\[^'\\])*(?:\\'|(?=')|\\?$)`
const SECRET_UNQUOTED_WORD = String.raw`(?:\\[^\r\n"']|[^\s"'\`,;)}\]&|\\])+`
const SECRET_QUOTED_OR_WORD = `(?:\\[redacted(?:-[a-z]+)?\\]|${DQUOTE_STR}|${SQUOTE_STR}|${ESC_DQUOTE_STR}|${ESC_SQUOTE_STR}|${SECRET_UNQUOTED_WORD})`
const SECRET_UNAMBIGUOUS_CORE = '(?:password|passwd|passphrase|credentials?|secret|token|apikey|jwt|cookie)'
const SECRET_KEY_CORE = `(?:bearer|auth(?:orization)?|(?:api|secret|private|access|signing|master|encryption|auth|client|ssh|session|service|webhook)[-_]?key|(?:[a-z][a-z0-9]{0,23})?${SECRET_UNAMBIGUOUS_CORE})`
const SECRET_KEY_NAME = `_{0,2}(?:[a-z0-9]{1,32}[-_]){0,8}${SECRET_KEY_CORE}(?:[-_][a-z0-9]{1,32}){0,8}`
const FLAG_VALUE_GUARD = `(?!-(?:-(?:[a-z][a-z0-9_-]*)?(?=$|[\\s=:])|[a-z](?=$|[\\s=])|${SECRET_KEY_NAME}(?=$|[\\s=:])))`

const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g
const HOST_PATH_PREFIX = String.raw`(?:(?:\$HOME|\$\{HOME\}|~)\/|\/(?:Users|home|var|private|etc)\/|file:\/\/)`
const QUOTED_PATH_LEAD = String.raw`(?:--?[a-z0-9_-]{1,64}=|-[a-z]{1,16}|[a-z_][a-z0-9_]{0,63}=|@)?`
const QUOTED_DQUOTE_PATH_RE = new RegExp(
  String.raw`(?<!\\)"(${QUOTED_PATH_LEAD})${HOST_PATH_PREFIX}(?:\\.|[^"\\])*("?)`,
  'gi',
)
const QUOTED_SQUOTE_PATH_RE = new RegExp(String.raw`'(${QUOTED_PATH_LEAD})${HOST_PATH_PREFIX}[^']*('?)`, 'gi')
const QUOTED_ESC_DQUOTE_PATH_RE = new RegExp(
  String.raw`\\"(${QUOTED_PATH_LEAD})${HOST_PATH_PREFIX}(?:[^"\\]|\\\\\\"|\\\\(?!\\")|\\[^"\\])*(\\"|(?=")|\\?$)`,
  'gi',
)
const UNQUOTED_PATH_TAIL = String.raw`(?:\\[^\r\n"']|[^\s'"\`;|&<>()\\])*`
const UNQUOTED_FILE_URL_RE = new RegExp(String.raw`(?<![a-z0-9+.-])file:\/\/${UNQUOTED_PATH_TAIL}`, 'gi')
const UNQUOTED_HOST_PATH_RE = new RegExp(
  String.raw`(^|[\s="'(:@<>;,|&\`]|(?:^|[\s;|&(])-[a-z]{1,16})(?:(?:\$HOME|\$\{HOME\}|~)\/|\/(?:Users|home|var|private|etc)\/)${UNQUOTED_PATH_TAIL}`,
  'gi',
)
const QUOTED_ESC_DQUOTE_URI_RE = new RegExp(
  String.raw`\\"(${QUOTED_PATH_LEAD})([a-z][a-z0-9+.-]{0,31}:\/\/(?:[^"\\]|\\\\\\"|\\\\(?!\\")|\\[^"\\])*)(\\"|(?=")|\\?$)`,
  'gi',
)
const QUOTED_DQUOTE_URI_RE = new RegExp(
  String.raw`(?<!\\)"(${QUOTED_PATH_LEAD})([a-z][a-z0-9+.-]{0,31}:\/\/(?:\\.|[^"\\])*)("?)`,
  'gi',
)
const QUOTED_SQUOTE_URI_RE = new RegExp(
  String.raw`'(${QUOTED_PATH_LEAD})([a-z][a-z0-9+.-]{0,31}:\/\/[^']*)('?)`,
  'gi',
)
const UNQUOTED_HTTP_URL_RE = new RegExp(String.raw`https?:\/\/(?:\\[^\r\n"']|[^\s'"\`;|&<>()\\])+`, 'gi')
const UNQUOTED_URI_RE = new RegExp(
  String.raw`(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/(?:\\[^\r\n"']|[^\s'"\`;|&<>()\\])+`,
  'gi',
)
const SHELL_RUNNER_C_PREFIX_RE = /(?:^|[\s;|&(])(?:[^\s"';|&()]*\/)?(?:ba|z)?sh\s+-[efhlmnuvx]*c\s+$/i

function shouldRedactNonHttpUri(uri: string): boolean {
  return uri.includes('@') || uri.includes('?')
}

function shouldRedactUri(uri: string): boolean {
  return /^https?:/i.test(uri) || shouldRedactNonHttpUri(uri)
}

function isShellRunnerCommandArg(full: string, quoteOffset: number, innerPrefix: string): boolean {
  if (!innerPrefix || innerPrefix.startsWith('-')) return false
  const prefixStart = Math.max(0, quoteOffset - 160)
  return SHELL_RUNNER_C_PREFIX_RE.test(full.slice(prefixStart, quoteOffset))
}

const SECRET_HEADER_NAME = String.raw`(?:Authorization|Proxy-Authorization|(?:Set-)?Cookie|X-[A-Za-z0-9-]{0,48}(?:Api[-_]?Key|Token|Secret|Auth|Password|Credential|Cookie))`
const SECRET_HEADER_ESC_DQUOTE_RE = new RegExp(
  String.raw`(\\"${SECRET_HEADER_NAME}:\s*)(?:[^"\\]|\\\\\\"|\\\\(?!\\")|\\[^"\\])*(\\"|(?=")|\\?$)`,
  'gi',
)
const SECRET_HEADER_DQUOTE_RE = new RegExp(
  String.raw`((?<!\\)"${SECRET_HEADER_NAME}:\s*)(?:\\.|[^"\\])*("?)`,
  'gi',
)
const SECRET_HEADER_SQUOTE_RE = new RegExp(String.raw`('${SECRET_HEADER_NAME}:\s*)[^']*('?)`, 'gi')
const SECRET_HEADER_UNQUOTED_RE = new RegExp(
  String.raw`((?:^|[\s\`({[,;|&])${SECRET_HEADER_NAME}:\s*)[^\r\n]+`,
  'gi',
)
const BEARER_TOKEN_RE = new RegExp(
  `(^|[\\s"'\`:=({[,;|&])(Bearer)(\\s+)(?=${FLAG_VALUE_GUARD})(${SECRET_QUOTED_OR_WORD})`,
  'gi',
)
const BASIC_AUTH_TOKEN_RE =
  /(^|[\s"'`:=({[,;|&])Basic\s+(?=[A-Za-z0-9+/=]{8,}(?=$|[\s"'`;,)}\]\\]))(?=(?:[^A-Z\s]*[A-Z])|(?:[^0-9\s]*[0-9])|(?:[^+/=\s]*[+/=]))[A-Za-z0-9+/=]+/g
const UNQUOTED_CRED = String.raw`[^\s"'\`:;,()\]&|]*:(?:\\[^\r\n"']|[^\s"'\`,;()\]&|\\])*`
const CURL_CRED_VAL = `(?:${DQUOTE_STR}|${SQUOTE_STR}|${ESC_DQUOTE_STR}|${ESC_SQUOTE_STR}|${UNQUOTED_CRED})`
const CURL_USER_QUOTED_ESC_DQUOTE_RE = new RegExp(
  String.raw`(^|[\s;|&("])\\"((?:-[uU]|--(?:proxy-)?user=)(?:[^"\\]|\\\\\\"|\\\\(?!\\")|\\[^"\\])*)(\\"|(?=")|\\?$)`,
  'g',
)
const CURL_USER_QUOTED_DQUOTE_RE = /(^|[\s;|&(])(?<!\\)"((?:-[uU]|--(?:proxy-)?user=)(?:\\.|[^"\\])*)("?)/g
const CURL_USER_QUOTED_SQUOTE_RE = /(^|[\s;|&(])'((?:-[uU]|--(?:proxy-)?user=)[^']*)('?)/g
const CURL_USER_SPACE_RE = new RegExp(`(^|[\\s;|&("'])(-[uU]|--(?:proxy-)?user)(\\s+)(${CURL_CRED_VAL})`, 'g')
const CURL_USER_EQ_RE = new RegExp(`(^|[\\s;|&("'])(--(?:proxy-)?user)=(${CURL_CRED_VAL})`, 'g')
const CURL_USER_ATTACHED_RE = new RegExp(`(^|[\\s;|&("'])(-[uU])(${CURL_CRED_VAL})`, 'g')
const SECRET_FLAG_SPACE_RE = new RegExp(
  `(^|[\\s;|&("'])((?!--?(?:no|skip|disable|without)[-_])--?${SECRET_KEY_NAME})(\\s+)(?:(?:Bearer|Basic|Token)\\s+(?=${FLAG_VALUE_GUARD})${SECRET_QUOTED_OR_WORD}|(?=${FLAG_VALUE_GUARD})${SECRET_QUOTED_OR_WORD})`,
  'gi',
)
const SECRET_QUOTED_ESC_DQUOTE_KV_RE = new RegExp(
  String.raw`(^|[\s;|&("])\\"(?:--?${SECRET_KEY_NAME}\s*[:=]|${SECRET_KEY_NAME}\s*[:=](?!\s*\\?["']))(?!\s*\[redacted(?:-[a-z]+)?\](?:\\"|(?=")|\\?$))(?:[^"\\]|\\\\\\"|\\\\(?!\\")|\\[^"\\])*(\\"|(?=")|\\?$)`,
  'gi',
)
const SECRET_QUOTED_DQUOTE_KV_RE = new RegExp(
  String.raw`(^|[\s;|&(])(?<!\\)"((?:--?${SECRET_KEY_NAME}\s*[:=]|${SECRET_KEY_NAME}\s*[:=](?!\s*\\?["']))(?!\s*\[redacted(?:-[a-z]+)?\](?:"|$))(?:\\.|[^"\\])*)("?)`,
  'gi',
)
const SECRET_QUOTED_SQUOTE_KV_RE = new RegExp(
  String.raw`(^|[\s;|&(])'((?:--?${SECRET_KEY_NAME}\s*[:=]|${SECRET_KEY_NAME}\s*[:=](?!\s*\\?["']))(?!\s*\[redacted(?:-[a-z]+)?\](?:'|$))[^']*)('?)`,
  'gi',
)
const SECRET_KV_KEY = `(?:${String.raw`\\"`}(?:--?)?${SECRET_KEY_NAME}${String.raw`\\"`}|${String.raw`\\'`}(?:--?)?${SECRET_KEY_NAME}${String.raw`\\'`}|"(?:--?)?${SECRET_KEY_NAME}"|'(?:--?)?${SECRET_KEY_NAME}'|(?:--?)?${SECRET_KEY_NAME})`
const SECRET_KV_RE = new RegExp(
  `(^|[\\s;|&("'[,{?])(${SECRET_KV_KEY})(\\s*[:=]\\s*)(${SECRET_QUOTED_OR_WORD})`,
  'gi',
)

/**
 * Strip URLs, host/user paths, credential/secret tokens, and control characters
 * from signal summaries so diagnostics never leak sensitive context.
 */
export function redactSignalText(raw: string, maxLen = 180): string {
  const cleaned = raw
    .replace(PEM_BLOCK_RE, '[redacted-key]')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(QUOTED_ESC_DQUOTE_PATH_RE, '\\"$1[path]$2')
    .replace(QUOTED_DQUOTE_PATH_RE, '"$1[path]$2')
    .replace(QUOTED_SQUOTE_PATH_RE, "'$1[path]$2")
    .replace(UNQUOTED_FILE_URL_RE, '[path]')
    .replace(QUOTED_ESC_DQUOTE_URI_RE, (match, lead: string, uri: string, close: string) =>
      shouldRedactUri(uri) ? `\\"${lead}[url]${close}` : match,
    )
    .replace(
      QUOTED_DQUOTE_URI_RE,
      (match, lead: string, uri: string, close: string, offset: number, full: string) => {
        if (!shouldRedactUri(uri)) return match
        if (lead && isShellRunnerCommandArg(full, offset, lead)) return match
        return `"${lead}[url]${close}`
      },
    )
    .replace(
      QUOTED_SQUOTE_URI_RE,
      (match, lead: string, uri: string, close: string, offset: number, full: string) => {
        if (!shouldRedactUri(uri)) return match
        if (lead && isShellRunnerCommandArg(full, offset, lead)) return match
        return `'${lead}[url]${close}`
      },
    )
    .replace(UNQUOTED_HTTP_URL_RE, '[url]')
    .replace(UNQUOTED_URI_RE, (match) => (shouldRedactNonHttpUri(match) ? '[url]' : match))
    .replace(UNQUOTED_HOST_PATH_RE, '$1[path]')
    .replace(/\b(?:sk-(?:proj-)?[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]{16,})\b/gi, '[redacted-token]')
    .replace(SECRET_HEADER_ESC_DQUOTE_RE, '$1[redacted]$2')
    .replace(SECRET_HEADER_DQUOTE_RE, '$1[redacted]$2')
    .replace(SECRET_HEADER_SQUOTE_RE, '$1[redacted]$2')
    .replace(SECRET_HEADER_UNQUOTED_RE, '$1[redacted]')
    .replace(CURL_USER_QUOTED_ESC_DQUOTE_RE, (match, pre: string, body: string, close: string) =>
      body.includes(':') ? `${pre}\\"[redacted]${close}` : match,
    )
    .replace(CURL_USER_QUOTED_DQUOTE_RE, (match, pre: string, body: string, close: string) =>
      body.includes(':') ? `${pre}"[redacted]${close}` : match,
    )
    .replace(CURL_USER_QUOTED_SQUOTE_RE, (match, pre: string, body: string, close: string) =>
      body.includes(':') ? `${pre}'[redacted]${close}` : match,
    )
    .replace(CURL_USER_SPACE_RE, (match, pre: string, flag: string, sp: string, val: string) =>
      val.includes(':') ? `${pre}${flag}${sp}[redacted]` : match,
    )
    .replace(CURL_USER_EQ_RE, (match, pre: string, flag: string, val: string) =>
      val.includes(':') ? `${pre}${flag}=[redacted]` : match,
    )
    .replace(CURL_USER_ATTACHED_RE, (match, pre: string, flag: string, val: string) =>
      val.includes(':') ? `${pre}${flag}[redacted]` : match,
    )
    .replace(BEARER_TOKEN_RE, '$1$2$3[redacted]')
    .replace(BASIC_AUTH_TOKEN_RE, '$1Basic [redacted]')
    .replace(SECRET_FLAG_SPACE_RE, '$1$2$3[redacted]')
    .replace(SECRET_QUOTED_ESC_DQUOTE_KV_RE, '$1\\"[redacted]$2')
    .replace(
      SECRET_QUOTED_DQUOTE_KV_RE,
      (match, pre: string, body: string, close: string, offset: number, full: string) =>
        isShellRunnerCommandArg(full, offset + pre.length, body) ? match : `${pre}"[redacted]${close}`,
    )
    .replace(
      SECRET_QUOTED_SQUOTE_KV_RE,
      (match, pre: string, body: string, close: string, offset: number, full: string) =>
        isShellRunnerCommandArg(full, offset + pre.length, body) ? match : `${pre}'[redacted]${close}`,
    )
    .replace(SECRET_KV_RE, '$1[redacted]')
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
  'grep',
  'egrep',
  'fgrep',
  'ag',
  'ack',
  'ls',
  'll',
  'la',
  'cat',
  'head',
  'tail',
  'nl',
  'bat',
  'more',
  'wc',
  'stat',
  'file',
  'which',
  'whereis',
  'type',
  'pwd',
  'dirname',
  'echo',
  'printf',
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
const SAFE_READ_ONLY_GIT_VALUE_FLAGS = new Set([
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
])
const SAFE_READ_ONLY_GIT_EQ_FLAGS = new Set(['--git-dir', '--work-tree', '--namespace', '--super-prefix'])
const SUBCOMMAND_CLIS = new Set([
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'git',
  'cargo',
  'go',
  'docker',
  'kubectl',
  'gh',
  'biome',
])
const CLI_FLAGS_WITH_VALUE: Record<string, ReadonlySet<string>> = {
  git: GIT_FLAGS_WITH_VALUE,
  pnpm: new Set(['-C', '--dir', '-F', '--filter', '--config', '--store-dir', '--reporter']),
  npm: new Set(['-C', '--prefix', '-w', '--workspace', '--userconfig', '--cache', '--registry']),
  yarn: new Set(['--cwd']),
  bun: new Set(['--cwd', '-c', '--config', '--env-file']),
  cargo: new Set(['--manifest-path', '-p', '--package', '--target-dir', '--color']),
  go: new Set(['-C']),
  docker: new Set(['-c', '--context', '-H', '--host', '--config', '-l', '--log-level']),
  kubectl: new Set([
    '-n',
    '--namespace',
    '--context',
    '--kubeconfig',
    '--token',
    '--server',
    '--user',
    '--cluster',
    '--as',
    '--as-group',
    '-s',
  ]),
  gh: new Set(['-R', '--repo']),
  biome: new Set(['--config-path']),
}
const GENERIC_VALUE_FLAG_RE =
  /^--?(?:config|userconfig|kubeconfig|token|secret|password|passwd|auth|key|cert|cacert|header|bearer|file|path|dir|cwd|prefix|env|env-file|profile|context|namespace|host|server|user|cluster|repo|filter|workspace|package|manifest-path|target-dir)$/i
const CLI_BOOLEAN_FLAGS: Record<string, ReadonlySet<string>> = {
  git: new Set([
    '--no-pager',
    '--paginate',
    '-p',
    '-P',
    '--no-optional-locks',
    '--bare',
    '--no-replace-objects',
    '--literal-pathspecs',
    '--glob-pathspecs',
    '--noglob-pathspecs',
    '--icase-pathspecs',
  ]),
  pnpm: new Set([
    '-r',
    '--recursive',
    '-s',
    '--silent',
    '-w',
    '--workspace-root',
    '--offline',
    '--frozen-lockfile',
    '--color',
    '--no-color',
    '--if-present',
  ]),
  npm: new Set([
    '-s',
    '--silent',
    '-q',
    '--quiet',
    '--workspaces',
    '--ws',
    '--if-present',
    '--offline',
    '--no-color',
    '--color',
  ]),
  yarn: new Set(['-s', '--silent', '--frozen-lockfile', '--offline', '--no-color']),
  bun: new Set(['-s', '--silent', '--bun', '--smol', '--watch', '--hot', '--no-clear-screen']),
  cargo: new Set(['-q', '--quiet', '-v', '--verbose', '--offline', '--frozen', '--locked']),
  docker: new Set(['-D', '--debug', '--tls', '--tlsverify']),
  kubectl: new Set(['--insecure-skip-tls-verify']),
  biome: new Set(['--colors', '--verbose']),
}
const SAFE_OP_TOKEN_RE = /^[a-z0-9][a-z0-9_.:-]{0,47}$/i
const SCOPED_PKG_RE = /^@[a-z0-9][a-z0-9._-]{0,31}\/[a-z0-9][a-z0-9._-]{0,31}$/i
const SAFE_PATH_SEGMENT_RE = /^[a-z0-9_.-]+$/i
const NON_OPERATION_SHELL_COMMANDS = new Set([
  'true',
  'false',
  'exit',
  'return',
  ':',
  'cd',
  'export',
  'command',
  'env',
  'find',
  'fd',
  'rg',
  'tree',
  'less',
])
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const PACKAGE_RUNNERS = new Set(['npx', 'bunx'])
const PYTHON_RUNNERS = new Set(['python', 'python3'])
const SHELL_RUNNERS = new Set(['sh', 'bash', 'zsh'])
const TS_RUNNERS = new Set(['tsx', 'ts-node'])
const RUN_BOOLEAN_FLAGS = new Set([
  '-s',
  '--silent',
  '-q',
  '--quiet',
  '--if-present',
  '--parallel',
  '--stream',
  '-r',
  '--recursive',
  '--workspace-root',
  '-w',
  '--workspaces',
  '--ws',
])
const NPX_VALUE_FLAGS = new Set(['-p', '--package', '-c', '--call', '--userconfig', '--cache'])
const NPX_BOOLEAN_FLAGS = new Set([
  '-y',
  '--yes',
  '--no',
  '-q',
  '--quiet',
  '-s',
  '--silent',
  '--no-install',
  '--shell-mode',
  '--bun',
])
const NODE_VALUE_FLAGS = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '-C',
  '--conditions',
  '--env-file',
  '--env-file-if-exists',
  '--test-name-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-concurrency',
  '--input-type',
  '--max-old-space-size',
  '--inspect-port',
  '--title',
])
const NODE_BOOL_FLAGS = new Set([
  '--test',
  '--watch',
  '--check',
  '-c',
  '--no-warnings',
  '--experimental-strip-types',
  '--experimental-transform-types',
  '--enable-source-maps',
  '--trace-uncaught',
  '--trace-warnings',
  '--no-deprecation',
  '--preserve-symlinks',
  '--esm',
  '--inspect',
  '--inspect-brk',
])
const PYTHON_VALUE_FLAGS = new Set(['-W', '-X'])
const PYTHON_BOOL_FLAGS = new Set(['-u', '-B', '-E', '-I', '-O', '-OO', '-s', '-S', '-v', '-q', '-P'])
const TS_VALUE_FLAGS = new Set(['--tsconfig', '-P', '--project', '--env-file'])
const TS_BOOL_FLAGS = new Set(['--watch', '--no-cache', '--transpile-only', '-T', '--esm'])
const ENV_BOOLEAN_FLAGS = new Set(['-i', '--ignore-environment', '-0', '--null'])
const ENV_VALUE_FLAGS = new Set(['-u', '--unset', '-C', '--chdir'])
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

function splitShellSegments(command: string): string[] {
  const segments: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  let prevUnescapedUnquoted = ''
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!
    if (escaped) {
      current += ch
      escaped = false
      prevUnescapedUnquoted = ''
      continue
    }
    if (quote !== "'" && ch === '\\') {
      current += ch
      escaped = true
      prevUnescapedUnquoted = ''
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      current += ch
      prevUnescapedUnquoted = ''
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      prevUnescapedUnquoted = ''
      continue
    }
    if (ch === ';' || ch === '\n') {
      if (current.trim()) segments.push(current.trim())
      current = ''
      prevUnescapedUnquoted = ''
      continue
    }
    if ((ch === '&' || ch === '|') && command[i + 1] === ch) {
      if (current.trim()) segments.push(current.trim())
      current = ''
      prevUnescapedUnquoted = ''
      i += 1
      continue
    }
    if (ch === '|' && command[i + 1] === '&') {
      if (current.trim()) segments.push(current.trim())
      current = ''
      prevUnescapedUnquoted = ''
      i += 1
      continue
    }
    if (ch === '|') {
      if (current.trim()) segments.push(current.trim())
      current = ''
      prevUnescapedUnquoted = ''
      continue
    }
    if (
      ch === '&' &&
      prevUnescapedUnquoted !== '>' &&
      prevUnescapedUnquoted !== '<' &&
      command[i + 1] !== '>'
    ) {
      if (current.trim()) segments.push(current.trim())
      current = ''
      prevUnescapedUnquoted = ''
      continue
    }
    current += ch
    prevUnescapedUnquoted = ch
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

function decodeShellToken(token: string): string {
  let out = ''
  let quote: "'" | '"' | null = null
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i]!
    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        out += ch
      }
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
        continue
      }
      if (ch === '\\' && i + 1 < token.length) {
        const next = token[i + 1]!
        if (next === '"' || next === '\\' || next === '$' || next === '`' || next === '\n') {
          if (next !== '\n') out += next
          i += 1
          continue
        }
      }
      out += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '\\' && i + 1 < token.length) {
      const next = token[i + 1]!
      if (next !== '\n') out += next
      i += 1
      continue
    }
    out += ch
  }
  return out
}

const ESCAPED_QUOTE_ENV_ASSIGN_RE = /^['"]?[A-Za-z_][A-Za-z0-9_]*=\\['"]/

function hasUnbalancedShellQuotes(text: string): boolean {
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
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
    if (ch === "'" || ch === '"') quote = ch
  }
  return quote !== null || escaped
}

function unwrapShellRunnerCommand(rawToken: string): string | undefined {
  if (!rawToken) return undefined
  if (rawToken[0] === "'") {
    if (rawToken.length < 2 || rawToken.at(-1) !== "'") return undefined
    const inner = rawToken.slice(1, -1)
    return hasUnbalancedShellQuotes(inner) ? undefined : inner
  }
  if (rawToken[0] === '"') {
    if (rawToken.length < 2 || rawToken.at(-1) !== '"') return undefined
    const body = rawToken.slice(1, -1)
    let out = ''
    for (let i = 0; i < body.length; i += 1) {
      const ch = body[i]!
      if (ch === '\\') {
        if (i + 1 >= body.length) return undefined
        const next = body[i + 1]!
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          out += next
        } else {
          out += `\\${next}`
        }
        i += 1
        continue
      }
      out += ch
    }
    return hasUnbalancedShellQuotes(out) ? undefined : out
  }
  if (rawToken.includes('"') || rawToken.includes("'") || rawToken.includes('\\')) return undefined
  return rawToken
}

function consumeExecCommandPrefix(tokens: readonly string[], startIndex: number): number | undefined {
  let i = startIndex + 1
  while (i < tokens.length) {
    const tok = decodeShellToken(tokens[i]!)
    if (tok === '--') {
      i += 1
      break
    }
    if (!tok.startsWith('-') || tok === '-') break
    // Only unwrap pure execution flags (`-p`); leave `-v`/`-V` lookup forms and unknown flags intact.
    if (!/^-p+$/.test(tok)) return undefined
    i += 1
  }
  return i < tokens.length ? i : undefined
}

function stripShellPrefixTokens(tokens: readonly string[]): string[] {
  let idx = 0
  let inEnv = false
  while (idx < tokens.length) {
    const raw = tokens[idx]!
    const tok = decodeShellToken(raw)
    if (tok === 'env') {
      inEnv = true
      idx += 1
      continue
    }
    if (inEnv) {
      if (ENV_ASSIGN_RE.test(tok)) {
        idx += 1
        continue
      }
      if (tok === '--') {
        idx += 1
        break
      }
      if (ENV_BOOLEAN_FLAGS.has(tok) || (tok.includes('=') && /^--(?:unset|chdir)=/.test(tok))) {
        idx += 1
        continue
      }
      if (ENV_VALUE_FLAGS.has(tok)) {
        idx += 2
        continue
      }
      if (tok.startsWith('-')) {
        break
      }
      inEnv = false
    } else if (ENV_ASSIGN_RE.test(raw)) {
      idx += 1
      continue
    }
    if (tok === 'command') {
      const nextIdx = consumeExecCommandPrefix(tokens, idx)
      if (nextIdx !== undefined) {
        idx = nextIdx
        // `command` does not interpret subsequent `NAME=val` tokens as shell assignments.
        break
      }
    }
    break
  }
  return tokens.slice(idx)
}

function isAssignmentOrCd(segment: string): boolean {
  if (
    hasUnbalancedShellQuotes(segment) ||
    hasCommandSubstitution(segment) ||
    hasNonNullOutputRedirect(segment)
  ) {
    return false
  }
  const tokens = tokenizeShellSegment(segment)
  if (!tokens.length) return true
  const first = decodeShellToken(tokens[0]!)
  if (first === 'cd') return true
  if (first === 'export') return tokens.slice(1).every((token) => ENV_ASSIGN_RE.test(decodeShellToken(token)))
  return tokens.every((token) => ENV_ASSIGN_RE.test(token))
}

function scanShellSyntax(
  text: string,
  onChar: (ch: string, index: number, quote: "'" | '"' | null) => boolean | void,
): boolean {
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (quote !== "'" && ch === '\\') {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) {
        quote = null
        continue
      }
      if (onChar(ch, i, quote) === true) return true
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (onChar(ch, i, null) === true) return true
  }
  return false
}

function hasNonNullOutputRedirect(segment: string): boolean {
  let skipIndex = -1
  return scanShellSyntax(segment, (ch, i, quote) => {
    if (i === skipIndex) return false
    if (quote !== null || ch !== '>') return false
    const fd = i > 0 ? segment[i - 1] : ''
    const isAppend = segment[i + 1] === '>'
    const trimmedAfter = segment.slice(i + (isAppend ? 2 : 1)).trimStart()
    if (
      (fd === '' || fd === ' ' || fd === '\t' || fd === '1' || fd === '2' || fd === '&') &&
      /^\/dev\/null(?=$|[\s;|&)])/.test(trimmedAfter)
    ) {
      if (isAppend) skipIndex = i + 1
      return false
    }
    if (fd === '2' && !isAppend && /^&1(?=$|[\s;|&)])/.test(trimmedAfter)) return false
    if (
      !isAppend &&
      (fd === '' || fd === ' ' || fd === '\t' || fd === '1') &&
      /^&2(?=$|[\s;|&)])/.test(trimmedAfter)
    ) {
      return false
    }
    return true
  })
}

function hasCommandSubstitution(segment: string): boolean {
  return scanShellSyntax(segment, (ch, i, quote) => {
    if (quote === "'") return false
    if (ch === '`') return true
    if (ch === '$' && segment[i + 1] === '(') return true
    return quote === null && (ch === '<' || ch === '>') && segment[i + 1] === '('
  })
}

function safeOpToken(raw: string, allowScoped = false): string | undefined {
  const value = raw.trim()
  if (!value || value.includes('..') || redactSignalText(value, 120) !== value) return undefined
  if (SAFE_OP_TOKEN_RE.test(value)) return value.toLowerCase()
  if (allowScoped && SCOPED_PKG_RE.test(value)) return value.toLowerCase()
  return undefined
}

function safeScriptPath(raw: string): string | undefined {
  const value = normalizePosixPath(raw.trim())
  if (
    !value ||
    value.startsWith('/') ||
    value.startsWith('~') ||
    value.startsWith('$') ||
    /^[a-z]:\//i.test(value) ||
    value.includes('..') ||
    value.includes('://') ||
    value.includes('$') ||
    /\s/.test(value)
  ) {
    return undefined
  }
  if (redactSignalText(value, 180) !== value) return undefined
  const rel = value.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
  if (!rel) return undefined
  const segments = rel.split('/')
  if (
    !segments.length ||
    segments.some((seg) => !seg || seg === '.' || seg === '..' || !SAFE_PATH_SEGMENT_RE.test(seg))
  ) {
    return undefined
  }
  const last = segments.at(-1)!
  if (!/[a-z0-9]/i.test(last)) return undefined
  let bounded = rel
  if (bounded.length > 64) {
    const tailTwo = segments.slice(-2).join('/')
    if (tailTwo.length <= 64) {
      bounded = tailTwo
    } else if (last.length <= 48) {
      bounded = last
    } else {
      return undefined
    }
  }
  if (redactSignalText(bounded, 120) !== bounded) return undefined
  return bounded.toLowerCase()
}

function firstOperandWithIndex(
  tokens: readonly string[],
  startIndex: number,
  valueFlags?: ReadonlySet<string>,
  boolFlags?: ReadonlySet<string>,
): { token: string; index: number } | undefined {
  let i = startIndex
  while (i < tokens.length) {
    const token = decodeShellToken(tokens[i]!)
    if (token === '--') {
      return i + 1 < tokens.length ? { token: decodeShellToken(tokens[i + 1]!), index: i + 1 } : undefined
    }
    if (!token.startsWith('-')) return { token, index: i }
    if (token.includes('=')) {
      i += 1
      continue
    }
    if (valueFlags?.has(token) || GENERIC_VALUE_FLAG_RE.test(token)) {
      i += 2
      continue
    }
    if (boolFlags?.has(token)) {
      i += 1
      continue
    }
    // Fail closed on unknown pre-operand flags so flag arguments never masquerade as subcommands.
    return undefined
  }
  return undefined
}

const MUTATING_FIND_FLAGS = new Set([
  '-delete',
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
])

function isReadOnlyFindInvocation(tokens: readonly string[]): boolean {
  return !tokens.slice(1).some((token) => MUTATING_FIND_FLAGS.has(decodeShellToken(token).toLowerCase()))
}

function isReadOnlyFdInvocation(tokens: readonly string[]): boolean {
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = decodeShellToken(tokens[i]!)
    if (tok === '--') break
    if (
      tok === '-x' ||
      tok === '-X' ||
      tok === '--exec' ||
      tok === '--exec-batch' ||
      tok.startsWith('--exec=') ||
      tok.startsWith('--exec-batch=') ||
      /^-[^-]*[xX]/.test(tok)
    ) {
      return false
    }
  }
  return true
}

function isReadOnlyRgInvocation(tokens: readonly string[]): boolean {
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = decodeShellToken(tokens[i]!)
    if (tok === '--') break
    if (tok === '--pre' || tok.startsWith('--pre=')) return false
  }
  return true
}

function isReadOnlyCommandInvocation(tokens: readonly string[]): boolean {
  let hasLookupFlag = false
  let i = 1
  while (i < tokens.length) {
    const tok = decodeShellToken(tokens[i]!)
    if (tok === '--') {
      i += 1
      break
    }
    if (!tok.startsWith('-') || tok === '-') break
    if (!/^-[pvV]+$/.test(tok)) return false
    if (tok.includes('v') || tok.includes('V')) hasLookupFlag = true
    i += 1
  }
  return hasLookupFlag && i < tokens.length
}

function isReadOnlyTreeInvocation(tokens: readonly string[]): boolean {
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = decodeShellToken(tokens[i]!)
    if (tok === '--') break
    if (tok === '-o' || /^-[^-]*o/.test(tok)) return false
  }
  return true
}

function isReadOnlyLessInvocation(tokens: readonly string[]): boolean {
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = decodeShellToken(tokens[i]!)
    if (tok === '--') break
    if (
      tok === '-o' ||
      tok === '-O' ||
      tok === '--log-file' ||
      tok === '--LOG-FILE' ||
      tok.startsWith('--log-file=') ||
      tok.startsWith('--LOG-FILE=') ||
      /^-[^-]*[oO]/.test(tok)
    ) {
      return false
    }
  }
  return true
}

function isReadOnlyGitInvocation(tokens: readonly string[]): boolean {
  const op = firstOperandWithIndex(tokens, 1, GIT_FLAGS_WITH_VALUE, CLI_BOOLEAN_FLAGS.git)
  if (!op || !READ_ONLY_GIT_SUBCOMMANDS.has(op.token.toLowerCase())) return false
  let i = 1
  while (i < op.index) {
    const tok = decodeShellToken(tokens[i]!)
    if (SAFE_READ_ONLY_GIT_VALUE_FLAGS.has(tok)) {
      if (i + 1 >= op.index) return false
      i += 2
      continue
    }
    if (CLI_BOOLEAN_FLAGS.git!.has(tok)) {
      i += 1
      continue
    }
    const eqIdx = tok.indexOf('=')
    if (eqIdx > 0 && SAFE_READ_ONLY_GIT_EQ_FLAGS.has(tok.slice(0, eqIdx))) {
      i += 1
      continue
    }
    return false
  }
  const sub = op.token.toLowerCase()
  for (let j = op.index + 1; j < tokens.length; j += 1) {
    const tok = decodeShellToken(tokens[j]!)
    if (tok === '--') break
    if (tok === '--output' || tok.startsWith('--output=') || tok === '--ext-diff') {
      return false
    }
    if (
      sub === 'grep' &&
      (tok === '-O' ||
        tok.startsWith('-O') ||
        tok === '--open-files-in-pager' ||
        tok.startsWith('--open-files-in-pager=') ||
        /^-[^-]*O/.test(tok))
    ) {
      return false
    }
  }
  return true
}

function isReadOnlyShellSegment(segment: string): boolean {
  if (
    hasUnbalancedShellQuotes(segment) ||
    hasNonNullOutputRedirect(segment) ||
    hasCommandSubstitution(segment)
  ) {
    return false
  }
  const cmdTokens = stripShellPrefixTokens(tokenizeShellSegment(segment))
  if (!cmdTokens.length) return false
  const head = basename(normalizePosixPath(decodeShellToken(cmdTokens[0]!))).toLowerCase()
  if (head === 'find') return isReadOnlyFindInvocation(cmdTokens)
  if (head === 'fd') return isReadOnlyFdInvocation(cmdTokens)
  if (head === 'rg') return isReadOnlyRgInvocation(cmdTokens)
  if (head === 'command') return isReadOnlyCommandInvocation(cmdTokens)
  if (head === 'tree') return isReadOnlyTreeInvocation(cmdTokens)
  if (head === 'less') return isReadOnlyLessInvocation(cmdTokens)
  if (head === 'git') return isReadOnlyGitInvocation(cmdTokens)
  if (READ_ONLY_SHELL_COMMANDS.has(head)) return true
  return false
}

function isReadOnlyShellCommand(command: string): boolean {
  const nonTrivial = splitShellSegments(command).filter((segment) => !isAssignmentOrCd(segment))
  return nonTrivial.length > 0 && nonTrivial.every(isReadOnlyShellSegment)
}

function firstActionShellSegment(command: string): string {
  const segments = splitShellSegments(command)
  const nonTrivial = segments.filter((segment) => !isAssignmentOrCd(segment))
  return (
    nonTrivial.find((segment) => !isReadOnlyShellSegment(segment)) ?? nonTrivial[0] ?? segments[0] ?? command
  )
}

function summarizeShellCommand(command: string): string {
  const target = firstActionShellSegment(command)
  const rawTokens = tokenizeShellSegment(target)
  const stripped = stripShellPrefixTokens(rawTokens)
  const chosenRaw = (stripped.length ? stripped : rawTokens).slice(0, 4)
  // Redact before per-token slicing so long quoted secrets cannot lose closing quotes and leak words.
  const redactedFull = redactSignalText(chosenRaw.join(' '), Number.MAX_SAFE_INTEGER)
  const capped = tokenizeShellSegment(redactedFull).map((token) => {
    if (token.length <= 64) return token
    const first = token[0]
    if ((first === "'" || first === '"') && token.at(-1) === first) return `${token.slice(0, 60)}...${first}`
    return `${token.slice(0, 61)}...`
  })
  return redactSignalText(capped.join(' '), 120)
}

function extractNodeOperation(cmdTokens: readonly string[]): string | undefined {
  let scriptToken: string | undefined
  let hasTestFlag = false
  let i = 1
  while (i < cmdTokens.length) {
    const token = decodeShellToken(cmdTokens[i]!)
    if (token === '--') {
      scriptToken = i + 1 < cmdTokens.length ? decodeShellToken(cmdTokens[i + 1]!) : undefined
      break
    }
    if (!token.startsWith('-')) {
      scriptToken = token
      break
    }
    if (
      token === '-e' ||
      token === '--eval' ||
      token === '-p' ||
      token === '--print' ||
      token.startsWith('--eval=') ||
      token.startsWith('--print=')
    ) {
      return 'shell:node:eval'
    }
    if (token === '--test') {
      hasTestFlag = true
      i += 1
      continue
    }
    if (token.includes('=')) {
      i += 1
      continue
    }
    if (NODE_VALUE_FLAGS.has(token) || GENERIC_VALUE_FLAG_RE.test(token)) {
      i += 2
      continue
    }
    if (NODE_BOOL_FLAGS.has(token)) {
      i += 1
      continue
    }
    return undefined
  }
  if (scriptToken) {
    const script = safeScriptPath(scriptToken)
    if (!script) return undefined
    return hasTestFlag ? `shell:node:test:${script}` : `shell:node:script:${script}`
  }
  return hasTestFlag ? 'shell:node:test' : undefined
}

function extractPythonOperation(head: string, cmdTokens: readonly string[]): string | undefined {
  let scriptToken: string | undefined
  let i = 1
  while (i < cmdTokens.length) {
    const token = decodeShellToken(cmdTokens[i]!)
    if (token === '--') {
      scriptToken = i + 1 < cmdTokens.length ? decodeShellToken(cmdTokens[i + 1]!) : undefined
      break
    }
    if (!token.startsWith('-')) {
      scriptToken = token
      break
    }
    if (token === '-c') return undefined
    if (token === '-m') {
      const mod = i + 1 < cmdTokens.length ? safeOpToken(decodeShellToken(cmdTokens[i + 1]!)) : undefined
      return mod ? `shell:${head}:m:${mod}` : undefined
    }
    if (token.includes('=')) {
      i += 1
      continue
    }
    if (PYTHON_VALUE_FLAGS.has(token) || GENERIC_VALUE_FLAG_RE.test(token)) {
      i += 2
      continue
    }
    if (PYTHON_BOOL_FLAGS.has(token)) {
      i += 1
      continue
    }
    return undefined
  }
  if (scriptToken) {
    const script = safeScriptPath(scriptToken)
    return script ? `shell:${head}:script:${script}` : undefined
  }
  return undefined
}

function extractShellRunnerOperation(
  head: string,
  cmdTokens: readonly string[],
  depth: number,
): string | undefined {
  let scriptToken: string | undefined
  let i = 1
  while (i < cmdTokens.length) {
    const token = decodeShellToken(cmdTokens[i]!)
    if (token === '--') {
      scriptToken = i + 1 < cmdTokens.length ? decodeShellToken(cmdTokens[i + 1]!) : undefined
      break
    }
    if (!token.startsWith('-') && !token.startsWith('+')) {
      scriptToken = token
      break
    }
    if (token === '-c' || /^-[efhlmnuvx]+c$/.test(token)) {
      if (depth >= 1 || i + 1 >= cmdTokens.length) return undefined
      const innerCommand = unwrapShellRunnerCommand(cmdTokens[i + 1]!)
      return innerCommand ? extractShellOperation(innerCommand, depth + 1) : undefined
    }
    if (token === '-o' || token === '+o') {
      i += 2
      continue
    }
    if (
      /^[+-][efhlmnuvx]+$/.test(token) ||
      token === '--norc' ||
      token === '--noprofile' ||
      token === '--login'
    ) {
      i += 1
      continue
    }
    return undefined
  }
  if (scriptToken) {
    const script = safeScriptPath(scriptToken)
    return script ? `shell:${head}:script:${script}` : undefined
  }
  return undefined
}

function resolvePackageManagerSubcommand(
  head: string,
  op: { token: string; index: number },
  cmdTokens: readonly string[],
): string | undefined {
  const sub = op.token.toLowerCase()
  if (sub === 'run' || sub === 'run-script') {
    const scriptOp = firstOperandWithIndex(
      cmdTokens,
      op.index + 1,
      CLI_FLAGS_WITH_VALUE[head],
      RUN_BOOLEAN_FLAGS,
    )
    if (!scriptOp) return undefined
    if (head === 'bun' && (scriptOp.token.includes('/') || /\.[cm]?[jt]sx?$/i.test(scriptOp.token))) {
      const script = safeScriptPath(scriptOp.token)
      return script ? `shell:bun:script:${script}` : undefined
    }
    const script = safeOpToken(scriptOp.token)
    return script ? `shell:${head}:${script}` : undefined
  }
  if (sub === 'exec' || sub === 'dlx' || (head === 'bun' && sub === 'x')) {
    const binOp = firstOperandWithIndex(cmdTokens, op.index + 1, NPX_VALUE_FLAGS, NPX_BOOLEAN_FLAGS)
    if (!binOp) return undefined
    const bin = safeOpToken(binOp.token, true)
    const normSub = sub === 'x' ? 'dlx' : sub
    return bin ? `shell:${head}:${normSub}:${bin}` : undefined
  }
  if (head === 'bun' && (op.token.includes('/') || /\.[cm]?[jt]sx?$/i.test(op.token))) {
    const script = safeScriptPath(op.token)
    return script ? `shell:bun:script:${script}` : undefined
  }
  const safeSub = safeOpToken(op.token)
  return safeSub ? `shell:${head}:${safeSub}` : undefined
}

function extractShellOperation(command: string, depth = 0): string | undefined {
  const target = firstActionShellSegment(command)
  if (hasUnbalancedShellQuotes(target) || hasCommandSubstitution(target) || isReadOnlyShellSegment(target))
    return undefined
  const rawTokens = tokenizeShellSegment(target)
  const cmdTokens = stripShellPrefixTokens(rawTokens)
  if (!cmdTokens.length) return undefined
  const prefixCount = rawTokens.length - cmdTokens.length
  for (let i = 0; i < prefixCount; i += 1) {
    if (ESCAPED_QUOTE_ENV_ASSIGN_RE.test(rawTokens[i]!)) return undefined
  }
  const rawHead = decodeShellToken(cmdTokens[0]!)
  const normalizedHead = normalizePosixPath(rawHead)
  const head = basename(normalizedHead).toLowerCase()
  if (!head || READ_ONLY_SHELL_COMMANDS.has(head) || NON_OPERATION_SHELL_COMMANDS.has(head)) return undefined

  if (PACKAGE_MANAGERS.has(head)) {
    const op = firstOperandWithIndex(cmdTokens, 1, CLI_FLAGS_WITH_VALUE[head], CLI_BOOLEAN_FLAGS[head])
    if (!op) return undefined
    const sub = op.token.toLowerCase()
    if (head === 'yarn' && sub === 'workspace') {
      const wsOp = firstOperandWithIndex(
        cmdTokens,
        op.index + 1,
        CLI_FLAGS_WITH_VALUE.yarn,
        CLI_BOOLEAN_FLAGS.yarn,
      )
      if (!wsOp) return undefined
      const cmdOp = firstOperandWithIndex(
        cmdTokens,
        wsOp.index + 1,
        CLI_FLAGS_WITH_VALUE.yarn,
        RUN_BOOLEAN_FLAGS,
      )
      if (!cmdOp) return undefined
      return resolvePackageManagerSubcommand('yarn', cmdOp, cmdTokens)
    }
    if (head === 'yarn' && sub === 'workspaces') {
      const cmdOp = firstOperandWithIndex(
        cmdTokens,
        op.index + 1,
        CLI_FLAGS_WITH_VALUE.yarn,
        CLI_BOOLEAN_FLAGS.yarn,
      )
      if (!cmdOp) return undefined
      const wsSub = cmdOp.token.toLowerCase()
      if (wsSub === 'run' || wsSub === 'run-script') {
        return resolvePackageManagerSubcommand('yarn', cmdOp, cmdTokens)
      }
      return undefined
    }
    return resolvePackageManagerSubcommand(head, op, cmdTokens)
  }

  if (PACKAGE_RUNNERS.has(head)) {
    const binOp = firstOperandWithIndex(cmdTokens, 1, NPX_VALUE_FLAGS, NPX_BOOLEAN_FLAGS)
    if (!binOp) return undefined
    const bin = safeOpToken(binOp.token, true)
    return bin ? `shell:${head}:${bin}` : undefined
  }

  if (SUBCOMMAND_CLIS.has(head)) {
    const op = firstOperandWithIndex(cmdTokens, 1, CLI_FLAGS_WITH_VALUE[head], CLI_BOOLEAN_FLAGS[head])
    if (!op) return undefined
    const safeSub = safeOpToken(op.token)
    return safeSub ? `shell:${head}:${safeSub}` : undefined
  }

  if (head === 'node') return extractNodeOperation(cmdTokens)
  if (PYTHON_RUNNERS.has(head)) return extractPythonOperation(head, cmdTokens)
  if (SHELL_RUNNERS.has(head)) return extractShellRunnerOperation(head, cmdTokens, depth)

  if (TS_RUNNERS.has(head)) {
    const scriptOp = firstOperandWithIndex(cmdTokens, 1, TS_VALUE_FLAGS, TS_BOOL_FLAGS)
    if (!scriptOp) return undefined
    const script = safeScriptPath(scriptOp.token)
    return script ? `shell:${head}:script:${script}` : undefined
  }

  if (normalizedHead.includes('/') || normalizedHead.startsWith('~') || normalizedHead.startsWith('$')) {
    const script = safeScriptPath(rawHead)
    return script ? `shell:script:${script}` : undefined
  }
  const safeHead = safeOpToken(rawHead)
  return safeHead ? `shell:${safeHead}` : undefined
}

function extractOperationKey(toolName: string, summaryOrCommand: string): string | undefined {
  const tool = safeOpToken(toolName)
  if (!tool) return undefined
  if (tool === 'bash' || tool === 'powershell') return extractShellOperation(summaryOrCommand)
  if (tool === 'subagent') {
    const role = safeOpToken(summaryOrCommand.split(':')[0] ?? '')
    return role ? `subagent:${role}` : undefined
  }
  if (tool === 'edit' || tool === 'write') {
    const prefix = `${tool} `
    const detail = summaryOrCommand.toLowerCase().startsWith(prefix)
      ? summaryOrCommand.slice(prefix.length).trim()
      : ''
    const fileLabel = safeScriptPath(detail.split(/\s+/)[0] ?? '')
    return fileLabel ? `${tool}:${fileLabel}` : undefined
  }
  return tool
}

// Preserve authoritative full-command decisions from extractWorkStep so truncated summaries never bypass fail-closed omissions.
const EXTRACTED_WORK_STEPS = new WeakSet<WorkStep>()

function stepOperation(step: WorkStep): string | undefined {
  if (EXTRACTED_WORK_STEPS.has(step)) return step.operation
  return step.operation ?? extractOperationKey(step.tool, step.summary)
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
  const summary = loaded ? `${event.toolName} ${loaded.slug}` : summarizeInput(event.toolName, event.input)
  const operation = readOnlyLookup ? undefined : extractOperationKey(event.toolName, command ?? summary)
  const step: WorkStep = {
    tool: event.toolName,
    summary,
    ...(operation ? { operation } : {}),
    ...(event.isError ? { failed: true as const } : {}),
    ...(error ? { error } : {}),
    ...(loaded ? { loadedSkill: loaded.slug } : {}),
    ...(readOnlyLookup ? { readOnlyLookup: true as const } : {}),
  }
  EXTRACTED_WORK_STEPS.add(step)
  return step
}

function isReadOnlyLookupStep(step: WorkStep): boolean {
  if (step.readOnlyLookup === true) return true
  if (EXTRACTED_WORK_STEPS.has(step)) return false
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
  if (prev.tool !== next.tool || prev.summary === next.summary) return false
  const prevOp = stepOperation(prev)
  return prevOp !== undefined && prevOp === stepOperation(next)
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
