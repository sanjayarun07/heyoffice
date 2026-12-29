/**
 * Motion graphics from a description of the scene: text, boxes and circles, each with a time on screen and a way of
 * arriving. The model describes; this file draws every frame. No code written by the model is run, so the tool needs
 * no sandbox, and the same description always gives the same film.
 */

export const MOTION_FPS = 24
export const MOTION_MAX_SECONDS = 30
export const MOTION_MAX_LAYERS = 40
const MAX_TEXT = 200
const ENTER_SECONDS = 0.5
const EXIT_SECONDS = 0.4
const TYPE_SECONDS_PER_LETTER = 0.04

export const MOTION_SHAPES = {
  landscape: { width: 1280, height: 720 },
  portrait: { width: 720, height: 1280 },
  square: { width: 720, height: 720 },
} as const
export type MotionShape = keyof typeof MOTION_SHAPES

export const ENTERS = ['none', 'fade', 'rise', 'slide', 'pop', 'grow', 'grow-up', 'type'] as const
export type Enter = (typeof ENTERS)[number]

export interface MotionLayer {
  kind: 'text' | 'box' | 'circle'
  text: string
  /** a number that runs from one value to another while the layer arrives, shown in place of `text` */
  count?: { from: number; to: number; decimals: number; prefix: string; suffix: string; seconds: number }
  /** percent of the frame: where a text is anchored, a box's top left corner, a circle's centre */
  x: number
  y: number
  /** percent of the frame, for a box */
  w: number
  h: number
  /** text height as percent of the frame's height; a circle's radius as percent of its width; a box's corner in pixels */
  size: number
  color: string
  align: 'left' | 'center' | 'right'
  weight: 'regular' | 'bold'
  opacity: number
  from: number
  to: number
  enter: Enter
  exit: 'none' | 'fade'
}

export interface MotionSpec {
  shape: MotionShape
  seconds: number
  background: string
  /** a second colour makes the background a top-to-bottom gradient */
  backgroundTo?: string
  layers: MotionLayer[]
}

const num = (v: unknown, fallback: number, min: number, max: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback
/** Only plain hex colours are taken: the value goes into the drawing as written. */
const colour = (v: unknown, fallback: string): string => (typeof v === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(v.trim()) ? v.trim() : fallback)

/** Checks a description and fills in what was left out. Throws with a message the model can act on. */
export function parseMotion(input: Record<string, unknown>): MotionSpec {
  const shape = (typeof input.shape === 'string' && input.shape in MOTION_SHAPES ? input.shape : 'landscape') as MotionShape
  const seconds = num(input.seconds, 5, 1, MOTION_MAX_SECONDS)
  const raw = Array.isArray(input.layers) ? input.layers : []
  if (!raw.length) throw new Error('layers is required: at least one text, box or circle')
  if (raw.length > MOTION_MAX_LAYERS) throw new Error(`At most ${MOTION_MAX_LAYERS} layers in one motion graphic; this has ${raw.length}`)
  const layers = raw.map((value, i): MotionLayer => {
    const l = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
    const kind = l.kind === 'box' || l.kind === 'circle' ? l.kind : 'text'
    const text = typeof l.text === 'string' ? l.text.slice(0, MAX_TEXT) : ''
    const c = l.count && typeof l.count === 'object' ? (l.count as Record<string, unknown>) : undefined
    if (kind === 'text' && !text && !c) throw new Error(`Layer ${i + 1} is a text with no text`)
    const from = num(l.from, 0, 0, seconds)
    const to = num(l.to, seconds, 0, seconds)
    if (to - from < 0.1) throw new Error(`Layer ${i + 1} is on screen from ${from} to ${to}: it needs at least a tenth of a second`)
    const enter = (ENTERS as readonly string[]).includes(String(l.enter)) ? (l.enter as Enter) : 'fade'
    return {
      kind,
      text,
      count: c
        ? {
            from: num(c.from, 0, -1e12, 1e12),
            to: num(c.to, 100, -1e12, 1e12),
            decimals: Math.round(num(c.decimals, 0, 0, 3)),
            prefix: typeof c.prefix === 'string' ? c.prefix.slice(0, 12) : '',
            suffix: typeof c.suffix === 'string' ? c.suffix.slice(0, 12) : '',
            seconds: num(c.seconds, 1.5, 0.2, seconds),
          }
        : undefined,
      x: num(l.x, kind === 'box' ? 10 : 50, -50, 150),
      y: num(l.y, kind === 'box' ? 10 : 50, -50, 150),
      w: num(l.w, 30, 0.1, 200),
      h: num(l.h, 10, 0.1, 200),
      size: num(l.size, kind === 'text' ? 8 : kind === 'circle' ? 10 : 0, 0, kind === 'box' ? 400 : 60),
      color: colour(l.color, kind === 'text' ? '#ffffff' : '#ff713e'),
      align: l.align === 'left' || l.align === 'right' ? l.align : 'center',
      weight: l.weight === 'regular' ? 'regular' : 'bold',
      opacity: num(l.opacity, 1, 0, 1),
      from,
      to,
      enter,
      exit: l.exit === 'fade' ? 'fade' : 'none',
    }
  })
  return {
    shape,
    seconds,
    background: colour(input.background, '#0d0d0f'),
    backgroundTo: typeof input.background_to === 'string' ? colour(input.background_to, '') || undefined : undefined,
    layers,
  }
}

const escapeXml = (s: string): string => s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!)
const easeOut = (p: number): number => 1 - Math.pow(1 - p, 3)
/** goes a little past the end and settles, for "pop" */
const easeBack = (p: number): number => 1 + 2.7 * Math.pow(p - 1, 3) + 1.7 * Math.pow(p - 1, 2)
const r2 = (n: number): number => Math.round(n * 100) / 100
const FONT = 'Arial, Helvetica Neue, Helvetica, Liberation Sans, DejaVu Sans, sans-serif'

function layerSvg(l: MotionLayer, t: number, width: number, height: number): string {
  if (t < l.from || t >= l.to) return ''
  const since = t - l.from
  const arriving = l.enter === 'none' ? 1 : Math.min(1, since / ENTER_SECONDS)
  const p = easeOut(arriving)
  let opacity = l.opacity
  if (l.enter !== 'none' && l.enter !== 'grow' && l.enter !== 'grow-up' && l.enter !== 'type') opacity *= p
  if (l.exit === 'fade') opacity *= Math.min(1, (l.to - t) / EXIT_SECONDS)
  if (opacity <= 0.004) return ''

  let dx = 0
  let dy = 0
  let scale = 1
  if (l.enter === 'rise') dy = (1 - p) * height * 0.04
  if (l.enter === 'slide') dx = -(1 - p) * width * 0.08
  if (l.enter === 'pop') scale = 0.6 + 0.4 * easeBack(arriving)

  const x = (l.x / 100) * width
  const y = (l.y / 100) * height
  const fade = opacity < 1 ? ` opacity="${r2(opacity)}"` : ''

  if (l.kind === 'box') {
    let w = (l.w / 100) * width
    let h = (l.h / 100) * height
    let top = y
    if (l.enter === 'grow') w *= p
    if (l.enter === 'grow-up') {
      top = y + h * (1 - p)
      h *= p
    }
    if (w < 0.5 || h < 0.5) return ''
    const move = dx || dy || scale !== 1 ? ` transform="translate(${r2(dx + (x + w / 2) * (1 - scale))} ${r2(dy + (top + h / 2) * (1 - scale))}) scale(${r2(scale)})"` : ''
    return `<rect x="${r2(x)}" y="${r2(top)}" width="${r2(w)}" height="${r2(h)}" rx="${r2(Math.min(l.size, w / 2, h / 2))}" fill="${l.color}"${fade}${move}/>`
  }
  if (l.kind === 'circle') {
    const grow = l.enter === 'grow' || l.enter === 'grow-up' ? p : scale
    const radius = (l.size / 100) * width * grow
    if (radius < 0.5) return ''
    return `<circle cx="${r2(x + dx)}" cy="${r2(y + dy)}" r="${r2(radius)}" fill="${l.color}"${fade}/>`
  }

  let text = l.text
  if (l.count) {
    const q = easeOut(Math.min(1, since / l.count.seconds))
    const value = l.count.from + (l.count.to - l.count.from) * q
    text = `${l.count.prefix}${value.toLocaleString('en-US', { minimumFractionDigits: l.count.decimals, maximumFractionDigits: l.count.decimals })}${l.count.suffix}`
  } else if (l.enter === 'type') {
    text = text.slice(0, Math.ceil(since / TYPE_SECONDS_PER_LETTER))
    if (!text) return ''
  }
  const wanted = (l.size / 100) * height
  // a bold sans letter is about 0.58 of its size wide: a line that would run off the frame is drawn smaller
  const widest = l.text.length * wanted * 0.58
  const size = widest > width * 0.92 ? Math.max(14, (width * 0.92) / (l.text.length * 0.58)) : wanted
  const anchor = l.align === 'left' ? 'start' : l.align === 'right' ? 'end' : 'middle'
  const move = dx || dy || scale !== 1 ? ` transform="translate(${r2(dx + x * (1 - scale))} ${r2(dy + y * (1 - scale))}) scale(${r2(scale)})"` : ''
  return `<text x="${r2(x)}" y="${r2(y + size * 0.35)}" font-family="${FONT}" font-size="${r2(size)}" font-weight="${l.weight === 'bold' ? 700 : 400}" text-anchor="${anchor}" fill="${l.color}"${fade}${move}>${escapeXml(text)}</text>`
}

/** The picture at time `t`, as SVG. Later layers are drawn over earlier ones. */
export function motionFrame(spec: MotionSpec, t: number): string {
  const { width, height } = MOTION_SHAPES[spec.shape]
  const ground = spec.backgroundTo
    ? `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${spec.background}"/><stop offset="1" stop-color="${spec.backgroundTo}"/></linearGradient></defs><rect width="${width}" height="${height}" fill="url(#g)"/>`
    : `<rect width="${width}" height="${height}" fill="${spec.background}"/>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${ground}${spec.layers.map((l) => layerSvg(l, t, width, height)).join('')}</svg>`
}

export const motionFrameCount = (spec: MotionSpec): number => Math.max(1, Math.round(spec.seconds * MOTION_FPS))

/** The ffmpeg arguments that turn the numbered frame pictures into a clip with a silent sound track, so it joins like any other clip. */
export function motionArgs(pattern: string, seconds: number, out: string): string[] {
  return [
    '-v', 'error', '-y',
    '-framerate', String(MOTION_FPS), '-i', pattern,
    '-f', 'lavfi', '-t', seconds.toFixed(3), '-i', 'anullsrc=r=44100:cl=stereo',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', String(MOTION_FPS),
    '-c:a', 'aac', '-b:a', '96k', '-shortest', '-movflags', '+faststart', '-f', 'mp4', out,
  ]
}
