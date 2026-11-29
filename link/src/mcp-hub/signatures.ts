export type McpToolInfo = {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

function schemaToTs(schema: unknown, depth = 0): string {
  if (!schema || typeof schema !== 'object' || depth > 3) return 'unknown'
  const s = schema as Record<string, unknown>
  if (Array.isArray(s.enum) && s.enum.length) {
    return s.enum.map((v) => JSON.stringify(v)).join(' | ')
  }
  const t = s.type
  if (t === 'string') return 'string'
  if (t === 'number' || t === 'integer') return 'number'
  if (t === 'boolean') return 'boolean'
  if (t === 'null') return 'null'
  if (t === 'array') return `${schemaToTs(s.items, depth + 1)}[]`
  if (t === 'object' || s.properties) {
    const props = s.properties && typeof s.properties === 'object' ? (s.properties as Record<string, unknown>) : {}
    const req = new Set(Array.isArray(s.required) ? s.required.filter((x): x is string => typeof x === 'string') : [])
    const entries = Object.entries(props)
    if (!entries.length) return 'Record<string, unknown>'
    const fields = entries.map(([k, v]) => {
      const opt = req.has(k) ? '' : '?'
      const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k)
      return `${safeKey}${opt}: ${schemaToTs(v, depth + 1)}`
    })
    return `{ ${fields.join('; ')} }`
  }
  if (Array.isArray(s.anyOf) && s.anyOf.length) {
    return s.anyOf.map((x) => schemaToTs(x, depth + 1)).join(' | ')
  }
  return 'unknown'
}

export function safeJsIdent(name: string): string {
  return name.replace(/[^A-Za-z0-9_$]/g, '_')
}

export function formatServerSignatures(serverName: string, tools: McpToolInfo[]): string {
  const ns = safeJsIdent(serverName)
  if (!tools.length) return `// mcp.${ns}: (no tools advertised)`
  const lines = [`// Server "${serverName}" -> mcp.${ns} (or mcp[${JSON.stringify(serverName)}])`]
  for (const t of tools) {
    const fn = safeJsIdent(t.name)
    const argsType = schemaToTs(t.inputSchema)
    const desc = t.description ? ` // ${t.description.replace(/\s+/g, ' ').slice(0, 120)}` : ''
    lines.push(`mcp.${ns}.${fn}(args: ${argsType}): Promise<unknown>${desc}`)
  }
  return lines.join('\n')
}
