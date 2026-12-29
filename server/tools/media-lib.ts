import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MOTION_FPS, motionArgs, motionFrame, motionFrameCount, type MotionSpec } from './motion-lib'
import { SAMPLE_FPS, MAX_SAMPLES, SAMPLE_WIDTH, blurFill, blurPlan, cropPlan, cropWindow, followSubject, lookFrameCount, sameShape, settle, subjectAnswer, subjectPrompt, windowFor, type ReframeFill, type ReframeFocus, type ReframePlan, type ReframeShape } from './reframe-lib'
import { captionArgs, captionLayout, captionSvg, type Caption, type CaptionPosition, type Word } from './captions-lib'

export const VIDEO_DIR = 'videos'
export const AUDIO_DIR = 'audio'
export const MAX_CLIPS = 24
const POLL_MS = 5000
const VIDEO_TIMEOUT_MS = 12 * 60 * 1000
const SPEECH_TIMEOUT_MS = 120_000

export const VIDEO_SHAPES = {
  landscape: '1280x720',
  portrait: '720x1280',
  square: '720x720',
} as const
export type VideoShape = keyof typeof VIDEO_SHAPES
/** draft size: about half the price a second, for trying a shot before paying for it at full size */
export const DRAFT_SHAPES: Record<VideoShape, string> = { landscape: '854x480', portrait: '480x854', square: '480x480' }
/** the size a chosen clip is finished at */
export const FINISHED_SHAPES: Record<VideoShape, string> = { landscape: '1920x1080', portrait: '1080x1920', square: '1080x1080' }

/** The shape a picture of this width and height is closest to. */
export function shapeOf(width: number, height: number): VideoShape {
  const ratio = width / height
  return ratio > 1.2 ? 'landscape' : ratio < 0.84 ? 'portrait' : 'square'
}

// ---------- ffmpeg ----------

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg'
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe'

/** Runs a program with an argument list (no shell), bounded in time and output. */
function run(cmd: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, signal },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout)
        const e = err as NodeJS.ErrnoException & { killed?: boolean }
        if (e.code === 'ENOENT')
          return reject(new Error(`${cmd} is not installed on the server, so video and audio files cannot be processed`))
        if (e.killed) return reject(new Error(`${cmd} was stopped after ${Math.round(timeoutMs / 1000)} seconds`))
        // the last lines of ffmpeg's log say what was wrong with the input
        reject(new Error(`${cmd} failed: ${stderr.trim().split('\n').slice(-3).join(' | ').slice(0, 500)}`))
      },
    )
  })
}

export async function ffmpegAvailable(): Promise<boolean> {
  return run(FFMPEG, ['-version'], 10_000).then(
    () => true,
    () => false,
  )
}

export interface MediaInfo {
  seconds: number
  hasVideo: boolean
  hasAudio: boolean
  width?: number
  height?: number
}

export async function probe(file: string): Promise<MediaInfo> {
  const raw = await run(
    FFPROBE,
    ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', file],
    30_000,
  )
  const parsed = JSON.parse(raw) as {
    format?: { duration?: string }
    streams?: Array<{ codec_type?: string; width?: number; height?: number }>
  }
  const video = parsed.streams?.find((s) => s.codec_type === 'video')
  return {
    seconds: Number(parsed.format?.duration) || 0,
    hasVideo: !!video,
    hasAudio: !!parsed.streams?.some((s) => s.codec_type === 'audio'),
    width: video?.width,
    height: video?.height,
  }
}

/** A strip of evenly spaced frames, small enough to show a model: how it checks what a clip contains. */
export async function frameStrip(file: string, info: MediaInfo, count = 4): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'heyoffice-frames-'))
  try {
    const out = join(dir, 'strip.jpg')
    const n = Math.max(1, Math.min(8, count))
    const rate = n / Math.max(info.seconds, 0.1)
    await run(
      FFMPEG,
      // n frames spread evenly over the clip, side by side
      ['-v', 'error', '-y', '-i', file, '-vf', `fps=${rate.toFixed(4)},scale=360:-2,tile=${n}x1`, '-frames:v', '1', '-q:v', '5', out],
      60_000,
    )
    return await readFile(out)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** The picture cropped from its centre to fill a frame of `size` ("720x1280"), as JPEG: a start image in the clip's own shape. */
export async function fitToFrame(bytes: Buffer, size: string, signal?: AbortSignal): Promise<Buffer> {
  const [w, h] = size.split('x').map(Number) as [number, number]
  const dir = await mkdtemp(join(tmpdir(), 'heyoffice-fit-'))
  try {
    const src = join(dir, 'in')
    const out = join(dir, 'out.jpg')
    await writeFile(src, bytes)
    await run(
      FFMPEG,
      ['-v', 'error', '-y', '-i', src, '-vf', `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`, '-frames:v', '1', '-q:v', '2', out],
      30_000,
      signal,
    )
    return await readFile(out)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** The last frame of a clip, as JPEG: the picture the next clip starts on to carry straight on from this one. */
export async function lastFrame(file: string, signal?: AbortSignal): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'heyoffice-last-'))
  try {
    const out = join(dir, 'last.jpg')
    // each frame of the final half second is written over the same file, so the one left is the last
    await run(FFMPEG, ['-v', 'error', '-y', '-sseof', '-0.5', '-i', file, '-an', '-update', '1', '-q:v', '2', out], 60_000, signal)
    return await readFile(out)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** The arguments that cut [start, end) out of a clip, re-encoded so the cut lands on the exact frame. */
export function trimArgs(file: string, start: number, end: number, hasAudio: boolean, out: string): string[] {
  return [
    '-v', 'error', '-y',
    '-ss', start.toFixed(3), '-i', file, '-t', (end - start).toFixed(3),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
    ...(hasAudio ? ['-c:a', 'aac', '-b:a', '192k'] : ['-an']),
    '-movflags', '+faststart', '-f', 'mp4', out,
  ]
}

export async function trim(file: string, start: number, end: number, hasAudio: boolean, out: string, signal?: AbortSignal): Promise<void> {
  await run(FFMPEG, trimArgs(file, start, end, hasAudio, out), 5 * 60_000, signal)
}

// ---------- reframing ----------

/** Small RGB frames of a clip, evenly spaced, for finding where the subject is. */
async function sampleFrames(file: string, info: MediaInfo, signal?: AbortSignal): Promise<{ frames: Uint8Array[]; fw: number; fh: number; stepSeconds: number }> {
  const fw = SAMPLE_WIDTH
  const fh = Math.max(2, Math.round((SAMPLE_WIDTH * (info.height ?? 720)) / (info.width ?? 1280) / 2) * 2)
  const rate = Math.min(SAMPLE_FPS, MAX_SAMPLES / Math.max(info.seconds, 0.5))
  const raw = await new Promise<Buffer>((resolve, reject) => {
    execFile(
      FFMPEG,
      ['-v', 'error', '-i', file, '-an', '-vf', `fps=${rate.toFixed(4)},scale=${fw}:${fh},format=rgb24`, '-f', 'rawvideo', '-'],
      { timeout: 120_000, maxBuffer: (MAX_SAMPLES + 4) * fw * fh * 3, encoding: 'buffer', signal },
      (err, stdout) => (err ? reject(new Error('The clip could not be read to find its subject')) : resolve(stdout)),
    )
  })
  const frames: Uint8Array[] = []
  const bytes = fw * fh * 3
  for (let at = 0; at + bytes <= raw.length && frames.length < MAX_SAMPLES; at += bytes) frames.push(raw.subarray(at, at + bytes))
  return { frames, fw, fh, stepSeconds: 1 / rate }
}

/** A model that can look at pictures, asked where the subject is. */
export interface Looker {
  gateway: string
  key: string
  model: string
}

/** Where the subject's centre is in evenly spaced frames, by a model looking at them. Nothing when it cannot say. */
async function lookForSubject(file: string, info: MediaInfo, axis: 'x' | 'y', shape: ReframeShape, looker: Looker, signal?: AbortSignal): Promise<number[] | undefined> {
  const count = lookFrameCount(info.seconds)
  const dir = await mkdtemp(join(tmpdir(), 'heyoffice-look-'))
  try {
    // frame n is taken at n/(count-1) of the way through, the last one just before the end
    const span = Math.max(info.seconds - 0.1, 0.1)
    const pictures: string[] = []
    for (let n = 0; n < count; n++) {
      const out = join(dir, `${n}.jpg`)
      await run(FFMPEG, ['-v', 'error', '-y', '-ss', ((span * n) / (count - 1)).toFixed(3), '-i', file, '-frames:v', '1', '-vf', 'scale=512:512:force_original_aspect_ratio=decrease', '-q:v', '5', out], 30_000, signal)
      pictures.push((await readFile(out)).toString('base64'))
    }
    const res = await fetch(`${looker.gateway}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${looker.key}` },
      body: JSON.stringify({
        model: looker.model,
        // the answer is a dozen characters; the room is for a model that thinks before it answers
        max_tokens: 3000,
        messages: [
          {
            role: 'user',
            content: [
              ...pictures.map((data) => ({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${data}` } })),
              { type: 'text', text: subjectPrompt(count, axis, shape) },
            ],
          },
        ],
      }),
      signal: timed(45_000, signal),
    })
    if (!res.ok) return undefined
    const body = (await res.json()) as { choices?: Array<{ message?: { content?: unknown } }> }
    const content = body.choices?.[0]?.message?.content
    return typeof content === 'string' ? subjectAnswer(content, count) : undefined
  } catch (err) {
    // stopping the call stops the reframe; any other trouble falls back to finding the subject by colour
    if (signal?.aborted) throw err
    return undefined
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export interface Reframed extends ReframePlan {
  /** for a followed crop: whether the window moves during the clip */
  moves: boolean
  /** how the subject was found: by a model looking at frames, or by colour and movement */
  found?: 'looked' | 'colour'
}

/** Saves a copy of the clip in a new shape. The sound is carried over untouched. */
export async function reframe(
  file: string,
  info: MediaInfo,
  options: { shape: ReframeShape; fill: ReframeFill; focus: ReframeFocus; looker?: Looker },
  out: string,
  signal?: AbortSignal,
): Promise<Reframed> {
  const width = info.width ?? 1280
  const height = info.height ?? 720
  let plan: ReframePlan
  let moves = false
  let found: Reframed['found']
  if (options.fill === 'blur') plan = blurPlan(width, height, options.shape)
  else {
    let path: { positions: number[]; stepSeconds: number } | undefined
    const win = cropWindow(width, height, options.shape)
    if (typeof options.focus !== 'string') {
      // the places given are spread evenly from the first frame to the last
      const places = options.focus.length ? options.focus : [0.5]
      path = { positions: places, stepSeconds: places.length > 1 ? Math.max(info.seconds, 0.1) / (places.length - 1) : 1 }
      moves = places.some((p) => p !== places[0])
    } else if (options.focus === 'auto') {
      if (win.slack > 0) {
        const length = win.axis === 'x' ? width : height
        const seen = options.looker ? await lookForSubject(file, info, win.axis, options.shape, options.looker, signal) : undefined
        if (seen) {
          const positions = settle(seen.map((centre) => windowFor(centre, win, length)))
          path = { positions, stepSeconds: Math.max(info.seconds, 0.1) / (positions.length - 1) }
          found = 'looked'
        } else {
          const small = await sampleFrames(file, info, signal)
          path = { positions: followSubject(small.frames, small.fw, small.fh, win, length), stepSeconds: small.stepSeconds }
          found = 'colour'
        }
        moves = path.positions.some((p) => p !== path!.positions[0])
      }
    }
    plan = cropPlan(width, height, options.shape, options.focus, path)
  }
  const graph = options.fill === 'blur' ? ['-filter_complex', plan.filter, '-map', '[v]', '-map', '0:a?'] : ['-vf', plan.filter]
  await run(
    FFMPEG,
    ['-v', 'error', '-y', '-i', file, ...graph, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', ...(info.hasAudio ? ['-c:a', 'copy'] : ['-an']), '-movflags', '+faststart', '-f', 'mp4', out],
    Math.max(120_000, info.seconds * 20_000),
    signal,
  )
  return { ...plan, moves, found }
}

/** A copy of a picture small enough to show a model, as JPEG. */
export async function smallCopy(file: string, longest = 1280): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'heyoffice-small-'))
  try {
    const out = join(dir, 'small.jpg')
    await run(
      FFMPEG,
      ['-v', 'error', '-y', '-i', file, '-vf', `scale='min(${longest},iw)':'min(${longest},ih)':force_original_aspect_ratio=decrease`, '-frames:v', '1', '-q:v', '4', out],
      30_000,
    )
    return await readFile(out)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---------- saving ----------

/**
 * Claims the next free name in a folder (name, name-2, name-3: an existing file is
 * never replaced) and returns where to put the finished file.
 */
export async function claim(root: string, dir: string, stem: string, ext: string): Promise<{ rel: string; abs: string }> {
  const folder = join(root, dir)
  await mkdir(folder, { recursive: true })
  const taken = new Set((await readdir(folder)).map((n) => n.replace(/\.[A-Za-z0-9]+$/, '').toLowerCase()))
  for (let n = 1; n < 1000; n++) {
    const base = `${stem}${n === 1 ? '' : `-${n}`}`
    if (taken.has(base)) continue
    const abs = join(folder, `${base}.${ext}`)
    try {
      await writeFile(abs, '', { flag: 'wx' })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw err
    }
    return { rel: `${dir}/${base}.${ext}`, abs }
  }
  throw new Error('Too many files with that name; give a different file_name')
}

/** Fills a claimed name in one step, or gives the name back if producing the file failed. */
export async function fill(target: { abs: string }, produce: (tmp: string) => Promise<void>): Promise<void> {
  const tmp = `${target.abs}.${process.pid}.part`
  try {
    await produce(tmp)
    await rename(tmp, target.abs)
  } catch (err) {
    await rm(tmp, { force: true })
    await rm(target.abs, { force: true })
    throw err
  }
}

// ---------- history ----------

export interface MediaRecord {
  path: string
  how: 'video' | 'speech' | 'assembled' | 'captioned' | 'finished' | 'edited' | 'trimmed' | 'reframed' | 'music' | 'talking' | 'motion'
  prompt: string
  sources?: string[]
  seconds: number
  at: number
}

const INDEX = '.media.json'
let indexQueue: Promise<void> = Promise.resolve()

export async function readRecords(root: string): Promise<MediaRecord[]> {
  try {
    const parsed = JSON.parse(await readFile(join(root, INDEX), 'utf8')) as unknown
    return Array.isArray(parsed) ? (parsed as MediaRecord[]) : []
  } catch {
    return []
  }
}

export function record(root: string, entry: MediaRecord): Promise<void> {
  indexQueue = indexQueue
    .catch(() => undefined)
    .then(async () => {
      const all = [...(await readRecords(root)), entry].slice(-500)
      const tmp = join(root, `.media.${process.pid}.tmp`)
      await writeFile(tmp, JSON.stringify(all))
      await rename(tmp, join(root, INDEX))
    })
  return indexQueue
}

// ---------- gateway ----------

function timed(ms: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function errorOf(res: Response): Promise<string> {
  const raw = (await res.text()).slice(0, 600)
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } | string }
    return ((typeof parsed.error === 'string' ? parsed.error : parsed.error?.message) ?? raw).slice(0, 300)
  } catch {
    return raw.slice(0, 300)
  }
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(signal.reason instanceof Error ? signal.reason : new Error('Stopped'))
      },
      { once: true },
    )
  })

export interface VideoRequest {
  gateway: string
  key: string
  model: string
  prompt: string
  seconds: number
  size: string
  /** the first frame, for image-to-video; for the finishing model, the clip to finish */
  startImage?: { bytes: Buffer; mimeType: string; ext: string }
  /** the frame the clip ends on; sent together with the first frame */
  endImage?: { bytes: Buffer; mimeType: string }
  /** pictures of what must appear in the clip (a product, a character), without fixing any frame */
  references?: Array<{ bytes: Buffer; mimeType: string }>
  /** a web address of the clip to change: the model reads it from there, as it refuses a clip sent inside the request */
  sourceVideo?: string
  /** a portrait and the web address of a voice recording: the model makes the person in the portrait say it */
  talking?: { image: { bytes: Buffer; mimeType: string }; audioUrl: string }
  signal?: AbortSignal
}

type Picture = { bytes: Buffer; mimeType: string }

/** The first and last frame of a clip in the form the gateway passes on to the video model. */
export function frameImages(first: Picture | undefined, last: Picture): Array<Record<string, unknown>> {
  const entry = (p: Picture, frame: string) => ({
    type: 'image_url',
    image_url: { url: `data:${p.mimeType};base64,${p.bytes.toString('base64')}` },
    frame_type: frame,
  })
  return [...(first ? [entry(first, 'first_frame')] : []), entry(last, 'last_frame')]
}

/** Reference pictures in the form the gateway passes on to the video model. */
export function referenceImages(pictures: Picture[]): Array<Record<string, unknown>> {
  return pictures.map((p) => ({ type: 'image_url', image_url: { url: `data:${p.mimeType};base64,${p.bytes.toString('base64')}` } }))
}

/** Starts a video job, waits for it, and returns the finished file's bytes. */
export async function generateVideo(req: VideoRequest): Promise<Buffer> {
  const signal = timed(VIDEO_TIMEOUT_MS, req.signal)
  const auth = { Authorization: `Bearer ${req.key}` }
  try {
    let created: Response
    if (req.talking) {
      created = await fetch(`${req.gateway}/videos`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        // this model takes its length from the recording and its shape from the portrait
        body: JSON.stringify({
          model: req.model,
          prompt: req.prompt,
          input_references: [...referenceImages([req.talking.image]), { type: 'audio_url', audio_url: { url: req.talking.audioUrl } }],
        }),
        signal,
      })
    } else if (req.sourceVideo) {
      created = await fetch(`${req.gateway}/videos`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: req.model,
          prompt: req.prompt,
          seconds: String(req.seconds),
          size: req.size,
          input_references: [{ type: 'video_url', video_url: { url: req.sourceVideo } }],
        }),
        signal,
      })
    } else if (req.references?.length) {
      created = await fetch(`${req.gateway}/videos`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: req.model,
          prompt: req.prompt,
          seconds: String(req.seconds),
          size: req.size,
          input_references: referenceImages(req.references),
        }),
        signal,
      })
    } else if (req.endImage) {
      // the multipart form carries one picture; two frames travel as data in the JSON form
      created = await fetch(`${req.gateway}/videos`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: req.model,
          prompt: req.prompt,
          seconds: String(req.seconds),
          size: req.size,
          frame_images: frameImages(req.startImage, req.endImage),
        }),
        signal,
      })
    } else if (req.startImage) {
      const form = new FormData()
      form.set('model', req.model)
      form.set('prompt', req.prompt)
      form.set('seconds', String(req.seconds))
      form.set('size', req.size)
      form.set(
        'input_reference',
        new Blob([new Uint8Array(req.startImage.bytes)], { type: req.startImage.mimeType }),
        `start.${req.startImage.ext}`,
      )
      created = await fetch(`${req.gateway}/videos`, { method: 'POST', headers: auth, body: form, signal })
    } else {
      created = await fetch(`${req.gateway}/videos`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: req.model, prompt: req.prompt, seconds: String(req.seconds), size: req.size }),
        signal,
      })
    }
    if (!created.ok)
      throw new Error(`The video model refused or failed (HTTP ${created.status}): ${await errorOf(created)}`)
    const job = (await created.json()) as { id?: string; status?: string; error?: { message?: string } | null }
    if (!job.id) throw new Error('The video model did not start a job')
    const id = encodeURIComponent(job.id)

    let status = job.status
    let misses = 0
    while (status !== 'completed') {
      if (status === 'failed' || status === 'cancelled')
        throw new Error(`The video model could not make this clip: ${job.error?.message ?? status}`)
      await sleep(POLL_MS, signal)
      const res = await fetch(`${req.gateway}/videos/${id}`, { headers: auth, signal })
      if (!res.ok) {
        // one bad poll is not a failed job; several in a row is
        if (++misses >= 5) throw new Error(`Lost track of the video job (HTTP ${res.status}): ${await errorOf(res)}`)
        continue
      }
      misses = 0
      const now = (await res.json()) as { status?: string; error?: { message?: string } | null }
      status = now.status
      job.error = now.error
    }
    const content = await fetch(`${req.gateway}/videos/${id}/content`, { headers: auth, signal })
    if (!content.ok)
      throw new Error(`The clip was made but could not be downloaded (HTTP ${content.status}): ${await errorOf(content)}`)
    const bytes = Buffer.from(await content.arrayBuffer())
    if (bytes.length < 1000) throw new Error('The video model returned an empty file')
    return bytes
  } catch (err) {
    if ((err as Error).name === 'TimeoutError')
      throw new Error(`The clip was not ready after ${VIDEO_TIMEOUT_MS / 60000} minutes`)
    throw err
  }
}

/** Text to speech, saved as MP3 at `out` whatever format the model answers in. */
export async function generateSpeech(
  gateway: string,
  key: string,
  model: string,
  text: string,
  voice: string,
  out: string,
  signal?: AbortSignal,
): Promise<void> {
  const combined = timed(SPEECH_TIMEOUT_MS, signal)
  let res: Response
  try {
    res = await fetch(`${gateway}/audio/speech`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: text, voice, response_format: 'mp3' }),
      signal: combined,
    })
  } catch (err) {
    if ((err as Error).name === 'TimeoutError')
      throw new Error(`The voice model did not answer within ${SPEECH_TIMEOUT_MS / 1000} seconds`)
    throw err
  }
  if (!res.ok) throw new Error(`The voice model refused or failed (HTTP ${res.status}): ${await errorOf(res)}`)
  const bytes = Buffer.from(await res.arrayBuffer())
  if (bytes.length < 200) throw new Error('The voice model returned no audio')
  const type = res.headers.get('content-type') ?? ''
  const dir = await mkdtemp(join(tmpdir(), 'heyoffice-speech-'))
  try {
    const raw = join(dir, 'in')
    await writeFile(raw, bytes)
    // some voices answer with headerless 24 kHz 16-bit mono samples, which no player opens as a file
    const input = /pcm|l16/i.test(type) ? ['-f', 's16le', '-ar', '24000', '-ac', '1', '-i', raw] : ['-i', raw]
    await run(FFMPEG, ['-v', 'error', '-y', ...input, '-vn', '-c:a', 'libmp3lame', '-q:a', '3', '-f', 'mp3', out], 60_000, signal)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const MUSIC_TIMEOUT_MS = 5 * 60_000

/** The audio in a streamed chat answer: the music model sends its track as base64 pieces in `delta.audio.data`. */
export function audioFromStream(lines: string[]): Buffer {
  const parts: Buffer[] = []
  for (const line of lines) {
    if (!line.startsWith('data: ') || line.startsWith('data: [DONE]')) continue
    let piece: unknown
    try {
      piece = JSON.parse(line.slice(6))
    } catch {
      continue
    }
    for (const choice of (piece as { choices?: Array<{ delta?: { audio?: { data?: string } } }> }).choices ?? []) {
      const data = choice.delta?.audio?.data
      if (data) parts.push(Buffer.from(data, 'base64'))
    }
  }
  return Buffer.concat(parts)
}

/** The arguments that cut a track to `seconds` with a fade at the end, or only re-encode it when no length is asked. */
export function musicArgs(input: string, seconds: number | undefined, out: string): string[] {
  const fade = seconds ? Math.min(2, seconds / 4) : 0
  return [
    '-v', 'error', '-y', '-i', input, '-vn',
    ...(seconds ? ['-t', seconds.toFixed(2), '-af', `afade=t=out:st=${(seconds - fade).toFixed(2)}:d=${fade.toFixed(2)}`] : []),
    '-c:a', 'libmp3lame', '-q:a', '3', '-f', 'mp3', out,
  ]
}

/** Makes a music track from a description and saves it as MP3, cut to `seconds` when given. */
export async function generateMusic(
  gateway: string,
  key: string,
  model: string,
  prompt: string,
  seconds: number | undefined,
  out: string,
  signal?: AbortSignal,
): Promise<void> {
  const combined = timed(MUSIC_TIMEOUT_MS, signal)
  let bytes: Buffer = Buffer.alloc(0)
  // the model now and then answers with no audio at all; a second request has always produced it
  for (let attempt = 0; attempt < 2 && bytes.length < 2000; attempt++) {
    try {
      const res = await fetch(`${gateway}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        // the model only answers with audio as a stream
        body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], modalities: ['audio'], stream: true }),
        signal: combined,
      })
      if (!res.ok) throw new Error(`The music model refused or failed (HTTP ${res.status}): ${await errorOf(res)}`)
      bytes = audioFromStream((await res.text()).split('\n'))
    } catch (err) {
      if ((err as Error).name === 'TimeoutError') throw new Error(`The music model did not finish within ${MUSIC_TIMEOUT_MS / 60_000} minutes`)
      throw err
    }
  }
  if (bytes.length < 2000) throw new Error('The music model returned no audio')
  const dir = await mkdtemp(join(tmpdir(), 'heyoffice-music-'))
  try {
    const raw = join(dir, 'in')
    await writeFile(raw, bytes)
    await run(FFMPEG, musicArgs(raw, seconds, out), 120_000, signal)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ---------- assembling ----------

export interface AssembleInput {
  clips: Array<{ abs: string; info: MediaInfo }>
  narration?: string
  music?: string
  /** 0 mutes the clips' own sound; 1 keeps it as it is */
  clipVolume: number
  musicVolume: number
  out: string
  signal?: AbortSignal
}

/** The ffmpeg arguments that join clips and lay narration and music over them. Exported for tests. */
export function assembleArgs(input: AssembleInput): string[] {
  const first = input.clips[0]!.info
  // every clip is fitted into the first clip's frame
  const w = (first.width ?? 1280) - ((first.width ?? 1280) % 2)
  const h = (first.height ?? 720) - ((first.height ?? 720) % 2)
  const args: string[] = ['-v', 'error', '-y']
  for (const c of input.clips) args.push('-i', c.abs)
  const n = input.clips.length
  let next = n
  const narrationAt = input.narration ? next++ : -1
  if (input.narration) args.push('-i', input.narration)
  const musicAt = input.music ? next++ : -1
  // music repeats under a video longer than the track
  if (input.music) args.push('-stream_loop', '-1', '-i', input.music)

  const parts: string[] = []
  input.clips.forEach((c, i) => {
    // a clip of another shape keeps its whole picture, over a blurred copy of itself instead of black bars
    const fits = sameShape(c.info.width ?? w, c.info.height ?? h, w, h)
    parts.push(
      fits
        ? `[${i}:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[v${i}]`
        : `${blurFill(w, h, `[${i}:v]`, `f${i}`)},setsar=1,fps=30,format=yuv420p[v${i}]`,
    )
    const seconds = Math.max(c.info.seconds, 0.1).toFixed(3)
    parts.push(
      c.info.hasAudio && input.clipVolume > 0
        ? `[${i}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${input.clipVolume},apad,atrim=0:${seconds}[a${i}]`
        : `anullsrc=r=48000:cl=stereo,atrim=0:${seconds}[a${i}]`,
    )
  })
  parts.push(`${input.clips.map((_, i) => `[v${i}][a${i}]`).join('')}concat=n=${n}:v=1:a=1[vout][base]`)
  const layers = ['[base]']
  if (narrationAt >= 0) {
    parts.push(`[${narrationAt}:a]aresample=48000,aformat=channel_layouts=stereo[nar]`)
    layers.push('[nar]')
  }
  if (musicAt >= 0) {
    parts.push(`[${musicAt}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${input.musicVolume}[mus]`)
    layers.push('[mus]')
  }
  // the picture decides the length: narration or music running past the last clip is cut there
  if (layers.length > 1) parts.push(`${layers.join('')}amix=inputs=${layers.length}:duration=first:normalize=0[aout]`)
  args.push(
    '-filter_complex', parts.join(';'),
    '-map', '[vout]', '-map', layers.length > 1 ? '[aout]' : '[base]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
    '-c:a', 'aac', '-b:a', '160k',
    '-movflags', '+faststart', '-f', 'mp4', input.out,
  )
  return args
}

export async function assemble(input: AssembleInput): Promise<void> {
  const total = input.clips.reduce((sum, c) => sum + c.info.seconds, 0)
  // encoding runs several times faster than real time; the bound only catches a stuck process
  await run(FFMPEG, assembleArgs(input), Math.max(120_000, total * 20_000), input.signal)
}

// ---------- captions ----------

const TRANSCRIBE_TIMEOUT_MS = 120_000
export const MAX_CAPTIONS = 150

/** The words spoken in an audio or video file, each with the second it starts and ends. */
export async function transcribe(gateway: string, key: string, model: string, file: string, signal?: AbortSignal): Promise<Word[]> {
  const dir = await mkdtemp(join(tmpdir(), 'heyoffice-stt-'))
  try {
    // a small mono copy of the sound alone: quick to send, and all the recogniser uses
    const audio = join(dir, 'sound.mp3')
    await run(FFMPEG, ['-v', 'error', '-y', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-q:a', '6', audio], 120_000, signal)
    const form = new FormData()
    form.set('model', model)
    form.set('response_format', 'verbose_json')
    form.append('timestamp_granularities[]', 'word')
    form.set('file', new Blob([new Uint8Array(await readFile(audio))], { type: 'audio/mpeg' }), 'sound.mp3')
    let res: Response
    try {
      res = await fetch(`${gateway}/audio/transcriptions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}` },
        body: form,
        signal: timed(TRANSCRIBE_TIMEOUT_MS, signal),
      })
    } catch (err) {
      if ((err as Error).name === 'TimeoutError')
        throw new Error(`The speech recogniser did not answer within ${TRANSCRIBE_TIMEOUT_MS / 1000} seconds`)
      throw err
    }
    if (!res.ok) throw new Error(`The speech recogniser refused or failed (HTTP ${res.status}): ${await errorOf(res)}`)
    const body = (await res.json()) as { words?: Array<{ word?: unknown; start?: unknown; end?: unknown }> }
    return (body.words ?? []).flatMap((w) =>
      typeof w.word === 'string' && typeof w.start === 'number' && typeof w.end === 'number' && w.word.trim()
        ? [{ word: w.word.trim(), start: w.start, end: w.end }]
        : [],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const CAPTION_FONTS = [
  process.env.HEYOFFICE_CAPTION_FONT ?? '',
  '/System/Library/Fonts/Supplemental/Arial Black.ttf',
  '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
  '/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  'C:\\Windows\\Fonts\\ariblk.ttf',
  'C:\\Windows\\Fonts\\arialbd.ttf',
]
let captionFont: Promise<string | undefined> | undefined

/**
 * One bold font file for the captions. Loading that file takes about 2 ms a caption; loading every font on the
 * machine, the fallback when none of these exists, takes about 240 ms a caption and holds the process meanwhile.
 */
function findCaptionFont(): Promise<string | undefined> {
  captionFont ??= (async () => {
    for (const path of CAPTION_FONTS) if (path && (await stat(path).then((s) => s.isFile(), () => false))) return path
    return undefined
  })()
  return captionFont
}

/** Writes `out`: the video with each caption drawn over it for its time span. */
export async function burnCaptions(input: {
  video: string
  info: MediaInfo
  captions: Caption[]
  position: CaptionPosition
  out: string
  signal?: AbortSignal
}): Promise<void> {
  const width = input.info.width ?? 1280
  const height = input.info.height ?? 720
  const layout = captionLayout(width, height, input.position)
  const { Resvg } = await import('@resvg/resvg-js')
  const dir = await mkdtemp(join(tmpdir(), 'heyoffice-captions-'))
  try {
    const fontFile = await findCaptionFont()
    const font = fontFile ? { loadSystemFonts: false, fontFiles: [fontFile] } : { loadSystemFonts: true }
    const pictures: string[] = []
    for (const [i, c] of input.captions.entries()) {
      const png = new Resvg(captionSvg(c.text, width, layout), { font }).render().asPng()
      const path = join(dir, `${i}.png`)
      await writeFile(path, png)
      pictures.push(path)
    }
    await run(
      FFMPEG,
      captionArgs(input.video, pictures, input.captions, layout.y, input.out),
      Math.max(120_000, input.info.seconds * 20_000),
      input.signal,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const REGULAR_FONTS = [
  process.env.HEYOFFICE_MOTION_FONT ?? '',
  '/System/Library/Fonts/Supplemental/Arial.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
  '/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  'C:\\Windows\\Fonts\\arial.ttf',
]
const BOLD_FONTS = [
  '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
  '/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  'C:\\Windows\\Fonts\\arialbd.ttf',
]
let motionFonts: Promise<string[]> | undefined
function findMotionFonts(): Promise<string[]> {
  motionFonts ??= (async () => {
    const first = async (paths: string[]): Promise<string | undefined> => {
      for (const path of paths) if (path && (await stat(path).then((s) => s.isFile(), () => false))) return path
      return undefined
    }
    return [await first(REGULAR_FONTS), await first(BOLD_FONTS)].filter((f): f is string => !!f)
  })()
  return motionFonts
}

/**
 * Writes `out`: the motion graphic drawn frame by frame. A frame that is the same as the one before it (a hold) is
 * not drawn again. Drawing holds the process for a few milliseconds a frame, and gives way between frames.
 */
export async function renderMotion(spec: MotionSpec, out: string, signal?: AbortSignal): Promise<void> {
  const { Resvg } = await import('@resvg/resvg-js')
  const fontFiles = await findMotionFonts()
  const font = fontFiles.length ? { loadSystemFonts: false, fontFiles, defaultFontFamily: 'Arial' } : { loadSystemFonts: true }
  const dir = await mkdtemp(join(tmpdir(), 'heyoffice-motion-'))
  try {
    const frames = motionFrameCount(spec)
    let lastSvg = ''
    let lastPng: Buffer = Buffer.alloc(0)
    for (let i = 0; i < frames; i++) {
      if (signal?.aborted) throw new Error('Stopped')
      const svg = motionFrame(spec, i / MOTION_FPS)
      if (svg !== lastSvg) {
        lastPng = new Resvg(svg, { font }).render().asPng()
        lastSvg = svg
      }
      await writeFile(join(dir, `${String(i).padStart(5, '0')}.png`), lastPng)
    }
    await run(FFMPEG, motionArgs(join(dir, '%05d.png'), frames / MOTION_FPS, out), 300_000, signal)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function sizeOf(path: string): Promise<number> {
  return (await stat(path)).size
}
