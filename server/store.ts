import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join, relative, resolve, sep } from 'node:path'
import { CONVERSATIONS_DIR } from './config'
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

let index: Map<string, ConversationSummary> | undefined
const cache = new Map<string, Conversation>()
const CACHE_MAX = 16

async function loadIndex(): Promise<Map<string, ConversationSummary>> {
  if (index) return index
  const map = new Map<string, ConversationSummary>()
  await mkdir(CONVERSATIONS_DIR, { recursive: true })
  const names = await readdir(CONVERSATIONS_DIR)
  await Promise.all(
    names.filter(isConversationId).map(async (id) => {
      try {
        const raw = await readFile(join(CONVERSATIONS_DIR, id, 'conversation.json'), 'utf8')
        const c = JSON.parse(raw) as Conversation
        map.set(id, { id, userId: c.userId, title: c.title, updatedAt: c.updatedAt })
      } catch {
        // a folder without a readable conversation is skipped, not fatal
      }
    }),
  )
  index = map
  return map
}

/** The owner's conversations. `legacyOwner` also gets the ones made before accounts existed. */
export async function listConversations(
  userId: string,
  legacyOwner: boolean,
): Promise<Array<Omit<ConversationSummary, 'userId'>>> {
  const map = await loadIndex()
  return [...map.values()]
    .filter((c) => (c.userId ? c.userId === userId : legacyOwner))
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
  await saveConversation(conv)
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

/** A turn that was cut off by a server restart is shown as interrupted, not as still working. */
function settleInterrupted(conv: Conversation): void {
  conv.tools ??= []
  const last = conv.messages[conv.messages.length - 1]
  if (!last || last.role !== 'assistant') return
  let cut = false
  for (const step of last.steps ?? []) {
    if (step.status === 'running') {
      step.status = 'error'
      cut = true
    }
  }
  if ((cut || (!last.text && !last.steps?.length)) && !last.error && !last.stopped)
    last.error = 'This reply was interrupted because the server restarted. Send a message to continue.'
}

export async function getConversation(id: string): Promise<Conversation> {
  const hit = pinned.get(id) ?? cache.get(id)
  if (hit) return hit
  let raw: string
  try {
    raw = await readFile(join(conversationDir(id), 'conversation.json'), 'utf8')
  } catch {
    throw new HttpError(404, 'Conversation not found')
  }
  const conv = JSON.parse(raw) as Conversation
  settleInterrupted(conv)
  remember(conv)
  return conv
}

function remember(conv: Conversation): void {
  cache.delete(conv.id)
  cache.set(conv.id, conv)
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string)
}

const writing = new Map<string, Promise<void>>()
/** a turn that is still winding down must not write a deleted conversation back to disk */
const deleted = new Set<string>()

/** Atomic (temp file + rename) and serialized per conversation, so a crash or two saves never leave half a file. */
export async function saveConversation(conv: Conversation): Promise<void> {
  if (deleted.has(conv.id)) return
  conv.updatedAt = Date.now()
  remember(conv)
  ;(await loadIndex()).set(conv.id, {
    id: conv.id,
    userId: conv.userId,
    title: conv.title,
    updatedAt: conv.updatedAt,
  })
  const dir = conversationDir(conv.id)
  const body = JSON.stringify(conv)
  const prev = writing.get(conv.id) ?? Promise.resolve()
  const next = prev
    .catch(() => undefined)
    .then(async () => {
      if (deleted.has(conv.id)) return
      await mkdir(dir, { recursive: true })
      const tmp = join(dir, `conversation.${process.pid}.${Date.now()}.tmp`)
      await writeFile(tmp, body)
      await rename(tmp, join(dir, 'conversation.json'))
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
  cache.delete(id)
  pinned.delete(id)
  ;(await loadIndex()).delete(id)
  await writing.get(id)?.catch(() => undefined)
  await rm(dir, { recursive: true, force: true })
}

export function safeUploadName(raw: string): string {
  const base = basename(raw.replace(/\\/g, '/'))
    .normalize('NFC')
    .replace(/[\u0000-\u001f<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120)
  return base || 'upload'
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
