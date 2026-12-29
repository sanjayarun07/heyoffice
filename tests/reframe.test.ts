import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { assembleArgs, ffmpegAvailable, probe, reframe } from '../server/tools/media-lib'
import { blurPlan, cropPlan, cropWindow, followSubject, lookFrameCount, outputSize, pathExpression, sameShape, settle, smooth, subjectAnswer, subjectPrompt, windowFor } from '../server/tools/reframe-lib'

const exec = promisify(execFile)

describe('reframe arithmetic', () => {
  it('finds the largest window of the new shape', () => {
    expect(cropWindow(1280, 720, 'portrait')).toEqual({ w: 406, h: 720, axis: 'x', slack: 874 })
    expect(cropWindow(720, 1280, 'landscape')).toEqual({ w: 720, h: 406, axis: 'y', slack: 874 })
    expect(cropWindow(1920, 1080, 'square')).toEqual({ w: 1080, h: 1080, axis: 'x', slack: 840 })
    expect(cropWindow(864, 496, 'landscape').slack).toBeLessThan(20)
  })

  it('enlarges a thin crop and never goes above the finishing size', () => {
    expect(outputSize(406, 720)).toEqual({ w: 720, h: 1276 })
    expect(outputSize(1080, 1080)).toEqual({ w: 1080, h: 1080 })
    expect(outputSize(2160, 3840)).toEqual({ w: 1080, h: 1920 })
    const { w, h } = outputSize(203, 360)
    expect(w % 2 + h % 2).toBe(0)
  })

  it('holds still when the subject barely moves and follows when it crosses the frame', () => {
    expect(new Set(smooth([0.5, 0.52, 0.49, 0.9, 0.5, 0.51, 0.5, 0.48])).size).toBe(1)
    const crossing = smooth(Array.from({ length: 20 }, (_, i) => i / 19))
    expect(crossing[0]!).toBeLessThan(0.3)
    expect(crossing.at(-1)!).toBeGreaterThan(0.7)
    // no step larger than a tenth of the way between samples
    for (let i = 1; i < crossing.length; i++) expect(Math.abs(crossing[i]! - crossing[i - 1]!)).toBeLessThan(0.1)
  })

  it('puts the window on what moves', () => {
    const fw = 96
    const fh = 54
    const frame = (boxAt: number): Uint8Array => {
      const f = new Uint8Array(fw * fh * 3).fill(40)
      for (let y = 20; y < 34; y++) for (let x = boxAt; x < boxAt + 10; x++) f.fill(220, (y * fw + x) * 3, (y * fw + x) * 3 + 3)
      return f
    }
    const win = cropWindow(1280, 720, 'portrait')
    const right = followSubject(Array.from({ length: 12 }, (_, i) => frame(78 + (i % 2))), fw, fh, win, 1280)
    expect(Math.min(...right)).toBeGreaterThan(0.8)
    const left = followSubject(Array.from({ length: 12 }, (_, i) => frame(6 + (i % 2))), fw, fh, win, 1280)
    expect(Math.max(...left)).toBeLessThan(0.2)
    expect(followSubject([], fw, fh, win, 1280)).toEqual([])
  })

  it('writes the path as straight lines over time', () => {
    expect(pathExpression([0.5, 0.5, 0.5], 800, 0.5)).toBe('400')
    expect(pathExpression([0, 1], 100, 0.5)).toBe('if(lt(t,0.500),0+(100)*(t-0.000)/0.500,100)')
  })

  it('plans a crop and a blurred fill', () => {
    expect(cropPlan(1280, 720, 'portrait', 'left').filter).toBe("crop=406:720:'0':'0',scale=720:1276:flags=lanczos,setsar=1,format=yuv420p")
    expect(cropPlan(1920, 1080, 'square', 'right').filter).toBe("crop=1080:1080:'840':'0',setsar=1,format=yuv420p")
    expect(cropPlan(1280, 720, 'portrait', 'auto', { positions: [0, 1], stepSeconds: 0.5 }).filter).toContain('if(lt(t,0.500)')
    const blur = blurPlan(1280, 720, 'portrait')
    expect([blur.width, blur.height]).toEqual([1080, 1920])
    expect(blur.filter).toContain('boxblur')
    expect(blur.filter.endsWith('[v]')).toBe(true)
  })

  it('asks a model about a few frames and takes only the list it asked for', () => {
    expect([1, 4, 9, 60].map(lookFrameCount)).toEqual([2, 3, 6, 6])
    expect(subjectPrompt(3, 'x', 'portrait')).toContain('exactly 3 numbers')
    expect(subjectPrompt(3, 'y', 'landscape')).toContain('the top edge')
    expect(subjectAnswer('The mug is the subject.\n```json\n[0.4, 0.55, 1.2]\n```', 3)).toEqual([0.4, 0.55, 1])
    for (const bad of ['[0.4, 0.5]', 'in the middle', '["left", "left", "left"]', '[0.1, null, 0.3]', '']) expect(subjectAnswer(bad, 3), bad).toBeUndefined()
  })

  it('turns where the subject is into where the window sits', () => {
    const win = cropWindow(1280, 720, 'portrait')
    expect(windowFor(0.5, win, 1280)).toBeCloseTo(0.5, 2)
    expect(windowFor(0.05, win, 1280)).toBe(0)
    expect(windowFor(0.98, win, 1280)).toBe(1)
    expect(settle([0.4, 0.45, 0.5])).toEqual([0.45, 0.45, 0.45])
    expect(settle([0.1, 0.5, 0.9])).toEqual([0.1, 0.5, 0.9])
  })

  it('knows when two shapes match', () => {
    expect(sameShape(864, 496, 1280, 720)).toBe(true)
    expect(sameShape(720, 720, 1280, 720)).toBe(false)
  })
})

describe('joining clips of different shapes', () => {
  const clip = (abs: string, width: number, height: number) => ({ abs, info: { seconds: 2, hasVideo: true, hasAudio: false, width, height } })
  it('fills the frame with a blurred copy instead of black bars, only for the clip that needs it', () => {
    const args = assembleArgs({ clips: [clip('a.mp4', 1280, 720), clip('b.mp4', 720, 1280), clip('c.mp4', 864, 496)], clipVolume: 1, musicVolume: 0.2, out: 'o.mp4' })
    const graph = args[args.indexOf('-filter_complex') + 1]!
    expect(graph).toContain('[1:v]split[f1a][f1b]')
    expect(graph.match(/boxblur/g)).toHaveLength(1)
    expect(graph).toContain('[0:v]scale=1280:720:force_original_aspect_ratio=decrease,pad=')
    expect(graph).toContain('[2:v]scale=1280:720:force_original_aspect_ratio=decrease,pad=')
  })
})

describe('reframing a real clip', () => {
  let dir = ''
  let ok = false
  beforeAll(async () => {
    ok = await ffmpegAvailable()
    dir = await mkdtemp(join(tmpdir(), 'heyoffice-reframe-'))
    // a white box crossing a dark 640x360 frame from left to right in four seconds, with a tone
    if (ok)
      await exec('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x202020:s=640x360:r=24:d=4', '-f', 'lavfi', '-i', 'sine=d=4', '-f', 'lavfi', '-i', 'color=c=white:s=80x80:r=24:d=4', '-filter_complex', "[0:v][2:v]overlay=x='20+t*130':y=140[v]", '-map', '[v]', '-map', '1:a', '-shortest', '-pix_fmt', 'yuv420p', join(dir, 'in.mp4')])
  }, 30_000)
  afterAll(() => rm(dir, { recursive: true, force: true }))

  /** mean brightness of a result at a time: high when the white box is inside the picture */
  const brightness = async (file: string, at: number): Promise<number> => {
    const { stdout } = await exec('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', '-vf', 'scale=16:16,format=gray', '-f', 'rawvideo', '-'], { encoding: 'buffer' })
    return stdout.reduce((sum: number, v: number) => sum + v, 0) / stdout.length
  }

  it('follows the subject across the frame and keeps the sound', async () => {
    if (!ok) return
    const info = await probe(join(dir, 'in.mp4'))
    const out = join(dir, 'auto.mp4')
    const made = await reframe(join(dir, 'in.mp4'), info, { shape: 'portrait', fill: 'crop', focus: 'auto' }, out)
    expect(made.moves).toBe(true)
    const done = await probe(out)
    expect([done.width, done.height]).toEqual([made.width, made.height])
    expect(done.width! / done.height!).toBeCloseTo(9 / 16, 1)
    expect(done.hasAudio).toBe(true)
    expect(done.seconds).toBeCloseTo(info.seconds, 0)
    // the box is in the picture near the start, the middle and the end; a fixed centre crop loses it at both ends
    const fixed = join(dir, 'center.mp4')
    await reframe(join(dir, 'in.mp4'), info, { shape: 'portrait', fill: 'crop', focus: 'center' }, fixed)
    const empty = await brightness(fixed, 0.3)
    expect(await brightness(fixed, 2)).toBeGreaterThan(empty + 5)
    for (const t of [0.3, 2, 3.7]) expect(await brightness(out, t), `at ${t}s`).toBeGreaterThan(empty + 5)
    // a path given by hand does the same: left to right
    const byHand = join(dir, 'hand.mp4')
    expect((await reframe(join(dir, 'in.mp4'), info, { shape: 'portrait', fill: 'crop', focus: [0, 1] }, byHand)).moves).toBe(true)
    for (const t of [0.3, 3.7]) expect(await brightness(byHand, t), `by hand at ${t}s`).toBeGreaterThan(empty + 5)
  }, 60_000)

  it('keeps the whole picture over a blurred fill', async () => {
    if (!ok) return
    const info = await probe(join(dir, 'in.mp4'))
    const out = join(dir, 'blur.mp4')
    const made = await reframe(join(dir, 'in.mp4'), info, { shape: 'square', fill: 'blur', focus: 'auto' }, out)
    const done = await probe(out)
    expect([done.width, done.height]).toEqual([640, 640])
    expect(made.moves).toBe(false)
    expect(done.hasAudio).toBe(true)
  }, 60_000)
})
