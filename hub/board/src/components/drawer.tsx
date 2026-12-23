// The session panel (docs/MULTIPLAYER.md §§1–3): clicking a session node docks this
// drawer over the right edge — the agent's conversation streaming live, a prompt
// composer that queues the operator's words for the end of the session's turn, and the same
// facts and controls the pinned session card used to carry.
//
// Tier discipline: the transcript fetch, the turn stream and the composer exist at the
// CONTROL tier alone. At view tier the drawer opens on the facts, states once why the
// rest is absent, and lists the session's board prompts without their text — and no request it makes carries the op token, because it makes
// none of those requests.
//
// The conversation scroller follows the newest turn only while the human is already at
// the bottom; scrolling up is how a human reads history, and the board never yanks the
// scrollback out from under them (a `jump to newest` chip is the way back).

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { OperatorPrompt } from '../../../src/types.ts'
import {
  fetchTranscript,
  fmtClock,
  laneColor,
  postPrompt,
  postResumeCancel,
  sessionStreamUrl,
  useServerNow,
  type BoardSnapshot,
} from '../model.ts'
import {
  controlGate,
  getSessionDraft,
  mergeTurns,
  orderConversation,
  pendingMark,
  pendingStatusText,
  promptDetailText,
  promptMark,
  promptStatusText,
  promptsFor,
  readTurns,
  reconcilePending,
  resumeCommand,
  resumeControlState,
  setSessionDraft,
  toolChip,
  type OperatorTier,
  type PendingPrompt,
  type TranscriptTurn,
} from '../session.ts'
import { ConfirmAction, SessionBody } from './card.tsx'

/** How close to the bottom (px) still counts as "following the conversation". */
const STICK_SLOP_PX = 40

/**
 * The tool uses of one turn. A chip with no excerpt is a plain span — the repo is on the
 * default `summary` detail and there is nothing behind the chip to open. A chip carrying
 * an excerpt (`"transcriptDetail": "verbose"`) becomes a native `<details>`: collapsed by
 * default, because output belongs where an operator can reach it without the conversation
 * turning into a wall of build logs.
 */
function ToolChips({ tools }: { tools: TranscriptTurn['tools'] }) {
  if (tools.length === 0) return null
  return (
    <div className="turn-tools">
      {tools.map((t, i) => {
        const chip = toolChip(t)
        const key = `${i}-${t.name}`
        if (t.excerpt === undefined) {
          return (
            <span className="tool-chip" key={key} title={chip.title}>
              {chip.label}
            </span>
          )
        }
        return (
          <details className="tool-detail" key={key}>
            <summary className="tool-chip open-able" title={chip.title}>
              <span className="tool-caret" aria-hidden="true">
                ▸
              </span>
              {chip.label}
            </summary>
            {/* Escaped by React, never dangerouslySetInnerHTML: this is program output
                from someone else's machine and it is displayed, never interpreted. */}
            <pre className="tool-result">{t.excerpt}</pre>
          </details>
        )
      })}
    </div>
  )
}

export function TurnRow({ turn, humanName, color }: { turn: TranscriptTurn; humanName: string; color: string }) {
  const isUser = turn.role === 'user'
  return (
    <div className={`turn ${turn.role}`}>
      <div className="turn-head">
        <span className="turn-who" style={isUser ? { color } : undefined}>
          {isUser ? humanName : 'agent'}
        </span>
        <span className="turn-at">{fmtClock(turn.at)}</span>
      </div>
      {turn.text !== '' && <div className="turn-text">{turn.text}</div>}
      <ToolChips tools={turn.tools} />
    </div>
  )
}

function PromptRow({ prompt }: { prompt: OperatorPrompt }) {
  const detail = promptDetailText(prompt)
  return (
    <div className={`prompt-row ${prompt.delivered ? 'delivered' : 'pending'}`}>
      <div className="turn-head">
        <span className="turn-who">{prompt.operator} · board</span>
        <span className="turn-at">{fmtClock(prompt.at)}</span>
      </div>
      {/* The hub refuses an empty prompt, so an empty one here is a withheld one: the
          stream of a view link carries who, when and how it went (http/board.ts). */}
      {prompt.text === '' ? (
        <div className="turn-text withheld">text shown to operators only</div>
      ) : (
        <div className="turn-text">{prompt.text}</div>
      )}
      <div className="prompt-status">
        {promptMark(prompt)} {promptStatusText(prompt)}
      </div>
      {/* The daemon's own account of the run (MULTIPLAYER §7: nothing sits pending) —
          its words, not the board's, and escaped by React like any other machine text. */}
      {detail !== null && <div className="prompt-detail">{detail}</div>}
    </div>
  )
}

/**
 * A prompt this browser has sent that the snapshot has not carried back yet. It sits
 * where the queue's own row will sit, in the same shape, so the row does not move when
 * the frame lands and replaces it — the operator sees one row settle, not two appear.
 *
 * A failed send keeps its words and offers them again. Nothing an operator typed is
 * thrown away by an error on this board.
 */
function PendingRow({
  prompt,
  waitedMs,
  onRetry,
  onDiscard,
}: {
  prompt: PendingPrompt
  waitedMs: number
  onRetry: () => void
  onDiscard: () => void
}) {
  const failed = prompt.phase === 'failed'
  return (
    <div className={`prompt-row local ${failed ? 'failed' : 'pending'}`}>
      <div className="turn-head">
        <span className="turn-who">{prompt.operator} · board</span>
        <span className="turn-at">{fmtClock(prompt.at)}</span>
      </div>
      <div className="turn-text">{prompt.text}</div>
      <div className="prompt-status">
        {pendingMark(prompt)} {pendingStatusText(prompt, waitedMs)}
      </div>
      {failed && (
        <>
          {/* The hub's own words for the refusal, not a paraphrase of them. */}
          {prompt.error !== undefined && prompt.error !== '' && <div className="prompt-detail">{prompt.error}</div>}
          <div className="prompt-again">
            <button className="btn" onClick={onRetry}>
              send it again
            </button>
            <button className="btn ghost" onClick={onDiscard}>
              discard
            </button>
          </div>
        </>
      )}
    </div>
  )
}

/**
 * The conversation pane: ring fetch on open, then the per-session SSE topic. The
 * `after` cursor ties the two together — the stream replays anything the fetch missed.
 */
function Conversation({
  sessionId,
  humanName,
  color,
  prompts,
  pending,
  nowSrv,
  onRetry,
  onDiscard,
  onResumable,
}: {
  sessionId: string
  humanName: string
  color: string
  prompts: OperatorPrompt[]
  /** Sent from this browser, not yet in the snapshot (session.ts). */
  pending: PendingPrompt[]
  nowSrv: number
  onRetry: (key: string) => void
  onDiscard: (key: string) => void
  /** The hub reports whether this clone runs a daemon that can wake an ended session. */
  onResumable?: (resumable: boolean) => void
}) {
  const [turns, setTurns] = useState<TranscriptTurn[]>([])
  const [phase, setPhase] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [loadError, setLoadError] = useState('')
  const [streamUp, setStreamUp] = useState(true)
  const [stuck, setStuck] = useState(true)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const stuckRef = useRef(true)
  stuckRef.current = stuck

  useEffect(() => {
    let closed = false
    let es: EventSource | null = null
    setTurns([])
    setPhase('loading')
    setStuck(true)

    void fetchTranscript(sessionId).then((res) => {
      if (closed) return
      if (!res.ok) {
        setLoadError(res.error)
        setPhase('failed')
        return
      }
      setTurns(res.turns)
      onResumable?.(res.resumable)
      setPhase('ready')
      const after = res.turns.length > 0 ? (res.turns[res.turns.length - 1] as TranscriptTurn).seq : -1
      es = new EventSource(sessionStreamUrl(sessionId, after))
      es.onopen = () => setStreamUp(true)
      es.onerror = () => setStreamUp(false)
      es.addEventListener('turn', (ev) => {
        try {
          const fresh = readTurns(JSON.parse((ev as MessageEvent<string>).data))
          if (fresh.length > 0) setTurns((cur) => mergeTurns(cur, fresh))
        } catch {
          // a malformed frame is dropped; the next one stands alone
        }
      })
    })
    return () => {
      closed = true
      es?.close()
    }
  }, [sessionId])

  const last = turns[turns.length - 1]
  // A prompt row also GROWS in place: a resume report adds the state line and the daemon's
  // own detail to a row already on screen (§7, §8), so the resume states count as new
  // content — without them the pane stops following exactly when a run is being stopped.
  const resumeKey = prompts.map((p) => p.resume?.state ?? '-').join('')
  // A locally-held row is content too: it appears the instant the operator sends, and a
  // pane that did not follow it would drop their own words below the fold.
  const pendingKey = pending.map((p) => p.phase).join('')
  const scrollKey = `${turns.length}:${last?.seq ?? -1}:${prompts.length}:${prompts.filter((p) => p.delivered).length}:${resumeKey}:${pendingKey}`
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && stuckRef.current) el.scrollTop = el.scrollHeight
  }, [scrollKey, phase])

  return (
    <div className="convo">
      <div
        className="convo-scroll"
        ref={scrollRef}
        onScroll={() => {
          const el = scrollRef.current
          if (!el) return
          setStuck(el.scrollHeight - el.scrollTop - el.clientHeight < STICK_SLOP_PX)
        }}
      >
        {phase === 'loading' && <div className="convo-note">loading the conversation…</div>}
        {/* A failed transcript load loses the TURNS, nothing else. The prompt rows below
            come from the snapshot and from this browser's own sends — an early return
            here used to hide every one of them, including a failed send whose retry and
            discard buttons were the only way to act on it. */}
        {phase === 'failed' && <div className="convo-note">{loadError}</div>}
        {phase === 'ready' && turns.length === 0 && prompts.length === 0 && pending.length === 0 && (
          <div className="convo-note">
            No turns reported yet. They arrive as {humanName}'s session runs; a repo can also turn transcripts off
            (`"transcripts": false` in .switchboard/config.json).
          </div>
        )}
        {orderConversation(turns, prompts).map((entry) =>
          entry.kind === 'turn' ? (
            <TurnRow key={`t:${entry.turn.seq}`} turn={entry.turn} humanName={humanName} color={color} />
          ) : (
            <PromptRow key={`p:${entry.prompt.id}`} prompt={entry.prompt} />
          ),
        )}
        {pending.map((p) => (
          <PendingRow
            key={p.key}
            prompt={p}
            waitedMs={nowSrv - p.at}
            onRetry={() => onRetry(p.key)}
            onDiscard={() => onDiscard(p.key)}
          />
        ))}
      </div>
      {!stuck && (
        <button
          className="btn jump-newest"
          onClick={() => {
            setStuck(true)
            const el = scrollRef.current
            if (el) el.scrollTop = el.scrollHeight
          }}
        >
          ↓ jump to newest
        </button>
      )}
      {!streamUp && <div className="convo-net">the turn stream dropped — reconnecting</div>}
    </div>
  )
}

/** Keeps unsent prompt text per session when the drawer closes or switches sessions. */
const sessionDrafts = new Map<string, string>()

/**
 * The prompt composer. It hands the words to the drawer and clears in the same tick: the
 * row that carries them from there is already on screen (PendingRow), so the operator can
 * type the next prompt while the first is still on the wire, and nothing is riding on this
 * textarea's contents by the time it empties. Whether the send landed is the row's news to
 * report, and it reports it in either direction.
 */
function Composer({
  sessionId,
  humanName,
  composeSeq,
  armed,
  onSend,
}: {
  sessionId: string
  humanName: string
  /** Bumped when the caret was asked for from outside — the command palette's ⌘⏎. */
  composeSeq: number
  /** True only while that request names THIS session. */
  armed: boolean
  onSend: (text: string) => void
}) {
  const [draft, setDraft] = useState(() => getSessionDraft(sessionDrafts, sessionId))
  const boxRef = useRef<HTMLTextAreaElement | null>(null)

  const updateDraft = (next: string): void => {
    setSessionDraft(sessionDrafts, sessionId, next)
    setDraft(next)
  }

  // Only on a bump that names this session: the drawer opens over a graph a person may be
  // reading, and a panel that steals the caret on sight steals their next keystroke too.
  useEffect(() => {
    if (armed) boxRef.current?.focus()
  }, [composeSeq, armed])

  const send = (): void => {
    const text = draft.trim()
    if (text === '') return
    updateDraft('')
    onSend(text)
  }

  return (
    <div className="composer">
      <textarea
        ref={boxRef}
        rows={2}
        placeholder={`prompt for ${humanName}'s agent — sent in your name`}
        value={draft}
        onChange={(e) => updateDraft(e.target.value)}
        onKeyDown={(e) => {
          // isComposing: an IME uses Enter to commit the characters being chosen. Without
          // this an operator typing Japanese, Chinese or Korean cannot write a prompt at
          // all — the first commit key sends the raw reading to the agent and empties the
          // box.
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            send()
          }
        }}
      />
      <div className="composer-foot">
        <span className="composer-hint">enter sends · shift+enter for a new line</span>
        <button className="btn" disabled={draft.trim() === ''} onClick={send}>
          send prompt
        </button>
      </div>
    </div>
  )
}

/**
 * Stopping a resume (MULTIPLAYER §8). A resume is someone's agent working on someone
 * else's laptop, so this takes the same two steps every destructive control on this board
 * takes: the consequence stated in full, then a separate confirm. It asks for no typed
 * reason because the §8 wire carries none — a box whose words the hub drops is a lie
 * about what was recorded.
 *
 * `ok` from the hub means the hub holds the stop, not that the process is dead: the daemon
 * takes it on its next poll and the run ends when the daemon reports it. Both sentences
 * below say so rather than claiming the kill has happened.
 */
function ResumeCancelControl({
  sessionId,
  humanName,
  machine,
  state,
}: {
  sessionId: string
  humanName: string
  machine: string
  state: 'started' | 'handed_off' | 'cancelling'
}) {
  if (state === 'cancelling') {
    return (
      <div className="drawer-resume cancelling">
        <div className="drawer-resume-head">
          <span className="resume-mark" aria-hidden="true">
            ⟳
          </span>
          Cancelling: the hub is holding the stop for {machine}'s daemon, which takes it on its next poll. The run ends
          when the daemon reports the kill.
        </div>
      </div>
    )
  }
  return (
    <div className="drawer-resume">
      <div className="drawer-resume-head">
        <span className="resume-mark" aria-hidden="true">
          ⟳
        </span>
        {state === 'started'
          ? `${humanName}'s session is running under claude --resume on ${machine}.`
          : `${machine}'s switchboard serve daemon has the words and has not reported the run yet.`}
      </div>
      <ConfirmAction
        label="stop this resume"
        warning={`Confirming asks ${machine}'s daemon to kill the claude --resume process it is running (SIGTERM, then SIGKILL). Edits that run already micro-committed stay on the session branch; whatever it is part-way through is lost, and ${humanName}'s agent is told that you stopped it.`}
        confirmLabel="confirm stop"
        successText="The hub has the stop; the daemon takes it on its next poll."
        requireReason={false}
        run={() => postResumeCancel(sessionId)}
      />
    </div>
  )
}

export function SessionDrawer({
  snapshot,
  sessionId,
  clockOffset,
  tier,
  composeSeq = 0,
  composeFor = null,
  onClose,
}: {
  snapshot: BoardSnapshot
  sessionId: string
  /** This panel ages by itself — a lease TTL, a pull counter, a send waiting on its frame. */
  clockOffset: number
  tier: OperatorTier
  /** Bumped when the command palette asked for the caret in this session's composer. */
  composeSeq?: number
  /** Session id the compose request named, so a draft and the caret stay with one agent. */
  composeFor?: string | null
  onClose: () => void
}) {
  const nowSrv = useServerNow(clockOffset)
  const s = snapshot.sessions[sessionId]
  const color = laneColor(snapshot, sessionId)
  const gate = controlGate(tier)
  const prompts = promptsFor(snapshot.prompts, sessionId)
  const ended = s !== undefined && s.status === 'gone'
  // Sends this browser has made that the snapshot has not carried back yet. Keyed by
  // session rather than scoped to the open one, so moving the panel from one session to
  // another while a send is in flight — or after one failed — does not throw away the
  // record of what was typed. Closing the panel does, which is a person dismissing it.
  const [pending, setPending] = useState<PendingPrompt[]>([])
  const minePending = pending.filter((p) => p.sessionId === sessionId)

  // The hub's queue is the authority the moment it carries the prompt; the local row
  // stands down as its own replacement arrives, in the same frame.
  useEffect(() => {
    setPending((cur) => reconcilePending(cur, snapshot.prompts))
  }, [snapshot.prompts])

  const deliver = (key: string, text: string): void => {
    void postPrompt(sessionId, text).then((res) => {
      setPending((cur) =>
        cur.map((p) =>
          p.key !== key
            ? p
            : res.ok
              ? { ...p, phase: 'queued', ...(res.id !== undefined ? { promptId: res.id } : {}) }
              : { ...p, phase: 'failed', error: res.error ?? 'The hub did not accept the prompt.' },
        ),
      )
    })
  }

  const send = (text: string): void => {
    // The operator name is the one the hub verified for this link, so the row is
    // attributed exactly as the queue's own row will be.
    const operator = tier.kind === 'control' ? tier.operator : ''
    const key = `local-${nowSrv}-${Math.random().toString(36).slice(2, 8)}`
    setPending((cur) => [...cur, { key, sessionId, operator, text, at: nowSrv, phase: 'sending' }])
    deliver(key, text)
  }
  // Set from the control-tier transcript read: whether this clone runs a resident
  // daemon that can wake an ended session (MULTIPLAYER §3.3).
  const [resumable, setResumable] = useState(false)
  // A resume the operator can still stop (MULTIPLAYER §8). Read off the ordinary snapshot,
  // so `cancelling` and `cancelled` arrive by the same frame that moves everything else.
  // Not gated on `ended`: a resumed run re-registers its session through SessionStart, so
  // the session it is stopping is usually active again by the time this renders.
  const resumeState = resumeControlState(prompts)

  return (
    <div className={`panel drawer${gate !== null ? ' gated' : ''}`} style={{ borderTopColor: color }}>
      <div className="drawer-head">
        <span className="crew-dot" style={{ background: color }} />
        <span className="drawer-name" style={{ color }}>
          {s?.humanName ?? sessionId.slice(0, 8)}
        </span>
        <span className="drawer-sub">{s ? `${s.status} · ${s.machine}` : 'not in the snapshot'}</span>
        <button className="card-x" title="close the session panel" onClick={onClose}>
          ✕
        </button>
      </div>

      <div className="drawer-facts">
        <SessionBody
          snapshot={snapshot}
          sessionId={sessionId}
          nowSrv={nowSrv}
          interactive={true}
          tier={tier}
          compact={gate === null}
        />
      </div>

      {gate !== null ? (
        <div className="drawer-gate">
          <div className="drawer-gate-title">conversation &amp; controls</div>
          {gate}
          {prompts.length > 0 && (
            <div className="drawer-prompts">
              <div className="drawer-gate-title">prompts from the board</div>
              {prompts.map((p) => (
                <PromptRow key={p.id} prompt={p} />
              ))}
            </div>
          )}
        </div>
      ) : (
        <>
          {/* The seam between the facts block and the transcript, named — a cold viewer
              otherwise reads one undifferentiated column. `live` only while the session
              can still produce turns. */}
          <div className="drawer-strip">conversation{ended || s === undefined ? '' : ' · live'}</div>
          {s !== undefined && (
            <Conversation
              sessionId={sessionId}
              humanName={s.humanName}
              color={color}
              prompts={prompts}
              pending={minePending}
              nowSrv={nowSrv}
              onRetry={(key) => {
                const p = pending.find((q) => q.key === key)
                if (p === undefined) return
                setPending((cur) => cur.map((q) => (q.key === key ? { ...q, phase: 'sending' } : q)))
                deliver(key, p.text)
              }}
              onDiscard={(key) => setPending((cur) => cur.filter((q) => q.key !== key))}
              onResumable={setResumable}
            />
          )}
          {s !== undefined && resumeState.kind !== 'none' && (
            <ResumeCancelControl
              sessionId={sessionId}
              humanName={s.humanName}
              machine={s.machine}
              state={resumeState.kind === 'cancelling' ? 'cancelling' : resumeState.started ? 'started' : 'handed_off'}
            />
          )}
          {/* An ended session is not driven (MULTIPLAYER §3): the panel states the end
              and offers the resume command instead of a composer that would queue into
              nothing. */}
          {ended && resumable && s !== undefined ? (
            <>
              <div className="drawer-ended">
                This session has ended. {s.machine} runs a switchboard serve daemon, so a prompt sent here wakes it with{' '}
                <code className="mono">claude --resume</code>.
              </div>
              <Composer
                key={s.id}
                sessionId={s.id}
                humanName={s.humanName}
                composeSeq={composeSeq}
                armed={composeFor === s.id}
                onSend={send}
              />
            </>
          ) : ended || s === undefined ? (
            <div className="drawer-ended">
              This session has ended; a queued prompt would have no hook to ride.
              {s !== undefined && (
                <>
                  {' '}
                  On {s.machine}, <code className="mono">{resumeCommand(sessionId)}</code> picks it back up, and{' '}
                  <code className="mono">switchboard serve</code> there lets the board wake it directly.
                </>
              )}
            </div>
          ) : (
            <Composer
              key={s.id}
              sessionId={s.id}
              humanName={s.humanName}
              composeSeq={composeSeq}
              armed={composeFor === s.id}
              onSend={send}
            />
          )}
        </>
      )}
    </div>
  )
}
