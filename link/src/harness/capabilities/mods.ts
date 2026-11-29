import type { Mods } from '../../mods/index.ts'
import * as slack from '../../slack.ts'
import type { HarnessTool, ToolResult } from './registry.ts'

const READ_MAX = 40
const SEARCH_MAX = 50
const quote = (s: string) => s.split('\n').map((l) => `  ${l}`).join('\n')

/**
 * First-class Waifufy Mods adapter for the Waifufy Harness (peer to link/src/mods/claude-adapter.ts).
 * Exposes every enabled mod's declared tools directly into the harness tool registry.
 */
export function createModTools(mods: Mods | undefined): HarnessTool[] {
  if (!mods) return []
  const seen = new Set<string>()
  const out: HarnessTool[] = []

  for (const { id, tool: t } of mods.enabledTools()) {
    if (seen.has(t.name)) continue
    seen.add(t.name)
    out.push({
      name: t.name,
      aliases: [`mod__${id}__${t.name}`, `mcp__waifufy-mods__${t.name}`],
      description: t.description || `Tool ${t.name} from Waifufy mod "${id}"`,
      inputSchema: t.input && typeof t.input === 'object' ? t.input : { type: 'object', properties: {} },
      isConcurrencySafe: () => true,
      isReadOnly: () => true,
      isDestructive: () => false,
      async run(input): Promise<ToolResult> {
        try {
          const res = await mods.toolCall(id, t.name, input)
          return { output: typeof res === 'string' ? res : JSON.stringify(res ?? null, null, 2) }
        } catch (e) {
          return { output: e instanceof Error ? e.message : String(e), isError: true }
        }
      },
    })
  }
  return out
}

/**
 * Native Slack tools for the Waifufy Harness (directly over link/src/slack.ts, no Claude SDK MCP wrapper).
 */
export function createSlackTools(): HarnessTool[] {
  const unreads: HarnessTool = {
    name: 'slack_unreads',
    aliases: ['mcp__waifufy-slack__unreads'],
    description: "List the user's unread Slack conversations and newest messages.",
    inputSchema: { type: 'object', properties: {} },
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    async run(): Promise<ToolResult> {
      try {
        const s = slack.status()
        if (!s.signedIn) return { output: 'Slack is not connected. The user can sign in from Settings -> Slack.', isError: true }
        const i = slack.inbox()
        const done = i.total && i.scanned >= i.total ? '' : ` (scanning: ${i.scanned}/${i.total})`
        if (!i.convs.length) return { output: `Nothing unread in ${s.team}${done}.` }
        const lines = i.convs.map((c) => {
          const n = `${c.unread}${c.more ? '+' : ''} unread${c.mention ? ', mentions you' : ''}`
          const last = c.preview ? `\n  newest (ts ${c.preview.ts}) ${c.preview.user}: ${c.preview.text}` : ''
          return `- ${c.name} [${c.id}]: ${n}${last}`
        })
        return { output: `Unread in ${s.team}${done}:\n${lines.join('\n')}` }
      } catch (e) {
        return { output: e instanceof Error ? e.message : String(e), isError: true }
      }
    },
  }

  const read: HarnessTool = {
    name: 'slack_read',
    aliases: ['mcp__waifufy-slack__read'],
    description: 'Read latest messages from a Slack channel/DM or thread without marking read.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: '#channel, DM name, or conversation ID.' },
        thread_ts: { type: 'string', description: 'Optional parent thread timestamp.' },
        limit: { type: 'number', description: `Max messages (default ${READ_MAX}).` },
      },
      required: ['channel'],
    },
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    async run(input): Promise<ToolResult> {
      try {
        const channel = typeof input.channel === 'string' ? input.channel : ''
        const threadTs = typeof input.thread_ts === 'string' ? input.thread_ts : undefined
        const limit = typeof input.limit === 'number' && input.limit > 0 ? Math.min(Math.floor(input.limit), READ_MAX) : READ_MAX
        const h = await slack.history(channel, threadTs)
        const list = h.messages.slice(-limit)
        if (!list.length) return { output: `${h.conv.name}: no messages.` }
        const lines = list.map((m) => `[ts ${m.ts}] ${m.mine ? 'You' : m.user}:\n${quote(m.text || '(no text)')}`)
        return { output: `${threadTs ? `Thread ${threadTs} in ` : ''}${h.conv.name} [${h.conv.id}]:\n${lines.join('\n')}` }
      } catch (e) {
        return { output: e instanceof Error ? e.message : String(e), isError: true }
      }
    },
  }

  const search: HarnessTool = {
    name: 'slack_search',
    aliases: ['mcp__waifufy-slack__search'],
    description: 'Search Slack messages across accessible conversations.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query.' },
        limit: { type: 'number', description: `Max results (default ${SEARCH_MAX}).` },
      },
      required: ['query'],
    },
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    async run(input): Promise<ToolResult> {
      try {
        const q = typeof input.query === 'string' ? input.query : ''
        const limit = typeof input.limit === 'number' && input.limit > 0 ? Math.min(Math.floor(input.limit), SEARCH_MAX) : 20
        const hits = await slack.search(q, limit)
        if (!hits.length) return { output: `No Slack messages matched "${q}".` }
        return { output: hits.map((h) => `[${h.channel} ts ${h.ts}] ${h.user}: ${h.text}`).join('\n') }
      } catch (e) {
        return { output: e instanceof Error ? e.message : String(e), isError: true }
      }
    },
  }

  const send: HarnessTool = {
    name: 'slack_send',
    aliases: ['mcp__waifufy-slack__send'],
    description: 'Send a Slack message as the user (always requires explicit user permission first).',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: '#channel, DM name, or conversation ID.' },
        text: { type: 'string', description: 'Plain text message in the user voice.' },
        thread_ts: { type: 'string', description: 'Optional thread timestamp.' },
      },
      required: ['channel', 'text'],
    },
    isConcurrencySafe: () => false,
    isReadOnly: () => false,
    isDestructive: () => true,
    async run(input, ctx): Promise<ToolResult> {
      try {
        const channel = typeof input.channel === 'string' ? input.channel : ''
        const msg = typeof input.text === 'string' ? input.text : ''
        const threadTs = typeof input.thread_ts === 'string' ? input.thread_ts : undefined
        const verdict = await ctx.askPermission('slack_send', { channel, text: msg, ...(threadTs ? { thread_ts: threadTs } : {}) }, `Send Slack message to ${channel}`)
        if (!verdict.allow) return { output: verdict.message || 'User declined sending the Slack message.', isError: true }
        const sent = await slack.send(channel, msg, threadTs)
        return { output: `Sent to ${sent.conv.name} (ts ${sent.ts}).` }
      } catch (e) {
        return { output: e instanceof Error ? e.message : String(e), isError: true }
      }
    },
  }

  return [unreads, read, search, send]
}
