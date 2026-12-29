import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { mkdir, readdir, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { latestMtime, PREVIEW_REFRESH_MS, refreshDelay } from '../web/src/previewFollow'

// a data folder made for this test; set before the server modules read it
const data = vi.hoisted(() => {
  const { mkdtempSync } = require('node:fs') as typeof import('node:fs')
  const { tmpdir } = require('node:os') as typeof import('node:os')
  const { join } = require('node:path') as typeof import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'heyoffice-preview-'))
  process.env.HEYOFFICE_DATA = dir
  return dir
})

/**
 * The renderer, replaced: each call waits until the test lets it finish, then writes its pages. As with the
 * real one, a call still waiting its turn (`queued`) is dropped when its signal aborts, and one that has started
 * cannot be stopped.
 */
const renders: Array<{ out: string; signal?: AbortSignal; finish: (pages?: number) => Promise<void> }> = []
const renderer = { queued: false }
vi.mock('../server/mcp', () => ({
  callGenOffice: (_id: string, _name: string, args: { out: string }, signal?: AbortSignal) =>
    new Promise((resolve, reject) => {
      if (renderer.queued) signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      renders.push({
        out: args.out,
        signal,
        finish: async (pages = 2) => {
          await mkdir(args.out, { recursive: true })
          for (let i = 1; i <= pages; i++) await writeFile(join(args.out, `page-${i}.png`), 'png')
          resolve({ text: 'ok', images: [], isError: false })
        },
      })
    }),
}))

const { getPreview } = await import('../server/preview')
const { HttpError } = await import('../server/store')

const ID = '11111111-2222-3333-4444-555555555555'
const files = join(data, 'conversations', ID, 'files')
mkdirSync(files, { recursive: true })
let n = 0
/** A document nobody has previewed yet. */
function freshDoc(): string {
  const name = `report-${++n}.xlsx`
  writeFileSync(join(files, name), `sheet ${n}`)
  return name
}
const previews = async (): Promise<string[]> => (await readdir(join(files, '.previews')).catch(() => [])).sort()
const started = (count: number): Promise<void> => vi.waitFor(() => expect(renders).toHaveLength(count))

describe('document previews', () => {
  beforeEach(() => {
    renders.length = 0
    renderer.queued = false
  })

  it('renders once for requests that ask for the same version at the same time, and keeps the pages', async () => {
    const doc = freshDoc()
    const a = getPreview(ID, doc)
    const b = getPreview(ID, doc)
    await started(1)
    await renders[0]!.finish(3)
    const [first, second] = await Promise.all([a, b])
    expect(first).toMatchObject({ kind: 'images', pages: ['page-1.png', 'page-2.png', 'page-3.png'] })
    expect(second).toEqual(first)
    // asked again: the stored pages are used, nothing is rendered
    expect(await getPreview(ID, doc)).toEqual(first)
    expect(renders).toHaveLength(1)
  })

  it('lets a started render finish when its only request goes away, and keeps the pages for the next one', async () => {
    const doc = freshDoc()
    const gone = new AbortController()
    const asked = getPreview(ID, doc, gone.signal)
    await started(1)
    const before = await previews()
    gone.abort()
    // the request is answered at once; the render carries on
    await expect(asked).rejects.toMatchObject({ status: 499 })
    expect(await previews()).toEqual(before)
    await renders[0]!.finish()
    // the pages are written under a ".part-" name and renamed when whole: wait for the finished name, not just one more entry
    await vi.waitFor(async () => {
      const now = await previews()
      expect(now).toHaveLength(before.length + 1)
      expect(now.some((n) => n.includes('.part-'))).toBe(false)
    })
    expect(await getPreview(ID, doc)).toMatchObject({ kind: 'images', pages: ['page-1.png', 'page-2.png'] })
    expect(renders).toHaveLength(1)
  })

  it('drops a render still waiting its turn when the only request for it goes away', async () => {
    renderer.queued = true
    const doc = freshDoc()
    const before = await previews()
    const gone = new AbortController()
    const asked = getPreview(ID, doc, gone.signal)
    await started(1)
    gone.abort()
    await expect(asked).rejects.toMatchObject({ status: 499 })
    expect(renders[0]!.signal?.aborted).toBe(true)
    expect(await previews()).toEqual(before)

    // the same version asked for again is rendered from the start, not served from the cancelled attempt
    const again = getPreview(ID, doc)
    await started(2)
    await renders[1]!.finish()
    expect(await again).toMatchObject({ kind: 'images', pages: ['page-1.png', 'page-2.png'] })
  })

  it('keeps rendering while someone still waits for it', async () => {
    const doc = freshDoc()
    const gone = new AbortController()
    const left = getPreview(ID, doc, gone.signal)
    const stays = getPreview(ID, doc, new AbortController().signal)
    await started(1)
    gone.abort()
    await expect(left).rejects.toBeInstanceOf(HttpError)
    expect(renders[0]!.signal?.aborted).toBe(false)
    await renders[0]!.finish()
    expect(await stays).toMatchObject({ kind: 'images', pages: ['page-1.png', 'page-2.png'] })
  })

  it('does not start a render for a request that has already gone', async () => {
    const gone = new AbortController()
    gone.abort()
    await expect(getPreview(ID, freshDoc(), gone.signal)).rejects.toMatchObject({ status: 499 })
    expect(renders).toHaveLength(0)
  })

  it('renders an edited file again, and a failed render leaves nothing behind', async () => {
    const doc = freshDoc()
    const first = getPreview(ID, doc)
    await started(1)
    await renders[0]!.finish()
    const { key } = (await first) as { key: string }

    await writeFile(join(files, doc), 'edited, and longer')
    await utimes(join(files, doc), new Date(), new Date(Date.now() + 5000))
    const before = await previews()
    const second = getPreview(ID, doc)
    await started(2)
    // the renderer answers without having written a page
    await renders[1]!.finish(0)
    await expect(second).rejects.toMatchObject({ status: 502 })
    expect(await previews()).toEqual(before)
    expect(before).toContain(key)
  })
})

describe('how the open preview follows a file being edited', () => {
  it('refreshes at once when the last load is old enough, and otherwise waits out the rest of the interval', () => {
    const t = 1_000_000
    expect(refreshDelay(t, 0)).toBe(0)
    expect(refreshDelay(t, t - PREVIEW_REFRESH_MS)).toBe(0)
    expect(refreshDelay(t, t - 10_000)).toBe(PREVIEW_REFRESH_MS - 10_000)
    expect(refreshDelay(t, t)).toBe(PREVIEW_REFRESH_MS)
    // a clock that jumped back never makes the wait longer than one interval
    expect(refreshDelay(t, t + 60_000)).toBe(PREVIEW_REFRESH_MS)
  })

  it('takes the version on the latest reply that lists the file', () => {
    const messages = [
      { files: [{ path: 'a.xlsx', mtime: 1 }] },
      {},
      { files: [{ path: 'b.docx', mtime: 5 }, { path: 'a.xlsx', mtime: 9 }] },
      { files: [{ path: 'b.docx', mtime: 7 }] },
    ]
    expect(latestMtime(messages, 'a.xlsx')).toBe(9)
    expect(latestMtime(messages, 'b.docx')).toBe(7)
    expect(latestMtime(messages, 'c.pdf')).toBeUndefined()
    expect(latestMtime([], 'a.xlsx')).toBeUndefined()
  })
})
