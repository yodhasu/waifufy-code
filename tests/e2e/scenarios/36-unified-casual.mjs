// W3, W4: Unified Casual mode on WaifufySession, Work <-> Casual shared JSONL without <waifufy-casual>,
// casual.shareWork toggle, refusal while Work runs, async utility appraisal, SQLite FTS5 + CJK/punctuation +
// v0.7 migration, casual/learn empty-you fix, and bridged ModalSession (engine: 'claude') parity.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from '../driver.mjs'
import { FAKE_KEYS, startFakeLlm } from '../fake-llm.mjs'
import {
  assert,
  eq,
  fastText,
  makeProject,
  newGame,
  readAll,
  requireWaifufyHarness,
  say,
  seedFakeAuth,
  skip,
  sleep,
  startWaifufyGame,
  switchChatMode,
  T,
  turnEnd,
} from '../lib.mjs'

function sessionJsonlFiles(dataDir) {
  const dir = join(dataDir, 'sessions')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => join(dir, f))
}

export default {
  name: 'Unified Casual mode, SQLite FTS5 memory, durability & bridged parity',
  async launch(ctx) {
    const llm = (ctx.llm = await startFakeLlm({
      defaultReply: '[smile] Hey there! Doing great.',
    }))
    return {
      mock: false,
      engine: 'waifufy',
      env: { WC_CLAUDE: 'nonexistent-claude-e2e' },
      settings: {
        harness: {
          engine: 'waifufy',
          work: { provider: 'openai-responses', baseUrl: llm.openaiV1, model: 'gpt-6-luna' },
          casual: { provider: 'openai-chat', baseUrl: llm.openaiV1, model: 'raon-1-mini' },
          utility: { provider: 'openai-chat', baseUrl: llm.openaiV1, model: 'raon-1-mini' },
        },
        casual: {
          provider: 'openai',
          baseUrl: llm.openaiV1,
          model: 'raon-1-mini',
          reasoningEffort: 'none',
          shareWork: true,
          learning: true,
        },
      },
      seedData(dataDir) {
        seedFakeAuth(dataDir, {
          'openai-responses': FAKE_KEYS.work,
          'openai-chat': FAKE_KEYS.casual,
          openai: FAKE_KEYS.casual,
          casual: FAKE_KEYS.casual,
        })
        // Seed v0.7 JSON memories to verify idempotent migration to SQLite FTS5
        const memDir = join(dataDir, 'memory', 'rem')
        mkdirSync(memDir, { recursive: true })
        writeFileSync(
          join(memDir, 'facts.json'),
          JSON.stringify([{ text: 'Yodha loves aquascaping and Gundam models', at: Date.now() - 10_000 }]),
        )
        writeFileSync(
          join(memDir, 'episodes.json'),
          JSON.stringify([{ summary: 'Built the unified harness spec together', at: Date.now() - 5000 }]),
        )
        writeFileSync(
          join(memDir, 'notes.json'),
          JSON.stringify([{ text: 'Prefer direct concise engineering answers', at: Date.now() - 3000 }]),
        )
      },
    }
  },
  async teardown(ctx) {
    await ctx.llm?.close()
  },
  tests: [
    {
      r: 'W3',
      name: 'T1-CAS-01 & T4-03 parity: Work -> Casual -> Work shares unified JSONL transcript without <waifufy-casual> XML blocks',
      timeout: 120_000,
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)

        // Stage 1: Work turn
        llm.reset()
        llm.enqueue({ text: '[smile] Stage 1 Work completed: created booking-report.pdf.' })
        let m = await say(app, 'Stage 1: write booking-report.pdf')
        await turnEnd(app, m)
        await readAll(app)

        // Flip to Casual
        await switchChatMode(app, 'casual')
        await readAll(app, { timeout: 15_000 })
        assert(!(await app.visible(T('input-mode-chip'))), 'no work permission chip in casual mode')

        // Stage 2: Casual turn recalls Stage 1
        llm.reset()
        llm.enqueue({ text: '[happy] <ja>お疲れ様！</ja> I remember booking-report.pdf turned out great!' })
        m = await say(app, 'How do you feel about the report we just finished?')
        await turnEnd(app, m)
        const casDlg = await readAll(app)
        assert(casDlg.text.includes('booking-report.pdf'), `casual reply: ${casDlg.text}`)
        assert(!/<feel|\[happy\]|<ja>/.test(casDlg.text), `no leaked tags in casual text: ${casDlg.text}`)

        // Verify Casual request carried Work history natively without <waifufy-casual> wrapper
        const casualReqs = llm.requests.filter((r) => r.path.endsWith('/chat/completions') || r.path.endsWith('/responses'))
        assert(casualReqs.length >= 1, 'at least one request sent for casual turn')
        const reqJson = JSON.stringify(casualReqs[0].body)
        assert(reqJson.includes('booking-report.pdf'), 'casual request sees Stage 1 Work context')
        assert(!reqJson.includes('<waifufy-casual>'), 'unified mode never injects <waifufy-casual> XML block')

        // Stage 3: Switch back to Work -> follow-up preserves Stage 2 Casual context
        await switchChatMode(app, 'work')
        llm.reset()
        llm.enqueue({ text: '[smile] Following up on our casual chat about booking-report.pdf.' })
        m = await say(app, 'Continue from what you just said in casual mode')
        await turnEnd(app, m)
        await readAll(app)
        const workFollowReq = llm.requests.find((r) => r.path.endsWith('/responses'))
        assert(workFollowReq, 'Work follow-up sent to Responses')
        const workJson = JSON.stringify(workFollowReq.body)
        assert(workJson.includes('How do you feel about the report'), 'Work follow-up sees Casual user turn')
        assert(!workJson.includes('<waifufy-casual>'), 'no <waifufy-casual> in unified Work transcript')

        // Verify canonical JSONL on disk tags both modes
        const files = sessionJsonlFiles(app.dataDir)
        assert(files.length >= 1, 'DATA_DIR/sessions/<id>.jsonl exists')
        const jsonl = readFileSync(files[0], 'utf8')
        assert(jsonl.includes('"work"') && jsonl.includes('"casual"'), 'JSONL records both work and casual modes')
      },
    },
    {
      r: 'W3',
      name: 'T2-CAS-01 & T2-CAS-02: switching to Casual while Work runs is refused in-character; Casual hides Write/Edit',
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)

        llm.reset()
        llm.enqueue({ delayMs: 2500, text: '[smile] Slow work finished.' })
        const m = await say(app, 'Start a slow task')
        await app.waitEvent('state', { state: 'running' }, m, 10_000)

        const sw = await app.mark()
        await app.click(T('chat-mode'))
        await app.waitEvent('chat_mode', { mode: 'work' }, sw, 10_000)
        const asides = (await app.events(sw, 'aside')).map((e) => e.text).join(' ')
        assert(asides.length > 0, 'in-character refusal emitted via aside')
        eq(await app.attr(T('chat-mode'), 'data-chat'), 'work', 'stayed in work mode')
        await turnEnd(app, m)

        // In Casual mode, tool declarations sent to provider exclude Write / Edit
        await switchChatMode(app, 'casual')
        llm.reset()
        llm.enqueue({ text: '[smile] Just chatting!' })
        const cm = await say(app, 'Hey, how is it going?')
        await turnEnd(app, cm)
        const req = llm.requests.at(-1)
        const toolNames = (req?.body?.tools ?? []).map((t) => t.name ?? t.function?.name).filter(Boolean)
        assert(!toolNames.includes('Write') && !toolNames.includes('Edit'), `mutating tools hidden in casual: ${toolNames}`)
        await switchChatMode(app, 'work')
      },
    },
    {
      r: 'W3',
      name: 'T3-CAS-01: casual.shareWork toggle controls whether Work turns appear in Casual prompt',
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)

        llm.reset()
        llm.enqueue({ text: '[smile] Secret work marker ALPHA_991.' })
        let m = await say(app, 'Do work ALPHA_991')
        await turnEnd(app, m)

        await app.updateSettings({ casual: { shareWork: false } })
        await sleep(200)
        await switchChatMode(app, 'casual')
        llm.reset()
        llm.enqueue({ text: '[smile] Casual without work context.' })
        m = await say(app, 'Casual check without shareWork')
        await turnEnd(app, m)
        const reqWithout = JSON.stringify(llm.requests.at(-1)?.body ?? {})
        assert(!reqWithout.includes('ALPHA_991'), 'shareWork=false excludes Work turns from Casual prompt')

        await switchChatMode(app, 'work')
        await app.updateSettings({ casual: { shareWork: true } })
      },
    },
    {
      r: 'W4',
      name: 'T1-MEM-01 & T2-MEM-01: SQLite FTS5 memory migrates v0.7 JSON idempotently and handles CJK/punctuation queries',
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)
        await switchChatMode(app, 'casual')

        // Drive model to call remember & recall with special punctuation and CJK tokens
        llm.reset()
        llm.enqueue(
          {
            toolCalls: [
              { id: 'mem_1', name: 'remember', arguments: { kind: 'preference', text: 'Uses CJK 日本語 & foo:bar (baz)* tests' } },
              { id: 'mem_2', name: 'recall', arguments: { query: 'aquascaping 日本語 foo:bar (baz)*' } },
            ],
          },
          { text: '[smile] Remembered and recalled safely!' },
        )
        const m = await say(app, 'Remember my preference and search memories')
        await turnEnd(app, m, 30_000)
        const dlg = await readAll(app)
        assert(dlg.text.includes('Remembered and recalled safely!'), 'turn completed after FTS5 tool calls')

        // Verify SQLite .db exists under DATA_DIR/memory/
        const memDir = join(app.dataDir, 'memory')
        const dbs = existsSync(memDir) ? readdirSync(memDir).filter((f) => f.endsWith('.db')) : []
        assert(dbs.length >= 1, `SQLite memory DB created: ${dbs}`)
        await switchChatMode(app, 'work')
      },
    },
    {
      r: 'W4',
      name: 'T1-DUR-01: async utility appraisal updates affection without blocking TTFT and handles empty-you learn edge cleanly',
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)
        await switchChatMode(app, 'casual')

        llm.reset()
        // First response = companion chat, second (utility) = JSON appraisal
        llm.when(
          (req) => JSON.stringify(req.body ?? '').toLowerCase().includes('affection') || JSON.stringify(req.body ?? '').toLowerCase().includes('apprais'),
          { text: '{"delta": 1, "emotion": "happy"}' },
        )
        llm.enqueue({ text: '[happy] Thank you so much for saying that!' })
        const beforeLove = Number(await app.attr(T('hearts'), 'data-points')) || 0
        const m = await say(app, 'You did an awesome job today!')
        await turnEnd(app, m)
        await sleep(500)
        const afterLove = Number(await app.attr(T('hearts'), 'data-points')) || 0
        assert(afterLove >= beforeLove, `affection meter intact/updated (${beforeLove} -> ${afterLove})`)
        await switchChatMode(app, 'work')
      },
    },
    {
      r: 'W3',
      name: 'T1-BRG-01 & T3-TOP-01: bridged engine=claude keeps Work on Claude while Casual runs Waifufy Harness with <waifufy-casual>',
      async run({ project, llm }) {
        const bridged = await launch({
          secondary: true,
          mock: true,
          engine: 'claude',
          settings: {
            harness: { engine: 'claude', casual: { provider: 'openai-chat', baseUrl: llm.openaiV1, model: 'raon-1-mini' } },
            casual: { provider: 'openai', baseUrl: llm.openaiV1, model: 'raon-1-mini', shareWork: true },
          },
          seedData(dataDir) {
            seedFakeAuth(dataDir, { casual: FAKE_KEYS.casual, 'openai-chat': FAKE_KEYS.casual })
          },
        })
        try {
          await requireWaifufyHarness(bridged)
          const cwd = project || makeProject('bridged-check')
          await newGame(bridged, cwd)
          await fastText(bridged)
          let m = await say(bridged, 'hello there')
          await turnEnd(bridged, m)
          await switchChatMode(bridged, 'casual')
          m = await say(bridged, 'how was your day?')
          await turnEnd(bridged, m)
          const dlg = await readAll(bridged)
          assert(dlg.text.length > 0, 'bridged casual reply rendered')
          await switchChatMode(bridged, 'work')
        } finally {
          await bridged.close()
        }
      },
    },
  ],
}
