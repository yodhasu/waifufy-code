import type { DreamArtifact, DreamState, ServerMsg } from '../../../../link/src/protocol.ts'
import { detailRows, openMenu, type MenuGroup, type MenuRow, type MenuScreen, type Tone } from '../menu'
import type { CommandHost } from './index'

function sendAndWait(host: CommandHost, msg: Parameters<CommandHost['link']['send']>[0]): Promise<DreamState> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      off()
      reject(new Error('Timed out waiting for dreams response.'))
    }, 15_000)
    const off = host.link.on((m: ServerMsg) => {
      if (m.t === 'dreams_state' || m.t === 'dreams_cycle_done' || m.t === 'overlays_rolled_back') {
        window.clearTimeout(timer)
        off()
        resolve(m.state)
      }
    })
    host.link.send(msg)
  })
}

function toneFor(d: DreamArtifact): { icon: string; tone: Tone } {
  switch (d.status) {
    case 'pending':
      return { icon: '◐', tone: 'warn' }
    case 'approved':
      return { icon: '●', tone: 'accent' }
    case 'applied':
      return { icon: '✔', tone: 'ok' }
    case 'rejected':
      return { icon: '✘', tone: 'muted' }
  }
}

export function dreamsCommand(host: CommandHost, _args: string, _typed: string) {
  let state: DreamState = { pending: [], approved: [], applied: [], rejected: [], backups: [], running: false }

  function findDream(id: string): DreamArtifact | undefined {
    return [...state.pending, ...state.approved, ...state.applied, ...state.rejected].find((d) => d.id === id)
  }

  function dreamDetail(d: DreamArtifact): MenuScreen {
    const actions: MenuRow[] = []
    if (d.status === 'pending') {
      actions.push({ id: 'approve', label: 'Approve dream (apply on next sleep)', icon: '✔', tone: 'ok' })
      actions.push({ id: 'reject', label: 'Reject dream', icon: '✘', tone: 'bad', danger: true })
    }
    const body = detailRows([
      ['Status', d.status],
      ['Category', d.category],
      ['Target overlay', d.patch.targetPath],
      ['Root cause', d.rootCause],
      ['Evidence', d.evidence],
      ...(d.patch.content ? ([['Proposed patch', d.patch.content.slice(0, 1200)]] as [string, string][]) : []),
    ])
    return {
      title: d.summary,
      subtitle: `${d.id} · ${d.patch.targetPath}`,
      body,
      groups: actions.length ? [{ title: 'Actions', rows: actions }] : [],
      empty: 'No pending actions for this dream.',
      pick: async (row) => {
        if (row.id === 'approve') {
          state = await sendAndWait(host, { t: 'dream_approve', id: d.id })
          host.ctx.toast(`Approved dream: ${d.summary}`)
          return 'back'
        }
        if (row.id === 'reject') {
          state = await sendAndWait(host, { t: 'dream_reject', id: d.id })
          host.ctx.toast(`Rejected dream: ${d.summary}`)
          return 'back'
        }
      },
    }
  }

  function mainScreen(): MenuScreen {
    const groups: MenuGroup[] = [
      {
        title: 'Controls',
        rows: [
          {
            id: 'run-cycle',
            label: 'Run Sleep → Dreaming cycle now',
            meta: 'Apply approved overlays, then audit new traces',
            icon: '✦',
            tone: 'accent',
          },
          ...(state.backups.length
            ? [
                {
                  id: 'rollback',
                  label: `Rollback latest overlay backup (${state.backups[0]!.id})`,
                  meta: `${state.backups.length} backup(s)`,
                  icon: '↺',
                  tone: 'warn' as Tone,
                },
              ]
            : []),
        ],
      },
    ]

    const addBucket = (title: string, list: DreamArtifact[]) => {
      if (!list.length) return
      groups.push({
        title: `${title} (${list.length})`,
        rows: list.map((d) => {
          const g = toneFor(d)
          return {
            id: `dream:${d.id}`,
            label: d.summary,
            meta: `${d.category} · ${d.patch.targetPath}`,
            icon: g.icon,
            tone: g.tone,
          }
        }),
      })
    }

    addBucket('Pending approval', state.pending)
    addBucket('Approved (awaiting sleep)', state.approved)
    addBucket('Applied overlays', state.applied)
    addBucket('Rejected', state.rejected)

    const totalDreams = state.pending.length + state.approved.length + state.applied.length + state.rejected.length
    const emptyBody = totalDreams === 0
      ? detailRows([
          ['How it works', 'Completed sessions record traces in DATA_DIR/traces/. Running a Sleep → Dreaming cycle audits those traces independently and proposes harness prompt, skill, or MCP recipe improvements.'],
          ['Approval gate', 'Every proposed dream lands here as Pending. Nothing touches live runtime overlays until you approve it.'],
          ['Next step', 'Select "Run Sleep → Dreaming cycle now" above after completing a few sessions.'],
        ])
      : undefined

    return {
      title: 'Dreams & Sleep (Self-Learn)',
      subtitle: `${state.pending.length} pending · ${state.approved.length} approved · ${state.applied.length} applied`,
      voice: {
        name: host.charName(),
        text: 'Dreams are audited independently so my own sessions stay clean. Review and approve any harness improvements here.',
      },
      ...(emptyBody ? { body: emptyBody } : {}),
      groups,
      empty: 'No dreams yet. Run a Sleep → Dreaming cycle after some sessions to audit traces.',
      reload: async () => {
        state = await sendAndWait(host, { t: 'dreams_list' })
        return mainScreen()
      },
      pick: async (row) => {
        if (row.id === 'run-cycle') {
          state = await sendAndWait(host, { t: 'dreams_run', mode: 'cycle' })
          host.ctx.toast('Dream cycle complete')
          return 'refresh'
        }
        if (row.id === 'rollback' && state.backups[0]) {
          state = await sendAndWait(host, { t: 'overlays_rollback', backupId: state.backups[0].id })
          host.ctx.toast('Rolled back live harness overlays')
          return 'refresh'
        }
        if (row.id.startsWith('dream:')) {
          const d = findDream(row.id.slice('dream:'.length))
          if (d) return dreamDetail(d)
        }
      },
    }
  }

  openMenu(
    host,
    'Dreams & Sleep',
    sendAndWait(host, { t: 'dreams_list' }).then((s) => {
      state = s
      return mainScreen()
    }),
  )
}
