import { randomUUID } from 'node:crypto'
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { basename, extname, join, relative, resolve, sep } from 'node:path'
import { CONVERSATIONS_DIR } from './config'
import { db } from './db'
import type { Conversation, ConversationSummary, FileRef } from './types'

const ID_RE = /^[0-9a-f-]{36}$/

export function isConversationId(id: string): boolean {
  return ID_RE.test(id)
}

export function conversationDir(id: string): string {
  if (!isConversationId(id)) throw new HttpError(400, 'Bad conversation id')
  return join(CONVERSATIONS_DIR, id)
}

/** The folder the model and the GenOffice tools work in for this conversation. */
export function filesDir(id: string): string {
  return join(conversationDir(id), 'files')
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

/** Resolves a client-supplied relative path inside the conversation's files folder, or throws. */
export function resolveInFiles(id: string, relPath: string): string {
  const root = filesDir(id)
  const abs = resolve(root, relPath)
  if (abs !== root && !abs.startsWith(root + sep)) throw new HttpError(400, 'Path outside workspace')
  if (relative(root, abs).split(sep).some((part) => part.startsWith('.')))
    throw new HttpError(400, 'Hidden paths are not served')
  return abs
}

const cache = new Map<string, Conversation>()
const CACHE_MAX = 16

/** The owner's conversations. `legacyOwner` also gets the ones made before accounts existed. */
export async function listConversations(
  userId: string,
  legacyOwner: boolean,
): Promise<Array<Omit<ConversationSummary, 'userId'>>> {
  return (await (await db()).listConversations(userId, legacyOwner))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(({ id, title, updatedAt }) => ({ id, title, updatedAt }))
}

/**
 * The conversation, only if this account owns it. Someone else's conversation
 * answers exactly like one that does not exist, so ids cannot be probed.
 */
export async function getOwned(id: string, userId: string, legacyOwner: boolean): Promise<Conversation> {
  const conv = await getConversation(id)
  if (conv.userId ? conv.userId !== userId : !legacyOwner) throw new HttpError(404, 'Conversation not found')
  return conv
}

export async function createConversation(
  userId: string,
  model: string,
  tools: string[],
): Promise<Conversation> {
  const now = Date.now()
  const conv: Conversation = {
    id: randomUUID(),
    userId,
    title: 'New chat',
    model,
    tools,
    createdAt: now,
    updatedAt: now,
    messages: [],
    llm: [],
  }
  await mkdir(filesDir(conv.id), { recursive: true })
  remember(conv)
  await (await db()).writeConversation(conv, true)
  return conv
}

/** Conversations with a turn in progress: always the one live object, never a second copy read from disk. */
const pinned = new Map<string, Conversation>()

export function pin(conv: Conversation): void {
  pinned.set(conv.id, conv)
}

export function unpin(id: string): void {
  pinned.delete(id)
}

/** Marks the last reply as interrupted: used when a cut-off turn will not be continued. */
export function settleInterrupted(conv: Conversation, message = INTERRUPTED): void {
  conv.tools ??= []
  delete conv.turn
  const last = conv.messages[conv.messages.length - 1]
  if (!last || last.role !== 'assistant') return
  let cut = false
  for (const step of last.steps ?? []) {
    if (step.status === 'running') {
      step.status = 'error'
      cut = true
    }
  }
  if ((cut || (!last.text && !last.steps?.length)) && !last.error && !last.stopped) last.error = message
}

const INTERRUPTED = 'This reply was interrupted because the server restarted. Send a message to continue.'

/** Ids of conversations in which another server process is running a turn, as of the last read. */
const busyElsewhere = new Map<string, number>()

/** Whether another server process was running a turn in this conversation when it was last read. */
export function runningElsewhere(id: string): boolean {
  const seen = busyElsewhere.get(id)
  return seen !== undefined && Date.now() - seen < 5000
}

/**
 * `fresh` reads the stored conversation again instead of using a recent copy
 * (a turn running in this process still wins: it holds the live object).
 */
export async function getConversation(id: string, fresh = false): Promise<Conversation> {
  if (!isConversationId(id)) throw new HttpError(404, 'Conversation not found')
  const store = await db()
  // A turn running here holds the one live object. Beyond that, a single process owning the data folder can
  // trust its own copies; with a shared database another process may have changed the row, so it is read again
  // (for a couple of seconds a copy is still used, so a page loading twenty thumbnails reads the row once).
  const hit =
    pinned.get(id) ??
    (!fresh && (store.kind === 'files' || Date.now() - (readAt.get(id) ?? 0) < SHARED_FRESH_MS) ? cache.get(id) : undefined)
  if (hit) return hit
  const found = await store.readConversation(id)
  if (!found || deleted.has(id)) throw new HttpError(404, 'Conversation not found')
  // a turn that started here while the row was being read owns the live object
  const live = pinned.get(id)
  if (live) return live
  const conv = found.conv
  conv.tools ??= []
  if (found.busy) busyElsewhere.set(id, Date.now())
  else {
    busyElsewhere.delete(id)
    // A turn still marked in progress with nobody running it was cut off. With the data folder that is every
    // such turn; with a shared database it is one whose server stopped answering. It stays marked, and shows as
    // working, until it is resumed. A mark with no server behind it at all (stale data) is settled here.
    if (!conv.turn || (store.kind === 'postgres' && !found.stalled)) settleInterrupted(conv)
  }
  remember(conv)
  return conv
}

/** with a shared database: how long a copy read from it is used before the row is read again */
const SHARED_FRESH_MS = 2000
const readAt = new Map<string, number>()

function remember(conv: Conversation): void {
  cache.delete(conv.id)
  cache.set(conv.id, conv)
  readAt.set(conv.id, Date.now())
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value as string
    cache.delete(oldest)
    readAt.delete(oldest)
  }
}

const writing = new Map<string, Promise<void>>()
/** a turn that is still winding down must not write a deleted conversation back to disk */
const deleted = new Set<string>()

/** One save at a time per conversation, in order, so an older state never lands on top of a newer one. */
export async function saveConversation(conv: Conversation): Promise<void> {
  if (deleted.has(conv.id)) return
  conv.updatedAt = Date.now()
  remember(conv)
  const store = await db()
  const prev = writing.get(conv.id) ?? Promise.resolve()
  const next = prev
    .catch(() => undefined)
    .then(async () => {
      if (deleted.has(conv.id)) return
      // serialized here, at write time, so the row holds what the conversation is now
      await store.writeConversation(conv, false)
    })
  writing.set(conv.id, next)
  try {
    await next
  } finally {
    if (writing.get(conv.id) === next) writing.delete(conv.id)
  }
}

export async function deleteConversation(id: string): Promise<void> {
  const dir = conversationDir(id)
  deleted.add(id)
  // bounded: the set only has to outlive a turn that is still winding down
  if (deleted.size > 5000) deleted.delete(deleted.values().next().value as string)
  cache.delete(id)
  readAt.delete(id)
  pinned.delete(id)
  await writing.get(id)?.catch(() => undefined)
  await (await db()).removeConversation(id)
  await rm(dir, { recursive: true, force: true })
}

export function safeUploadName(raw: string): string {
  const base = basename(raw.replace(/\\/g, '/'))
    .normalize('NFC')
    .replace(/[\u0000-\u001f<>:"|?*]/g, '_')
    .replace(/^[.\s]+/, '')
    .trimEnd()
  if (base.length <= 120) return base || 'upload'
  // a long name is cut in the middle so the file keeps its type
  const ext = extname(base).slice(0, 16)
  return base.slice(0, 120 - ext.length) + ext
}

const DELIVERABLE = new Set(['docx', 'xlsx', 'pptx', 'pdf', 'md', 'html', 'csv'])
/** pictures count as results only in images/, where the image tools save: page renders and attachments elsewhere do not */
const PICTURE = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif'])
/** likewise video and sound: only what the media tools saved in their own folders */
const VIDEO = new Set(['mp4', 'webm', 'mov'])
const SOUND = new Set(['mp3', 'wav', 'm4a'])
const MAX_SCAN = 5000

function isResult(ext: string, folder: string): boolean {
  return (
    DELIVERABLE.has(ext) ||
    (PICTURE.has(ext) && folder === 'images') ||
    (VIDEO.has(ext) && folder === 'videos') ||
    (SOUND.has(ext) && folder === 'audio')
  )
}

export function extOf(path: string): string {
  const i = path.lastIndexOf('.')
  return i < 0 ? '' : path.slice(i + 1).toLowerCase()
}

/** Every document in the workspace (hidden folders skipped), keyed by relative path. */
export async function scanFiles(id: string): Promise<Map<string, { size: number; mtime: number }>> {
  const root = filesDir(id)
  const out = new Map<string, { size: number; mtime: number }>()
  let seen = 0
  async function walk(dir: string): Promise<void> {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue
      if (++seen > MAX_SCAN) return
      const abs = join(dir, e.name)
      if (e.isDirectory()) await walk(abs)
      else if (e.isFile() && isResult(extOf(e.name), relative(root, dir))) {
        try {
          const s = await stat(abs)
          out.set(relative(root, abs).split(sep).join('/'), { size: s.size, mtime: s.mtimeMs })
        } catch {
          // removed between readdir and stat
        }
      }
    }
  }
  await walk(root)
  return out
}

export function diffFiles(
  before: Map<string, { size: number; mtime: number }>,
  after: Map<string, { size: number; mtime: number }>,
): FileRef[] {
  const out: FileRef[] = []
  for (const [path, s] of after) {
    const old = before.get(path)
    if (!old) out.push({ path, ...s, change: 'created' })
    else if (old.mtime !== s.mtime || old.size !== s.size) out.push({ path, ...s, change: 'updated' })
  }
  return out
}
