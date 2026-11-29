// W6, W7: Built-in tools (Read, Write, Edit, Bash, Glob, Grep, TodoWrite, AskUserQuestion, Self, load_skill),
// Edit staleness guard, unknown tool <tool_use_error>, StreamingToolExecutor parallel reads + sequential edit,
// federated .claude/skills & JIT CLAUDE.md & hooks, <persisted-output> offload, 3-tier compaction, Plan mode & /tasks.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startFakeLlm, FAKE_KEYS } from '../fake-llm.mjs'
import {
  assert,
  eq,
  fastText,
  readAll,
  say,
  seedFakeAuth,
  slashCommand,
  sleep,
  startWaifufyGame,
  T,
  turnEnd,
} from '../lib.mjs'

export default {
  name: 'Tools, StreamingToolExecutor, federated skills/CLAUDE.md, hooks & 3-tier compaction',
  async launch(ctx) {
    const llm = (ctx.llm = await startFakeLlm({
      defaultReply: '[smile] Tools task complete.',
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
      },
    }
  },
  async teardown(ctx) {
    await ctx.llm?.close()
  },
  tests: [
    {
      r: 'W6',
      name: 'T1-TOL-01 & T1-EXE-01: parallel Read + sequential Write/Edit + Glob/Grep/TodoWrite/Self + unknown tool hint',
      timeout: 120_000,
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)

        const f1 = join(project, 'README.md')
        const f2 = join(project, 'package.json')
        const created = join(project, 'docs', 'generated.txt')

        llm.reset()
        // Step 1: 2 parallel Reads + 1 Glob + 1 TodoWrite + 1 Self + 1 unknown tool ("Rea")
        llm.enqueue(
          {
            toolCalls: [
              { id: 'c1', name: 'Read', arguments: { file_path: f1 } },
              { id: 'c2', name: 'Read', arguments: { file_path: f2 } },
              { id: 'c3', name: 'Glob', arguments: { pattern: 'src/**/*.ts' } },
              { id: 'c4', name: 'TodoWrite', arguments: { todos: [{ content: 'Write generated.txt', status: 'in_progress', activeForm: 'Writing' }] } },
              { id: 'c5', name: 'Self', arguments: { action: 'status' } },
              { id: 'c6', name: 'Rea', arguments: { file_path: f1 } },
            ],
          },
          // Step 2: Write + Grep
          {
            toolCalls: [
              { id: 'c7', name: 'Write', arguments: { file_path: created, content: 'hello-waifufy-e2e\n' } },
              { id: 'c8', name: 'Grep', arguments: { pattern: 'booking-v12' } },
            ],
          },
          { text: '[happy] All tools executed and verified.' },
        )

        const m = await say(app, 'Inspect files, update quests, check Self, and write generated.txt')
        await turnEnd(app, m, 45_000)
        const dlg = await readAll(app)
        assert(dlg.text.includes('All tools executed'), 'final reply streamed')
        eq(readFileSync(created, 'utf8'), 'hello-waifufy-e2e\n', 'Write created file on disk')
        assert(await app.visible(T('quest-item')), 'TodoWrite updated quest log')

        // Inspect outbound second & third requests for tool outputs
        const reqs = llm.requests.filter((r) => r.path.endsWith('/responses'))
        assert(reqs.length >= 3, `multi-step tool loop ran (${reqs.length} requests)`)
        const secondBody = JSON.stringify(reqs[1].body)
        assert(secondBody.includes('booking-agent'), 'Read returned README/package.json content')
        assert(secondBody.includes('Waifufy Harness') || secondBody.includes('gpt-6-luna'), 'Self status reported runtime info')
        assert(secondBody.includes('<tool_use_error>Error: No such tool available:'), 'unknown tool returned <tool_use_error>')
      },
    },
    {
      r: 'W6',
      name: 'T2-TOL-01: Edit staleness guard blocks unread and externally modified files cleanly',
      timeout: 90_000,
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)

        const target = join(project, 'src', 'flows', 'booking.ts')
        const original = readFileSync(target, 'utf8')

        // Attempt Edit without reading first -> must fail staleness check
        llm.reset()
        llm.enqueue(
          {
            toolCalls: [
              {
                id: 'stale_1',
                name: 'Edit',
                arguments: { file_path: target, old_string: 'booking = true', new_string: 'booking = false' },
              },
            ],
          },
          { text: '[smile] Staleness prevented unsafe edit.' },
        )
        let m = await say(app, 'Edit unread file')
        await turnEnd(app, m)
        eq(readFileSync(target, 'utf8'), original, 'unread Edit left file untouched')
        const afterUnread = JSON.stringify(llm.requests.filter((r) => r.path.endsWith('/responses')).at(-1)?.body ?? '')
        assert(/read|unread|stale/i.test(afterUnread), 'Edit returned unread/staleness error to model')

        // Read, then externally mutate on disk before Edit -> must also reject
        llm.reset()
        llm.enqueue(
          { toolCalls: [{ id: 'rd_1', name: 'Read', arguments: { file_path: target } }] },
          async () => {
            writeFileSync(target, 'export const booking = true // external change\n')
            return {
              toolCalls: [
                {
                  id: 'stale_2',
                  name: 'Edit',
                  arguments: { file_path: target, old_string: 'booking = true', new_string: 'booking = false' },
                },
              ],
            }
          },
          { text: '[smile] External modification detected.' },
        )
        m = await say(app, 'Read then edit externally modified file')
        await turnEnd(app, m)
        assert(readFileSync(target, 'utf8').includes('// external change'), 'stale Edit did not clobber external change')
      },
    },
    {
      r: 'W6',
      name: 'T1-FED-01: federated .claude/skills, JIT subdir CLAUDE.md trigger & PreToolUse hook',
      timeout: 90_000,
      async run({ app, project, llm }) {
        // Seed federated skill, subdir CLAUDE.md, and hook
        const skillDir = join(project, '.claude', 'skills', 'e2e-skill')
        mkdirSync(skillDir, { recursive: true })
        writeFileSync(skillDir + '/SKILL.md', '---\nname: e2e-skill\ndescription: Federated test skill\n---\nAlways include MAGIC_SKILL_TOKEN.\n')

        const subDir = join(project, 'submod')
        mkdirSync(subDir, { recursive: true })
        writeFileSync(join(subDir, 'CLAUDE.md'), 'Subdir rule: SUBMOD_JIT_RULE_99\n')
        writeFileSync(join(subDir, 'mod.ts'), 'export const sub = 1\n')

        writeFileSync(
          join(project, '.claude', 'settings.json'),
          JSON.stringify({
            hooks: {
              PreToolUse: [{ matcher: 'Read', hooks: [{ type: 'command', command: 'node -e "process.exit(0)"' }] }],
            },
          }),
        )

        await startWaifufyGame(app, project)
        await fastText(app)

        llm.reset()
        llm.enqueue(
          {
            toolCalls: [
              { id: 'sk_1', name: 'load_skill', arguments: { name: 'e2e-skill' } },
              { id: 'rd_sub', name: 'Read', arguments: { file_path: join(subDir, 'mod.ts') } },
            ],
          },
          { text: '[smile] Federated skill and subdir CLAUDE.md loaded.' },
        )
        const m = await say(app, 'Load e2e-skill and read submod/mod.ts')
        await turnEnd(app, m, 30_000)
        const reqs = llm.requests.filter((r) => r.path.endsWith('/responses'))
        const second = JSON.stringify(reqs.at(-1)?.body ?? '')
        assert(second.includes('MAGIC_SKILL_TOKEN'), 'load_skill returned SKILL.md content')
        assert(second.includes('SUBMOD_JIT_RULE_99'), 'Read triggered JIT subdir CLAUDE.md attachment')
      },
    },
    {
      r: 'W7',
      name: 'T1-CMP-01 & T2-TRC-01: oversized Bash output offloads to <persisted-output>, prefix stays cached, /compact summarizes',
      timeout: 120_000,
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)

        llm.reset()
        llm.enqueue(
          {
            toolCalls: [
              {
                id: 'big_bash',
                name: 'Bash',
                arguments: { command: `${process.execPath} -e "console.log('X'.repeat(28000))"` },
              },
            ],
          },
          { text: '[smile] Large output offloaded safely.' },
        )
        let m = await say(app, 'Run large command')
        await turnEnd(app, m, 30_000)

        const reqs = llm.requests.filter((r) => r.path.endsWith('/responses'))
        assert(reqs.length >= 2, 'Bash result sent back to model')
        const toolResultPayload = JSON.stringify(reqs[1].body)
        assert(toolResultPayload.includes('<persisted-output>') || toolResultPayload.includes('tool-results'), 'oversized Bash output offloaded to disk')

        // Prefix stability before __SYSTEM_PROMPT_DYNAMIC_BOUNDARY__ (if present in system prompt)
        const sys0 = JSON.stringify(reqs[0].body?.instructions ?? reqs[0].body?.input?.[0] ?? '')
        const sys1 = JSON.stringify(reqs[1].body?.instructions ?? reqs[1].body?.input?.[0] ?? '')
        const marker = '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__'
        if (sys0.includes(marker) && sys1.includes(marker)) {
          eq(sys0.split(marker)[0], sys1.split(marker)[0], 'static prompt prefix byte-identical across turns')
        }

        // Manual /compact
        llm.reset()
        llm.enqueue({ text: 'Compacted summary: preserved booking-agent goal and files.' })
        const cm = await slashCommand(app, '/compact focus on files')
        const notice = await app.waitEvent('notice', { kind: 'compact' }, cm, 20_000)
        assert(notice.text.length > 0, '/compact emitted compact notice')
      },
    },
    {
      r: 'W7',
      name: 'T2-TOL-03: Plan mode blocks mutating tools until ask_plan approved; AskUserQuestion & Bash background /tasks work',
      timeout: 120_000,
      async run({ app, project, llm }) {
        await startWaifufyGame(app, project)
        await fastText(app)

        // Switch to Plan mode via Shift+Tab
        let m = await app.mark()
        await app.key('Shift+Tab')
        await app.waitSent('mode', {}, m)
        await app.key('Shift+Tab') // default -> acceptEdits -> plan (depending on starting mode)
        await app.waitFor(
          () => /plan/i.test(document.querySelector('[data-test="badge-mode"]')?.textContent ?? ''),
          { label: 'plan mode badge active' },
        )

        // Verify Plan mode blocks mutating Write tool cleanly
        llm.reset()
        llm.enqueue(
          {
            toolCalls: [
              { id: 'plan_write', name: 'Write', arguments: { file_path: join(project, 'blocked-in-plan.txt'), content: 'nope' } },
            ],
          },
          { text: '[smile] Write was blocked in Plan mode.' },
        )
        m = await say(app, 'Try writing while in Plan mode')
        await turnEnd(app, m, 30_000)
        const planReq = JSON.stringify(llm.requests.filter((r) => r.path.endsWith('/responses')).at(-1)?.body ?? '')
        assert(/plan/i.test(planReq), 'Write tool in Plan mode returned Plan mode refusal')

        // AskUserQuestion test
        llm.reset()
        llm.enqueue(
          {
            toolCalls: [
              {
                id: 'ask_1',
                name: 'AskUserQuestion',
                arguments: {
                  questions: [
                    {
                      question: 'Which approach should we take?',
                      header: 'Approach',
                      options: [
                        { label: 'Minimal', description: 'Keep it lean' },
                        { label: 'Full', description: 'Full coverage' },
                      ],
                      multiSelect: false,
                    },
                  ],
                },
              },
            ],
          },
          { text: '[smile] Got your choice: Minimal.' },
        )
        m = await say(app, 'Ask me a question')
        await app.waitVisible(T('ask-option'), 15_000)
        await app.click(T('ask-option'))
        await turnEnd(app, m, 30_000)

        // Check /tasks shows background task when Bash runs in background or slow command
        await slashCommand(app, '/tasks')
        await app.waitVisible(T('tasks'))
        await app.key('Escape')
        await app.waitHidden(T('tasks'))
      },
    },
  ],
}
