// W3, W11: casual chat on the Claude engine answers with the harness's casual model and the left panel shows its
// numbers; Settings' Detect models lists the provider's models; switching the engine mid-session shows the
// switching card and resumes the same session on the harness.
import { launch } from '../driver.mjs'
import { FAKE_KEYS, startFakeLlm } from '../fake-llm.mjs'
import { assert, eq, fastText, newGame, say, seedFakeAuth, switchChatMode, T, turnEnd, waitScreen } from '../lib.mjs'

const panelText = (app, id) => app.text(T(`stat-${id}`))

export default {
  name: 'Engine switch, casual panel stats and Detect models',
  async launch(ctx) {
    const llm = (ctx.llm = await startFakeLlm({ defaultReply: '[smile] Doing great, thanks.' }))
    return {
      mock: true,
      // Work runs on the mock Claude session; casual and the harness talk to the fake provider for real.
      env: { WC_REAL_CASUAL: '1', WC_REAL_HARNESS: '1', WC_CLAUDE: 'nonexistent-claude-e2e' },
      settings: {
        harness: {
          engine: 'claude',
          work: { provider: 'openai-chat', baseUrl: llm.openaiV1, model: 'gpt-6-luna' },
          casual: { provider: 'openai-chat', baseUrl: llm.openaiV1, model: 'raon-1-mini' },
        },
      },
      seedData(dataDir) {
        seedFakeAuth(dataDir, { work: FAKE_KEYS.work, casual: FAKE_KEYS.casual, 'openai-chat': FAKE_KEYS.casual })
      },
    }
  },
  async teardown(ctx) {
    await ctx.llm?.close()
  },
  tests: [
    {
      r: 'W3',
      name: 'casual on the Claude engine: harness casual model answers, the panel shows its model, tokens and Casual badge',
      timeout: 120_000,
      async run({ app, project, llm }) {
        await newGame(app, project)
        await fastText(app)
        let m = await say(app, 'hello there')
        await turnEnd(app, m)
        const workBadge = await app.text(T('badge-mode'))
        assert(/Mode · /.test(workBadge) && !/Casual/.test(workBadge), `work badge: ${workBadge}`)

        await switchChatMode(app, 'casual')
        eq(await app.text(T('badge-mode')), 'Mode · Casual', 'mode badge in casual')
        eq(await app.text(T('badge-model')), 'raon-1-mini', 'model badge shows the casual model before any reply')

        llm.reset()
        llm.enqueue({ text: '[smile] Doing great, thanks.' })
        m = await say(app, 'how are you?')
        await app.waitEvent('casual_stats', {}, m, 45_000)
        await turnEnd(app, m)
        const req = llm.requests.find((r) => /chat\/completions/.test(r.path ?? r.url ?? ''))
        assert(req, `casual reached the provider: ${JSON.stringify(llm.requests.map((r) => r.path ?? r.url))}`)
        assert(JSON.stringify(req.body ?? req).includes('raon-1-mini'), 'asked for the casual model')
        // The fake provider takes any key, so check the stored casual key really went out.
        eq(req.headers.authorization, `Bearer ${FAKE_KEYS.casual}`, 'casual key sent')
        eq(await app.text(T('badge-model')), 'raon-1-mini', 'model badge after the reply')
        assert((await panelText(app, 'tokens-out')) !== '—', 'tokens out counted')
        eq(await panelText(app, 'cost'), '—', 'no cost for casual')
        assert(!(await app.visible('.chat-left .stat.five')), '5-hour limit hidden in casual')

        await switchChatMode(app, 'work', { compact: false })
        const back = await app.text(T('badge-mode'))
        assert(!/Casual/.test(back), `badge back to the permission mode: ${back}`)
      },
    },
    {
      r: 'W11',
      name: 'Detect models lists the provider models and picking one sets the Model field',
      timeout: 60_000,
      async run({ app }) {
        await app.go('settings', { tab: 'harness' })
        await waitScreen(app, 'settings')
        await app.waitVisible(T('set-harness-casual-detect'))
        await app.click(T('set-harness-casual-detect'))
        const pick = T('set-harness-casual-models')
        // Under the fold of the settings pane: filled and shown, not necessarily on screen.
        await app.waitFor((s) => { const el = document.querySelector(s); return el && !el.hidden && el.options.length > 1 }, { args: [pick], label: 'detected models listed', timeout: 15_000 })
        const ids = await app.eval((s) => [...document.querySelectorAll(`${s} option`)].map((o) => o.value).filter(Boolean), pick)
        assert(ids.includes('gpt-6-luna') && ids.includes('raon-1-mini'), `detected: ${ids.join(', ')}`)
        await app.setValue(pick, 'gpt-6-luna')
        await app.waitFor(() => window.__wc.store.get().harness.casual.model === 'gpt-6-luna', { label: 'casual model set from the pick list' })
        // Back as it was, for the next test.
        await app.updateSettings({ harness: { casual: { model: 'raon-1-mini' } } })
      },
    },
    {
      r: 'W11',
      name: 'switching the engine mid-session shows the switching card on return and resumes the session on the harness',
      timeout: 120_000,
      async run({ app, project, llm }) {
        const start = await newGame(app, project)
        await fastText(app)
        let m = await say(app, 'remember the word pineapple')
        await turnEnd(app, m)
        const ids = [...(await app.events(0, 'ready')), ...(await app.events(0, 'session_id'))].filter((e) => e.epoch === start.epoch && e.sessionId)
        const sid = ids.at(-1)?.sessionId

        await app.go('settings', { tab: 'harness' })
        await waitScreen(app, 'settings')
        await app.updateSettings({ harness: { engine: 'waifufy' } })
        // Nothing restarts while Settings is open.
        const during = await app.mark()
        await new Promise((r) => setTimeout(r, 800))
        assert(!(await app.sent(during, 'start')).length, 'no restart while Settings is open')

        const back = await app.mark()
        await app.go('chat')
        await waitScreen(app, 'chat')
        await app.waitVisible(T('engine-switch'), 5_000)
        const restart = await app.waitSent('start', {}, back, 10_000)
        assert(restart.epoch !== start.epoch, 'a new epoch')
        if (sid) eq(restart.resume, sid, 'the same session is resumed')
        await app.waitEvent('ready', { epoch: restart.epoch }, back, 30_000)
        await app.waitFor(() => !document.querySelector('[data-test="engine-switch"]'), { label: 'switching card gone', timeout: 5_000 })

        llm.reset()
        llm.enqueue({ text: '[smile] Still here, on the harness.' })
        m = await say(app, 'which engine now?')
        await turnEnd(app, m)
        const req = llm.requests.find((r) => /chat\/completions/.test(r.path ?? r.url ?? ''))
        assert(req && JSON.stringify(req.body ?? req).includes('gpt-6-luna'), 'work now runs on the harness work model')
      },
    },
  ],
}
