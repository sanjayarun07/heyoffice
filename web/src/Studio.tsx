import { AudioLines, Film, Image as ImageIcon, X } from 'lucide-react'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { examplesFor, KINDS, type Example, type ExampleKind } from './studioExamples'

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

/** The media studio: a gallery of things HeyOffice made, each one a starting point for the person's own. */
export const Studio = memo(function Studio({ servers, onRecreate }: Props) {
  const [kind, setKind] = useState<ExampleKind | 'all'>('all')
  const [open, setOpen] = useState<Example | null>(null)
  const [added, setAdded] = useState<string | null>(null)
  const kinds = useMemo(
    () => (servers ? KINDS.filter((k) => k.id === 'all' || examplesFor(k.id, servers).length > 0) : []),
    [servers],
  )
  const shown = useMemo(() => (servers ? examplesFor(kind, servers) : []), [kind, servers])

  const recreate = (example: Example): void => {
    setOpen(null)
    setAdded(example.title)
    onRecreate(example)
  }

  return (
    <div className="studio">
      <div className="studio-inner">
        <h2 className="empty-title">Media studio</h2>
        <p className="empty-sub">
          Images, video and voiceover from a description. Start from an example, or describe your own below.
        </p>

        {kinds.length > 2 && (
          <div className="suggest-tabs studio-tabs" role="group" aria-label="Kind of media">
            {kinds.map((k) => (
              <button
                key={k.id}
                className={`toggle${k.id === kind ? ' on' : ''}`}
                aria-pressed={k.id === kind}
                onClick={() => setKind(k.id)}
              >
                {k.label}
              </button>
            ))}
          </div>
        )}

        <p className="studio-status" role="status">
          {added && `"${added}" is in the message box. Change the details to yours, attach a photo if you have one, then send.`}
        </p>

        {servers && shown.length === 0 && (
          <p className="memory-empty">
            This HeyOffice has no image or video tools switched on, so there is nothing to show here yet.
          </p>
        )}

        <ul className="studio-grid">
          {shown.map((e) => (
            <li key={e.id} className="studio-card">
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
                  {e.length ?? (e.more ? `${e.more.length + 1} images` : KIND_LABEL[e.kind])}
                </span>
              </button>
              <div className="studio-meta">
                <span className="studio-text">
                  <span className="studio-title">{e.title}</span>
                  <span className="studio-about">{e.about}</span>
                </span>
                <button className="text-btn studio-recreate" onClick={() => recreate(e)} aria-label={`Recreate: ${e.title}`}>
                  Recreate
                </button>
              </div>
            </li>
          ))}
        </ul>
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
          <h3 className="studio-label">The request that made it</h3>
          <p className="studio-prompt">{example.prompt}</p>
          <p className="studio-swap">Make it yours by changing {example.swap}.</p>
        </div>
        <footer className="memory-foot">
          <span className="memory-count">Recreate puts this request in the message box for you to edit.</span>
          <button className="btn-wide primary studio-go" onClick={() => onRecreate(example)}>
            Recreate
          </button>
        </footer>
      </div>
    </dialog>
  )
}
