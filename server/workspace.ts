/**
 * The workspace of a conversation: every picture, clip and sound in it, with how each was made
 * and what it was made from. The board, timeline and assets views are all drawn from this list.
 */
import { readFile } from 'node:fs/promises'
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
