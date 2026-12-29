import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { NothingPainted, brushEdit, cutPiece, layBack, layBackGraph, paintedArea, pictureSize, pieceFor, piecePrompt, readMask, sentSize, whereInPiece } from '../server/tools/brush-lib'
import { brushRequest, drawStrokes, hasPaint, maskSize, type Stroke } from '../web/src/brushLib'

const grid = (w: number, h: number, on: (x: number, y: number) => boolean): Uint8Array => {
  const g = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) g[y * w + x] = on(x, y) ? 255 : 0
  return g
}

describe('the painted area of a mask', () => {
  it('is nothing when nothing is painted', () => {
    expect(paintedArea(grid(10, 10, () => false), 10, 10)).toBeUndefined()
  })
  it('gives the box and the share', () => {
    const area = paintedArea(grid(10, 10, (x, y) => x >= 2 && x < 4 && y >= 5 && y < 9), 10, 10)!
    expect(area.box).toEqual({ x0: 0.2, y0: 0.5, x1: 0.4, y1: 0.9 })
    expect(area.share).toBeCloseTo(0.08)
  })
  it('ignores faint grey', () => {
    expect(paintedArea(new Uint8Array(100).fill(100), 10, 10)).toBeUndefined()
  })
})

describe('the piece given to the edit model', () => {
  it('surrounds a small painted area and stays inside the picture', () => {
    const piece = pieceFor(2000, 1500, { x0: 0.9, y0: 0.9, x1: 1, y1: 1 })
    expect(piece.w).toBeGreaterThanOrEqual(512)
    expect(piece.x + piece.w).toBeLessThanOrEqual(2000)
    expect(piece.y + piece.h).toBeLessThanOrEqual(1500)
    expect(piece.x).toBeLessThanOrEqual(1800)
    expect(piece.w % 2).toBe(0)
    expect(piece.h % 2).toBe(0)
  })
  it('is the whole picture when most of it is painted', () => {
    expect(pieceFor(1265, 849, { x0: 0.05, y0: 0.05, x1: 0.95, y1: 0.95 })).toEqual({ x: 0, y: 0, w: 1264, h: 848 })
  })
  it('never exceeds a small picture', () => {
    const piece = pieceFor(300, 200, { x0: 0.4, y0: 0.4, x1: 0.5, y1: 0.5 })
    expect(piece).toEqual({ x: 0, y: 0, w: 300, h: 200 })
  })
  it('squares up a long thin painted line', () => {
    const piece = pieceFor(4000, 3000, { x0: 0.1, y0: 0.5, x1: 0.9, y1: 0.52 })
    expect(piece.w / piece.h).toBeLessThanOrEqual(2.01)
    expect(piece.w).toBeGreaterThanOrEqual(3200)
  })
})

describe('the request for the piece', () => {
  it('says where the area is', () => {
    const piece = { x: 1000, y: 500, w: 800, h: 800 }
    const where = whereInPiece(2000, 1500, { x0: 0.55, y0: 0.4, x1: 0.65, y1: 0.5 }, piece)
    expect(where).toContain('upper left')
    expect(where).toContain('from 13% to 38% of the way across')
    const prompt = piecePrompt('Remove the spoon. ', where)
    expect(prompt.startsWith('Remove the spoon. This applies to one area only:')).toBe(true)
    expect(prompt).toContain('everything outside that area exactly as they are')
  })
  it('calls the centre the middle', () => {
    expect(whereInPiece(1000, 1000, { x0: 0.4, y0: 0.4, x1: 0.6, y1: 0.6 }, { x: 0, y: 0, w: 1000, h: 1000 })).toContain('the middle of the picture')
  })
})

describe('laying the edit back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'brush-test-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const make = (name: string, source: string, filter?: string): string => {
    const out = join(dir, name)
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', source, ...(filter ? ['-vf', filter] : []), '-frames:v', '1', out])
    return out
  }
  const pixel = (file: string, x: number, y: number): number[] =>
    [...execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `crop=1:1:${x}:${y},format=rgb24`, '-frames:v', '1', '-f', 'rawvideo', '-'])]

  it('changes the painted area and nothing else', async () => {
    const original = make('o.png', 'color=red:s=400x300')
    // the mask is smaller than the picture, as the browser sends it
    const mask = make('m.png', 'color=black:s=200x150', 'drawbox=x=100:y=50:w=40:h=40:color=white:t=fill')
    const { width, height } = await pictureSize(original)
    expect({ width, height }).toEqual({ width: 400, height: 300 })
    const read = await readMask(mask)
    const area = paintedArea(read.grey, read.mw, read.mh)!
    expect(area.box.x0).toBeCloseTo(0.5, 1)
    expect(area.box.y1).toBeCloseTo(0.6, 1)
    const piece = pieceFor(width, height, area.box)
    const cut = await cutPiece(original, piece)
    expect(cut.subarray(1, 4).toString()).toBe('PNG')
    // the "model" returns a blue piece at another size, as real ones do
    const edited = make('e.png', 'color=blue:s=640x480')
    const out = join(dir, 'out.png')
    writeFileSync(out, await layBack(original, edited, mask, width, height, piece))
    expect(await pictureSize(out)).toEqual({ width: 400, height: 300 })
    const inside = pixel(out, 240, 140)
    expect(inside[2]).toBeGreaterThan(240)
    expect(inside[0]).toBeLessThan(15)
    // well outside the paint the picture is untouched, exactly
    expect(pixel(out, 20, 20)).toEqual(pixel(original, 20, 20))
    expect(pixel(out, 380, 280)).toEqual(pixel(original, 380, 280))
    expect(pixel(out, 150, 140)).toEqual(pixel(original, 150, 140))
  })
  it('lines up with a photo that is stored sideways', async () => {
    // 400x200 as stored, with a tag that says to turn it: shown, it is 200x400
    const stored = make('s.jpg', 'color=red:s=400x200')
    const bytes = readFileSync(stored)
    const tiff = Buffer.concat([Buffer.from('MM\0*\0\0\0\x08', 'binary'), Buffer.from([0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0])])
    const body = Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiff])
    const head = Buffer.alloc(4)
    head.writeUInt16BE(0xffe1, 0)
    head.writeUInt16BE(body.length + 2, 2)
    const turned = join(dir, 'turned.jpg')
    writeFileSync(turned, Buffer.concat([bytes.subarray(0, 2), head, body, bytes.subarray(2)]))
    // painted near the bottom of the picture as shown
    const mask = make('tm.png', 'color=black:s=200x400', 'drawbox=x=80:y=320:w=40:h=40:color=white:t=fill')
    let request = ''
    const done = await brushEdit(turned, mask, 'Make it blue', async (_piece, text) => {
      request = text
      return { bytes: readFileSync(make('te.png', 'color=blue:s=300x300')), ext: 'png' }
    }, true)
    const out = join(dir, 'turned-out.jpg')
    writeFileSync(out, done.bytes)
    expect(await pictureSize(out)).toEqual({ width: 200, height: 400 })
    expect(request).toContain('Make it blue. This applies to one area only')
    expect(done.share).toBeGreaterThan(0.01)
    const inside = pixel(out, 100, 340)
    expect(inside[2]).toBeGreaterThan(200)
    const outside = pixel(out, 100, 60)
    expect(outside[0]).toBeGreaterThan(200)
    expect(outside[2]).toBeLessThan(40)
  })
  it('says so when nothing is painted or the model changes the shape', async () => {
    const original = make('o2.png', 'color=red:s=400x300')
    const empty = make('m0.png', 'color=black:s=200x150')
    await expect(brushEdit(original, empty, 'x', async () => ({ bytes: Buffer.alloc(0), ext: 'png' }))).rejects.toBeInstanceOf(NothingPainted)
    const mask = make('m2.png', 'color=black:s=200x150', 'drawbox=x=100:y=50:w=40:h=40:color=white:t=fill')
    const tall = readFileSync(make('tall.png', 'color=blue:s=200x600'))
    expect((await brushEdit(original, mask, 'x', async () => ({ bytes: tall, ext: 'png' }))).offShape).toBe(true)
  })
  it('sends a large piece smaller', () => {
    expect(sentSize({ x: 0, y: 0, w: 4000, h: 3000 })).toEqual({ w: 2048, h: 1536 })
    expect(sentSize({ x: 0, y: 0, w: 800, h: 600 })).toEqual({ w: 800, h: 600 })
  })
  it('names its inputs in the filter graph', () => {
    const graph = layBackGraph(400, 300, { x: 10, y: 20, w: 200, h: 100 })
    expect(graph).toContain('scale=200:100')
    expect(graph).toContain('crop=200:100:10:20')
    expect(graph).toContain('overlay=10:20')
  })
})

describe('the brush screen', () => {
  it('sizes the mask no larger than needed', () => {
    expect(maskSize(4000, 3000)).toEqual({ width: 1024, height: 768 })
    expect(maskSize(600, 800)).toEqual({ width: 600, height: 800 })
  })
  it('knows whether anything is painted', () => {
    const paint: Stroke = { size: 0.1, erase: false, points: [[0.5, 0.5]] }
    expect(hasPaint([])).toBe(false)
    expect(hasPaint([{ ...paint, erase: true }])).toBe(false)
    expect(hasPaint([paint])).toBe(true)
  })
  it('draws strokes, dots for taps, and erasing either way', () => {
    const calls: string[] = []
    const pen = {
      lineCap: '', lineJoin: '', lineWidth: 0, strokeStyle: '' as unknown, fillStyle: '' as unknown, globalCompositeOperation: '',
      beginPath: () => calls.push('begin'),
      moveTo: (x: number, y: number) => calls.push(`move ${x},${y}`),
      lineTo: (x: number, y: number) => calls.push(`line ${x},${y} ${pen.globalCompositeOperation} ${String(pen.strokeStyle)}`),
      stroke: () => calls.push('stroke'),
      arc: (x: number, y: number, r: number) => calls.push(`dot ${x},${y} r${r}`),
      fill: () => calls.push('fill'),
    }
    const strokes: Stroke[] = [
      { size: 0.1, erase: false, points: [[0.5, 0.5]] },
      { size: 0.1, erase: true, points: [[0, 0], [1, 1]] },
    ]
    drawStrokes(pen, strokes, 200, 100, '#fff')
    expect(calls).toContain('dot 100,50 r10')
    expect(calls).toContain('line 200,100 destination-out #000')
    expect(pen.globalCompositeOperation).toBe('source-over')
    calls.length = 0
    drawStrokes(pen, strokes, 200, 100, '#fff', '#000')
    expect(calls).toContain('line 200,100 source-over #000')
  })
  it('writes a request that names the picture and the mask', () => {
    const text = brushRequest('images/mug.png', 'brush-mask.png', '  make the mug   blue. ')
    expect(text).toContain('Brush edit of images/mug.png: make the mug blue.')
    expect(text).toContain('(mask: brush-mask.png)')
  })
})
