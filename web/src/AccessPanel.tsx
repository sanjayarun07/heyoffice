import { Check, Copy, Trash2, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api, type AccessKey } from './api'

interface Props {
  onClose: () => void
}

const day = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' })

/** Access keys for using HeyOffice from other programs: the API, and the MCP endpoint for AI apps. */
export function AccessPanel({ onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [keys, setKeys] = useState<AccessKey[] | null>(null)
  const [max, setMax] = useState(0)
  const [name, setName] = useState('')
  /** the key just made: shown this once, with the id it belongs to */
  const [fresh, setFresh] = useState<{ id: string; token: string } | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const endpoint = `${window.location.origin}/mcp`

  useEffect(() => {
    const el = dialog.current
    if (el && !el.open) el.showModal()
  }, [])

  useEffect(() => {
    let gone = false
    api
      .accessKeys()
      .then((r) => {
        if (gone) return
        setKeys(r.keys)
        setMax(r.max)
      })
      .catch((err: Error) => {
        if (!gone) setError(err.message)
      })
    return () => {
      gone = true
    }
  }, [])

  async function create(): Promise<void> {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const made = await api.createAccessKey(name.trim())
      setKeys((list) => [...(list ?? []), made.key])
      setFresh({ id: made.key.id, token: made.token })
      setName('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work. Try again.')
    } finally {
      setBusy(false)
    }
  }

  async function remove(id: string): Promise<void> {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await api.removeAccessKey(id)
      setKeys((list) => (list ?? []).filter((k) => k.id !== id))
      if (fresh?.id === id) setFresh(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work. Try again.')
    } finally {
      setBusy(false)
      setConfirming(null)
    }
  }

  async function copy(what: string, text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(what)
      window.setTimeout(() => setCopied((c) => (c === what ? null : c)), 2000)
    } catch {
      setError('Copying was blocked by the browser. Select the text and copy it by hand.')
    }
  }

  const full = keys !== null && max > 0 && keys.length >= max

  return (
    <dialog
      ref={dialog}
      className="memory access"
      aria-labelledby="access-title"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === dialog.current) dialog.current?.close()
      }}
    >
      <div className="memory-body">
        <header className="memory-head">
          <h2 id="access-title">API and MCP</h2>
          <button className="icon-btn" aria-label="Close API and MCP" onClick={() => dialog.current?.close()}>
            <X size={20} />
          </button>
        </header>
        <p className="memory-intro">
          Use HeyOffice from your own programs and from AI apps. An access key acts as you: it can read your chats and
          files and spend your credit, so treat it like a password.
        </p>

        {error && (
          <p className="memory-error" role="alert">
            {error}
          </p>
        )}

        {fresh && (
          <div className="access-fresh" role="status">
            <strong>Copy your key now</strong>
            <span>It is shown this once. If you lose it, remove it and make another.</span>
            <div className="access-copy">
              <code>{fresh.token}</code>
              <button className="btn" onClick={() => void copy('key', fresh.token)}>
                {copied === 'key' ? <Check size={16} /> : <Copy size={16} />}
                {copied === 'key' ? 'Copied' : 'Copy'}
              </button>
            </div>
          </div>
        )}

        <form
          className="access-new"
          onSubmit={(e) => {
            e.preventDefault()
            void create()
          }}
        >
          <label className="field">
            <span>New key</span>
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder="What it is for, e.g. Claude desktop" disabled={full} />
          </label>
          <button className="btn-wide primary" type="submit" disabled={busy || full}>
            Create key
          </button>
        </form>
        {full && <p className="field-hint">You have {max} keys, the most an account can hold. Remove one to make another.</p>}

        <div className="access-scroll">
          {keys === null && !error && <p className="memory-empty">Loading…</p>}
          {keys?.length === 0 && <p className="memory-empty">No keys yet. Create one to connect a program or an AI app.</p>}
          {!!keys?.length && (
            <ul className="memory-list">
              {keys.map((k) => (
                <li key={k.id}>
                  <span className="memory-text">
                    {k.name}
                    <span className="memory-date">
                      <code>{k.prefix}…</code> · Made {day.format(k.createdAt)} · {k.lastUsedAt ? `Last used ${day.format(k.lastUsedAt)}` : 'Never used'}
                    </span>
                  </span>
                  {confirming === k.id ? (
                    <span className="conv-confirm">
                      <button className="text-btn danger" disabled={busy} onClick={() => void remove(k.id)}>
                        Remove
                      </button>
                      <button className="text-btn" onClick={() => setConfirming(null)}>
                        Keep
                      </button>
                    </span>
                  ) : (
                    <button className="icon-btn small" aria-label={`Remove key: ${k.name}`} onClick={() => setConfirming(k.id)}>
                      <Trash2 size={16} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}

          <h3 className="memory-section">Connect an AI app (MCP)</h3>
          <p className="memory-intro">Add this address as a remote MCP server, with your key as a bearer token.</p>
          <div className="access-copy">
            <code>{endpoint}</code>
            <button className="btn" onClick={() => void copy('endpoint', endpoint)}>
              {copied === 'endpoint' ? <Check size={16} /> : <Copy size={16} />}
              {copied === 'endpoint' ? 'Copied' : 'Copy'}
            </button>
          </div>
          <pre className="access-code">{`claude mcp add --transport http heyoffice ${endpoint} \\\n  --header "Authorization: Bearer YOUR_KEY"`}</pre>

          <h3 className="memory-section">Call the API</h3>
          <p className="memory-intro">Every action in this app is an API call. Send the key in an Authorization header.</p>
          <pre className="access-code">{`curl ${window.location.origin}/api/conversations \\\n  -H "Authorization: Bearer YOUR_KEY"`}</pre>
          <p className="memory-intro">
            The full list of calls is in{' '}
            <a href="https://github.com/sanjayarun07/heyoffice/blob/main/API.md" target="_blank" rel="noreferrer">
              API.md
            </a>
            .
          </p>
        </div>
      </div>
    </dialog>
  )
}
