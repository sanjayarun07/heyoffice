import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { basename, extname, join, normalize, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import {
  HOST,
  MAX_UPLOAD_BYTES,
  PORT,
  PROJECT_ROOT,
  gatewayKey,
} from './config'
import {
  PUBLIC_URL,
  currentUser,
  googleCallback,
  googleEnabled,
  googleStart,
  legacyOwnerId,
  requireUser,
  signIn,
  signOut,
  signUp,
  signupState,
  toPublic,
} from './auth'
import { SERVERS, callGenOffice, closeAll, closeConversation } from './mcp'
import { defaultModel, findModel, getModels } from './models'
import { getPreview, previewImagePath } from './preview'
import { db } from './db'
import { removeRemoteFiles, syncFiles } from './filesync'
import { handOver, isRunning, startRecovery, startRun, stopRun, subscribe } from './runs'
import {
  HttpError,
  createConversation,
  deleteConversation,
  extOf,
  filesDir,
  getOwned,
  listConversations,
  resolveInFiles,
  runningElsewhere,
  safeUploadName,
  saveConversation,
  scanFiles,
} from './store'
import type { FileRef, Conversation } from './types'

const MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  json: 'application/json',
  ico: 'image/x-icon',
  woff2: 'font/woff2',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  md: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
}

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/
/** Host names this server answers to besides localhost: the public URL's, and any listed in HEYOFFICE_ALLOWED_HOSTS. */
const EXTRA_HOSTS = new Set(
  [PUBLIC_URL ? new URL(PUBLIC_URL).host : '', ...(process.env.HEYOFFICE_ALLOWED_HOSTS ?? '').split(',')]
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
)
const hostAllowed = (host: string): boolean => LOCAL_HOST.test(host) || EXTRA_HOSTS.has(host.toLowerCase())

function originOf(req: IncomingMessage): string {
  return PUBLIC_URL ?? `http://${req.headers.host}`
}

function clientIp(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown'
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  })
  res.end(text)
}

async function readJson<T>(req: IncomingMessage): Promise<T> {
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? ''))
    throw new HttpError(415, 'Expected application/json')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > 2 * 1024 * 1024) throw new HttpError(413, 'Request too large')
    chunks.push(chunk)
  }
  let body: unknown
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  } catch {
    throw new HttpError(400, 'Invalid JSON')
  }
  // every route reads named fields, so anything but an object (null, a list, a bare value) is a bad request
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    throw new HttpError(400, 'Expected a JSON object')
  return body as T
}

/** A list of strings from a request field; anything else counts as none. */
function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

async function validModel(model: unknown): Promise<string | undefined> {
  return (await findModel(model))?.id
}

function validTools(tools: unknown): string[] | undefined {
  if (!Array.isArray(tools)) return undefined
  return SERVERS.map((s) => s.id).filter((id) => tools.includes(id))
}

async function freeName(dir: string, name: string): Promise<string> {
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length)
  for (let i = 0; i < 1000; i++) {
    const candidate = i === 0 ? name : `${stem}-${i}${ext}`
    if (!existsSync(join(dir, candidate))) return candidate
  }
  throw new HttpError(409, 'Too many files with this name')
}

/** `bytes=a-b`, `bytes=a-` or `bytes=-n` against a file of `size` bytes; undefined when it cannot be met. */
function parseRange(header: string, size: number): { start: number; end: number } | undefined {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m || (!m[1] && !m[2]) || size === 0) return undefined
  let start: number
  let end: number
  if (!m[1]) {
    const tail = Number(m[2])
    if (tail === 0) return undefined
    start = Math.max(0, size - tail)
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
  }
  return start <= end && start < size ? { start, end } : undefined
}

/** A player that seeks drops the request it no longer needs; that is not an error. */
function ignoreClosed(err: NodeJS.ErrnoException): void {
  if (err.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw err
}

async function sendFile(
  res: ServerResponse,
  path: string,
  opts: { download?: string; cache?: string; range?: string } = {},
): Promise<void> {
  const info = await stat(path).catch(() => undefined)
  if (!info?.isFile()) throw new HttpError(404, 'File not found')
  const headers: Record<string, string | number> = {
    'Content-Type': MIME[extOf(path)] ?? 'application/octet-stream',
    'Content-Length': info.size,
    'Cache-Control': opts.cache ?? 'no-store',
    'X-Content-Type-Options': 'nosniff',
    // players ask for parts of a video to start quickly and to seek
    'Accept-Ranges': 'bytes',
  }
  if (opts.download)
    headers['Content-Disposition'] =
      `attachment; filename*=UTF-8''${encodeURIComponent(opts.download)}`
  if (opts.range) {
    const range = parseRange(opts.range, info.size)
    if (!range) {
      res.writeHead(416, { 'Content-Range': `bytes */${info.size}` })
      res.end()
      return
    }
    headers['Content-Length'] = range.end - range.start + 1
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${info.size}`
    res.writeHead(206, headers)
    await pipeline(createReadStream(path, range), res).catch(ignoreClosed)
    return
  }
  res.writeHead(200, headers)
  await pipeline(createReadStream(path), res).catch(ignoreClosed)
}

async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const method = req.method ?? 'GET'
  const parts = url.pathname.split('/').filter(Boolean) // ['api', ...]

  if (parts[1] === 'auth') {
    const what = parts.slice(2).join('/')
    if (what === 'state' && method === 'GET') {
      const user = await currentUser(req)
      return send(res, 200, {
        user: user ? toPublic(user) : null,
        signup: await signupState(),
        google: googleEnabled,
      })
    }
    if (what === 'signup' && method === 'POST')
      return send(res, 201, { user: await signUp(res, await readJson(req)) })
    if (what === 'signin' && method === 'POST')
      return send(res, 200, { user: await signIn(res, await readJson(req), clientIp(req)) })
    if (what === 'signout' && method === 'POST') {
      await signOut(req, res)
      return send(res, 200, { ok: true })
    }
    if (what === 'google/start' && method === 'GET') {
      res.writeHead(302, { Location: googleStart(res, originOf(req)), 'Cache-Control': 'no-store' })
      res.end()
      return
    }
    if (what === 'google/callback' && method === 'GET') {
      // a browser navigation, not a fetch: the outcome is a redirect back into the app
      let target = '/'
      try {
        await googleCallback(req, res, url.searchParams)
      } catch (err) {
        const message = err instanceof HttpError ? err.message : 'Google sign-in failed'
        if (!(err instanceof HttpError)) console.error(err)
        target = `/?auth_error=${encodeURIComponent(message)}`
      }
      res.writeHead(302, { Location: target, 'Cache-Control': 'no-store' })
      res.end()
      return
    }
    throw new HttpError(404, 'Not found')
  }

  // everything below belongs to a signed-in account
  const user = await requireUser(req)
  const legacy = (await legacyOwnerId()) === user.id
  const owned = async (conversationId: string): Promise<Conversation> => {
    const conv = await getOwned(conversationId, user.id, legacy)
    // with object storage, make sure this machine's copy of the chat's files is current (checked at most once a minute)
    await syncFiles(conversationId, { quiet: true, stamp: conv.updatedAt, busyElsewhere: runningElsewhere(conversationId) })
    return conv
  }

  if (parts[1] === 'config' && method === 'GET') {
    const { models, live } = await getModels()
    return send(res, 200, {
      models,
      modelsLive: live,
      defaultModel: await defaultModel(),
      servers: SERVERS.map(({ id, label, description }) => ({ id, label, description })),
      keyPresent: !!gatewayKey(),
    })
  }

  if (parts[1] !== 'conversations') throw new HttpError(404, 'Not found')

  if (parts.length === 2) {
    if (method === 'GET')
      return send(res, 200, { conversations: await listConversations(user.id, legacy) })
    if (method === 'POST') {
      const body = await readJson<{ model?: string; tools?: string[] }>(req)
      const conv = await createConversation(
        user.id,
        (await validModel(body.model)) ?? (await defaultModel()),
        validTools(body.tools) ?? SERVERS.map((s) => s.id),
      )
      return send(res, 201, { conversation: publicView(conv), running: false, files: [] })
    }
    throw new HttpError(405, 'Method not allowed')
  }

  const id = parts[2]!
  const action = parts[3]
  // one check for every route below: files, previews, stop and open included
  await owned(id)

  if (!action) {
    if (method === 'GET') {
      const conv = await owned(id)
      const files = [...(await scanFiles(id))].map(([path, s]) => ({ path, ...s }))
      return send(res, 200, { conversation: publicView(conv), running: isRunning(id) || runningElsewhere(id) || !!conv.turn, files })
    }
    if (method === 'PATCH') {
      const body = await readJson<{ title?: string; model?: string; tools?: string[] }>(req)
      const conv = await owned(id)
      if (typeof body.title === 'string' && body.title.trim())
        conv.title = body.title.trim().slice(0, 120)
      const model = await validModel(body.model)
      if (model) conv.model = model
      const tools = validTools(body.tools)
      if (tools) conv.tools = tools
      await saveConversation(conv)
      return send(res, 200, { ok: true })
    }
    if (method === 'DELETE') {
      await owned(id)
      await stopRun(id)
      await closeConversation(id)
      await removeRemoteFiles(id).catch((err: Error) => console.error(`[files ${id}] remote delete failed: ${err.message}`))
      await deleteConversation(id)
      return send(res, 200, { ok: true })
    }
    throw new HttpError(405, 'Method not allowed')
  }

  if (action === 'messages' && method === 'POST') {
    const body = await readJson<{
      text?: string
      attachments?: string[]
      tagged?: string[]
      model?: string
      tools?: string[]
    }>(req)
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (!text) throw new HttpError(400, 'Message is empty')
    if (text.length > 200_000) throw new HttpError(413, 'Message is too long')
    const conv = await owned(id)
    if (isRunning(id) || conv.turn) throw new HttpError(409, 'This conversation is still working on the last message')
    const model = await validModel(body.model)
    if (model) conv.model = model
    const tools = validTools(body.tools)
    if (tools) conv.tools = tools
    const attachments: FileRef[] = []
    for (const rel of stringList(body.attachments).slice(0, 20)) {
      const info = await stat(resolveInFiles(id, rel)).catch(() => undefined)
      if (info?.isFile())
        attachments.push({ path: rel, size: info.size, mtime: info.mtimeMs, change: 'uploaded' })
    }
    const tagged: FileRef[] = []
    for (const rel of [...new Set(stringList(body.tagged))].slice(0, 8)) {
      const info = await stat(resolveInFiles(id, rel)).catch(() => undefined)
      if (info?.isFile()) tagged.push({ path: rel, size: info.size, mtime: info.mtimeMs, change: 'uploaded' })
    }
    const started = await startRun(conv, text, attachments, tagged)
    return send(res, 202, {
      userMessage: started.userMessage,
      assistant: started.assistant,
      title: conv.title,
    })
  }

  if (action === 'events' && method === 'GET') {
    await owned(id)
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    const write = (event: unknown): void => {
      res.write(`data: ${JSON.stringify(event)}\n\n`)
    }
    const unsubscribe = subscribe(id, (event) => {
      write(event)
      if (event.type === 'done') res.end()
    })
    if (!unsubscribe) {
      // the turn finished before this tab attached: tell it to reload the stored result
      write({ type: 'done', stopped: false, idle: true })
      res.end()
      return
    }
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000)
    req.on('close', () => {
      clearInterval(ping)
      unsubscribe()
    })
    return
  }

  if (action === 'stop' && method === 'POST') {
    return send(res, 200, { stopped: await stopRun(id) })
  }

  if (action === 'upload' && method === 'POST') {
    await owned(id)
    const declared = Number(req.headers['content-length'] ?? 0)
    if (declared > MAX_UPLOAD_BYTES) throw new HttpError(413, 'File is larger than 50 MB')
    const dir = filesDir(id)
    await mkdir(dir, { recursive: true })
    const name = await freeName(dir, safeUploadName(url.searchParams.get('name') ?? 'upload'))
    const tmp = join(dir, `.upload-${process.pid}-${Date.now()}`)
    let size = 0
    try {
      await pipeline(
        req,
        async function* (source: AsyncIterable<Buffer>) {
          for await (const chunk of source) {
            size += chunk.length
            if (size > MAX_UPLOAD_BYTES) throw new HttpError(413, 'File is larger than 50 MB')
            yield chunk
          }
        },
        createWriteStream(tmp),
      )
      await rename(tmp, join(dir, name))
    } catch (err) {
      await rm(tmp, { force: true })
      throw err
    }
    const info = await stat(join(dir, name))
    void syncFiles(id, { force: true, quiet: true })
    const file: FileRef = { path: name, size: info.size, mtime: info.mtimeMs, change: 'uploaded' }
    return send(res, 201, { file })
  }

  if (action === 'file' && method === 'GET') {
    const rel = url.searchParams.get('path') ?? ''
    const abs = resolveInFiles(id, rel)
    // always an attachment: a generated .html is never run in this app's origin
    // the address carries the file's version, so a copy can be kept; without one it is fetched fresh
    return sendFile(res, abs, {
      download: basename(rel),
      range: req.headers.range,
      cache: url.searchParams.has('v') ? 'private, max-age=86400' : undefined,
    })
  }

  if (action === 'preview' && method === 'GET') {
    return send(res, 200, await getPreview(id, url.searchParams.get('path') ?? ''))
  }

  if (action === 'preview-image' && method === 'GET') {
    const path = previewImagePath(
      id,
      url.searchParams.get('key') ?? '',
      url.searchParams.get('name') ?? '',
    )
    // the key changes with the file, so a rendered page never goes stale
    return sendFile(res, path, { cache: 'private, max-age=31536000, immutable' })
  }

  if (action === 'open' && method === 'POST') {
    const body = await readJson<{ path?: string }>(req)
    const abs = resolveInFiles(id, typeof body.path === 'string' ? body.path : '')
    const result = await callGenOffice(id, 'open', { file: abs })
    if (result.isError) throw new HttpError(502, `The desktop editor could not open the file: ${result.text.slice(0, 300)}`)
    return send(res, 200, { ok: true })
  }

  throw new HttpError(404, 'Not found')
}

function publicView(conv: Awaited<ReturnType<typeof getOwned>>): unknown {
  const { llm: _llm, userId: _userId, ...rest } = conv
  return rest
}

const DIST = join(PROJECT_ROOT, 'dist')

async function handleStatic(res: ServerResponse, url: URL): Promise<void> {
  let decoded: string
  try {
    decoded = decodeURIComponent(url.pathname)
  } catch {
    throw new HttpError(400, 'Bad address')
  }
  const rel = normalize(decoded).replace(/^[/\\]+/, '')
  let path = join(DIST, rel)
  if (!path.startsWith(DIST + sep) || !existsSync(path) || !(await stat(path)).isFile())
    path = join(DIST, 'index.html')
  if (!existsSync(path)) throw new HttpError(404, 'The web app is not built. Run `npm run dev`, or `npm run build` first.')
  const hashed = path.includes(`${sep}assets${sep}`)
  await sendFile(res, path, { cache: hashed ? 'public, max-age=31536000, immutable' : 'no-cache' })
}

const server = createServer((req, res) => {
  void (async () => {
    try {
      // this server reads and writes files for whoever reaches it, so it answers only to this machine's own pages
      if (!hostAllowed(req.headers.host ?? '')) throw new HttpError(403, 'Forbidden host')
      const origin = req.headers.origin
      if (origin && !hostAllowed(origin.replace(/^https?:\/\//, '')))
        throw new HttpError(403, 'Forbidden origin')
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`)
      if (url.pathname.startsWith('/api/')) await handleApi(req, res, url)
      else if (req.method === 'GET') await handleStatic(res, url)
      else throw new HttpError(405, 'Method not allowed')
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500
      if (status === 500) console.error(err)
      if (res.headersSent) res.destroy()
      else send(res, status, { error: err instanceof HttpError ? err.message : 'Internal error' })
    }
  })()
})

// a database that cannot be reached stops the server here, not on the first request
const backend = await db().catch((err: Error) => {
  console.error(`Cannot reach the database: ${err.message}`)
  process.exit(1)
})

server.listen(PORT, HOST, () => {
  console.log(`heyoffice server on http://${HOST}:${PORT} (state: ${backend.kind === 'postgres' ? 'Postgres' : 'data folder'})`)
  startRecovery()
  if (!gatewayKey()) console.warn('No gateway key found: chats will fail until HEYCHAT_GATEWAY_KEY is set.')
})

async function shutdown(): Promise<void> {
  server.close()
  // turns in progress are left for the next start, or another server, to continue
  await handOver()
  await closeAll()
  await backend.close().catch(() => undefined)
  process.exit(0)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
