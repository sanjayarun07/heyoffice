import { mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

export const IMAGE_DIR = 'images'
export const MAX_INPUT_BYTES = 20 * 1024 * 1024
export const MAX_INPUT_IMAGES = 4
const TIMEOUT_MS = 180_000

export const SHAPES = {
  square: '1024x1024',
  landscape: '1536x1024',
  portrait: '1024x1536',
} as const
export type Shape = keyof typeof SHAPES

export interface ImageData {
  bytes: Buffer
  mimeType: string
  ext: string
}

/** The format from the file's first bytes; a name's extension proves nothing. */
export function sniff(bytes: Buffer): { mimeType: string; ext: string } | undefined {
  if (bytes.length < 12) return undefined
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mimeType: 'image/jpeg', ext: 'jpg' }
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return { mimeType: 'image/png', ext: 'png' }
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP')
    return { mimeType: 'image/webp', ext: 'webp' }
  if (bytes.subarray(0, 4).toString('latin1') === 'GIF8') return { mimeType: 'image/gif', ext: 'gif' }
  return undefined
}

/** A short, safe file stem from a requested name or, failing that, from the prompt. */
export function stemFrom(name: unknown, prompt: string): string {
  const raw = typeof name === 'string' && name.trim() ? name.trim().replace(/\.[A-Za-z0-9]{2,5}$/, '') : prompt
  const stem = raw
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .slice(0, 6)
    .join('-')
    .slice(0, 48)
    .replace(/-+$/, '')
  return stem || 'image'
}

/**
 * A path the model gave, resolved inside the workspace. Paths that leave it,
 * hidden folders and links that point outside are refused.
 */
export async function resolveInside(root: string, given: string): Promise<string> {
  if (!given || isAbsolute(given) || given.includes('\0')) throw new Error(`Not a path inside this chat's files: ${given}`)
  const abs = resolve(root, given)
  const rel = relative(root, abs)
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).some((part) => part.startsWith('.')))
    throw new Error(`Not a path inside this chat's files: ${given}`)
  let real: string
  try {
    real = await realpath(abs)
  } catch {
    throw new Error(`There is no file at ${given}`)
  }
  const realRoot = await realpath(root)
  if (real !== realRoot && !real.startsWith(realRoot + sep)) throw new Error(`Not a path inside this chat's files: ${given}`)
  return real
}

export async function loadImage(root: string, given: string): Promise<ImageData & { path: string }> {
  const abs = await resolveInside(root, given)
  const info = await stat(abs)
  if (!info.isFile()) throw new Error(`${given} is not a file`)
  if (info.size > MAX_INPUT_BYTES)
    throw new Error(`${given} is ${(info.size / 1048576).toFixed(1)} MB; images up to ${MAX_INPUT_BYTES / 1048576} MB can be used`)
  const bytes = await readFile(abs)
  const kind = sniff(bytes)
  if (!kind) throw new Error(`${given} is not a PNG, JPEG, WebP or GIF image`)
  return { bytes, ...kind, path: given }
}

/**
 * Saves under images/, never over an existing file: an edit is a new version
 * beside its source. Version numbers ignore the extension, so `logo.png` is
 * followed by `logo-2.jpg`, not by a second file called `logo`.
 */
export async function saveImage(root: string, stem: string, image: ImageData): Promise<string> {
  const dir = join(root, IMAGE_DIR)
  await mkdir(dir, { recursive: true })
  const taken = new Set((await readdir(dir)).map((n) => n.replace(/\.[A-Za-z0-9]+$/, '').toLowerCase()))
  for (let n = 1; n < 1000; n++) {
    const base = `${stem}${n === 1 ? '' : `-${n}`}`
    if (taken.has(base)) continue
    const name = `${base}.${image.ext}`
    const target = join(dir, name)
    const tmp = join(dir, `.${name}.${process.pid}.tmp`)
    try {
      // claims the name (fails if another save took it meanwhile), then the finished bytes replace the claim in one step
      await writeFile(target, '', { flag: 'wx' })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw err
    }
    try {
      await writeFile(tmp, image.bytes)
      await rename(tmp, target)
    } catch (err) {
      // no empty file left behind under the claimed name
      await Promise.all([rm(tmp, { force: true }), rm(target, { force: true })])
      throw err
    }
    return `${IMAGE_DIR}/${name}`
  }
  throw new Error('Too many images with that name; give a different file_name')
}

/** For edits: `logo-2` after `logo`, `logo-3` after `logo-2`, so versions sort together. */
export function stemOfPath(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1).replace(/\.[A-Za-z0-9]+$/, '')
  return base.replace(/-\d{1,3}$/, '') || 'image'
}

interface GatewayImage {
  b64_json?: string | null
  url?: string | null
}

async function readResult(res: Response, signal: AbortSignal): Promise<ImageData> {
  const raw = await res.text()
  if (!res.ok) {
    let message = raw.slice(0, 300)
    try {
      const parsed = JSON.parse(raw) as { error?: { message?: string } | string }
      message = (typeof parsed.error === 'string' ? parsed.error : parsed.error?.message) ?? message
    } catch {
      // not JSON: the raw start of the body is the best there is
    }
    throw new Error(`The image model refused or failed (HTTP ${res.status}): ${message.slice(0, 300)}`)
  }
  const first = (JSON.parse(raw) as { data?: GatewayImage[] }).data?.[0]
  let bytes: Buffer | undefined
  if (first?.b64_json) bytes = Buffer.from(first.b64_json, 'base64')
  else if (first?.url && /^https:\/\//.test(first.url)) {
    const dl = await fetch(first.url, { signal })
    if (!dl.ok) throw new Error(`The image was made but could not be downloaded (HTTP ${dl.status})`)
    bytes = Buffer.from(await dl.arrayBuffer())
  }
  if (!bytes) throw new Error('The image model returned no image')
  const kind = sniff(bytes)
  if (!kind) throw new Error('The image model returned something that is not an image')
  return { bytes, ...kind }
}

function withTimeout(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function explain(err: unknown): Error {
  const e = err as Error
  if (e.name === 'TimeoutError') return new Error(`The image model did not answer within ${TIMEOUT_MS / 1000} seconds`)
  return e
}

export async function generate(
  gateway: string,
  key: string,
  model: string,
  prompt: string,
  shape: Shape,
  signal?: AbortSignal,
): Promise<ImageData> {
  const combined = withTimeout(signal)
  try {
    const res = await fetch(`${gateway}/images/generations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt, n: 1, size: SHAPES[shape] }),
      signal: combined,
    })
    return await readResult(res, combined)
  } catch (err) {
    throw explain(err)
  }
}

export async function edit(
  gateway: string,
  key: string,
  model: string,
  prompt: string,
  sources: Array<ImageData & { path: string }>,
  signal?: AbortSignal,
): Promise<ImageData> {
  const form = new FormData()
  form.set('model', model)
  form.set('prompt', prompt)
  form.set('n', '1')
  const field = sources.length > 1 ? 'image[]' : 'image'
  for (const [i, src] of sources.entries())
    form.append(field, new Blob([new Uint8Array(src.bytes)], { type: src.mimeType }), `image-${i + 1}.${src.ext}`)
  const combined = withTimeout(signal)
  try {
    const res = await fetch(`${gateway}/images/edits`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: form,
      signal: combined,
    })
    return await readResult(res, combined)
  } catch (err) {
    throw explain(err)
  }
}

// ---------- history ----------

export interface ImageRecord {
  path: string
  how: 'generated' | 'edited'
  prompt: string
  /** the pictures an edit was made from */
  sources?: string[]
  at: number
}

/** Hidden, so it is neither a result shown in the chat nor a file the model can open by path. */
const INDEX = join(IMAGE_DIR, '.index.json')
const MAX_RECORDS = 500
let indexQueue: Promise<void> = Promise.resolve()

async function readIndex(root: string): Promise<ImageRecord[]> {
  try {
    const parsed = JSON.parse(await readFile(join(root, INDEX), 'utf8')) as unknown
    return Array.isArray(parsed) ? (parsed as ImageRecord[]) : []
  } catch {
    // missing or damaged: the pictures themselves are still listed, only their history is lost
    return []
  }
}

/** One writer at a time within this process (there is one process per conversation); atomic on disk. */
export function record(root: string, entry: ImageRecord): Promise<void> {
  indexQueue = indexQueue
    .catch(() => undefined)
    .then(async () => {
      const all = [...(await readIndex(root)), entry].slice(-MAX_RECORDS)
      const tmp = join(root, IMAGE_DIR, `.index.${process.pid}.tmp`)
      await writeFile(tmp, JSON.stringify(all))
      await rename(tmp, join(root, INDEX))
    })
  return indexQueue
}

async function isImageFile(abs: string): Promise<boolean> {
  const handle = await open(abs, 'r').catch(() => undefined)
  if (!handle) return false
  try {
    const head = Buffer.alloc(16)
    await handle.read(head, 0, 16, 0)
    return !!sniff(head)
  } finally {
    await handle.close()
  }
}

const PICTURE_NAME = /\.(png|jpe?g|webp|gif)$/i

export interface ListedImage {
  path: string
  bytes: number
  at: number
  how: 'generated' | 'edited' | 'attached'
  prompt?: string
  sources?: string[]
}

/** Every picture in the chat, oldest first: those made here with how they were made, and those attached. */
export async function listImages(root: string): Promise<ListedImage[]> {
  const records = new Map((await readIndex(root)).map((r) => [r.path, r]))
  const out: ListedImage[] = []
  for (const dir of ['', IMAGE_DIR]) {
    let names: string[]
    try {
      names = await readdir(join(root, dir))
    } catch {
      continue
    }
    for (const name of names) {
      if (name.startsWith('.') || !PICTURE_NAME.test(name)) continue
      const path = dir ? `${dir}/${name}` : name
      const info = await stat(join(root, path)).catch(() => undefined)
      if (!info?.isFile() || info.size === 0) continue
      const rec = records.get(path)
      // an attached file is a picture by its first bytes, not its name
      if (!rec && !(await isImageFile(join(root, path)))) continue
      out.push({
        path,
        bytes: info.size,
        at: rec?.at ?? info.mtimeMs,
        how: rec?.how ?? 'attached',
        prompt: rec?.prompt,
        sources: rec?.sources,
      })
    }
  }
  return out.sort((a, b) => a.at - b.at)
}

// ---------- single-purpose models ----------

/**
 * Jobs the general edit model cannot do, each done by a model made for it: real extra resolution,
 * a truly transparent background, and dressing a person in a garment from another picture.
 */
export const METHODS = {
  upscale: {
    model: process.env.HEYOFFICE_UPSCALE_MODEL || 'image-upscaler',
    images: 1,
    prompt: 'Upscale this image, keeping everything in it the same',
    about: 'four times the resolution, nothing else changed',
  },
  cutout: {
    model: process.env.HEYOFFICE_CUTOUT_MODEL || 'background-remover',
    images: 1,
    prompt: 'Remove the background',
    about: 'the subject alone on a transparent background (PNG)',
  },
  try_on: {
    model: process.env.HEYOFFICE_TRY_ON_MODEL || 'virtual-try-on',
    images: 2,
    prompt: 'Dress the person in the first picture in the garment from the second picture',
    about: 'the person in the first picture wearing the garment in the second',
  },
} as const
export type Method = keyof typeof METHODS

/** What is wrong with a request for a method, or null when it can run. */
export function methodProblem(method: unknown, imageCount: number): string | null {
  if (typeof method !== 'string' || !(method in METHODS))
    return `method must be one of: ${Object.keys(METHODS).join(', ')}`
  const need = METHODS[method as Method].images
  if (imageCount !== need)
    return `${method} takes exactly ${need} ${need === 1 ? 'image' : 'images'}${method === 'try_on' ? ' (the person first, then the garment)' : ''}; ${imageCount} given`
  return null
}

/** The gateway gave up waiting on a slow model; the same request often succeeds when sent again. */
export function gaveUpWaiting(message: string): boolean {
  return /HTTP (408|504|524)\b/.test(message)
}

/** `edit`, sent once more when the gateway timed out on the first attempt. */
export async function editPatiently(
  gateway: string,
  key: string,
  model: string,
  prompt: string,
  sources: Array<ImageData & { path: string }>,
  signal?: AbortSignal,
  run: typeof edit = edit,
): Promise<ImageData> {
  try {
    return await run(gateway, key, model, prompt, sources, signal)
  } catch (err) {
    if (signal?.aborted || !gaveUpWaiting((err as Error).message)) throw err
    try {
      return await run(gateway, key, model, prompt, sources, signal)
    } catch (again) {
      if (!gaveUpWaiting((again as Error).message)) throw again
      throw new Error('The model for this job is slow right now and timed out twice. Try again in a few minutes, or do it another way.')
    }
  }
}
