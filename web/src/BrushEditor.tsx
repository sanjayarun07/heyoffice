import { Brush, Eraser, ImagePlus, Trash2, Undo2, X } from 'lucide-react'
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { BRUSH_MAX, BRUSH_MIN, BRUSH_START, drawStrokes, hasPaint, maskSize, type Stroke } from './brushLib'

interface Props {
  /** the picture to paint on; absent when the person picks one from their device first */
  src?: string
  name?: string
  onClose: () => void
  /** resolves false when it could not be sent, so the screen stays open with what was painted */
  onApply: (mask: Blob, wish: string, file?: File) => Promise<boolean>
}

const MAX_BYTES = 20 * 1024 * 1024
const PAINT = '#ff713e'
const QUICK = [
  { label: 'Remove it', wish: 'Remove this and fill in what would naturally be behind it' },
  { label: 'Replace it', wish: 'Replace this with ' },
  { label: 'Change colour', wish: 'Change the colour of this to ' },
]

/** Paint over part of a picture and say what should change there. Only the painted area is changed. */
export const BrushEditor = memo(function BrushEditor({ src, name, onClose, onApply }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const ring = useRef<HTMLSpanElement>(null)
  const wishBox = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [local, setLocal] = useState<string | null>(null)
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null)
  const [strokes, setStrokes] = useState<Stroke[]>([])
  const [erase, setErase] = useState(false)
  const [size, setSize] = useState(BRUSH_START)
  const [wish, setWish] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** the stroke being drawn: kept out of state so a pointer move does not render the whole screen */
  const drawing = useRef<Stroke | null>(null)
  const alive = useRef(true)
  const picture = src ?? local

  useEffect(() => {
    alive.current = true
    const el = dialog.current
    if (el && !el.open) el.showModal()
    return () => {
      alive.current = false
    }
  }, [])

  // the address of a picture chosen from the device is given back when it changes or the screen closes
  useEffect(() => {
    if (!file) return
    const url = URL.createObjectURL(file)
    setLocal(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  const repaint = useCallback(
    (list: Stroke[]) => {
      const el = canvas.current
      const ctx = el?.getContext('2d')
      if (!el || !ctx) return
      ctx.clearRect(0, 0, el.width, el.height)
      drawStrokes(ctx, list, el.width, el.height, PAINT)
    },
    [],
  )
  useEffect(() => repaint(strokes), [strokes, natural, repaint])

  /** while a stroke is drawn the picture is repainted once a frame, however many pointer moves arrive */
  const frame = useRef(0)
  const strokesRef = useRef(strokes)
  strokesRef.current = strokes
  const repaintSoon = useCallback(() => {
    if (frame.current) return
    frame.current = requestAnimationFrame(() => {
      frame.current = 0
      repaint(drawing.current ? [...strokesRef.current, drawing.current] : strokesRef.current)
    })
  }, [repaint])
  useEffect(() => () => cancelAnimationFrame(frame.current), [])

  const at = (e: React.PointerEvent<HTMLCanvasElement>): [number, number] => {
    const box = e.currentTarget.getBoundingClientRect()
    return [Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)), Math.max(0, Math.min(1, (e.clientY - box.top) / box.height))]
  }
  const moveRing = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    const el = ring.current
    if (!el) return
    const box = e.currentTarget.getBoundingClientRect()
    const width = size * box.width
    el.style.width = el.style.height = `${width}px`
    el.style.transform = `translate(${e.clientX - box.left - width / 2}px, ${e.clientY - box.top - width / 2}px)`
    el.style.opacity = e.pointerType === 'mouse' ? '1' : '0'
  }
  const down = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    if (busy || (e.pointerType === 'mouse' && e.button !== 0)) return
    try {
      // keeps the stroke going when the pointer leaves the picture
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // a pointer the browser no longer knows: the stroke still works inside the picture
    }
    drawing.current = { size, erase, points: [at(e)] }
    repaintSoon()
  }
  const move = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    moveRing(e)
    const stroke = drawing.current
    if (!stroke) return
    const [x, y] = at(e)
    const last = stroke.points[stroke.points.length - 1]!
    // points closer than a third of a percent add nothing but weight
    if (Math.abs(x - last[0]) + Math.abs(y - last[1]) < 0.003) return
    stroke.points.push([x, y])
    repaintSoon()
  }
  const up = (): void => {
    const stroke = drawing.current
    drawing.current = null
    if (stroke) setStrokes((list) => [...list, stroke])
  }

  const choose = (picked: File | undefined): void => {
    if (!picked) return
    if (!picked.type.startsWith('image/')) return setError('That file is not a picture. Choose a PNG, JPEG or WebP image.')
    if (picked.size > MAX_BYTES) return setError('That picture is larger than 20 MB. Choose a smaller one.')
    setError(null)
    setStrokes([])
    setNatural(null)
    setFile(picked)
  }

  const painted = hasPaint(strokes)
  const ready = !!natural && painted && wish.trim().length > 1 && !busy
  const apply = async (): Promise<void> => {
    if (!ready || !natural) return
    setBusy(true)
    setError(null)
    try {
      const { width, height } = maskSize(natural.width, natural.height)
      const sheet = document.createElement('canvas')
      sheet.width = width
      sheet.height = height
      const ctx = sheet.getContext('2d')
      if (!ctx) throw new Error('This browser could not prepare the painted area.')
      ctx.fillStyle = '#000'
      ctx.fillRect(0, 0, width, height)
      drawStrokes(ctx, strokes, width, height, '#fff', '#000')
      const mask = await new Promise<Blob | null>((resolve) => sheet.toBlob(resolve, 'image/png'))
      if (!mask) throw new Error('This browser could not prepare the painted area.')
      const ok = await onApply(mask, wish, file ?? undefined)
      // on success the app has moved on and closed this screen
      if (!ok && alive.current) {
        setBusy(false)
        setError('That did not start. Check the message at the top of the page and try again.')
      }
    } catch (err) {
      if (!alive.current) return
      setBusy(false)
      setError(err instanceof Error ? err.message : 'That did not work. Try again.')
    }
  }

  return (
    <dialog
      ref={dialog}
      className="memory brush"
      aria-labelledby="brush-title"
      onClose={onClose}
      onCancel={(e) => {
        if (busy) e.preventDefault()
      }}
    >
      <form
        className="memory-body brush-body"
        onSubmit={(e) => {
          e.preventDefault()
          void apply()
        }}
      >
        <header className="memory-head">
          <h2 id="brush-title">Brush edit</h2>
          <button type="button" className="icon-btn" aria-label="Close brush edit" disabled={busy} onClick={() => dialog.current?.close()}>
            <X size={20} />
          </button>
        </header>
        <p className="memory-intro">Paint over the part to change, then say what should happen there. The rest of the picture stays as it is.</p>

        <div className="brush-stage">
          {picture ? (
            <div className="brush-frame">
              <img
                src={picture}
                alt={name ?? file?.name ?? 'The picture to edit'}
                draggable={false}
                onLoad={(e) => setNatural({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
                onError={() => setError('That picture could not be opened.')}
              />
              {natural && (
                <canvas
                  ref={canvas}
                  className={erase ? 'erasing' : ''}
                  {...maskSize(natural.width, natural.height)}
                  aria-label="Painting area: drag over the part of the picture to change"
                  onPointerDown={down}
                  onPointerMove={move}
                  onPointerUp={up}
                  onPointerCancel={up}
                  onPointerLeave={() => {
                    if (ring.current) ring.current.style.opacity = '0'
                  }}
                />
              )}
              <span ref={ring} className="brush-ring" aria-hidden="true" />
            </div>
          ) : (
            <label className="brush-pick">
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="visually-hidden"
                onChange={(e) => {
                  choose(e.target.files?.[0])
                  e.target.value = ''
                }}
              />
              <ImagePlus size={28} aria-hidden="true" />
              <span>Choose a picture</span>
              <span className="field-hint">PNG, JPEG or WebP, up to 20 MB</span>
            </label>
          )}
        </div>

        <div className="brush-tools" role="group" aria-label="Brush">
          <div className="brush-seg" role="group" aria-label="Mode">
            <button type="button" className={erase ? '' : 'on'} aria-pressed={!erase} disabled={!natural || busy} onClick={() => setErase(false)}>
              <Brush size={16} aria-hidden="true" />
              Paint
            </button>
            <button type="button" className={erase ? 'on' : ''} aria-pressed={erase} disabled={!natural || busy} onClick={() => setErase(true)}>
              <Eraser size={16} aria-hidden="true" />
              Erase
            </button>
          </div>
          <label className="brush-size">
            <span>Size</span>
            <input
              type="range"
              min={BRUSH_MIN}
              max={BRUSH_MAX}
              step={0.01}
              value={size}
              disabled={!natural || busy}
              onChange={(e) => setSize(Number(e.target.value))}
              aria-valuetext={`${Math.round(size * 100)}% of the picture's width`}
            />
          </label>
          <span className="brush-actions">
            <button type="button" className="text-btn" disabled={!strokes.length || busy} onClick={() => setStrokes((list) => list.slice(0, -1))}>
              <Undo2 size={16} aria-hidden="true" />
              Undo
            </button>
            <button type="button" className="text-btn" disabled={!strokes.length || busy} onClick={() => setStrokes([])}>
              <Trash2 size={16} aria-hidden="true" />
              Clear
            </button>
          </span>
        </div>

        <label className="field brush-wish">
          <span>What should happen in the painted area?</span>
          <input
            ref={wishBox}
            type="text"
            value={wish}
            maxLength={500}
            placeholder="e.g. remove the spoon, or make the mug deep blue"
            disabled={busy}
            onChange={(e) => setWish(e.target.value)}
          />
        </label>
        <div className="brush-quick">
          {QUICK.map((q) => (
            <button
              key={q.label}
              type="button"
              className="chip"
              disabled={busy}
              onClick={() => {
                setWish(q.wish)
                wishBox.current?.focus()
              }}
            >
              {q.label}
            </button>
          ))}
        </div>

        {error && (
          <p className="memory-error" role="alert">
            {error}
          </p>
        )}

        <footer className="memory-foot">
          <span className="memory-count">{!picture ? 'Choose a picture to start.' : !painted ? 'Paint over the part to change.' : 'Takes about 20 seconds.'}</span>
          <button type="submit" className="btn-wide primary studio-go" disabled={!ready}>
            {busy ? 'Starting…' : 'Apply'}
          </button>
        </footer>
      </form>
    </dialog>
  )
})
