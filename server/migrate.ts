/**
 * Copies what the data folder holds into Postgres and object storage:
 *   DATABASE_URL=postgres://... [HEYOFFICE_S3_BUCKET=...] npm run migrate
 * Safe to run again: accounts and conversations already in the database are
 * left as they are, and only files that differ are uploaded. Nothing in the
 * data folder is changed or removed.
 */
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { blobs } from './blob'
import { CONVERSATIONS_DIR, DATA_DIR } from './config'
import { DATABASE_URL, fileBackend, postgresBackend, type StoredSession, type User } from './db'
import { syncFiles } from './filesync'
import type { Conversation } from './types'

async function json<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw err
  }
}

async function main(): Promise<void> {
  if (!DATABASE_URL && !blobs()) {
    console.error('Nothing to migrate to: set DATABASE_URL, HEYOFFICE_S3_BUCKET, or both.')
    process.exit(1)
  }
  console.log(`From ${DATA_DIR}`)
  const ids = (await readdir(CONVERSATIONS_DIR).catch(() => [] as string[])).filter((n) => /^[0-9a-f-]{36}$/.test(n))

  if (DATABASE_URL) {
    const to = await postgresBackend(DATABASE_URL)
    const from = fileBackend()
    const users = await json<User[]>(join(DATA_DIR, 'users.json'), [])
    let added = 0
    for (const u of users) if (await to.insertUser(u)) added++
    console.log(`Accounts: ${added} copied, ${users.length - added} already there`)

    const sessions = await json<Record<string, StoredSession>>(join(DATA_DIR, 'sessions.json'), {})
    let kept = 0
    for (const [key, s] of Object.entries(sessions)) {
      if (s.expiresAt <= Date.now() || !(await to.userById(s.userId))) continue
      if (!(await to.getSession(key))) await to.putSession(key, s)
      kept++
    }
    console.log(`Sessions: ${kept} live (people stay signed in)`)

    let copied = 0
    let skipped = 0
    let unreadable = 0
    for (const id of ids) {
      const found = await from.readConversation(id)
      if (!found) {
        unreadable++
        continue
      }
      if (await to.readConversation(id)) {
        skipped++
        continue
      }
      await to.writeConversation(found.conv as Conversation, true)
      copied++
    }
    console.log(`Conversations: ${copied} copied, ${skipped} already there${unreadable ? `, ${unreadable} unreadable and left out` : ''}`)
    let notes = 0
    for (const u of users) {
      const have = new Set((await to.listMemories(u.id)).map((m) => m.id))
      for (const m of await from.listMemories(u.id))
        if (!have.has(m.id) && (await to.addMemory(u.id, m, Number.MAX_SAFE_INTEGER))) notes++
    }
    console.log(`Memories: ${notes} copied`)
    await to.close()
  }

  if (blobs()) {
    let done = 0
    let failed = 0
    for (const id of ids) {
      try {
        await syncFiles(id, { force: true })
        done++
      } catch (err) {
        failed++
        console.error(`  files of ${id}: ${(err as Error).message}`)
      }
    }
    console.log(`Files: ${done} chats in object storage${failed ? `, ${failed} failed (run again to retry)` : ''}`)
    if (failed) process.exitCode = 1
  }
}

await main()
