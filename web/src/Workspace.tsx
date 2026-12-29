import { ArrowDown, ArrowUp, Download, Film, Plus, RotateCw, Trash2, X } from 'lucide-react'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { api, type WorkspaceItem } from './api'
import { Board } from './Board'
import { Thumb } from './Thumb'
import { baseName, cutRequest, howLabel, type BoardState, type Cut } from './workspaceLib'

type View = 'board' | 'timeline' | 'assets'

interface Props {
  conversationId: string
  /** changes when the chat's files change, so the list is fetched again */
  version: number
  running: boolean
  onClose: () => void
  /** sends a message to this chat; false when it could not be sent */
  onSend: (text: string) => Promise<boolean>
  /** puts text in the message box for the person to finish */
  onDraft: (text: string) => void
}

const clock = (s: number): string => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`

/** The pictures, clips and sounds of a chat: as a board of what was made from what, as a timeline to cut, and as a list. */
export const Workspace = memo(function Workspace({ conversationId, version, running, onClose, onSend, onDraft }: Props) {
  const [view, setView] = useState<View>('board')
  const [items, setItems] = useState<WorkspaceItem[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [picked, setPicked] = useState<string | null>(null)
  /** the board as it was saved, read once: after that the board on screen is the one being edited */
  const [board, setBoard] = useState<BoardState | null>(null)

  useEffect(() => {
    const gone = new AbortController()
    api
      .workspace(conversationId, gone.signal)
      .then((r) => {
        setItems(r.items)
        setBoard((had) => had ?? r.board)
        setError(null)
      })
      .catch((err: Error) => {
        if (!gone.signal.aborted) setError(err.message)
      })
    return () => gone.abort()
  }, [conversationId, version, attempt])

  const url = (item: WorkspaceItem): string => api.fileUrl(conversationId, item.path, item.mtime)
  const selected = items?.find((i) => i.path === picked) ?? null

  return (
    <aside className="preview workspace" aria-label="Workspace">
      <header className="preview-head">
        <div className="ws-tabs" role="tablist" aria-label="Workspace view">
          {(['board', 'timeline', 'assets'] as View[]).map((v) => (
            <button key={v} role="tab" aria-selected={v === view} className={`ws-tab${v === view ? ' on' : ''}`} onClick={() => setView(v)}>
              {v === 'board' ? 'Board' : v === 'timeline' ? 'Timeline' : 'Assets'}
            </button>
          ))}
        </div>
        <span className="preview-title" />
        <button className="icon-btn" aria-label="Close workspace" onClick={onClose}>
          <X size={20} />
        </button>
      </header>

      {error ? (
        <div className="preview-body">
          <div className="preview-status" role="alert">
            <p>{error}</p>
            <button className="btn" onClick={() => setAttempt((n) => n + 1)}>
              <RotateCw size={16} />
              Try again
            </button>
          </div>
        </div>
      ) : !items ? (
        <div className="preview-body">
          <div className="preview-status" role="status">
            <span className="spinner" aria-hidden="true" />
            Loading…
          </div>
        </div>
      ) : items.length === 0 ? (
        <div className="preview-body">
          <div className="preview-status">
            <p>Nothing here yet. Pictures, clips and sounds made in this chat appear here as they are made.</p>
          </div>
        </div>
      ) : view === 'board' ? (
        <Board key={conversationId} conversationId={conversationId} items={items} initial={board ?? { pos: {}, notes: [], links: [] }} url={url} onPick={setPicked} onDraft={onDraft} />
      ) : view === 'timeline' ? (
        <Timeline key={conversationId} items={items} url={url} running={running} onSend={onSend} />
      ) : (
        <Assets items={items} url={url} picked={picked} onPick={setPicked} />
      )}

      {selected && view !== 'timeline' && (
        <footer className="ws-detail">
          <div className="ws-detail-media">
            {selected.kind === 'image' && <img src={url(selected)} alt={baseName(selected.path)} />}
            {selected.kind === 'video' && <video src={url(selected)} controls playsInline preload="metadata" />}
            {selected.kind === 'audio' && <audio src={url(selected)} controls preload="metadata" />}
          </div>
          <div className="ws-detail-text">
            <p className="ws-detail-name" title={selected.path}>
              {baseName(selected.path)}
              <span className="pill">{howLabel(selected.how)}</span>
            </p>
            {selected.prompt && <p className="ws-detail-prompt">{selected.prompt}</p>}
            <div className="ws-detail-actions">
              <button className="btn" onClick={() => onDraft(`Using ${selected.path}: `)}>
                Use in chat
              </button>
              <a className="btn" href={url(selected)} download={baseName(selected.path)}>
                <Download size={16} />
                Download
              </a>
              <button className="icon-btn" aria-label="Close details" onClick={() => setPicked(null)}>
                <X size={18} />
              </button>
            </div>
          </div>
        </footer>
      )}
    </aside>
  )
})

function Assets({ items, url, picked, onPick }: { items: WorkspaceItem[]; url: (i: WorkspaceItem) => string; picked: string | null; onPick: (p: string) => void }) {
  const groups: Array<[string, WorkspaceItem[]]> = [
    ['Video', items.filter((i) => i.kind === 'video')],
    ['Images', items.filter((i) => i.kind === 'image')],
    ['Audio', items.filter((i) => i.kind === 'audio')],
  ]
  return (
    <div className="preview-body">
      {groups
        .filter(([, list]) => list.length > 0)
        .map(([label, list]) => (
          <section key={label} className="ws-group">
            <h3 className="group-label">
              {label} · {list.length}
            </h3>
            <ul className="ws-assets">
              {list.map((item) => (
                <li key={item.path}>
                  <button className={`ws-asset${picked === item.path ? ' on' : ''}`} aria-pressed={picked === item.path} onClick={() => onPick(item.path)}>
                    <span className="ws-node-art">
                      <Thumb item={item} src={url(item)} />
                      {item.seconds !== undefined && <span className="studio-length">{clock(item.seconds)}</span>}
                    </span>
                    <span className="ws-node-name">{baseName(item.path)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
    </div>
  )
}

function Timeline({ items, url, running, onSend }: { items: WorkspaceItem[]; url: (i: WorkspaceItem) => string; running: boolean; onSend: (text: string) => Promise<boolean> }) {
  const clips = useMemo(() => items.filter((i) => i.kind === 'video'), [items])
  const sounds = useMemo(() => items.filter((i) => i.kind === 'audio'), [items])
  const [cuts, setCuts] = useState<Cut[]>([])
  const [narration, setNarration] = useState('')
  const [music, setMusic] = useState('')
  const [playing, setPlaying] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const player = useRef<HTMLVideoElement>(null)
  const byPath = useMemo(() => new Map(items.map((i) => [i.path, i])), [items])
  const total = cuts.reduce((sum, c) => sum + (c.end - c.start), 0)

  // a clip that is no longer in the chat leaves the track
  useEffect(() => {
    setCuts((list) => (list.every((c) => byPath.has(c.path)) ? list : list.filter((c) => byPath.has(c.path))))
  }, [byPath])

  const add = (item: WorkspaceItem): void => {
    const length = item.seconds ?? 0
    setCuts((list) => [...list, { path: item.path, start: 0, end: length, length }])
  }
  const change = (at: number, patch: Partial<Cut>): void => setCuts((list) => list.map((c, i) => (i === at ? { ...c, ...patch } : c)))
  const move = (at: number, by: number): void =>
    setCuts((list) => {
      const to = at + by
      if (to < 0 || to >= list.length) return list
      const next = [...list]
      ;[next[at], next[to]] = [next[to]!, next[at]!]
      return next
    })

  // plays the track: each clip from its start to its end, then the next
  const current = playing === null ? null : (cuts[playing] ?? null)
  useEffect(() => {
    const el = player.current
    if (!el || !current) return
    el.currentTime = current.start
    void el.play().catch(() => setPlaying(null))
  }, [playing, current?.path]) // eslint-disable-line react-hooks/exhaustive-deps
  const onTime = (): void => {
    const el = player.current
    if (!el || playing === null || !current) return
    if (el.currentTime >= current.end - 0.03 || el.ended) setPlaying(playing + 1 < cuts.length ? playing + 1 : null)
  }

  const make = async (): Promise<void> => {
    setBusy(true)
    setNote(null)
    const ok = await onSend(cutRequest(cuts, { narration, music }))
    setBusy(false)
    setNote(ok ? 'Sent to the chat. The finished video will appear there.' : 'That could not be sent. Check the message at the top of the page.')
  }

  if (clips.length === 0)
    return (
      <div className="preview-body">
        <div className="preview-status">
          <p>The timeline joins this chat's video clips. There are none yet.</p>
        </div>
      </div>
    )

  return (
    <div className="preview-body ws-timeline">
      <div className="ws-player">
        {current ? (
          <video ref={player} src={url(byPath.get(current.path)!)} playsInline onTimeUpdate={onTime} onEnded={onTime} />
        ) : (
          <span className="ws-player-empty">
            <Film size={28} aria-hidden="true" />
            {cuts.length ? 'Play to watch the cut' : 'Add clips below to build a cut'}
          </span>
        )}
      </div>
      <div className="ws-bar">
        <button className="btn" disabled={!cuts.length} onClick={() => setPlaying(playing === null ? 0 : null)}>
          {playing === null ? 'Play' : 'Stop'}
        </button>
        <span className="ws-total">
          {cuts.length} {cuts.length === 1 ? 'clip' : 'clips'} · {clock(total)}
        </span>
        <button className="btn-wide primary ws-make" disabled={!cuts.length || busy || running} onClick={() => void make()}>
          {busy ? 'Sending…' : 'Make this video'}
        </button>
      </div>
      {running && <p className="ws-note">The chat is working; the cut can be sent when it finishes.</p>}
      {note && (
        <p className="ws-note" role="status">
          {note}
        </p>
      )}

      <h3 className="group-label">Track</h3>
      {cuts.length === 0 && <p className="ws-note">Empty. Add clips in the order they should play.</p>}
      <ol className="ws-track">
        {cuts.map((c, i) => (
          <li key={`${c.path}-${i}`} className={`ws-cut${playing === i ? ' on' : ''}`}>
            <span className="ws-cut-art">
              <Thumb item={byPath.get(c.path)!} src={url(byPath.get(c.path)!)} />
            </span>
            <span className="ws-cut-main">
              <span className="ws-node-name">
                {i + 1}. {baseName(c.path)}
              </span>
              <span className="ws-cut-times">
                <label>
                  From
                  <input
                    type="number"
                    min={0}
                    max={Math.max(0, c.end - 0.5)}
                    step={0.1}
                    value={c.start}
                    onChange={(e) => change(i, { start: Math.min(Math.max(0, Number(e.target.value) || 0), Math.max(0, c.end - 0.5)) })}
                  />
                </label>
                <label>
                  To
                  <input
                    type="number"
                    min={c.start + 0.5}
                    max={c.length || undefined}
                    step={0.1}
                    value={c.end}
                    onChange={(e) => change(i, { end: Math.max(c.start + 0.5, Math.min(c.length || Infinity, Number(e.target.value) || 0)) })}
                  />
                </label>
                <span>s</span>
              </span>
            </span>
            <span className="ws-cut-actions">
              <button className="icon-btn small" aria-label={`Move ${baseName(c.path)} earlier`} disabled={i === 0} onClick={() => move(i, -1)}>
                <ArrowUp size={16} />
              </button>
              <button className="icon-btn small" aria-label={`Move ${baseName(c.path)} later`} disabled={i === cuts.length - 1} onClick={() => move(i, 1)}>
                <ArrowDown size={16} />
              </button>
              <button className="icon-btn small" aria-label={`Remove ${baseName(c.path)} from the track`} onClick={() => setCuts((list) => list.filter((_, j) => j !== i))}>
                <Trash2 size={16} />
              </button>
            </span>
          </li>
        ))}
      </ol>

      {sounds.length > 0 && (
        <div className="ws-sound">
          <label>
            Narration
            <select value={narration} onChange={(e) => setNarration(e.target.value)}>
              <option value="">None</option>
              {sounds.map((s) => (
                <option key={s.path} value={s.path}>
                  {baseName(s.path)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Music
            <select value={music} onChange={(e) => setMusic(e.target.value)}>
              <option value="">None</option>
              {sounds.map((s) => (
                <option key={s.path} value={s.path}>
                  {baseName(s.path)}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      <h3 className="group-label">Clips in this chat</h3>
      <ul className="ws-assets">
        {clips.map((item) => (
          <li key={item.path}>
            <button className="ws-asset" onClick={() => add(item)} aria-label={`Add ${baseName(item.path)} to the track`}>
              <span className="ws-node-art">
                <Thumb item={item} src={url(item)} />
                {item.seconds !== undefined && <span className="studio-length">{clock(item.seconds)}</span>}
                <span className="ws-add" aria-hidden="true">
                  <Plus size={16} />
                </span>
              </span>
              <span className="ws-node-name">{baseName(item.path)}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
