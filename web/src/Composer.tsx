import { ArrowUp, FileText, Paperclip, Square, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { baseName, type AppConfig, type FileRef } from './api'

interface Props {
  config: AppConfig | null
  model: string
  tools: string[]
  running: boolean
  onModel: (model: string) => void
  onTools: (tools: string[]) => void
  onSend: (text: string, attachments: FileRef[]) => Promise<boolean>
  onStop: () => void
  onUpload: (file: File) => Promise<FileRef>
  onError: (message: string) => void
}

const MAX_BYTES = 50 * 1024 * 1024

export function Composer({
  config,
  model,
  tools,
  running,
  onModel,
  onTools,
  onSend,
  onStop,
  onUpload,
  onError,
}: Props) {
  const [text, setText] = useState('')
  const [attachments, setAttachments] = useState<FileRef[]>([])
  const [uploading, setUploading] = useState(0)
  const [sending, setSending] = useState(false)
  const [dragging, setDragging] = useState(false)
  const area = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const el = area.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`
  }, [text])

  useEffect(() => {
    // desktop only: focusing on a phone would open the keyboard over the page
    if (window.matchMedia('(min-width: 720px)').matches) area.current?.focus()
  }, [])

  const addFiles = useCallback(
    async (files: File[]) => {
      for (const file of files) {
        if (file.size > MAX_BYTES) {
          onError(`${file.name} is larger than 50 MB.`)
          continue
        }
        setUploading((n) => n + 1)
        try {
          const ref = await onUpload(file)
          setAttachments((a) => [...a, ref])
        } catch (err) {
          onError(`Could not attach ${file.name}: ${(err as Error).message}`)
        } finally {
          setUploading((n) => n - 1)
        }
      }
    },
    [onUpload, onError],
  )

  const canSend = text.trim().length > 0 && !running && !sending && uploading === 0

  const submit = async () => {
    if (!canSend) return
    const draft = text
    const files = attachments
    setSending(true)
    setText('')
    setAttachments([])
    const ok = await onSend(draft.trim(), files)
    setSending(false)
    if (!ok) {
      // nothing typed is lost when the send fails
      setText(draft)
      setAttachments(files)
    }
  }

  // unknown models (list not loaded yet) are treated as able to use tools; the server decides for real
  const toolsWork = config?.models.find((m) => m.id === model)?.tools ?? true
  const docsOn = toolsWork && tools.includes('genoffice')

  const toggleTool = (id: string) =>
    onTools(tools.includes(id) ? tools.filter((t) => t !== id) : [...tools, id])

  return (
    <div className="composer-wrap">
      <form
        className={`composer${dragging ? ' dragging' : ''}`}
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault()
            setDragging(true)
          }
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDragging(false)
          void addFiles([...e.dataTransfer.files])
        }}
      >
        {(attachments.length > 0 || uploading > 0) && (
          <ul className="attached">
            {attachments.map((a) => (
              <li key={a.path} className="chip">
                <FileText size={14} />
                <span className="chip-text">{baseName(a.path)}</span>
                <button
                  type="button"
                  className="chip-x"
                  aria-label={`Remove ${baseName(a.path)}`}
                  onClick={() => setAttachments((list) => list.filter((x) => x.path !== a.path))}
                >
                  <X size={14} />
                </button>
              </li>
            ))}
            {uploading > 0 && (
              <li className="chip" role="status">
                <span className="spinner" aria-hidden="true" />
                Attaching…
              </li>
            )}
          </ul>
        )}
        <textarea
          ref={area}
          className="composer-input"
          rows={1}
          value={text}
          placeholder={docsOn ? 'Ask for a document, or anything else' : 'Ask anything'}
          aria-label="Message"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void submit()
            }
          }}
          onPaste={(e) => {
            const files = [...e.clipboardData.files]
            if (files.length) {
              e.preventDefault()
              void addFiles(files)
            }
          }}
        />
        <div className="composer-bar">
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              void addFiles([...(e.target.files ?? [])])
              e.target.value = ''
            }}
          />
          <button
            type="button"
            className="icon-btn"
            aria-label="Attach files"
            onClick={() => picker.current?.click()}
          >
            <Paperclip size={18} />
          </button>
          {config?.servers.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`toggle${toolsWork && tools.includes(s.id) ? ' on' : ''}`}
              aria-pressed={toolsWork && tools.includes(s.id)}
              aria-label={s.label}
              title={toolsWork ? s.description : 'This model is text only. Pick Auto or a model listed under "Works with tools".'}
              disabled={running || !toolsWork}
              onClick={() => toggleTool(s.id)}
            >
              {s.label}
            </button>
          ))}
          <span className="spacer" />
          <select
            className="model"
            aria-label="Model"
            value={model}
            disabled={running}
            onChange={(e) => onModel(e.target.value)}
          >
            {/* a conversation saved with a model the gateway no longer lists still shows what it uses */}
            {config && !config.models.some((m) => m.id === model) && model && (
              <option value={model}>{model}</option>
            )}
            {config?.models
              .filter((m) => m.id === 'auto-model')
              .map((m) => (
                <option key={m.id} value={m.id}>
                  Auto (best model)
                </option>
              ))}
            <optgroup label="Works with tools">
              {config?.models
                .filter((m) => m.tools && m.id !== 'auto-model')
                .map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
            </optgroup>
            <optgroup label="Text chat only">
              {config?.models
                .filter((m) => !m.tools)
                .map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
            </optgroup>
          </select>
          {running ? (
            <button type="button" className="send stop" aria-label="Stop" onClick={onStop}>
              <Square size={14} fill="currentColor" />
            </button>
          ) : (
            <button type="submit" className="send" aria-label="Send message" disabled={!canSend}>
              <ArrowUp size={18} />
            </button>
          )}
        </div>
      </form>
      <p className="disclaimer">AI can make mistakes. Check documents before you send them on.</p>
    </div>
  )
}
