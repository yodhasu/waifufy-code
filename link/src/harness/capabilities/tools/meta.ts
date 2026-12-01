import type { Question, Todo } from '../../../protocol.ts'
import { searchHistory, SEARCH_HISTORY_DESCRIPTION } from '../../../history-search.ts'
import { addressOf, defaultSettings } from '../../../settings.ts'
import type { SqliteMemory } from '../../store/memory.ts'
import type { HarnessTool, ToolResult } from '../registry.ts'
import type { DiscoveredSkill } from '../catalog.ts'

export function createTodoWriteTool(): HarnessTool {
  return {
    name: 'TodoWrite',
    aliases: ['todo_write'],
    description: 'Update the session quest log / task list.',
    inputSchema: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
              activeForm: { type: 'string' },
            },
            required: ['content', 'status'],
          },
        },
      },
      required: ['todos'],
    },
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    async run(input, ctx): Promise<ToolResult> {
      const raw = Array.isArray(input.todos) ? input.todos : []
      const todos: Todo[] = raw
        .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
        .map((x, idx) => ({
          id: typeof x.id === 'string' && x.id ? x.id : `todo-${idx + 1}`,
          content: String(x.content ?? ''),
          status: (x.status === 'in_progress' || x.status === 'completed' ? x.status : 'pending') as Todo['status'],
        }))
        .filter((t) => t.content.length > 0)
      ctx.emit({ t: 'todos', items: todos })
      return { output: `Updated ${todos.length} todo item(s).` }
    },
  }
}

export function createAskUserQuestionTool(): HarnessTool {
  return {
    name: 'AskUserQuestion',
    aliases: ['ask_user'],
    description: 'Ask the user one or more structured questions through the visual-novel choice menu.',
    inputSchema: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              question: { type: 'string' },
              header: { type: 'string' },
              multiSelect: { type: 'boolean' },
              options: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    description: { type: 'string' },
                  },
                  required: ['label'],
                },
              },
            },
            required: ['question', 'options'],
          },
        },
      },
      required: ['questions'],
    },
    isConcurrencySafe: () => false,
    isReadOnly: () => true,
    isDestructive: () => false,
    async run(input, ctx): Promise<ToolResult> {
      const raw = Array.isArray(input.questions) ? input.questions : []
      const questions: Question[] = raw
        .filter((q): q is Record<string, unknown> => !!q && typeof q === 'object')
        .map((q) => ({
          question: String(q.question ?? ''),
          header: String(q.header ?? 'Question'),
          multiSelect: q.multiSelect === true,
          options: Array.isArray(q.options)
            ? q.options
                .filter((o): o is Record<string, unknown> => !!o && typeof o === 'object')
                .map((o) => ({ label: String(o.label ?? ''), description: String(o.description ?? '') }))
            : [],
        }))
        .filter((q) => q.question && q.options.length > 0)
      if (!questions.length) return { output: 'At least one question with options is required.', isError: true }
      const answers = await ctx.askQuestion(questions)
      return { output: JSON.stringify(answers, null, 2) }
    },
  }
}

export function createAgentTool(): HarnessTool {
  return {
    name: 'Agent',
    aliases: ['spawn', 'subagent'],
    description: 'Spawn an isolated child agent for focused exploration, planning, or subtasks. Returns the distilled result.',
    inputSchema: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'Short 3-5 word summary of the subtask.' },
        prompt: { type: 'string', description: 'Detailed task instructions for the child agent.' },
        subagent_type: { type: 'string', description: 'Agent profile: Explore (read-only), Plan (read-only), or general-purpose.' },
      },
      required: ['description', 'prompt'],
    },
    isConcurrencySafe: (input) => {
      const t = typeof input.subagent_type === 'string' ? input.subagent_type.toLowerCase() : 'general-purpose'
      return t === 'explore' || t === 'plan'
    },
    isReadOnly: (input) => {
      const t = typeof input.subagent_type === 'string' ? input.subagent_type.toLowerCase() : 'general-purpose'
      return t === 'explore' || t === 'plan'
    },
    isDestructive: () => false,
    async run(input, ctx): Promise<ToolResult> {
      if (!ctx.runSubagent) return { output: 'Subagent execution is not available in this context.', isError: true }
      const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
      const description = typeof input.description === 'string' && input.description.trim() ? input.description.trim() : 'Subtask'
      const subagentType = typeof input.subagent_type === 'string' && input.subagent_type.trim() ? input.subagent_type.trim() : 'general-purpose'
      if (!prompt) return { output: 'prompt is required.', isError: true }
      const readOnly = subagentType.toLowerCase() === 'explore' || subagentType.toLowerCase() === 'plan'
      const out = await ctx.runSubagent({ prompt, description, subagentType, readOnly, signal: ctx.signal })
      return { output: out }
    },
  }
}

export function createSelfTool(): HarnessTool {
  return {
    name: 'Self',
    aliases: ['self_inspect', 'omni'],
    description: 'Inspect your own live runtime status: engine, mode, model, connected MCPs, enabled mods, skills, context usage, and recent sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'capabilities', 'sessions'], description: 'What runtime state to inspect.' },
        query: { type: 'string', description: 'Optional filter term.' },
      },
      required: ['action'],
    },
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    async run(input, ctx): Promise<ToolResult> {
      if (!ctx.selfInspect) return { output: 'Self-inspection is unavailable.', isError: true }
      const action = typeof input.action === 'string' ? input.action : 'status'
      const query = typeof input.query === 'string' ? input.query : undefined
      return { output: await ctx.selfInspect(action, query) }
    },
  }
}

export function createLoadSkillTool(getSkills: () => DiscoveredSkill[]): HarnessTool {
  return {
    name: 'load_skill',
    aliases: ['Skill'],
    description:
      'Load the full instructions of an installed skill by exact name, OR search all installed skills by keyword using query.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Exact skill name to load.' },
        query: { type: 'string', description: 'Keyword/topic query to search across all installed skills (names, descriptions, and bodies).' },
      },
    },
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    async run(input): Promise<ToolResult> {
      const name = typeof input.name === 'string' ? input.name.trim() : ''
      const query = typeof input.query === 'string' ? input.query.trim() : ''
      const skills = getSkills()

      if (query && !name) {
        const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
        const scored = skills
          .map((s) => {
            const nl = s.name.toLowerCase()
            const dl = s.description.toLowerCase()
            const bl = s.content.toLowerCase()
            let score = 0
            for (const t of terms) {
              if (nl === t) score += 20
              else if (nl.includes(t)) score += 10
              if (dl.includes(t)) score += 4
              if (bl.includes(t)) score += 1
            }
            return { s, score }
          })
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 20)

        if (!scored.length) {
          return { output: `No skills matched "${query}" across ${skills.length} installed skills.` }
        }
        const lines = scored.map(({ s }) => `- \`${s.name}\` (${s.source}): ${s.description}\n  Path: ${s.path}`).join('\n')
        return { output: `Matched ${scored.length} of ${skills.length} installed skills for "${query}":\n\n${lines}` }
      }

      if (!name) return { output: 'Provide either name (to load a skill) or query (to search installed skills).', isError: true }
      const hit = skills.find((s) => s.name.toLowerCase() === name.toLowerCase())
      if (!hit) {
        const lower = name.toLowerCase()
        const suggestions = skills
          .filter((s) => s.name.toLowerCase().includes(lower) || s.description.toLowerCase().includes(lower))
          .slice(0, 8)
          .map((s) => s.name)
        const preview = skills.slice(0, 30).map((s) => s.name).join(', ')
        const extra = skills.length > 30 ? ` … (+${skills.length - 30} more; call load_skill({ query: "..." }) to search all ${skills.length})` : ''
        const sugLine = suggestions.length ? `\nClosest matches: ${suggestions.join(', ')}` : ''
        return { output: `Skill "${name}" not found.${sugLine}\nAvailable: ${preview || '(none)'}${extra}`, isError: true }
      }
      return { output: `# Skill: ${hit.name} (${hit.source})\nPath: ${hit.path}\n\n${hit.content}` }
    },
  }
}

export function createMemoryTools(getMemory: () => SqliteMemory): HarnessTool[] {
  const remember: HarnessTool = {
    name: 'remember',
    description: 'Save a durable memory about the user (fact, preference, or procedural note) into long-term SQLite memory.',
    inputSchema: {
      type: 'object',
      properties: {
        fact: { type: 'string', description: 'Short factual sentence in third person.' },
        kind: { type: 'string', enum: ['semantic', 'preference', 'procedural', 'episodic'], description: 'Memory kind (default semantic).' },
      },
      required: ['fact'],
    },
    isConcurrencySafe: () => false,
    isReadOnly: () => false,
    isDestructive: () => false,
    async run(input, ctx): Promise<ToolResult> {
      const fact = typeof input.fact === 'string' ? input.fact.trim() : ''
      if (!fact) return { output: 'fact is required.', isError: true }
      const mem = getMemory()
      const kind = typeof input.kind === 'string' ? input.kind : 'semantic'
      if (kind === 'preference') {
        await mem.addMemory('preference', fact, { sessionId: ctx.sessionId })
        return { output: 'Saved preference.' }
      }
      if (kind === 'procedural') {
        await mem.addMemory('procedural', fact, { sessionId: ctx.sessionId })
        return { output: 'Saved procedural note.' }
      }
      if (kind === 'episodic') {
        await mem.addMemory('episodic', fact, { sessionId: ctx.sessionId })
        return { output: 'Saved episodic memory.' }
      }
      const added = await mem.addFacts([fact])
      return { output: added ? 'Saved.' : 'Already remembered.' }
    },
  }

  const recall: HarnessTool = {
    name: 'recall',
    description: 'Search long-term character memories (facts, episodes, preferences, procedural notes) via FTS5.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords or topic to search for.' },
      },
      required: ['query'],
    },
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    async run(input): Promise<ToolResult> {
      const q = typeof input.query === 'string' ? input.query.trim() : ''
      const mem = getMemory()
      const hits = mem.recall(q, 2000, 10, 5)
      return { output: hits.length ? hits.join('\n') : 'Nothing comes to mind.' }
    },
  }

  const searchHist: HarnessTool = {
    name: 'search_history',
    description: SEARCH_HISTORY_DESCRIPTION,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to search for in earlier conversation history.' },
      },
      required: ['query'],
    },
    isConcurrencySafe: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    async run(input, ctx): Promise<ToolResult> {
      const q = typeof input.query === 'string' ? input.query.trim() : ''
      const name = ctx.settings.waifu.name.trim() || defaultSettings().waifu.name
      const out = await searchHistory(ctx.sessionId, ctx.cwd, q, { you: addressOf(ctx.settings), name })
      return { output: out }
    },
  }

  return [remember, recall, searchHist]
}
