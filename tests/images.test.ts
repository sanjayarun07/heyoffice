import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  listImages,
  loadImage,
  record,
  resolveInside,
  saveImage,
  sniff,
  stemFrom,
  stemOfPath,
} from '../server/tools/images-lib'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)])
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)])

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'heyoffice-img-'))
  writeFileSync(join(root, 'photo.png'), PNG)
  writeFileSync(join(root, 'notes.png'), 'this is text, not an image at all')
  mkdirSync(join(root, '.previews'))
  writeFileSync(join(root, '.previews', 'p.png'), PNG)
  return root
}

describe('sniff', () => {
  it('reads the format from the bytes', () => {
    expect(sniff(PNG)?.ext).toBe('png')
    expect(sniff(JPG)?.ext).toBe('jpg')
    expect(sniff(Buffer.from('<html>not an image</html>'))).toBeUndefined()
  })
})

describe('names', () => {
  it('makes a short safe stem', () => {
    expect(stemFrom('Cafe Logo.png', 'x')).toBe('cafe-logo')
    expect(stemFrom(undefined, 'A small red paper boat on a calm blue pond, flat')).toBe('a-small-red-paper-boat-on')
    expect(stemFrom('../../etc/passwd', 'x')).toBe('etc-passwd')
    expect(stemFrom('   ', '!!!')).toBe('image')
  })
  it('keeps versions of one picture together', () => {
    expect(stemOfPath('images/logo.jpg')).toBe('logo')
    expect(stemOfPath('images/logo-2.jpg')).toBe('logo')
    expect(stemOfPath('photo.png')).toBe('photo')
  })
})

describe('resolveInside', () => {
  it('refuses paths outside the workspace, hidden folders and outward links', async () => {
    const root = workspace()
    const outside = mkdtempSync(join(tmpdir(), 'heyoffice-out-'))
    writeFileSync(join(outside, 'secret.png'), PNG)
    symlinkSync(join(outside, 'secret.png'), join(root, 'link.png'))
    await expect(resolveInside(root, '../x.png')).rejects.toThrow()
    await expect(resolveInside(root, '/etc/hosts')).rejects.toThrow()
    await expect(resolveInside(root, '.previews/p.png')).rejects.toThrow()
    await expect(resolveInside(root, 'link.png')).rejects.toThrow()
    await expect(resolveInside(root, 'missing.png')).rejects.toThrow(/no file/)
    await expect(resolveInside(root, 'photo.png')).resolves.toMatch(/photo\.png$/)
  })
})

describe('loadImage and saveImage', () => {
  it('rejects a file that only has an image name', async () => {
    await expect(loadImage(workspace(), 'notes.png')).rejects.toThrow(/not a PNG/)
  })
  it('never overwrites: concurrent saves of one name get different files', async () => {
    const root = workspace()
    const image = { bytes: JPG, mimeType: 'image/jpeg', ext: 'jpg' }
    const paths = await Promise.all([1, 2, 3, 4, 5].map(() => saveImage(root, 'logo', image)))
    expect(new Set(paths).size).toBe(5)
    expect(paths).toContain('images/logo.jpg')
    expect(paths).toContain('images/logo-5.jpg')
    for (const p of paths) expect((await readFile(join(root, p))).length).toBe(JPG.length)
    expect((await readdir(join(root, 'images'))).filter((n) => n.startsWith('.'))).toEqual([])
    // a different format still takes the next number
    expect(await saveImage(root, 'logo', { bytes: PNG, mimeType: 'image/png', ext: 'png' })).toBe('images/logo-6.png')
  })
})

describe('image history', () => {
  it('lists made and attached pictures in order, with how each was made', async () => {
    const root = workspace()
    const image = { bytes: JPG, mimeType: 'image/jpeg', ext: 'jpg' }
    const a = await saveImage(root, 'logo', image)
    const b = await saveImage(root, 'logo', image)
    // written at the same moment, as parallel tool calls would: neither record may be lost
    await Promise.all([
      record(root, { path: a, how: 'generated', prompt: 'a blue door', at: 2_000_000_000_000 }),
      record(root, { path: b, how: 'edited', prompt: 'make it red', sources: [a], at: 2_000_000_000_001 }),
    ])
    const all = await listImages(root)
    expect(all.map((i) => [i.path, i.how])).toEqual([
      ['photo.png', 'attached'],
      ['images/logo.jpg', 'generated'],
      ['images/logo-2.jpg', 'edited'],
    ])
    expect(all[2]!.sources).toEqual(['images/logo.jpg'])
    // a text file with a picture's name is not listed as a picture's history, and hidden files never are
    expect(all.some((i) => i.path.includes('.index') || i.path.includes('.previews'))).toBe(false)
  })
  it('still lists pictures when the history file is damaged', async () => {
    const root = workspace()
    await saveImage(root, 'x', { bytes: JPG, mimeType: 'image/jpeg', ext: 'jpg' })
    writeFileSync(join(root, 'images', '.index.json'), '{broken')
    expect((await listImages(root)).map((i) => i.path)).toContain('images/x.jpg')
  })
})

describe('single-purpose image methods', () => {
  it('says what is wrong with a method request', async () => {
    const { methodProblem } = await import('../server/tools/images-lib')
    expect(methodProblem('upscale', 1)).toBeNull()
    expect(methodProblem('try_on', 2)).toBeNull()
    expect(methodProblem('try_on', 1)).toMatch(/exactly 2 images.*person first/)
    expect(methodProblem('cutout', 3)).toMatch(/exactly 1 image;/)
    expect(methodProblem('sharpen', 1)).toMatch(/must be one of: upscale, cutout, try_on/)
    expect(methodProblem(7, 1)).toMatch(/must be one of/)
  })

  it('sends a timed-out request once more and stops after the second timeout', async () => {
    const { editPatiently } = await import('../server/tools/images-lib')
    const ok = { bytes: Buffer.from('x'), mimeType: 'image/png', ext: 'png' }
    let calls = 0
    const flaky = async () => {
      if (++calls === 1) throw new Error('The image model refused or failed (HTTP 524): <html>')
      return ok
    }
    expect(await editPatiently('g', 'k', 'm', 'p', [], undefined, flaky as never)).toBe(ok)
    expect(calls).toBe(2)

    calls = 0
    const down = async () => {
      calls++
      throw new Error('The image model refused or failed (HTTP 408): Read timed out')
    }
    await expect(editPatiently('g', 'k', 'm', 'p', [], undefined, down as never)).rejects.toThrow(/timed out twice/)
    expect(calls).toBe(2)

    calls = 0
    const refused = async () => {
      calls++
      throw new Error('The image model refused or failed (HTTP 400): bad image')
    }
    await expect(editPatiently('g', 'k', 'm', 'p', [], undefined, refused as never)).rejects.toThrow(/HTTP 400/)
    expect(calls).toBe(1)

    calls = 0
    const stopped = AbortSignal.abort()
    await expect(editPatiently('g', 'k', 'm', 'p', [], stopped, down as never)).rejects.toThrow(/408/)
    expect(calls).toBe(1)
  })
})
