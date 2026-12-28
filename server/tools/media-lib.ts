import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
  how: 'video' | 'speech' | 'assembled'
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
  /** the first frame, for image-to-video */
  startImage?: { bytes: Buffer; mimeType: string; ext: string }
  signal?: AbortSignal
}

/** Starts a video job, waits for it, and returns the finished file's bytes. */
export async function generateVideo(req: VideoRequest): Promise<Buffer> {
  const signal = timed(VIDEO_TIMEOUT_MS, req.signal)
  const auth = { Authorization: `Bearer ${req.key}` }
  try {
    let created: Response
    if (req.startImage) {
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
  // every clip is fitted into the first clip's frame, letterboxed if its shape differs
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
    parts.push(
      `[${i}:v]scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[v${i}]`,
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

export async function sizeOf(path: string): Promise<number> {
  return (await stat(path)).size
}
