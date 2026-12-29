import { createHash, createHmac } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { request } from 'undici'
import { setting } from './config'

/**
 * Object storage for the files of a chat, over the S3 API, which AWS S3,
 * Cloudflare R2, Google Cloud Storage (interoperability mode), MinIO and
 * others speak. Requests are signed here (Signature Version 4), so no cloud
 * SDK is needed.
 */

export interface BlobInfo {
  key: string
  size: number
  etag: string
}

export interface BlobStore {
  /** uploads the file and returns the object's etag */
  put(key: string, file: string): Promise<string>
  /** downloads the object to the file, replacing it only once the download is complete */
  get(key: string, file: string): Promise<void>
  remove(key: string): Promise<void>
  list(prefix: string): Promise<BlobInfo[]>
  /** A web address anyone can read the object from for `seconds`, with no account: for handing one file to an outside service. */
  link(key: string, seconds: number): string
}

export interface S3Config {
  bucket: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  /** e.g. https://<account>.r2.cloudflarestorage.com or http://127.0.0.1:9000; absent for AWS S3 itself */
  endpoint?: string
  /** put before every key, e.g. "heyoffice/" */
  prefix?: string
}

const EMPTY_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')
const hmac = (key: string | Buffer, data: string): Buffer => createHmac('sha256', key).update(data).digest()

/** RFC 3986 encoding as S3 wants it: everything but unreserved characters, and "/" kept in paths. */
export function encodeS3(text: string, keepSlash: boolean): string {
  const out = encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return keepSlash ? out.replace(/%2F/g, '/') : out
}

/** The Authorization header for one request. `headers` must hold every header to sign, host included. */
export function signV4(input: {
  method: string
  path: string
  query: Record<string, string>
  headers: Record<string, string>
  payloadHash: string
  accessKeyId: string
  secretAccessKey: string
  region: string
  /** e.g. 20130524T000000Z */
  amzDate: string
}): string {
  const names = Object.keys(input.headers)
    .map((n) => n.toLowerCase())
    .sort()
  const lower = Object.fromEntries(Object.entries(input.headers).map(([k, v]) => [k.toLowerCase(), v]))
  const canonicalHeaders = names.map((n) => `${n}:${lower[n]!.trim().replace(/\s+/g, ' ')}\n`).join('')
  const signedHeaders = names.join(';')
  const canonicalQuery = Object.keys(input.query)
    .sort()
    .map((k) => `${encodeS3(k, false)}=${encodeS3(input.query[k]!, false)}`)
    .join('&')
  const canonical = [input.method, encodeS3(input.path, true), canonicalQuery, canonicalHeaders, signedHeaders, input.payloadHash].join('\n')
  const day = input.amzDate.slice(0, 8)
  const scope = `${day}/${input.region}/s3/aws4_request`
  const toSign = ['AWS4-HMAC-SHA256', input.amzDate, scope, sha256(canonical)].join('\n')
  const key = hmac(hmac(hmac(hmac(`AWS4${input.secretAccessKey}`, day), input.region), 's3'), 'aws4_request')
  const signature = createHmac('sha256', key).update(toSign).digest('hex')
  return `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope},SignedHeaders=${signedHeaders},Signature=${signature}`
}

/** A presigned GET address: the signature travels in the query, so whoever holds the address can read the object until it expires. */
export function presignV4(input: {
  origin: string
  host: string
  path: string
  accessKeyId: string
  secretAccessKey: string
  region: string
  amzDate: string
  seconds: number
}): string {
  const day = input.amzDate.slice(0, 8)
  const scope = `${day}/${input.region}/s3/aws4_request`
  const query: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${input.accessKeyId}/${scope}`,
    'X-Amz-Date': input.amzDate,
    'X-Amz-Expires': String(Math.round(input.seconds)),
    'X-Amz-SignedHeaders': 'host',
  }
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((k) => `${encodeS3(k, false)}=${encodeS3(query[k]!, false)}`)
    .join('&')
  const canonical = ['GET', encodeS3(input.path, true), canonicalQuery, `host:${input.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n')
  const toSign = ['AWS4-HMAC-SHA256', input.amzDate, scope, sha256(canonical)].join('\n')
  const key = hmac(hmac(hmac(hmac(`AWS4${input.secretAccessKey}`, day), input.region), 's3'), 'aws4_request')
  const signature = createHmac('sha256', key).update(toSign).digest('hex')
  return `${input.origin}${encodeS3(input.path, true)}?${canonicalQuery}&X-Amz-Signature=${signature}`
}

async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(file), hash)
  return hash.digest('hex')
}

const unescapeXml = (s: string): string =>
  s.replace(/&(lt|gt|quot|apos|amp|#x?[0-9a-fA-F]+);/g, (_m, e: string) =>
    e === 'lt' ? '<' : e === 'gt' ? '>' : e === 'quot' ? '"' : e === 'apos' ? "'" : e === 'amp' ? '&'
      : String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)),
  )

export class BlobError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

export function s3Store(config: S3Config): BlobStore {
  const base = new URL(config.endpoint ?? `https://${config.bucket}.s3.${config.region}.amazonaws.com`)
  // a custom endpoint is addressed as endpoint/bucket/key, which every S3-compatible service accepts
  const root = config.endpoint ? `${base.pathname.replace(/\/+$/, '')}/${config.bucket}` : ''
  const prefix = config.prefix ?? ''

  async function send(
    method: string,
    key: string,
    query: Record<string, string>,
    body?: { file: string; size: number; hash: string },
  ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Readable }> {
    const path = `${root}/${key}`
    const search = Object.keys(query)
      .sort()
      .map((k) => `${encodeS3(k, false)}=${encodeS3(query[k]!, false)}`)
      .join('&')
    const url = `${base.origin}${encodeS3(path, true)}${search ? `?${search}` : ''}`
    for (let attempt = 0; ; attempt++) {
      const amzDate = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '')
      const payloadHash = body?.hash ?? EMPTY_HASH
      const headers: Record<string, string> = { host: base.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate }
      const authorization = signV4({ method, path, query, headers, payloadHash, amzDate, ...config })
      try {
        const res = await request(url, {
          method: method as 'GET',
          headers: { ...headers, authorization, ...(body ? { 'content-length': String(body.size) } : {}) },
          body: body ? createReadStream(body.file) : undefined,
          headersTimeout: 60_000,
          bodyTimeout: 120_000,
        })
        if (res.statusCode >= 500 && attempt < 2) {
          await res.body.dump()
          await new Promise((r) => setTimeout(r, 400 * 2 ** attempt))
          continue
        }
        return { status: res.statusCode, headers: res.headers, body: res.body }
      } catch (err) {
        if (attempt >= 2) throw new BlobError(0, `Object storage could not be reached: ${(err as Error).message}`)
        await new Promise((r) => setTimeout(r, 400 * 2 ** attempt))
      }
    }
  }

  async function fail(what: string, res: { status: number; body: Readable }): Promise<never> {
    const text = await (res.body as Readable & { text(): Promise<string> }).text().catch(() => '')
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1]
    throw new BlobError(res.status, `Object storage refused to ${what} (HTTP ${res.status}${code ? `, ${code}` : ''})`)
  }

  return {
    async put(key, file) {
      const [info, hash] = await Promise.all([stat(file), hashFile(file)])
      const res = await send('PUT', prefix + key, {}, { file, size: info.size, hash })
      if (res.status !== 200) return fail(`store ${key}`, res)
      await (res.body as Readable & { dump(): Promise<void> }).dump()
      return String(res.headers.etag ?? '').replace(/"/g, '')
    },
    async get(key, file) {
      const res = await send('GET', prefix + key, {})
      if (res.status !== 200) return fail(`read ${key}`, res)
      await mkdir(dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.${Date.now()}.part`
      try {
        await pipeline(res.body, createWriteStream(tmp))
        await rename(tmp, file)
      } catch (err) {
        await rm(tmp, { force: true })
        throw err
      }
    },
    async remove(key) {
      const res = await send('DELETE', prefix + key, {})
      // deleting what is already gone is fine
      if (res.status !== 204 && res.status !== 200 && res.status !== 404) return fail(`delete ${key}`, res)
      await (res.body as Readable & { dump(): Promise<void> }).dump()
    },
    link(key, seconds) {
      return presignV4({
        origin: base.origin,
        host: base.host,
        path: `${root}/${prefix}${key}`,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        region: config.region,
        amzDate: new Date().toISOString().replace(/[-:]|\.\d{3}/g, ''),
        seconds,
      })
    },
    async list(under) {
      const out: BlobInfo[] = []
      let token: string | undefined
      do {
        const res = await send('GET', '', {
          'list-type': '2',
          prefix: prefix + under,
          ...(token ? { 'continuation-token': token } : {}),
        })
        if (res.status !== 200) return fail(`list ${under}`, res)
        const xml = await (res.body as Readable & { text(): Promise<string> }).text()
        for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const key = unescapeXml(/<Key>([\s\S]*?)<\/Key>/.exec(m[1]!)?.[1] ?? '')
          if (!key.startsWith(prefix)) continue
          out.push({
            key: key.slice(prefix.length),
            size: Number(/<Size>(\d+)<\/Size>/.exec(m[1]!)?.[1] ?? 0),
            etag: unescapeXml(/<ETag>([\s\S]*?)<\/ETag>/.exec(m[1]!)?.[1] ?? '').replace(/"/g, ''),
          })
        }
        token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
          ? unescapeXml(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] ?? '') || undefined
          : undefined
      } while (token)
      return out
    },
  }
}

let chosen: BlobStore | undefined | null = null

/** The object store for this process, or undefined when none is configured (files then live on local disk only). */
export function blobs(): BlobStore | undefined {
  if (chosen !== null) return chosen
  const bucket = setting('HEYOFFICE_S3_BUCKET')
  const accessKeyId = setting('HEYOFFICE_S3_ACCESS_KEY_ID') ?? setting('AWS_ACCESS_KEY_ID')
  const secretAccessKey = setting('HEYOFFICE_S3_SECRET_ACCESS_KEY') ?? setting('AWS_SECRET_ACCESS_KEY')
  if (!bucket) return (chosen = undefined)
  if (!accessKeyId || !secretAccessKey)
    throw new Error('HEYOFFICE_S3_BUCKET is set but the access key is not: set HEYOFFICE_S3_ACCESS_KEY_ID and HEYOFFICE_S3_SECRET_ACCESS_KEY')
  const rawPrefix = (setting('HEYOFFICE_S3_PREFIX') ?? '').replace(/^\/+|\/+$/g, '')
  return (chosen = s3Store({
    bucket,
    accessKeyId,
    secretAccessKey,
    region: setting('HEYOFFICE_S3_REGION') ?? setting('AWS_REGION') ?? 'us-east-1',
    endpoint: setting('HEYOFFICE_S3_ENDPOINT')?.replace(/\/+$/, ''),
    prefix: rawPrefix ? `${rawPrefix}/` : '',
  }))
}

/** For tests. */
export function useBlobs(store: BlobStore | undefined): void {
  chosen = store
}
