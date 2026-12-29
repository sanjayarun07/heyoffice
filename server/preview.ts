import { createHash, randomUUID } from 'node:crypto'
import { open, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { callGenOffice } from './mcp'
import { HttpError, extOf, filesDir, resolveInFiles } from './store'

export type Preview =
  | { kind: 'images'; key: string; pages: string[] }
  | { kind: 'text'; format: 'md' | 'csv' | 'html' | 'text'; text: string; truncated: boolean }
  | { kind: 'image' }
  | { kind: 'video' }
  | { kind: 'audio' }
  | { kind: 'none' }

const RENDERED = new Set(['docx', 'xlsx', 'pptx', 'pdf'])
const IMAGES = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp'])
const TEXT = new Set(['md', 'csv', 'html', 'txt', 'json', 'xml', 'tsv'])
const TEXT_LIMIT = 200_000
/** kept per conversation; older render folders are removed */
const KEEP_RENDERS = 12

/** A render in progress, shared by every request for the same version of the same file. */
interface Flight {
  job: Promise<Preview>
  /** requests still waiting for it; when the last one leaves, a render that has not started yet is dropped */
  waiting: number
  cancel: AbortController
}
const inFlight = new Map<string, Flight>()

function previewRoot(conversationId: string): string {
  // inside the files folder because the GenOffice tools may only write there; hidden, so it is never listed or served as a file
  return join(filesDir(conversationId), '.previews')
}

function naturalSort(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true })
}

async function readHead(path: string): Promise<{ text: string; truncated: boolean }> {
  const handle = await open(path, 'r')
  try {
    const { size } = await handle.stat()
    const buffer = Buffer.alloc(Math.min(size, TEXT_LIMIT))
    await handle.read(buffer, 0, buffer.length, 0)
    return { text: buffer.toString('utf8'), truncated: size > TEXT_LIMIT }
  } finally {
    await handle.close()
  }
}

async function prune(conversationId: string, keep: string): Promise<void> {
  const root = previewRoot(conversationId)
  const names = await readdir(root).catch(() => [] as string[])
  if (names.length <= KEEP_RENDERS) return
  const aged = await Promise.all(
    names
      .filter((n) => n !== keep)
      .map(async (n) => ({ n, t: (await stat(join(root, n)).catch(() => undefined))?.mtimeMs ?? 0 })),
  )
  aged.sort((a, b) => a.t - b.t)
  for (const { n } of aged.slice(0, names.length - KEEP_RENDERS))
    await rm(join(root, n), { recursive: true, force: true })
}

/** The renderer reports a failure as JSON; a reader wants its sentence, not the envelope. */
export function renderProblem(text: string): string {
  try {
    const parsed = JSON.parse(text) as { message?: unknown }
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim().slice(0, 300)
  } catch {
    // not JSON: use the text as it is
  }
  return text.trim().slice(0, 300) || 'the renderer gave no reason'
}

/**
 * `signal` is the request going away (the tab closed, or the panel moved on to a newer version of the file).
 * The request is answered at once, and a render nobody is waiting for any more is dropped if it has not started.
 */
export async function getPreview(conversationId: string, relPath: string, signal?: AbortSignal): Promise<Preview> {
  const abs = resolveInFiles(conversationId, relPath)
  const info = await stat(abs).catch(() => undefined)
  if (!info?.isFile()) throw new HttpError(404, 'File not found')
  const ext = extOf(relPath)

  if (IMAGES.has(ext)) return { kind: 'image' }
  if (ext === 'mp4' || ext === 'webm' || ext === 'mov') return { kind: 'video' }
  if (ext === 'mp3' || ext === 'wav' || ext === 'm4a') return { kind: 'audio' }
  if (!RENDERED.has(ext) && !TEXT.has(ext)) return { kind: 'none' }
  if (!RENDERED.has(ext)) {
    const head = await readHead(abs)
    const format = ext === 'md' || ext === 'csv' || ext === 'html' ? ext : 'text'
    return { kind: 'text', format, ...head }
  }

  // the key changes whenever the file does, so an edited document gets a fresh render
  const key = createHash('sha1')
    .update(`${relPath}\0${info.size}\0${info.mtimeMs}`)
    .digest('hex')
    .slice(0, 20)
  if (signal?.aborted) throw new HttpError(499, GONE)
  const flightKey = `${conversationId}:${key}`
  let flight = inFlight.get(flightKey)
  if (!flight) {
    const cancel = new AbortController()
    const mine: Flight = { job: render(conversationId, abs, key, cancel.signal), waiting: 0, cancel }
    flight = mine
    inFlight.set(flightKey, mine)
    const forget = (): void => {
      if (inFlight.get(flightKey) === mine) inFlight.delete(flightKey)
    }
    mine.job.then(forget, forget)
  }
  const shared = flight
  shared.waiting++
  let left = false
  const leave = (): void => {
    if (left) return
    left = true
    // Nobody is waiting any more. A render still queued behind others is dropped; one that has started
    // finishes and its pages are kept, since the renderer cannot be stopped half way.
    if (--shared.waiting === 0 && signal?.aborted) shared.cancel.abort(new Error(GONE))
  }
  // a request that goes away is answered at once, whether or not others keep the render going
  let goneNow = (): void => undefined
  const gone = new Promise<never>((_, reject) => {
    goneNow = () => reject(new HttpError(499, GONE))
  })
  gone.catch(() => undefined)
  const onAbort = (): void => {
    leave()
    goneNow()
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([shared.job, gone])
  } catch (err) {
    if (signal?.aborted) throw new HttpError(499, GONE)
    // joined a render in the instant it was being dropped for someone else: this request still wants it
    if (shared.cancel.signal.aborted) {
      if (inFlight.get(flightKey) === shared) inFlight.delete(flightKey)
      return await getPreview(conversationId, relPath, signal)
    }
    throw err
  } finally {
    signal?.removeEventListener('abort', onAbort)
    leave()
  }
}

const GONE = 'The preview is no longer wanted'

async function render(conversationId: string, abs: string, key: string, signal: AbortSignal): Promise<Preview> {
  const dir = join(previewRoot(conversationId), key)
  const list = async (from: string): Promise<string[]> =>
    (await readdir(from).catch(() => [] as string[])).filter((n) => n.toLowerCase().endsWith('.png')).sort(naturalSort)
  let pages = await list(dir)
  if (pages.length) return { kind: 'images', key, pages }
  // Rendered next to its final place and moved there whole: a render that fails half way must not leave a
  // folder that the next request takes for a finished preview.
  const tmp = `${dir}.part-${randomUUID().slice(0, 8)}`
  try {
    const result = await callGenOffice(
      conversationId,
      'render',
      // scale 1: a readable page at panel width without multi-megabyte images
      { file: abs, out: tmp, scale: 1 },
      signal,
    )
    if (result.isError) throw new HttpError(422, `This file could not be shown: ${renderProblem(result.text)}`)
    if (!(await list(tmp)).length) throw new HttpError(502, 'The renderer produced no pages')
    await rename(tmp, dir).catch(async (err) => {
      // another render of the same version got there first: its pages are as good
      if (!(await list(dir)).length) throw err
    })
    pages = await list(dir)
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined)
  }
  void prune(conversationId, key).catch(() => undefined)
  return { kind: 'images', key, pages }
}

export function previewImagePath(conversationId: string, key: string, name: string): string {
  if (!/^[0-9a-f]{20}$/.test(key) || !/^[\w.-]+\.png$/i.test(name) || name.includes('..'))
    throw new HttpError(400, 'Bad preview reference')
  return join(previewRoot(conversationId), key, name)
}
