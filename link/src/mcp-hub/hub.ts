import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { discoverMcpServers, type DiscoveredMcpServer } from './discover.ts'
import { formatServerSignatures, safeJsIdent, type McpToolInfo } from './signatures.ts'
import { NodePermissionSandbox, type SandboxRunner, type SandboxRunResult } from './sandbox.ts'

export type McpServerRuntimeStatus = {
  name: string
  status: 'connected' | 'disconnected' | 'failed' | 'disabled'
  scope: 'user' | 'project' | 'local'
  tools: McpToolInfo[]
  error?: string
}

type ServerSlot = {
  config: DiscoveredMcpServer
  enabled: boolean
  client?: Client
  connecting?: Promise<void>
  status: McpServerRuntimeStatus['status']
  tools: McpToolInfo[]
  error?: string
}

export class McpHub {
  private cwd: string
  private slots = new Map<string, ServerSlot>()
  private sandbox: SandboxRunner

  constructor(cwd: string, sandbox: SandboxRunner = new NodePermissionSandbox()) {
    this.cwd = cwd
    this.sandbox = sandbox
    this.refreshDiscovery()
  }

  refreshDiscovery(): void {
    const discovered = discoverMcpServers(this.cwd)
    const seen = new Set<string>()
    for (const cfg of discovered) {
      seen.add(cfg.name)
      const prev = this.slots.get(cfg.name)
      if (prev) {
        prev.config = cfg
      } else {
        this.slots.set(cfg.name, {
          config: cfg,
          enabled: !cfg.disabled,
          status: cfg.disabled ? 'disabled' : 'disconnected',
          tools: [],
        })
      }
    }
    for (const [name, slot] of this.slots) {
      if (!seen.has(name)) {
        void slot.client?.close().catch(() => {})
        this.slots.delete(name)
      }
    }
  }

  private resolveSlot(nameOrIdent: string): ServerSlot | undefined {
    const direct = this.slots.get(nameOrIdent)
    if (direct) return direct
    const lower = nameOrIdent.toLowerCase()
    for (const [k, v] of this.slots) {
      if (k.toLowerCase() === lower || safeJsIdent(k).toLowerCase() === lower) return v
    }
    return undefined
  }

  async ensureConnected(serverName: string): Promise<ServerSlot> {
    const slot = this.resolveSlot(serverName)
    if (!slot) throw new Error(`Unknown MCP server "${serverName}". Available: ${[...this.slots.keys()].join(', ') || '(none)'}`)
    if (!slot.enabled) throw new Error(`MCP server "${slot.config.name}" is disabled.`)
    if (slot.client && slot.status === 'connected') return slot
    if (slot.connecting) {
      await slot.connecting
      if (slot.status === 'connected' && slot.client) return slot
      throw new Error(slot.error || `MCP server "${slot.config.name}" failed to connect.`)
    }

    slot.connecting = (async () => {
      try {
        const client = new Client({ name: 'waifufy-code', version: '0.9.0' }, { capabilities: {} })
        const t = slot.config.transport
        const withTimeout = <T>(p: Promise<T>, ms: number, label: string): Promise<T> =>
          Promise.race([
            p,
            new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms)),
          ])
        if (t.type === 'stdio') {
          const transport = new StdioClientTransport({
            command: t.command,
            args: t.args,
            env: { ...(process.env as Record<string, string>), ...(t.env ?? {}) },
            cwd: t.cwd ?? this.cwd,
            stderr: 'pipe',
          })
          await withTimeout(client.connect(transport), 10_000, `connect ${slot.config.name}`)
        } else if (t.type === 'sse') {
          const transport = new SSEClientTransport(new URL(t.url), t.headers ? { requestInit: { headers: t.headers } } : undefined)
          await withTimeout(client.connect(transport), 10_000, `connect ${slot.config.name}`)
        } else {
          const url = new URL(t.url)
          try {
            const transport = new StreamableHTTPClientTransport(url, t.headers ? { requestInit: { headers: t.headers } } : undefined)
            await withTimeout(client.connect(transport), 10_000, `connect ${slot.config.name}`)
          } catch {
            const transport = new SSEClientTransport(url, t.headers ? { requestInit: { headers: t.headers } } : undefined)
            await withTimeout(client.connect(transport), 10_000, `connect ${slot.config.name}`)
          }
        }
        const listed = await withTimeout(client.listTools(), 10_000, `listTools ${slot.config.name}`)
        slot.client = client
        slot.status = 'connected'
        slot.error = undefined
        slot.tools = (listed.tools ?? []).map((x) => ({
          name: x.name,
          description: x.description,
          inputSchema: (x.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
        }))
      } catch (e) {
        slot.client = undefined
        slot.status = 'failed'
        slot.error = e instanceof Error ? e.message : String(e)
      } finally {
        slot.connecting = undefined
      }
    })()

    await slot.connecting
    if (slot.status !== 'connected' || !slot.client) {
      throw new Error(`MCP server "${slot.config.name}" unavailable: ${slot.error ?? 'connection failed'}`)
    }
    return slot
  }

  statusList(): McpServerRuntimeStatus[] {
    return [...this.slots.values()].map((s) => ({
      name: s.config.name,
      status: s.status,
      scope: s.config.scope,
      tools: s.tools,
      ...(s.error ? { error: s.error } : {}),
    }))
  }

  async reconnect(serverName: string): Promise<McpServerRuntimeStatus> {
    const slot = this.resolveSlot(serverName)
    if (!slot) throw new Error(`Unknown MCP server "${serverName}"`)
    await slot.client?.close().catch(() => {})
    slot.client = undefined
    slot.status = slot.enabled ? 'disconnected' : 'disabled'
    slot.error = undefined
    if (slot.enabled) {
      await this.ensureConnected(slot.config.name).catch(() => {})
    }
    return {
      name: slot.config.name,
      status: slot.status,
      scope: slot.config.scope,
      tools: slot.tools,
      ...(slot.error ? { error: slot.error } : {}),
    }
  }

  async toggle(serverName: string, enabled: boolean): Promise<McpServerRuntimeStatus> {
    const slot = this.resolveSlot(serverName)
    if (!slot) throw new Error(`Unknown MCP server "${serverName}"`)
    slot.enabled = enabled
    if (!enabled) {
      await slot.client?.close().catch(() => {})
      slot.client = undefined
      slot.status = 'disabled'
      slot.error = undefined
    } else {
      slot.status = 'disconnected'
    }
    return {
      name: slot.config.name,
      status: slot.status,
      scope: slot.config.scope,
      tools: slot.tools,
      ...(slot.error ? { error: slot.error } : {}),
    }
  }

  async callTool(serverName: string, toolName: string, args: Record<string, unknown>): Promise<unknown> {
    const slot = await this.ensureConnected(serverName)
    const exact =
      slot.tools.find((t) => t.name === toolName) ??
      slot.tools.find((t) => safeJsIdent(t.name) === toolName || t.name.toLowerCase() === toolName.toLowerCase())
    const resolvedName = exact?.name ?? toolName
    const res = await slot.client!.callTool({ name: resolvedName, arguments: args })
    if (res.isError) {
      const msg = Array.isArray(res.content)
        ? res.content.map((c) => (typeof c === 'object' && c && 'text' in c ? String((c as { text: unknown }).text) : JSON.stringify(c))).join('\n')
        : 'MCP tool returned error'
      throw new Error(msg)
    }
    if (Array.isArray(res.content) && res.content.length === 1 && res.content[0]?.type === 'text') {
      const txt = String((res.content[0] as { text?: unknown }).text ?? '')
      try {
        return JSON.parse(txt)
      } catch {
        return txt
      }
    }
    return res.content
  }

  async readResource(serverName: string, uri: string): Promise<unknown> {
    const slot = await this.ensureConnected(serverName)
    return slot.client!.readResource({ uri })
  }

  async discover(query?: string, allowedServers?: string[]): Promise<string> {
    const filterSet = allowedServers?.length ? new Set(allowedServers.map((s) => s.toLowerCase())) : undefined
    const q = query?.trim().toLowerCase()
    const blocks: string[] = []

    for (const slot of this.slots.values()) {
      if (!slot.enabled) continue
      if (filterSet && !filterSet.has(slot.config.name.toLowerCase())) continue
      // Lazy-connect when queried or when few servers exist
      if (slot.status === 'disconnected' && (!q || slot.config.name.toLowerCase().includes(q) || this.slots.size <= 8)) {
        await this.ensureConnected(slot.config.name).catch(() => {})
      }
      if (slot.status === 'failed') {
        blocks.push(`// Server "${slot.config.name}": UNAVAILABLE (${slot.error ?? 'failed to connect'})`)
        continue
      }
      const matchingTools = q
        ? slot.tools.filter(
            (t) =>
              slot.config.name.toLowerCase().includes(q) ||
              t.name.toLowerCase().includes(q) ||
              (t.description ?? '').toLowerCase().includes(q),
          )
        : slot.tools
      if (q && !matchingTools.length) continue
      blocks.push(formatServerSignatures(slot.config.name, matchingTools))
    }

    if (!blocks.length) {
      return q ? `No MCP servers or tools matched "${query}".` : 'No MCP servers configured.'
    }
    return blocks.join('\n\n')
  }

  async runScript(opts: {
    code: string
    timeoutMs?: number
    signal?: AbortSignal
    allowedServers?: string[]
    authorize: (server: string, tool: string, args: Record<string, unknown>) => Promise<{ allow: boolean; message?: string }>
  }): Promise<SandboxRunResult> {
    const allowSet = opts.allowedServers?.length ? new Set(opts.allowedServers.map((s) => s.toLowerCase())) : undefined
    return this.sandbox.run(
      opts.code,
      {
        call: async (server, tool, args, pauseTimer) => {
          const slot = this.resolveSlot(server)
          const canonicalServer = slot?.config.name ?? server
          if (allowSet && !allowSet.has(canonicalServer.toLowerCase())) {
            throw new Error(`MCP server "${canonicalServer}" is not enabled in this mode.`)
          }
          pauseTimer(true)
          let verdict: { allow: boolean; message?: string }
          try {
            verdict = await opts.authorize(canonicalServer, tool, args)
          } finally {
            pauseTimer(false)
          }
          if (!verdict.allow) {
            throw new Error(verdict.message || `Permission denied for mcp.${canonicalServer}.${tool}`)
          }
          return this.callTool(canonicalServer, tool, args)
        },
      },
      opts.timeoutMs,
      opts.signal,
    )
  }

  async closeAll(): Promise<void> {
    for (const slot of this.slots.values()) {
      await slot.client?.close().catch(() => {})
      slot.client = undefined
      if (slot.enabled) slot.status = 'disconnected'
    }
  }
}
