import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { Command } from '../../protocol.ts'
import type { Mods } from '../../mods/index.ts'
import { loadOverlays } from '../dreaming/overlays.ts'
import { isDreamsPath } from '../dreaming/isolation.ts'

export type DiscoveredSkill = {
  name: string
  description: string
  path: string
  dir: string
  source: 'user' | 'project' | 'mod' | 'overlay' | 'plugin'
  content: string
}

export type DiscoveredCommand = {
  name: string
  description: string
  argumentHint: string
  path: string
  source: 'user' | 'project' | 'plugin'
  content: string
}

export type DiscoveredAgent = {
  name: string
  description: string
  prompt?: string
  readOnly?: boolean
  source: 'builtin' | 'user' | 'project'
}

export type DiscoveredInstruction = {
  path: string
  content: string
}

export type CapabilityCatalog = {
  skills: DiscoveredSkill[]
  commands: DiscoveredCommand[]
  agents: DiscoveredAgent[]
  instructions: DiscoveredInstruction[]
}

const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')

const BUILTIN_AGENTS: DiscoveredAgent[] = [
  { name: 'Explore', description: 'Fast read-only codebase exploration agent', readOnly: true, source: 'builtin' },
  { name: 'Plan', description: 'Read-only architecture and implementation planning agent', readOnly: true, source: 'builtin' },
  { name: 'general-purpose', description: 'Full-capability autonomous subtask agent', readOnly: false, source: 'builtin' },
]

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw)
  if (!m) return { meta: {}, body: raw }
  const meta: Record<string, string> = {}
  for (const line of m[1]!.split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const k = line.slice(0, idx).trim().toLowerCase()
    const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '')
    if (k && v) meta[k] = v
  }
  return { meta, body: m[2] ?? '' }
}

function firstLineDesc(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const t = line.replace(/^#+\s*/, '').trim()
    if (t) return t.slice(0, 140)
  }
  return ''
}

function scanSkillsDir(dir: string, source: DiscoveredSkill['source'], cwd: string, seen: Set<string>, out: DiscoveredSkill[]): void {
  if (!existsSync(dir)) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const skillDir = join(dir, e.name)
    const file = join(skillDir, 'SKILL.md')
    if (!existsSync(file) || isDreamsPath(file, cwd)) continue
    try {
      const raw = readFileSync(file, 'utf8')
      const { meta, body } = parseFrontmatter(raw)
      const name = (meta.name || e.name).trim()
      if (!name || seen.has(name.toLowerCase())) continue
      seen.add(name.toLowerCase())
      out.push({
        name,
        description: meta.description || firstLineDesc(body) || `Skill ${name}`,
        path: file,
        dir: skillDir,
        source,
        content: raw,
      })
    } catch {
      // skip unreadable skill
    }
  }
}

function scanCommandsDir(dir: string, source: DiscoveredCommand['source'], cwd: string, seen: Set<string>, out: DiscoveredCommand[]): void {
  if (!existsSync(dir)) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    if (!e.isFile() || !e.name.toLowerCase().endsWith('.md')) continue
    const file = join(dir, e.name)
    if (isDreamsPath(file, cwd)) continue
    try {
      const raw = readFileSync(file, 'utf8')
      const { meta, body } = parseFrontmatter(raw)
      const name = (meta.name || e.name.slice(0, -3)).trim()
      if (!name || seen.has(name.toLowerCase())) continue
      seen.add(name.toLowerCase())
      out.push({
        name,
        description: meta.description || firstLineDesc(body) || `Command /${name}`,
        argumentHint: meta['argument-hint'] || meta.argumenthint || '',
        path: file,
        source,
        content: body.trim(),
      })
    } catch {
      // skip unreadable command
    }
  }
}

function scanAgentsDir(dir: string, source: 'user' | 'project', cwd: string, seen: Set<string>, out: DiscoveredAgent[]): void {
  if (!existsSync(dir)) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    if (!e.isFile() || !e.name.toLowerCase().endsWith('.md')) continue
    const file = join(dir, e.name)
    if (isDreamsPath(file, cwd)) continue
    try {
      const raw = readFileSync(file, 'utf8')
      const { meta, body } = parseFrontmatter(raw)
      const name = (meta.name || e.name.slice(0, -3)).trim()
      if (!name || seen.has(name.toLowerCase())) continue
      seen.add(name.toLowerCase())
      out.push({
        name,
        description: meta.description || firstLineDesc(body) || `Agent ${name}`,
        prompt: body.trim(),
        source,
      })
    } catch {
      // skip
    }
  }
}

function expandAtImports(filePath: string, content: string, cwd: string, visited = new Set<string>(), depth = 0): string {
  if (depth > 3) return content
  visited.add(resolve(filePath))
  return content.replace(/^@([^\s\r\n]+)$/gm, (match, rawRef: string) => {
    const target = isAbsolute(rawRef) ? resolve(rawRef) : resolve(dirname(filePath), rawRef)
    if (visited.has(target) || isDreamsPath(target, cwd) || !existsSync(target)) return match
    try {
      const sub = readFileSync(target, 'utf8')
      return expandAtImports(target, sub, cwd, visited, depth + 1)
    } catch {
      return match
    }
  })
}

const CLAUDE_MEMORY_MAX_LINES = 200

function claudeProjectMemoryFile(dir: string): string {
  const slug = resolve(dir).replace(/[^a-zA-Z0-9]/g, '-')
  return join(claudeDir(), 'projects', slug, 'memory', 'MEMORY.md')
}

function readCappedMemory(filePath: string): string {
  const raw = readFileSync(filePath, 'utf8').trim()
  if (!raw) return ''
  const lines = raw.split(/\r?\n/)
  const clipped = lines.length > CLAUDE_MEMORY_MAX_LINES
    ? `${lines.slice(0, CLAUDE_MEMORY_MAX_LINES).join('\n')}\n\n[... truncated at ${CLAUDE_MEMORY_MAX_LINES} lines; read ${filePath} directly for the rest]`
    : raw
  return `> Inherited Claude Code auto-memory (topic files live in \`${dirname(filePath)}\` and can be opened with Read).\n\n${clipped}`
}

export function loadInstructionsForCwd(cwd: string): DiscoveredInstruction[] {
  const out: DiscoveredInstruction[] = []
  const seen = new Set<string>()
  const addFile = (p: string, isClaudeMemory = false) => {
    const abs = resolve(p)
    if (seen.has(abs) || isDreamsPath(abs, cwd) || !existsSync(abs)) return
    seen.add(abs)
    try {
      const content = isClaudeMemory ? readCappedMemory(abs) : readFileSync(abs, 'utf8').trim()
      if (content) out.push({ path: abs, content: isClaudeMemory ? content : expandAtImports(abs, content, cwd) })
    } catch {
      // ignore
    }
  }

  // Global ~/.claude/CLAUDE.md
  addFile(join(claudeDir(), 'CLAUDE.md'))

  // Walk from filesystem root down to cwd
  const dirs: string[] = []
  let cur = resolve(cwd)
  for (;;) {
    dirs.unshift(cur)
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  for (const d of dirs) {
    addFile(join(d, 'AGENTS.md'))
    addFile(join(d, 'CLAUDE.md'))
    addFile(join(d, 'CLAUDE.local.md'))
    addFile(claudeProjectMemoryFile(d), true)
  }

  return out
}

export function discoverNestedInstructions(touchedDir: string, cwd: string, alreadyLoaded: Set<string>): DiscoveredInstruction[] {
  const out: DiscoveredInstruction[] = []
  const abs = resolve(touchedDir)
  for (const name of ['CLAUDE.md', 'AGENTS.md', 'CLAUDE.local.md']) {
    const p = join(abs, name)
    if (alreadyLoaded.has(p) || isDreamsPath(p, cwd) || !existsSync(p)) continue
    alreadyLoaded.add(p)
    try {
      const raw = readFileSync(p, 'utf8').trim()
      if (raw) out.push({ path: p, content: expandAtImports(p, raw, cwd) })
    } catch {
      // ignore
    }
  }
  const memPath = claudeProjectMemoryFile(abs)
  if (!alreadyLoaded.has(memPath) && !isDreamsPath(memPath, cwd) && existsSync(memPath)) {
    alreadyLoaded.add(memPath)
    try {
      const content = readCappedMemory(memPath)
      if (content) out.push({ path: memPath, content })
    } catch {
      // ignore
    }
  }
  return out
}

export function discoverNestedSkills(touchedDir: string, cwd: string, existing: DiscoveredSkill[]): DiscoveredSkill[] {
  const seen = new Set(existing.map((s) => s.name.toLowerCase()))
  const added: DiscoveredSkill[] = []
  const root = resolve(cwd)
  let cur = resolve(touchedDir)
  // Walk up from touchedDir to cwd (exclusive of cwd, which was scanned at startup)
  while (cur.length > root.length && cur.toLowerCase().startsWith(root.toLowerCase())) {
    scanSkillsDir(join(cur, '.claude', 'skills'), 'project', cwd, seen, added)
    scanSkillsDir(join(cur, '.agents', 'skills'), 'project', cwd, seen, added)
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return added
}

function scanGeminiPluginSkills(cwd: string, seen: Set<string>, out: DiscoveredSkill[]): void {
  const pluginsDir = join(homedir(), '.gemini', 'config', 'plugins')
  if (!existsSync(pluginsDir)) return
  try {
    for (const ent of readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      scanSkillsDir(join(pluginsDir, ent.name, 'skills'), 'user', cwd, seen, out)
    }
  } catch {
    // ignore
  }
}

export async function discoverCapabilities(cwd: string, mods?: Mods): Promise<CapabilityCatalog> {
  const skills: DiscoveredSkill[] = []
  const skillSeen = new Set<string>()
  const commands: DiscoveredCommand[] = []
  const cmdSeen = new Set<string>()
  const agents: DiscoveredAgent[] = [...BUILTIN_AGENTS]
  const agentSeen = new Set<string>(BUILTIN_AGENTS.map((a) => a.name.toLowerCase()))

  // 1. Project skills, commands, agents
  scanSkillsDir(join(cwd, '.claude', 'skills'), 'project', cwd, skillSeen, skills)
  scanSkillsDir(join(cwd, '.agents', 'skills'), 'project', cwd, skillSeen, skills)
  scanCommandsDir(join(cwd, '.claude', 'commands'), 'project', cwd, cmdSeen, commands)
  scanAgentsDir(join(cwd, '.claude', 'agents'), 'project', cwd, agentSeen, agents)

  // 2. User ~/.claude & ~/.gemini & ~/.agents skills/commands/agents
  const cDir = claudeDir()
  scanSkillsDir(join(cDir, 'skills'), 'user', cwd, skillSeen, skills)
  scanSkillsDir(join(homedir(), '.gemini', 'config', 'skills'), 'user', cwd, skillSeen, skills)
  scanGeminiPluginSkills(cwd, skillSeen, skills)
  scanSkillsDir(join(homedir(), '.agents', 'skills'), 'user', cwd, skillSeen, skills)
  scanCommandsDir(join(cDir, 'commands'), 'user', cwd, cmdSeen, commands)
  scanAgentsDir(join(cDir, 'agents'), 'user', cwd, agentSeen, agents)

  // 3. Enabled Waifufy mods' skills
  if (mods) {
    for (const s of mods.enabledSkills()) {
      const file = join(s.dir, 'SKILL.md')
      if (!existsSync(file) || skillSeen.has(s.name.toLowerCase())) continue
      try {
        const raw = readFileSync(file, 'utf8')
        const { meta, body } = parseFrontmatter(raw)
        skillSeen.add(s.name.toLowerCase())
        skills.push({
          name: meta.name || s.name,
          description: meta.description || firstLineDesc(body) || `Mod skill (${s.id})`,
          path: file,
          dir: s.dir,
          source: 'mod',
          content: raw,
        })
      } catch {
        // skip
      }
    }
  }

  // 4. Dreaming live overlay skills
  const overlays = await loadOverlays()
  for (const s of overlays.skills) {
    if (skillSeen.has(s.name.toLowerCase())) continue
    const { meta, body } = parseFrontmatter(s.content)
    skillSeen.add(s.name.toLowerCase())
    skills.push({
      name: meta.name || s.name,
      description: meta.description || firstLineDesc(body) || 'Learned overlay skill',
      path: s.path,
      dir: dirname(s.path),
      source: 'overlay',
      content: s.content,
    })
  }

  const instructions = loadInstructionsForCwd(cwd)
  return { skills, commands, agents, instructions }
}

export function catalogToCommands(catalog: CapabilityCatalog): Command[] {
  const out: Command[] = []
  const seen = new Set<string>()
  for (const c of catalog.commands) {
    if (seen.has(c.name.toLowerCase())) continue
    seen.add(c.name.toLowerCase())
    out.push({ name: c.name, description: c.description, argumentHint: c.argumentHint, builtin: false })
  }
  for (const s of catalog.skills) {
    if (seen.has(s.name.toLowerCase())) continue
    seen.add(s.name.toLowerCase())
    const desc = /\([^()]+\)\s*$/.test(s.description) ? s.description : `${s.description} (${s.source})`
    out.push({ name: s.name, description: desc, argumentHint: '[args]', builtin: false })
  }
  return out
}
