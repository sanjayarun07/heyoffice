import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import pg from 'pg'
import { CONVERSATIONS_DIR, DATA_DIR, setting } from './config'
import type { Conversation, ConversationSummary } from './types'

/**
 * Where accounts, sessions and conversations are kept. Two backends answer the
 * same questions: JSON files in the data folder (one machine, nothing to set
 * up), and Postgres (DATABASE_URL), which several server processes can share.
 */

export interface User {
  id: string
  email: string
  name: string
  createdAt: number
  /** absent for an account that signs in with Google only */
  password?: { salt: string; hash: string }
  googleSub?: string
}

/** An access key for the API and the MCP endpoint. Only the hash of the key itself is stored. */
export interface ApiKey {
  id: string
  userId: string
  name: string
  /** the first characters of the key, shown so its owner can tell keys apart */
  prefix: string
  createdAt: number
  lastUsedAt?: number
}

/** An address an account wants told when work finishes. The secret signs each delivery. */
export interface Webhook {
  id: string
  userId: string
  url: string
  secret: string
  events: string[]
  createdAt: number
  /** when the last delivery was tried, and how it went */
  lastAt?: number
  lastStatus?: string
}

export interface StoredSession {
  userId: string
  expiresAt: number
}

/** One thing kept about a person across their conversations. */
export interface Memory {
  id: string
  text: string
  createdAt: number
}

/** A character, product, place or look the person saved to use again in other conversations. */
export interface SavedReference {
  id: string
  name: string
  kind: string
  description: string
  createdAt: number
}

export interface Backend {
  kind: 'files' | 'postgres'

  userCount(): Promise<number>
  userById(id: string): Promise<User | undefined>
  userByEmail(email: string): Promise<User | undefined>
  userByGoogleSub(sub: string): Promise<User | undefined>
  /** the oldest account */
  firstUserId(): Promise<string | undefined>
  /** false when an account with that email already exists */
  insertUser(user: User): Promise<boolean>
  updateUser(user: User): Promise<void>

  putSession(tokenHash: string, session: StoredSession): Promise<void>
  getSession(tokenHash: string): Promise<StoredSession | undefined>
  deleteSession(tokenHash: string): Promise<void>
  deleteSessionsOf(userId: string): Promise<void>

  putApiKey(tokenHash: string, key: ApiKey): Promise<void>
  apiKeyByHash(tokenHash: string): Promise<ApiKey | undefined>
  apiKeysOf(userId: string): Promise<ApiKey[]>
  /** false when the account has no key with that id */
  deleteApiKey(userId: string, id: string): Promise<boolean>
  touchApiKey(id: string, at: number): Promise<void>

  putWebhook(hook: Webhook): Promise<void>
  webhooksOf(userId: string): Promise<Webhook[]>
  deleteWebhook(userId: string, id: string): Promise<boolean>
  noteWebhook(id: string, status: string, at: number): Promise<void>

  /** failed sign-ins under this key since the given time */
  failures(key: string, since: number): Promise<number>
  recordFailure(key: string, at: number): Promise<void>
  clearFailures(key: string): Promise<void>

  listConversations(userId: string, legacyOwner: boolean): Promise<ConversationSummary[]>
  /**
   * `busy` is the id of the server process running a turn in it right now. `stalled`: a process was running a
   * turn in it and has stopped answering, so the turn is waiting to be picked up.
   */
  readConversation(id: string): Promise<{ conv: Conversation; busy?: string; stalled?: boolean } | undefined>
  /** create: a new conversation. Otherwise an update, which does nothing if the conversation was deleted. */
  writeConversation(conv: Conversation, create: boolean): Promise<void>
  removeConversation(id: string): Promise<void>

  /** Marks this process as the one running a turn in the conversation; false when another live process holds it. */
  claimRun(id: string, owner: string): Promise<boolean>
  /** false when this owner no longer holds the conversation: another server took the turn over */
  beatRun(id: string, owner: string): Promise<boolean>
  releaseRun(id: string, owner: string): Promise<void>
  /** Conversations whose turn was cut off and is waiting to be resumed. */
  stalledRuns(): Promise<string[]>
  /** This process is going away: its turns may be picked up at once instead of after the usual wait. */
  abandonRuns(owner: string): Promise<void>

  /** oldest first */
  listMemories(userId: string): Promise<Memory[]>
  /** false when the person already has `max` memories */
  addMemory(userId: string, memory: Memory, max: number): Promise<boolean>
  /** false when the person has no memory with that id */
  updateMemory(userId: string, id: string, text: string): Promise<boolean>
  removeMemory(userId: string, id: string): Promise<boolean>
  clearMemories(userId: string): Promise<void>

  /** oldest first, without the pictures */
  listReferences(userId: string): Promise<SavedReference[]>
  referenceImage(userId: string, id: string): Promise<Buffer | undefined>
  /** A reference with the same name (whatever its capitals) is replaced. 'full': the person already has `max`. */
  saveReference(userId: string, ref: SavedReference, image: Buffer, max: number): Promise<'saved' | 'replaced' | 'full'>
  removeReference(userId: string, id: string): Promise<boolean>

  close(): Promise<void>
}

/** a process that has not confirmed its run for this long is taken to have died */
export const RUN_STALE_MS = 90_000

// ---------- JSON files ----------

const ID_RE = /^[0-9a-f-]{36}$/

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    // a damaged accounts file must stop the server from quietly starting with no accounts
    throw new Error(`Cannot read ${file}: ${(err as Error).message}`)
  }
}

export function fileBackend(dataDir: string = DATA_DIR, conversationsDir: string = CONVERSATIONS_DIR): Backend {
  const usersFile = join(dataDir, 'users.json')
  const sessionsFile = join(dataDir, 'sessions.json')
  let users: User[] | undefined
  let sessions: Map<string, StoredSession> | undefined
  let index: Map<string, ConversationSummary> | undefined
  /** conversations found at start with a turn still marked in progress: the previous process was cut off */
  let cutOff: string[] = []
  const queue = new Map<string, Promise<void>>()
  const attempts = new Map<string, number[]>()

  /** Atomic (temp file + rename) and one write at a time per file: a crash never leaves half a file. */
  function persist(file: string, body: string, dir: string, mode?: number): Promise<void> {
    const next = (queue.get(file) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dir, { recursive: true })
        const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
        await writeFile(tmp, body, mode ? { mode } : undefined)
        await rename(tmp, file)
      })
    queue.set(file, next)
    void next.finally(() => {
      if (queue.get(file) === next) queue.delete(file)
    }).catch(() => undefined)
    return next
  }

  const loadUsers = async (): Promise<User[]> => (users ??= await readJson<User[]>(usersFile, []))
  const saveUsers = (): Promise<void> => persist(usersFile, JSON.stringify(users ?? []), dataDir, 0o600)
  async function loadSessions(): Promise<Map<string, StoredSession>> {
    if (sessions) return sessions
    const stored = await readJson<Record<string, StoredSession>>(sessionsFile, {})
    const now = Date.now()
    sessions = new Map(Object.entries(stored).filter(([, s]) => s.expiresAt > now))
    return sessions
  }
  const saveSessions = (): Promise<void> =>
    persist(sessionsFile, JSON.stringify(Object.fromEntries(sessions ?? [])), dataDir, 0o600)
  const keysFile = join(dataDir, 'apikeys.json')
  let apiKeys: Map<string, ApiKey> | undefined
  const loadKeys = async (): Promise<Map<string, ApiKey>> =>
    (apiKeys ??= new Map(Object.entries(await readJson<Record<string, ApiKey>>(keysFile, {}))))
  const saveKeys = (): Promise<void> => persist(keysFile, JSON.stringify(Object.fromEntries(apiKeys ?? [])), dataDir, 0o600)
  const hooksFile = join(dataDir, 'webhooks.json')
  let webhooks: Webhook[] | undefined
  const loadHooks = async (): Promise<Webhook[]> => (webhooks ??= await readJson<Webhook[]>(hooksFile, []))
  const saveHooks = (): Promise<void> => persist(hooksFile, JSON.stringify(webhooks ?? []), dataDir, 0o600)
  const memoriesFile = join(dataDir, 'memories.json')
  let memories: Record<string, Memory[]> | undefined
  const loadMemories = async (): Promise<Record<string, Memory[]>> =>
    (memories ??= await readJson<Record<string, Memory[]>>(memoriesFile, {}))
  const saveMemories = (): Promise<void> => persist(memoriesFile, JSON.stringify(memories ?? {}), dataDir, 0o600)
  const referencesFile = join(dataDir, 'references.json')
  const referencesDir = join(dataDir, 'references')
  let references: Record<string, SavedReference[]> | undefined
  const loadReferences = async (): Promise<Record<string, SavedReference[]>> =>
    (references ??= await readJson<Record<string, SavedReference[]>>(referencesFile, {}))
  const saveReferences = (): Promise<void> => persist(referencesFile, JSON.stringify(references ?? {}), dataDir, 0o600)
  // ids are made by the server (hex), so they are safe as file names
  const referenceFile = (id: string): string => join(referencesDir, `${id.replace(/[^a-z0-9]/gi, '')}.jpg`)

  let indexLoading: Promise<Map<string, ConversationSummary>> | undefined
  /** One scan, shared by everyone who asks while it runs: a second scan would replace the list and lose a chat made in between. */
  function loadIndex(): Promise<Map<string, ConversationSummary>> {
    if (index) return Promise.resolve(index)
    indexLoading ??= (async () => {
      const map = new Map<string, ConversationSummary>()
      await mkdir(conversationsDir, { recursive: true })
      const ids = (await readdir(conversationsDir)).filter((n) => ID_RE.test(n))
      let next = 0
      // a few at a time: each chat's whole history is read to get its title, and all at once is a memory spike
      const worker = async (): Promise<void> => {
        while (next < ids.length) {
          const id = ids[next++]!
          try {
            const c = JSON.parse(await readFile(join(conversationsDir, id, 'conversation.json'), 'utf8')) as Conversation
            map.set(id, { id, userId: c.userId, title: c.title, updatedAt: c.updatedAt })
            if (c.turn) cutOff.push(id)
          } catch {
            // a folder without a readable conversation is skipped, not fatal
          }
        }
      }
      await Promise.all(Array.from({ length: 8 }, worker))
      index = map
      return map
    })().finally(() => {
      indexLoading = undefined
    })
    return indexLoading
  }

  return {
    kind: 'files',
    userCount: async () => (await loadUsers()).length,
    userById: async (id) => (await loadUsers()).find((u) => u.id === id),
    userByEmail: async (email) => (await loadUsers()).find((u) => u.email === email),
    userByGoogleSub: async (sub) => (await loadUsers()).find((u) => u.googleSub === sub),
    firstUserId: async () => {
      const list = await loadUsers()
      return list.length ? list.reduce((a, b) => (a.createdAt <= b.createdAt ? a : b)).id : undefined
    },
    insertUser: async (user) => {
      const list = await loadUsers()
      if (list.some((u) => u.email === user.email)) return false
      list.push(user)
      await saveUsers()
      return true
    },
    updateUser: async (user) => {
      const list = await loadUsers()
      const i = list.findIndex((u) => u.id === user.id)
      if (i >= 0) list[i] = user
      await saveUsers()
    },

    putApiKey: async (hash, key) => {
      ;(await loadKeys()).set(hash, key)
      await saveKeys()
    },
    apiKeyByHash: async (hash) => (await loadKeys()).get(hash),
    apiKeysOf: async (userId) => [...(await loadKeys()).values()].filter((k) => k.userId === userId).sort((a, b) => a.createdAt - b.createdAt),
    deleteApiKey: async (userId, id) => {
      const all = await loadKeys()
      for (const [hash, k] of all) {
        if (k.id !== id || k.userId !== userId) continue
        all.delete(hash)
        await saveKeys()
        return true
      }
      return false
    },
    touchApiKey: async (id, at) => {
      for (const k of (await loadKeys()).values()) {
        if (k.id !== id) continue
        k.lastUsedAt = at
        await saveKeys()
        return
      }
    },

    putWebhook: async (hook) => {
      ;(await loadHooks()).push(hook)
      await saveHooks()
    },
    webhooksOf: async (userId) => (await loadHooks()).filter((h) => h.userId === userId).map((h) => ({ ...h })),
    deleteWebhook: async (userId, id) => {
      const all = await loadHooks()
      const i = all.findIndex((h) => h.id === id && h.userId === userId)
      if (i < 0) return false
      all.splice(i, 1)
      await saveHooks()
      return true
    },
    noteWebhook: async (id, status, at) => {
      const hook = (await loadHooks()).find((h) => h.id === id)
      if (!hook) return
      hook.lastStatus = status
      hook.lastAt = at
      await saveHooks()
    },

    putSession: async (key, session) => {
      ;(await loadSessions()).set(key, session)
      await saveSessions()
    },
    getSession: async (key) => (await loadSessions()).get(key),
    deleteSession: async (key) => {
      if ((await loadSessions()).delete(key)) await saveSessions()
    },
    deleteSessionsOf: async (userId) => {
      const all = await loadSessions()
      for (const [key, s] of all) if (s.userId === userId) all.delete(key)
      await saveSessions()
    },

    failures: async (key, since) => (attempts.get(key) ?? []).filter((t) => t >= since).length,
    recordFailure: async (key, at) => {
      // only the last day is kept, the same as the database backend
      const list = (attempts.get(key) ?? []).filter((t) => t > at - 24 * 60 * 60 * 1000)
      list.push(at)
      attempts.set(key, list)
      // bounded: a flood of made-up emails cannot grow this without limit
      if (attempts.size > 10_000) attempts.delete(attempts.keys().next().value as string)
    },
    clearFailures: async (key) => {
      attempts.delete(key)
    },

    listConversations: async (userId, legacyOwner) =>
      [...(await loadIndex()).values()].filter((c) => (c.userId ? c.userId === userId : legacyOwner)),
    readConversation: async (id) => {
      try {
        return { conv: JSON.parse(await readFile(join(conversationsDir, id, 'conversation.json'), 'utf8')) as Conversation }
      } catch {
        return undefined
      }
    },
    writeConversation: async (conv) => {
      ;(await loadIndex()).set(conv.id, { id: conv.id, userId: conv.userId, title: conv.title, updatedAt: conv.updatedAt })
      const dir = join(conversationsDir, conv.id)
      await persist(join(dir, 'conversation.json'), JSON.stringify(conv), dir)
    },
    removeConversation: async (id) => {
      ;(await loadIndex()).delete(id)
      await queue.get(join(conversationsDir, id, 'conversation.json'))?.catch(() => undefined)
      await rm(join(conversationsDir, id, 'conversation.json'), { force: true })
    },

    // one process owns the data folder, and it already knows what it is running
    claimRun: async () => true,
    beatRun: async () => true,
    releaseRun: async () => undefined,
    // only what the previous process left behind, reported once
    stalledRuns: async () => {
      await loadIndex()
      const found = cutOff
      cutOff = []
      return found
    },
    abandonRuns: async () => undefined,

    listMemories: async (userId) =>
      [...((await loadMemories())[userId] ?? [])].sort((x, y) => x.createdAt - y.createdAt || x.id.localeCompare(y.id)),
    addMemory: async (userId, memory, max) => {
      const all = await loadMemories()
      const mine = (all[userId] ??= [])
      if (mine.length >= max) return false
      mine.push(memory)
      await saveMemories()
      return true
    },
    updateMemory: async (userId, id, text) => {
      const found = (await loadMemories())[userId]?.find((m) => m.id === id)
      if (!found) return false
      found.text = text
      await saveMemories()
      return true
    },
    removeMemory: async (userId, id) => {
      const all = await loadMemories()
      const mine = all[userId] ?? []
      const at = mine.findIndex((m) => m.id === id)
      if (at < 0) return false
      mine.splice(at, 1)
      await saveMemories()
      return true
    },
    clearMemories: async (userId) => {
      const all = await loadMemories()
      if (!all[userId]?.length) return
      delete all[userId]
      await saveMemories()
    },

    listReferences: async (userId) => [...((await loadReferences())[userId] ?? [])].sort((x, y) => x.createdAt - y.createdAt),
    referenceImage: async (userId, id) => {
      if (!(await loadReferences())[userId]?.some((r) => r.id === id)) return undefined
      return readFile(referenceFile(id)).catch(() => undefined)
    },
    saveReference: async (userId, ref, image, max) => {
      const all = await loadReferences()
      await mkdir(referencesDir, { recursive: true })
      await writeFile(referenceFile(ref.id), image, { mode: 0o600 })
      // the count and the change to the list happen with no wait between them, so two saves at once cannot both pass
      const mine = (all[userId] ??= [])
      const at = mine.findIndex((r) => r.name.toLowerCase() === ref.name.toLowerCase())
      if (at < 0 && mine.length >= max) {
        await rm(referenceFile(ref.id), { force: true })
        return 'full'
      }
      const old = at >= 0 ? mine[at] : undefined
      if (old) mine[at] = ref
      else mine.push(ref)
      await saveReferences()
      if (old) await rm(referenceFile(old.id), { force: true })
      return old ? 'replaced' : 'saved'
    },
    removeReference: async (userId, id) => {
      const mine = (await loadReferences())[userId] ?? []
      const at = mine.findIndex((r) => r.id === id)
      if (at < 0) return false
      mine.splice(at, 1)
      await saveReferences()
      await rm(referenceFile(id), { force: true })
      return true
    },

    close: async () => undefined,
  }
}

// ---------- Postgres ----------

/**
 * Conversation bodies are kept as JSON text, not jsonb: tool output can hold
 * the escape \u0000, which jsonb refuses, and nothing queries inside a body.
 */
const SCHEMA = `
create table if not exists ho_users (
  id text primary key,
  email text not null unique,
  name text not null,
  created_at bigint not null,
  password_salt text,
  password_hash text,
  google_sub text unique
);
create table if not exists ho_sessions (
  token_hash text primary key,
  user_id text not null references ho_users(id) on delete cascade,
  expires_at bigint not null
);
create index if not exists ho_sessions_user on ho_sessions(user_id);
create table if not exists ho_api_keys (
  token_hash text primary key,
  id text not null unique,
  user_id text not null references ho_users(id) on delete cascade,
  name text not null,
  prefix text not null,
  created_at bigint not null,
  last_used_at bigint
);
create index if not exists ho_api_keys_user on ho_api_keys(user_id);
create table if not exists ho_webhooks (
  id text primary key,
  user_id text not null references ho_users(id) on delete cascade,
  url text not null,
  secret text not null,
  events text not null,
  created_at bigint not null,
  last_at bigint,
  last_status text
);
create index if not exists ho_webhooks_user on ho_webhooks(user_id);
create table if not exists ho_failures (
  key text not null,
  at bigint not null
);
create index if not exists ho_failures_key on ho_failures(key, at);
create table if not exists ho_conversations (
  id text primary key,
  user_id text,
  title text not null,
  updated_at bigint not null,
  body text not null,
  run_owner text,
  run_beat bigint
);
create index if not exists ho_conversations_user on ho_conversations(user_id, updated_at desc);
create index if not exists ho_conversations_running on ho_conversations(run_beat) where run_owner is not null;
create table if not exists ho_memories (
  id text primary key,
  user_id text not null references ho_users(id) on delete cascade,
  text text not null,
  created_at bigint not null
);
create index if not exists ho_memories_user on ho_memories(user_id, created_at);
create table if not exists ho_references (
  id text primary key,
  user_id text not null references ho_users(id) on delete cascade,
  name text not null,
  kind text not null,
  description text not null,
  image bytea not null,
  created_at bigint not null
);
create unique index if not exists ho_references_name on ho_references(user_id, lower(name));
`

interface KeyRow {
  id: string
  user_id: string
  name: string
  prefix: string
  created_at: string
  last_used_at: string | null
}
const keyOf = (r: KeyRow): ApiKey => ({
  id: r.id,
  userId: r.user_id,
  name: r.name,
  prefix: r.prefix,
  createdAt: Number(r.created_at),
  lastUsedAt: r.last_used_at === null ? undefined : Number(r.last_used_at),
})

interface UserRow {
  id: string
  email: string
  name: string
  created_at: string
  password_salt: string | null
  password_hash: string | null
  google_sub: string | null
}

const toUser = (r: UserRow | undefined): User | undefined =>
  r && {
    id: r.id,
    email: r.email,
    name: r.name,
    createdAt: Number(r.created_at),
    ...(r.password_salt && r.password_hash ? { password: { salt: r.password_salt, hash: r.password_hash } } : {}),
    ...(r.google_sub ? { googleSub: r.google_sub } : {}),
  }

export async function postgresBackend(url: string): Promise<Backend> {
  const pool = new pg.Pool({ connectionString: url, max: 10, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000 })
  // an idle connection dropped by the server must not take the process down
  pool.on('error', (err) => console.error('[postgres]', err.message))
  // one transaction, and a lock so two processes starting together do not both create the tables
  const client = await pool.connect()
  try {
    await client.query('begin')
    await client.query('select pg_advisory_xact_lock(7426001)')
    await client.query(SCHEMA)
    await client.query('commit')
  } catch (err) {
    await client.query('rollback').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }
  const q = <R extends pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<pg.QueryResult<R>> =>
    pool.query<R>(text, values)
  const one = async (where: string, value: string): Promise<User | undefined> =>
    toUser((await q<UserRow>(`select * from ho_users where ${where} = $1`, [value])).rows[0])
  let lastSweep = 0

  return {
    kind: 'postgres',
    userCount: async () => Number((await q<{ n: string }>('select count(*) as n from ho_users')).rows[0]!.n),
    userById: (id) => one('id', id),
    userByEmail: (email) => one('email', email),
    userByGoogleSub: (sub) => one('google_sub', sub),
    firstUserId: async () =>
      (await q<{ id: string }>('select id from ho_users order by created_at, id limit 1')).rows[0]?.id,
    insertUser: async (u) =>
      (
        await q(
          `insert into ho_users (id, email, name, created_at, password_salt, password_hash, google_sub)
           values ($1,$2,$3,$4,$5,$6,$7) on conflict (email) do nothing`,
          [u.id, u.email, u.name, u.createdAt, u.password?.salt ?? null, u.password?.hash ?? null, u.googleSub ?? null],
        )
      ).rowCount === 1,
    updateUser: async (u) => {
      await q(
        'update ho_users set email=$2, name=$3, password_salt=$4, password_hash=$5, google_sub=$6 where id=$1',
        [u.id, u.email, u.name, u.password?.salt ?? null, u.password?.hash ?? null, u.googleSub ?? null],
      )
    },

    putApiKey: async (hash, k) => {
      await q('insert into ho_api_keys (token_hash, id, user_id, name, prefix, created_at) values ($1,$2,$3,$4,$5,$6)', [
        hash, k.id, k.userId, k.name, k.prefix, k.createdAt,
      ])
    },
    apiKeyByHash: async (hash) => {
      const r = (await q<KeyRow>('select id, user_id, name, prefix, created_at, last_used_at from ho_api_keys where token_hash = $1', [hash])).rows[0]
      return r && keyOf(r)
    },
    apiKeysOf: async (userId) =>
      (await q<KeyRow>('select id, user_id, name, prefix, created_at, last_used_at from ho_api_keys where user_id = $1 order by created_at', [userId])).rows.map(keyOf),
    deleteApiKey: async (userId, id) => (await q('delete from ho_api_keys where user_id = $1 and id = $2', [userId, id])).rowCount === 1,
    touchApiKey: async (id, at) => {
      await q('update ho_api_keys set last_used_at = $2 where id = $1', [id, at])
    },

    putWebhook: async (h) => {
      await q('insert into ho_webhooks (id, user_id, url, secret, events, created_at) values ($1,$2,$3,$4,$5,$6)', [h.id, h.userId, h.url, h.secret, JSON.stringify(h.events), h.createdAt])
    },
    webhooksOf: async (userId) =>
      (
        await q<{ id: string; user_id: string; url: string; secret: string; events: string; created_at: string; last_at: string | null; last_status: string | null }>(
          'select id, user_id, url, secret, events, created_at, last_at, last_status from ho_webhooks where user_id = $1 order by created_at, id',
          [userId],
        )
      ).rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        url: r.url,
        secret: r.secret,
        events: JSON.parse(r.events) as string[],
        createdAt: Number(r.created_at),
        lastAt: r.last_at === null ? undefined : Number(r.last_at),
        lastStatus: r.last_status ?? undefined,
      })),
    deleteWebhook: async (userId, id) => (await q('delete from ho_webhooks where user_id = $1 and id = $2', [userId, id])).rowCount === 1,
    noteWebhook: async (id, status, at) => {
      await q('update ho_webhooks set last_status = $2, last_at = $3 where id = $1', [id, status, at])
    },

    putSession: async (key, s) => {
      await q(
        `insert into ho_sessions (token_hash, user_id, expires_at) values ($1,$2,$3)
         on conflict (token_hash) do update set user_id = excluded.user_id, expires_at = excluded.expires_at`,
        [key, s.userId, s.expiresAt],
      )
      // expired sessions and old failures are cleared now and then, by whichever process gets here
      const now = Date.now()
      if (now - lastSweep > 60 * 60 * 1000) {
        lastSweep = now
        void q('delete from ho_sessions where expires_at < $1', [now]).catch(() => undefined)
        void q('delete from ho_failures where at < $1', [now - 24 * 60 * 60 * 1000]).catch(() => undefined)
      }
    },
    getSession: async (key) => {
      const r = (await q<{ user_id: string; expires_at: string }>(
        'select user_id, expires_at from ho_sessions where token_hash = $1',
        [key],
      )).rows[0]
      return r && { userId: r.user_id, expiresAt: Number(r.expires_at) }
    },
    deleteSession: async (key) => {
      await q('delete from ho_sessions where token_hash = $1', [key])
    },
    deleteSessionsOf: async (userId) => {
      await q('delete from ho_sessions where user_id = $1', [userId])
    },

    failures: async (key, since) =>
      Number((await q<{ n: string }>('select count(*) as n from ho_failures where key = $1 and at >= $2', [key, since])).rows[0]!.n),
    recordFailure: async (key, at) => {
      await q('insert into ho_failures (key, at) values ($1,$2)', [key.slice(0, 300), at])
    },
    clearFailures: async (key) => {
      await q('delete from ho_failures where key = $1', [key])
    },

    listConversations: async (userId, legacyOwner) =>
      (
        await q<{ id: string; user_id: string | null; title: string; updated_at: string }>(
          `select id, user_id, title, updated_at from ho_conversations
           where user_id = $1 ${legacyOwner ? 'or user_id is null' : ''} order by updated_at desc limit 2000`,
          [userId],
        )
      ).rows.map((r) => ({ id: r.id, userId: r.user_id ?? undefined, title: r.title, updatedAt: Number(r.updated_at) })),
    readConversation: async (id) => {
      const r = (await q<{ body: string; run_owner: string | null; run_beat: string | null }>(
        'select body, run_owner, run_beat from ho_conversations where id = $1',
        [id],
      )).rows[0]
      if (!r) return undefined
      const live = r.run_owner && Number(r.run_beat) > Date.now() - RUN_STALE_MS
      return {
        conv: JSON.parse(r.body) as Conversation,
        ...(live ? { busy: r.run_owner! } : r.run_owner ? { stalled: true } : {}),
      }
    },
    writeConversation: async (conv, create) => {
      const values = [conv.id, conv.userId ?? null, conv.title, conv.updatedAt, JSON.stringify(conv)]
      if (create)
        await q(
          `insert into ho_conversations (id, user_id, title, updated_at, body) values ($1,$2,$3,$4,$5)
           on conflict (id) do update set user_id = excluded.user_id, title = excluded.title,
             updated_at = excluded.updated_at, body = excluded.body`,
          values,
        )
      else await q('update ho_conversations set user_id=$2, title=$3, updated_at=$4, body=$5 where id=$1', values)
    },
    removeConversation: async (id) => {
      await q('delete from ho_conversations where id = $1', [id])
    },

    claimRun: async (id, owner) =>
      (
        await q(
          `update ho_conversations set run_owner = $2, run_beat = $3
           where id = $1 and (run_owner is null or run_owner = $2 or run_beat < $4)`,
          [id, owner, Date.now(), Date.now() - RUN_STALE_MS],
        )
      ).rowCount === 1,
    beatRun: async (id, owner) =>
      (await q('update ho_conversations set run_beat = $3 where id = $1 and run_owner = $2', [id, owner, Date.now()]))
        .rowCount === 1,
    releaseRun: async (id, owner) => {
      await q('update ho_conversations set run_owner = null, run_beat = null where id = $1 and run_owner = $2', [id, owner])
    },
    stalledRuns: async () =>
      (
        await q<{ id: string }>(
          'select id from ho_conversations where run_owner is not null and run_beat < $1 order by run_beat limit 20',
          [Date.now() - RUN_STALE_MS],
        )
      ).rows.map((r) => r.id),
    abandonRuns: async (owner) => {
      await q('update ho_conversations set run_beat = 0 where run_owner = $1', [owner])
    },

    listMemories: async (userId) =>
      (
        await q<{ id: string; text: string; created_at: string }>(
          'select id, text, created_at from ho_memories where user_id = $1 order by created_at, id',
          [userId],
        )
      ).rows.map((r) => ({ id: r.id, text: r.text, createdAt: Number(r.created_at) })),
    // the count and the insert are one statement, and the lock keeps two chats saving at once from both passing it
    addMemory: async (userId, memory, max) => {
      const client = await pool.connect()
      try {
        await client.query('begin')
        await client.query('select pg_advisory_xact_lock(hashtext($1))', [`ho_memories:${userId}`])
        const added = await client.query(
          `insert into ho_memories (id, user_id, text, created_at)
           select $1, $2, $3, $4 where (select count(*) from ho_memories where user_id = $2) < $5`,
          [memory.id, userId, memory.text, memory.createdAt, max],
        )
        await client.query('commit')
        return added.rowCount === 1
      } catch (err) {
        await client.query('rollback').catch(() => undefined)
        throw err
      } finally {
        client.release()
      }
    },
    updateMemory: async (userId, id, text) =>
      (await q('update ho_memories set text = $3 where user_id = $1 and id = $2', [userId, id, text])).rowCount === 1,
    removeMemory: async (userId, id) =>
      (await q('delete from ho_memories where user_id = $1 and id = $2', [userId, id])).rowCount === 1,
    clearMemories: async (userId) => {
      await q('delete from ho_memories where user_id = $1', [userId])
    },

    listReferences: async (userId) =>
      (
        await q<{ id: string; name: string; kind: string; description: string; created_at: string }>(
          'select id, name, kind, description, created_at from ho_references where user_id = $1 order by created_at, id',
          [userId],
        )
      ).rows.map((r) => ({ id: r.id, name: r.name, kind: r.kind, description: r.description, createdAt: Number(r.created_at) })),
    referenceImage: async (userId, id) =>
      (await q<{ image: Buffer }>('select image from ho_references where user_id = $1 and id = $2', [userId, id])).rows[0]?.image,
    // the lock keeps two chats saving at once from both passing the count
    saveReference: async (userId, ref, image, max) => {
      const client = await pool.connect()
      try {
        await client.query('begin')
        await client.query('select pg_advisory_xact_lock(hashtext($1))', [`ho_references:${userId}`])
        const gone = await client.query('delete from ho_references where user_id = $1 and lower(name) = lower($2)', [userId, ref.name])
        if (!gone.rowCount) {
          const count = await client.query<{ n: string }>('select count(*) as n from ho_references where user_id = $1', [userId])
          if (Number(count.rows[0]!.n) >= max) {
            await client.query('rollback')
            return 'full'
          }
        }
        await client.query(
          'insert into ho_references (id, user_id, name, kind, description, image, created_at) values ($1, $2, $3, $4, $5, $6, $7)',
          [ref.id, userId, ref.name, ref.kind, ref.description, image, ref.createdAt],
        )
        await client.query('commit')
        return gone.rowCount ? 'replaced' : 'saved'
      } catch (err) {
        await client.query('rollback').catch(() => undefined)
        throw err
      } finally {
        client.release()
      }
    },
    removeReference: async (userId, id) =>
      (await q('delete from ho_references where user_id = $1 and id = $2', [userId, id])).rowCount === 1,

    close: () => pool.end(),
  }
}

// ---------- the one in use ----------

export const DATABASE_URL = setting('DATABASE_URL') ?? setting('HEYOFFICE_DATABASE_URL')

let chosen: Promise<Backend> | undefined

/** The backend for this process: Postgres when DATABASE_URL is set, otherwise the data folder. */
export function db(): Promise<Backend> {
  return (chosen ??= DATABASE_URL ? postgresBackend(DATABASE_URL) : Promise.resolve(fileBackend()))
}

/** For tests: use this backend from now on. */
export function useBackend(backend: Backend): void {
  chosen = Promise.resolve(backend)
}
