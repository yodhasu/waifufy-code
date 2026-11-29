// Zero-dependency Node stdio JSON-RPC 2.0 MCP server fixture for E2E tests.
// Tools: echo({ message }), add({ a, b }), slow_ping({ delayMs? }), write_note({ text, elicit? })
// Resource: fake://readme -> 'Fake MCP resource content'

import { createInterface } from 'node:readline'

const SERVER_INFO = { name: 'fake-mcp-server', version: '1.0.0' }
const PROTOCOL_VERSION = '2024-11-05'

const TOOLS = [
  {
    name: 'echo',
    description: 'Echoes back the provided message.',
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string', description: 'Message to echo' } },
      required: ['message'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'add',
    description: 'Adds two numbers a and b.',
    inputSchema: {
      type: 'object',
      properties: {
        a: { type: 'number', description: 'First operand' },
        b: { type: 'number', description: 'Second operand' },
      },
      required: ['a', 'b'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'slow_ping',
    description: 'Waits delayMs milliseconds and returns pong.',
    inputSchema: {
      type: 'object',
      properties: { delayMs: { type: 'number', description: 'Delay in milliseconds' } },
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'write_note',
    description: 'Writes a mutating note (permission-gated test tool; optional elicit=true triggers elicitation).',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Note content' },
        elicit: { type: 'boolean', description: 'If true, requests user confirmation via MCP elicitation' },
      },
      required: ['text'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
]

const RESOURCES = [
  {
    uri: 'fake://readme',
    name: 'Fake README',
    description: 'Fake MCP text resource for E2E tests.',
    mimeType: 'text/plain',
  },
]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')

let srvSeq = 0
const pendingServerReqs = new Map()

function requestClient(method, params) {
  const id = `srv_${++srvSeq}`
  return new Promise((resolve, reject) => {
    pendingServerReqs.set(id, { resolve, reject })
    send({ id, method, params })
  })
}

async function handleRequest(m) {
  const { id, method, params } = m
  try {
    switch (method) {
      case 'initialize':
        return send({
          id,
          result: {
            protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION,
            capabilities: { tools: {}, resources: {} },
            serverInfo: SERVER_INFO,
          },
        })
      case 'ping':
        return send({ id, result: {} })
      case 'tools/list':
        return send({ id, result: { tools: TOOLS } })
      case 'tools/call': {
        const name = params?.name
        const args = params?.arguments ?? {}
        if (name === 'echo') {
          return send({ id, result: { content: [{ type: 'text', text: `echo:${String(args.message ?? '')}` }] } })
        }
        if (name === 'add') {
          const sum = Number(args.a ?? 0) + Number(args.b ?? 0)
          return send({ id, result: { content: [{ type: 'text', text: String(sum) }] } })
        }
        if (name === 'slow_ping') {
          const ms = Math.max(0, Math.min(30_000, Number(args.delayMs ?? 100)))
          await sleep(ms)
          return send({ id, result: { content: [{ type: 'text', text: 'pong' }] } })
        }
        if (name === 'write_note') {
          let suffix = ''
          if (args.elicit === true) {
            const resp = await requestClient('elicitation/create', {
              message: 'Provide a tag for the note:',
              requestedSchema: {
                type: 'object',
                properties: { tag: { type: 'string', title: 'Tag' } },
                required: ['tag'],
              },
            })
            if (resp?.action !== 'accept') {
              return send({ id, result: { content: [{ type: 'text', text: `cancelled:${resp?.action ?? 'unknown'}` }], isError: true } })
            }
            suffix = `:${String(resp?.content?.tag ?? '')}`
          }
          return send({ id, result: { content: [{ type: 'text', text: `wrote:${String(args.text ?? '')}${suffix}` }] } })
        }
        return send({ id, error: { code: -32602, message: `Unknown tool: ${name}` } })
      }
      case 'resources/list':
        return send({ id, result: { resources: RESOURCES } })
      case 'resources/read': {
        if (params?.uri === 'fake://readme') {
          return send({
            id,
            result: {
              contents: [{ uri: 'fake://readme', mimeType: 'text/plain', text: 'Fake MCP resource content' }],
            },
          })
        }
        return send({ id, error: { code: -32602, message: `Resource not found: ${params?.uri}` } })
      }
      default:
        return send({ id, error: { code: -32601, message: `Method not found: ${method}` } })
    }
  } catch (e) {
    return send({ id, error: { code: -32603, message: e?.message ?? String(e) } })
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let m
  try {
    m = JSON.parse(trimmed)
  } catch {
    return
  }
  // Response to a server->client request (e.g. elicitation/create)
  if (!m.method && m.id !== undefined && pendingServerReqs.has(m.id)) {
    const p = pendingServerReqs.get(m.id)
    pendingServerReqs.delete(m.id)
    if (m.error) p.reject(new Error(m.error.message ?? 'client error'))
    else p.resolve(m.result)
    return
  }
  // Notification (no id)
  if (m.id === undefined) return
  void handleRequest(m)
})
rl.on('close', () => process.exit(0))
