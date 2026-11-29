import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DREAMS_DIR } from '../../settings.ts'

export class DreamsIsolationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DreamsIsolationError'
  }
}

export function resolveDreamsDir(dreamsDir?: string): string {
  if (dreamsDir) return resolve(dreamsDir)
  if (process.env.WC_DATA_DIR) return resolve(join(process.env.WC_DATA_DIR, 'dreams'))
  return resolve(DREAMS_DIR)
}

function lookupEnv(name: string): string | undefined {
  if (name in process.env) return process.env[name]
  if (process.platform === 'win32') {
    const upper = name.toUpperCase()
    for (const [k, v] of Object.entries(process.env)) {
      if (k.toUpperCase() === upper) return v
    }
  }
  return undefined
}

export function expandPathTokens(rawPath: string): string {
  let out = rawPath.trim()
  out = out.replace(/^~(?=[\\/]|$)/, homedir())
  out = out.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, name: string) => lookupEnv(name) ?? m)
  out = out.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (m, name: string) => lookupEnv(name) ?? m)
  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name: string) => lookupEnv(name) ?? m)
  out = out.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, name: string) => lookupEnv(name) ?? m)
  return out
}

function realpathNative(p: string): string {
  return typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p)
}

/**
 * Resolves symlinks/junctions even when the target file or leaf subdirectories do not yet exist,
 * by walking up to the nearest existing ancestor, canonicalizing it, and re-attaching tail segments.
 */
function realpathSafe(p: string): string {
  const abs = resolve(p)
  if (existsSync(abs)) {
    try {
      return realpathNative(abs)
    } catch {
      return abs
    }
  }
  const tail: string[] = []
  let cur = abs
  while (!existsSync(cur)) {
    const parent = dirname(cur)
    if (parent === cur) return abs
    tail.unshift(basename(cur))
    cur = parent
  }
  try {
    const canonBase = realpathNative(cur)
    return tail.length ? join(canonBase, ...tail) : canonBase
  } catch {
    return abs
  }
}

export function canonicalizePath(targetPath: string, cwd: string): string {
  const expanded = expandPathTokens(targetPath)
  const resolved = resolve(cwd, expanded)
  return realpathSafe(resolved)
}

function foldWin(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

export function isDreamsPath(targetPath: string, cwd: string, dreamsDir?: string): boolean {
  if (!targetPath || !targetPath.trim()) return false
  const canonDreams = foldWin(realpathSafe(expandPathTokens(resolveDreamsDir(dreamsDir))))
  const canonTarget = foldWin(canonicalizePath(targetPath, cwd))
  const rel = relative(canonDreams, canonTarget)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

export function assertNotDreamsPath(targetPath: string, cwd: string, toolName = 'tool', dreamsDir?: string): void {
  if (isDreamsPath(targetPath, cwd, dreamsDir)) {
    throw new DreamsIsolationError(`Access to dreams/ is isolated from awake sessions (blocked for ${toolName}).`)
  }
}

function tokenizeShellCommand(command: string): string[] {
  const tokens: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  const pushCur = () => {
    if (cur.length > 0) {
      tokens.push(cur)
      cur = ''
    }
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote) {
      if (ch === quote) quote = null
      else if (ch === '\\' && quote === '"' && i + 1 < command.length && (command[i + 1] === '"' || command[i + 1] === '\\')) {
        cur += command[++i]!
      } else {
        cur += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch) || ch === ';' || ch === '|' || ch === '&' || ch === '<' || ch === '>' || ch === '(' || ch === ')') {
      pushCur()
      continue
    }
    cur += ch
  }
  pushCur()
  return tokens
}

const INDIRECT_ENV_DREAMS_RE =
  /(?:WC_DATA_DIR|APPDATA|XDG_CONFIG_HOME|USERPROFILE|HOME|waifufy-code)[^\r\n]*?[\\/]dreams(?=[\\/\s"'`;|&)]|$)/i
const GLOB_DREAMS_RE = /(?:^|[\s"'`;|&(])(?:\*\*|[.~A-Za-z0-9_:-]*)[\\/]dreams(?=[\\/]\*|[\\/\s"'`;|&)]|$)/i

export function assertBashNotTargetingDreams(command: string, cwd: string, dreamsDir?: string): void {
  const canonDreams = foldWin(realpathSafe(expandPathTokens(resolveDreamsDir(dreamsDir))))
  const expandedCmd = expandPathTokens(command)
  const normalizedExpanded = foldWin(expandedCmd.replaceAll('/', sep))

  if (normalizedExpanded.includes(canonDreams)) {
    throw new DreamsIsolationError('Access to dreams/ is isolated from awake sessions (blocked for Bash).')
  }

  for (const rawTok of tokenizeShellCommand(command)) {
    const candidates = [rawTok]
    const eq = rawTok.indexOf('=')
    if (eq > 0 && eq < rawTok.length - 1) candidates.push(rawTok.slice(eq + 1))
    for (const c of candidates) {
      const cleaned = c.replace(/^file:\/\//i, '')
      if (isDreamsPath(cleaned, cwd, dreamsDir)) {
        throw new DreamsIsolationError('Access to dreams/ is isolated from awake sessions (blocked for Bash).')
      }
    }
  }

  if (INDIRECT_ENV_DREAMS_RE.test(command) || GLOB_DREAMS_RE.test(command) || GLOB_DREAMS_RE.test(expandedCmd)) {
    throw new DreamsIsolationError('Access to dreams/ is isolated from awake sessions (blocked for Bash).')
  }
}

export function filterDreamsPaths(paths: string[], cwd: string, dreamsDir?: string): string[] {
  return paths.filter((p) => !isDreamsPath(p, cwd, dreamsDir))
}
