// Legend: what each shape on the map means. Shape and word carry the state; color only
// ever repeats what the shape already said (spec §24, projector legibility).

const NODE_ROWS: { glyph: string; title: string; body: string }[] = [
  { glyph: '●', title: 'session', body: 'one human’s agent — per-human color, ring pulses while active, dashed when stale, hollow when gone' },
  { glyph: '■', title: 'task', body: 'hollow open · ▶ in progress · ▬ blocked · ✓ done' },
  { glyph: '◆', title: 'contract', body: 'hollow proposed · solid agreed · dotted implemented · split changed' },
  { glyph: '▭', title: 'path', body: 'a repo file — solid while leased, hollow while free' },
]

const EDGE_ROWS: { cls: string; title: string; body: string }[] = [
  { cls: 'edge-claims', title: 'claims', body: 'session → task, flowing while the task runs' },
  { cls: 'edge-depends', title: 'depends on', body: 'task → task, arrow points at the dependent' },
  { cls: 'edge-holds', title: 'holds lease', body: 'session → path' },
  { cls: 'edge-defines', title: 'defines / consumes', body: 'contract → path' },
  { cls: 'edge-conflict', title: 'conflict', body: 'two sessions named by a denial or semantic conflict' },
]

export function Legend() {
  return (
    <div className="panel legend">
      <div className="panel-title">legend</div>
      <div className="legend-body">
        {NODE_ROWS.map((r) => (
          <div className="legend-row" key={r.title}>
            <span className={`legend-glyph ${r.title}`}>{r.glyph}</span>
            <span>
              <b>{r.title}</b> — {r.body}
            </span>
          </div>
        ))}
        {EDGE_ROWS.map((r) => (
          <div className="legend-row" key={r.title}>
            <svg width={34} height={12} className="legend-edge">
              <path className={`edge ${r.cls}`} d="M 1 6 L 33 6" />
            </svg>
            <span>
              <b>{r.title}</b> — {r.body}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}
