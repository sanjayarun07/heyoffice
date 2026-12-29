import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { blobs, type BlobStore } from './blob'
import { conversationDir, filesDir } from './store'

/**
 * With object storage configured, a chat's files folder on this machine is a
 * working copy: the tools (document engine, ffmpeg) need real files, and the
 * object store is where the files live, so any server can pick the chat up.
 *
 * `reconcile` brings the two together: local changes go up, changes made by
 * another server come down. A file changed on both sides keeps the local copy.
 */

interface Entry {
  size: number
  mtime: number
  etag: string
}
type Manifest = Record<string, Entry>

/** caches that are rebuilt on demand, and files still being written */
const SKIP_DIRS = new Set(['.previews', 'node_modules'])
const SKIP_FILE = /\.(part|tmp)$|^\.DS_Store$|^\.upload-/
const MAX_FILES = 5000
const PARALLEL = 4

async function walk(root: string): Promise<Map<string, { size: number; mtime: number }> & { cut?: boolean }> {
  const out: Map<string, { size: number; mtime: number }> & { cut?: boolean } = new Map()
  async function into(dir: string, rel: string): Promise<void> {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (out.size >= MAX_FILES) {
        out.cut = true
        return
      }
      const path = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) await into(join(dir, e.name), path)
      } else if (e.isFile() && !SKIP_FILE.test(e.name)) {
        const info = await stat(join(dir, e.name)).catch(() => undefined)
        if (info) out.set(path, { size: info.size, mtime: Math.round(info.mtimeMs) })
      }
    }
  }
  await into(root, '')
  return out
}

/** A key from the object store as a path inside the folder, or undefined if it would land anywhere else. */
function inside(root: string, rel: string): string | undefined {
  if (!rel || rel.includes('\0') || rel.split('/').some((p) => p === '' || p === '.' || p === '..')) return undefined
  const abs = resolve(root, rel)
  return abs.startsWith(root + sep) ? abs : undefined
}

async function each<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL, items.length) }, async () => {
      while (next < items.length) await work(items[next++]!)
    }),
  )
}

export interface SyncResult {
  uploaded: number
  downloaded: number
  removedRemote: number
  removedLocal: number
}

/**
 * Brings a local folder and its objects under `prefix` into agreement. The
 * manifest file records what both sides held after the last run, which is how
 * a local change is told apart from a change made elsewhere.
 */
export async function reconcile(store: BlobStore, prefix: string, root: string, manifestFile: string): Promise<SyncResult> {
  let manifest: Manifest = {}
  try {
    manifest = JSON.parse(await readFile(manifestFile, 'utf8')) as Manifest
  } catch {
    // first time on this machine
  }
  const result: SyncResult = { uploaded: 0, downloaded: 0, removedRemote: 0, removedLocal: 0 }
  const [local, listed] = await Promise.all([walk(root), store.list(prefix)])
  const remote = new Map(listed.map((o) => [o.key.slice(prefix.length), o]))
  // An empty listing where files were synced before means a new or emptied bucket, not that every file was
  // deleted elsewhere: nothing local is removed, and everything is uploaded again.
  if (remote.size === 0) manifest = {}
  const next: Manifest = {}
  const up: string[] = []
  const down: string[] = []
  const dropRemote: string[] = []
  const dropLocal: string[] = []

  for (const [path, here] of local) {
    const known = manifest[path]
    const there = remote.get(path)
    const changedHere = !known || known.size !== here.size || known.mtime !== here.mtime
    if (changedHere) up.push(path) // new or edited here: the local copy wins
    else if (!there) dropLocal.push(path) // unchanged here, deleted elsewhere
    else if (there.etag !== known.etag) down.push(path) // unchanged here, replaced elsewhere
    else next[path] = known
  }
  for (const [path] of remote) {
    if (local.has(path)) continue
    // a folder too big to list in full says nothing about what was deleted: nothing is removed on its word
    if (manifest[path]) {
      if (!local.cut) dropRemote.push(path) // was here, deleted here
      else next[path] = manifest[path]!
    }
    else if (inside(root, path)) down.push(path) // made elsewhere
  }

  await each(up, async (path) => {
    const before = local.get(path)!
    const etag = await store.put(prefix + path, join(root, path))
    // a file still being written is picked up again next time
    const after = await stat(join(root, path)).catch(() => undefined)
    if (after && after.size === before.size && Math.round(after.mtimeMs) === before.mtime) next[path] = { ...before, etag }
    result.uploaded++
  })
  await each(down, async (path) => {
    const abs = inside(root, path)
    if (!abs) return
    await store.get(prefix + path, abs)
    const info = await stat(abs)
    next[path] = { size: info.size, mtime: Math.round(info.mtimeMs), etag: remote.get(path)!.etag }
    result.downloaded++
  })
  await each(dropRemote, async (path) => {
    await store.remove(prefix + path)
    result.removedRemote++
  })
  await each(dropLocal, async (path) => {
    await rm(join(root, path), { force: true })
    result.removedLocal++
  })

  const tmp = `${manifestFile}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(next))
  await rename(tmp, manifestFile)
  return result
}

// ---------- per conversation ----------

const prefixOf = (id: string): string => `conversations/${id}/files/`
const running = new Map<string, Promise<void>>()
const lastRun = new Map<string, { at: number; stamp?: number }>()
/** how long a reconcile is trusted before reading a file checks again */
const FRESH_MS = 60_000
/** while another server is working in the chat, its files are appearing: check much more often */
const FRESH_BUSY_MS = 3000

function remember(id: string, stamp: number | undefined): void {
  lastRun.delete(id)
  lastRun.set(id, { at: Date.now(), stamp })
  if (lastRun.size > 2000) lastRun.delete(lastRun.keys().next().value as string)
}

/**
 * Reconciles a chat's files with the object store; one run at a time per chat.
 * Does nothing when no object store is configured. A failure is reported to
 * the caller: `quiet` logs it instead, for the places where the chat must go on.
 *
 * `stamp` is the conversation's last-saved time as just read: when it differs
 * from the one seen at the last run, another server has worked in the chat
 * since, and the files are checked again whatever the clock says.
 */
export async function syncFiles(
  id: string,
  opts: { force?: boolean; quiet?: boolean; stamp?: number; busyElsewhere?: boolean } = {},
): Promise<void> {
  const store = blobs()
  if (!store) return
  const last = lastRun.get(id)
  const moved = opts.stamp !== undefined && last?.stamp !== opts.stamp
  if (!opts.force && !moved && last && Date.now() - last.at < (opts.busyElsewhere ? FRESH_BUSY_MS : FRESH_MS)) return
  const prev = running.get(id) ?? Promise.resolve()
  // A check is already on its way: a page that asks for twenty thumbnails at once waits for that one, instead
  // of each request queueing a full check of its own behind it.
  if (!opts.force && running.has(id)) {
    await prev.catch(() => undefined)
    return
  }
  const mine = prev
    .catch(() => undefined)
    .then(async () => {
      await mkdir(filesDir(id), { recursive: true })
      await reconcile(store, prefixOf(id), filesDir(id), join(conversationDir(id), '.synced.json'))
      remember(id, opts.stamp ?? last?.stamp)
    })
  running.set(id, mine)
  try {
    await mine
  } catch (err) {
    if (!opts.quiet) throw err
    console.error(`[files ${id}] sync failed: ${(err as Error).message}`)
  } finally {
    if (running.get(id) === mine) running.delete(id)
  }
}

/** Deletes every object of a chat. */
export async function removeRemoteFiles(id: string): Promise<void> {
  const store = blobs()
  if (!store) return
  lastRun.delete(id)
  await running.get(id)?.catch(() => undefined)
  const objects = await store.list(prefixOf(id))
  await each(objects, (o) => store.remove(o.key))
}
