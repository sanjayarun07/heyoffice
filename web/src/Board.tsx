import { LayoutGrid, Link2, Maximize2, Minus, MousePointerClick, Plus, StickyNote, Trash2, Undo2, Unlink, X } from 'lucide-react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, type WorkspaceItem } from './api'
import { Thumb } from './Thumb'
import {
  addLink,
  baseName,
  boardDraft,
  BOARD_GRID,
  BOARD_PAD,
  edgePath,
  fitZoom,
  howLabel,
  isNote,
  linkId,
  MAX_NOTE_TEXT,
  MAX_NOTES,
  freeSpot,
  moveKeys,
  pinAll,
  noteKey,
  NOTE_H,
  NOTE_W,
  placeBoard,
  removeKeys,
  type BoardState,
  type Rect,
} from './workspaceLib'

interface Props {
  conversationId: string
  items: WorkspaceItem[]
  /** the board as it was last saved */
  initial: BoardState
  url: (item: WorkspaceItem) => string
  /** the one file selected, for the details under the board; null when none or several */
  onPick: (path: string | null) => void
  /** puts text in the message box for the person to finish */
  onDraft: (text: string) => void
}

const ZOOM_MIN = 0.3
const ZOOM_MAX = 1.5
const SAVE_AFTER_MS = 700
const MAX_UNDO = 40
const newId = (): string => Math.random().toString(36).slice(2, 10).padEnd(8, '0')

/** A function that always calls the newest version of `fn` but never changes itself, so memoised cards are not redrawn for it. */
function useEvent<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn)
  ref.current = fn
  return useCallback((...args: A) => ref.current(...args), [])
}

type Press = React.PointerEvent<HTMLElement>

interface CardHandlers {
  onDown: (e: Press) => void
  onKey: (e: React.KeyboardEvent<HTMLElement>) => void
  wireDown: (e: Press) => void
}

const Handle = ({ at, h }: { at: string; h: CardHandlers }) => (
  <span
    className="bd-handle"
    data-handle={at}
    aria-hidden="true"
    title="Drag to another card to link them"
    onPointerDown={h.wireDown}
  />
)

const Piece = memo(function Piece({ item, src, x, y, on, moving, h }: { item: WorkspaceItem; src: string; x: number; y: number; on: boolean; moving: boolean; h: CardHandlers }) {
  return (
    <div
      role="button"
      tabIndex={0}
      data-key={item.path}
      className={`ws-node bd-card${on ? ' on' : ''}${moving ? ' moving' : ''}`}
      style={{ left: x, top: y }}
      aria-pressed={on}
      aria-label={`${howLabel(item.how)}: ${baseName(item.path)}. Arrow keys move it.`}
      onPointerDown={h.onDown}
      onKeyDown={h.onKey}
    >
      <span className="ws-node-art">
        <Thumb item={item} src={src} />
        <span className="ws-node-kind">{howLabel(item.how)}</span>
      </span>
      <span className="ws-node-name">{baseName(item.path)}</span>
      <Handle at={item.path} h={h} />
    </div>
  )
})

const Note = memo(function Note({
  id,
  text,
  rect,
  on,
  moving,
  focus,
  h,
  onText,
  onFocus,
  onRemove,
}: {
  id: string
  text: string
  rect: Rect
  on: boolean
  moving: boolean
  focus: boolean
  h: CardHandlers
  onText: (id: string, text: string) => void
  onFocus: (key: string) => void
  onRemove: (key: string) => void
}) {
  const key = noteKey(id)
  return (
    <div
      role="group"
      tabIndex={0}
      data-key={key}
      className={`bd-note${on ? ' on' : ''}${moving ? ' moving' : ''}`}
      style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
      aria-label={`Note${text.trim() ? `: ${text.trim().slice(0, 60)}` : ''}. Arrow keys move it, Delete removes it.`}
      onPointerDown={h.onDown}
      onKeyDown={h.onKey}
    >
      <span className="bd-note-head">
        <span>Note</span>
        <button type="button" data-nodrag className="bd-note-x" aria-label="Delete note" onClick={() => onRemove(key)}>
          <X size={14} />
        </button>
      </span>
      <textarea
        value={text}
        maxLength={MAX_NOTE_TEXT}
        placeholder="Write a note"
        aria-label="Note text"
        // a new note is ready to type in
        autoFocus={focus}
        onFocus={() => onFocus(key)}
        onChange={(e) => onText(id, e.target.value)}
      />
      <Handle at={key} h={h} />
    </div>
  )
})

/** The board: every piece of the chat as a card you can move, with notes and links of your own. What you arrange is saved with the chat. */
export const Board = memo(function Board({ conversationId, items, initial, url, onPick, onDraft }: Props) {
  const [board, setBoard] = useState(initial)
  const [sel, setSel] = useState<string[]>([])
  const [selLink, setSelLink] = useState<string | null>(null)
  const [several, setSeveral] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [drag, setDrag] = useState<{ keys: string[]; dx: number; dy: number } | null>(null)
  const [wire, setWire] = useState<{ from: string; x: number; y: number } | null>(null)
  const [saving, setSaving] = useState<'saved' | 'saving' | 'failed'>('saved')
  const [fresh, setFresh] = useState<string | null>(null)
  const [canUndo, setCanUndo] = useState(false)
  const scroller = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLDivElement>(null)

  const placed = useMemo(() => placeBoard(items, board), [items, board])
  const selected = useMemo(() => sel.filter((k) => placed.rects.has(k)), [sel, placed])
  const selectedSet = useMemo(() => new Set(selected), [selected])

  // ---------- saving ----------
  const latest = useRef(board)
  latest.current = board
  const dirty = useRef(false)
  const timer = useRef(0)
  const inFlight = useRef<Promise<unknown>>(Promise.resolve())
  const alive = useRef(true)
  const loaded = useRef(false)
  const flush = useCallback(
    (leaving = false) => {
      window.clearTimeout(timer.current)
      timer.current = 0
      if (!dirty.current) return
      dirty.current = false
      // one save at a time, each sending the board as it is when its turn comes, so an older save never lands last
      inFlight.current = inFlight.current
        .then(() => api.saveBoard(conversationId, latest.current, leaving))
        .then(
          () => {
            if (alive.current && !dirty.current) setSaving('saved')
          },
          () => {
            dirty.current = true
            if (alive.current) setSaving('failed')
          },
        )
    },
    [conversationId],
  )
  useEffect(() => {
    // the board as it arrived is not a change
    if (!loaded.current) {
      loaded.current = true
      return
    }
    dirty.current = true
    setSaving('saving')
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => flush(), SAVE_AFTER_MS)
  }, [board, flush])
  useEffect(() => {
    alive.current = true
    const leaving = (): void => flush(true)
    window.addEventListener('pagehide', leaving)
    return () => {
      alive.current = false
      window.removeEventListener('pagehide', leaving)
      // closing the workspace with a change not yet sent
      flush(true)
    }
  }, [flush])

  // ---------- changes, with undo ----------
  const undo = useRef<BoardState[]>([])
  const commit = useCallback((change: (b: BoardState) => BoardState) => {
    const before = latest.current
    const after = change(before)
    if (after === before) return
    undo.current.push(before)
    if (undo.current.length > MAX_UNDO) undo.current.shift()
    latest.current = after
    setBoard(after)
    setCanUndo(true)
  }, [])
  const undoLast = (): void => {
    const before = undo.current.pop()
    if (!before) return
    latest.current = before
    setBoard(before)
    setCanUndo(undo.current.length > 0)
  }

  // ---------- selection ----------
  const select = (key: string, add: boolean): void => {
    setSelLink(null)
    setSel((had) => (add ? (had.includes(key) ? had.filter((k) => k !== key) : [...had, key]) : [key]))
  }
  const clear = (): void => {
    setSel([])
    setSelLink(null)
  }
  const one = selected.length === 1 && !isNote(selected[0]!) ? selected[0]! : null
  useEffect(() => onPick(one), [one, onPick])

  // ---------- pointer work: at most one redraw a frame ----------
  const frame = useRef(0)
  const queued = useRef<(() => void) | null>(null)
  const soon = (fn: () => void): void => {
    queued.current = fn
    if (frame.current) return
    frame.current = requestAnimationFrame(() => {
      frame.current = 0
      queued.current?.()
      queued.current = null
    })
  }
  useEffect(() => () => cancelAnimationFrame(frame.current), [])
  const point = (e: { clientX: number; clientY: number }): { x: number; y: number } => {
    const box = canvas.current?.getBoundingClientRect()
    return box ? { x: (e.clientX - box.left) / zoom, y: (e.clientY - box.top) / zoom } : { x: 0, y: 0 }
  }
  /**
   * Follows a press from wherever it goes: the window hears the pointer after it has left the card, and when it is
   * let go anywhere on the page.
   */
  const untrack = useRef<(() => void) | null>(null)
  const track = (move: (e: PointerEvent) => void, up: (e: PointerEvent) => void, cancel: () => void): void => {
    untrack.current?.()
    const done = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      untrack.current = null
    }
    const onUp = (e: PointerEvent): void => {
      done()
      up(e)
    }
    const onCancel = (): void => {
      done()
      cancel()
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    untrack.current = done
  }
  useEffect(() => () => untrack.current?.(), [])

  const dragMove = useEvent((p: { key: string; x: number; y: number; moved: boolean; keys: string[] }, e: PointerEvent) => {
    // a small wobble while clicking is not a drag
    if (!p.moved && Math.abs(e.clientX - p.x) + Math.abs(e.clientY - p.y) < 5) return
    p.moved = true
    const dx = (e.clientX - p.x) / zoom
    const dy = (e.clientY - p.y) / zoom
    soon(() => setDrag({ keys: p.keys, dx, dy }))
  })
  const dragUp = useEvent((p: { key: string; x: number; y: number; moved: boolean; keys: string[] }, e: PointerEvent) => {
    queued.current = null
    // judged where the pointer was let go, so a quick drag that reported no movement on the way still counts
    if (!p.moved && Math.abs(e.clientX - p.x) + Math.abs(e.clientY - p.y) < 5) return select(p.key, several || e.shiftKey || e.metaKey || e.ctrlKey)
    const dx = (e.clientX - p.x) / zoom
    const dy = (e.clientY - p.y) / zoom
    commit((b) => moveKeys(b, placed.rects, p.keys, dx, dy))
    setDrag(null)
  })
  const dragCancel = useEvent(() => {
    queued.current = null
    setDrag(null)
  })
  const wireMove = useEvent((e: PointerEvent) => {
    const at = point(e)
    soon(() => setWire((w) => (w ? { ...w, ...at } : w)))
  })
  const wireUp = useEvent((from: string, e: PointerEvent) => {
    queued.current = null
    setWire(null)
    const to = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-key]')?.dataset.key
    if (to && to !== from) commit((b) => addLink(b, from, to))
  })
  const wireCancel = useEvent(() => {
    queued.current = null
    setWire(null)
  })

  const handlers: CardHandlers = {
    onDown: useEvent((e: Press) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return
      if ((e.target as HTMLElement).closest('textarea, [data-handle], [data-nodrag]')) return
      const key = e.currentTarget.dataset.key!
      const p = { key, x: e.clientX, y: e.clientY, moved: false, keys: selectedSet.has(key) ? selected : [key] }
      track(
        (ev) => dragMove(p, ev),
        (ev) => dragUp(p, ev),
        dragCancel,
      )
    }),
    onKey: useEvent((e: React.KeyboardEvent<HTMLElement>) => {
      if ((e.target as HTMLElement).tagName === 'TEXTAREA' || (e.target as HTMLElement).tagName === 'BUTTON') return
      const key = e.currentTarget.dataset.key!
      const step = e.shiftKey ? BOARD_GRID * 4 : BOARD_GRID
      const by: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        select(key, several || e.shiftKey)
      } else if (by[e.key]) {
        e.preventDefault()
        commit((b) => moveKeys(b, placed.rects, selectedSet.has(key) ? selected : [key], by[e.key]![0], by[e.key]![1]))
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && isNote(key)) {
        e.preventDefault()
        removeNotes([key])
      }
    }),
    wireDown: useEvent((e: Press) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return
      e.stopPropagation()
      // the page must not start selecting text while the link is drawn
      e.preventDefault()
      const from = e.currentTarget.dataset.handle!
      setWire({ from, ...point(e) })
      track(wireMove, (ev) => wireUp(from, ev), wireCancel)
    }),
  }
  // the first object is kept: its functions never change, so a card is redrawn only when the card itself changes
  const h = useRef(handlers).current

  // ---------- notes ----------
  const addNote = (): void => {
    const el = scroller.current
    const id = newId()
    // in the middle of what is in view, moved aside if something is already there
    const want = {
      x: Math.max(BOARD_PAD, ((el?.scrollLeft ?? 0) + (el?.clientWidth ?? 600) / 2) / zoom - NOTE_W / 2),
      y: Math.max(BOARD_PAD, ((el?.scrollTop ?? 0) + (el?.clientHeight ?? 400) / 2) / zoom - NOTE_H / 2),
      w: NOTE_W,
      h: NOTE_H,
    }
    const { x, y } = freeSpot(placed.rects, want)
    // the cards stay where they are drawn: a note is the person's own arrangement
    commit((b) => (b.notes.length >= MAX_NOTES ? b : { ...pinAll(b, placed.rects), notes: [...b.notes, { id, x, y, w: NOTE_W, h: NOTE_H, text: '' }] }))
    setSel([noteKey(id)])
    setSelLink(null)
    setFresh(noteKey(id))
  }
  const removeNotes = useEvent((keys: string[]) => {
    commit((b) => removeKeys(b, keys))
    setSel((had) => had.filter((k) => !keys.includes(k)))
  })
  const removeNote = useEvent((key: string) => removeNotes([key]))
  // typing is not an undo step of its own: undo goes back to before the note was touched
  const typed = useRef<string | null>(null)
  const setText = useEvent((id: string, text: string) => {
    const change = (b: BoardState): BoardState => ({ ...b, notes: b.notes.map((n) => (n.id === id ? { ...n, text } : n)) })
    if (typed.current !== id) {
      typed.current = id
      return commit(change)
    }
    setBoard(change)
  })
  const focusNote = useEvent((key: string) => {
    typed.current = null
    setSelLink(null)
    setSel((had) => (had.length === 1 && had[0] === key ? had : [key]))
  })

  // ---------- links ----------
  const pair = selected.length === 2 ? selected : null
  const pairLink = pair ? board.links.find((l) => (l.from === pair[0] && l.to === pair[1]) || (l.from === pair[1] && l.to === pair[0])) : undefined
  const dropLink = (id: string): void => {
    commit((b) => ({ ...b, links: b.links.filter((l) => linkId(l) !== id) }))
    setSelLink(null)
  }

  // ---------- view ----------
  const rectOf = (key: string): Rect | undefined => {
    const r = placed.rects.get(key)
    if (!r || !drag || !drag.keys.includes(key)) return r
    return { ...r, x: Math.max(0, r.x + drag.dx), y: Math.max(0, r.y + drag.dy) }
  }
  const fit = (): void => {
    const el = scroller.current
    if (!el) return
    setZoom(fitZoom(placed.extent, { w: el.clientWidth, h: el.clientHeight }))
    el.scrollTo({ left: 0, top: 0 })
  }
  const step = (by: number): void => setZoom((z) => Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z + by)) * 10) / 10)
  const tidy = (): void => {
    commit((b) => (Object.keys(b.pos).length ? { ...b, pos: {} } : b))
    scroller.current?.scrollTo({ left: 0, top: 0 })
  }
  const ground = (e: React.PointerEvent<HTMLElement>): void => {
    if (e.target === e.currentTarget) clear()
  }

  const untouched = !Object.keys(board.pos).length && !board.notes.length && !board.links.length
  const noteCount = selected.filter(isNote).length
  const showBar = selLink !== null || selected.length >= 2 || noteCount > 0
  const from = wire ? rectOf(wire.from) : undefined

  return (
    <div
      className="bd"
      onMouseDown={(e) => {
        // shift-click adds a card to the selection; without this the browser also selects the page's text up to it
        if (e.shiftKey && !(e.target as HTMLElement).closest('textarea')) e.preventDefault()
      }}
    >
      <div className="preview-body ws-board bd-scroll" ref={scroller}>
        <div className="bd-size" style={{ width: placed.width * zoom, height: placed.height * zoom }} onPointerDown={ground}>
          <div className="bd-canvas" ref={canvas} style={{ width: placed.width, height: placed.height, transform: `scale(${zoom})` }} onPointerDown={ground}>
            <svg className="ws-edges bd-edges" width={placed.width} height={placed.height}>
              {placed.made.map((l) => {
                const a = rectOf(l.from)
                const b = rectOf(l.to)
                if (!a || !b) return null
                return <path key={linkId(l)} className={selectedSet.has(l.from) || selectedSet.has(l.to) ? 'lit' : ''} d={edgePath(a, b)} aria-hidden="true" />
              })}
              {placed.links.map((l) => {
                const a = rectOf(l.from)
                const b = rectOf(l.to)
                if (!a || !b) return null
                const id = linkId(l)
                const d = edgePath(a, b)
                return (
                  <g key={`hand:${id}`}>
                    <path className={`hand${selLink === id ? ' on' : ''}`} d={d} aria-hidden="true" />
                    {/* a wide, unseen line over the thin one, so it can be clicked */}
                    <path
                      className="hit"
                      d={d}
                      onClick={() => {
                        setSel([])
                        setSelLink(id)
                      }}
                    />
                  </g>
                )
              })}
              {wire && from && <path className="hand wire" d={`M${from.x + from.w},${from.y + from.h / 2} L${wire.x},${wire.y}`} aria-hidden="true" />}
            </svg>
            {items.map((item) => {
              const r = rectOf(item.path)
              if (!r) return null
              return <Piece key={item.path} item={item} src={url(item)} x={r.x} y={r.y} on={selectedSet.has(item.path)} moving={!!drag && drag.keys.includes(item.path)} h={h} />
            })}
            {board.notes.map((n) => {
              const key = noteKey(n.id)
              const r = rectOf(key)
              if (!r) return null
              return (
                <Note
                  key={key}
                  id={n.id}
                  text={n.text}
                  rect={r}
                  on={selectedSet.has(key)}
                  moving={!!drag && drag.keys.includes(key)}
                  focus={fresh === key}
                  h={h}
                  onText={setText}
                  onFocus={focusNote}
                  onRemove={removeNote}
                />
              )
            })}
          </div>
        </div>
      </div>

      <div className="bd-tools" role="toolbar" aria-label="Board">
        <button className="bd-tool" onClick={addNote} disabled={board.notes.length >= MAX_NOTES} aria-label="Add a note" title="Add a note">
          <StickyNote size={16} aria-hidden="true" />
          <span>Note</span>
        </button>
        <button className={`bd-tool${several ? ' on' : ''}`} aria-pressed={several} onClick={() => setSeveral((v) => !v)} aria-label="Select several" title="Select several: each card you click is added. Shift-click does the same.">
          <MousePointerClick size={16} aria-hidden="true" />
          <span>Select</span>
        </button>
        <button className="bd-tool" onClick={tidy} disabled={!Object.keys(board.pos).length} aria-label="Tidy" title="Put the cards back in their automatic places. Notes and links stay.">
          <LayoutGrid size={16} aria-hidden="true" />
          <span>Tidy</span>
        </button>
        <button className="bd-tool" onClick={undoLast} disabled={!canUndo} aria-label="Undo" title="Undo the last change">
          <Undo2 size={16} aria-hidden="true" />
          <span>Undo</span>
        </button>
      </div>

      <div className="bd-zoom" role="group" aria-label="Zoom">
        <button className="bd-tool icon" onClick={() => step(-0.1)} disabled={zoom <= ZOOM_MIN} aria-label="Zoom out">
          <Minus size={16} />
        </button>
        <span className="bd-zoom-value" aria-live="polite">
          {Math.round(zoom * 100)}%
        </span>
        <button className="bd-tool icon" onClick={() => step(0.1)} disabled={zoom >= ZOOM_MAX} aria-label="Zoom in">
          <Plus size={16} />
        </button>
        <button className="bd-tool icon" onClick={fit} aria-label="Fit everything in view" title="Fit everything in view">
          <Maximize2 size={16} />
        </button>
      </div>

      {saving === 'failed' ? (
        <p className="bd-status" role="alert">
          Not saved.
          <button
            className="text-btn"
            onClick={() => {
              setSaving('saving')
              flush()
            }}
          >
            Try again
          </button>
        </p>
      ) : untouched && !showBar ? (
        <p className="bd-status">Drag cards to arrange them. Drag the dot on a card to another card to link them.</p>
      ) : null}

      {showBar && (
        <div className="bd-bar" role="group" aria-label="Selection">
          {selLink !== null ? (
            <>
              <span className="bd-bar-count">Link</span>
              <button className="bd-tool icon" onClick={clear} aria-label="Clear selection" title="Clear selection">
                <X size={16} />
              </button>
              <button className="bd-tool" onClick={() => dropLink(selLink)}>
                <Unlink size={16} aria-hidden="true" />
                <span>Remove link</span>
              </button>
            </>
          ) : (
            <>
              <span className="bd-bar-count">{selected.length} selected</span>
              <button className="bd-tool icon" onClick={clear} aria-label="Clear selection" title="Clear selection">
                <X size={16} />
              </button>
              <button className="bd-tool primary" onClick={() => onDraft(boardDraft(selected, board))}>
                <span>Use in chat</span>
              </button>
              {pair && !pairLink && (
                <button className="bd-tool" onClick={() => commit((b) => addLink(b, pair[0]!, pair[1]!))}>
                  <Link2 size={16} aria-hidden="true" />
                  <span>Link</span>
                </button>
              )}
              {pairLink && (
                <button className="bd-tool" onClick={() => dropLink(linkId(pairLink))}>
                  <Unlink size={16} aria-hidden="true" />
                  <span>Unlink</span>
                </button>
              )}
              {noteCount > 0 && (
                <button className="bd-tool" onClick={() => removeNotes(selected.filter(isNote))}>
                  <Trash2 size={16} aria-hidden="true" />
                  <span>{noteCount > 1 ? 'Delete notes' : 'Delete note'}</span>
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
})
