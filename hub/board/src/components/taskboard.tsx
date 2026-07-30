// Center task board (spec §24): status columns with dependency arrows in an SVG
// overlay, the live build chip, and the per-task revert control (confirm + required
// reason — one of the three human actions).

import { useLayoutEffect, useRef, useState } from 'react'
import type { Task, TaskStatus } from '../../../src/types.ts'
import { laneColor, postAction, type BoardSnapshot } from '../model.ts'

const COLUMNS: { key: TaskStatus; label: string }[] = [
  { key: 'open', label: 'open' },
  { key: 'in_progress', label: 'in progress' },
  { key: 'blocked', label: 'blocked' },
  { key: 'done', label: 'done' },
]

type Edge = { key: string; d: string }

async function revertTask(task: Task): Promise<void> {
  if (!window.confirm(`Revert ${task.id} (${task.title})? This rolls its commits out of switchboard/live.`)) return
  const reason = window.prompt(`Reason for reverting ${task.id} (required):`)
  if (!reason || reason.trim() === '') return
  const res = await postAction({ kind: 'revert', taskId: task.id, reason: reason.trim() })
  if (!res.ok) window.alert(`Revert of ${task.id} failed: ${res.error ?? 'unknown error'}`)
}

export function TaskBoard({ snapshot }: { snapshot: BoardSnapshot }) {
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const cardRefs = useRef(new Map<string, HTMLDivElement>())
  const [edges, setEdges] = useState<Edge[]>([])
  const [size, setSize] = useState({ w: 0, h: 0 })

  const tasks = Object.values(snapshot.tasks)

  useLayoutEffect(() => {
    const wrap = wrapRef.current
    if (!wrap) return
    const compute = (): void => {
      const wr = wrap.getBoundingClientRect()
      const next: Edge[] = []
      for (const t of tasks) {
        for (const depId of t.dependsOn) {
          const from = cardRefs.current.get(depId)
          const to = cardRefs.current.get(t.id)
          if (!from || !to) continue
          const rf = from.getBoundingClientRect()
          const rt = to.getBoundingClientRect()
          const leftToRight = rf.left + rf.width / 2 <= rt.left + rt.width / 2
          const x1 = (leftToRight ? rf.right : rf.left) - wr.left + wrap.scrollLeft
          const x2 = (leftToRight ? rt.left : rt.right) - wr.left + wrap.scrollLeft
          const y1 = rf.top + rf.height / 2 - wr.top + wrap.scrollTop
          const y2 = rt.top + rt.height / 2 - wr.top + wrap.scrollTop
          const mx = (x1 + x2) / 2
          next.push({ key: `${depId}->${t.id}`, d: `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}` })
        }
      }
      setSize({ w: wrap.scrollWidth, h: wrap.scrollHeight })
      setEdges(next)
    }
    compute()
    window.addEventListener('resize', compute)
    return () => window.removeEventListener('resize', compute)
    // Recompute when the state rev changes — card layout only moves with new data.
  }, [snapshot.rev])

  return (
    <div className="panel taskboard" ref={wrapRef}>
      <div className="panel-title">
        tasks
        <span className={`chip ${snapshot.buildStatus}`}>build: {snapshot.buildStatus}</span>
      </div>
      <div className="columns">
        {COLUMNS.map((col) => (
          <div key={col.key}>
            <div className="col-title">{col.label}</div>
            {tasks
              .filter((t) => t.status === col.key)
              .map((t) => {
                const claimant = t.claimedBy ? (snapshot.sessions[t.claimedBy] ?? null) : null
                return (
                  <div
                    key={t.id}
                    className={`task-card ${t.status}`}
                    ref={(el) => {
                      if (el) cardRefs.current.set(t.id, el)
                      else cardRefs.current.delete(t.id)
                    }}
                  >
                    <div className="task-top">
                      <span>{t.id}</span>
                      <span>{t.area}</span>
                    </div>
                    <div className="task-title">{t.title}</div>
                    {claimant && (
                      <div className="task-claim">
                        <span className="dot" style={{ background: laneColor(snapshot, claimant.id) }} />
                        {claimant.humanName}
                      </div>
                    )}
                    {t.dependsOn.length > 0 && <div className="task-deps">after {t.dependsOn.join(', ')}</div>}
                    {/* Only a green-synced task has commits on live to revert (revert.ts's guard). */}
                    {t.status === 'done' && t.liveSha !== undefined && (
                      <button className="btn danger" onClick={() => void revertTask(t)}>
                        revert
                      </button>
                    )}
                  </div>
                )
              })}
          </div>
        ))}
      </div>
      <svg className="dep-arrows" width={size.w} height={size.h}>
        <defs>
          <marker id="dep-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#9aa3b4" />
          </marker>
        </defs>
        {edges.map((e) => (
          <path key={e.key} d={e.d} markerEnd="url(#dep-arrow)" />
        ))}
      </svg>
    </div>
  )
}
