import { ArrowUp, AtSign, Check, FileText, Paperclip, Square, X } from 'lucide-react'
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { MAX_TAGS, api, baseName, isPicture, type AppConfig, type FileRef } from './api'

interface Props {
  config: AppConfig | null
  model: string
  tools: string[]
  running: boolean
  onModel: (model: string) => void
  onTools: (tools: string[]) => void
  mature: boolean
  onMature: (on: boolean) => void
  onSend: (text: string, attachments: FileRef[], tagged: FileRef[]) => Promise<boolean>
  onStop: () => void
  onUpload: (file: File, into?: string) => Promise<{ file: FileRef; id: string }>
  onError: (message: string) => void
  /** images of this chat the message points at; held by the app so image cards can add to it */
  tags: FileRef[]
  onTags: (tags: FileRef[]) => void
  onToggleTag: (file: FileRef) => void
  /** every image in this chat, newest first */
  images: FileRef[]
  conversationId: string | null
  /** text to put in the box, e.g. an example's request; a new `n` puts it there again */
  draft?: { text: string; n: number } | null
}

const MAX_BYTES = 50 * 1024 * 1024

export const Composer = memo(function Composer({
  config,
  model,
  tools,
  running,
  onModel,
  onTools,
  mature,
  onMature,
  onSend,
  onStop,
  onUpload,
  onError,
  tags,
  onTags,
  onToggleTag,
  images,
  conversationId,
  draft,
}: Props) {
  const [text, setText] = useState('')
  const [attachments, setAttachments] = useState<FileRef[]>([])
  const [uploading, setUploading] = useState(0)
  const [sending, setSending] = useState(false)
  const [dragging, setDragging] = useState(false)
  const area = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const [tagMenu, setTagMenu] = useState(false)
  const tagWrap = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!tagMenu) return
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !tagWrap.current?.contains(e.target as Node))
        setTagMenu(false)
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', close)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', close)
    }
  }, [tagMenu])

  const draftN = draft?.n
  // a draft already there when this box appears was for an earlier one: only a new one is taken
  const draftSeen = useRef(draftN)
  useEffect(() => {
    if (!draft || draft.n === draftSeen.current) return
    draftSeen.current = draft.n
    setText(draft.text)
    // focus after the text is in, with the cursor at the end, ready to edit
    const el = area.current
    if (!el) return
    el.focus()
    requestAnimationFrame(() => el.setSelectionRange(el.value.length, el.value.length))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftN])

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

  const mounted = useRef(true)
  useEffect(
    () => () => {
      mounted.current = false
    },
    [],
  )

  const addFiles = useCallback(
    async (files: File[]) => {
      let into: string | undefined
      for (const file of files) {
        // the person moved to another chat: the rest of the batch has no message to be attached to
        if (!mounted.current) return
        if (file.size > MAX_BYTES) {
          onError(`${file.name} is larger than 50 MB.`)
          continue
        }
        setUploading((n) => n + 1)
        try {
          const done = await onUpload(file, into)
          into = done.id
          setAttachments((a) => [...a, done.file])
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
    const tagged = tags
    setSending(true)
    setText('')
    setAttachments([])
    onTags([])
    setTagMenu(false)
    const ok = await onSend(draft.trim(), files, tagged)
    setSending(false)
    if (!ok) {
      // nothing typed is lost when the send fails
      setText(draft)
      setAttachments(files)
      onTags(tagged)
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
        {(attachments.length > 0 || uploading > 0 || tags.length > 0) && (
          <ul className="attached">
            {conversationId &&
              tags.map((t) => (
                <li key={`tag:${t.path}`} className="chip tag-chip">
                  {isPicture(t.path) ? (
                    <img src={api.fileUrl(conversationId, t.path, t.mtime)} alt="" />
                  ) : (
                    <FileText size={14} />
                  )}
                  <span className="chip-text">{baseName(t.path)}</span>
                  <button
                    type="button"
                    className="chip-x"
                    aria-label={`Remove tag ${baseName(t.path)}`}
                    onClick={() => onToggleTag(t)}
                  >
                    <X size={14} />
                  </button>
                </li>
              ))}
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
          {conversationId && images.length > 0 && (
            <div className="tag-wrap" ref={tagWrap}>
              <button
                type="button"
                className="icon-btn"
                aria-label="Tag an image from this chat"
                title="Tag an image from this chat"
                aria-expanded={tagMenu}
                aria-haspopup="true"
                onClick={() => setTagMenu((o) => !o)}
              >
                <AtSign size={18} />
              </button>
              {tagMenu && (
                <div className="tag-menu" role="group" aria-label="Images in this chat">
                  <p className="tag-menu-title">
                    Tag images to refer to them ({tags.length}/{MAX_TAGS})
                  </p>
                  <ul className="tag-grid">
                    {images.slice(0, 40).map((img) => {
                      const on = tags.some((t) => t.path === img.path)
                      return (
                        <li key={img.path}>
                          <button
                            type="button"
                            className={`tag-option${on ? ' on' : ''}`}
                            aria-pressed={on}
                            aria-label={baseName(img.path)}
                            title={baseName(img.path)}
                            disabled={!on && tags.length >= MAX_TAGS}
                            onClick={() => onToggleTag(img)}
                          >
                            <img
                              src={api.fileUrl(conversationId, img.path, img.mtime)}
                              alt=""
                              loading="lazy"
                              decoding="async"
                            />
                            {on && (
                              <span className="tag-check" aria-hidden="true">
                                <Check size={12} />
                              </span>
                            )}
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}
            </div>
          )}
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
          {config?.matureAllowed && (
            <button
              type="button"
              className={`toggle mature${mature ? ' on' : ''}`}
              aria-pressed={mature}
              title="Adult content for this chat. Never anyone under 18, never real people."
              disabled={running}
              onClick={() => onMature(!mature)}
            >
              18+
            </button>
          )}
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
})
