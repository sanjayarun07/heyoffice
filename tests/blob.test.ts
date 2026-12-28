import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BlobError, encodeS3, s3Store, signV4, type BlobStore } from '../server/blob'
import { reconcile } from '../server/filesync'

const KEY = 'AKIAIOSFODNN7EXAMPLE'
const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

describe('request signing', () => {
  // the worked examples in the Amazon S3 API reference, "Signature Calculations for the Authorization Header"
  const common = { accessKeyId: KEY, secretAccessKey: SECRET, region: 'us-east-1', amzDate: '20130524T000000Z' }
  it('matches the published GET object example', () => {
    expect(
      signV4({
        ...common,
        method: 'GET',
        path: '/test.txt',
        query: {},
        payloadHash: EMPTY,
        headers: { host: 'examplebucket.s3.amazonaws.com', range: 'bytes=0-9', 'x-amz-content-sha256': EMPTY, 'x-amz-date': common.amzDate },
      }),
    ).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    )
  })
  it('matches the published list objects example, which has a query', () => {
    expect(
      signV4({
        ...common,
        method: 'GET',
        path: '/',
        query: { 'max-keys': '2', prefix: 'J' },
        payloadHash: EMPTY,
        headers: { host: 'examplebucket.s3.amazonaws.com', 'x-amz-content-sha256': EMPTY, 'x-amz-date': common.amzDate },
      }),
    ).toContain('Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7')
  })
  it('matches the published PUT object example, which has a body and an encoded key', () => {
    const payloadHash = createHash('sha256').update('Welcome to Amazon S3.').digest('hex')
    expect(
      signV4({
        ...common,
        method: 'PUT',
        path: '/test$file.text',
        query: {},
        payloadHash,
        headers: {
          host: 'examplebucket.s3.amazonaws.com',
          date: 'Fri, 24 May 2013 00:00:00 GMT',
          'x-amz-content-sha256': payloadHash,
          'x-amz-date': common.amzDate,
          'x-amz-storage-class': 'REDUCED_REDUNDANCY',
        },
      }),
    ).toContain('Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd')
  })
  it('encodes keys the way S3 expects', () => {
    expect(encodeS3("a b/c+d(e)'f*.é", true)).toBe('a%20b/c%2Bd%28e%29%27f%2A.%C3%A9')
    expect(encodeS3('a/b', false)).toBe('a%2Fb')
  })
})

/** A small in-memory S3: path-style, PUT/GET/DELETE object and ListObjectsV2 with paging. It refuses unsigned requests. */
function fakeS3(pageSize = 1000): { server: Server; objects: Map<string, Buffer>; failNext: { status: number; times: number } } {
  const objects = new Map<string, Buffer>()
  const failNext = { status: 0, times: 0 }
  const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x')
      const auth = String(req.headers.authorization ?? '')
      if (!auth.startsWith(`AWS4-HMAC-SHA256 Credential=${KEY}/`) || !req.headers['x-amz-date']) {
        res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>')
        return
      }
      if (failNext.times > 0) {
        failNext.times--
        res.writeHead(failNext.status).end('<Error><Code>SlowDown</Code></Error>')
        return
      }
      const [, bucket, ...rest] = decodeURIComponent(url.pathname).split('/')
      const key = rest.join('/')
      if (bucket !== 'bucket') {
        res.writeHead(404).end('<Error><Code>NoSuchBucket</Code></Error>')
        return
      }
      if (req.method === 'PUT') {
        const body = Buffer.concat(chunks)
        if (createHash('sha256').update(body).digest('hex') !== req.headers['x-amz-content-sha256']) {
          res.writeHead(400).end('<Error><Code>XAmzContentSHA256Mismatch</Code></Error>')
          return
        }
        objects.set(key, body)
        res.writeHead(200, { ETag: `"${createHash('md5').update(body).digest('hex')}"` }).end()
      } else if (req.method === 'DELETE') {
        objects.delete(key)
        res.writeHead(204).end()
      } else if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
        const prefix = url.searchParams.get('prefix') ?? ''
        const all = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort()
        const from = Number(url.searchParams.get('continuation-token') ?? 0)
        const page = all.slice(from, from + pageSize)
        const more = from + pageSize < all.length
        res.writeHead(200, { 'Content-Type': 'application/xml' }).end(
          `<ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + pageSize}</NextContinuationToken>` : ''}${page
            .map((k) => `<Contents><Key>${xml(k)}</Key><ETag>&quot;${createHash('md5').update(objects.get(k)!).digest('hex')}&quot;</ETag><Size>${objects.get(k)!.length}</Size></Contents>`)
            .join('')}</ListBucketResult>`,
        )
      } else if (req.method === 'GET') {
        const body = objects.get(key)
        if (!body) res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>')
        else res.writeHead(200, { 'Content-Length': body.length }).end(body)
      } else res.writeHead(405).end()
    })
  })
  return { server, objects, failNext }
}

describe('object storage and file sync', () => {
  const s3 = fakeS3(3)
  let store: BlobStore
  let dir: string
  beforeAll(async () => {
    await new Promise<void>((r) => s3.server.listen(0, '127.0.0.1', r))
    const port = (s3.server.address() as AddressInfo).port
    store = s3Store({ bucket: 'bucket', region: 'us-east-1', accessKeyId: KEY, secretAccessKey: SECRET, endpoint: `http://127.0.0.1:${port}`, prefix: 'ho/' })
    dir = await mkdtemp(join(tmpdir(), 'heyoffice-blob-'))
  })
  afterAll(async () => {
    await new Promise((r) => s3.server.close(r))
    await rm(dir, { recursive: true, force: true })
  })

  it('stores, lists across pages, reads back and deletes, with awkward names', async () => {
    const names = ['a.txt', 'images/blue door (2).jpg', 'docs/été & <co>.md', 'videos/clip+1.mp4', 'x/y/z.bin']
    const src = join(dir, 'src')
    await mkdir(src, { recursive: true })
    for (const [i, n] of names.entries()) {
      const f = join(src, `f${i}`)
      await writeFile(f, `content of ${n}`)
      expect(await store.put(`c1/${n}`, f)).toMatch(/^[0-9a-f]{32}$/)
    }
    expect(s3.objects.has('ho/c1/images/blue door (2).jpg')).toBe(true)
    const listed = await store.list('c1/')
    expect(listed.map((o) => o.key).sort()).toEqual(names.map((n) => `c1/${n}`).sort())
    expect(listed.find((o) => o.key === 'c1/a.txt')!.size).toBe('content of a.txt'.length)
    const back = join(dir, 'back', 'deep', 'file.md')
    await store.get('c1/docs/été & <co>.md', back)
    expect(await readFile(back, 'utf8')).toBe('content of docs/été & <co>.md')
    await store.remove('c1/a.txt')
    await store.remove('c1/a.txt') // already gone
    expect((await store.list('c1/')).length).toBe(4)
    expect(await store.list('nothing/')).toEqual([])
  })

  it('retries a busy service and reports a real refusal', async () => {
    const f = join(dir, 'retry.txt')
    await writeFile(f, 'x')
    s3.failNext.status = 503
    s3.failNext.times = 2
    await store.put('c2/retry.txt', f)
    expect(s3.objects.has('ho/c2/retry.txt')).toBe(true)
    await expect(store.get('c2/missing.txt', join(dir, 'never'))).rejects.toThrow(/NoSuchKey/)
    await expect(stat(join(dir, 'never'))).rejects.toThrow()
    const bad = s3Store({ bucket: 'bucket', region: 'us-east-1', accessKeyId: 'WRONG', secretAccessKey: 'x', endpoint: `http://127.0.0.1:${(s3.server.address() as AddressInfo).port}` })
    await expect(bad.list('')).rejects.toBeInstanceOf(BlobError)
  })

  it('carries a chat between two servers', async () => {
    // two machines, each with its own working copy of the same chat
    const a = { root: join(dir, 'A', 'files'), manifest: join(dir, 'A', '.synced.json') }
    const b = { root: join(dir, 'B', 'files'), manifest: join(dir, 'B', '.synced.json') }
    await mkdir(join(a.root, 'images'), { recursive: true })
    await mkdir(b.root, { recursive: true })
    const sync = (m: typeof a): ReturnType<typeof reconcile> => reconcile(store, 'chat/files/', m.root, m.manifest)

    await writeFile(join(a.root, 'report.docx'), 'v1')
    await writeFile(join(a.root, 'images', 'logo.png'), 'png')
    await writeFile(join(a.root, 'images', '.index.json'), '[1]') // the tools' own records travel too
    await mkdir(join(a.root, '.previews'))
    await writeFile(join(a.root, '.previews', 'cache.png'), 'cache') // rebuilt on demand: stays local
    await writeFile(join(a.root, 'half.part'), 'still downloading')
    expect(await sync(a)).toEqual({ uploaded: 3, downloaded: 0, removedRemote: 0, removedLocal: 0 })
    expect(await sync(a)).toEqual({ uploaded: 0, downloaded: 0, removedRemote: 0, removedLocal: 0 })

    // the other server picks the chat up
    expect(await sync(b)).toMatchObject({ downloaded: 3, uploaded: 0 })
    expect(await readFile(join(b.root, 'images', '.index.json'), 'utf8')).toBe('[1]')
    await expect(stat(join(b.root, '.previews'))).rejects.toThrow()

    // it edits one file, adds one and deletes one
    await writeFile(join(b.root, 'report.docx'), 'v2 from B')
    await writeFile(join(b.root, 'new.xlsx'), 'sheet')
    await rm(join(b.root, 'images', 'logo.png'))
    expect(await sync(b)).toEqual({ uploaded: 2, downloaded: 0, removedRemote: 1, removedLocal: 0 })

    // and the first server catches up
    expect(await sync(a)).toEqual({ uploaded: 0, downloaded: 2, removedRemote: 0, removedLocal: 1 })
    expect(await readFile(join(a.root, 'report.docx'), 'utf8')).toBe('v2 from B')
    expect(await readFile(join(a.root, 'new.xlsx'), 'utf8')).toBe('sheet')
    await expect(stat(join(a.root, 'images', 'logo.png'))).rejects.toThrow()
    expect(await readFile(join(a.root, '.previews', 'cache.png'), 'utf8')).toBe('cache')
  })

  it('keeps the local copy when both sides changed, and a same-size edit is still noticed', async () => {
    const a = { root: join(dir, 'C', 'files'), manifest: join(dir, 'C', '.synced.json') }
    const b = { root: join(dir, 'D', 'files'), manifest: join(dir, 'D', '.synced.json') }
    await mkdir(a.root, { recursive: true })
    await mkdir(b.root, { recursive: true })
    const sync = (m: typeof a): ReturnType<typeof reconcile> => reconcile(store, 'chat2/files/', m.root, m.manifest)
    await writeFile(join(a.root, 'f.txt'), 'aaaa')
    await sync(a)
    await sync(b)
    await writeFile(join(b.root, 'f.txt'), 'bbbb') // same size
    await utimes(join(b.root, 'f.txt'), new Date(), new Date(Date.now() + 5000))
    expect(await sync(b)).toMatchObject({ uploaded: 1 })
    await writeFile(join(a.root, 'f.txt'), 'AAAA mine')
    expect(await sync(a)).toMatchObject({ uploaded: 1, downloaded: 0 })
    expect(await readFile(join(a.root, 'f.txt'), 'utf8')).toBe('AAAA mine')
  })

  it('never empties a folder because the bucket came back empty', async () => {
    const a = { root: join(dir, 'E', 'files'), manifest: join(dir, 'E', '.synced.json') }
    await mkdir(a.root, { recursive: true })
    await writeFile(join(a.root, 'keep.txt'), 'precious')
    await reconcile(store, 'chat3/files/', a.root, a.manifest)
    for (const k of [...s3.objects.keys()]) if (k.startsWith('ho/chat3/')) s3.objects.delete(k)
    expect(await reconcile(store, 'chat3/files/', a.root, a.manifest)).toMatchObject({ uploaded: 1, removedLocal: 0 })
    expect(await readFile(join(a.root, 'keep.txt'), 'utf8')).toBe('precious')
  })

  it('ignores an object whose name would land outside the folder', async () => {
    const a = { root: join(dir, 'F', 'files'), manifest: join(dir, 'F', '.synced.json') }
    await mkdir(a.root, { recursive: true })
    s3.objects.set('ho/chat4/files/../../escape.txt', Buffer.from('bad'))
    s3.objects.set('ho/chat4/files/ok.txt', Buffer.from('fine'))
    expect(await reconcile(store, 'chat4/files/', a.root, a.manifest)).toMatchObject({ downloaded: 1 })
    await expect(stat(join(dir, 'escape.txt'))).rejects.toThrow()
    await expect(stat(join(dir, 'F', 'escape.txt'))).rejects.toThrow()
  })

  it('moves a few hundred files in reasonable time', async () => {
    const a = { root: join(dir, 'G', 'files'), manifest: join(dir, 'G', '.synced.json') }
    await mkdir(a.root, { recursive: true })
    await Promise.all(Array.from({ length: 300 }, (_, i) => writeFile(join(a.root, `f${i}.txt`), 'x'.repeat(2000))))
    const t = Date.now()
    expect(await reconcile(store, 'chat5/files/', a.root, a.manifest)).toMatchObject({ uploaded: 300 })
    expect(Date.now() - t).toBeLessThan(15_000)
    const again = Date.now()
    expect(await reconcile(store, 'chat5/files/', a.root, a.manifest)).toMatchObject({ uploaded: 0, downloaded: 0 })
    expect(Date.now() - again).toBeLessThan(3000)
  })
})
