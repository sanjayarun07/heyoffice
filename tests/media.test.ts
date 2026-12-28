import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { assemble, claim, fill, frameStrip, probe } from '../server/tools/media-lib'

let hasFfmpeg = true
try {
  execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
} catch {
  hasFfmpeg = false
}

function make(dir: string, name: string, args: string[]): string {
  const out = join(dir, name)
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, out])
  return out
}

describe('claim and fill', () => {
  it('gives concurrent saves different names and removes a failed one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'heyoffice-media-'))
    const targets = await Promise.all([1, 2, 3].map(() => claim(root, 'videos', 'shot', 'mp4')))
    expect(new Set(targets.map((t) => t.rel)).size).toBe(3)
    await fill(targets[0]!, (tmp) => writeFile(tmp, 'x'))
    await expect(
      fill(targets[1]!, async () => {
        throw new Error('model failed')
      }),
    ).rejects.toThrow('model failed')
    const left = await readdir(join(root, 'videos'))
    const nameOf = (t: { rel: string }): string => t.rel.split('/')[1]!
    expect(left).toContain(nameOf(targets[0]!))
    expect(left).not.toContain(nameOf(targets[1]!))
    expect(left).toContain(nameOf(targets[2]!))
    expect(left.some((n) => n.endsWith('.part'))).toBe(false)
  })
})

describe.skipIf(!hasFfmpeg)('assemble', () => {
  it('joins clips of different shapes, with and without sound, under narration and looping music', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'heyoffice-asm-'))
    const a = make(dir, 'a.mp4', ['-f', 'lavfi', '-i', 'testsrc=d=2:s=640x360:r=24', '-f', 'lavfi', '-i', 'sine=f=440:d=2', '-shortest', '-pix_fmt', 'yuv420p'])
    // silent, portrait, another frame rate
    const b = make(dir, 'b.mp4', ['-f', 'lavfi', '-i', 'testsrc2=d=3:s=360x640:r=30', '-pix_fmt', 'yuv420p'])
    const narration = make(dir, 'n.mp3', ['-f', 'lavfi', '-i', 'sine=f=220:d=4'])
    const music = make(dir, 'm.mp3', ['-f', 'lavfi', '-i', 'sine=f=880:d=1'])
    const clips = [
      { abs: a, info: await probe(a) },
      { abs: b, info: await probe(b) },
    ]
    expect(clips[1]!.info.hasAudio).toBe(false)
    const out = join(dir, 'out.mp4')
    await assemble({ clips, narration, music, clipVolume: 0.25, musicVolume: 0.2, out })
    const info = await probe(out)
    expect(info.seconds).toBeGreaterThan(4.8)
    expect(info.seconds).toBeLessThan(5.3)
    expect([info.width, info.height]).toEqual([640, 360])
    expect(info.hasAudio).toBe(true)
    expect((await frameStrip(out, info, 4)).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]))

    // no narration, clips muted: still a valid file with a (silent) sound track
    const plain = join(dir, 'plain.mp4')
    await assemble({ clips, clipVolume: 0, musicVolume: 0.5, out: plain })
    expect((await probe(plain)).seconds).toBeGreaterThan(4.8)
  }, 60_000)
})
