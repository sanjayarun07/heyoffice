import {
  AlertCircle,
  AtSign,
  Check,
  ChevronRight,
  Download,
  Eye,
  FileSpreadsheet,
  FileText,
  Paperclip,
  Presentation,
} from 'lucide-react'
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { api, baseName, extOf, formatSize, isAudio, isPicture, isVideo, type FileRef, type Step, type UiMessage } from './api'

const REMARK = [remarkGfm]

const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={REMARK}
        components={{
          a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer noopener" />,
          table: ({ node: _node, ...props }) => (
            <div className="table-wrap">
              <table {...props} />
            </div>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
})

export function FileIcon({ path, size = 20 }: { path: string; size?: number }) {
  const ext = extOf(path)
  if (ext === 'xlsx' || ext === 'csv') return <FileSpreadsheet size={size} />
  if (ext === 'pptx') return <Presentation size={size} />
  return <FileText size={size} />
}

const PICTURES = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif'])

const CHANGE_LABEL = { created: 'Created', updated: 'Updated', uploaded: 'Attached' } as const

const FileCard = memo(function FileCard({
  conversationId,
  file,
  onPreview,
  onTag,
  tagged,
}: {
  conversationId: string
  file: FileRef
  onPreview: (file: FileRef) => void
  onTag: (file: FileRef) => void
  tagged: boolean
}) {
  const ext = extOf(file.path)
  if (isVideo(file.path) || isAudio(file.path)) {
    const src = api.fileUrl(conversationId, file.path, file.mtime)
    return (
      <figure className={`image-card media-card${isAudio(file.path) ? ' audio' : ''}`}>
        {isVideo(file.path) ? (
          // metadata only: a chat with ten clips must not download ten videos on open
          <video src={src} controls preload="metadata" playsInline aria-label={baseName(file.path)} />
        ) : (
          <audio src={src} controls preload="none" aria-label={baseName(file.path)} />
        )}
        <figcaption>
          <span className="file-name">{baseName(file.path)}</span>
          <button
            className={`tag-btn${tagged ? ' on' : ''}`}
            aria-pressed={tagged}
            title={tagged ? 'Remove from your message' : 'Refer to this file in your message'}
            onClick={() => onTag(file)}
          >
            <AtSign size={14} />
            {tagged ? 'Tagged' : 'Tag'}
          </button>
          <a className="icon-btn" href={src} download={baseName(file.path)} aria-label={`Download ${baseName(file.path)}`} title="Download">
            <Download size={18} />
          </a>
        </figcaption>
      </figure>
    )
  }
  if (PICTURES.has(ext))
    return (
      <figure className="image-card">
        <button
          className="image-main"
          onClick={() => onPreview(file)}
          aria-label={`Open ${baseName(file.path)}`}
        >
          <img
            src={api.fileUrl(conversationId, file.path, file.mtime)}
            alt={baseName(file.path)}
            loading="lazy"
            decoding="async"
          />
        </button>
        <figcaption>
          <span className="file-name">{baseName(file.path)}</span>
          <button
            className={`tag-btn${tagged ? ' on' : ''}`}
            aria-pressed={tagged}
            title={tagged ? 'Remove from your message' : 'Refer to this image in your message'}
            onClick={() => onTag(file)}
          >
            <AtSign size={14} />
            {tagged ? 'Tagged' : 'Tag'}
          </button>
          <a
            className="icon-btn"
            href={api.fileUrl(conversationId, file.path, file.mtime)}
            download={baseName(file.path)}
            aria-label={`Download ${baseName(file.path)}`}
            title="Download"
          >
            <Download size={18} />
          </a>
        </figcaption>
      </figure>
    )
  return (
    <div className="file-card">
      <button
        className="file-main"
        onClick={() => onPreview(file)}
        aria-label={`Preview ${baseName(file.path)}`}
      >
        <span className={`file-icon type-${ext}`}>
          <FileIcon path={file.path} />
        </span>
        <span className="file-meta">
          <span className="file-name">{baseName(file.path)}</span>
          <span className="file-sub">
            {CHANGE_LABEL[file.change]} · {ext.toUpperCase()} · {formatSize(file.size)}
          </span>
        </span>
        <span className="file-action" aria-hidden="true">
          <Eye size={16} />
        </span>
      </button>
      <a
        className="icon-btn"
        href={api.fileUrl(conversationId, file.path)}
        download={baseName(file.path)}
        aria-label={`Download ${baseName(file.path)}`}
      >
        <Download size={18} />
      </a>
    </div>
  )
})

function StepIcon({ status }: { status: Step['status'] }) {
  if (status === 'running') return <span className="spinner" aria-hidden="true" />
  if (status === 'error') return <AlertCircle size={14} className="step-error" />
  return <Check size={14} className="step-ok" />
}

const Steps = memo(function Steps({ steps, live }: { steps: Step[]; live: boolean }) {
  const [open, setOpen] = useState(false)
  const current = steps[steps.length - 1]!
  const working = live && current.status === 'running'
  const failed = steps.filter((s) => s.status === 'error').length
  const summary = working
    ? current.label
    : `${steps.length} ${steps.length === 1 ? 'step' : 'steps'}${failed ? ` · ${failed} failed` : ''}`
  return (
    <div className="steps">
      <button className="steps-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {live ? <span className="spinner" aria-hidden="true" /> : null}
        <span className="steps-summary">{summary}</span>
        <ChevronRight size={14} className={`chevron${open ? ' open' : ''}`} />
      </button>
      {open && (
        <ol className="steps-list">
          {steps.map((s) => (
            <li key={s.id}>
              <StepIcon status={s.status} />
              <span>{s.label}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
})

const Message = memo(function Message({
  conversationId,
  message,
  live,
  onPreview,
  onTag,
  taggedPaths,
}: {
  conversationId: string
  message: UiMessage
  live: boolean
  onPreview: (file: FileRef) => void
  onTag: (file: FileRef) => void
  taggedPaths: Set<string>
}) {
  if (message.role === 'user') {
    return (
      <div className="msg user">
        {message.attachments?.length ? (
          <ul className="attached">
            {message.attachments.map((a) => (
              <li key={a.path}>
                <button className="chip" onClick={() => onPreview(a)}>
                  <Paperclip size={14} />
                  {baseName(a.path)}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {message.tagged?.length ? (
          <ul className="tagged-row" aria-label="Tagged in this message">
            {message.tagged.map((t) => (
              <li key={t.path}>
                <button
                  className="tagged-thumb"
                  onClick={() => onPreview(t)}
                  title={baseName(t.path)}
                  aria-label={`Open ${baseName(t.path)}`}
                >
                  {isPicture(t.path) ? (
                    <img src={api.fileUrl(conversationId, t.path, t.mtime)} alt="" loading="lazy" decoding="async" />
                  ) : (
                    <FileIcon path={t.path} />
                  )}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="bubble">{message.text}</div>
      </div>
    )
  }
  const waiting = live && !message.text && !message.steps?.length
  return (
    <div className="msg assistant">
      {message.steps?.length ? <Steps steps={message.steps} live={live} /> : null}
      {waiting && (
        <div className="thinking" role="status">
          <span className="spinner" aria-hidden="true" />
          Thinking…
        </div>
      )}
      {message.text && <Markdown text={message.text} />}
      {message.files?.length ? (
        <div className="files">
          {message.files.map((f) => (
            <FileCard
              key={f.path}
              conversationId={conversationId}
              file={f}
              onPreview={onPreview}
              onTag={onTag}
              tagged={taggedPaths.has(f.path)}
            />
          ))}
        </div>
      ) : null}
      {message.stopped && <p className="note">Stopped.</p>}
      {message.error && (
        <p className="note error" role="alert">
          <AlertCircle size={16} />
          {message.error}
        </p>
      )}
    </div>
  )
})

export function MessageList({
  conversationId,
  messages,
  running,
  loading,
  onPreview,
  onTag,
  taggedPaths,
}: {
  conversationId: string
  messages: UiMessage[]
  running: boolean
  loading: boolean
  onPreview: (file: FileRef) => void
  onTag: (file: FileRef) => void
  taggedPaths: Set<string>
}) {
  const scroller = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  useEffect(() => {
    stick.current = true
  }, [conversationId])

  // follow the reply only while the reader is already at the bottom
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [messages])

  // a picture or video that finishes loading makes the page taller after the messages were drawn
  const follow = () => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }

  const lastId = messages[messages.length - 1]?.id
  return (
    <div
      className="scroller"
      ref={scroller}
      onLoadCapture={follow}
      onLoadedMetadataCapture={follow}
      onScroll={(e) => {
        const el = e.currentTarget
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
      }}
    >
      <div className="column" aria-live="polite" aria-busy={running}>
        {loading && <p className="note">Loading conversation…</p>}
        {messages.map((m) => (
          <Message
            key={m.id}
            conversationId={conversationId}
            message={m}
            live={running && m.id === lastId}
            onPreview={onPreview}
            onTag={onTag}
            taggedPaths={taggedPaths}
          />
        ))}
      </div>
    </div>
  )
}

const SUGGESTIONS_DOCS = [
  {
    title: 'Write a document',
    text: 'Write a one-page project brief for a mobile app redesign as a Word document, with goals, scope, a timeline table and risks.',
  },
  {
    title: 'Build a spreadsheet',
    text: 'Create a 12-month budget spreadsheet for a five-person startup with categories, monthly columns and live total formulas.',
  },
  {
    title: 'Make a short deck',
    text: 'Make a five-slide presentation introducing our company to a new enterprise customer: who we are, what we do, proof, pricing, next steps.',
  },
  {
    title: 'Create a PDF',
    text: 'Write a one-page onboarding checklist for a new engineer joining a small team, and give it to me as a PDF.',
  },
]

const SUGGESTIONS_TEXT = [
  { title: 'Explain something', text: 'Explain how OAuth 2.0 authorization code flow works, step by step.' },
  { title: 'Draft a message', text: 'Draft a polite email asking a vendor for a two-week extension on a delivery.' },
  { title: 'Compare options', text: 'Compare PostgreSQL and SQLite for a small internal tool, and recommend one.' },
  { title: 'Plan something', text: 'Outline a four-week launch plan for a new mobile app feature.' },
]

const SUGGESTIONS_WEB = [
  { title: 'Research a topic', text: 'What changed in the latest Model Context Protocol specification? Summarise it with sources.' },
  { title: 'Compare products', text: 'Compare the three most popular open-source vector databases today: strengths, limits and licences, with sources.' },
  { title: 'Check a fact', text: 'What is the current stable version of Node.js and when does its support end? Cite the source.' },
  { title: 'Summarise a page', text: 'Read https://modelcontextprotocol.io and give me a five-point summary.' },
]

const SUGGESTIONS_IMAGES = [
  { title: 'Design a logo', text: 'Create a simple flat logo for a coffee subscription called Blue Door: a blue door with a coffee cup, on white.' },
  { title: 'Make an illustration', text: 'Create a landscape illustration of a small team working around a table, warm colours, flat style.' },
  { title: 'Edit a photo', text: 'I will attach a photo. Remove the background and put the subject on a plain light grey backdrop.' },
  { title: 'Make a poster', text: 'Create a portrait poster for a Friday team lunch with the words "Team Lunch, Friday 1 pm" in bold type.' },
]

const SUGGESTIONS_VIDEO = [
  { title: 'Make a short ad', text: 'Make a 20-second ad for a coffee subscription called Blue Door: four shots with a voiceover. Show me the plan first.' },
  { title: 'Animate an image', text: 'Create an image of a paper boat on a pond, then turn it into a 5-second clip with gentle ripples.' },
  { title: 'Explain something', text: 'Make a 30-second explainer video on how a password manager keeps you safe, with narration. Show me the script and shot list first.' },
  { title: 'Record a voiceover', text: 'Record this as a voiceover in a British voice: "Welcome to the team. Here is what your first week looks like."' },
]

const EMPTY_COPY = {
  video: {
    sub: 'Describe a video and it plans the shots, makes the clips and voiceover, and joins them. Each clip takes a minute or two.',
    items: SUGGESTIONS_VIDEO,
  },
  images: {
    sub: 'Describe an image to create it, then ask for changes. Each version stays in the chat.',
    items: SUGGESTIONS_IMAGES,
  },
  documents: {
    sub: 'Ask for a document, spreadsheet, presentation, image or video and get a real file back, or attach one to edit.',
    items: SUGGESTIONS_DOCS,
  },
  web: {
    sub: 'Document tools are off. Ask a question and it will search the web and read pages to answer.',
    items: SUGGESTIONS_WEB,
  },
  text: { sub: 'Tools are off for this chat. Ask anything.', items: SUGGESTIONS_TEXT },
} as const

export function EmptyState({
  mode,
  onPick,
}: {
  mode: keyof typeof EMPTY_COPY
  onPick: (text: string) => void
}) {
  const { sub, items } = EMPTY_COPY[mode]
  return (
    <div className="empty">
      <div className="empty-inner">
        <h2 className="empty-title">What should we make?</h2>
        <p className="empty-sub">{sub}</p>
        <ul className="suggestions">
          {items.map((s) => (
            <li key={s.title}>
              <button className="suggestion" onClick={() => onPick(s.text)}>
                <span className="suggestion-title">{s.title}</span>
                <span className="suggestion-text">{s.text}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}
