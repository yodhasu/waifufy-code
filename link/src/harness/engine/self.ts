import type { McpHub } from '../../mcp-hub/hub.ts'
import type { Mods } from '../../mods/index.ts'
import type { ChatMode, PermissionModeName } from '../../protocol.ts'
import type { CapabilityCatalog } from '../capabilities/catalog.ts'
import type { HookEntry } from '../capabilities/hooks.ts'
import type { ModelProfile } from '../providers/catalog.ts'

export type SelfSnapshot = {
  engine: 'waifufy' | 'claude'
  mode: ChatMode
  provider: string
  model: string
  cwd: string
  permissionMode: PermissionModeName
  contextTokens: number
  contextWindow: number
  sessionId: string
  mcpHub?: McpHub
  mods?: Mods
  catalog: CapabilityCatalog
  hooks: HookEntry[]
  modelProfile?: ModelProfile
}

/**
 * Compact ~5-line static runtime awareness header placed inside the cached system prompt prefix.
 */
export function buildSelfHeader(s: {
  engine: 'waifufy' | 'claude'
  mode: ChatMode
  provider: string
  model: string
  cwd: string
}): string {
  const engineLabel = s.engine === 'waifufy' ? 'Waifufy Harness' : 'Claude Code'
  const boundary =
    s.engine === 'waifufy'
      ? 'Local MCPs (via mcp_discover/mcp_run), installed skills, hooks, and Waifufy mods are active; Anthropic cloud claude.ai connectors are unavailable on this engine.'
      : 'Claude Code CLI runtime is active.'
  return [
    '## Runtime Self-Awareness',
    `- Engine: ${engineLabel} | Mode: ${s.mode} | Provider: ${s.provider} | Model: ${s.model}`,
    `- Workspace: ${s.cwd}`,
    `- Capabilities: ${boundary}`,
    '- Use the Self tool on demand if asked about connected MCPs, enabled mods, skills, context usage, or sessions.',
  ].join('\n')
}

export async function runSelfInspect(snap: SelfSnapshot, action: string, query?: string): Promise<string> {
  const q = query?.trim().toLowerCase()
  if (action === 'capabilities') {
    const mcps = snap.mcpHub?.statusList() ?? []
    const mcpLines = mcps
      .filter((m) => !q || m.name.toLowerCase().includes(q))
      .map((m) => `  - ${m.name} (${m.status}, ${m.tools.length} tools${m.error ? `, error: ${m.error}` : ''})`)
    const modTools = snap.mods?.enabledTools() ?? []
    const modLines = modTools
      .filter((m) => !q || m.id.toLowerCase().includes(q) || m.tool.name.toLowerCase().includes(q))
      .map((m) => `  - [${m.id}] ${m.tool.name}: ${m.tool.description}`)
    const skillLines = snap.catalog.skills
      .filter((s) => !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q))
      .slice(0, 40)
      .map((s) => `  - ${s.name} (${s.source}): ${s.description}`)
    const agentLines = snap.catalog.agents.map((a) => `  - @agent-${a.name} (${a.source}): ${a.description}`)

    return [
      `MCP Servers (${mcps.length}):`,
      mcpLines.length ? mcpLines.join('\n') : '  (none)',
      `Waifufy Mod Tools (${modTools.length}):`,
      modLines.length ? modLines.join('\n') : '  (none)',
      `Skills (${snap.catalog.skills.length}):`,
      skillLines.length ? skillLines.join('\n') : '  (none)',
      `Agents (${snap.catalog.agents.length}):`,
      agentLines.join('\n'),
      `Hooks: ${snap.hooks.length} configured`,
    ].join('\n')
  }

  if (action === 'sessions') {
    return `Current session: ${snap.sessionId} in ${snap.cwd} (mode: ${snap.mode}). Use search_history to look up earlier turns.`
  }

  const pct = snap.contextWindow > 0 ? Math.round((snap.contextTokens / snap.contextWindow) * 100) : 0
  return [
    `Engine: ${snap.engine === 'waifufy' ? 'Waifufy Harness' : 'Claude Code'}`,
    `Mode: ${snap.mode}`,
    `Provider / Model: ${snap.provider} / ${snap.model}`,
    `Permission Mode: ${snap.permissionMode}`,
    `Workspace: ${snap.cwd}`,
    `Context Usage: ~${snap.contextTokens.toLocaleString()} / ${snap.contextWindow.toLocaleString()} tokens (${pct}%)`,
    `Session ID: ${snap.sessionId}`,
  ].join('\n')
}
