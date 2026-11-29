import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recordTurnTrace } from '../../link/src/harness/store/traces.ts'
import { loadOverlays } from '../../link/src/harness/dreaming/overlays.ts'
import { approveDream, getDreamState, rejectDream, rollbackDreamBackup, runDreamCycle } from '../../link/src/harness/dreaming/cycle.ts'
import { defaultSettings } from '../../link/src/settings.ts'

describe('M4 Dreaming & Sleep RL loop', () => {
  it('runs sleep -> dreaming cycle, enforces user approval gate, applies live overlays, and rolls back cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wc-dream-'))
    const oldData = process.env.WC_DATA_DIR
    process.env.WC_DATA_DIR = dir
    try {
      const settings = defaultSettings()
      // Record a failing + slow MCP trace
      await recordTurnTrace({
        sessionId: 'sess-dream-1',
        turnId: 'turn-err-1',
        ts: Date.now() - 8000,
        endedAt: Date.now(),
        durationMs: 8000,
        mode: 'work',
        engine: 'waifufy',
        provider: 'openai-responses',
        model: 'gpt-6-luna',
        ok: false,
        interrupted: false,
        errorKind: 'tool_error',
        errorMessage: 'Slow script',
        retries: 1,
        toolCalls: [{ id: 'tc1', name: 'mcp_run', durationMs: 7500, ok: false, isError: true, errorSummary: 'Timed out', mcpRunLatencyMs: 7500 }],
        usage: { inputTokens: 100, outputTokens: 20, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
      })

      // Cycle 1: sleep has 0 approved, dreaming creates 1 pending dream
      const c1 = await runDreamCycle({ settings, useModel: false })
      assert.equal(c1.appliedCount, 0)
      assert.equal(c1.createdCount, 1)
      assert.equal(c1.state.pending.length, 1)
      assert.equal((await loadOverlays()).recipes.length, 0)

      // Approve the pending dream
      const dreamId = c1.state.pending[0].id
      await approveDream(dreamId)
      const afterApprove = await getDreamState()
      assert.equal(afterApprove.pending.length, 0)
      assert.equal(afterApprove.approved.length, 1)

      // Cycle 2: sleep applies the approved dream into live harness-overlays/
      const c2 = await runDreamCycle({ settings, useModel: false })
      assert.equal(c2.appliedCount, 1)
      assert.equal(c2.createdCount, 0)
      assert.equal(c2.state.applied.length, 1)
      assert.equal(c2.state.backups.length, 1)

      const overlaysAfter = await loadOverlays()
      assert.ok(overlaysAfter.recipes.length + overlaysAfter.prompts.length >= 1)

      // Rollback restores pre-dream overlays
      await rollbackDreamBackup(c2.state.applied[0].backupId)
      const overlaysRolled = await loadOverlays()
      assert.equal(overlaysRolled.recipes.length + overlaysRolled.prompts.length, 0)

      // Verify reject flow on a second failing trace
      await recordTurnTrace({
        sessionId: 'sess-dream-1',
        turnId: 'turn-err-2',
        ts: Date.now() - 1000,
        endedAt: Date.now(),
        durationMs: 1000,
        mode: 'work',
        engine: 'waifufy',
        provider: 'openai-responses',
        model: 'gpt-6-luna',
        ok: false,
        interrupted: false,
        retries: 1,
        toolCalls: [{ id: 'tc2', name: 'Bash', durationMs: 500, ok: false, isError: true, errorSummary: 'exit 1' }],
        usage: { inputTokens: 50, outputTokens: 10, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
      })
      const c3 = await runDreamCycle({ settings, useModel: false })
      assert.equal(c3.createdCount, 1)
      await rejectDream(c3.state.pending[0].id)
      const finalState = await getDreamState()
      assert.equal(finalState.pending.length, 0)
      assert.equal(finalState.rejected.length, 1)
    } finally {
      if (oldData === undefined) delete process.env.WC_DATA_DIR
      else process.env.WC_DATA_DIR = oldData
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
