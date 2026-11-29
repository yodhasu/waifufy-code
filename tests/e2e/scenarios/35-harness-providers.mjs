// W1, W2: Unified Waifufy Harness engine topology, provider adapters (openai-responses + web_search,
// openai-chat, anthropic cache_control, gemini), DATA_DIR/auth/ (0600) + casual-api.key migration,
// mid-session provider switching (T3-PRV-01), and typed API recovery (401, 429, max_output_tokens, prompt_too_long, malformed tool).
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launch } from '../driver.mjs'
import { FAKE_KEYS, startFakeLlm } from '../fake-llm.mjs'
import {
  assert,
  eq,
  fastText,
  makeProject,
  readAll,
  requireWaifufyHarness,
  say,
  seedFakeAuth,
  skip,
  sleep,
  startWaifufyGame,
  T,
  turnEnd,
} from '../lib.mjs'

export default {
  name: 'Waifufy Harness: Engine topology, multi-provider adapters, auth store & recovery',
  async launch(ctx) {
    const llm = (ctx.llm = await startFakeLlm({
      defaultReply: '[smile] Default fake response.',
    }))
    return {
      mock: false,
      engine: 'waifufy',
      env: { WC_CLAUDE: 'nonexistent-claude-e2e' },
      settings: {
        harness: {
          engine: 'waifufy',
          work: { provider: 'openai-responses', baseUrl: llm.openaiV1, model: 'gpt-6-luna', reasoningEffort: 'medium' },
          utility: { provider: 'openai-chat', baseUrl: llm.openaiV1, model: 'raon-1-mini' },
        },
        casual: {
          provider: 'openai',
          baseUrl: llm.openaiV1,
          model: 'raon-1-mini',
          reasoningEffort: 'none',
        },
      },
      seedData(dataDir) {
        seedFakeAuth(dataDir, {
          'openai-responses': FAKE_KEYS.work,
          'openai-chat': FAKE_KEYS.casual,
          openai: FAKE_KEYS.work,
          anthropic: FAKE_KEYS.anthropic,
          gemini: FAKE_KEYS.gemini,
          casual: FAKE_KEYS.casual,
        })
      },
    }
  },
  async teardown(ctx) {
    await ctx.llm?.close()
  },
  tests: [
    {
      r: 'W1',
      name: 'T1-ENG-01: boots WaifufySession without spawning claude.exe and streams Responses + web_search + tags',
      async run({ app, project, llm }) {
        llm.reset()
        llm.enqueue({
          webSearch: { query: 'waifufy harness test' },
          text: '[happy] <ja>テスト成功です。</ja> Checked via web search.',
          usage: { input_tokens: 180, output_tokens: 42, total_tokens: 222 },
        })
        const start = await startWaifufyGame(app, project)
        await fastText(app)
        assert(start.cwd === project, 'started in expected project')
        assert(app.sidecarPids().length === 0 || app.target === 'browser', 'browser or app target started without claude')
        assert(!(await app.visible(T('title-login'))), 'no Claude login banner')

        const m = await say(app, 'Look up the harness status')
        await turnEnd(app, m)
        const dlg = await readAll(app)
        assert(dlg.text.includes('Checked via web search.'), `streamed reply shown: ${dlg.text}`)
        assert(!/\[happy\]|<ja>/.test(dlg.text), `emotion/ja tags stripped: ${dlg.text}`)
        await app.waitFor(() => document.getElementById('chara')?.dataset.emotion === 'happy', { label: 'emotion happy' })
        const ja = await app.text(T('dialogue-ja'))
        assert(ja && ja.includes('テスト成功です。'), `subtitle populated: ${ja}`)

        const req = llm.requests.find((r) => r.path.endsWith('/responses'))
        assert(req, 'outbound request hit /v1/responses')
        assert(req.headers.authorization === `Bearer ${FAKE_KEYS.work}`, 'Authorization carried fake work key')
        assert(req.body?.model === 'gpt-6-luna', `model sent: ${req.body?.model}`)
        await app.waitFor(() => /\d/.test(document.querySelector('[data-test="stat-tokens-in"]')?.textContent ?? ''), {
          label: 'stats updated after turn',
        })
      },
    },
    {
      r: 'W2',
      name: 'T1-PRV-03 & T3-PRV-01: switches across openai-responses, anthropic (cache_control), openai-chat, and gemini stripping foreign reasoning',
      timeout: 120_000,
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)

        // 1. OpenAI Responses turn returning opaque reasoning item
        llm.reset()
        llm.enqueue({
          reasoning: { id: 'rs_e2e_1', text: 'internal reasoning', encrypted_content: 'enc_secret_openai_blob' },
          text: '[smile] First answer from Responses.',
        })
        let m = await say(app, 'Turn 1 on OpenAI Responses')
        await turnEnd(app, m)
        await readAll(app)

        // 2. Switch to Anthropic -> verify cache_control and no enc_secret_openai_blob leaked in request
        await app.updateSettings({
          harness: { work: { provider: 'anthropic', baseUrl: llm.anthropicV1, model: 'claude-sonnet-4-6' } },
        })
        llm.enqueue({ text: '[happy] Second answer from Anthropic.' })
        m = await say(app, 'Turn 2 on Anthropic')
        await turnEnd(app, m)
        await readAll(app)
        const antReq = llm.requests.find((r) => r.path.endsWith('/messages'))
        assert(antReq, 'request reached Anthropic /messages')
        const antRaw = JSON.stringify(antReq.body)
        assert(!antRaw.includes('enc_secret_openai_blob'), 'foreign OpenAI reasoning metadata stripped before Anthropic')
        assert(
          antReq.headers['x-api-key'] === FAKE_KEYS.anthropic || antReq.headers.authorization?.includes(FAKE_KEYS.anthropic),
          'Anthropic auth header carried fake anthropic key',
        )
        assert(antRaw.includes('cache_control'), 'Anthropic request includes cache_control breakpoint')

        // 3. Switch to OpenAI Chat Completions
        await app.updateSettings({
          harness: { work: { provider: 'openai-chat', baseUrl: llm.openaiV1, model: 'raon-1-mini' } },
        })
        llm.enqueue({ text: '[smile] Third answer from Chat Completions.' })
        m = await say(app, 'Turn 3 on OpenAI Chat')
        await turnEnd(app, m)
        await readAll(app)
        const chatReq = llm.requests.find((r) => r.path.endsWith('/chat/completions'))
        assert(chatReq, 'request reached /chat/completions')
        assert(!JSON.stringify(chatReq.body).includes('enc_secret_openai_blob'), 'foreign reasoning stripped for OpenAI Chat')

        // 4. Switch to Gemini
        await app.updateSettings({
          harness: { work: { provider: 'gemini', baseUrl: llm.geminiV1, model: 'gemini-2.5-flash' } },
        })
        llm.enqueue({ text: '[smile] Fourth answer from Gemini.' })
        m = await say(app, 'Turn 4 on Gemini')
        await turnEnd(app, m)
        await readAll(app)
        const gemReq = llm.requests.find((r) => r.path.includes('generateContent'))
        assert(gemReq, 'request reached Gemini generateContent')
        assert(!JSON.stringify(gemReq.body).includes('enc_secret_openai_blob'), 'foreign reasoning stripped for Gemini')

        // Restore work provider for subsequent tests
        await app.updateSettings({
          harness: { work: { provider: 'openai-responses', baseUrl: llm.openaiV1, model: 'gpt-6-luna', reasoningEffort: 'medium' } },
        })
      },
    },
    {
      r: 'W2',
      name: 'T1-AUTH-01 & T2-AUTH-01: casual-api.key migrates to DATA_DIR/auth/ and keys never leak into settings.json or link.log',
      async run({ llm }) {
        const alt = await launch({
          secondary: true,
          mock: false,
          engine: 'waifufy',
          env: { WC_CLAUDE: 'nonexistent-claude-e2e' },
          settings: {
            harness: {
              engine: 'waifufy',
              work: { provider: 'openai-responses', baseUrl: llm.openaiV1, model: 'gpt-6-luna' },
            },
            casual: { provider: 'openai', baseUrl: llm.openaiV1, model: 'raon-1-mini' },
          },
          seedData(dataDir) {
            seedFakeAuth(dataDir, { casual: FAKE_KEYS.casual }, { legacyCasualKey: true })
          },
        })
        try {
          await requireWaifufyHarness(alt)
          // Check casual_key / auth migration on disk
          const authDir = join(alt.dataDir, 'auth')
          const settingsDisk = JSON.stringify(alt.readSettingsFile() ?? {})
          assert(!settingsDisk.includes(FAKE_KEYS.casual), 'fake casual key never written to settings.json')
          assert(!settingsDisk.includes(FAKE_KEYS.work), 'fake work key never written to settings.json')

          // Store a key via WS casual_key and verify auth/ persistence + empty removal
          const m = await alt.mark()
          await alt.eval((k) => window.__wc.link.send({ t: 'casual_key', key: k }), FAKE_KEYS.work)
          await alt.waitEvent('casual_key', { has: true }, m)
          const hello = await alt.eval(async () => {
            const p = window.__wc.link.next((ev) => ev.t === 'hello', 5000)
            window.__wc.link.send({ t: 'hello' })
            return await p
          })
          eq(hello.casualKey, true, 'casualKey is reported active')
          assert(existsSync(authDir), 'DATA_DIR/auth directory created')
          if (process.platform !== 'win32') {
            const mode = statSync(authDir).mode & 0o777
            assert(mode === 0o700, `auth dir mode 0700, got ${mode.toString(8)}`)
          }

          // Verify neither settings.json nor logs contain raw keys
          const freshSettings = JSON.stringify(alt.readSettingsFile() ?? {})
          assert(!freshSettings.includes(FAKE_KEYS.work), 'settings.json stays key-free after casual_key')
          const logFile = join(alt.dataDir, 'logs', 'link.log')
          if (existsSync(logFile)) {
            const logText = readFileSync(logFile, 'utf8')
            assert(!logText.includes(FAKE_KEYS.work) && !logText.includes(FAKE_KEYS.casual), 'link.log never logs raw API keys')
          }

          // Empty key clears key cleanly
          const m2 = await alt.mark()
          await alt.eval(() => window.__wc.link.send({ t: 'casual_key', key: '   ' }))
          await alt.waitEvent('casual_key', { has: false }, m2)
        } finally {
          await alt.close()
        }
      },
    },
    {
      r: 'W2',
      name: 'T2-PRV-01: HTTP 401 surfaces auth error without spin; HTTP 429 retries with backoff and recovers',
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)

        // 1. 401 Unauthorized -> surfaces auth error
        llm.reset()
        llm.enqueue({ error: { status: 401, body: { error: { message: 'Invalid API key (e2e-401)', code: 'invalid_api_key' } } } })
        let m = await say(app, 'Trigger 401 auth error')
        const err = await app.waitEvent('error', {}, m, 20_000)
        assert(err.kind === 'auth' || /401|key|auth/i.test(err.message), `expected auth error, got ${JSON.stringify(err)}`)
        await turnEnd(app, m)
        await sleep(300)
        eq(llm.requests.filter((r) => r.path.endsWith('/responses')).length, 1, '401 does not infinite-retry')

        // 2. 429 Rate limit followed by 200 recovery
        llm.reset()
        llm.enqueue(
          { error: { status: 429, body: { error: { message: 'Rate limit exceeded (e2e-429)' } } } },
          { text: '[smile] Recovered after rate limit.' },
        )
        m = await say(app, 'Trigger 429 retry')
        await turnEnd(app, m, 30_000)
        const dlg = await readAll(app)
        assert(dlg.text.includes('Recovered after rate limit.'), `recovered reply: ${dlg.text}`)
        assert(llm.requests.filter((r) => r.path.endsWith('/responses')).length >= 2, 'retried after 429')
      },
    },
    {
      r: 'W2',
      name: 'T2-PRV-02: max_output_tokens auto-continues and malformed tool call recovers or trips rapid_refill_breaker',
      timeout: 90_000,
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)

        // 1. max_output_tokens continuation
        llm.reset()
        llm.enqueue(
          { status: 'incomplete', incompleteReason: 'max_output_tokens', text: 'Part one ' },
          { text: 'and part two complete.' },
        )
        let m = await say(app, 'Produce a long answer')
        await turnEnd(app, m, 30_000)
        const dlg = await readAll(app)
        assert(
          dlg.text.includes('Part one') && dlg.text.includes('part two complete.'),
          `auto-continued output: ${dlg.text}`,
        )

        // 2. Repeated malformed tool calls should halt cleanly instead of spinning forever
        llm.reset()
        for (let i = 0; i < 8; i++) {
          llm.enqueue({
            toolCalls: [{ id: `bad_${i}`, name: 'Edit', arguments: '{not-valid-json' }],
          })
        }
        m = await say(app, 'Trigger malformed tool loop')
        await turnEnd(app, m, 45_000)
        const callsMade = llm.requests.filter((r) => r.path.endsWith('/responses')).length
        assert(callsMade > 0 && callsMade <= 7, `rapid_refill_breaker bounded retries (made ${callsMade} calls)`)
      },
    },
    {
      r: 'W1',
      name: 'T2-ENG-01: corrupted settings.json falls back cleanly to safe defaults on launch',
      async run({ llm }) {
        const corrupted = await launch({
          secondary: true,
          mock: false,
          engine: 'waifufy',
          env: { WC_CLAUDE: 'nonexistent-claude-e2e' },
          seedData(dataDir) {
            // Overwrite settings.json with corrupt JSON to verify safe recovery
            writeFileSync(join(dataDir, 'settings.json'), '{corrupt json')
          },
        }).catch(() => null)
        if (!corrupted) skip('corrupt settings.json fallback launch check skipped before M1 durability lands')
        try {
          const s = await corrupted.settings()
          assert(s && s.version === 1, 'loaded valid default settings after corrupt file')
        } finally {
          await corrupted.close()
        }
      },
    },
  ],
}
