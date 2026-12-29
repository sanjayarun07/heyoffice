/** Brush editing: the arithmetic of strokes and the request sent with a painted mask. Kept apart from the screen so it can be tested. */

export interface Stroke {
  /** brush width as a share of the picture's width */
  size: number
  /** takes paint away instead of adding it */
  erase: boolean
  /** points as shares of the picture's width and height */
  points: Array<[number, number]>
}

/** the mask is saved no larger than this on its long side: the painted area is rough by nature */
export const MASK_LONG = 1024
export const BRUSH_MIN = 0.02
export const BRUSH_MAX = 0.25
export const BRUSH_START = 0.07

/** The size of the saved mask for a picture of this size. */
export function maskSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, MASK_LONG / Math.max(width, height, 1))
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

/** Whether anything is left painted: an erase stroke after the last paint stroke may have removed it all, so only paint counts. */
export const hasPaint = (strokes: Stroke[]): boolean => strokes.some((s) => !s.erase && s.points.length > 0)

interface Pen {
  lineCap: string
  lineJoin: string
  lineWidth: number
  strokeStyle: unknown
  fillStyle: unknown
  globalCompositeOperation: string
  beginPath(): void
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  stroke(): void
  arc(x: number, y: number, r: number, a: number, b: number): void
  fill(): void
}

/**
 * Draws the strokes on a canvas of `width` x `height`. `paint` is the colour of painted areas; an erase stroke
 * either cuts through to what is under the canvas (`eraseTo` absent, for the overlay on the picture) or is drawn
 * in `eraseTo` (black, for the saved mask).
 */
export function drawStrokes(ctx: Pen, strokes: Stroke[], width: number, height: number, paint: string, eraseTo?: string): void {
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (const s of strokes) {
    if (!s.points.length) continue
    const erasing = s.erase && !eraseTo
    ctx.globalCompositeOperation = erasing ? 'destination-out' : 'source-over'
    const colour = s.erase ? (eraseTo ?? '#000') : paint
    ctx.strokeStyle = colour
    ctx.fillStyle = colour
    ctx.lineWidth = Math.max(1, s.size * width)
    const [x0, y0] = s.points[0]!
    if (s.points.length === 1) {
      // a tap leaves a dot
      ctx.beginPath()
      ctx.arc(x0 * width, y0 * height, ctx.lineWidth / 2, 0, Math.PI * 2)
      ctx.fill()
      continue
    }
    ctx.beginPath()
    ctx.moveTo(x0 * width, y0 * height)
    for (const [x, y] of s.points.slice(1)) ctx.lineTo(x * width, y * height)
    ctx.stroke()
  }
  ctx.globalCompositeOperation = 'source-over'
}

/** The message sent with a brush edit. */
export function brushRequest(picture: string, mask: string, wish: string): string {
  const what = wish.replace(/\s+/g, ' ').trim().replace(/[.]+$/, '')
  return `Brush edit of ${picture}: ${what}. Change only the area I painted (mask: ${mask}) and show me the result. No questions or plan needed.`
}
