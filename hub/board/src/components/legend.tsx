// The key: how to read the map, in plain words for someone seeing it cold. The precise
// domain term rides in parentheses after the plain one, so the vocabulary the docs and
// notices use is one glance away. Shape and word carry every state; color only ever
// repeats what a shape already said (spec §24, projector legibility).

const NODE_ROWS: { glyph: string; title: string; body: string }[] = [
  {
    glyph: '●',
    title: 'person',
    body: 'one teammate’s coding agent (a session) — pulsing ring: working right now · dashed ring: out of contact · outline only: gone',
  },
  {
    glyph: '■',
    title: 'task',
    body: 'a piece of work — outline: open for anyone · ▶ someone is on it · ▬ blocked · ✓ done',
  },
  {
    glyph: '◆',
    title: 'contract',
    body: 'a shared interface (an API shape, type or prop) the sessions that touch it must agree on',
  },
  {
    glyph: '▭',
    title: 'file',
    body: 'a repo path — filled: someone is holding it (a lease) · outline: free to edit · dashed second outline: another session is also editing under its lease (an overlap)',
  },
]

const EDGE_ROWS: { cls: string; title: string; body: string }[] = [
  {
    cls: 'edge-claims',
    title: 'working on',
    body: 'links a person to their task (a claim); the dashes march while it runs',
  },
  {
    cls: 'edge-depends',
    title: 'waits for',
    body: 'task order (depends on); the arrow points at the task that must wait',
  },
  // "Told to wait" was the pre-ladder guarantee; on an advisory hub (the default) an
  // overlap is recorded and adjudicated instead, so the body states what every mode does.
  {
    cls: 'edge-holds',
    title: 'holding this file',
    body: 'the person has the file leased; another session editing it is recorded on the lease, and refused when the hub runs strict leases or holds evidence against the pair',
  },
  { cls: 'edge-defines', title: 'contract wiring', body: 'where an interface is defined and which files consume it' },
  {
    cls: 'edge-conflict',
    title: 'collision',
    body: 'two agents just reached for the same thing (a denial); fades after ~25s',
  },
]

export function Legend() {
  return (
    <div className="panel legend">
      <div className="panel-title">how to read the map</div>
      <div className="legend-body">
        <div className="legend-intro">
          The <b>shape</b> says what a thing is, the small <b>word</b> under it says its state, and the <b>colour</b>{' '}
          says whose it is — each person gets one colour that marks everything they hold.
        </div>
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
