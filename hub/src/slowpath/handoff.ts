// Handoff packet generation (spec §14). When a completed task has dependents, the small
// model summarizes its changed files + contract deltas into a <600-char factual packet;
// the deterministic fallback is a template over the file list and touched contract names.
// The packet is stored on the task ('task.update' — future claimants receive it at claim
// time, tasks.ts) and pushed as 'sequencing' notices to sessions whose CURRENT task
// depends on the completed one.

import { activeSessions } from '../sessions.ts'
import { toSession } from '../routing.ts'
import type { SlowPathDeps } from './queue.ts'
import { handoffPacketTemplate } from './strings.ts'

export type HandoffPayload = { taskId: string }

const HANDOFF_SYSTEM =
  'A task completed and dependent tasks build on it. Produce a handoff packet for the dependent agents: ' +
  'under 600 characters, factual statements only — no imperatives, no second person — covering what changed ' +
  'in files and contracts and which dependent tasks are no longer blocked.'

export async function runHandoff(deps: SlowPathDeps, payload: HandoffPayload): Promise<void> {
  const { store } = deps
  const state = store.state
  const task = state.tasks[payload.taskId]
  if (!task) return
  const dependents = Object.values(state.tasks).filter((t) => t.dependsOn.includes(task.id))
  if (dependents.length === 0) return

  const event = [...state.syncLog].reverse().find((e) => e.taskId === task.id && e.kind === 'merge')
  const files = event ? event.files : task.suggestedPaths
  const contracts = event ? event.contractsTouched : []
  const readyDependents = dependents
    .filter((t) => t.dependsOn.every((id) => state.tasks[id]?.status === 'done'))
    .map((t) => t.id)

  const fallback = handoffPacketTemplate({ task, files, contracts, readyDependents })
  const modelText = await deps.ask({
    small: true,
    system: HANDOFF_SYSTEM,
    prompt: JSON.stringify({
      task: { id: task.id, title: task.title, summary: task.summary ?? '' },
      files,
      contractsTouched: contracts,
      dependents: dependents.map((t) => ({ id: t.id, title: t.title, ready: readyDependents.includes(t.id) })),
    }),
    maxTokens: 300,
  })
  const trimmed = modelText?.trim() ?? ''
  const packet = trimmed !== '' && trimmed.length < 600 ? trimmed : fallback

  const at = deps.now()
  store.mutate('task.update', { taskId: task.id, patch: { handoffPacket: packet } }, at)

  for (const session of activeSessions(state)) {
    const current = session.currentTaskId ? state.tasks[session.currentTaskId] : undefined
    if (!current?.dependsOn.includes(task.id)) continue
    toSession(
      store,
      session.id,
      {
        id: deps.newId(),
        kind: 'sequencing',
        severity: 'info',
        message: packet,
        relatedSessionId: event?.sessionId,
        relatedPaths: files,
        at,
      },
      at,
    )
  }
}
