import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MAX_BOARD_LINKS, MAX_BOARD_NOTES, MAX_BOARD_POSITIONS, cleanBoard, readBoardAt, writeBoardAt } from '../server/workspace'
import type { WorkspaceItem } from '../web/src/api'
import { NODE_H, NODE_W, addLink, boardDraft, edgePath, fitZoom, freeSpot, moveKeys, pinAll, placeBoard, removeKeys, type BoardState } from '../web/src/workspaceLib'

const item = (path: string, sources: string[] = []): WorkspaceItem => ({ path, kind: 'image', size: 1, mtime: 1, how: 'generated', sources })
const empty: BoardState = { pos: {}, notes: [], links: [] }
const note = { id: 'abcd1234', x: 400, y: 40, w: 200, h: 120, text: 'Use the warm one' }

describe('what is kept of a board', () => {
  it('is empty for anything that is not a board', () => {
    for (const bad of [null, 'x', 4, [], { pos: [], notes: 'x', links: 3 }]) expect(cleanBoard(bad)).toEqual(empty)
  })
  it('keeps positions, notes and links, in range', () => {
    const board = cleanBoard({
      pos: { 'images/a.png': { x: 10.6, y: -5 }, 'images/b.png': { x: 'no', y: 1 }, 'images/c.png': { x: 1e9, y: 3 } },
      notes: [note, { ...note }, { id: 'BAD ID', x: 1, y: 1 }, { id: 'longtext', x: 1, y: 2, w: 9999, h: 1, text: 'x'.repeat(5000) }],
      links: [
        { from: 'images/a.png', to: 'note:abcd1234' },
        { from: 'note:abcd1234', to: 'images/a.png' },
        { from: 'images/a.png', to: 'images/a.png' },
        { from: 'images/a.png', to: 'note:gone0000' },
        { from: 5, to: 'x' },
      ],
      extra: 'dropped',
    })
    expect(board.pos).toEqual({ 'images/a.png': { x: 11, y: 0 }, 'images/c.png': { x: 20000, y: 3 } })
    expect(board.notes.map((n) => n.id)).toEqual(['abcd1234', 'longtext'])
    expect(board.notes[1]).toMatchObject({ w: 480, h: 64 })
    expect(board.notes[1]!.text).toHaveLength(600)
    expect(board.links).toEqual([{ from: 'images/a.png', to: 'note:abcd1234' }])
    expect(Object.keys(board)).toEqual(['pos', 'notes', 'links'])
  })
  it('does not let a key change the object itself', () => {
    const board = cleanBoard(JSON.parse('{"pos":{"__proto__":{"x":1,"y":2},"a.png":{"x":1,"y":2}}}'))
    expect(Object.keys(board.pos)).toEqual(['a.png'])
    expect(({} as { x?: number }).x).toBeUndefined()
  })
  it('stops at its limits', () => {
    const pos = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`f${i}.png`, { x: i, y: i }]))
    const notes = Array.from({ length: 100 }, (_, i) => ({ id: `note${String(i).padStart(4, '0')}`, x: i, y: i }))
    const links = Array.from({ length: 500 }, (_, i) => ({ from: `f${i}.png`, to: `f${i + 1}.png` }))
    const board = cleanBoard({ pos, notes, links })
    expect(Object.keys(board.pos)).toHaveLength(MAX_BOARD_POSITIONS)
    expect(board.notes).toHaveLength(MAX_BOARD_NOTES)
    expect(board.links).toHaveLength(MAX_BOARD_LINKS)
  })
  it('is written and read back with the chat files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'board-test-'))
    try {
      expect(await readBoardAt(dir)).toEqual(empty)
      const saved = await writeBoardAt(dir, { pos: { 'images/a.png': { x: 8, y: 16 } }, notes: [note], links: [], junk: 1 })
      expect(await readBoardAt(dir)).toEqual(saved)
      expect(saved.notes[0]!.text).toBe('Use the warm one')
      expect(readdirSync(dir)).toEqual(['.board.json'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('where things are on the board', () => {
  const items = [item('a.png'), item('b.png', ['a.png']), item('c.png')]
  it('places untouched pieces automatically and moved ones where they were put', () => {
    const auto = placeBoard(items, empty)
    expect(auto.rects.get('a.png')).toEqual({ x: 24, y: 24, w: NODE_W, h: NODE_H })
    expect(auto.rects.get('b.png')!.x).toBeGreaterThan(auto.rects.get('a.png')!.x + NODE_W)
    expect(auto.made).toEqual([{ from: 'a.png', to: 'b.png' }])
    const moved = placeBoard(items, { ...empty, pos: { 'c.png': { x: 800, y: 600 } } })
    expect(moved.rects.get('c.png')).toMatchObject({ x: 800, y: 600 })
    expect(moved.width).toBeGreaterThan(800 + NODE_W)
    expect(moved.extent.h).toBe(600 + NODE_H + 24)
  })
  it('does not put a new piece on top of one that was moved there', () => {
    const board = { ...empty, pos: { 'c.png': { x: 24, y: 24 } } }
    const placed = placeBoard(items, board)
    const a = placed.rects.get('a.png')!
    const c = placed.rects.get('c.png')!
    expect(a.y >= c.y + c.h || a.x >= c.x + c.w).toBe(true)
  })
  it('keeps only links whose ends are still here', () => {
    const board = { ...empty, notes: [note], links: [{ from: 'a.png', to: 'note:abcd1234' }, { from: 'a.png', to: 'gone.png' }] }
    expect(placeBoard(items, board).links).toEqual([{ from: 'a.png', to: 'note:abcd1234' }])
  })
  it('moves pieces and notes together, on the grid, never off the board', () => {
    const board = { ...empty, notes: [note] }
    const placed = placeBoard(items, board)
    const after = moveKeys(board, placed.rects, ['a.png', 'note:abcd1234'], 13, -500)
    expect(after.pos['a.png']).toEqual({ x: 40, y: 0 })
    expect(after.notes[0]).toMatchObject({ x: 416, y: 0 })
    expect(board.pos).toEqual({})
  })
  it('pins every card with the first move, so nothing else shifts', () => {
    const placed = placeBoard(items, empty)
    const after = moveKeys(empty, placed.rects, ['a.png'], 800, 0)
    expect(Object.keys(after.pos).sort()).toEqual(['a.png', 'b.png', 'c.png'])
    const again = placeBoard(items, after)
    for (const key of ['b.png', 'c.png']) expect(again.rects.get(key)).toEqual(placed.rects.get(key))
    // a piece made later is still placed automatically
    expect(placeBoard([...items, item('d.png')], after).rects.has('d.png')).toBe(true)
    expect(pinAll(after, again.rects)).toBe(after)
  })
  it('finds a free place for a new note near where it was wanted', () => {
    const placed = placeBoard(items, empty)
    const a = placed.rects.get('a.png')!
    const spot = freeSpot(placed.rects, { x: a.x + 10, y: a.y + 10, w: 200, h: 120 })
    const rect = { ...spot, w: 200, h: 120 }
    for (const r of placed.rects.values()) expect(rect.x >= r.x + r.w || r.x >= rect.x + rect.w || rect.y >= r.y + r.h || r.y >= rect.y + rect.h).toBe(true)
    expect(freeSpot(new Map(), { x: 101, y: 203, w: 200, h: 120 })).toEqual({ x: 104, y: 200 })
  })
  it('links once, in either direction, and never to itself', () => {
    const once = addLink(empty, 'a.png', 'b.png')
    expect(once.links).toHaveLength(1)
    expect(addLink(once, 'b.png', 'a.png')).toBe(once)
    expect(addLink(once, 'a.png', 'a.png')).toBe(once)
  })
  it('removes a note with its links, and leaves files alone', () => {
    const board = { ...empty, notes: [note], links: [{ from: 'a.png', to: 'note:abcd1234' }] }
    expect(removeKeys(board, ['note:abcd1234'])).toEqual(empty)
    expect(removeKeys(board, ['a.png'])).toBe(board)
  })
  it('draws a link between the sides that face each other', () => {
    const a = { x: 0, y: 0, w: 100, h: 100 }
    expect(edgePath(a, { x: 300, y: 0, w: 100, h: 100 })).toMatch(/^M100,50 .* 300,50$/)
    expect(edgePath({ x: 300, y: 0, w: 100, h: 100 }, a)).toMatch(/^M300,50 .* 100,50$/)
    expect(edgePath(a, { x: 20, y: 300, w: 100, h: 100 })).toMatch(/^M50,100 .* 70,300$/)
  })
  it('writes the start of a message from what is selected', () => {
    const board = { ...empty, notes: [note], links: [{ from: 'a.png', to: 'note:abcd1234' }, { from: 'a.png', to: 'c.png' }] }
    const text = boardDraft(['a.png', 'b.png', 'note:abcd1234'], board)
    expect(text).toContain('Using a.png, b.png from the board.')
    expect(text).toContain('Note: Use the warm one')
    expect(text).toContain('a.png goes with the note "Use the warm one".')
    expect(text).not.toContain('c.png')
  })
  it('fits the board in view without enlarging it', () => {
    expect(fitZoom({ w: 2000, h: 500 }, { w: 1000, h: 800 })).toBe(0.5)
    expect(fitZoom({ w: 200, h: 200 }, { w: 1000, h: 800 })).toBe(1)
    expect(fitZoom({ w: 90000, h: 200 }, { w: 300, h: 800 })).toBe(0.3)
  })
})
