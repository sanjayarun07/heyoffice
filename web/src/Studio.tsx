import { AudioLines, Bookmark, Film, Image as ImageIcon, Layers, Search, Sparkles, Video, X } from 'lucide-react'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { EXAMPLES, examplesFor, KINDS, MODES, QUICK_STARTS, stepsFor, type Example, type ExampleKind, type StudioMode } from './studioExamples'

interface Props {
  /** ids of the tool servers this HeyOffice has; null until the config has loaded */
  servers: string[] | null
  onRecreate: (example: Example) => void
}

const file = (name: string): string => `/studio/${name}`
const KIND_LABEL: Record<ExampleKind, string> = { video: 'Video', image: 'Image', audio: 'Audio' }

function KindIcon({ kind }: { kind: ExampleKind }) {
  return kind === 'video' ? <Film size={14} /> : kind === 'audio' ? <AudioLines size={14} /> : <ImageIcon size={14} />
}

const SAVED_KEY = 'heyoffice.studio.saved'
function readSaved(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(SAVED_KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

const MODE_ICON: Record<StudioMode, typeof Film> = { general: Sparkles, video: Video, image: ImageIcon, audio: AudioLines }

/** The greeting and mode tabs above the message box on the studio page. */
export const StudioHero = memo(function StudioHero({
  servers,
  mode,
  onMode,
}: {
  servers: string[] | null
  mode: StudioMode
  onMode: (mode: StudioMode) => void
}) {
  const modes = servers ? MODES.filter((m) => m.needs.every((n) => servers.includes(n))) : []
  return (
    <div className="hero hero-top">
      <h2 className="hero-title">
        What will you <em>create?</em>
      </h2>
      {modes.length > 1 && (
        <div className="mode-tabs" role="group" aria-label="What to make">
          {modes.map((m) => {
            const Icon = MODE_ICON[m.id]
            return (
              <button key={m.id} className={`mode-tab${m.id === mode ? ' on' : ''}`} aria-pressed={m.id === mode} onClick={() => onMode(m.id)}>
                <Icon size={16} />
                {m.label}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
})

/** The media studio under the message box: quick starts, then a gallery of things HeyOffice made. */
export const Studio = memo(function Studio({ servers, onRecreate }: Props) {
  const [kind, setKind] = useState<ExampleKind | 'all' | 'saved'>('all')
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<Example | null>(null)
  const [added, setAdded] = useState<string | null>(null)
  const [saved, setSaved] = useState<string[]>(readSaved)
  const kinds = useMemo(
    () => (servers ? KINDS.filter((k) => k.id === 'all' || examplesFor(k.id, servers).length > 0) : []),
    [servers],
  )
  const shown = useMemo(() => {
    if (!servers) return []
    const q = query.trim().toLowerCase()
    return examplesFor(kind === 'saved' ? 'all' : kind, servers).filter(
      (e) => (kind !== 'saved' || saved.includes(e.id)) && (!q || `${e.title} ${e.about} ${e.prompt}`.toLowerCase().includes(q)),
    )
  }, [kind, servers, query, saved])
  const quick = useMemo(
    () =>
      servers
        ? QUICK_STARTS.flatMap((q) => {
            const example = EXAMPLES.find((e) => e.id === q.example)
            return example && example.needs.every((n) => servers.includes(n)) ? [{ label: q.label, example }] : []
          })
        : [],
    [servers],
  )

  const recreate = (example: Example): void => {
    setOpen(null)
    setAdded(example.title)
    onRecreate(example)
  }
  const toggleSaved = (id: string): void => {
    const next = saved.includes(id) ? saved.filter((x) => x !== id) : [...saved, id]
    setSaved(next)
    try {
      localStorage.setItem(SAVED_KEY, JSON.stringify(next))
    } catch {
      // private mode: the bookmark lasts for this visit only
    }
  }

  return (
    <div className="studio">
      <div className="studio-inner">
        <p className="studio-status" role="status">
          {added && `"${added}" is in the message box. Change the details to yours, attach a photo if you have one, then send.`}
        </p>

        {quick.length > 0 && (
          <section aria-labelledby="studio-quick">
            <h2 id="studio-quick" className="studio-heading">
              Quick starts
            </h2>
            <ul className="quick-row">
              {quick.map((q) => (
                <li key={q.label}>
                  <button className="quick-card" onClick={() => recreate(q.example)} aria-label={`Start a ${q.label.toLowerCase()}`}>
                    <img src={file(q.example.poster ?? q.example.src)} alt="" loading="lazy" decoding="async" />
                    <span>{q.label}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section aria-labelledby="studio-explore">
          <div className="explore-bar">
            <h2 id="studio-explore" className="studio-heading">
              Explore
            </h2>
            <div className="suggest-tabs studio-tabs" role="group" aria-label="Kind of media">
              {kinds.map((k) => (
                <button key={k.id} className={`pill${k.id === kind ? ' on' : ''}`} aria-pressed={k.id === kind} onClick={() => setKind(k.id)}>
                  {k.label}
                </button>
              ))}
              {saved.length > 0 && (
                <button className={`pill${kind === 'saved' ? ' on' : ''}`} aria-pressed={kind === 'saved'} onClick={() => setKind('saved')}>
                  Saved
                </button>
              )}
            </div>
            <label className="explore-search">
              <Search size={16} aria-hidden="true" />
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search examples" aria-label="Search examples" />
            </label>
          </div>

          {servers && shown.length === 0 && (
            <p className="memory-empty">
              {query.trim() || kind === 'saved'
                ? 'No examples match. Clear the search or pick another kind.'
                : 'This HeyOffice has no image or video tools switched on, so there is nothing to show here yet.'}
            </p>
          )}

          <ul className="studio-grid">
            {shown.map((e) => {
              const isSaved = saved.includes(e.id)
              return (
                <li key={e.id} className="studio-card">
                  <div className="studio-art">
                    <button className="studio-thumb" onClick={() => setOpen(e)} aria-label={`Open example: ${e.title}`}>
                      {e.kind === 'audio' ? (
                        <span className="studio-wave" aria-hidden="true">
                          <AudioLines size={40} />
                        </span>
                      ) : (
                        <img src={file(e.poster ?? e.src)} alt="" loading="lazy" decoding="async" />
                      )}
                      <span className="studio-badge">
                        <KindIcon kind={e.kind} />
                        {KIND_LABEL[e.kind]}
                      </span>
                      {(e.length || e.more) && <span className="studio-length">{e.length ?? `${e.more!.length + 1} images`}</span>}
                    </button>
                    <button
                      className={`studio-save${isSaved ? ' on' : ''}`}
                      aria-pressed={isSaved}
                      aria-label={`${isSaved ? 'Remove from saved' : 'Save'}: ${e.title}`}
                      title={isSaved ? 'Remove from saved' : 'Save'}
                      onClick={() => toggleSaved(e.id)}
                    >
                      <Bookmark size={16} fill={isSaved ? 'currentColor' : 'none'} />
                    </button>
                  </div>
                  <button className="studio-meta" onClick={() => setOpen(e)} tabIndex={-1} aria-hidden="true">
                    <span className="studio-title">{e.title}</span>
                    <span className="studio-about">{e.about}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        </section>
      </div>
      {open && <Detail example={open} onClose={() => setOpen(null)} onRecreate={recreate} />}
    </div>
  )
})

function Detail({
  example,
  onClose,
  onRecreate,
}: {
  example: Example
  onClose: () => void
  onRecreate: (example: Example) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [made, setMade] = useState(false)
  useEffect(() => {
    const el = dialog.current
    if (el && !el.open) el.showModal()
  }, [])

  return (
    <dialog
      ref={dialog}
      className="memory studio-detail"
      aria-labelledby="studio-detail-title"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === dialog.current) dialog.current?.close()
      }}
    >
      <div className="memory-body">
        <header className="memory-head">
          <h2 id="studio-detail-title">{example.title}</h2>
          <button className="icon-btn" aria-label="Close example" onClick={() => dialog.current?.close()}>
            <X size={20} />
          </button>
        </header>
        <div className="studio-detail-scroll">
          <div className="studio-media">
            {example.kind === 'video' && (
              <video src={file(example.src)} poster={example.poster && file(example.poster)} controls playsInline preload="metadata" />
            )}
            {example.kind === 'audio' && <audio src={file(example.src)} controls preload="metadata" />}
            {example.kind === 'image' &&
              [example.src, ...(example.more ?? [])].map((name) => (
                <img key={name} src={file(name)} alt={`${example.title} example`} decoding="async" />
              ))}
          </div>
          <div className="studio-pills">
            <span className="pill on">{KIND_LABEL[example.kind]}</span>
            <span className="pill">{example.about}</span>
          </div>
          <p className="studio-prompt">{example.prompt}</p>
          <p className="studio-swap">Make it yours by changing {example.swap}.</p>
          {made && (
            <ol className="studio-steps">
              {stepsFor(example).map((step, i) => (
                <li key={step}>
                  <span className="pill">{i + 1}</span>
                  {step}
                </li>
              ))}
            </ol>
          )}
        </div>
        <footer className="memory-foot studio-foot">
          <button className="btn-wide outline" aria-expanded={made} onClick={() => setMade((m) => !m)}>
            <Layers size={16} />
            How it's made
          </button>
          <button className="btn-wide primary studio-go" onClick={() => onRecreate(example)}>
            <Sparkles size={16} />
            Use brief
          </button>
        </footer>
      </div>
    </dialog>
  )
}
