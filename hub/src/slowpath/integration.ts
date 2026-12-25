// Post-sync integration check (spec §15): Tier-3 conflict detection pointed at merged
// code + in-flight intents. After a task-boundary merge, one call reads the merged diff
// summary (files + contracts touched, from the SyncEvent) plus every other in-flight
// session's intent, asking whether the landed work composes with the work in progress.
// Findings route as 'semantic_conflict' notices to the affected sessions + the dashboard
// flash zone. Cached by (sync rev, intent-set hash) so repeat hooks never re-bill the
// same question. Fallback with no provider: skip.

import { activeSessions } from '../sessions.ts'
import { toSession } from '../routing.ts'
import { sessionIntent, sha256, type SlowPathDeps } from './queue.ts'
import { integrationConflictLine } from './strings.ts'

export type IntegrationPayload = { syncEventId: string }
export type IntegrationConflict = { sessionId: string; reason: string }

const INTEGRATION_SYSTEM =
  'A merged code change and the still-in-flight workstreams follow. Identify sessions whose in-flight work ' +
  'will not compose with the merged change ("both technically fine, jointly wrong" cases). Respond with JSON ' +
  'only: {"conflicts":[{"sessionId":"<id>","reason":"one factual sentence"}]}. The array is empty when the work composes.'

export async function runIntegrationCheck(deps: SlowPathDeps, payload: IntegrationPayload): Promise<void> {
  const { store } = deps
  const state = store.state
  const event = state.syncLog.find((e) => e.id === payload.syncEventId)
  if (!event) return

  const now0 = deps.now()
  const inFlight = activeSessions(state)
    .filter((s) => s.id !== event.sessionId && s.currentTaskId !== null)
    .map((session) => ({ session, intent: sessionIntent(state, session.id, now0) }))
    .filter((c) => c.intent !== '')
  if (inFlight.length === 0) return

  const key = `${event.rev}:${sha256(
    inFlight
      .map((c) => `${c.session.id} ${c.intent}`)
      .sort()
      .join('\n'),
  )}`
  if (state.caches.integration[key] !== undefined) return

  const task = state.tasks[event.taskId] ?? null
  const result = await deps.askJson<{ conflicts: IntegrationConflict[] }>({
    system: INTEGRATION_SYSTEM,
    prompt: JSON.stringify({
      merged: {
        taskId: event.taskId,
        title: task?.title ?? '',
        files: event.files,
        contractsTouched: event.contractsTouched,
      },
      inFlight: inFlight.map((c) => ({
        id: c.session.id,
        human: c.session.humanName,
        intent: c.intent,
        lastPrompt: c.session.lastPrompt,
      })),
    }),
  })
  if (!result || !Array.isArray(result.conflicts)) return

  const at = deps.now()
  store.mutate('cache.set', { cache: 'integration', key, value: JSON.stringify(result.conflicts) }, at)

  for (const conflict of result.conflicts) {
    if (!inFlight.some((c) => c.session.id === conflict.sessionId)) continue
    toSession(
      store,
      conflict.sessionId,
      {
        id: deps.newId(),
        kind: 'semantic_conflict',
        severity: 'warn',
        message: integrationConflictLine({
          event,
          task,
          reason: typeof conflict.reason === 'string' ? conflict.reason : '',
        }),
        relatedSessionId: event.sessionId,
        relatedPaths: event.files,
        at,
      },
      at,
    )
  }
}
