import { Film, ImagePlus, X } from 'lucide-react'
import { memo, useEffect, useRef, useState } from 'react'
import { requestFor, TOOLS, TOOLS_NEED, type Tool } from './toolsList'

interface Props {
  /** ids of the tool servers this HeyOffice has; null until the config has loaded */
  servers: string[] | null
  /** starts a chat with the pictures attached and the request sent; false when it could not start */
  onRun: (request: string, files: File[], needs: string[]) => Promise<boolean>
  /** opens the brush screen with no picture chosen yet */
  onBrush: () => void
}

const MAX_BYTES = 20 * 1024 * 1024
const MAX_VIDEO_BYTES = 40 * 1024 * 1024
const GROUPS: Array<Tool['group']> = ['Marketing', 'Image', 'Video', 'Camera and light']

/** One-step picture tools: choose one, add a picture, and it runs in a new chat. */
export const Tools = memo(function Tools({ servers, onRun, onBrush }: Props) {
  const [open, setOpen] = useState<Tool | null>(null)
  const available = servers?.includes(TOOLS_NEED) ?? false

  return (
    <div className="studio">
      <div className="studio-inner">
        <h2 className="empty-title">Tools</h2>
        <p className="empty-sub">One-step jobs for a picture or clip you already have. Pick a tool, add your file, and it runs.</p>

        {servers && !available && (
          <p className="memory-empty tools-none">This HeyOffice has no image tools switched on, so these cannot run here.</p>
        )}

        {GROUPS.map((group) => (
          <section key={group} className="tools-group">
            <h3 className="group-label">{group}</h3>
            <ul className="studio-grid">
              {TOOLS.filter((t) => t.group === group && (!servers || (t.needs ?? []).every((n) => servers.includes(n)))).map((t) => (
                <li key={t.id} className="studio-card">
                  <button className="tool-card" onClick={() => (t.brush ? onBrush() : setOpen(t))} disabled={!available}>
                    <span className="tool-pair" aria-hidden="true">
                      <img src={t.before} alt="" loading="lazy" decoding="async" />
                      {t.after && <img src={t.after} alt="" loading="lazy" decoding="async" />}
                    </span>
                    <span className="studio-text tool-text">
                      <span className="studio-title">{t.title}</span>
                      <span className="studio-about">{t.tagline}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      {open && <RunTool tool={open} onClose={() => setOpen(null)} onRun={onRun} />}
    </div>
  )
})

function RunTool({ tool, onClose, onRun }: { tool: Tool; onClose: () => void; onRun: Props['onRun'] }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [files, setFiles] = useState<Array<File | null>>(() => tool.inputs.map(() => null))
  const [value, setValue] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    const el = dialog.current
    if (el && !el.open) el.showModal()
    return () => {
      alive.current = false
    }
  }, [])

  // previews are addresses of the chosen files, given back when a file changes or the dialog goes
  const [previews, setPreviews] = useState<Array<string | null>>(() => tool.inputs.map(() => null))
  useEffect(() => {
    const urls = files.map((f) => (f ? URL.createObjectURL(f) : null))
    setPreviews(urls)
    return () => urls.forEach((u) => u && URL.revokeObjectURL(u))
  }, [files])

  const choose = (at: number, file: File | undefined): void => {
    if (!file) return
    if (tool.inputs[at]?.video) {
      if (!file.type.startsWith('video/')) return setError('That file is not a video. Choose an MP4, MOV or WebM clip.')
      if (file.size > MAX_VIDEO_BYTES) return setError('That clip is larger than 40 MB. Choose a shorter one.')
    } else {
      if (!file.type.startsWith('image/')) return setError('That file is not a picture. Choose a PNG, JPEG or WebP image.')
      if (file.size > MAX_BYTES) return setError('That picture is larger than 20 MB. Choose a smaller one.')
    }
    setError(null)
    setFiles((list) => list.map((f, i) => (i === at ? file : f)))
  }

  const ready = files.every(Boolean) && !busy && (!tool.required || value.trim().length > 0)
  const run = async (): Promise<void> => {
    if (!ready) return
    setBusy(true)
    setError(null)
    const ok = await onRun(requestFor(tool, value), files as File[], tool.needs ?? [])
    // on success the app has moved to the new chat and this dialog is gone
    if (!ok && alive.current) {
      setBusy(false)
      setError('That did not start. Check the message at the top of the page and try again.')
    }
  }

  return (
    <dialog
      ref={dialog}
      className="memory studio-detail tool-run"
      aria-labelledby="tool-run-title"
      onClose={onClose}
      onCancel={(e) => {
        // not while the pictures are on their way
        if (busy) e.preventDefault()
      }}
      onClick={(e) => {
        if (e.target === dialog.current && !busy) dialog.current?.close()
      }}
    >
      <form
        className="memory-body"
        onSubmit={(e) => {
          e.preventDefault()
          void run()
        }}
      >
        <header className="memory-head">
          <h2 id="tool-run-title">{tool.title}</h2>
          <button type="button" className="icon-btn" aria-label="Close tool" disabled={busy} onClick={() => dialog.current?.close()}>
            <X size={20} />
          </button>
        </header>
        <p className="memory-intro">{tool.tagline}.</p>

        <div className="tool-slots">
          {tool.inputs.map((input, i) => (
            <label key={input.label} className={`tool-slot${previews[i] ? ' filled' : ''}`}>
              <input
                type="file"
                accept={input.video ? 'video/mp4,video/quicktime,video/webm' : 'image/png,image/jpeg,image/webp'}
                className="visually-hidden"
                disabled={busy}
                onChange={(e) => {
                  choose(i, e.target.files?.[0])
                  e.target.value = ''
                }}
              />
              {previews[i] ? (
                input.video ? (
                  <video src={previews[i]!} muted playsInline preload="metadata" aria-label={`${input.label}: ${files[i]!.name}`} />
                ) : (
                  <img src={previews[i]!} alt={`${input.label}: ${files[i]!.name}`} />
                )
              ) : (
                <span className="tool-slot-empty">
                  {input.video ? <Film size={24} aria-hidden="true" /> : <ImagePlus size={24} aria-hidden="true" />}
                  {input.video ? 'Choose a clip' : 'Choose a picture'}
                </span>
              )}
              <span className="tool-slot-label">{input.label}</span>
            </label>
          ))}
        </div>

        {tool.field && (
          <label className="tool-field">
            <span>{tool.field.label}{tool.required ? '' : ' (optional)'}</span>
            <input
              type="text"
              value={value}
              maxLength={tool.required ? 700 : 300}
              placeholder={tool.field.placeholder}
              disabled={busy}
              onChange={(e) => setValue(e.target.value)}
            />
          </label>
        )}

        {error && (
          <p className="memory-error" role="alert">
            {error}
          </p>
        )}

        <footer className="memory-foot">
          <span className="memory-count">Runs in a new chat and takes about {tool.slow ? 'a minute' : '20 seconds'}.</span>
          <button type="submit" className="btn-wide primary studio-go" disabled={!ready}>
            {busy ? 'Starting…' : 'Run'}
          </button>
        </footer>
      </form>
    </dialog>
  )
}
