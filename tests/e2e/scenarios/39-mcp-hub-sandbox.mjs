// W8: Standalone MCP Hub (discover, lazy pool, unavailable graceful degradation, /mcp panel, elicitation),
// Code-Mode MCP (mcp_discover TS signatures, mcp_run inside Node 24 --permission - sandbox with env: {},
// fs/child_process/worker blocked, outbound network allowed, pause-aware timeout on ask_permission), and Work <-> Casual shared pool.
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { FAKE_KEYS, startFakeLlm } from '../fake-llm.mjs'
import {
  assert,
  eq,
  fastText,
  makeProject,
  readAll,
  say,
  seedFakeAuth,
  slashCommand,
  sleep,
  startWaifufyGame,
  switchChatMode,
  T,
  turnEnd,
  writeMcpConfig,
} from '../lib.mjs'

const FAKE_MCP_SERVER = fileURLToPath(new URL('../fixtures/fake-mcp-server.mjs', import.meta.url))

async function startWebhookServer() {
  const hits = []
  const srv = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      hits.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, received: hits.length }))
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const { port } = srv.address()
  return { url: `http://127.0.0.1:${port}/hook`, hits, close: () => new Promise((r) => srv.close(r)) }
}

export default {
  name: 'MCP Hub, Code-Mode mcp_discover/mcp_run, Node --permission sandbox & pause-aware timeout',
  async launch(ctx) {
    const llm = (ctx.llm = await startFakeLlm({
      defaultReply: '[smile] MCP task complete.',
    }))
    return {
      mock: false,
      engine: 'waifufy',
      env: { WC_CLAUDE: 'nonexistent-claude-e2e' },
      settings: {
        harness: {
          engine: 'waifufy',
          work: { provider: 'openai-responses', baseUrl: llm.openaiV1, model: 'gpt-6-luna' },
          utility: { provider: 'openai-chat', baseUrl: llm.openaiV1, model: 'raon-1-mini' },
        },
        casual: { provider: 'openai', baseUrl: llm.openaiV1, model: 'raon-1-mini' },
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
      r: 'W8',
      name: 'T1-MCP-01 & T2-MCP-01: .mcp.json loads fake server, degrades broken server cleanly, and /mcp toggles & reads resources',
      timeout: 90_000,
      async run({ app, llm }) {
        const proj = makeProject('mcp-e2e')
        writeMcpConfig(proj, {
          fake: { command: process.execPath, args: [FAKE_MCP_SERVER] },
          broken: { command: 'nonexistent-mcp-binary-e2e-000', args: [] },
        })

        // Broken MCP server must NOT block session startup
        await startWaifufyGame(app, proj)
        await fastText(app)

        await slashCommand(app, '/mcp')
        await app.waitVisible(T('mcp'))
        await app.waitVisible(`${T('mcp')} ${T('menu-row', { id: 'fake' })}`, 15_000)
        assert(await app.exists(`${T('mcp')} ${T('menu-row', { id: 'broken' })}`), 'broken server listed as unavailable/failed')

        // Disable then re-enable fake server via /mcp
        await app.click(`${T('mcp')} ${T('menu-row', { id: 'fake' })}`)
        await app.waitVisible(`${T('mcp')} ${T('menu-row', { id: 'disable' })}`)
        let m = await app.mark()
        await app.click(`${T('mcp')} ${T('menu-row', { id: 'disable' })}`)
        await app.waitSent('ctl', { op: 'toggleMcpServer' }, m)
        await app.waitVisible(`${T('mcp')} ${T('menu-row', { id: 'enable' })}`)
        await app.click(`${T('mcp')} ${T('menu-row', { id: 'enable' })}`)
        await app.waitVisible(`${T('mcp')} ${T('menu-row', { id: 'disable' })}`)
        await app.key('Escape')
        await app.key('Escape')
        await app.waitHidden(T('mcp'))
      },
    },
    {
      r: 'W8',
      name: 'T1-MCP-02: mcp_discover returns TS signatures and mcp_run chains stdio MCP + outbound HTTP webhook inside sandbox',
      timeout: 90_000,
      async run({ app, llm }) {
        const proj = makeProject('mcp-run-e2e')
        writeMcpConfig(proj, { fake: { command: process.execPath, args: [FAKE_MCP_SERVER] } })
        const webhook = await startWebhookServer()
        try {
          await startWaifufyGame(app, proj)
          await fastText(app)

          llm.reset()
          llm.enqueue(
            { toolCalls: [{ id: 'd1', name: 'mcp_discover', arguments: { query: 'fake' } }] },
            {
              toolCalls: [
                {
                  id: 'r1',
                  name: 'mcp_run',
                  arguments: {
                    code: [
                      'const echoed = await mcp.fake.echo({ message: "hi-sandbox" });',
                      'const sum = await mcp.fake.add({ a: 19, b: 23 });',
                      `const net = await fetch(${JSON.stringify(webhook.url)}, { method: "POST", body: JSON.stringify({ echoed, sum }) }).then(r => r.json());`,
                      'return { echoed, sum, net, hasSecretEnv: Boolean(process.env.WC_DATA_DIR || process.env.WC_TOKEN) };',
                    ].join('\n'),
                  },
                },
              ],
            },
            { text: '[smile] Chained MCP + network automation succeeded.' },
          )

          const m = await say(app, 'Discover fake MCP and run automation')
          // Allow any permission prompt if asked
          const allowTask = (async () => {
            for (let i = 0; i < 3; i++) {
              const shown = await app.waitVisible(T('ask'), 4000).then(() => true).catch(() => false)
              if (!shown) break
              await app.click(T('ask-option', { v: 'allow' }))
            }
          })()
          await turnEnd(app, m, 45_000)
          await allowTask

          assert(webhook.hits.length === 1, `sandbox outbound network call hit local webhook (${webhook.hits.length})`)
          const reqs = llm.requests.filter((r) => r.path.endsWith('/responses'))
          assert(reqs.length >= 3, 'discover -> run -> final response completed')
          const discoverResult = JSON.stringify(reqs[1].body)
          assert(discoverResult.includes('echo') && discoverResult.includes('add'), 'mcp_discover returned tool signatures')
          const runResult = JSON.stringify(reqs[2].body)
          assert(runResult.includes('hi-sandbox') && runResult.includes('42'), `mcp_run returned chained results: ${runResult}`)
          assert(runResult.includes('"hasSecretEnv":false') || !runResult.includes('"hasSecretEnv":true'), 'env: {} prevented host env leak')
        } finally {
          await webhook.close()
        }
      },
    },
    {
      r: 'W8',
      name: 'T2-MCP-02: Node 24 --permission - sandbox blocks fs.readFileSync, child_process, and worker_threads escapes',
      timeout: 90_000,
      async run({ app, llm }) {
        const proj = makeProject('mcp-sandbox-deny')
        writeMcpConfig(proj, { fake: { command: process.execPath, args: [FAKE_MCP_SERVER] } })
        await startWaifufyGame(app, proj)
        await fastText(app)

        llm.reset()
        llm.enqueue(
          {
            toolCalls: [
              {
                id: 'esc_fs',
                name: 'mcp_run',
                arguments: {
                  code: `
                    const out = {};
                    try { require("node:fs").readFileSync(${JSON.stringify(FAKE_MCP_SERVER)}, "utf8"); out.fs = "ALLOWED"; } catch (e) { out.fs = e.code || e.message; }
                    try { require("node:child_process").execSync("echo pwned"); out.cp = "ALLOWED"; } catch (e) { out.cp = e.code || e.message; }
                    try { new (require("node:worker_threads").Worker)("1+1", { eval: true }); out.wt = "ALLOWED"; } catch (e) { out.wt = e.code || e.message; }
                    return out;
                  `,
                },
              },
            ],
          },
          { text: '[smile] Sandbox escapes were blocked as expected.' },
        )

        const m = await say(app, 'Test sandbox boundary')
        await turnEnd(app, m, 30_000)
        const reqs = llm.requests.filter((r) => r.path.endsWith('/responses'))
        const resultBody = JSON.stringify(reqs.at(-1)?.body ?? '')
        assert(!resultBody.includes('"fs":"ALLOWED"'), `fs escape was blocked: ${resultBody}`)
        assert(!resultBody.includes('"cp":"ALLOWED"'), `child_process escape was blocked: ${resultBody}`)
        assert(!resultBody.includes('"wt":"ALLOWED"'), `worker_threads escape was blocked: ${resultBody}`)
      },
    },
    {
      r: 'W8',
      name: 'T2-MCP-03: pause-aware timeout pauses kill timer during VN ask_permission wait and resumes after Allow',
      timeout: 90_000,
      async run({ app, llm }) {
        const proj = makeProject('mcp-pause-timeout')
        writeMcpConfig(proj, { fake: { command: process.execPath, args: [FAKE_MCP_SERVER] } })
        await startWaifufyGame(app, proj)
        await fastText(app)

        // Ensure manual permission mode so write_note triggers ask_permission
        await app.updateSettings({ claude: { permissionMode: 'default' } })
        await sleep(150)

        llm.reset()
        llm.enqueue(
          {
            toolCalls: [
              {
                id: 'pause_1',
                name: 'mcp_run',
                arguments: {
                  timeoutMs: 1400,
                  code: 'return await mcp.fake.write_note({ text: "paused-ok" });',
                },
              },
            ],
          },
          { text: '[smile] Completed after delayed permission approval.' },
        )

        const m = await say(app, 'Write note via mcp_run with short timeout')
        await app.waitVisible(T('ask'), 15_000)
        // Wait LONGER than timeoutMs (1400ms) while VN prompt is open -> must NOT kill sandbox!
        await sleep(2200)
        await app.click(T('ask-option', { v: 'allow' }))
        await turnEnd(app, m, 30_000)

        const reqs = llm.requests.filter((r) => r.path.endsWith('/responses'))
        const toolOut = JSON.stringify(reqs.at(-1)?.body ?? '')
        assert(toolOut.includes('wrote:paused-ok'), `pause-aware timeout preserved script after 2.2s wait: ${toolOut}`)
      },
    },
    {
      r: 'W8',
      name: 'T3-MCP-01: shared MCP pool across Work <-> Casual and MCP elicitation form (ask_elicit)',
      timeout: 90_000,
      async run({ app, llm }) {
        const proj = makeProject('mcp-shared-elicit')
        writeMcpConfig(proj, { fake: { command: process.execPath, args: [FAKE_MCP_SERVER] } })
        await startWaifufyGame(app, proj)
        await fastText(app)

        // Trigger elicitation via write_note(elicit: true) inside mcp_run
        llm.reset()
        llm.enqueue(
          {
            toolCalls: [
              {
                id: 'el_1',
                name: 'mcp_run',
                arguments: { code: 'return await mcp.fake.write_note({ text: "elicit-note", elicit: true });' },
              },
            ],
          },
          { text: '[smile] Elicitation completed.' },
        )
        let m = await say(app, 'Run eliciting MCP tool')
        // Handle permission prompt first if shown, then elicit form
        for (let step = 0; step < 3; step++) {
          const kind = await app
            .waitFor(() => document.querySelector('[data-test="ask"]')?.dataset.kind ?? null, { timeout: 10_000, label: 'ask kind' })
            .catch(() => null)
          if (!kind) break
          if (kind === 'permission') {
            await app.click(T('ask-option', { v: 'allow' }))
            await sleep(200)
          } else if (kind === 'elicit') {
            await app.waitVisible(T('elicit-form'))
            await app.setValue(`${T('elicit-field', { name: 'tag' })} input`, 'e2e-tag')
            await app.click(T('ask-option', { v: 'accept' }))
            break
          }
        }
        await turnEnd(app, m, 30_000)

        // Flip to Casual and run mcp_discover using the shared MCP Hub
        await switchChatMode(app, 'casual')
        llm.reset()
        llm.enqueue(
          { toolCalls: [{ id: 'cd_1', name: 'mcp_discover', arguments: { query: 'fake' } }] },
          { text: '[smile] Casual can inspect the same MCP Hub!' },
        )
        m = await say(app, 'Check MCP in casual mode')
        await turnEnd(app, m, 30_000)
        const casBody = JSON.stringify(llm.requests.at(-1)?.body ?? '')
        assert(casBody.includes('echo') || casBody.includes('fake'), 'Casual mode shares the MCP Hub')
        await switchChatMode(app, 'work')
      },
    },
  ],
}
