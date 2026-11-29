import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export type McpTransportConfig =
  | {
      type: 'stdio'
      command: string
      args: string[]
      env?: Record<string, string>
      cwd?: string
    }
  | {
      type: 'http' | 'sse'
      url: string
      headers?: Record<string, string>
    }

export type DiscoveredMcpServer = {
  name: string
  scope: 'user' | 'project' | 'local'
  sourcePath: string
  transport: McpTransportConfig
  disabled?: boolean
}

function readJsonSafe(filePath: string): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function parseServerEntry(raw: unknown): McpTransportConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  if (typeof o.url === 'string' && o.url.trim()) {
    const type = o.type === 'sse' ? 'sse' : 'http'
    const headers =
      o.headers && typeof o.headers === 'object' && !Array.isArray(o.headers)
        ? Object.fromEntries(Object.entries(o.headers as Record<string, unknown>).filter(([, v]) => typeof v === 'string') as [string, string][])
        : undefined
    return { type, url: o.url.trim(), ...(headers ? { headers } : {}) }
  }
  if (typeof o.command === 'string' && o.command.trim()) {
    const args = Array.isArray(o.args) ? o.args.filter((a): a is string => typeof a === 'string') : []
    const env =
      o.env && typeof o.env === 'object' && !Array.isArray(o.env)
        ? Object.fromEntries(Object.entries(o.env as Record<string, unknown>).filter(([, v]) => typeof v === 'string') as [string, string][])
        : undefined
    const cwd = typeof o.cwd === 'string' && o.cwd.trim() ? o.cwd.trim() : undefined
    return { type: 'stdio', command: o.command.trim(), args, ...(env ? { env } : {}), ...(cwd ? { cwd } : {}) }
  }
  return undefined
}

function collectMap(
  map: unknown,
  scope: DiscoveredMcpServer['scope'],
  sourcePath: string,
  out: Map<string, DiscoveredMcpServer>,
): void {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return
  for (const [name, raw] of Object.entries(map as Record<string, unknown>)) {
    const transport = parseServerEntry(raw)
    if (!transport) continue
    const disabled = Boolean((raw as Record<string, unknown>)?.disabled)
    out.set(name, { name, scope, sourcePath, transport, ...(disabled ? { disabled } : {}) })
  }
}

function normCwdKey(p: string): string {
  const abs = resolve(p).replaceAll('\\', '/')
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

export function discoverMcpServers(cwd: string): DiscoveredMcpServer[] {
  const out = new Map<string, DiscoveredMcpServer>()
  const claudeJsonPath = process.env.WC_CLAUDE_JSON || join(homedir(), '.claude.json')
  const claudeJson = readJsonSafe(claudeJsonPath)

  if (claudeJson) {
    // 1. User-level mcpServers in ~/.claude.json
    collectMap(claudeJson.mcpServers, 'user', claudeJsonPath, out)

    // 2. Project-scoped mcpServers in ~/.claude.json -> projects[cwd].mcpServers
    const projects = claudeJson.projects
    if (projects && typeof projects === 'object' && !Array.isArray(projects)) {
      const target = normCwdKey(cwd)
      for (const [projPath, projVal] of Object.entries(projects as Record<string, unknown>)) {
        if (normCwdKey(projPath) !== target) continue
        if (projVal && typeof projVal === 'object' && !Array.isArray(projVal)) {
          collectMap((projVal as Record<string, unknown>).mcpServers, 'local', claudeJsonPath, out)
        }
      }
    }
  }

  // 3. Project <cwd>/.mcp.json
  const projectMcpPath = join(cwd, '.mcp.json')
  const projectMcp = readJsonSafe(projectMcpPath)
  if (projectMcp) {
    collectMap(projectMcp.mcpServers ?? projectMcp, 'project', projectMcpPath, out)
  }

  return [...out.values()]
}
