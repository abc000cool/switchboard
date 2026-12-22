// The command palette: the keyboard way onto a node. An operator watching ten agents
// cannot hunt a disc down with a mouse, so ⌘K / ctrl-K opens one line, filters every
// person, task, contract and leased file by what is typed, and hands the pick to the same
// focus path a click uses — the map moves to the node and the session panel opens on it.
//
// Every key this component reads is read on ITS OWN input, never on the window: the only
// global binding on this board is the one that opens it (app.tsx), which carries a
// modifier. Arrow keys and enter therefore stay the composer's while the composer has the
// caret, which is the whole point of putting them here.
//
// Tier discipline: jumping to a node is not acting on an agent, so the palette is offered
// at both tiers. The one thing it offers that IS control — landing the caret in the
// prompt composer — is stated only where that composer will exist: at the control tier,
// on a session still in contact.

import { useEffect, useRef, useState } from 'react'
import { PALETTE_ROWS, rankRows, stepIndex, type PaletteRow } from '../palette.ts'
import { metaKeyLabel } from '../model.ts'
import type { OperatorTier } from '../session.ts'

const KIND_WORD: Record<PaletteRow['kind'], string> = {
  session: 'person',
  task: 'task',
  contract: 'contract',
  path: 'file',
}

export function CommandPalette({
  rows,
  tier,
  onPick,
  onClose,
}: {
  rows: PaletteRow[]
  tier: OperatorTier
  /** `compose` asks for the caret to land in that session's composer once the panel is up. */
  onPick: (row: PaletteRow, compose: boolean) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const listRef = useRef<HTMLDivElement | null>(null)
  const control = tier.kind === 'control'

  const hits = rankRows(rows, query)
  // A query that shortens the list must not leave the highlight past its end.
  const index = hits.length === 0 ? 0 : Math.min(active, hits.length - 1)
  const chosen = hits[index]

  // The highlighted row is the one enter takes, so it is never the one below the fold.
  useEffect(() => {
    listRef.current?.querySelector('.palette-row.on')?.scrollIntoView({ block: 'nearest' })
  }, [index, query])

  const take = (row: PaletteRow | undefined, compose: boolean): void => {
    if (row === undefined) return
    onPick(row, compose && row.promptable && control)
  }

  return (
    <div className="palette-layer" onPointerDown={onClose}>
      <div className="palette" onPointerDown={(e) => e.stopPropagation()}>
        <input
          className="palette-input"
          type="text"
          autoFocus
          spellCheck={false}
          placeholder="jump to a person, task, contract or file"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setActive(0)
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              setActive(stepIndex(index, e.key === 'ArrowDown' ? 1 : -1, hits.length))
              return
            }
            // An IME fires Enter to COMMIT a candidate, and the browser marks that keydown
            // as composing. Taking it as a pick threw the camera at whatever row happened
            // to be highlighted while somebody was still choosing their characters.
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault()
              take(chosen, e.metaKey || e.ctrlKey)
            }
          }}
        />
        <div className="palette-rows" ref={listRef}>
          {rows.length === 0 && <div className="empty">This board has nothing to jump to yet.</div>}
          {rows.length > 0 && hits.length === 0 && (
            <div className="empty">Nothing on this board matches “{query}”.</div>
          )}
          {hits.map((row, i) => (
            <button
              key={row.nodeId}
              className={`palette-row${i === index ? ' on' : ''}`}
              // Pointer-enter moves the highlight so the mouse and the keys never
              // disagree about which row enter would take.
              onPointerEnter={() => setActive(i)}
              onClick={(e) => take(row, e.metaKey || e.ctrlKey)}
            >
              <span className="palette-kind" style={{ color: row.color }}>
                {KIND_WORD[row.kind]}
              </span>
              <span className="palette-label" style={row.kind === 'session' ? { color: row.color } : undefined}>
                {row.label}
              </span>
              <span className="palette-badge">{row.badge}</span>
              <span className={row.kind === 'path' ? 'palette-sub mono' : 'palette-sub'}>{row.sub}</span>
            </button>
          ))}
        </div>
        <div className="palette-foot">
          <span>↑↓ move · enter opens · esc closes</span>
          {/* Stated only where it is true: the composer exists at the control tier, on a
              session the hub still has contact with. */}
          {control && chosen?.promptable === true && (
            <span className="palette-foot-op">
              {metaKeyLabel()}⏎ opens {chosen.label}'s panel with the caret in the composer
            </span>
          )}
          {tier.kind === 'view' && (
            <span className="palette-foot-tier">
              view-only link: opening a node shows its facts, not its conversation
            </span>
          )}
          {/* A palette that holds more than it shows has to say so, or the twelfth row
              reads as the last thing on the board. */}
          {hits.length === PALETTE_ROWS && <span className="palette-more">first {PALETTE_ROWS} — type to narrow</span>}
        </div>
      </div>
    </div>
  )
}
