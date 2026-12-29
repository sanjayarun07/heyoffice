import { describe, expect, it } from 'vitest'
import { buildWorkspace } from '../server/workspace'
import { boardLayout, cutRequest } from '../web/src/workspaceLib'

const f = (path: string, mtime: number) => ({ path, size: 10, mtime })

describe('workspace list', () => {
  it('joins files with their records, oldest first, and skips documents', () => {
    const items = buildWorkspace(
      [f('videos/a.mp4', 3), f('images/still.png', 1), f('report.docx', 2), f('audio/voice.mp3', 4)],
      [
        { path: 'images/still.png', how: 'generated', prompt: 'a mug' },
        { path: 'videos/a.mp4', how: 'video', prompt: 'push in', sources: ['images/still.png', 'images/gone.png', 'videos/a.mp4'], seconds: 5 },
      ],
    )
    expect(items.map((i) => i.path)).toEqual(['images/still.png', 'videos/a.mp4', 'audio/voice.mp3'])
    expect(items[1]).toMatchObject({ kind: 'video', how: 'video', sources: ['images/still.png'], seconds: 5 })
    expect(items[2]).toMatchObject({ kind: 'audio', how: 'added', sources: [] })
  })

  it('keeps the latest record of a file that was made twice', () => {
    const items = buildWorkspace([f('images/a.png', 1)], [{ path: 'images/a.png', how: 'generated', prompt: 'one' }, { path: 'images/a.png', how: 'edited', prompt: 'two' }])
    expect(items[0]).toMatchObject({ how: 'edited', prompt: 'two' })
  })
})

describe('board layout', () => {
  const item = (path: string, sources: string[] = []) => ({ path, kind: 'image' as const, size: 1, mtime: 1, how: 'x', sources })

  it('puts each piece one column right of what it was made from', () => {
    const { nodes, edges } = boardLayout([item('a'), item('b', ['a']), item('c', ['b', 'a']), item('d')])
    const col = Object.fromEntries(nodes.map((n) => [n.item.path, n.col]))
    expect(col).toEqual({ a: 0, b: 1, c: 2, d: 0 })
    expect(nodes.filter((n) => n.col === 0).map((n) => n.row)).toEqual([0, 1])
    expect(edges).toHaveLength(3)
  })

  it('does not loop on records that point at each other', () => {
    const { nodes } = boardLayout([item('a', ['b']), item('b', ['a'])])
    expect(nodes).toHaveLength(2)
  })
})

describe('timeline request', () => {
  it('lists the clips in order with their cuts, the sound, and asks for no questions', () => {
    const text = cutRequest(
      [
        { path: 'videos/a.mp4', start: 0, end: 5, length: 5 },
        { path: 'videos/b.mp4', start: 1, end: 3.5, length: 6 },
      ],
      { narration: 'audio/v.mp3', music: '' },
    )
    expect(text).toContain('1. videos/a.mp4 (whole clip)')
    expect(text).toContain('2. videos/b.mp4 (only 1.0 s to 3.5 s: trim it first)')
    expect(text).toContain('Narration: audio/v.mp3')
    expect(text).not.toContain('Music:')
  })
})
