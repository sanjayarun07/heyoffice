import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { presignV4 } from '../server/blob'
import { audioFromStream, ffmpegAvailable, generateVideo, musicArgs, probe, trim, trimArgs } from '../server/tools/media-lib'

const exec = promisify(execFile)

describe('temporary links', () => {
  it("signs a link the way AWS's documented example does", () => {
    const url = presignV4({
      origin: 'https://examplebucket.s3.amazonaws.com',
      host: 'examplebucket.s3.amazonaws.com',
      path: '/test.txt',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      amzDate: '20130524T000000Z',
      seconds: 86400,
    })
    expect(url).toContain('X-Amz-Expires=86400')
    expect(url.endsWith('X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404')).toBe(true)
    expect(url).not.toContain('wJalrXUtnFEMI')
  })
})

describe('editing a clip', () => {
  it('sends the clip as a web address, not as bytes', async () => {
    const real = globalThis.fetch
    let body: any
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        body = JSON.parse(String(init.body))
        return new Response(JSON.stringify({ id: 'job1' }), { status: 200 })
      }
      if (String(url).endsWith('/content')) return new Response(new Uint8Array(2000))
      return new Response(JSON.stringify({ status: 'completed' }), { status: 200 })
    }) as typeof fetch
    try {
      const out = await generateVideo({ gateway: 'http://gw', key: 'k', model: 'm', prompt: 'make it blue', seconds: 4, size: '854x480', sourceVideo: 'https://files.example/clip.mp4?sig=1' })
      expect(out.length).toBe(2000)
      expect(body.input_references).toEqual([{ type: 'video_url', video_url: { url: 'https://files.example/clip.mp4?sig=1' } }])
      expect(body.seconds).toBe('4')
    } finally {
      globalThis.fetch = real
    }
  }, 20_000)
})

describe('trimming a clip', () => {
  let dir = ''
  let ok = false
  beforeAll(async () => {
    ok = await ffmpegAvailable()
    dir = await mkdtemp(join(tmpdir(), 'heyoffice-repair-'))
    if (ok)
      await exec('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=d=4:s=320x240:r=24', '-f', 'lavfi', '-i', 'sine=d=4', '-shortest', '-pix_fmt', 'yuv420p', join(dir, 'in.mp4')])
  })
  afterAll(() => rm(dir, { recursive: true, force: true }))

  it('drops the sound track only when the clip has none', () => {
    expect(trimArgs('a.mp4', 1, 3, false, 'o.mp4')).toContain('-an')
    const withSound = trimArgs('a.mp4', 1, 3.5, true, 'o.mp4')
    expect(withSound).not.toContain('-an')
    expect(withSound[withSound.indexOf('-t') + 1]).toBe('2.500')
  })

  it('keeps the part between the two times, with its sound', async () => {
    if (!ok) return
    const out = join(dir, 'out.mp4')
    await trim(join(dir, 'in.mp4'), 1, 3, true, out)
    const info = await probe(out)
    expect(info.seconds).toBeGreaterThan(1.8)
    expect(info.seconds).toBeLessThan(2.3)
    expect(info.hasAudio).toBe(true)
    expect(info.width).toBe(320)
  })
})

describe('music', () => {
  it('joins the audio pieces of a streamed answer and skips everything else', () => {
    const piece = (data: string) => `data: ${JSON.stringify({ choices: [{ delta: { audio: { data: Buffer.from(data).toString('base64') } } }] })}`
    const out = audioFromStream(['data: {"choices":[{"delta":{"content":"[[A0]]"}}]}', piece('abc'), '', 'data: not json', piece('def'), 'data: [DONE]'])
    expect(out.toString()).toBe('abcdef')
  })

  it('fades out at the asked length and leaves a whole track alone', () => {
    const cut = musicArgs('in', 20, 'o.mp3')
    expect(cut[cut.indexOf('-t') + 1]).toBe('20.00')
    expect(cut[cut.indexOf('-af') + 1]).toBe('afade=t=out:st=18.00:d=2.00')
    expect(musicArgs('in', undefined, 'o.mp3')).not.toContain('-af')
  })
})
