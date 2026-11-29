import { spawn } from 'node:child_process'
import { settingsFiles, type SettingsSource } from '../../config-files.ts'

export type HookEventName = 'PreToolUse' | 'PostToolUse' | 'UserPromptSubmit' | 'Stop'

export type HookEntry = {
  event: HookEventName
  matcher?: string
  command: string
  timeoutMs: number
  source: SettingsSource
}

export type HookRunResult = {
  blocked: boolean
  reason?: string
  additionalContext: string[]
  updatedInput?: Record<string, unknown>
}

const DEFAULT_HOOK_TIMEOUT_MS = 15_000
const HOOK_EVENTS: HookEventName[] = ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop']

export async function loadHooks(cwd: string, sources: SettingsSource[] = ['user', 'project', 'local']): Promise<HookEntry[]> {
  const files = await settingsFiles(cwd)
  const out: HookEntry[] = []

  for (const f of files) {
    if (!sources.includes(f.source) || !f.exists || f.error) continue
    const hooks = f.json.hooks as Record<string, unknown> | undefined
    if (!hooks || typeof hooks !== 'object') continue

    for (const event of HOOK_EVENTS) {
      const list = hooks[event]
      if (!Array.isArray(list)) continue
      for (const group of list) {
        if (!group || typeof group !== 'object') continue
        const g = group as { matcher?: unknown; hooks?: unknown; command?: unknown; timeout?: unknown }
        const matcher = typeof g.matcher === 'string' && g.matcher.trim() ? g.matcher.trim() : undefined
        if (Array.isArray(g.hooks)) {
          for (const h of g.hooks) {
            if (!h || typeof h !== 'object') continue
            const item = h as { type?: unknown; command?: unknown; timeout?: unknown }
            if (typeof item.command !== 'string' || !item.command.trim()) continue
            const timeoutMs = typeof item.timeout === 'number' && item.timeout > 0 ? item.timeout * 1000 : DEFAULT_HOOK_TIMEOUT_MS
            out.push({ event, matcher, command: item.command, timeoutMs, source: f.source })
          }
        } else if (typeof g.command === 'string' && g.command.trim()) {
          const timeoutMs = typeof g.timeout === 'number' && g.timeout > 0 ? g.timeout * 1000 : DEFAULT_HOOK_TIMEOUT_MS
          out.push({ event, matcher, command: g.command, timeoutMs, source: f.source })
        }
      }
    }
  }

  return out
}

function matchesHook(matcher: string | undefined, target?: string): boolean {
  if (!matcher || matcher === '*' || !target) return true
  try {
    return new RegExp(`^(?:${matcher})$`).test(target)
  } catch {
    return matcher.split('|').some((m) => m.trim() === target)
  }
}

function execHookCommand(command: string, stdinJson: string, cwd: string, timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const isWin = process.platform === 'win32'
    const child = isWin
      ? spawn('cmd.exe', ['/d', '/s', '/c', command], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn('/bin/sh', ['-c', command], { cwd, stdio: ['pipe', 'pipe', 'pipe'] })

    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (code: number) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      done({ code, stdout, stderr })
    }

    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // ignore
      }
      finish(124)
    }, timeoutMs)

    child.stdout.on('data', (c: Buffer) => {
      if (stdout.length < 256 * 1024) stdout += c.toString('utf8')
    })
    child.stderr.on('data', (c: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += c.toString('utf8')
    })
    child.on('error', (e) => {
      stderr += e.message
      finish(1)
    })
    child.on('close', (code) => finish(code ?? 0))

    try {
      child.stdin.end(stdinJson)
    } catch {
      // ignore
    }
  })
}

export async function runHooks(
  hooks: HookEntry[],
  event: HookEventName,
  payload: Record<string, unknown>,
  cwd: string,
  matcherTarget?: string,
): Promise<HookRunResult> {
  const matching = hooks.filter((h) => h.event === event && matchesHook(h.matcher, matcherTarget))
  if (matching.length === 0) return { blocked: false, additionalContext: [] }

  const additionalContext: string[] = []
  let updatedInput: Record<string, unknown> | undefined
  const stdinJson = JSON.stringify({ hook_event_name: event, cwd, ...payload })

  for (const h of matching) {
    const res = await execHookCommand(h.command, stdinJson, cwd, h.timeoutMs)
    if (res.code === 2) {
      return {
        blocked: true,
        reason: res.stderr.trim() || res.stdout.trim() || `Blocked by ${event} hook`,
        additionalContext,
      }
    }
    if (res.code === 0 && res.stdout.trim()) {
      try {
        const parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>
        if (parsed.decision === 'block' || parsed.continue === false) {
          return {
            blocked: true,
            reason: typeof parsed.reason === 'string' ? parsed.reason : `Blocked by ${event} hook`,
            additionalContext,
          }
        }
        const hso = parsed.hookSpecificOutput as Record<string, unknown> | undefined
        const ctxStr =
          (typeof parsed.additionalContext === 'string' && parsed.additionalContext) ||
          (typeof hso?.additionalContext === 'string' && hso.additionalContext) ||
          ''
        if (ctxStr) additionalContext.push(ctxStr)
        if (hso?.updatedInput && typeof hso.updatedInput === 'object' && !Array.isArray(hso.updatedInput)) {
          updatedInput = hso.updatedInput as Record<string, unknown>
        }
      } catch {
        // Plain text stdout on exit 0 becomes additionalContext
        additionalContext.push(res.stdout.trim())
      }
    }
  }

  return { blocked: false, additionalContext, ...(updatedInput ? { updatedInput } : {}) }
}
