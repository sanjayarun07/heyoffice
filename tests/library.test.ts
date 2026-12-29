import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fileBackend, useBackend } from '../server/db'
import { libraryNotes, MAX_REFERENCES, referenceFileName, runLibraryTool } from '../server/library'
import { frameImages, lastFrame, probe, referenceImages, shapeOf } from '../server/tools/media-lib'

let dir: string
let chatA: string
let chatB: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'heyoffice-library-'))
  chatA = join(dir, 'a')
  chatB = join(dir, 'b')
  useBackend(fileBackend(join(dir, 'data'), join(dir, 'conversations')))
  for (const chat of [chatA, chatB]) execFileSync('mkdir', ['-p', join(chat, 'images')])
  // a real picture and a real two-second clip whose last frame is a different colour from its first
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=2400x1600', '-frames:v', '1', join(chatA, 'images', 'maya.png')])
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x568:d=1', '-f', 'lavfi', '-i', 'color=c=green:s=320x568:d=1', '-filter_complex', '[0][1]concat=n=2', '-r', '10', join(chatA, 'clip.mp4')])
  await writeFile(join(chatA, 'notes.txt'), 'not a picture')
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('the library', () => {
  const save = (name: string, extra: Record<string, unknown> = {}) =>
    runLibraryTool('u1', chatA, 'save_reference', { name, kind: 'character', image: 'images/maya.png', description: 'A woman in her thirties with short dark hair.', ...extra })

  it('saves a picture in one chat and brings it into another', async () => {
    expect((await save('Maya')).text).toBe('Saved "Maya" to the library.')
    const used = await runLibraryTool('u1', chatB, 'use_reference', { name: 'maya' })
    expect(used.isError).toBe(false)
    expect(used.text).toContain('images/library-maya.jpg')
    expect(used.text).toContain('short dark hair')
    // stored smaller than the original, and a real JPEG
    const info = await probe(join(chatB, 'images', 'library-maya.jpg'))
    expect(Math.max(info.width!, info.height!)).toBe(1536)
    expect((await readFile(join(chatB, 'images', 'library-maya.jpg'))).subarray(0, 2).toString('hex')).toBe('ffd8')
  })

  it('keeps each person to their own library', async () => {
    const other = await runLibraryTool('u2', chatB, 'use_reference', { name: 'Maya' })
    expect(other.isError).toBe(true)
    expect(other.text).toContain('The library is empty.')
    expect((await runLibraryTool(undefined, chatB, 'use_reference', { name: 'Maya' })).isError).toBe(true)
  })

  it('replaces a reference saved under the same name', async () => {
    expect((await save('MAYA', { description: 'Now with long hair.' })).text).toBe('Replaced "MAYA" in the library.')
    const used = await runLibraryTool('u1', chatB, 'use_reference', { name: 'Maya' })
    expect(used.text).toContain('long hair')
  })

  it('refuses what is not a picture, a path outside the chat, and bad fields', async () => {
    expect((await save('Bad', { kind: 'spaceship' })).isError).toBe(true)
    expect((await save('x'.repeat(41))).isError).toBe(true)
    expect((await save('Bad', { description: '' })).isError).toBe(true)
    expect((await save('Bad', { image: 'notes.txt' })).isError).toBe(true)
    expect((await save('Bad', { image: '../b/x.png' })).isError).toBe(true)
    expect((await save('Bad', { image: 'images/missing.png' })).isError).toBe(true)
  })

  it('stops at the limit and says what is saved', async () => {
    for (let i = 0; i < MAX_REFERENCES - 1; i++) expect((await save(`Extra ${i}`)).isError).toBe(false)
    const full = await save('One too many')
    expect(full.isError).toBe(true)
    expect(full.text).toContain(`full (${MAX_REFERENCES})`)
    // replacing still works when full
    expect((await save('Extra 0')).text).toContain('Replaced')
  })

  it('forgets by name and leaves the copy in the chat', async () => {
    expect((await runLibraryTool('u1', chatB, 'forget_reference', { name: 'maya' })).text).toBe('Removed "MAYA" from the library.')
    expect((await runLibraryTool('u1', chatB, 'use_reference', { name: 'Maya' })).isError).toBe(true)
    expect((await stat(join(chatB, 'images', 'library-maya.jpg'))).size).toBeGreaterThan(0)
  })

  it('tells the agent what is saved, and nothing when it has no picture tools', () => {
    const notes = libraryNotes([{ id: '1', name: 'Tide bottle', kind: 'product', description: 'Matte steel, 500 ml.', createdAt: 1 }], true)
    expect(notes).toContain('- "Tide bottle" (product): Matte steel, 500 ml.')
    expect(libraryNotes([], true)).not.toContain('Saved in their library')
    expect(libraryNotes([], false)).toBe('')
  })

  it('makes a safe file name from any name', () => {
    expect(referenceFileName('Tide Bottle #2')).toBe('library-tide-bottle-2.jpg')
    expect(referenceFileName('../../etc')).toBe('library-etc.jpg')
    expect(referenceFileName('マヤ')).toBe('library-reference.jpg')
  })
})

describe('frames for holding shots together', () => {
  it('takes the last frame of a clip, not the first', async () => {
    const frame = await lastFrame(join(chatA, 'clip.mp4'))
    const file = join(dir, 'last.jpg')
    await writeFile(file, frame)
    const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])
    // the clip goes from blue to green
    expect(rgb[1]!).toBeGreaterThan(rgb[2]!)
    expect(shapeOf(320, 568)).toBe('portrait')
    expect(shapeOf(1280, 720)).toBe('landscape')
    expect(shapeOf(864, 864)).toBe('square')
  })

  it('sends a first and last frame in the form the gateway passes on', () => {
    const a = { bytes: Buffer.from('first'), mimeType: 'image/jpeg' }
    const b = { bytes: Buffer.from('last'), mimeType: 'image/png' }
    expect(frameImages(a, b)).toEqual([
      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${Buffer.from('first').toString('base64')}` }, frame_type: 'first_frame' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from('last').toString('base64')}` }, frame_type: 'last_frame' },
    ])
    expect(frameImages(undefined, b)).toHaveLength(1)
    expect(referenceImages([a, b])).toEqual([
      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${Buffer.from('first').toString('base64')}` } },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from('last').toString('base64')}` } },
    ])
  })
})
