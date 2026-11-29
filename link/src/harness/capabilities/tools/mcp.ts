import { randomUUID } from 'node:crypto'
import type { McpHub } from '../../../mcp-hub/hub.ts'
import { offloadToolOutput } from '../../store/traces.ts'
import type { HarnessTool, ToolResult } from '../registry.ts'

export function createMcpTools(hub: McpHub, getAllowedServers?: () => string[] | undefined): HarnessTool[] {
  const discover: HarnessTool = {
    name: 'mcp_discover',
    aliases: ['ListMcpResources'],
    description:
      'Discover connected MCP servers and return compact TypeScript signatures for their tools so you can call them inside mcp_run scripts.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional keyword or server name filter (e.g. "vercel", "composio", "github").' },
      },
    },
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    async run(input): Promise<ToolResult> {
      const q = typeof input.query === 'string' ? input.query : undefined
      const out = await hub.discover(q, getAllowedServers?.())
      return { output: out }
    },
  }

  const runScript: HarnessTool = {
    name: 'mcp_run',
    description:
      'Run a short async JavaScript automation script in a Node --permission sandbox with `mcp.<server>.<tool>(args)` proxies and network access. Use `return <value>` to return results.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Async JS function body using `await mcp.<server>.<tool>(args)` and `return ...`.' },
        timeout_ms: { type: 'number', description: 'Optional timeout in milliseconds (default 30000, max 180000).' },
      },
      required: ['code'],
    },
    isConcurrencySafe: () => false,
    isReadOnly: () => false,
    isDestructive: () => false,
    async run(input, ctx): Promise<ToolResult> {
      const code = typeof input.code === 'string' ? input.code.trim() : ''
      if (!code) return { output: 'code is required.', isError: true }
      const timeoutMs = typeof input.timeout_ms === 'number' ? input.timeout_ms : undefined

      const res = await hub.runScript({
        code,
        timeoutMs,
        signal: ctx.signal,
        allowedServers: getAllowedServers?.(),
        authorize: (server, tool, args) =>
          ctx.askPermission(`mcp__${server}__${tool}`, args, `Call MCP tool ${server}.${tool} from mcp_run`),
      })

      const parts: string[] = []
      if (res.logs.length) parts.push(`Logs:\n${res.logs.join('\n')}`)
      if (res.ok) {
        const val = res.value === undefined ? '(undefined)' : typeof res.value === 'string' ? res.value : JSON.stringify(res.value, null, 2)
        parts.push(`Result:\n${val}`)
      } else {
        parts.push(`Error (${res.durationMs}ms):\n${res.error ?? 'Unknown failure'}`)
      }

      const combined = parts.join('\n\n')
      const offloaded = await offloadToolOutput({
        sessionId: ctx.sessionId,
        toolUseId: `mcprun-${randomUUID().slice(0, 8)}`,
        toolName: 'mcp_run',
        output: combined,
      })

      return {
        output: offloaded.text,
        isError: !res.ok,
        metadata: {
          mcpRunLatencyMs: res.durationMs,
          ...(offloaded.offloadedPath ? { offloadedPath: offloaded.offloadedPath } : {}),
        },
      }
    },
  }

  return [discover, runScript]
}
