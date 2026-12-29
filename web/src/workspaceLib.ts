/** The parts of the workspace that are plain calculation: where board nodes go, and the request a timeline turns into. */
import type { WorkspaceItem } from './api'

export interface BoardNode {
  item: WorkspaceItem
  col: number
  row: number
}

/** Each piece sits one column to the right of the furthest thing it was made from; rows fill top to bottom in the order made. */
export function boardLayout(items: WorkspaceItem[]): { nodes: BoardNode[]; edges: Array<{ from: BoardNode; to: BoardNode }> } {
  const byPath = new Map(items.map((i) => [i.path, i]))
  const depth = new Map<string, number>()
  const visiting = new Set<string>()
  const depthOf = (item: WorkspaceItem): number => {
    const known = depth.get(item.path)
    if (known !== undefined) return known
    // two records naming each other as sources: the second one met stays where it is
    if (visiting.has(item.path)) return 0
    visiting.add(item.path)
    let d = 0
    for (const s of item.sources) {
      const source = byPath.get(s)
      if (source) d = Math.max(d, depthOf(source) + 1)
    }
    visiting.delete(item.path)
    depth.set(item.path, d)
    return d
  }
  const rows = new Map<number, number>()
  const nodes: BoardNode[] = items.map((item) => {
    const col = depthOf(item)
    const row = rows.get(col) ?? 0
    rows.set(col, row + 1)
    return { item, col, row }
  })
  const node = new Map(nodes.map((n) => [n.item.path, n]))
  const edges = nodes.flatMap((to) => to.item.sources.flatMap((s) => (node.has(s) ? [{ from: node.get(s)!, to }] : [])))
  return { nodes, edges }
}

export interface Cut {
  path: string
  /** the part kept, in seconds */
  start: number
  end: number
  /** the clip's full length */
  length: number
}

/** The message that asks for the timeline to be made into one video. */
export function cutRequest(cuts: Cut[], sound: { narration: string; music: string }): string {
  const lines = cuts.map((c, i) => {
    const whole = c.start <= 0.05 && c.end >= c.length - 0.05
    return `${i + 1}. ${c.path} (${whole ? 'whole clip' : `only ${c.start.toFixed(1)} s to ${c.end.toFixed(1)} s: trim it first`})`
  })
  return [
    'Join these clips into one video, in this order:',
    ...lines,
    ...(sound.narration ? [`Narration: ${sound.narration}`] : []),
    ...(sound.music ? [`Music: ${sound.music}`] : []),
    'This is my edit from the timeline, so do not change the order or the cuts, do not ask me anything and do not write a plan. Show me the finished video.',
  ].join('\n')
}

export const baseName = (path: string): string => path.replace(/^.*\//, '')

const HOW: Record<string, string> = {
  added: 'Added by you',
  generated: 'Image',
  edited: 'Edited',
  video: 'Clip',
  speech: 'Voice',
  music: 'Music',
  assembled: 'Joined video',
  captioned: 'Captioned',
  finished: '1080p final',
  trimmed: 'Trimmed',
  reframed: 'Reframed',
  talking: 'Talking photo',
  motion: 'Motion graphic',
}
export const howLabel = (how: string): string => HOW[how] ?? how

// ---------- the board as the person arranged it ----------

export interface BoardNote {
  id: string
  x: number
  y: number
  w: number
  h: number
  text: string
}

export interface BoardState {
  /** by file path */
  pos: Record<string, { x: number; y: number }>
  notes: BoardNote[]
  /** an end is a file path, or "note:<id>" */
  links: Array<{ from: string; to: string }>
}

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export const EMPTY_BOARD: BoardState = { pos: {}, notes: [], links: [] }
export const NODE_W = 176
export const NODE_H = 148
export const NOTE_W = 200
export const NOTE_H = 120
export const BOARD_PAD = 24
export const BOARD_GRID = 8
export const MAX_NOTES = 60
export const MAX_NOTE_TEXT = 600
const GAP_X = 56
const GAP_Y = 16
/** room past the last piece, so there is somewhere to drag to */
const SLACK = 320

export const noteKey = (id: string): string => `note:${id}`
export const isNote = (key: string): boolean => key.startsWith('note:')
export const linkId = (l: { from: string; to: string }): string => `${l.from}\n${l.to}`
const overlaps = (a: Rect, b: Rect): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

export interface PlacedBoard {
  /** every piece and note by key (a file path, or note:<id>) */
  rects: Map<string, Rect>
  /** what was made from what, from the tools' records */
  made: Array<{ from: string; to: string }>
  /** links the person drew, between ends that are still here */
  links: Array<{ from: string; to: string }>
  /** the area in use, without the slack */
  extent: { w: number; h: number }
  width: number
  height: number
}

/**
 * Where everything is: a piece the person moved stays where they put it; one they have not touched gets its
 * automatic place (a column to the right of what it was made from), moved down if something already sits there.
 */
export function placeBoard(items: WorkspaceItem[], board: BoardState): PlacedBoard {
  const rects = new Map<string, Rect>()
  for (const n of board.notes) rects.set(noteKey(n.id), { x: n.x, y: n.y, w: n.w, h: n.h })
  const here = new Set(items.map((i) => i.path))
  for (const i of items) {
    const at = board.pos[i.path]
    if (at) rects.set(i.path, { x: at.x, y: at.y, w: NODE_W, h: NODE_H })
  }
  const auto = boardLayout(items)
  for (const n of auto.nodes) {
    if (rects.has(n.item.path)) continue
    const rect: Rect = { x: BOARD_PAD + n.col * (NODE_W + GAP_X), y: BOARD_PAD + n.row * (NODE_H + GAP_Y), w: NODE_W, h: NODE_H }
    // bounded: after this many steps it overlaps rather than search for ever
    for (let tries = 0; tries < 400; tries++) {
      let hit = false
      for (const other of rects.values())
        if (overlaps(rect, other)) {
          hit = true
          break
        }
      if (!hit) break
      rect.y += NODE_H + GAP_Y
    }
    rects.set(n.item.path, rect)
  }
  let w = 0
  let h = 0
  for (const r of rects.values()) {
    w = Math.max(w, r.x + r.w)
    h = Math.max(h, r.y + r.h)
  }
  const extent = { w: w + BOARD_PAD, h: h + BOARD_PAD }
  return {
    rects,
    made: auto.edges.map((e) => ({ from: e.from.item.path, to: e.to.item.path })),
    links: board.links.filter((l) => rects.has(l.from) && rects.has(l.to) && (isNote(l.from) || here.has(l.from)) && (isNote(l.to) || here.has(l.to))),
    extent,
    width: extent.w + SLACK,
    height: extent.h + SLACK,
  }
}

const snap = (v: number): number => Math.max(0, Math.round(v / BOARD_GRID) * BOARD_GRID)

/**
 * Every card that has no place of its own yet gets the one it is drawn at. Done with the first change the person
 * makes by hand: from then on nothing moves unless they move it, and only pieces made later are placed automatically.
 */
export function pinAll(board: BoardState, rects: Map<string, Rect>): BoardState {
  const pos = { ...board.pos }
  let added = false
  for (const [key, r] of rects) {
    if (isNote(key) || pos[key]) continue
    pos[key] = { x: r.x, y: r.y }
    added = true
  }
  return added ? { ...board, pos } : board
}

/** A place for something new of this size, at or near where it is wanted, that covers nothing already there. */
export function freeSpot(rects: Map<string, Rect>, want: Rect): { x: number; y: number } {
  const spot = { ...want }
  for (let tries = 0; tries < 60; tries++) {
    let hit = false
    for (const other of rects.values())
      if (overlaps(spot, other)) {
        hit = true
        break
      }
    if (!hit) break
    // across, then a row down: stays close to where it was wanted
    spot.x += BOARD_GRID * 4
    if ((tries + 1) % 12 === 0) {
      spot.x = want.x
      spot.y += BOARD_GRID * 6
    }
  }
  return { x: snap(spot.x), y: snap(spot.y) }
}

/** The board after these pieces and notes were moved by dx, dy from where they are now. */
export function moveKeys(given: BoardState, rects: Map<string, Rect>, keys: string[], dx: number, dy: number): BoardState {
  const board = pinAll(given, rects)
  const pos = { ...board.pos }
  let notes = board.notes
  for (const key of keys) {
    const r = rects.get(key)
    if (!r) continue
    const x = snap(r.x + dx)
    const y = snap(r.y + dy)
    if (isNote(key)) notes = notes.map((n) => (noteKey(n.id) === key ? { ...n, x, y } : n))
    else pos[key] = { x, y }
  }
  return { ...board, pos, notes }
}

export function addLink(board: BoardState, from: string, to: string): BoardState {
  if (from === to || board.links.some((l) => (l.from === from && l.to === to) || (l.from === to && l.to === from))) return board
  return { ...board, links: [...board.links, { from, to }] }
}

export function removeKeys(board: BoardState, keys: string[]): BoardState {
  const gone = new Set(keys.filter(isNote))
  if (!gone.size) return board
  return {
    ...board,
    notes: board.notes.filter((n) => !gone.has(noteKey(n.id))),
    links: board.links.filter((l) => !gone.has(l.from) && !gone.has(l.to)),
  }
}

/** A curve from one box to another, leaving and arriving on the sides that face each other. */
export function edgePath(a: Rect, b: Rect): string {
  const ax = a.x + a.w / 2
  const bx = b.x + b.w / 2
  const ay = a.y + a.h / 2
  const by = b.y + b.h / 2
  // side by side: out of one side, into the other
  if (b.x >= a.x + a.w || a.x >= b.x + b.w) {
    const right = bx > ax
    const x1 = right ? a.x + a.w : a.x
    const x2 = right ? b.x : b.x + b.w
    const mid = (x1 + x2) / 2
    return `M${x1},${ay} C${mid},${ay} ${mid},${by} ${x2},${by}`
  }
  // one above the other
  const down = by > ay
  const y1 = down ? a.y + a.h : a.y
  const y2 = down ? b.y : b.y + b.h
  const mid = (y1 + y2) / 2
  return `M${ax},${y1} C${ax},${mid} ${bx},${mid} ${bx},${y2}`
}

/** The start of a message about what is selected on the board: the files, the notes' words, and the links among them. */
export function boardDraft(keys: string[], board: BoardState): string {
  const files = keys.filter((k) => !isNote(k))
  const notes = board.notes.filter((n) => keys.includes(noteKey(n.id)) && n.text.trim())
  const name = (key: string): string => (isNote(key) ? `the note "${(board.notes.find((n) => noteKey(n.id) === key)?.text ?? '').trim().replace(/\s+/g, ' ').slice(0, 60)}"` : key)
  const links = board.links.filter((l) => keys.includes(l.from) && keys.includes(l.to))
  const lines = [
    files.length ? `Using ${files.join(', ')} from the board.` : 'From the board:',
    ...notes.map((n) => `Note: ${n.text.trim().replace(/\s+/g, ' ')}`),
    ...links.map((l) => `${name(l.from)} goes with ${name(l.to)}.`),
  ]
  return `${lines.join('\n')}\n`
}

/** How far to zoom so everything shows, never past full size. */
export function fitZoom(extent: { w: number; h: number }, view: { w: number; h: number }): number {
  if (extent.w <= 0 || extent.h <= 0 || view.w <= 0 || view.h <= 0) return 1
  return Math.round(Math.max(0.3, Math.min(1, view.w / extent.w, view.h / extent.h)) * 100) / 100
}
