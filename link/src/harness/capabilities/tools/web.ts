import type { HarnessTool, ToolResult } from '../registry.ts'

const MAX_FETCH_CHARS = 24_000
const FETCH_TIMEOUT_MS = 25_000

function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(p|div|h[1-6]|li|tr|br|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function createWebFetchTool(): HarnessTool {
  return {
    name: 'WebFetch',
    aliases: ['web_fetch', 'fetch_url'],
    description: 'Fetch a URL over HTTP/HTTPS and return clean readable text.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to fetch.' },
        prompt: { type: 'string', description: 'Optional note about what information to look for.' },
      },
      required: ['url'],
    },
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    async run(input, ctx): Promise<ToolResult> {
      const url = typeof input.url === 'string' ? input.url.trim() : ''
      if (!url) return { output: 'url is required.', isError: true }
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        return { output: `Invalid URL: ${url}`, isError: true }
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { output: `Unsupported protocol: ${parsed.protocol}`, isError: true }
      }

      try {
        const res = await fetch(parsed.toString(), {
          headers: { 'User-Agent': 'WaifufyCode/0.9 (+https://waifufy.ai)' },
          signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
        })
        if (!res.ok) {
          return { output: `HTTP ${res.status} fetching ${url}`, isError: true }
        }
        const ct = res.headers.get('content-type') ?? ''
        const raw = await res.text()
        const body = ct.includes('html') ? htmlToText(raw) : raw.trim()
        const clipped = body.length > MAX_FETCH_CHARS ? `${body.slice(0, MAX_FETCH_CHARS)}\n... [truncated]` : body
        return { output: clipped || '(empty response)' }
      } catch (e) {
        return { output: `WebFetch failed: ${e instanceof Error ? e.message : String(e)}`, isError: true }
      }
    },
  }
}

export function createWebSearchTool(): HarnessTool {
  return {
    name: 'WebSearch',
    aliases: ['web_search', 'search_web'],
    description: 'Search the public web for up-to-date information and return titles, URLs, and snippets.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query string.' },
      },
      required: ['query'],
    },
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    async run(input, ctx): Promise<ToolResult> {
      const query = typeof input.query === 'string' ? input.query.trim() : ''
      if (!query) return { output: 'query is required.', isError: true }
      try {
        const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`
        const res = await fetch(url, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
          signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
        })
        if (!res.ok) return { output: `Search returned HTTP ${res.status}`, isError: true }
        const html = await res.text()
        const results: string[] = []
        const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>|<div[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/div>)?/gi
        let m: RegExpExecArray | null
        while ((m = re.exec(html)) !== null && results.length < 8) {
          let href = m[1] ?? ''
          const uddg = /[?&]uddg=([^&]+)/.exec(href)
          if (uddg) href = decodeURIComponent(uddg[1]!)
          const title = htmlToText(m[2] ?? '')
          const snippet = htmlToText(m[3] ?? m[4] ?? '')
          if (title && href) {
            results.push(`- ${title}\n  ${href}${snippet ? `\n  ${snippet}` : ''}`)
          }
        }
        return { output: results.length ? results.join('\n') : `No web results found for "${query}".` }
      } catch (e) {
        return { output: `WebSearch failed: ${e instanceof Error ? e.message : String(e)}`, isError: true }
      }
    },
  }
}
