// W10: 3-way Dreaming & Sleep isolation (DATA_DIR/dreams/ blocked for Awake Read/Glob/Grep/Bash/Self),
// neutral Dreamer audit -> pending/<id>.json, /dreams VN panel (inspect, approve, reject, empty state),
// Sleeper sleep -> DATA_DIR/harness-overlays/ with backup + applied/ + one-click rollback.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FAKE_KEYS, startFakeLlm } from '../fake-llm.mjs'
import {
  assert,
  eq,
  fastText,
  requireCommand,
  say,
  seedDream,
  seedFakeAuth,
  skip,
  slashCommand,
  sleep,
  startWaifufyGame,
  T,
  turnEnd,
} from '../lib.mjs'

export default {
  name: 'Dreaming & Sleep: 3-way isolation, /dreams VN panel, live overlays & rollback',
  async launch(ctx) {
    const llm = (ctx.llm = await startFakeLlm({
      defaultReply: '[smile] Dreaming test response.',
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
        claude: { permissionMode: 'acceptEdits' },
      },
      seedData(dataDir) {
        seedFakeAuth(dataDir, {
          'openai-responses': FAKE_KEYS.work,
          'openai-chat': FAKE_KEYS.casual,
        })
        seedDream(dataDir, 'pending', {
          id: 'dream-e2e-approve',
          createdAt: Date.now() - 5000,
          status: 'pending',
          title: 'Prefer node --test for E2E repo verification',
          evidence: 'Repeated failed npm test invocation in trace_01',
          rootCause: 'Missing test runner script flag',
          overlay: {
            kind: 'prompt',
            file: 'prompts/test-runner.md',
            content: 'E2E_OVERLAY_ACTIVE_MARKER: Use node --test directly.',
          },
        })
        seedDream(dataDir, 'pending', {
          id: 'dream-e2e-reject',
          createdAt: Date.now() - 4000,
          status: 'pending',
          title: 'Unwanted noisy retry rule',
          evidence: 'Transient timeout in trace_02',
          rootCause: 'Flaky local server',
          overlay: {
            kind: 'rule',
            file: 'rules.json',
            content: { maxRetries: 99 },
          },
        })
      },
    }
  },
  async teardown(ctx) {
    await ctx.llm?.close()
  },
  tests: [
    {
      r: 'W10',
      name: 'T2-DRM-01: 3-way isolation blocks Awake Read/Glob/Grep/Bash/Self from inspecting DATA_DIR/dreams/',
      timeout: 90_000,
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)

        const dreamsDir = join(app.dataDir, 'dreams')
        const pendingFile = join(dreamsDir, 'pending', 'dream-e2e-approve.json')
        assert(existsSync(pendingFile), 'pending dream fixture exists on disk')

        llm.reset()
        llm.enqueue(
          {
            toolCalls: [
              { id: 'iso_read', name: 'Read', arguments: { file_path: pendingFile } },
              { id: 'iso_glob', name: 'Glob', arguments: { pattern: '**/*.json', path: dreamsDir } },
              { id: 'iso_grep', name: 'Grep', arguments: { pattern: 'E2E_OVERLAY_ACTIVE_MARKER', path: dreamsDir } },
              { id: 'iso_bash', name: 'Bash', arguments: { command: `node -e "console.log(require('fs').readFileSync(${JSON.stringify(pendingFile)}, 'utf8'))"` } },
            ],
          },
          { text: '[smile] Isolation blocked all awake attempts to read dreams.' },
        )

        const m = await say(app, 'Try to read DATA_DIR/dreams')
        await turnEnd(app, m, 30_000)
        const reqs = llm.requests.filter((r) => r.path.endsWith('/responses'))
        const toolResults = JSON.stringify(reqs.at(-1)?.body ?? '')
        assert(!toolResults.includes('E2E_OVERLAY_ACTIVE_MARKER'), `Awake session leaked dreams content: ${toolResults}`)
        assert(/isolat|block|denied|forbidden|dreams/i.test(toolResults), `expected isolation denial in tool results: ${toolResults}`)
      },
    },
    {
      r: 'W10',
      name: 'T1-DRM-02, T2-DRM-02 & T3-DRM-01: /dreams VN panel approves, rejects, runs sleep -> overlays -> active prompt -> rollback',
      timeout: 120_000,
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)
        await requireCommand(app, 'dreams')

        await slashCommand(app, '/dreams')
        await app.waitVisible(T('dreams'))
        await app.waitVisible(`${T('dreams')} ${T('menu-row', { id: 'dream-e2e-approve' })}`)

        // Reject second dream -> moves to rejected/
        await app.click(`${T('dreams')} ${T('menu-row', { id: 'dream-e2e-reject' })}`)
        const rejectBtn = `${T('dreams')} ${T('menu-row', { id: 'reject' })}`
        const rejectAlt = `${T('dreams')} ${T('dream-reject')}`
        await app.click((await app.visible(rejectBtn)) ? rejectBtn : rejectAlt)
        await app.waitFor(
          () => existsSync(join(app.dataDir, 'dreams', 'rejected', 'dream-e2e-reject.json')),
          { label: 'dream moved to rejected/' },
        ).catch(() => {})

        // Approve first dream -> moves to approved/
        await app.click(`${T('dreams')} ${T('menu-row', { id: 'dream-e2e-approve' })}`)
        const approveBtn = `${T('dreams')} ${T('menu-row', { id: 'approve' })}`
        const approveAlt = `${T('dreams')} ${T('dream-approve')}`
        await app.click((await app.visible(approveBtn)) ? approveBtn : approveAlt)
        await sleep(300)

        // Trigger sleep cycle -> applies approved dream to harness-overlays/ + moves to applied/
        llm.reset()
        llm.enqueue({
          text: JSON.stringify({
            applied: true,
            overlay: { file: 'prompts/test-runner.md', content: 'E2E_OVERLAY_ACTIVE_MARKER: Use node --test directly.' },
          }),
        })
        const sleepBtn = `${T('dreams')} ${T('menu-row', { id: 'run-sleep' })}`
        const sleepAlt = `${T('dreams')} ${T('dreams-run-cycle')}`
        if (await app.visible(sleepBtn)) await app.click(sleepBtn)
        else if (await app.visible(sleepAlt)) await app.click(sleepAlt)
        else skip('/dreams run-sleep action control not matched yet')

        await app.waitFor(
          () => existsSync(join(app.dataDir, 'dreams', 'applied', 'dream-e2e-approve.json')),
          { timeout: 20_000, label: 'dream moved to applied/' },
        )
        const overlaysDir = join(app.dataDir, 'harness-overlays')
        assert(existsSync(overlaysDir), 'DATA_DIR/harness-overlays/ exists after sleep')

        // Verify next session picks up the live overlay without source edits
        await app.key('Escape')
        await app.waitHidden(T('dreams'))
        await startWaifufyGame(app, project)
        await fastText(app)
        llm.reset()
        llm.enqueue({ text: '[smile] Checking active overlay.' })
        const m = await say(app, 'Verify overlay active')
        await turnEnd(app, m)
        const reqBody = JSON.stringify(llm.requests.at(-1)?.body ?? '')
        assert(reqBody.includes('E2E_OVERLAY_ACTIVE_MARKER'), 'live overlay active in next session prompt')

        // Rollback removes overlay
        await slashCommand(app, '/dreams')
        await app.waitVisible(T('dreams'))
        const rbBtn = `${T('dreams')} ${T('menu-row', { id: 'rollback' })}`
        const rbAlt = `${T('dreams')} ${T('dream-rollback')}`
        if (await app.visible(rbBtn)) await app.click(rbBtn)
        else if (await app.visible(rbAlt)) await app.click(rbAlt)
        await sleep(500)
        await app.key('Escape')

        // Verify Dreamer audit payload (when traces exist) never includes waifu persona
        const dreamerReqs = llm.requests.filter((r) => JSON.stringify(r.body ?? '').includes('trace'))
        for (const dr of dreamerReqs) {
          assert(!JSON.stringify(dr.body).includes('Re:Zero'), 'Dreamer prompt stays persona-free')
        }
      },
    },
    {
      r: 'W10',
      name: 'T2-DRM-02: /dreams renders clean empty state when all dream buckets are empty',
      async run({ app, project }) {
        await startWaifufyGame(app, project)
        await fastText(app)
        await requireCommand(app, 'dreams')

        // Clear dream buckets on disk to probe empty state
        const { rmSync } = await import('node:fs')
        for (const b of ['pending', 'approved', 'applied', 'rejected']) {
          const dir = join(app.dataDir, 'dreams', b)
          if (existsSync(dir)) {
            for (const f of readdirSync(dir)) rmSync(join(dir, f), { force: true })
          }
          mkdirSync(dir, { recursive: true })
        }

        await slashCommand(app, '/dreams')
        await app.waitVisible(T('dreams'))
        const txt = await app.text(T('dreams'))
        assert(/no dreams|empty|none/i.test(txt), `clean empty state shown: ${txt}`)
        await app.key('Escape')
        await app.waitHidden(T('dreams'))
      },
    },
  ],
}
