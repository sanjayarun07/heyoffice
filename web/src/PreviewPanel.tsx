import { Download, ExternalLink, RotateCw, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { api, baseName, type Preview } from './api'
import type { PreviewTarget } from './App'
import { FileIcon } from './Messages'

const REMARK = [remarkGfm]

type State =
  | { status: 'loading' }
  | { status: 'ready'; preview: Preview }
  | { status: 'error'; message: string }

function CsvTable({ text }: { text: string }) {
  // a preview, not a parser: plain comma split, first 200 rows
  const rows = text
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(0, 200)
    .map((line) => line.split(','))
  return (
    <div className="table-wrap">
      <table>
        <tbody>
          {rows.map((cells, i) => (
            <tr key={i}>
              {cells.map((c, j) => (i === 0 ? <th key={j}>{c}</th> : <td key={j}>{c}</td>))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function PreviewPanel({
  conversationId,
  target,
  onClose,
  onError,
  canOpenInEditor,
}: {
  conversationId: string
  target: PreviewTarget
  onClose: () => void
  onError: (message: string) => void
  /** the server is the person's own computer: only then can a file be opened in the desktop editor */
  canOpenInEditor: boolean
}) {
  const [state, setState] = useState<State>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [opening, setOpening] = useState(false)
  const name = baseName(target.path)

  /** the file the panel is showing now: a newer version of it replaces the pages when ready, without a blank in between */
  const shown = useRef<string | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    const key = `${conversationId}\0${target.path}`
    const same = shown.current === key
    shown.current = key
    setState((s) => (same && s.status === 'ready' ? s : { status: 'loading' }))
    api
      .preview(conversationId, target.path, controller.signal)
      .then((preview) => setState({ status: 'ready', preview }))
      .catch((err: Error) => {
        if (!controller.signal.aborted) setState({ status: 'error', message: err.message })
      })
    return () => controller.abort()
    // mtime is a dependency so an edited file is rendered again
  }, [conversationId, target.path, target.mtime, attempt])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const openInApp = async () => {
    setOpening(true)
    try {
      await api.openInApp(conversationId, target.path)
    } catch (err) {
      onError((err as Error).message)
    } finally {
      setOpening(false)
    }
  }

  return (
    <aside className="preview" aria-label={`Preview of ${name}`}>
      <header className="preview-head">
        <span className="preview-icon">
          <FileIcon path={target.path} size={18} />
        </span>
        <h2 className="preview-title" title={target.path}>
          {name}
        </h2>
        {/* the editor opens documents; a picture has nothing to edit there */}
        {canOpenInEditor && !/\.(png|jpe?g|webp|gif|mp4|webm|mov|mp3|wav|m4a)$/i.test(target.path) && (
          <button className="btn" onClick={() => void openInApp()} disabled={opening}>
            <ExternalLink size={16} />
            <span className="btn-label">{opening ? 'Opening…' : 'Open in editor'}</span>
          </button>
        )}
        <a
          className="icon-btn"
          href={api.fileUrl(conversationId, target.path)}
          download={name}
          aria-label={`Download ${name}`}
        >
          <Download size={18} />
        </a>
        <button className="icon-btn" aria-label="Close preview" onClick={onClose}>
          <X size={20} />
        </button>
      </header>
      <div className="preview-body">
        {state.status === 'loading' && (
          <div className="preview-status" role="status">
            <span className="spinner" aria-hidden="true" />
            Rendering preview…
          </div>
        )}
        {state.status === 'error' && (
          <div className="preview-status" role="alert">
            <p>{state.message}</p>
            <button className="btn" onClick={() => setAttempt((n) => n + 1)}>
              <RotateCw size={16} />
              Try again
            </button>
          </div>
        )}
        {state.status === 'ready' && state.preview.kind === 'images' && (
          <ol className="pages">
            {state.preview.pages.map((page, i) => (
              <li key={page}>
                <img
                  src={api.previewImageUrl(conversationId, state.preview.kind === 'images' ? state.preview.key : '', page)}
                  alt={`${name}, page ${i + 1}`}
                  loading="lazy"
                  decoding="async"
                />
              </li>
            ))}
          </ol>
        )}
        {state.status === 'ready' && state.preview.kind === 'image' && (
          <ol className="pages">
            <li>
              <img src={api.fileUrl(conversationId, target.path, target.mtime)} alt={name} decoding="async" />
            </li>
          </ol>
        )}
        {state.status === 'ready' && state.preview.kind === 'video' && (
          <div className="media-stage">
            <video src={api.fileUrl(conversationId, target.path, target.mtime)} controls playsInline preload="metadata" />
          </div>
        )}
        {state.status === 'ready' && state.preview.kind === 'audio' && (
          <div className="media-stage">
            <audio src={api.fileUrl(conversationId, target.path, target.mtime)} controls preload="metadata" />
          </div>
        )}
        {state.status === 'ready' && state.preview.kind === 'none' && (
          <div className="preview-status">
            <p>There is no preview for this kind of file. Download it to open it.</p>
          </div>
        )}
        {state.status === 'ready' && state.preview.kind === 'text' && (
          <div className="preview-text">
            {state.preview.format === 'md' ? (
              <div className="md">
                <ReactMarkdown remarkPlugins={REMARK}>{state.preview.text}</ReactMarkdown>
              </div>
            ) : state.preview.format === 'csv' ? (
              <CsvTable text={state.preview.text} />
            ) : (
              <pre>{state.preview.text}</pre>
            )}
            {state.preview.truncated && (
              <p className="note">Preview shows the first part of the file. Download it to see everything.</p>
            )}
          </div>
        )}
      </div>
    </aside>
  )
}
