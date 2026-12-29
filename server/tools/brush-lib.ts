/**
 * Brush editing: the person paints over part of a picture and says what should change there. The painted
 * area arrives as a mask (white where painted). The edit model is given the part of the picture around the
 * paint, so it works at full detail on what matters, and its answer is laid back only where the person
 * painted, with a soft edge. Whatever the model does outside the paint is thrown away: the rest of the
 * picture stays exactly as it was, pixel for pixel.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg'
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe'

/** the mask is read at this width to find where the paint is */
export const MASK_READ = 128
/** the piece handed to the edit model is at least this large on each side, where the picture allows */
const MIN_PIECE = 512
/** and is sent no larger than this on its long side: edit models answer at about this size anyway */
const MAX_SENT = 2048

export interface Box {
  x: number
  y: number
  w: number
  h: number
}

/** The painted area of a mask read as grey bytes of `mw` x `mh`: its bounding box as fractions, and how much is painted. */
export function paintedArea(grey: Uint8Array, mw: number, mh: number): { box: { x0: number; y0: number; x1: number; y1: number }; share: number } | undefined {
  let x0 = mw
  let y0 = mh
  let x1 = -1
  let y1 = -1
  let count = 0
  for (let y = 0; y < mh; y++)
    for (let x = 0; x < mw; x++)
      if (grey[y * mw + x]! > 127) {
        count++
        if (x < x0) x0 = x
        if (x > x1) x1 = x
        if (y < y0) y0 = y
        if (y > y1) y1 = y
      }
  if (!count) return undefined
  return { box: { x0: x0 / mw, y0: y0 / mh, x1: (x1 + 1) / mw, y1: (y1 + 1) / mh }, share: count / (mw * mh) }
}

/**
 * The piece of the picture given to the edit model: the painted box with room around it, so the model sees
 * what the area sits in. A painted area that covers most of the picture gets the whole picture.
 */
export function pieceFor(width: number, height: number, box: { x0: number; y0: number; x1: number; y1: number }): Box {
  const bw = (box.x1 - box.x0) * width
  const bh = (box.y1 - box.y0) * height
  if (bw * bh > 0.5 * width * height) return { x: 0, y: 0, w: width - (width % 2), h: height - (height % 2) }
  // half the painted size again on every side, and never a tiny piece
  const w = Math.min(width, Math.max(MIN_PIECE, bw * 2))
  const h = Math.min(height, Math.max(MIN_PIECE, bh * 2))
  // a piece much wider than tall (or the reverse) is squared up a little: edit models handle ordinary shapes best
  const side = Math.max(w, h)
  const pw = Math.min(width, Math.max(w, Math.min(side, h * 2)))
  const ph = Math.min(height, Math.max(h, Math.min(side, w * 2)))
  const cx = ((box.x0 + box.x1) / 2) * width
  const cy = ((box.y0 + box.y1) / 2) * height
  const even = (n: number): number => Math.max(2, Math.floor(n / 2) * 2)
  const fw = even(pw)
  const fh = even(ph)
  const x = Math.round(Math.max(0, Math.min(width - fw, cx - fw / 2)))
  const y = Math.round(Math.max(0, Math.min(height - fh, cy - fh / 2)))
  return { x, y, w: fw, h: fh }
}

/** Where the painted area is inside the piece, in words a model can act on. */
export function whereInPiece(width: number, height: number, box: { x0: number; y0: number; x1: number; y1: number }, piece: Box): string {
  const left = (box.x0 * width - piece.x) / piece.w
  const right = (box.x1 * width - piece.x) / piece.w
  const top = (box.y0 * height - piece.y) / piece.h
  const bottom = (box.y1 * height - piece.y) / piece.h
  const pct = (v: number): number => Math.round(Math.max(0, Math.min(1, v)) * 100)
  const across = (a: number, b: number, low: string, high: string): string => {
    const mid = (a + b) / 2
    return mid < 0.36 ? low : mid > 0.64 ? high : 'middle'
  }
  const h = across(left, right, 'left', 'right')
  const v = across(top, bottom, 'upper', 'lower')
  const place = h === 'middle' && v === 'middle' ? 'the middle' : v === 'middle' ? `the ${h} side` : h === 'middle' ? `the ${v} part` : `the ${v} ${h}`
  return `${place} of the picture, from ${pct(left)}% to ${pct(right)}% of the way across and from ${pct(top)}% to ${pct(bottom)}% of the way down`
}

/** The request the edit model gets for the piece. */
export function piecePrompt(instruction: string, where: string): string {
  return `${instruction.trim().replace(/[.\s]+$/, '')}. This applies to one area only: ${where}. Keep the framing, the light, the colours and everything outside that area exactly as they are, and make the changed area sit naturally in its surroundings.`
}

/** The filter graph that lays the edited piece back over the original, only where the mask is white. Inputs: 0 original, 1 edited piece, 2 mask. */
export function layBackGraph(width: number, height: number, piece: Box): string {
  // the edge is softened over about 1.5% of the piece, so the change fades into its surroundings instead of showing a cut line
  const soft = Math.max(2, Math.round(Math.min(piece.w, piece.h) * 0.015))
  return (
    `[1:v]scale=${piece.w}:${piece.h}:flags=lanczos,format=rgb24[e];` +
    `[2:v]scale=${width}:${height},format=gray,crop=${piece.w}:${piece.h}:${piece.x}:${piece.y},gblur=sigma=${soft}[m];` +
    `[e][m]alphamerge[fg];[0:v][fg]overlay=${piece.x}:${piece.y}:format=auto,format=rgb24[out]`
  )
}

function ffmpeg(args: string[], signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(FFMPEG, args, { timeout: 60_000, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer', signal }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout)
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return reject(new Error('ffmpeg is not installed on the server, so a brush edit cannot be put together'))
      reject(new Error(`The picture could not be processed: ${stderr.toString().trim().split('\n').slice(-2).join(' | ').slice(0, 300)}`))
    })
  })
}

export async function pictureSize(file: string): Promise<{ width: number; height: number }> {
  const out = await new Promise<string>((resolve, reject) => {
    execFile(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file], { timeout: 30_000 }, (err, stdout) =>
      err ? reject(new Error((err as NodeJS.ErrnoException).code === 'ENOENT' ? 'ffmpeg is not installed on the server, so a brush edit cannot be put together' : 'The picture could not be read')) : resolve(String(stdout)),
    )
  })
  const [width, height] = out.trim().split(',').map(Number)
  if (!width || !height) throw new Error('The picture could not be read')
  return { width, height }
}

/** Reads the mask small and grey. */
export async function readMask(file: string, signal?: AbortSignal): Promise<{ grey: Uint8Array; mw: number; mh: number }> {
  const { width, height } = await pictureSize(file).catch(() => {
    throw new Error('The mask could not be read as a picture. It should be the PNG the person painted.')
  })
  const mw = MASK_READ
  const mh = Math.max(2, Math.round((MASK_READ * height) / width))
  const grey = await ffmpeg(['-v', 'error', '-i', file, '-frames:v', '1', '-vf', `scale=${mw}:${mh}:flags=area,format=gray`, '-f', 'rawvideo', '-'], signal)
  if (grey.length < mw * mh) throw new Error('The painted area could not be read')
  return { grey, mw, mh }
}

/** The size the piece is sent at: its own, or scaled to fit MAX_SENT. */
export function sentSize(piece: Box): { w: number; h: number } {
  const scale = Math.min(1, MAX_SENT / Math.max(piece.w, piece.h))
  const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2)
  return scale === 1 ? { w: piece.w, h: piece.h } : { w: even(piece.w * scale), h: even(piece.h * scale) }
}

/** The piece of the original, as PNG bytes. */
export function cutPiece(file: string, piece: Box, signal?: AbortSignal): Promise<Buffer> {
  const sent = sentSize(piece)
  const scale = sent.w === piece.w ? '' : `,scale=${sent.w}:${sent.h}:flags=lanczos`
  return ffmpeg(['-v', 'error', '-i', file, '-frames:v', '1', '-vf', `crop=${piece.w}:${piece.h}:${piece.x}:${piece.y}${scale}`, '-f', 'image2pipe', '-c:v', 'png', '-'], signal)
}

/**
 * The picture as it is shown, as a PNG: a phone photo can be stored sideways with a tag that says how to turn it.
 * The person painted on the picture as shown, so every later step works on this copy.
 */
export async function upright(file: string, out: string, signal?: AbortSignal): Promise<void> {
  await ffmpeg(['-v', 'error', '-y', '-i', file, '-frames:v', '1', '-c:v', 'png', '-compression_level', '1', out], signal)
}

/** The finished picture: the original with the edited piece laid in where the mask is white. PNG bytes, or JPEG for a photo that was one. */
export function layBack(original: string, editedPiece: string, mask: string, width: number, height: number, piece: Box, jpeg = false, signal?: AbortSignal): Promise<Buffer> {
  const codec = jpeg ? ['-c:v', 'mjpeg', '-q:v', '2'] : ['-c:v', 'png']
  return ffmpeg(
    ['-v', 'error', '-i', original, '-i', editedPiece, '-i', mask, '-filter_complex', layBackGraph(width, height, piece), '-map', '[out]', '-frames:v', '1', '-f', 'image2pipe', ...codec, '-'],
    signal,
  )
}

export class NothingPainted extends Error {}

export interface BrushResult {
  bytes: Buffer
  /** how much of the picture was painted, 0 to 1 */
  share: number
  /** the model answered in another shape than it was given, so the change may sit slightly off */
  offShape: boolean
}

/**
 * The whole brush edit. `run` is the edit model: it gets the piece as PNG bytes and the request for it, and
 * returns the changed piece. Everything else happens here, on this machine.
 */
export async function brushEdit(
  original: string,
  mask: string,
  instruction: string,
  run: (piece: Buffer, request: string) => Promise<{ bytes: Buffer; ext: string }>,
  jpeg = false,
  signal?: AbortSignal,
): Promise<BrushResult> {
  const work = await mkdtemp(join(tmpdir(), 'heyoffice-brush-'))
  try {
    const read = await readMask(mask, signal)
    const area = paintedArea(read.grey, read.mw, read.mh)
    if (!area) throw new NothingPainted()
    const flat = join(work, 'original.png')
    await upright(original, flat, signal)
    const { width, height } = await pictureSize(flat)
    const piece = pieceFor(width, height, area.box)
    const cut = await cutPiece(flat, piece, signal)
    const edited = await run(cut, piecePrompt(instruction, whereInPiece(width, height, area.box, piece)))
    const editedPath = join(work, `piece.${edited.ext.replace(/[^a-z0-9]/gi, '') || 'png'}`)
    await writeFile(editedPath, edited.bytes)
    const got = await pictureSize(editedPath)
    const want = piece.w / piece.h
    const offShape = Math.abs(got.width / got.height - want) / want > 0.04
    const bytes = await layBack(flat, editedPath, mask, width, height, piece, jpeg, signal)
    return { bytes, share: area.share, offShape }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
