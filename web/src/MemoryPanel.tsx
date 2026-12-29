import { Trash2, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api, type Memory, type SavedReference } from './api'

interface Props {
  onClose: () => void
}

const day = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' })

/** What HeyOffice has saved about the person across their chats, with a way to delete any of it. */
export function MemoryPanel({ onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [memories, setMemories] = useState<Memory[] | null>(null)
  const [max, setMax] = useState(0)
  const [saved, setSaved] = useState<SavedReference[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // a modal <dialog> keeps focus inside, closes on Escape and gives focus back to the button that opened it
  useEffect(() => {
    const el = dialog.current
    if (el && !el.open) el.showModal()
  }, [])

  useEffect(() => {
    let gone = false
    api
      .memories()
      .then((r) => {
        if (gone) return
        setMemories(r.memories)
        setMax(r.max)
      })
      .catch((err: Error) => {
        if (!gone) setError(err.message)
      })
    // the library is a separate list: if it cannot be read, the notes are still shown
    api
      .library()
      .then((r) => {
        if (!gone) setSaved(r.references)
      })
      .catch(() => {
        if (!gone) setSaved([])
      })
    return () => {
      gone = true
    }
  }, [])

  async function removeSaved(id: string): Promise<void> {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await api.removeReference(id)
      setSaved((list) => (list ?? []).filter((r) => r.id !== id))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work. Try again.')
    } finally {
      setBusy(false)
      setConfirming(null)
    }
  }

  async function remove(id: string | 'all'): Promise<void> {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      if (id === 'all') await api.clearMemories()
      else await api.removeMemory(id)
      setMemories((list) => (id === 'all' ? [] : (list ?? []).filter((m) => m.id !== id)))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work. Try again.')
    } finally {
      setBusy(false)
      setConfirming(null)
    }
  }

  return (
    <dialog
      ref={dialog}
      className="memory"
      aria-labelledby="memory-title"
      onClose={onClose}
      onClick={(e) => {
        // a click on the backdrop lands on the dialog element itself
        if (e.target === dialog.current) dialog.current?.close()
      }}
    >
      <div className="memory-body">
        <header className="memory-head">
          <h2 id="memory-title">Memory</h2>
          <button className="icon-btn" aria-label="Close memory" onClick={() => dialog.current?.close()}>
            <X size={20} />
          </button>
        </header>
        <p className="memory-intro">
          What HeyOffice has saved about you, so you do not have to repeat it in a new chat. It saves a note when you
          tell it something worth keeping; ask it to remember or forget something at any time.
        </p>

        {error && (
          <p className="memory-error" role="alert">
            {error}
          </p>
        )}

        {memories === null && !error && <p className="memory-empty">Loading…</p>}
        {memories?.length === 0 && (
          <p className="memory-empty">
            Nothing saved yet. Tell HeyOffice your role, your company or how you like your documents, and it will show
            up here.
          </p>
        )}
        {!!memories?.length && (
          <ul className="memory-list">
            {memories.map((m) => (
              <li key={m.id}>
                <span className="memory-text">
                  {m.text}
                  <span className="memory-date">Saved {day.format(m.createdAt)}</span>
                </span>
                {confirming === m.id ? (
                  <span className="conv-confirm">
                    <button className="text-btn danger" disabled={busy} onClick={() => void remove(m.id)}>
                      Delete
                    </button>
                    <button className="text-btn" onClick={() => setConfirming(null)}>
                      Keep
                    </button>
                  </span>
                ) : (
                  <button
                    className="icon-btn small"
                    aria-label={`Delete memory: ${m.text}`}
                    onClick={() => setConfirming(m.id)}
                  >
                    <Trash2 size={16} />
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}

        {!!memories?.length && (
          <footer className="memory-foot">
            <span className="memory-count">
              {memories.length} of {max} saved
            </span>
            {confirming === 'all' ? (
              <span className="conv-confirm">
                <button className="text-btn danger" disabled={busy} onClick={() => void remove('all')}>
                  Delete all {memories.length}
                </button>
                <button className="text-btn" onClick={() => setConfirming(null)}>
                  Keep
                </button>
              </span>
            ) : (
              <button className="text-btn danger" onClick={() => setConfirming('all')}>
                Delete all
              </button>
            )}
          </footer>
        )}

        <h3 className="memory-section">Library</h3>
        {!saved?.length ? (
          <p className="memory-empty">
            {saved === null
              ? 'Loading…'
              : 'No saved characters or products yet. In a chat, say "save this as Maya" about a picture, then ask for Maya in any later chat.'}
          </p>
        ) : (
          <ul className="memory-list library-list">
            {saved.map((r) => (
              <li key={r.id}>
                <img className="library-thumb" src={api.referenceImageUrl(r.id)} alt="" loading="lazy" />
                <span className="memory-text">
                  {r.name}
                  <span className="memory-date">
                    {r.kind[0]?.toUpperCase()}
                    {r.kind.slice(1)} · {r.description}
                  </span>
                </span>
                {confirming === `ref:${r.id}` ? (
                  <span className="conv-confirm">
                    <button className="text-btn danger" disabled={busy} onClick={() => void removeSaved(r.id)}>
                      Delete
                    </button>
                    <button className="text-btn" onClick={() => setConfirming(null)}>
                      Keep
                    </button>
                  </span>
                ) : (
                  <button className="icon-btn small" aria-label={`Delete from library: ${r.name}`} onClick={() => setConfirming(`ref:${r.id}`)}>
                    <Trash2 size={16} />
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </dialog>
  )
}
