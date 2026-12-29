/**
 * Reframing: giving a clip a new shape (a landscape shot for a phone screen, a tall one for a wide player)
 * without black bars. Two ways: cut a window of the new shape out of the picture, moving it to stay on what
 * matters, or keep the whole picture and fill the rest of the frame with a blurred copy of itself.
 * Everything here is arithmetic, so it can be tested without ffmpeg.
 */

export const REFRAME_SHAPES = { landscape: 16 / 9, portrait: 9 / 16, square: 1 } as const
export type ReframeShape = keyof typeof REFRAME_SHAPES
export const REFRAME_FILLS = ['crop', 'blur'] as const
export type ReframeFill = (typeof REFRAME_FILLS)[number]
export const REFRAME_FOCUS = ['auto', 'center', 'left', 'right', 'top', 'bottom'] as const
/** a named place, or where the window sits from 0 (left or top) to 1 (right or bottom): one number to hold it there, several to move it evenly through the clip */
export type ReframeFocus = (typeof REFRAME_FOCUS)[number] | number[]

/** frames a second looked at when following the subject, and the most looked at in one clip */
export const SAMPLE_FPS = 2
export const MAX_SAMPLES = 60
/** width of the small copies the subject is found in */
export const SAMPLE_WIDTH = 96
/** the largest result, on its long side: the size clips are finished at */
const MAX_LONG = 1920
/** a crop smaller than this on its short side is enlarged to it, so a phone cut of a 720p clip is not a 404-pixel strip */
const MIN_SHORT = 720

const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2)

export interface Window {
  /** size of the window cut out of the source, in source pixels */
  w: number
  h: number
  /** the direction it can move in, and how far: the source's spare pixels along it */
  axis: 'x' | 'y'
  slack: number
}

/** The largest window of the new shape that fits in the picture. */
export function cropWindow(width: number, height: number, shape: ReframeShape): Window {
  const ratio = REFRAME_SHAPES[shape]
  const wide = width / height > ratio
  const w = wide ? Math.min(width, even(height * ratio)) : width - (width % 2)
  const h = wide ? height - (height % 2) : Math.min(height, even(width / ratio))
  return wide ? { w, h, axis: 'x', slack: width - w } : { w, h, axis: 'y', slack: height - h }
}

/** The size the result is saved at: never above the finishing size, and a thin crop is enlarged. */
export function outputSize(w: number, h: number): { w: number; h: number } {
  const short = Math.min(w, h)
  const long = Math.max(w, h)
  const scale = long > MAX_LONG ? MAX_LONG / long : short < MIN_SHORT ? Math.min(MIN_SHORT / short, MAX_LONG / long) : 1
  return { w: even(w * scale), h: even(h * scale) }
}

/**
 * Where the window should sit in each sampled frame, as 0 (left or top) to 1 (right or bottom).
 * `frames` are small RGB pictures of `fw` x `fh` pixels, three bytes each. The subject is taken to be what
 * stands out in colour from the picture as a whole (a red mug on a wooden table, a person against a wall) and,
 * less so, what moves. This is the fallback for when no model can look at the frames: it is right about a
 * lone bright object or a moving one and wrong about a scene with several colourful things. Detail alone is not used: foliage and patterned cloth have plenty and are rarely the subject.
 */
export function followSubject(frames: Uint8Array[], fw: number, fh: number, window: Window, sourceLength: number): number[] {
  const along = window.axis === 'x' ? fw : fh
  const size = Math.max(1, Math.round((along * (window.axis === 'x' ? window.w : window.h)) / sourceLength))
  const room = along - size
  if (room <= 0 || !frames.length) return frames.map(() => 0.5)
  const pixels = fw * fh
  const centres: number[] = []
  frames.forEach((frame, n) => {
    const before = frames[n - 1]
    let r = 0
    let g = 0
    let b = 0
    for (let p = 0; p < pixels; p++) {
      r += frame[p * 3]!
      g += frame[p * 3 + 1]!
      b += frame[p * 3 + 2]!
    }
    r /= pixels
    g /= pixels
    b /= pixels
    const energy = new Float64Array(along)
    for (let y = 0; y < fh; y++)
      for (let x = 0; x < fw; x++) {
        const p = (y * fw + x) * 3
        // Colour counts in full and brightness for a quarter: a bright window or a dark corner differs from the
        // rest of the picture as much as the subject does, but is rarely what the shot is about.
        const pr = frame[p]!
        const pg = frame[p + 1]!
        const pb = frame[p + 2]!
        const hue = Math.abs(pr - pg - (r - g)) + Math.abs(pb - pg - (b - g))
        const apart = hue + 0.25 * Math.abs(pr + pg + pb - r - g - b) / 3
        const moved = before ? Math.abs(frame[p]! - before[p]!) + Math.abs(frame[p + 1]! - before[p + 1]!) + Math.abs(frame[p + 2]! - before[p + 2]!) : 0
        // squared, so a small area that stands out strongly beats a large one that differs a little (sky, a wall)
        const across = window.axis === 'x' ? y / fh : x / fw
        const central = 1 - 0.5 * Math.abs(across - 0.5) * 2
        energy[window.axis === 'x' ? x : y]! += (apart * apart) / 255 + moved * central
      }
    let sum = 0
    for (let i = 0; i < size; i++) sum += energy[i]!
    let best = -1
    let bestAt = room / 2
    for (let start = 0; start <= room; start++) {
      if (start > 0) sum += energy[start + size - 1]! - energy[start - 1]!
      // a window off-centre has to earn it: up to half is taken off at the far edge
      const off = Math.abs(start - room / 2) / (room / 2 || 1)
      const score = sum * (1 - 0.5 * off * off)
      if (score > best) {
        best = score
        bestAt = start
      }
    }
    centres.push(bestAt / room)
  })
  return smooth(centres)
}

/** Steadies the path: a median takes out single-frame jumps, an average turns steps into slow moves. */
export function smooth(values: number[]): number[] {
  if (values.length < 3) return values.slice()
  const pick = (list: number[], i: number): number => list[Math.max(0, Math.min(list.length - 1, i))]!
  const median = values.map((_, i) => [-2, -1, 0, 1, 2].map((d) => pick(values, i + d)).sort((a, b) => a - b)[2]!)
  // about two seconds either side at the sampling rate
  const reach = 2 * SAMPLE_FPS
  // Past either end the path is carried on as a mirror image through the end point. Repeating the end value
  // instead would drag the first and last seconds towards the middle and leave a moving subject behind.
  const last = median.length - 1
  const beyond = (i: number): number =>
    i < 0 ? 2 * median[0]! - pick(median, -i) : i > last ? 2 * median[last]! - pick(median, 2 * last - i) : median[i]!
  const averaged = median.map((_, i) => {
    let sum = 0
    for (let d = -reach; d <= reach; d++) sum += beyond(i + d)
    return Math.max(0, Math.min(1, sum / (2 * reach + 1)))
  })
  const low = Math.min(...averaged)
  const high = Math.max(...averaged)
  // the subject barely moved: a still frame looks better than a slow drift
  if (high - low < 0.12) return averaged.map(() => (low + high) / 2)
  return averaged
}

/** The ffmpeg expression for the window's offset over time: straight lines between the sampled positions. */
export function pathExpression(positions: number[], slack: number, stepSeconds: number): string {
  const at = positions.map((p) => Math.round(Math.max(0, Math.min(1, p)) * slack))
  if (at.every((v) => v === at[0])) return String(at[0] ?? Math.round(slack / 2))
  let expr = String(at[at.length - 1])
  for (let i = at.length - 2; i >= 0; i--) {
    const t0 = (i * stepSeconds).toFixed(3)
    const t1 = ((i + 1) * stepSeconds).toFixed(3)
    const line = at[i] === at[i + 1] ? String(at[i]) : `${at[i]}+(${at[i + 1]! - at[i]!})*(t-${t0})/${stepSeconds.toFixed(3)}`
    expr = `if(lt(t,${t1}),${line},${expr})`
  }
  return expr
}

export interface ReframePlan {
  /** the video filter chain, from the source's picture to the result's */
  filter: string
  width: number
  height: number
}

const FIXED: Record<Exclude<(typeof REFRAME_FOCUS)[number], 'auto'>, { x: number; y: number }> = {
  center: { x: 0.5, y: 0.5 },
  left: { x: 0, y: 0.5 },
  right: { x: 1, y: 0.5 },
  top: { x: 0.5, y: 0 },
  bottom: { x: 0.5, y: 1 },
}

/** The filter that cuts the window out. `path` holds the followed positions when focus is auto. */
export function cropPlan(
  width: number,
  height: number,
  shape: ReframeShape,
  focus: ReframeFocus,
  path?: { positions: number[]; stepSeconds: number },
): ReframePlan {
  const win = cropWindow(width, height, shape)
  const out = outputSize(win.w, win.h)
  const fixed = typeof focus !== 'string' || focus === 'auto' ? FIXED.center : FIXED[focus]
  const moving = (typeof focus !== 'string' || focus === 'auto') && path?.positions.length ? pathExpression(path.positions, win.slack, path.stepSeconds) : undefined
  const x = win.axis === 'x' ? (moving ?? String(Math.round(fixed.x * win.slack))) : '0'
  const y = win.axis === 'y' ? (moving ?? String(Math.round(fixed.y * win.slack))) : '0'
  const scale = out.w === win.w && out.h === win.h ? '' : `,scale=${out.w}:${out.h}:flags=lanczos`
  return { filter: `crop=${win.w}:${win.h}:'${x}':'${y}'${scale},setsar=1,format=yuv420p`, width: out.w, height: out.h }
}

/** The whole picture, centred, over a blurred and slightly darkened copy of itself that fills a frame of w x h. */
export function blurFill(w: number, h: number, label: string, out: string): string {
  // the background is blurred at a quarter of the size: far faster, and it is blurred anyway
  const bw = even(w / 4)
  const bh = even(h / 4)
  return (
    `${label}split[${out}a][${out}b];` +
    `[${out}a]scale=${bw}:${bh}:force_original_aspect_ratio=increase,crop=${bw}:${bh},boxblur=6:2,scale=${w}:${h},eq=brightness=-0.06[${out}bg];` +
    `[${out}b]scale=${w}:${h}:force_original_aspect_ratio=decrease[${out}fg];` +
    `[${out}bg][${out}fg]overlay=(W-w)/2:(H-h)/2`
  )
}

/** The filter graph that keeps the whole picture in a frame of the new shape. Ends in [v]. */
export function blurPlan(width: number, height: number, shape: ReframeShape): ReframePlan {
  const ratio = REFRAME_SHAPES[shape]
  // the frame that holds the whole picture at its own size
  const full = width / height > ratio ? { w: width, h: width / ratio } : { w: height * ratio, h: height }
  const scale = Math.min(1, MAX_LONG / Math.max(full.w, full.h))
  const w = even(full.w * scale)
  const h = even(full.h * scale)
  return { filter: `${blurFill(w, h, '[0:v]', 'r')},setsar=1,format=yuv420p[v]`, width: w, height: h }
}

/** Whether two pictures have the same shape, near enough that fitting one to the other shows no bars worth filling (a 864x496 draft is 16:9 for this purpose). */
export const sameShape = (aw: number, ah: number, bw: number, bh: number): boolean => Math.abs(aw / ah - bw / bh) / (bw / bh) < 0.04

/** Frames shown to a model to find the subject: at most this many, about one every two seconds. */
export const MAX_LOOK_FRAMES = 6
export const lookFrameCount = (seconds: number): number => Math.max(2, Math.min(MAX_LOOK_FRAMES, Math.ceil(seconds / 2) + 1))

/** What a model is asked about the frames. `axis` is the direction the window can move in. */
export function subjectPrompt(count: number, axis: 'x' | 'y', shape: ReframeShape): string {
  const [from, to] = axis === 'x' ? ['the left edge', 'the right edge'] : ['the top edge', 'the bottom edge']
  return (
    `These are ${count} frames of one video clip, in order from its start to its end. The clip is being cropped to ${shape} for another screen shape, ` +
    `so part of each frame will be cut away, and the crop should stay on what the shot is about: the face of the person speaking, the product being shown, the thing the camera follows. ` +
    `For each frame, say where the centre of that subject is along the ${axis === 'x' ? 'width' : 'height'} of the frame, as a number from 0 (${from}) to 1 (${to}). ` +
    `Name the same subject in every frame; if it is not visible in a frame, give the place it was last. ` +
    `Answer with a JSON array of exactly ${count} numbers and nothing else, for example [0.42, 0.45].`
  )
}

/** The numbers out of a model's answer, or nothing when the answer is not the list asked for. */
export function subjectAnswer(text: string, count: number): number[] | undefined {
  const found = /\[[^\[\]]*\]/.exec(text)?.[0]
  if (!found) return undefined
  try {
    const list = JSON.parse(found) as unknown
    if (!Array.isArray(list) || list.length !== count || !list.every((v) => typeof v === 'number' && Number.isFinite(v))) return undefined
    return (list as number[]).map((v) => Math.max(0, Math.min(1, v)))
  } catch {
    return undefined
  }
}

/** Turns where the subject's centre is (0 to 1 along the source) into where the window sits (0 to 1 of its slack). */
export function windowFor(centre: number, window: Window, sourceLength: number): number {
  if (window.slack <= 0) return 0.5
  const size = window.axis === 'x' ? window.w : window.h
  return Math.max(0, Math.min(1, (centre * sourceLength - size / 2) / window.slack))
}

/** A hand-off between a few looked-at frames: positions closer together than this are one held position. */
export function settle(positions: number[]): number[] {
  if (!positions.length) return positions
  const low = Math.min(...positions)
  const high = Math.max(...positions)
  return high - low < 0.12 ? positions.map(() => (low + high) / 2) : positions
}
