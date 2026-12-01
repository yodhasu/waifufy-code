import { randomUUID } from 'node:crypto'
import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk'
import { AFFECTION_TAGS, type Mood as Closeness } from '../affection.ts'
import { FeelParser } from '../casual/engine.ts'
import { HeartBox, characterSlug } from '../casual/modes.ts'
import { contextNote } from '../casual/prompt.ts'
import { Initiative } from '../casual/initiative.ts'
import { createText, editSettings, gitDiff, readText, settingsFiles } from '../config-files.ts'
import { McpHub } from '../mcp-hub/hub.ts'
import type {
  BgTask,
  ChatMode,
  CtlOp,
  Image,
  PermissionModeName,
  Question,
  SessionEvent,
  Settings,
} from '../protocol.ts'
import type { SessionApi, SessionOptions } from '../session-api.ts'
import { TagParser } from '../session.ts'
import { addressOf } from '../settings.ts'
import { runShell } from '../shell.ts'
import { describeTool, toolLabel } from '../tools.ts'
import {
  catalogToCommands,
  discoverCapabilities,
  discoverNestedInstructions,
  discoverNestedSkills,
  type CapabilityCatalog,
  type DiscoveredInstruction,
} from './capabilities/catalog.ts'
import { ReadFileState } from './capabilities/file-state.ts'
import { loadHooks, runHooks, type HookEntry } from './capabilities/hooks.ts'
import { createModTools, createSlackTools } from './capabilities/mods.ts'
import { loadPermissionRules, PermissionGate } from './capabilities/permissions.ts'
import { ToolRegistry, type ToolContext } from './capabilities/registry.ts'
import { createEditTool, createGlobTool, createGrepTool, createReadTool, createWriteTool } from './capabilities/tools/fs.ts'
import { createMcpTools } from './capabilities/tools/mcp.ts'
import {
  createAgentTool,
  createAskUserQuestionTool,
  createLoadSkillTool,
  createMemoryTools,
  createSelfTool,
  createTodoWriteTool,
} from './capabilities/tools/meta.ts'
import { createBashTool } from './capabilities/tools/shell.ts'
import { createWebFetchTool, createWebSearchTool } from './capabilities/tools/web.ts'
import { loadOverlays } from './dreaming/overlays.ts'
import { buildCompactionPrompt, estimateMessagesTokens } from './engine/compact.ts'
import { runTurnLoop } from './engine/loop.ts'
import { buildSystemPrompt } from './engine/prompt.ts'
import { runSelfInspect } from './engine/self.ts'
import { createCasualPolicy, runAsyncAppraisal } from './profiles/casual.ts'
import { createWorkPolicy } from './profiles/work.ts'
import { getModelProfile, listModelChoices } from './providers/catalog.ts'
import { completePlainText, resolveRoleTarget } from './providers/index.ts'
import { emptyUsage, type CanonicalMessage, type ProviderUsage } from './providers/types.ts'
import { openSqliteMemory, type SqliteMemory } from './store/memory.ts'
import {
  hasTranscript,
  importClaudeTranscript,
  readTranscript,
  rewindFiles,
  rewindPoints,
  toCanonicalMessages,
  tombstoneAfter,
  TranscriptWriter,
} from './store/transcript.ts'

export type WaifufySessionOptions = SessionOptions & {
  initialMode?: ChatMode
  mcpHub?: McpHub
}

type PendingPermission = {
  resolve: (v: { allow: boolean; message?: string }) => void
  toolName: string
  input: Record<string, unknown>
}

export class WaifufySession implements SessionApi {
  readonly epoch: number
  readonly cwd: string

  private opts: WaifufySessionOptions
  private settings: Settings
  private sid: string
  private mode: ChatMode
  private writer: TranscriptWriter
  private memory: SqliteMemory
  private heart: HeartBox
  private initiative: Initiative
  private mcpHub: McpHub
  private ownsMcpHub: boolean
  private registry = new ToolRegistry()
  private permissions: PermissionGate
  private hooks: HookEntry[] = []
  private catalog: CapabilityCatalog = { skills: [], commands: [], agents: [], instructions: [] }
  private fileState = new ReadFileState()
  private nestedInstructions: DiscoveredInstruction[] = []
  private loadedNestedPaths = new Set<string>()
  private messages: CanonicalMessage[] = []
  private running = false
  private closed = false
  private abort?: AbortController
  private queue: { text: string; images: Image[]; mood?: Closeness }[] = []
  private steerQueue: string[] = []
  private pendingPerms = new Map<string, PendingPermission>()
  private pendingQuestions = new Map<string, (answers: Record<string, string>) => void>()
  private bgTasks = new Map<string, { task: BgTask; stop: () => Promise<void> | void }>()
  private totalUsage: ProviderUsage = emptyUsage()
  private totalCostUsd = 0
  private turnCount = 0
  private lastTurnAt?: number
  private typists = new Set<string>()
  private workPolicy = createWorkPolicy()
  private casualPolicy = createCasualPolicy()

  constructor(opts: WaifufySessionOptions) {
    this.opts = opts
    this.epoch = opts.epoch
    this.cwd = opts.cwd
    this.settings = structuredClone(opts.settings)
    this.sid = opts.resume || randomUUID()
    this.mode = opts.initialMode ?? 'work'
    this.writer = new TranscriptWriter(this.sid)
    this.memory = openSqliteMemory(characterSlug(this.settings))
    this.heart = new HeartBox(this.settings)
    this.ownsMcpHub = !opts.mcpHub
    this.mcpHub = opts.mcpHub ?? new McpHub(this.cwd)
    this.permissions = new PermissionGate(this.cwd, this.settings.claude.permissionMode || 'default')
    this.initiative = new Initiative({
      traits: () => this.heart.traits,
      feelings: () => this.heart.state.feelings,
      level: () => 0,
      allowed: () => !this.closed && this.mode === 'casual' && this.settings.casual.initiative && !this.running,
      typingSince: () => (this.typists.size > 0 ? Date.now() : undefined),
      lastHeardAt: () => this.lastTurnAt,
      speak: async () => 'quiet',
    })
  }

  private emit(e: SessionEvent) {
    this.opts.emit(e)
  }

  private registerTools(): void {
    this.registry = new ToolRegistry()
    this.registry.register(createReadTool())
    this.registry.register(createWriteTool())
    this.registry.register(createEditTool())
    this.registry.register(createGlobTool())
    this.registry.register(createGrepTool())
    this.registry.register(createBashTool())
    this.registry.register(createWebFetchTool())
    this.registry.register(createWebSearchTool())
    this.registry.register(createTodoWriteTool())
    this.registry.register(createAskUserQuestionTool())
    this.registry.register(createAgentTool())
    this.registry.register(createSelfTool())
    this.registry.register(createLoadSkillTool(() => this.catalog.skills))
    for (const t of createMemoryTools(() => this.memory)) this.registry.register(t)
    for (const t of createMcpTools(this.mcpHub, () =>
      this.mode === 'casual' && this.settings.harness.casual.optInMcpServers.length
        ? this.settings.harness.casual.optInMcpServers
        : undefined,
    )) {
      this.registry.register(t)
    }
    for (const t of createModTools(this.opts.mods)) this.registry.register(t)
    for (const t of createSlackTools()) this.registry.register(t)
  }

  async start(): Promise<void> {
    try {
      const [rules, hooks, catalog] = await Promise.all([
        loadPermissionRules(this.cwd, this.settings.claude.settingSources),
        loadHooks(this.cwd, this.settings.claude.settingSources),
        discoverCapabilities(this.cwd, this.opts.mods),
      ])
      this.permissions.updateRules(rules)
      this.hooks = hooks
      this.catalog = catalog
      for (const i of catalog.instructions) this.loadedNestedPaths.add(i.path)
      this.registerTools()

      // Resume existing Waifufy transcript or auto-import an older Claude save
      if (this.opts.resume) {
        if (!hasTranscript(this.sid)) {
          await importClaudeTranscript(this.sid, this.cwd).catch(() => false)
        }
        if (this.opts.resumeAt) {
          await tombstoneAfter(this.sid, this.opts.resumeAt, 'rewind').catch(() => [])
        }
        const loaded = await readTranscript(this.sid)
        const target = this.activePolicy().resolveTarget(this.settings)
        this.messages = toCanonicalMessages(loaded.active, target.provider)
      } else {
        await this.writer.append({
          type: 'meta',
          uuid: randomUUID(),
          ts: Date.now(),
          sessionId: this.sid,
          cwd: this.cwd,
          ...(this.settings.card ? { cardId: this.settings.card } : {}),
          engine: 'waifufy',
          createdAt: Date.now(),
        })
      }

      const target = this.activePolicy().resolveTarget(this.settings)
      const models = listModelChoices()
      const commands = catalogToCommands(this.catalog)
      this.emit({
        t: 'ready',
        sessionId: this.sid,
        commands,
        models,
        mode: this.permissions.getMode(),
        model: target.model,
        account: `${target.provider} (${target.model})`,
        bypassAvailable: true,
      })
      this.emit({ t: 'chat_mode', mode: this.mode })
      this.emitStats()
    } catch (e) {
      this.emit({ t: 'error', kind: 'internal', message: `Waifufy Harness failed to start: ${e instanceof Error ? e.message : String(e)}` })
      this.emit({ t: 'ended', reason: 'crashed' })
    }
  }

  private activePolicy() {
    return this.mode === 'casual' ? this.casualPolicy : this.workPolicy
  }

  private estimateContextBreakdown() {
    const target = this.activePolicy().resolveTarget(this.settings)
    const profile = getModelProfile(target.model, target.provider)
    const tok = (s: string) => (s ? Math.ceil(s.length / 4) : 0)

    const sysPrompt = buildSystemPrompt({
      mode: this.mode,
      settings: this.settings,
      engine: 'waifufy',
      provider: target.provider,
      model: target.model,
      cwd: this.cwd,
      catalog: { ...this.catalog, instructions: [], skills: [] },
      overlays: { prompts: [], recipes: [], skills: [], rules: [], warnings: [] },
      tune: this.memory.tune(),
      notes: this.memory.notes(),
    })
    const systemTokens = tok(sysPrompt.staticPrefix)

    const memoryChars =
      this.catalog.instructions.reduce((n, i) => n + i.path.length + i.content.length + 32, 0) +
      JSON.stringify(this.memory.notes()).length +
      JSON.stringify(this.memory.tune()).length
    const memoryTokens = Math.ceil(memoryChars / 4)

    const skillsTokens = this.catalog.skills.length
      ? Math.ceil(
          this.catalog.skills
            .slice(0, 60)
            .reduce((n, s) => n + s.name.length + s.description.length + 8, 64) / 4,
        )
      : 0

    const policy = this.activePolicy()
    const allTools = this.registry.toProviderDefs((t) => policy.allowTool(t, this.settings))
    let systemToolsChars = 0
    let mcpToolsChars = 0
    for (const t of allTools) {
      const sz = JSON.stringify(t).length
      if (t.name.startsWith('mcp_')) mcpToolsChars += sz
      else systemToolsChars += sz
    }
    const systemToolsTokens = Math.ceil(systemToolsChars / 4)
    const mcpToolsTokens = Math.ceil(mcpToolsChars / 4)
    const messagesTokens = estimateMessagesTokens(this.messages)
    const reserveTokens = Math.min(33_000, Math.round(profile.maxTokens * 0.1))

    const parts: { id: string; tokens: number; kind: 'used' | 'buffer' }[] = []
    if (systemTokens > 0) parts.push({ id: 'system_prompt', tokens: systemTokens, kind: 'used' })
    if (systemToolsTokens > 0) parts.push({ id: 'system_tools', tokens: systemToolsTokens, kind: 'used' })
    if (skillsTokens > 0) parts.push({ id: 'skills', tokens: skillsTokens, kind: 'used' })
    if (mcpToolsTokens > 0) parts.push({ id: 'mcp_tools', tokens: mcpToolsTokens, kind: 'used' })
    if (memoryTokens > 0) parts.push({ id: 'memory_files', tokens: memoryTokens, kind: 'used' })
    if (messagesTokens > 0) parts.push({ id: 'messages', tokens: messagesTokens, kind: 'used' })
    if (reserveTokens > 0) parts.push({ id: 'autocompact_buffer', tokens: reserveTokens, kind: 'buffer' })

    const used = systemTokens + systemToolsTokens + skillsTokens + mcpToolsTokens + memoryTokens + messagesTokens
    return {
      target,
      profile,
      used,
      max: profile.maxTokens,
      parts,
      systemTokens,
      systemToolsTokens,
      skillsTokens,
      mcpToolsTokens,
      memoryTokens,
      messagesTokens,
      reserveTokens,
    }
  }

  private emitStats(): void {
    const ctx = this.estimateContextBreakdown()
    this.emit({
      t: 'stats',
      stats: {
        costUsd: this.totalCostUsd,
        turns: this.turnCount,
        apiMs: 0,
        tokensIn: this.totalUsage.inputTokens,
        tokensOut: this.totalUsage.outputTokens,
        cacheRead: this.totalUsage.cacheReadTokens,
        cacheWrite: this.totalUsage.cacheWriteTokens,
        context: {
          used: ctx.used,
          max: ctx.max,
          parts: ctx.parts,
        },
        limits: {},
        model: ctx.target.model,
      },
    })
  }

  sessionId(): string | undefined {
    return this.sid
  }

  say(text: string, images: Image[] = [], now = false, mood?: Closeness): void {
    const trimmed = text.trim()
    if (!trimmed && !images.length) return
    const lower = trimmed.toLowerCase()
    if (lower === '/casual') return void this.setChatMode('casual')
    if (lower === '/work') return void this.setChatMode('work')
    if (lower.startsWith('/compact')) {
      const focus = trimmed.slice('/compact'.length).trim()
      void this.runManualCompact(focus)
      return
    }

    if (this.running) {
      if (now) {
        this.steerQueue.push(trimmed)
        return
      }
      this.queue.push({ text: trimmed, images, mood })
      return
    }
    void this.executeTurn(trimmed, images, mood)
  }

  private async runManualCompact(focus?: string): Promise<void> {
    if (this.running || !this.messages.length) return
    const target = resolveRoleTarget(this.settings, 'utility')
    const preTokens = estimateMessagesTokens(this.messages)
    const keptFiles = this.fileState.recentPaths(8)
    try {
      this.emit({ t: 'notice', kind: 'compact', text: 'Compacting conversation…' })
      const summary = await completePlainText({
        target,
        system: 'You summarize coding and companion sessions into accurate, compact handoff notes.',
        user: buildCompactionPrompt(this.messages, focus, keptFiles),
        maxOutputTokens: 1600,
      })
      if (!summary) return
      const compacted: CanonicalMessage = {
        role: 'user',
        content: [{ type: 'text', text: `[Compacted conversation summary]\n${summary}` }],
      }
      const postTokens = estimateMessagesTokens([compacted])
      await this.writer.append({
        type: 'compact_boundary',
        uuid: randomUUID(),
        ts: Date.now(),
        summary,
        keptFilePaths: keptFiles,
        preTokens,
        postTokens,
        trigger: 'manual',
      })
      this.messages = [compacted]
      this.emit({ t: 'notice', kind: 'compact', text: `Compacted (~${preTokens.toLocaleString()} -> ~${postTokens.toLocaleString()} tokens)` })
      this.emitStats()
    } catch (e) {
      this.emit({ t: 'error', kind: 'api', message: `Compaction failed: ${e instanceof Error ? e.message : String(e)}` })
    }
  }

  private expandSlashCommand(text: string): string {
    const m = /^\/(\S+)\s*([\s\S]*)$/.exec(text.trim())
    if (!m) return text
    const name = m[1].toLowerCase()
    const args = m[2].trim()
    const cmd = this.catalog.commands.find((c) => c.name.toLowerCase() === name)
    if (cmd) return `${cmd.content}${args ? `\n\nArguments:\n${args}` : ''}`
    const skill = this.catalog.skills.find((s) => s.name.toLowerCase() === name)
    if (skill) return `Use skill "${skill.name}" (load it with load_skill if needed).\n\n${skill.content}${args ? `\n\nUser request:\n${args}` : ''}`
    return text
  }

  private async executeTurn(rawText: string, images: Image[], mood?: Closeness): Promise<void> {
    if (this.closed) return
    this.running = true
    const ac = new AbortController()
    this.abort = ac
    const promptUuid = randomUUID()
    const expanded = this.expandSlashCommand(rawText)

    const turnStartedAt = Date.now()
    try {
      const prePrompt = await runHooks(this.hooks, 'UserPromptSubmit', { prompt: expanded }, this.cwd)
      if (prePrompt.blocked) {
        this.emit({ t: 'error', kind: 'internal', message: prePrompt.reason || 'Blocked by UserPromptSubmit hook' })
        return
      }

      const policy = this.activePolicy()
      const target = policy.resolveTarget(this.settings)
      const overlays = await loadOverlays()
      const level = mood?.level ?? 0
      this.heart.arrive(level)

      const recalled = this.memory.recall(expanded, 1500, 6, 3)
      const dynamicNote =
        this.mode === 'casual'
          ? contextNote({
              now: new Date(),
              sinceLastMs: this.lastTurnAt ? Date.now() - this.lastTurnAt : undefined,
              level,
              feeling: this.heart.guide(false),
              memories: recalled,
            })
          : [
              this.heart.guide(true) ? `Mood tone: ${this.heart.guide(true)}` : '',
              recalled.length ? `Relevant memories:\n${recalled.map((m) => `- ${m}`).join('\n')}` : '',
              ...prePrompt.additionalContext,
            ]
              .filter(Boolean)
              .join('\n\n')

      const system = buildSystemPrompt({
        mode: this.mode,
        settings: this.settings,
        engine: 'waifufy',
        provider: target.provider,
        model: target.model,
        cwd: this.cwd,
        catalog: this.catalog,
        overlays,
        tune: this.memory.tune(),
        notes: this.memory.notes(),
      })

      await this.writer.append({
        type: 'user',
        uuid: promptUuid,
        ts: Date.now(),
        mode: this.mode,
        text: rawText,
        ...(images.length ? { images } : {}),
      })

      // Keep system prompt strictly static for prompt-cache hit rates; attach per-turn dynamic
      // context (recalled memories, mood tone, nested directory instructions) to the latest user turn.
      const pendingNested = this.mode === 'work' && this.nestedInstructions.length
        ? this.nestedInstructions
            .splice(0, this.nestedInstructions.length)
            .map((i) => `### Directory Instructions (${i.path})\n\n${i.content}`)
            .join('\n\n')
        : ''
      const workDynamic = [dynamicNote, pendingNested].filter(Boolean).join('\n\n')
      const userTextForModel =
        this.mode === 'casual'
          ? `${dynamicNote}${expanded}`
          : workDynamic
            ? `<context>\n${workDynamic}\n</context>\n\n${expanded}`
            : expanded
      const userBlocks: CanonicalMessage['content'] = [
        ...images.map((i) => ({ type: 'image' as const, mediaType: i.mediaType, data: i.data })),
        { type: 'text', text: userTextForModel },
      ]
      this.messages.push({ role: 'user', content: userBlocks })

      const tagParser = new TagParser(
        (delta) => this.emit({ t: 'text', delta }),
        (emotion) => this.emit({ t: 'face', emotion }),
        (tag) => {
          const d = AFFECTION_TAGS[tag as keyof typeof AFFECTION_TAGS]
          if (d) this.emit({ t: 'affection', delta: d })
        },
        (ja) => this.emit({ t: 'voice', text: ja }),
        (offer) => {
          if (offer === 'casual?' && this.mode === 'work') this.emit({ t: 'offer_mode', mode: 'casual' })
        },
      )
      const feelParser = this.mode === 'casual' ? new FeelParser((d) => tagParser.feed(d)) : undefined

      const toolCtx: ToolContext = {
        sessionId: this.sid,
        promptUuid,
        cwd: this.cwd,
        mode: this.mode,
        settings: this.settings,
        signal: ac.signal,
        fileState: this.fileState,
        emit: (e) => this.emit(e),
        onSnapshot: async (snap) => {
          await this.writer.append({
            type: 'file_snapshot',
            uuid: randomUUID(),
            ts: Date.now(),
            promptUuid,
            filePath: snap.filePath,
            existed: snap.existed,
            ...(snap.contentBase64 !== undefined ? { contentBase64: snap.contentBase64 } : {}),
            ...(snap.hash ? { hash: snap.hash } : {}),
          })
        },
        onDirectoryTouched: (dir) => {
          const found = discoverNestedInstructions(dir, this.cwd, this.loadedNestedPaths)
          if (found.length) this.nestedInstructions.push(...found)
          const nestedSkills = discoverNestedSkills(dir, this.cwd, this.catalog.skills)
          if (nestedSkills.length) this.catalog.skills.push(...nestedSkills)
        },
        askPermission: async (toolName, input, reason) => {
          const decision = this.permissions.evaluate(toolName, input, false)
          if (decision.behavior === 'allow') return { allow: true }
          if (decision.behavior === 'deny') return { allow: false, message: decision.message }
          return this.requestPermission(toolName, input, reason)
        },
        askQuestion: (questions) => this.requestQuestion(questions),
        registerBgTask: (task, stop) => {
          this.bgTasks.set(task.id, { task, stop })
          this.emit({ t: 'bg_tasks', tasks: this.listBgTasks() })
        },
        updateBgTask: (id, patch) => {
          const slot = this.bgTasks.get(id)
          if (!slot) return
          slot.task = { ...slot.task, ...patch }
          this.emit({ t: 'bg_tasks', tasks: this.listBgTasks() })
        },
        runSubagent: async ({ prompt, description, subagentType, readOnly, signal }) => {
          return this.runChildAgent(prompt, description, subagentType, readOnly, signal)
        },
        selfInspect: async (action, query) => {
          const prof = getModelProfile(target.model, target.provider)
          return runSelfInspect(
            {
              engine: 'waifufy',
              mode: this.mode,
              provider: target.provider,
              model: target.model,
              cwd: this.cwd,
              permissionMode: this.permissions.getMode(),
              contextTokens: estimateMessagesTokens(this.messages),
              contextWindow: prof.maxTokens,
              sessionId: this.sid,
              mcpHub: this.mcpHub,
              mods: this.opts.mods,
              catalog: this.catalog,
              hooks: this.hooks,
              modelProfile: prof,
            },
            action,
            query,
          )
        },
      }

      const res = await runTurnLoop({
        sessionId: this.sid,
        promptUuid,
        mode: this.mode,
        policy,
        settings: this.settings,
        system,
        messages: this.messages,
        writer: this.writer,
        registry: this.registry,
        permissions: this.permissions,
        hooks: this.hooks,
        toolCtx,
        signal: ac.signal,
        lastTurnAt: this.lastTurnAt,
        onTextDelta: (d) => (feelParser ? feelParser.feed(d) : tagParser.feed(d)),
        onEmit: (e) => this.emit(e),
        onConsumeSteer: () => this.steerQueue.shift(),
      })

      feelParser?.flush()
      tagParser.flush()
      this.messages = res.messages
      this.totalUsage.inputTokens += res.usage.inputTokens
      this.totalUsage.outputTokens += res.usage.outputTokens
      this.totalUsage.cacheReadTokens += res.usage.cacheReadTokens
      this.totalUsage.cacheWriteTokens += res.usage.cacheWriteTokens
      this.totalCostUsd += res.costUsd
      this.turnCount++
      this.lastTurnAt = Date.now()

      if (res.errorMessage && !res.interrupted) {
        this.emit({ t: 'error', kind: 'api', message: res.errorMessage })
      }

      await runHooks(this.hooks, 'Stop', { assistant_text: res.assistantText, mode: this.mode }, this.cwd)

      // Async post-turn appraisal in Casual mode (non-blocking for user)
      if (this.mode === 'casual' && res.ok && res.assistantText.trim()) {
        void this.memory.journal({ at: Date.now(), sid: this.sid, you: rawText, her: res.assistantText }).catch(() => {})
        void runAsyncAppraisal({ settings: this.settings, userText: rawText, assistantText: res.assistantText })
          .then((app) => {
            if (!app) return
            this.heart.feel(app.feel, app.confidence, level)
            if (app.work && !this.closed) {
              this.emit({ t: 'offer_mode', mode: 'work', text: rawText })
            }
          })
          .catch(() => {})
      }

      this.emitStats()
      this.emit({ t: 'text_end' })
      this.emit({
        t: 'turn_end',
        ok: res.ok,
        interrupted: res.interrupted,
        ...(res.errorMessage ? { error: res.errorMessage } : {}),
        seconds: Math.round((Date.now() - turnStartedAt) / 100) / 10,
      })
    } finally {
      this.running = false
      this.abort = undefined
      const next = this.queue.shift()
      if (next && !this.closed) void this.executeTurn(next.text, next.images, next.mood)
    }
  }

  private async runChildAgent(
    prompt: string,
    description: string,
    subagentType: string,
    readOnly: boolean,
    signal: AbortSignal,
  ): Promise<string> {
    const childId = `agent-${randomUUID().slice(0, 8)}`
    const started = Date.now()
    this.emit({ t: 'agent', id: childId, description: `${subagentType}: ${description}`, status: 'running' })
    const childPolicy = {
      ...this.workPolicy,
      maxTurns: 15,
      allowTool: (t: { name: string; isReadOnly: (i: Record<string, unknown>) => boolean }) =>
        t.name !== 'Agent' && (!readOnly || t.isReadOnly({})),
    }
    const childFileState = new ReadFileState()
    const target = this.workPolicy.resolveTarget(this.settings)
    const childRes = await runTurnLoop({
      sessionId: this.sid,
      promptUuid: childId,
      mode: 'work',
      policy: childPolicy,
      settings: this.settings,
      system: {
        staticPrefix: `You are a focused ${subagentType} subagent working in ${this.cwd}. Complete the task accurately and return a concise factual report.`,
        dynamicSuffix: '',
        full: `You are a focused ${subagentType} subagent working in ${this.cwd}. Complete the task accurately and return a concise factual report.`,
      },
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      writer: this.writer,
      registry: this.registry,
      permissions: this.permissions,
      hooks: this.hooks,
      toolCtx: {
        sessionId: this.sid,
        promptUuid: childId,
        cwd: this.cwd,
        mode: 'work',
        settings: this.settings,
        signal,
        fileState: childFileState,
        emit: () => {},
        onSnapshot: async () => {},
        askPermission: (n, i, r) => this.requestPermission(n, i, r),
        askQuestion: (q) => this.requestQuestion(q),
        registerBgTask: () => {},
        updateBgTask: () => {},
      },
      signal,
      onTextDelta: () => {},
      onEmit: () => {},
    })
    this.emit({
      t: 'agent',
      id: childId,
      description: `${subagentType}: ${description}`,
      status: childRes.ok ? 'done' : 'failed',
    })
    return childRes.assistantText.trim() || `(subagent ${subagentType} returned no text; model: ${target.model})`
  }

  private requestPermission(
    toolName: string,
    input: Record<string, unknown>,
    reason: string,
  ): Promise<{ allow: boolean; message?: string }> {
    const id = `perm-${randomUUID().slice(0, 8)}`
    const danger = toolName === 'Bash' || toolName === 'Write' || toolName === 'Edit'
    return new Promise((resolve) => {
      this.pendingPerms.set(id, { resolve, toolName, input })
      this.emit({
        t: 'ask_permission',
        id,
        tool: toolLabel(toolName),
        title: `Allow ${toolLabel(toolName)}?`,
        detail: describeTool(toolName, input, this.cwd),
        diffs: [],
        canAlways: true,
        danger,
        defaultToNo: danger,
        input: JSON.stringify(input, null, 2),
        reason,
      })
    })
  }

  private requestQuestion(questions: Question[]): Promise<Record<string, string>> {
    const id = `q-${randomUUID().slice(0, 8)}`
    return new Promise((resolve) => {
      this.pendingQuestions.set(id, resolve)
      this.emit({ t: 'ask_question', id, questions })
    })
  }

  private listBgTasks(): BgTask[] {
    return [...this.bgTasks.values()].map((x) => x.task)
  }

  async shell(command: string): Promise<void> {
    const res = await runShell(command, this.cwd)
    this.emit({ t: 'shell_result', command, code: res.code, output: res.output })
    this.messages.push({
      role: 'user',
      content: [{ type: 'text', text: `[shell] $ ${command}\nexit ${res.code}\n${res.output}` }],
    })
  }

  async interrupt(): Promise<void> {
    this.abort?.abort()
  }

  close(): void {
    this.closed = true
    this.abort?.abort()
    this.initiative.stop()
    for (const [, p] of this.pendingPerms) p.resolve({ allow: false, message: 'Session closed' })
    this.pendingPerms.clear()
    for (const [, q] of this.pendingQuestions) q({})
    this.pendingQuestions.clear()
    for (const [, bg] of this.bgTasks) void bg.stop()
    this.bgTasks.clear()
    if (this.ownsMcpHub) void this.mcpHub.closeAll()
    this.emit({ t: 'ended', reason: 'closed' })
  }

  async setMode(mode: PermissionModeName): Promise<void> {
    this.permissions.setMode(mode)
    this.emit({ t: 'notice', kind: 'info', text: `Permission mode: ${mode}` })
  }

  async setModel(model: string): Promise<void> {
    if (this.mode === 'casual') this.settings.harness.casual.model = model
    else this.settings.harness.work.model = model
    this.emitStats()
  }

  async setChatMode(mode: ChatMode, compact = false): Promise<void> {
    if (mode === this.mode) {
      this.emit({ t: 'chat_mode', mode })
      return
    }
    if (mode === 'casual' && this.running) {
      this.emit({ t: 'chat_mode', mode: this.mode })
      return
    }
    const from = this.mode
    this.mode = mode
    await this.writer.append({
      type: 'mode_switch',
      uuid: randomUUID(),
      ts: Date.now(),
      from,
      to: mode,
      ...(compact ? { compacted: true } : {}),
    })
    this.emit({ t: 'chat_mode', mode })
    if (mode === 'work' && compact && this.messages.length >= 6) {
      await this.runManualCompact('Back to work after casual chat. Preserve all key personal and work details mentioned.')
    }
  }

  typing(client: string, on: boolean): void {
    if (on) this.typists.add(client)
    else this.typists.delete(client)
  }

  answerPermission(id: string, decision: 'allow' | 'always' | 'deny' | 'feedback', message?: string): void {
    const pending = this.pendingPerms.get(id)
    if (!pending) return
    this.pendingPerms.delete(id)
    if (decision === 'always') {
      this.permissions.allowForSession(pending.toolName)
      pending.resolve({ allow: true })
    } else if (decision === 'allow') {
      pending.resolve({ allow: true })
    } else {
      pending.resolve({ allow: false, message: message || 'Permission denied by user.' })
    }
  }

  answerQuestion(id: string, answers: Record<string, string>): void {
    const pending = this.pendingQuestions.get(id)
    if (!pending) return
    this.pendingQuestions.delete(id)
    pending(answers)
  }

  answerElicit(_id: string, _action: 'accept' | 'decline' | 'cancel', _content?: Record<string, unknown>): void {
    // Elicitations handled cleanly when MCP servers request them
  }

  answerPlan(_id: string, decision: 'auto' | 'manual' | 'keep', message?: string): void {
    if (decision === 'auto') void this.setMode('acceptEdits')
    else if (decision === 'manual') void this.setMode('default')
    if (message?.trim()) this.say(message.trim())
  }

  appendContext(text: string): void {
    if (!text.trim()) return
    this.messages.push({ role: 'user', content: [{ type: 'text', text }] })
  }

  permit: CanUseTool = async (name, input) => {
    const d = this.permissions.evaluate(name, input, false)
    if (d.behavior === 'allow') return { behavior: 'allow', updatedInput: input }
    if (d.behavior === 'deny') return { behavior: 'deny', message: d.message }
    const v = await this.requestPermission(name, input, d.reason)
    return v.allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: v.message || 'Denied' }
  }

  async control(op: CtlOp, args: unknown[]): Promise<unknown> {
    switch (op) {
      case 'mcpServerStatus':
        return this.mcpHub.statusList()
      case 'reconnectMcpServer':
        return this.mcpHub.reconnect(String(args[0] ?? ''))
      case 'toggleMcpServer':
        return this.mcpHub.toggle(String(args[0] ?? ''), Boolean(args[1]))
      case 'readMcpResource':
        return this.mcpHub.readResource(String(args[0] ?? ''), String(args[1] ?? ''))
      case 'supportedCommands':
        return catalogToCommands(this.catalog)
      case 'supportedAgents':
        return this.catalog.agents.map((a) => ({ name: a.name, description: a.description }))
      case 'supportedModels':
        return listModelChoices()
      case 'reloadSkills':
      case 'reloadPlugins':
        this.catalog = await discoverCapabilities(this.cwd, this.opts.mods)
        this.registerTools()
        this.emit({ t: 'commands', commands: catalogToCommands(this.catalog) })
        return { ok: true }
      case 'accountInfo': {
        const t = this.activePolicy().resolveTarget(this.settings)
        return { email: `${t.provider} (${t.model})`, subscriptionType: 'waifufy-harness' }
      }
      case 'initializationResult': {
        const t = this.activePolicy().resolveTarget(this.settings)
        return { model: t.model, engine: 'waifufy', commands: catalogToCommands(this.catalog), models: listModelChoices() }
      }
      case 'usage':
        return {
          costUsd: this.totalCostUsd,
          turns: this.turnCount,
          inputTokens: this.totalUsage.inputTokens,
          outputTokens: this.totalUsage.outputTokens,
          cacheReadTokens: this.totalUsage.cacheReadTokens,
        }
      case 'getContextUsage': {
        const ctx = this.estimateContextBreakdown()
        const freeTokens = Math.max(0, ctx.max - ctx.used - ctx.reserveTokens)
        const mcpStatuses = this.mcpHub?.statusList() ?? []
        const mcpTools = mcpStatuses.flatMap((m) =>
          m.tools.map((t) => ({ name: t.name, serverName: m.name, tokens: Math.max(20, Math.ceil(JSON.stringify(t).length / 4)), isLoaded: m.status === 'connected' })),
        )
        return {
          model: ctx.target.model,
          categories: [
            { id: 'system_prompt', name: 'System prompt', tokens: ctx.systemTokens, color: '#7a88a8', kind: 'used' as const },
            { id: 'system_tools', name: 'System tools', tokens: ctx.systemToolsTokens, color: '#9c7ce8', kind: 'used' as const },
            { id: 'skills', name: 'Skills', tokens: ctx.skillsTokens, color: '#c48de8', kind: 'used' as const },
            { id: 'mcp_tools', name: 'MCP tools', tokens: ctx.mcpToolsTokens, color: '#4ea1e8', kind: 'used' as const },
            { id: 'memory_files', name: 'Memory files', tokens: ctx.memoryTokens, color: '#d8a642', kind: 'used' as const },
            { id: 'messages', name: 'Messages', tokens: ctx.messagesTokens, color: '#e57ca0', kind: 'used' as const },
            { id: 'autocompact_buffer', name: 'Autocompact buffer', tokens: ctx.reserveTokens, color: '#3b4256', kind: 'buffer' as const },
            { id: 'free_space', name: 'Free space', tokens: freeTokens, color: '#2b3040', kind: 'free' as const },
          ],
          totalTokens: ctx.used,
          maxTokens: ctx.max,
          rawMaxTokens: ctx.max,
          percentage: ctx.max > 0 ? Math.min(100, Math.round((ctx.used / ctx.max) * 100)) : 0,
          gridRows: [],
          isAutoCompactEnabled: true,
          memoryFiles: this.catalog.instructions.map((i) => ({
            path: i.path,
            type: /MEMORY\.md$/i.test(i.path) ? 'auto' : 'instruction',
            tokens: Math.max(1, Math.ceil(i.content.length / 4)),
          })),
          mcpTools,
          agents: this.catalog.agents.map((a) => ({
            agentType: a.name,
            source: a.source,
            tokens: Math.max(1, Math.ceil((a.description.length + (a.prompt?.length ?? 0)) / 4)),
          })),
          skills: {
            totalSkills: this.catalog.skills.length,
            includedSkills: Math.min(60, this.catalog.skills.length),
            tokens: ctx.skillsTokens,
            skillFrontmatter: this.catalog.skills.slice(0, 60).map((s) => ({
              name: s.name,
              source: s.source,
              tokens: Math.max(1, Math.ceil((s.name.length + s.description.length + 8) / 4)),
            })),
          },
        }
      }
      case 'updateSettings': {
        const patch = (args[0] ?? {}) as Record<string, unknown>
        if (typeof patch.effortLevel === 'string') this.settings.harness.work.reasoningEffort = patch.effortLevel
        if (typeof patch.fastMode === 'boolean') this.settings.harness.work.fastMode = patch.fastMode
        return { ok: true }
      }
      case 'rewindPoints':
        return rewindPoints(this.sid)
      case 'rewindFiles':
        return rewindFiles(this.sid, String(args[0] ?? ''), { dryRun: Boolean((args[1] as { dryRun?: boolean })?.dryRun) })
      case 'backgroundTasks':
        return this.listBgTasks()
      case 'stopTask': {
        const id = String(args[0] ?? '')
        const slot = this.bgTasks.get(id)
        if (slot) {
          await slot.stop()
          slot.task = { ...slot.task, status: 'killed' }
          this.emit({ t: 'bg_tasks', tasks: this.listBgTasks() })
        }
        return { ok: true }
      }
      case 'settingsFiles':
        return settingsFiles(this.cwd)
      case 'editSettings':
        return editSettings(args[0] as 'user' | 'project' | 'local', this.cwd, args[1] as never)
      case 'readText':
        return readText(String(args[0] ?? ''), this.cwd)
      case 'createText':
        return createText(String(args[0] ?? ''), this.cwd, String(args[1] ?? ''))
      case 'gitDiff':
        return gitDiff(this.cwd)
      case 'cli': {
        const line = String(args[0] ?? '').trim()
        if (line.startsWith('/compact')) {
          await this.runManualCompact(line.slice('/compact'.length).trim())
          return 'Compacted conversation.'
        }
        if (line.startsWith('/model')) {
          const next = line.slice('/model'.length).trim()
          if (!next) return `Current model: ${this.activePolicy().resolveTarget(this.settings).model}`
          const prof = getModelProfile(next)
          if (this.mode === 'casual') {
            this.settings.harness.casual.model = next
            if (prof.provider && prof.id !== 'unknown') this.settings.harness.casual.provider = prof.provider
          } else {
            this.settings.harness.work.model = next
            if (prof.provider && prof.id !== 'unknown') this.settings.harness.work.provider = prof.provider
          }
          this.emitStats()
          return `Switched ${this.mode} model to ${next}.`
        }
        if (line.startsWith('/effort')) {
          const arg = line.slice('/effort'.length).trim().toLowerCase()
          const cur = (this.mode === 'casual' ? this.settings.harness.casual.reasoningEffort : this.settings.harness.work.reasoningEffort) || 'medium'
          if (!arg || arg === 'current') return `Current effort level: ${cur}`
          if (this.mode === 'casual') this.settings.harness.casual.reasoningEffort = arg
          else this.settings.harness.work.reasoningEffort = arg
          return `Set reasoning effort to ${arg}.`
        }
        if (line.startsWith('/fast')) {
          const arg = line.slice('/fast'.length).trim().toLowerCase()
          const next = arg === 'on' ? true : arg === 'off' ? false : !this.settings.harness.work.fastMode
          this.settings.harness.work.fastMode = next
          return `Fast mode ${next ? 'enabled' : 'disabled'}.`
        }
        return `Handled natively on Waifufy Harness: ${line}`
      }
      default:
        return { ok: true }
    }
  }
}

export function createWaifufySession(opts: WaifufySessionOptions): SessionApi {
  return new WaifufySession(opts)
}
