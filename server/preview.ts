import { createHash } from 'node:crypto'
import { open, readdir, rm, stat } from 'node:fs/promises'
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

const inFlight = new Map<string, Promise<Preview>>()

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

export async function getPreview(conversationId: string, relPath: string): Promise<Preview> {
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
  const flightKey = `${conversationId}:${key}`
  const running = inFlight.get(flightKey)
  if (running) return running

  const job = (async (): Promise<Preview> => {
    const dir = join(previewRoot(conversationId), key)
    const list = async (): Promise<string[]> =>
      (await readdir(dir).catch(() => [] as string[]))
        .filter((n) => n.toLowerCase().endsWith('.png'))
        .sort(naturalSort)
    let pages = await list()
    if (!pages.length) {
      const result = await callGenOffice(conversationId, 'render', {
        file: abs,
        out: dir,
        // a readable page at panel width without multi-megabyte images
        scale: 1,
      })
      if (result.isError) throw new HttpError(422, `This file could not be shown: ${renderProblem(result.text)}`)
      pages = await list()
      if (!pages.length) throw new HttpError(502, 'The renderer produced no pages')
      void prune(conversationId, key).catch(() => undefined)
    }
    return { kind: 'images', key, pages }
  })()
  inFlight.set(flightKey, job)
  try {
    return await job
  } finally {
    inFlight.delete(flightKey)
  }
}

export function previewImagePath(conversationId: string, key: string, name: string): string {
  if (!/^[0-9a-f]{20}$/.test(key) || !/^[\w.-]+\.png$/i.test(name) || name.includes('..'))
    throw new HttpError(400, 'Bad preview reference')
  return join(previewRoot(conversationId), key, name)
}
