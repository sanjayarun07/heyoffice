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
