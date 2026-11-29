import { isAbsolute, relative, resolve, sep } from 'node:path'
import { settingsFiles, type SettingsSource } from '../../config-files.ts'
import type { PermissionModeName } from '../../protocol.ts'

export type PermissionDecision =
  | { behavior: 'allow'; matchedRule?: string; updatedInput?: Record<string, unknown> }
  | { behavior: 'deny'; message: string; matchedRule?: string }
  | { behavior: 'ask'; reason: string; matchedRule?: string }

export type PermissionRuleSet = {
  allow: string[]
  deny: string[]
  ask: string[]
  additionalDirectories: string[]
}

const READ_ONLY_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'TodoWrite',
  'AskUserQuestion',
  'Self',
  'mcp_discover',
  'load_skill',
  'remember',
  'recall',
  'search_history',
])

const EDIT_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit'])

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`, process.platform === 'win32' ? 'i' : '')
}

/**
 * Matches Claude Code permission rule syntax:
 *   - "Bash" or "Read" or "mcp__server__tool" or "mcp__server__*"
 *   - "Bash(git status:*)" or "Bash(npm test)"
 *   - "Read(/path/**)" or "Edit(src/**)"
 */
export function matchPermissionRule(rule: string, toolName: string, input: Record<string, unknown>): boolean {
  const trimmed = rule.trim()
  if (!trimmed) return false

  const paren = trimmed.indexOf('(')
  if (paren === -1) {
    return globToRegExp(trimmed).test(toolName)
  }
  if (!trimmed.endsWith(')')) return false
  const ruleTool = trimmed.slice(0, paren).trim()
  const spec = trimmed.slice(paren + 1, -1).trim()
  if (!globToRegExp(ruleTool).test(toolName)) return false
  if (!spec || spec === '*') return true

  let subject = ''
  if (toolName === 'Bash') {
    subject = typeof input.command === 'string' ? input.command.trim() : ''
    // Claude Code syntax: "git status:*" means prefix "git status" (exact or followed by space)
    if (spec.endsWith(':*')) {
      const prefix = spec.slice(0, -2)
      return subject === prefix || subject.startsWith(prefix + ' ')
    }
    return globToRegExp(spec).test(subject)
  }

  if (toolName === 'Read' || toolName === 'Edit' || toolName === 'Write' || toolName === 'Glob' || toolName === 'Grep') {
    const raw =
      (typeof input.file_path === 'string' && input.file_path) ||
      (typeof input.path === 'string' && input.path) ||
      (typeof input.pattern === 'string' && input.pattern) ||
      ''
    subject = raw.replaceAll('\\', '/')
    const normSpec = spec.replaceAll('\\', '/')
    return globToRegExp(normSpec).test(subject)
  }

  if (toolName === 'WebFetch' || toolName === 'WebSearch') {
    const raw =
      (typeof input.url === 'string' && input.url) ||
      (typeof input.query === 'string' && input.query) ||
      ''
    if (spec.startsWith('domain:')) {
      const domain = spec.slice('domain:'.length).trim().toLowerCase()
      try {
        const host = new URL(raw).hostname.toLowerCase()
        return host === domain || host.endsWith('.' + domain)
      } catch {
        return false
      }
    }
    return globToRegExp(spec).test(raw)
  }

  const serialized = JSON.stringify(input)
  return globToRegExp(spec).test(serialized)
}

export function isInsideDir(targetPath: string, dir: string): boolean {
  const rel = relative(resolve(dir), resolve(targetPath))
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

export async function loadPermissionRules(cwd: string, sources: SettingsSource[] = ['user', 'project', 'local']): Promise<PermissionRuleSet> {
  const files = await settingsFiles(cwd)
  const allow: string[] = []
  const deny: string[] = []
  const ask: string[] = []
  const additionalDirectories: string[] = []

  for (const f of files) {
    if (!sources.includes(f.source) || !f.exists || f.error) continue
    const perms = f.json.permissions as Record<string, unknown> | undefined
    if (perms && typeof perms === 'object') {
      if (Array.isArray(perms.allow)) allow.push(...perms.allow.filter((x): x is string => typeof x === 'string'))
      if (Array.isArray(perms.deny)) deny.push(...perms.deny.filter((x): x is string => typeof x === 'string'))
      if (Array.isArray(perms.ask)) ask.push(...perms.ask.filter((x): x is string => typeof x === 'string'))
      if (Array.isArray(perms.additionalDirectories)) {
        additionalDirectories.push(...perms.additionalDirectories.filter((x): x is string => typeof x === 'string'))
      }
    }
  }

  return { allow, deny, ask, additionalDirectories }
}

export class PermissionGate {
  private sessionAllow = new Set<string>()
  private extraDirs = new Set<string>()
  private mode: PermissionModeName
  private cwd: string
  private rules: PermissionRuleSet

  constructor(cwd: string, mode: PermissionModeName, rules?: PermissionRuleSet) {
    this.cwd = resolve(cwd)
    this.mode = mode
    this.rules = rules ?? { allow: [], deny: [], ask: [], additionalDirectories: [] }
    for (const d of this.rules.additionalDirectories) this.extraDirs.add(resolve(this.cwd, d))
  }

  getMode(): PermissionModeName {
    return this.mode
  }

  setMode(mode: PermissionModeName): void {
    this.mode = mode
  }

  updateRules(rules: PermissionRuleSet): void {
    this.rules = rules
    for (const d of rules.additionalDirectories) this.extraDirs.add(resolve(this.cwd, d))
  }

  allowForSession(rule: string): void {
    if (rule.trim()) this.sessionAllow.add(rule.trim())
  }

  addDirectory(dir: string): void {
    if (dir.trim()) this.extraDirs.add(resolve(this.cwd, dir.trim()))
  }

  allowedDirectories(): string[] {
    return [this.cwd, ...this.extraDirs]
  }

  isPathInWorkspace(filePath: string): boolean {
    const abs = resolve(this.cwd, filePath)
    return this.allowedDirectories().some((d) => isInsideDir(abs, d))
  }

  evaluate(toolName: string, input: Record<string, unknown>, isReadOnly: boolean): PermissionDecision {
    // 1. Explicit deny always wins
    for (const rule of this.rules.deny) {
      if (matchPermissionRule(rule, toolName, input)) {
        return { behavior: 'deny', message: `Blocked by permission deny rule: ${rule}`, matchedRule: rule }
      }
    }

    // 2. Plan mode blocks all non-read-only tools
    if (this.mode === 'plan' && !isReadOnly && !READ_ONLY_TOOLS.has(toolName)) {
      return {
        behavior: 'deny',
        message: `Plan mode is active: mutating tool "${toolName}" is disabled until the plan is approved.`,
      }
    }

    // 3. Explicit ask rules override allow/auto (except bypassPermissions)
    if (this.mode !== 'bypassPermissions') {
      for (const rule of this.rules.ask) {
        if (matchPermissionRule(rule, toolName, input)) {
          return { behavior: 'ask', reason: `Matched ask rule: ${rule}`, matchedRule: rule }
        }
      }
    }

    // 4. Bypass / Auto mode
    if (this.mode === 'bypassPermissions' || this.mode === 'auto') {
      return { behavior: 'allow' }
    }

    // 5. Read-only built-in tools are auto-allowed
    if (isReadOnly || READ_ONLY_TOOLS.has(toolName)) {
      return { behavior: 'allow' }
    }

    // 6. Accept-edits mode auto-allows Edit/Write inside workspace dirs
    if (this.mode === 'acceptEdits' && EDIT_TOOLS.has(toolName)) {
      const fp = typeof input.file_path === 'string' ? input.file_path : ''
      if (!fp || this.isPathInWorkspace(fp)) {
        return { behavior: 'allow' }
      }
    }

    // 7. Session allowlist
    for (const rule of this.sessionAllow) {
      if (matchPermissionRule(rule, toolName, input)) {
        return { behavior: 'allow', matchedRule: rule }
      }
    }

    // 8. Persistent settings allow rules
    for (const rule of this.rules.allow) {
      if (matchPermissionRule(rule, toolName, input)) {
        return { behavior: 'allow', matchedRule: rule }
      }
    }

    return { behavior: 'ask', reason: `${toolName} requires permission in ${this.mode} mode.` }
  }
}
