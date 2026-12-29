/**
 * The workspace of a conversation: every picture, clip and sound in it, with how each was made
 * and what it was made from. The board, timeline and assets views are all drawn from this list.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { extOf, filesDir, scanFiles } from './store'

export type WorkspaceKind = 'image' | 'video' | 'audio'

export interface WorkspaceItem {
  path: string
  kind: WorkspaceKind
  size: number
  mtime: number
  /** how it came to be: made here ("generated", "video", "assembled", …) or "added" for a file the person attached */
  how: string
  /** the request that made it */
  prompt?: string
  /** files of this conversation it was made from, when they are still here */
  sources: string[]
  /** length of a clip or sound */
  seconds?: number
}

interface Made {
  path: string
  how: string
  prompt?: string
  sources?: string[]
  seconds?: number
  at?: number
}

const KINDS: Record<string, WorkspaceKind> = {
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image',
  mp4: 'video', webm: 'video', mov: 'video',
  mp3: 'audio', wav: 'audio', m4a: 'audio',
}
const MAX_PROMPT = 600
const MAX_ITEMS = 300

/** Joins the files on disk with the records the tools kept. Later records win; a source that is gone is dropped. */
export function buildWorkspace(files: Array<{ path: string; size: number; mtime: number }>, records: Made[]): WorkspaceItem[] {
  const made = new Map<string, Made>()
  for (const r of records) if (r && typeof r.path === 'string') made.set(r.path, r)
  const here = new Set(files.map((f) => f.path))
  const items: WorkspaceItem[] = []
  for (const f of files) {
    const kind = KINDS[extOf(f.path)]
    if (!kind) continue
    const r = made.get(f.path)
    items.push({
      path: f.path,
      kind,
      size: f.size,
      mtime: f.mtime,
      how: r?.how ?? 'added',
      prompt: r?.prompt ? String(r.prompt).slice(0, MAX_PROMPT) : undefined,
      sources: [...new Set((r?.sources ?? []).filter((s) => typeof s === 'string' && s !== f.path && here.has(s)))],
      seconds: typeof r?.seconds === 'number' && Number.isFinite(r.seconds) ? r.seconds : undefined,
    })
  }
  // the newest pieces when a chat holds more than a page can usefully draw
  return items.sort((a, b) => a.mtime - b.mtime).slice(-MAX_ITEMS)
}

async function readList(file: string): Promise<Made[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
    return Array.isArray(parsed) ? (parsed as Made[]) : []
  } catch {
    // no record yet, or a damaged one: the files are still listed, without their history
    return []
  }
}

export async function workspaceOf(id: string): Promise<WorkspaceItem[]> {
  const root = filesDir(id)
  const [files, images, media] = await Promise.all([
    scanFiles(id),
    readList(join(root, 'images', '.index.json')),
    readList(join(root, '.media.json')),
  ])
  return buildWorkspace([...files].map(([path, s]) => ({ path, ...s })), [...images, ...media])
}

// ---------- the board as the person arranged it ----------

export interface BoardNote {
  id: string
  x: number
  y: number
  w: number
  h: number
  text: string
}

/** Where the person put things on the board, their notes, and the links they drew. A piece with no position is placed automatically. */
export interface BoardState {
  /** by file path */
  pos: Record<string, { x: number; y: number }>
  notes: BoardNote[]
  /** an end is a file path, or "note:<id>" */
  links: Array<{ from: string; to: string }>
}

export const MAX_BOARD_POSITIONS = 400
export const MAX_BOARD_NOTES = 60
export const MAX_BOARD_LINKS = 300
export const MAX_NOTE_TEXT = 600
const MAX_COORD = 20000
const BOARD_FILE = '.board.json'

const coord = (v: unknown, max = MAX_COORD): number | undefined => {
  const n = Number(v)
  return typeof v === 'number' && Number.isFinite(n) ? Math.round(Math.min(max, Math.max(0, n))) : undefined
}
const key = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 && v.length <= 320 && !v.includes('\0') ? v : undefined)

/** Whatever was sent or read, as a board that is safe to keep and to draw: bounded in size, numbers in range, nothing else in it. */
export function cleanBoard(input: unknown): BoardState {
  const out: BoardState = { pos: {}, notes: [], links: [] }
  if (!input || typeof input !== 'object') return out
  const given = input as { pos?: unknown; notes?: unknown; links?: unknown }
  if (given.pos && typeof given.pos === 'object' && !Array.isArray(given.pos)) {
    for (const [path, at] of Object.entries(given.pos as Record<string, unknown>)) {
      if (Object.keys(out.pos).length >= MAX_BOARD_POSITIONS) break
      const x = coord((at as { x?: unknown } | null)?.x)
      const y = coord((at as { y?: unknown } | null)?.y)
      // "__proto__" as a key would change the object instead of adding to it
      if (key(path) && path !== '__proto__' && x !== undefined && y !== undefined) out.pos[path] = { x, y }
    }
  }
  const ids = new Set<string>()
  if (Array.isArray(given.notes)) {
    for (const n of given.notes as Array<Record<string, unknown> | null>) {
      if (out.notes.length >= MAX_BOARD_NOTES) break
      const id = typeof n?.id === 'string' && /^[a-z0-9]{4,24}$/.test(n.id) ? n.id : undefined
      const x = coord(n?.x)
      const y = coord(n?.y)
      if (!id || ids.has(id) || x === undefined || y === undefined) continue
      ids.add(id)
      out.notes.push({
        id,
        x,
        y,
        w: Math.max(120, coord(n?.w, 480) ?? 200),
        h: Math.max(64, coord(n?.h, 480) ?? 120),
        text: typeof n?.text === 'string' ? n.text.slice(0, MAX_NOTE_TEXT) : '',
      })
    }
  }
  const seen = new Set<string>()
  if (Array.isArray(given.links)) {
    for (const l of given.links as Array<Record<string, unknown> | null>) {
      if (out.links.length >= MAX_BOARD_LINKS) break
      const from = key(l?.from)
      const to = key(l?.to)
      if (!from || !to || from === to) continue
      // a note that is gone takes its links with it
      if ([from, to].some((end) => end.startsWith('note:') && !ids.has(end.slice(5)))) continue
      const id = `${from}\n${to}`
      if (seen.has(id) || seen.has(`${to}\n${from}`)) continue
      seen.add(id)
      out.links.push({ from, to })
    }
  }
  return out
}

/** `dir` is a chat's files folder. */
export async function readBoardAt(dir: string): Promise<BoardState> {
  try {
    return cleanBoard(JSON.parse(await readFile(join(dir, BOARD_FILE), 'utf8')))
  } catch {
    // none saved yet, or a damaged one: the board is drawn automatically
    return cleanBoard(null)
  }
}

/** Kept beside the chat's files (hidden, so it is not a result and the assistant cannot open it), so it travels with them. */
export async function writeBoardAt(dir: string, input: unknown): Promise<BoardState> {
  const board = cleanBoard(input)
  await mkdir(dir, { recursive: true })
  const file = join(dir, BOARD_FILE)
  // written beside it and moved into place, so a reader never sees half a file
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(board))
  await rename(tmp, file)
  return board
}

export const readBoard = (id: string): Promise<BoardState> => readBoardAt(filesDir(id))
export const writeBoard = (id: string, input: unknown): Promise<BoardState> => writeBoardAt(filesDir(id), input)
