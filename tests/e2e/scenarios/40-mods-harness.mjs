// W9: First-class Waifufy Mods (capabilities/mods.ts) in Work & Casual modes without MCP demotion,
// live panel iframe updates, disabled/crashed mod isolation.
import { fileURLToPath } from 'node:url'
import { FAKE_KEYS, startFakeLlm } from '../fake-llm.mjs'
import {
  assert,
  eq,
  fastText,
  readAll,
  say,
  seedFakeAuth,
  slashCommand,
  startWaifufyGame,
  switchChatMode,
  T,
  turnEnd,
} from '../lib.mjs'

const MODS_DIR = fileURLToPath(new URL('../fixtures/mods', import.meta.url))
const panel = (id) => T('mod-panel', { id })

export default {
  name: 'First-class Waifufy Mods on Waifufy Harness (Work & Casual, no MCP demotion)',
  async launch(ctx) {
    const llm = (ctx.llm = await startFakeLlm({
      defaultReply: '[smile] Mod task complete.',
    }))
    return {
      mock: false,
      engine: 'waifufy',
      env: {
        WC_CLAUDE: 'nonexistent-claude-e2e',
        WC_MODS_DIR: MODS_DIR,
      },
      settings: {
        harness: {
          engine: 'waifufy',
          work: { provider: 'openai-responses', baseUrl: llm.openaiV1, model: 'gpt-6-luna' },
        },
        casual: { provider: 'openai', baseUrl: llm.openaiV1, model: 'raon-1-mini' },
        plugins: { probe: true, boom: true },
      },
      seedData(dataDir) {
        seedFakeAuth(dataDir, {
          'openai-responses': FAKE_KEYS.work,
          'openai-chat': FAKE_KEYS.casual,
        })
      },
    }
  },
  async teardown(ctx) {
    await ctx.llm?.close()
  },
  tests: [
    {
      r: 'W9',
      name: 'T1-MOD-01 & T3-MOD-01: enabled mod panel mounts and mod tool executes natively in Work and Casual without appearing in /mcp',
      timeout: 90_000,
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)
        await app.waitVisible(`${panel('probe')} iframe`, 15_000)

        // /mcp must NOT list Waifufy mods as fake MCP servers
        await slashCommand(app, '/mcp')
        await app.waitVisible(T('mcp'))
        assert(!(await app.exists(`${T('mcp')} ${T('menu-row', { id: 'probe' })}`)), 'mods are NOT demoted to MCP servers')
        await app.key('Escape')
        await app.waitHidden(T('mcp'))

        // Work mode: invoke probe_echo directly via Waifufy Harness tool registry
        llm.reset()
        llm.enqueue(
          { toolCalls: [{ id: 'mod_w1', name: 'probe_echo', arguments: { text: 'work-mod-ping' } }] },
          { text: '[smile] Probe echoed work-mod-ping.' },
        )
        let m = await say(app, 'Call probe_echo in work mode')
        await turnEnd(app, m, 30_000)
        const workReq = llm.requests.filter((r) => r.path.endsWith('/responses')).at(-1)
        assert(JSON.stringify(workReq?.body ?? '').includes('work-mod-ping'), 'mod backend tool output returned in Work mode')

        // Casual mode: probe_echo also available natively
        await switchChatMode(app, 'casual')
        llm.reset()
        llm.enqueue(
          { toolCalls: [{ id: 'mod_c1', name: 'probe_echo', arguments: { text: 'casual-mod-ping' } }] },
          { text: '[happy] Casual probe echoed casual-mod-ping!' },
        )
        m = await say(app, 'Call probe_echo in casual mode')
        await turnEnd(app, m, 30_000)
        const dlg = await readAll(app)
        assert(dlg.text.includes('casual-mod-ping'), 'mod tool worked in Casual mode')
        await switchChatMode(app, 'work')
      },
    },
    {
      r: 'W9',
      name: 'T2-MOD-01: crashed boom mod shows error without breaking probe; disabling a mod removes its tools from registry',
      timeout: 90_000,
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)
        await app.waitVisible(`${panel('boom')} ${T('mod-error')}`, 15_000)
        eq(await app.visible(`${panel('probe')} iframe`), true, 'healthy probe mod stays running alongside crashed boom mod')

        // Disable probe mod via UI Disable button or mod-enable WS
        const dm = await app.mark()
        await app.eval(() => window.__wc.link.send({ t: 'mod-enable', id: 'probe', enabled: false }))
        await app.waitEvent('mods', {}, dm, 10_000)

        llm.reset()
        llm.enqueue({ text: '[smile] Probe is now disabled.' })
        const m = await say(app, 'Check available tools after disabling probe')
        await turnEnd(app, m)
        const req = llm.requests.filter((r) => r.path.endsWith('/responses')).at(-1)
        const toolNames = (req?.body?.tools ?? []).map((t) => t.name ?? t.function?.name).filter(Boolean)
        assert(!toolNames.includes('probe_echo'), `disabled mod tool excluded from request tools: ${toolNames}`)
      },
    },
  ],
}
