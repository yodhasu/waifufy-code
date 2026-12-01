import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { assertNotDreamsPath, isDreamsPath } from '../../dreaming/isolation.ts'
import type { HarnessTool, ToolContext, ToolResult } from '../registry.ts'

const MAX_READ_LINES = 2000
const MAX_LINE_CHARS = 2000
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'target', '.next', '.turbo', '__pycache__'])

function resolveUserPath(raw: string, cwd: string): string {
  return isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw)
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192))
  let nul = 0
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) nul++
  }
  return nul > 0
}

function formatUnifiedDiff(filePath: string, before: string, after: string): string {
  const a = before.split(/\r?\n/)
  const b = after.split(/\r?\n/)
  const out: string[] = [`--- ${filePath}`, `+++ ${filePath}`]
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length - 1
  let endB = b.length - 1
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--
    endB--
  }
  const ctxStart = Math.max(0, start - 2)
  const ctxEndA = Math.min(a.length - 1, endA + 2)
  const ctxEndB = Math.min(b.length - 1, endB + 2)
  out.push(`@@ -${ctxStart + 1},${ctxEndA - ctxStart + 1} +${ctxStart + 1},${ctxEndB - ctxStart + 1} @@`)
  for (let i = ctxStart; i < start; i++) out.push(` ${a[i]}`)
  for (let i = start; i <= endA; i++) out.push(`-${a[i]}`)
  for (let i = start; i <= endB; i++) out.push(`+${b[i]}`)
  for (let i = endA + 1; i <= ctxEndA; i++) out.push(` ${a[i]}`)
  return out.slice(0, 120).join('\n')
}

async function atomicWrite(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true })
  const tmp = `${targetPath}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, content, 'utf8')
    await rename(tmp, targetPath)
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {})
    throw e
  }
}

export function createReadTool(): HarnessTool {
  return {
    name: 'Read',
    aliases: ['read_file', 'FileRead'],
    description: 'Read a file from the local filesystem with line numbers. Always read a file before editing it.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the file to read (absolute or relative to cwd).' },
        offset: { type: 'number', description: '1-based starting line number.' },
        limit: { type: 'number', description: 'Maximum number of lines to read.' },
      },
      required: ['file_path'],
    },
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    async run(input, ctx): Promise<ToolResult> {
      const rawPath = typeof input.file_path === 'string' ? input.file_path : ''
      if (!rawPath) return { output: 'file_path is required.', isError: true }
      assertNotDreamsPath(rawPath, ctx.cwd, 'Read')
      const abs = resolveUserPath(rawPath, ctx.cwd)
      ctx.onDirectoryTouched?.(dirname(abs))

      if (!existsSync(abs)) {
        return { output: `File not found: ${abs}`, isError: true }
      }
      const st = await stat(abs)
      if (st.isDirectory()) {
        const entries = (await readdir(abs, { withFileTypes: true })).slice(0, 200)
        const listing = entries
          .filter((e) => !isDreamsPath(join(abs, e.name), ctx.cwd))
          .map((e) => `${e.isDirectory() ? '[dir]  ' : '[file] '}${e.name}`)
          .join('\n')
        return { output: `Directory listing of ${abs}:\n${listing || '(empty)'}` }
      }

      const ext = extname(abs).toLowerCase()
      if (IMAGE_EXTS.has(ext)) {
        const MAX_IMAGE_BYTES = 5 * 1024 * 1024
        if (st.size > MAX_IMAGE_BYTES) {
          return { output: `Image file too large to inline: ${abs} (${st.size} bytes, max 5 MB).`, isError: true }
        }
        const mediaMap: Record<string, 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'> = {
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.gif': 'image/gif',
          '.webp': 'image/webp',
        }
        const buf = await readFile(abs)
        const mediaType = mediaMap[ext] ?? 'image/png'
        return {
          output: `Loaded image ${abs} (${st.size} bytes, ${mediaType}).`,
          images: [{ mediaType, data: buf.toString('base64') }],
        }
      }

      const offset = typeof input.offset === 'number' && input.offset >= 1 ? Math.floor(input.offset) : 1
      const limit = typeof input.limit === 'number' && input.limit >= 1 ? Math.min(Math.floor(input.limit), MAX_READ_LINES) : MAX_READ_LINES

      if (offset === 1 && limit === MAX_READ_LINES && (await ctx.fileState.isUnchanged(abs))) {
        return { output: `File "${abs}" is unchanged since you last read it (${ctx.fileState.get(abs)?.size ?? st.size} bytes).` }
      }

      const buf = await readFile(abs)
      if (isBinaryBuffer(buf)) {
        return { output: `Refusing to read binary file: ${abs} (${buf.length} bytes).`, isError: true }
      }

      const lines = buf.toString('utf8').split(/\r?\n/)
      const startIdx = Math.min(offset - 1, lines.length)
      const endIdx = Math.min(startIdx + limit, lines.length)
      const fullRead = startIdx === 0 && endIdx === lines.length
      ctx.fileState.recordRead(abs, buf, st.mtimeMs, fullRead)

      const formatted = lines
        .slice(startIdx, endIdx)
        .map((line, i) => {
          const clipped = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line
          return `${startIdx + i + 1}: ${clipped}`
        })
        .join('\n')

      const footer = endIdx < lines.length ? `\n... (${lines.length - endIdx} more lines; pass offset=${endIdx + 1} to continue)` : ''
      return { output: formatted + footer }
    },
  }
}

export function createWriteTool(): HarnessTool {
  return {
    name: 'Write',
    aliases: ['write_file', 'FileWrite'],
    description: 'Create or overwrite a file atomically. Takes a snapshot before writing for /rewind.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute or relative path to the file.' },
        content: { type: 'string', description: 'Complete file contents to write.' },
      },
      required: ['file_path', 'content'],
    },
    isConcurrencySafe: () => false,
    isReadOnly: () => false,
    isDestructive: () => true,
    async run(input, ctx): Promise<ToolResult> {
      const rawPath = typeof input.file_path === 'string' ? input.file_path : ''
      const content = typeof input.content === 'string' ? input.content : ''
      if (!rawPath) return { output: 'file_path is required.', isError: true }
      assertNotDreamsPath(rawPath, ctx.cwd, 'Write')
      const abs = resolveUserPath(rawPath, ctx.cwd)
      ctx.onDirectoryTouched?.(dirname(abs))

      const snap = await ctx.fileState.captureSnapshot(abs)
      await ctx.onSnapshot(snap)
      await atomicWrite(abs, content)
      const buf = Buffer.from(content, 'utf8')
      const st = await stat(abs)
      ctx.fileState.recordRead(abs, buf, st.mtimeMs, true)

      return { output: `Wrote ${abs} (${buf.length} bytes, ${content.split(/\r?\n/).length} lines).` }
    },
  }
}

export function createEditTool(): HarnessTool {
  return {
    name: 'Edit',
    aliases: ['edit_file', 'FileEdit'],
    description: 'Perform an exact string replacement in a file you have already read. Fails if old_string is not unique unless replace_all is true.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the file to edit.' },
        old_string: { type: 'string', description: 'Exact existing text to replace.' },
        new_string: { type: 'string', description: 'Replacement text.' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence of old_string (default false).' },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
    isConcurrencySafe: () => false,
    isReadOnly: () => false,
    isDestructive: () => true,
    async run(input, ctx): Promise<ToolResult> {
      const rawPath = typeof input.file_path === 'string' ? input.file_path : ''
      const oldStr = typeof input.old_string === 'string' ? input.old_string : ''
      const newStr = typeof input.new_string === 'string' ? input.new_string : ''
      const replaceAll = input.replace_all === true
      if (!rawPath) return { output: 'file_path is required.', isError: true }
      if (!oldStr) return { output: 'old_string must be non-empty.', isError: true }
      if (oldStr === newStr) return { output: 'old_string and new_string are identical; no edit needed.', isError: true }

      assertNotDreamsPath(rawPath, ctx.cwd, 'Edit')
      const abs = resolveUserPath(rawPath, ctx.cwd)
      ctx.onDirectoryTouched?.(dirname(abs))

      const stale = await ctx.fileState.checkStaleForEdit(abs)
      if (!stale.ok) return { output: stale.reason, isError: true }

      const before = await readFile(abs, 'utf8')
      let count = 0
      let idx = 0
      while ((idx = before.indexOf(oldStr, idx)) !== -1) {
        count++
        idx += oldStr.length
      }

      if (count === 0) {
        return {
          output: `old_string not found in ${abs}. Check whitespace, indentation, and line endings, then re-read the relevant lines.`,
          isError: true,
        }
      }
      if (count > 1 && !replaceAll) {
        return {
          output: `old_string matched ${count} times in ${abs}. Include more surrounding context to make the match unique, or pass replace_all: true.`,
          isError: true,
        }
      }

      const snap = await ctx.fileState.captureSnapshot(abs)
      await ctx.onSnapshot(snap)

      const after = replaceAll ? before.split(oldStr).join(newStr) : before.replace(oldStr, () => newStr)
      await atomicWrite(abs, after)
      const buf = Buffer.from(after, 'utf8')
      const st = await stat(abs)
      ctx.fileState.recordRead(abs, buf, st.mtimeMs, true)

      const diff = formatUnifiedDiff(relative(ctx.cwd, abs) || abs, before, after)
      return { output: `Edited ${abs} (${replaceAll ? `${count} occurrences` : '1 occurrence'}).\n${diff}` }
    },
  }
}

function globMatch(pattern: string, relPath: string): boolean {
  const p = pattern.replaceAll('\\', '/').replace(/^\.\//, '')
  const r = relPath.replaceAll('\\', '/')
  let re = '^'
  for (let i = 0; i < p.length; i++) {
    const ch = p[i]!
    if (ch === '*' && p[i + 1] === '*') {
      if (p[i + 2] === '/') {
        re += '(?:.*/)?'
        i += 2
      } else {
        re += '.*'
        i++
      }
    } else if (ch === '*') {
      re += '[^/]*'
    } else if (ch === '?') {
      re += '[^/]'
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      re += '\\' + ch
    } else {
      re += ch
    }
  }
  re += '$'
  return new RegExp(re, process.platform === 'win32' ? 'i' : '').test(r)
}

async function walkFiles(rootDir: string, cwd: string, maxFiles: number, out: string[]): Promise<boolean> {
  if (out.length >= maxFiles) return true
  const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => [])
  for (const e of entries) {
    if (out.length >= maxFiles) return true
    if (e.isDirectory() && IGNORED_DIRS.has(e.name)) continue
    const full = join(rootDir, e.name)
    if (isDreamsPath(full, cwd)) continue
    if (e.isDirectory()) {
      const truncated = await walkFiles(full, cwd, maxFiles, out)
      if (truncated) return true
    } else if (e.isFile()) {
      out.push(full)
    }
  }
  return false
}

export function createGlobTool(): HarnessTool {
  return {
    name: 'Glob',
    aliases: ['find_files'],
    description: 'Find files matching a glob pattern (e.g. "**/*.ts"). Respects common ignored directories.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern to match.' },
        path: { type: 'string', description: 'Directory to search (defaults to cwd).' },
      },
      required: ['pattern'],
    },
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    async run(input, ctx): Promise<ToolResult> {
      const pattern = typeof input.pattern === 'string' ? input.pattern.trim() : ''
      if (!pattern) return { output: 'pattern is required.', isError: true }
      const rawDir = typeof input.path === 'string' && input.path.trim() ? input.path.trim() : ctx.cwd
      assertNotDreamsPath(rawDir, ctx.cwd, 'Glob')
      const base = resolveUserPath(rawDir, ctx.cwd)
      ctx.onDirectoryTouched?.(base)

      const all: string[] = []
      await walkFiles(base, ctx.cwd, 8000, all)
      const matched: string[] = []
      for (const full of all) {
        const rel = relative(base, full).replaceAll('\\', '/')
        if (globMatch(pattern, rel) || (!pattern.includes('/') && globMatch(`**/${pattern}`, rel))) {
          matched.push(rel)
        }
      }
      const cap = 200
      const shown = matched.slice(0, cap)
      const suffix = matched.length > cap ? `\n... (showing ${cap} of ${matched.length} matches; narrow your pattern or path)` : ''
      return { output: shown.length ? shown.join('\n') + suffix : `No files matched "${pattern}" in ${base}.` }
    },
  }
}

function tryRipgrep(args: string[], cwd: string): Promise<{ ok: true; stdout: string } | { ok: false }> {
  return new Promise((done) => {
    execFile('rg', args, { cwd, windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (!err) return done({ ok: true, stdout })
      const code = (err as { code?: unknown }).code
      if (code === 1) return done({ ok: true, stdout: '' }) // rg exit 1 = no matches
      done({ ok: false })
    })
  })
}

export function createGrepTool(): HarnessTool {
  return {
    name: 'Grep',
    aliases: ['grep_search', 'search_files'],
    description: 'Search file contents with a regular expression (uses ripgrep when available, Node fallback otherwise).',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression pattern.' },
        path: { type: 'string', description: 'File or directory to search (defaults to cwd).' },
        glob: { type: 'string', description: 'Optional glob filter (e.g. "*.ts").' },
        '-i': { type: 'boolean', description: 'Case-insensitive search.' },
        output_mode: { type: 'string', enum: ['content', 'files_with_matches', 'count'], description: 'Output mode (default files_with_matches).' },
        head_limit: { type: 'number', description: 'Maximum lines to return (default 100).' },
      },
      required: ['pattern'],
    },
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    async run(input, ctx): Promise<ToolResult> {
      const pattern = typeof input.pattern === 'string' ? input.pattern : ''
      if (!pattern) return { output: 'pattern is required.', isError: true }
      const rawPath = typeof input.path === 'string' && input.path.trim() ? input.path.trim() : ctx.cwd
      assertNotDreamsPath(rawPath, ctx.cwd, 'Grep')
      const target = resolveUserPath(rawPath, ctx.cwd)
      const mode = typeof input.output_mode === 'string' ? input.output_mode : 'files_with_matches'
      const ignoreCase = input['-i'] === true
      const headLimit = typeof input.head_limit === 'number' && input.head_limit > 0 ? Math.min(Math.floor(input.head_limit), 500) : 100
      const globFilter = typeof input.glob === 'string' && input.glob.trim() ? input.glob.trim() : undefined

      const rgArgs = ['--no-heading', '--color=never']
      if (ignoreCase) rgArgs.push('-i')
      if (mode === 'files_with_matches') rgArgs.push('-l')
      else if (mode === 'count') rgArgs.push('-c')
      else rgArgs.push('-n')
      if (globFilter) rgArgs.push('--glob', globFilter)
      rgArgs.push('--', pattern, target)

      const rgRes = await tryRipgrep(rgArgs, ctx.cwd)
      if (rgRes.ok) {
        const lines = rgRes.stdout
          .split(/\r?\n/)
          .filter((l) => l.trim().length > 0)
          .filter((l) => !isDreamsPath(l.split(':')[0] ?? '', ctx.cwd))
        const shown = lines.slice(0, headLimit)
        const suffix = lines.length > headLimit ? `\n... (showing ${headLimit} of ${lines.length} results)` : ''
        return { output: shown.length ? shown.join('\n') + suffix : `No matches for /${pattern}/ in ${target}.` }
      }

      // Node fallback
      let re: RegExp
      try {
        re = new RegExp(pattern, ignoreCase ? 'i' : '')
      } catch (e) {
        return { output: `Invalid regex "${pattern}": ${e instanceof Error ? e.message : e}`, isError: true }
      }

      const st = await stat(target).catch(() => null)
      const files: string[] = []
      if (st?.isFile()) files.push(target)
      else if (st?.isDirectory()) await walkFiles(target, ctx.cwd, 4000, files)
      else return { output: `Path not found: ${target}`, isError: true }

      const out: string[] = []
      for (const file of files) {
        if (out.length >= headLimit) break
        const rel = relative(ctx.cwd, file).replaceAll('\\', '/')
        if (globFilter && !globMatch(globFilter, rel) && !globMatch(`**/${globFilter}`, rel)) continue
        const buf = await readFile(file).catch(() => null)
        if (!buf || buf.length > 2 * 1024 * 1024 || isBinaryBuffer(buf)) continue
        const lines = buf.toString('utf8').split(/\r?\n/)
        let matchCount = 0
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i]!)) {
            matchCount++
            if (mode === 'content') {
              out.push(`${rel}:${i + 1}:${lines[i]!.slice(0, 300)}`)
              if (out.length >= headLimit) break
            } else if (mode === 'files_with_matches') {
              out.push(rel)
              break
            }
          }
        }
        if (mode === 'count' && matchCount > 0) out.push(`${rel}:${matchCount}`)
      }
      return { output: out.length ? out.join('\n') : `No matches for /${pattern}/ in ${target}.` }
    },
  }
}
