import { AUTO_TOOLS_MODEL } from './agent'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { link, mkdir, rm, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { basename, extname, join, normalize, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import {
  HOST,
  desktopEditorHere,
  isFileRequest,
  MAX_UPLOAD_BYTES,
  GENOFFICE_CLI,
  PORT,
  PROJECT_ROOT,
  gatewayKey,
  setting,
} from './config'
import {
  PUBLIC_URL,
  MAX_API_KEYS,
  bearerKey,
  createApiKey,
  currentUser,
  listApiKeys,
  removeApiKey,
  requireSessionUser,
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
import { MAX_MEMORIES } from './memory'
import { MAX_REFERENCES } from './library'
import { removeRemoteFiles, syncFiles } from './filesync'
import { readBoard, workspaceOf, writeBoard } from './workspace'
import { MAX_WAIT_SECONDS, callDirectTool, directJob, listDirectTools } from './direct'
import { handlePublicMcp } from './public-mcp'
import { isUnfilteredModel, matureAllowed } from './mature'
import { MAX_WEBHOOKS, WEBHOOK_EVENTS, createWebhook, listWebhooks, removeWebhook, testWebhook } from './webhooks'
import { handOver, isRunning, runningCount, startRecovery, startRun, stopRun, subscribe } from './runs'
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
/** the desktop editor is offered only where this server is the person's own computer */
const DESKTOP_EDITOR = desktopEditorHere(HOST, PUBLIC_URL)
const hostAllowed = (host: string): boolean => LOCAL_HOST.test(host) || EXTRA_HOSTS.has(host.toLowerCase())

function originOf(req: IncomingMessage): string {
  return PUBLIC_URL ?? `http://${req.headers.host}`
}

/** set when a reverse proxy (nginx, Caddy, a load balancer) sits in front and adds X-Forwarded-For */
const TRUST_PROXY = /^(1|true|yes)$/i.test(setting('HEYOFFICE_TRUST_PROXY') ?? '')

function clientIp(req: IncomingMessage): string {
  if (TRUST_PROXY) {
    // the last entry is the one our own proxy added; earlier ones are whatever the client sent
    const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').pop()?.trim()
    if (forwarded) return forwarded
  }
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

async function readJson<T>(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<T> {
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? ''))
    throw new HttpError(415, 'Expected application/json')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > maxBytes) throw new HttpError(413, 'Request too large')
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

/** Gives the finished upload its name, or the next free one (name-1.ext, name-2.ext); returns the name used. */
async function placeUnder(dir: string, tmp: string, name: string): Promise<string> {
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length)
  for (let i = 0; i < 1000; i++) {
    const candidate = i === 0 ? name : `${stem}-${i}${ext}`
    try {
      await link(tmp, join(dir, candidate))
      await rm(tmp, { force: true })
      return candidate
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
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
  opts: { download?: string; cache?: string; range?: string; gzipOf?: string } = {},
): Promise<void> {
  const info = await stat(path).catch(() => undefined)
  if (!info?.isFile()) throw new HttpError(404, 'File not found')
  const headers: Record<string, string | number> = {
    'Content-Type': MIME[extOf(opts.gzipOf ?? path)] ?? 'application/octet-stream',
    ...(opts.gzipOf ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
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

/** The address this server reaches itself by, for the MCP endpoint's calls into the API. */
const SELF_URL = `http://${['', '0.0.0.0', '::'].includes(HOST) ? '127.0.0.1' : HOST.includes(':') ? `[${HOST}]` : HOST}:${PORT}`

/** HeyOffice as an MCP server for other apps. Signed with an access key; a browser session is not accepted here. */
async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST', 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'This endpoint answers POST requests only' }, id: null }))
    return
  }
  const key = bearerKey(req)
  if (!key || !(await currentUser(req))) {
    res.writeHead(401, { 'WWW-Authenticate': 'Bearer', 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Send a HeyOffice access key as "Authorization: Bearer <key>". Keys are made on the HeyOffice page under API and MCP.' }, id: null }))
    return
  }
  // room for upload_file: an 8 MB file is about 11 MB once written as base64
  await handlePublicMcp(req, res, await readJson(req, 12 * 1024 * 1024), key, SELF_URL, originOf(req))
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
    const { models: all, live } = await getModels()
    // chat models with their filter removed are offered only to an account that may switch mature content on
    const models = matureAllowed(user.email) ? all : all.filter((m) => !isUnfilteredModel(m.id))
    return send(res, 200, {
      models,
      modelsLive: live,
      defaultModel: await defaultModel(),
      servers: SERVERS.map(({ id, label, description }) => ({ id, label, description })),
      keyPresent: !!gatewayKey(),
      // which model runs tool work when a chat is on Auto; null means Auto itself does
      autoToolsModel: AUTO_TOOLS_MODEL ?? null,
      // whether this account may switch mature content on for a chat
      matureAllowed: matureAllowed(user.email),
      // whether the page shows "Open in editor"
      desktopEditor: DESKTOP_EDITOR,
    })
  }

  // access keys for the API and the MCP endpoint: made, listed and removed from a signed-in browser only
  if (parts[1] === 'keys') {
    const owner = await requireSessionUser(req)
    if (parts.length === 2 && method === 'GET') return send(res, 200, { keys: await listApiKeys(owner), max: MAX_API_KEYS })
    if (parts.length === 2 && method === 'POST') {
      const body = await readJson<{ name?: string }>(req)
      return send(res, 201, await createApiKey(owner, body.name))
    }
    if (parts.length === 3 && method === 'DELETE') {
      await removeApiKey(owner, parts[2]!)
      return send(res, 200, { ok: true })
    }
    throw new HttpError(405, 'Method not allowed')
  }

  // webhooks: where to send a message when work finishes; managed from a signed-in browser, like access keys
  if (parts[1] === 'webhooks') {
    const owner = await requireSessionUser(req)
    if (parts.length === 2 && method === 'GET')
      return send(res, 200, { webhooks: await listWebhooks(owner.id), max: MAX_WEBHOOKS, events: WEBHOOK_EVENTS })
    if (parts.length === 2 && method === 'POST') return send(res, 201, await createWebhook(owner.id, await readJson(req)))
    if (parts.length === 3 && method === 'DELETE') {
      await removeWebhook(owner.id, parts[2]!)
      return send(res, 200, { ok: true })
    }
    if (parts.length === 4 && parts[3] === 'test' && method === 'POST') return send(res, 200, await testWebhook(owner.id, parts[2]!))
    throw new HttpError(405, 'Method not allowed')
  }

  if (parts[1] === 'memory') {
    const store = await db()
    if (parts.length === 2 && method === 'GET')
      return send(res, 200, { memories: await store.listMemories(user.id), max: MAX_MEMORIES })
    if (parts.length === 2 && method === 'DELETE') {
      await store.clearMemories(user.id)
      return send(res, 200, { ok: true })
    }
    if (parts.length === 3 && method === 'DELETE') {
      // already gone counts as done: the person may have two tabs open
      await store.removeMemory(user.id, parts[2]!)
      return send(res, 200, { ok: true })
    }
    throw new HttpError(405, 'Method not allowed')
  }

  if (parts[1] === 'library') {
    const store = await db()
    if (parts.length === 2 && method === 'GET')
      return send(res, 200, { references: await store.listReferences(user.id), max: MAX_REFERENCES })
    if (parts.length === 4 && parts[3] === 'image' && method === 'GET') {
      const image = await store.referenceImage(user.id, parts[2]!)
      if (!image) throw new HttpError(404, 'Not found')
      // a saved picture never changes under its id: replacing one makes a new id
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': image.length, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' })
      res.end(image)
      return
    }
    if (parts.length === 3 && method === 'DELETE') {
      await store.removeReference(user.id, parts[2]!)
      return send(res, 200, { ok: true })
    }
    throw new HttpError(405, 'Method not allowed')
  }

  if (parts[1] !== 'conversations') throw new HttpError(404, 'Not found')

  if (parts.length === 2) {
    if (method === 'GET')
      return send(res, 200, { conversations: await listConversations(user.id, legacy) })
    if (method === 'POST') {
      const body = await readJson<{ model?: string; tools?: string[]; mature?: boolean }>(req)
      const lane = wantsMature(body.mature, user.email)
      const conv = await createConversation(
        user.id,
        (await validModel(body.model)) ?? (await defaultModel()),
        validTools(body.tools) ?? SERVERS.map((s) => s.id),
      )
      if (lane) {
        conv.mature = true
        await saveConversation(conv)
      }
      return send(res, 201, { conversation: publicView(conv), running: false, files: [] })
    }
    throw new HttpError(405, 'Method not allowed')
  }

  const id = parts[2]!
  const action = parts[3]
  // one check for every route below: files, previews, stop and open included
  const conv = await owned(id)

  if (!action) {
    if (method === 'GET') {
      const files = [...(await scanFiles(id))].map(([path, s]) => ({ path, ...s }))
      return send(res, 200, { conversation: publicView(conv), running: isRunning(id) || runningElsewhere(id) || !!conv.turn, files })
    }
    if (method === 'PATCH') {
      const body = await readJson<{ title?: string; model?: string; tools?: string[]; mature?: boolean }>(req)
      const lane = wantsMature(body.mature, user.email)
      // A turn running on another server saves the whole conversation as it goes: a change written from here
      // would be undone by its next save, or would write over its finished reply.
      if (runningElsewhere(id) || (!isRunning(id) && conv.turn))
        throw new HttpError(409, 'This conversation is still working on the last message')
      if (typeof body.title === 'string' && body.title.trim())
        conv.title = body.title.trim().slice(0, 120)
      const model = await validModel(body.model)
      if (model) conv.model = model
      const tools = validTools(body.tools)
      if (tools) conv.tools = tools
      if (lane !== undefined) conv.mature = lane || undefined
      await saveConversation(conv)
      return send(res, 200, { ok: true })
    }
    if (method === 'DELETE') {
      await stopRun(id, true)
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
      mature?: boolean
    }>(req)
    const lane = wantsMature(body.mature, user.email)
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (!text) throw new HttpError(400, 'Message is empty')
    if (text.length > 200_000) throw new HttpError(413, 'Message is too long')
    if (isRunning(id) || conv.turn) throw new HttpError(409, 'This conversation is still working on the last message')
    const model = await validModel(body.model)
    if (model) conv.model = model
    const tools = validTools(body.tools)
    if (tools) conv.tools = tools
    if (lane !== undefined) conv.mature = lane || undefined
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
      title: started.title,
    })
  }

  if (action === 'events' && method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    let ping: NodeJS.Timeout | undefined
    const write = (event: unknown): void => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`)
    }
    // a browser that went away mid-write must not take the server down
    res.on('error', () => undefined)
    const unsubscribe = subscribe(id, (event) => {
      write(event)
      if (event.type === 'done') {
        clearInterval(ping)
        res.end()
      }
    })
    if (!unsubscribe) {
      // the turn finished before this tab attached: tell it to reload the stored result
      write({ type: 'done', stopped: false, idle: true })
      res.end()
      return
    }
    ping = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n')
    }, 20_000)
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
    const declared = Number(req.headers['content-length'] ?? 0)
    if (declared > MAX_UPLOAD_BYTES) throw new HttpError(413, 'File is larger than 50 MB')
    const dir = filesDir(id)
    await mkdir(dir, { recursive: true })
    const wanted = safeUploadName(url.searchParams.get('name') ?? 'upload')
    const tmp = join(dir, `.upload-${randomUUID()}`)
    let name = wanted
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
      // link() refuses a name that is taken, so two uploads of the same name at once each get their own
      name = await placeUnder(dir, tmp, wanted)
    } catch (err) {
      await rm(tmp, { force: true })
      throw err
    }
    const info = await stat(join(dir, name))
    void syncFiles(id, { force: true, quiet: true })
    const file: FileRef = { path: name, size: info.size, mtime: info.mtimeMs, change: 'uploaded' }
    return send(res, 201, { file })
  }

  // one tool called directly, without a chat turn: the same tools the assistant uses, in this chat's files
  if (action === 'tools') {
    const wait = (v: unknown): number => {
      const n = Number(v)
      return Number.isFinite(n) ? Math.min(MAX_WAIT_SECONDS, Math.max(0, n)) : 30
    }
    if (parts.length === 4 && method === 'GET') return send(res, 200, await listDirectTools(conv))
    if (parts.length === 5 && parts[4] === 'call' && method === 'POST') {
      const body = await readJson<{ name?: string; arguments?: Record<string, unknown>; wait_seconds?: number }>(req)
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      if (!name) throw new HttpError(400, 'name is required: a tool name from GET .../tools')
      const args = body.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments) ? body.arguments : {}
      const answer = await callDirectTool(conv, name, args, wait(body.wait_seconds))
      return send(res, answer.status === 'running' ? 202 : 200, answer)
    }
    if (parts.length === 6 && parts[4] === 'jobs' && method === 'GET') {
      const answer = await directJob(parts[5]!, id, wait(url.searchParams.get('wait_seconds') ?? 0))
      return send(res, answer.status === 'running' ? 202 : 200, answer)
    }
    throw new HttpError(404, 'Not found')
  }

  if (action === 'workspace' && method === 'GET') {
    const [items, board] = await Promise.all([workspaceOf(id), readBoard(id)])
    return send(res, 200, { items, board })
  }
  // the board as the person arranged it: positions, notes and the links they drew
  if (action === 'board' && method === 'PUT') {
    const board = await writeBoard(id, await readJson(req, 256 * 1024))
    void syncFiles(id, { force: true, quiet: true })
    return send(res, 200, { board })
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
    // the panel drops a request when a newer version of the file arrives: its render is then not worth finishing
    const gone = new AbortController()
    const onClose = (): void => {
      if (!res.writableEnded) gone.abort()
    }
    res.once('close', onClose)
    try {
      return send(res, 200, await getPreview(id, url.searchParams.get('path') ?? '', gone.signal))
    } finally {
      res.off('close', onClose)
    }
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
    // refused here as well as hidden in the page: an old tab or a hand-made request must not open a window on a server
    if (!DESKTOP_EDITOR) throw new HttpError(404, 'Opening a file in the desktop editor is only available when HeyOffice runs on your own computer. Download the file instead.')
    const body = await readJson<{ path?: string }>(req)
    const abs = resolveInFiles(id, typeof body.path === 'string' ? body.path : '')
    const result = await callGenOffice(id, 'open', { file: abs })
    if (result.isError) throw new HttpError(502, `The desktop editor could not open the file: ${result.text.slice(0, 300)}`)
    return send(res, 200, { ok: true })
  }

  throw new HttpError(404, 'Not found')
}

/** What a request says about mature content: on, off, or nothing. Asking for it without being allowed is refused, not ignored. */
function wantsMature(value: unknown, email: string): boolean | undefined {
  if (typeof value !== 'boolean') return undefined
  if (value && !matureAllowed(email)) throw new HttpError(403, 'Mature content is not switched on for this account')
  return value
}

function publicView(conv: Awaited<ReturnType<typeof getOwned>>): unknown {
  const { llm: _llm, userId: _userId, ...rest } = conv
  return rest
}

const DIST = join(PROJECT_ROOT, 'dist')

async function handleStatic(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  let decoded: string
  try {
    decoded = decodeURIComponent(url.pathname)
  } catch {
    throw new HttpError(400, 'Bad address')
  }
  const rel = normalize(decoded).replace(/^[/\\]+/, '')
  let path = join(DIST, rel)
  if (!path.startsWith(DIST + sep) || !existsSync(path) || !(await stat(path)).isFile()) {
    // a missing script or style sheet (one from a build long replaced) is not answered with the page
    if (isFileRequest(rel)) throw new HttpError(404, 'Not found')
    path = join(DIST, 'index.html')
  }
  if (!existsSync(path)) throw new HttpError(404, 'The web app is not built. Run `npm run dev`, or `npm run build` first.')
  const hashed = path.includes(`${sep}assets${sep}`)
  const cache = hashed ? 'public, max-age=31536000, immutable' : 'no-cache'
  if (path.endsWith('.html')) res.setHeader('Content-Security-Policy', APP_CSP)
  // the build leaves a .gz beside each script and style sheet: about a third of the bytes
  if (/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? '')) && existsSync(`${path}.gz`))
    return sendFile(res, `${path}.gz`, { cache, gzipOf: path })
  await sendFile(res, path, { cache })
}

/** The web app loads only its own scripts, styles and media, and cannot be put in a frame on another site. */
const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ')

let shuttingDown = false

const server = createServer((req, res) => {
  void (async () => {
    try {
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('X-Frame-Options', 'DENY')
      res.setHeader('Referrer-Policy', 'same-origin')
      if (PUBLIC_URL?.startsWith('https://')) res.setHeader('Strict-Transport-Security', 'max-age=31536000')
      // Health checks come from a load balancer or container runtime by address, so they are answered before
      // the host check. /healthz: the process is up. /readyz: it can also reach its database and is not leaving.
      const path = (req.url ?? '/').split('?')[0]
      if (req.method === 'GET' && path === '/healthz') return send(res, 200, { ok: true })
      if (req.method === 'GET' && path === '/readyz') {
        if (shuttingDown) return send(res, 503, { ok: false, reason: 'shutting down' })
        try {
          await backend.userCount()
          // `running`: turns in progress here; the deploy script waits for 0 so that it does not cut a turn off
          return send(res, 200, { ok: true, state: backend.kind, running: runningCount() })
        } catch {
          return send(res, 503, { ok: false, reason: 'database unreachable' })
        }
      }
      // this server reads and writes files for whoever reaches it, so it answers only to this machine's own pages
      if (!hostAllowed(req.headers.host ?? '')) throw new HttpError(403, 'Forbidden host')
      const origin = req.headers.origin
      if (origin && !hostAllowed(origin.replace(/^https?:\/\//, '')))
        throw new HttpError(403, 'Forbidden origin')
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`)
      if (url.pathname === '/mcp') await handleMcp(req, res)
      else if (url.pathname.startsWith('/api/')) await handleApi(req, res, url)
      else if (req.method === 'GET') await handleStatic(req, res, url)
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
  for (const line of deploymentWarnings()) console.warn(`[setup] ${line}`)
})

/** Things that work on a laptop but are wrong for a server other people reach. Printed at start, never fatal. */
function deploymentWarnings(): string[] {
  const out: string[] = []
  const open = HOST !== '127.0.0.1' && HOST !== 'localhost' && HOST !== '::1'
  if (open && !PUBLIC_URL)
    out.push('HEYOFFICE_HOST lets other machines in but HEYOFFICE_PUBLIC_URL is not set: only localhost addresses are answered, and sign-in cookies are not marked secure.')
  if (PUBLIC_URL && !PUBLIC_URL.startsWith('https://') && !/^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(PUBLIC_URL))
    out.push('HEYOFFICE_PUBLIC_URL is not https: sign-in cookies and passwords travel unprotected.')
  if (PUBLIC_URL && !TRUST_PROXY)
    out.push('HEYOFFICE_TRUST_PROXY is not set: behind a reverse proxy every visitor counts as one address for the sign-in limit.')
  if (!existsSync(GENOFFICE_CLI))
    out.push(`GenOffice was not found at ${GENOFFICE_CLI}: the Documents tool will be unavailable. Set GENOFFICE_CLI.`)
  if (open && backend.kind === 'files')
    out.push('State is in the data folder: keep it on a disk that survives restarts, and run one server only. Set DATABASE_URL for more than one.')
  return out
}

async function shutdown(code = 0): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  // whatever hangs below, the process is gone within ten seconds: an orchestrator would kill it anyway
  setTimeout(() => process.exit(code || 1), 10_000).unref()
  server.close()
  // turns in progress are left for the next start, or another server, to continue
  await handOver()
  await closeAll()
  await backend.close().catch(() => undefined)
  process.exit(code)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
// a promise nobody waited for that failed: logged, and the server carries on
process.on('unhandledRejection', (reason) => console.error('[unhandled rejection]', reason))
// a bug that escaped every handler: the state of the process is unknown, so hand the turns over and restart cleanly
process.on('uncaughtException', (err) => {
  console.error('[uncaught exception]', err)
  void shutdown(1)
})
