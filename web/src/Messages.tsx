import {
  Brush,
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
import { awaitsGoAhead, GO_AHEAD } from './plan'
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
  onBrush,
  tagged,
}: {
  conversationId: string
  file: FileRef
  onPreview: (file: FileRef) => void
  onTag: (file: FileRef) => void
  onBrush: (file: FileRef) => void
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
          {ext !== 'gif' && (
            <button className="tag-btn brush-btn" title="Paint over part of this picture and change only that part" onClick={() => onBrush(file)}>
              <Brush size={14} />
              Brush
            </button>
          )}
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

/** When this page first saw each running step, to show how long it has been going. A reload starts the count again. */
const firstSeen = new Map<string, number>()
function startOf(id: string): number {
  let at = firstSeen.get(id)
  if (!at) {
    // old entries are dropped so a long session does not keep every step id it ever showed
    if (firstSeen.size > 500) firstSeen.clear()
    at = Date.now()
    firstSeen.set(id, at)
  }
  return at
}

/** The time now, refreshed every second while `active`; nothing ticks when no work is running. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

function elapsed(from: number, now: number): string {
  const secs = Math.max(0, Math.round((now - from) / 1000))
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`
}

/** What to expect from the slow kinds of step, from timings measured on real turns. */
const SLOW_STEPS: Array<[RegExp, string]> = [
  [/generate_video$/, 'A video clip usually takes one to two minutes.'],
  [/(assemble_video|add_captions)$/, 'Joining and captioning a video takes up to a minute.'],
  [/(generate_image|edit_image)$/, 'An image usually takes about 20 seconds; upscaling, cutting out and try-on take about a minute.'],
  [/^delegate$/, 'A worker agent is doing this piece on its own. It can take a few minutes.'],
  [/finish_video$/, 'Finishing a clip at full size takes one to two minutes.'],
  [/edit_video$/, 'Changing a clip takes two to three minutes.'],
  [/talking_photo$/, 'A talking photo takes one to two minutes.'],
  [/generate_music$/, 'Music takes about half a minute.'],
  [/motion_graphic$/, 'Drawing a motion graphic takes a few seconds.'],
  [/estimate_cost$/, 'Working out what this plan will cost.'],
  [/^review$/, 'A reviewer is checking the finished work. This usually takes under a minute.'],
]

/** how many of the latest steps show while a turn runs, before the person opens the full list */
const LIVE_STEPS = 5

const Steps = memo(function Steps({ steps, live }: { steps: Step[]; live: boolean }) {
  // null until the person clicks: a running turn shows its latest steps, a finished one is folded away
  const [chosen, setChosen] = useState<boolean | null>(null)
  const running = steps.filter((s) => s.status === 'running')
  const failed = steps.filter((s) => s.status === 'error').length
  const done = steps.length - running.length
  const expanded = chosen ?? false
  const now = useNow(live)
  const hint = live && running.length ? SLOW_STEPS.find(([kind]) => kind.test(running[0]!.name))?.[1] : undefined
  const shown = expanded ? steps : live && chosen === null ? steps.slice(-LIVE_STEPS) : []
  const hidden = steps.length - shown.length

  let summary: string
  if (!live) summary = `${steps.length} ${steps.length === 1 ? 'step' : 'steps'}${failed ? ` · ${failed} failed` : ''}`
  else if (running.length) summary = `${running[0]!.label}${running.length > 1 ? ` (+${running.length - 1} more)` : ''}`
  else summary = 'Working out the next step…'

  return (
    <div className="steps">
      <button className="steps-toggle" aria-expanded={shown.length > 0} onClick={() => setChosen(shown.length === 0)}>
        {live ? <span className="spinner" aria-hidden="true" /> : null}
        {/* the line a screen reader hears as the work moves on; the list below is the detail */}
        <span className="steps-summary" role={live ? 'status' : undefined}>
          {summary}
        </span>
        {live && done > 0 ? <span className="steps-count">{done} done</span> : null}
        <ChevronRight size={14} className={`chevron${shown.length ? ' open' : ''}`} />
      </button>
      {shown.length > 0 && (
        <ol className="steps-list">
          {hidden > 0 && (
            <li className="steps-earlier">
              <button className="text-btn" onClick={() => setChosen(true)}>
                {hidden} earlier {hidden === 1 ? 'step' : 'steps'}
              </button>
            </li>
          )}
          {shown.map((s) => (
            <li key={s.id} className={s.status === 'running' ? 'now' : undefined}>
              <StepIcon status={s.status} />
              <span className="step-label">{s.label}</span>
              {live && s.status === 'running' ? <span className="step-time">{elapsed(startOf(s.id), now)}</span> : null}
            </li>
          ))}
        </ol>
      )}
      {live && (
        <p className="steps-hint">
          {hint ? `${hint} ` : ''}The work carries on if you close this page.
        </p>
      )}
    </div>
  )
})

/** The wait before the first step or word, with how long it has been, so a slow start does not look stuck. */
function Thinking({ id }: { id: string }) {
  const now = useNow(true)
  const from = startOf(id)
  return (
    <>
      Thinking… <span className="step-time">{elapsed(from, now)}</span>
    </>
  )
}

const Message = memo(function Message({
  conversationId,
  message,
  live,
  onPreview,
  onTag,
  onBrush,
  taggedPaths,
}: {
  conversationId: string
  message: UiMessage
  live: boolean
  onPreview: (file: FileRef) => void
  onTag: (file: FileRef) => void
  onBrush: (file: FileRef) => void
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
          <Thinking id={message.id} />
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
              onBrush={onBrush}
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
  onBrush,
  taggedPaths,
  onReply,
}: {
  conversationId: string
  messages: UiMessage[]
  running: boolean
  loading: boolean
  onPreview: (file: FileRef) => void
  onTag: (file: FileRef) => void
  onBrush: (file: FileRef) => void
  taggedPaths: Set<string>
  /** sends a short reply for the person, such as the go-ahead for a plan */
  onReply: (text: string) => void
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
  const planWaits = !running && !loading && awaitsGoAhead(messages[messages.length - 1])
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
            onBrush={onBrush}
            taggedPaths={taggedPaths}
          />
        ))}
        {planWaits && (
          <div className="plan-actions">
            <button className="btn-wide primary plan-go" onClick={() => onReply(GO_AHEAD)}>
              Go ahead
            </button>
            <span className="plan-hint">or type what to change</span>
          </div>
        )}
      </div>
    </div>
  )
}
