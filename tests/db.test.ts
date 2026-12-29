import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fileBackend, postgresBackend, RUN_STALE_MS, type Backend, type User } from '../server/db'
import type { Conversation } from '../server/types'

// A local test database, e.g. `createdb heyoffice_test`. Without one the Postgres half is skipped.
const URL = process.env.TEST_DATABASE_URL ?? 'postgres:///heyoffice_test'

async function reachable(): Promise<boolean> {
  if (!/test/.test(URL)) return false // these tests drop tables: only ever in a database named for testing
  const client = new pg.Client({ connectionString: URL, connectionTimeoutMillis: 2000 })
  try {
    await client.connect()
    await client.query('drop table if exists ho_webhooks, ho_api_keys, ho_references, ho_memories, ho_sessions, ho_failures, ho_conversations, ho_users')
    return true
  } catch {
    return false
  } finally {
    await client.end().catch(() => undefined)
  }
}

const havePostgres = await reachable()

const user = (n: number, extra: Partial<User> = {}): User => ({
  id: `user-${n}`,
  email: `u${n}@example.test`,
  name: `User ${n}`,
  createdAt: 1000 + n,
  ...extra,
})
const conv = (id: string, userId: string | undefined, extra: Partial<Conversation> = {}): Conversation => ({
  id,
  userId,
  title: 'Chat',
  model: 'auto-model',
  tools: ['web'],
  createdAt: 1,
  updatedAt: 1,
  messages: [],
  llm: [],
  ...extra,
})
const FAR = Date.now() + 86_400_000
const ID = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function suite(name: string, make: () => Promise<Backend>, enabled: boolean): void {
  describe.skipIf(!enabled)(`storage backend: ${name}`, () => {
    let b: Backend
    beforeAll(async () => {
      b = await make()
    })
    afterAll(async () => {
      await b?.close()
    })

    it('keeps accounts, one per email', async () => {
      expect(await b.userCount()).toBe(0)
      expect(await b.firstUserId()).toBeUndefined()
      expect(await b.insertUser(user(2, { password: { salt: 's', hash: 'h' } }))).toBe(true)
      expect(await b.insertUser(user(1, { googleSub: 'g-1' }))).toBe(true)
      expect(await b.insertUser({ ...user(3), email: 'u1@example.test' })).toBe(false)
      expect(await b.userCount()).toBe(2)
      expect(await b.firstUserId()).toBe('user-1')
      expect(await b.userByEmail('u2@example.test')).toEqual(user(2, { password: { salt: 's', hash: 'h' } }))
      expect(await b.userByGoogleSub('g-1')).toEqual(user(1, { googleSub: 'g-1' }))
      expect(await b.userById('nobody')).toBeUndefined()
      // taking the password off and linking Google
      await b.updateUser(user(2, { googleSub: 'g-2' }))
      expect(await b.userById('user-2')).toEqual(user(2, { googleSub: 'g-2' }))
    })

    it('keeps memories per person, up to a limit', async () => {
      const note = (n: number) => ({ id: `m${n}`, text: `note ${n}`, createdAt: 2000 + n })
      expect(await b.listMemories('user-1')).toEqual([])
      expect(await b.addMemory('user-1', note(2), 3)).toBe(true)
      expect(await b.addMemory('user-1', note(1), 3)).toBe(true)
      expect(await b.addMemory('user-2', note(9), 3)).toBe(true)
      // oldest first, and only this person's
      expect(await b.listMemories('user-1')).toEqual([note(1), note(2)])
      expect(await b.addMemory('user-1', note(3), 3)).toBe(true)
      expect(await b.addMemory('user-1', note(4), 3)).toBe(false)
      // another person's note cannot be changed or removed with its id
      expect(await b.updateMemory('user-1', 'm9', 'mine now')).toBe(false)
      expect(await b.removeMemory('user-1', 'm9')).toBe(false)
      expect(await b.updateMemory('user-1', 'm2', 'changed')).toBe(true)
      expect(await b.removeMemory('user-1', 'm1')).toBe(true)
      expect(await b.removeMemory('user-1', 'm1')).toBe(false)
      expect((await b.listMemories('user-1')).map((m) => m.text)).toEqual(['changed', 'note 3'])
      // saving from several chats at once never goes past the limit
      const many = await Promise.all([5, 6, 7, 8].map((n) => b.addMemory('user-1', note(n), 3)))
      expect(many.filter(Boolean)).toHaveLength(1)
      expect(await b.listMemories('user-1')).toHaveLength(3)
      await b.clearMemories('user-1')
      expect(await b.listMemories('user-1')).toEqual([])
      expect(await b.listMemories('user-2')).toEqual([note(9)])
    })

    it('keeps saved references with their pictures, per person, replaced by name', async () => {
      const ref = (n: number, name = `Ref ${n}`) => ({ id: `ab${n}`, name, kind: 'product', description: `thing ${n}`, createdAt: 3000 + n })
      const bytes = (n: number) => Buffer.from([0xff, 0xd8, n, 0, 255])
      expect(await b.listReferences('user-1')).toEqual([])
      expect(await b.saveReference('user-1', ref(1), bytes(1), 2)).toBe('saved')
      expect(await b.saveReference('user-1', ref(2), bytes(2), 2)).toBe('saved')
      expect(await b.saveReference('user-2', ref(9), bytes(9), 2)).toBe('saved')
      expect(await b.saveReference('user-1', ref(3), bytes(3), 2)).toBe('full')
      // same name in other capitals: replaced, even when full, and the old picture is gone
      expect(await b.saveReference('user-1', ref(4, 'REF 1'), bytes(4), 2)).toBe('replaced')
      expect((await b.listReferences('user-1')).map((r) => r.id)).toEqual(['ab2', 'ab4'])
      expect(await b.referenceImage('user-1', 'ab1')).toBeUndefined()
      expect(Buffer.from((await b.referenceImage('user-1', 'ab4'))!)).toEqual(bytes(4))
      // another person cannot read it
      expect(await b.referenceImage('user-2', 'ab4')).toBeUndefined()
      // two chats saving at once cannot pass the limit together
      await b.removeReference('user-1', 'ab2')
      const many = await Promise.all([5, 6, 7].map((n) => b.saveReference('user-1', ref(n), bytes(n), 2)))
      expect(many.filter((r) => r === 'saved')).toHaveLength(1)
      expect(await b.removeReference('user-1', 'ab4')).toBe(true)
      expect(await b.removeReference('user-1', 'ab4')).toBe(false)
      expect(await b.listReferences('user-2')).toEqual([ref(9)])
    })

    it('refuses two sign-ups for one email arriving together', async () => {
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => b.insertUser({ ...user(100 + i), email: 'race@example.test' })),
      )
      expect(results.filter(Boolean)).toHaveLength(1)
    })

    it('keeps sessions and ends them', async () => {
      await b.putSession('t1', { userId: 'user-1', expiresAt: FAR + 5 })
      await b.putSession('t2', { userId: 'user-1', expiresAt: FAR + 6 })
      await b.putSession('t3', { userId: 'user-2', expiresAt: FAR + 7 })
      expect(await b.getSession('t1')).toEqual({ userId: 'user-1', expiresAt: FAR + 5 })
      await b.deleteSession('t1')
      expect(await b.getSession('t1')).toBeUndefined()
      await b.deleteSessionsOf('user-1')
      expect(await b.getSession('t2')).toBeUndefined()
      expect(await b.getSession('t3')).toEqual({ userId: 'user-2', expiresAt: FAR + 7 })
    })

    it('keeps access keys by hash, lists them per account and removes only the owner\'s', async () => {
      const key = (n: number, userId: string) => ({ id: `key-${n}`, userId, name: `Key ${n}`, prefix: 'ho_abcd', createdAt: 1000 + n })
      await b.putApiKey('h1', key(1, 'user-1'))
      await b.putApiKey('h2', key(2, 'user-1'))
      await b.putApiKey('h3', key(3, 'user-2'))
      expect(await b.apiKeyByHash('h1')).toMatchObject({ id: 'key-1', userId: 'user-1', name: 'Key 1', prefix: 'ho_abcd', createdAt: 1001 })
      expect((await b.apiKeyByHash('h1'))!.lastUsedAt).toBeUndefined()
      expect(await b.apiKeyByHash('nope')).toBeUndefined()
      expect((await b.apiKeysOf('user-1')).map((k) => k.id)).toEqual(['key-1', 'key-2'])
      await b.touchApiKey('key-1', 5000)
      expect((await b.apiKeyByHash('h1'))!.lastUsedAt).toBe(5000)
      // another account cannot remove it
      expect(await b.deleteApiKey('user-2', 'key-1')).toBe(false)
      expect(await b.deleteApiKey('user-1', 'key-1')).toBe(true)
      expect(await b.apiKeyByHash('h1')).toBeUndefined()
      expect((await b.apiKeysOf('user-2')).map((k) => k.id)).toEqual(['key-3'])
    })

    it('keeps webhooks per account with how the last delivery went', async () => {
      const hook = (n: number, userId: string) => ({ id: `hook-${n}`, userId, url: `https://example.com/${n}`, secret: `whsec_${n}`, events: ['conversation.completed'], createdAt: 2000 + n })
      await b.putWebhook(hook(1, 'user-1'))
      await b.putWebhook(hook(2, 'user-2'))
      expect(await b.webhooksOf('user-1')).toEqual([hook(1, 'user-1')])
      await b.noteWebhook('hook-1', 'HTTP 200', 9000)
      expect((await b.webhooksOf('user-1'))[0]).toMatchObject({ lastStatus: 'HTTP 200', lastAt: 9000, events: ['conversation.completed'] })
      expect(await b.deleteWebhook('user-2', 'hook-1')).toBe(false)
      expect(await b.deleteWebhook('user-1', 'hook-1')).toBe(true)
      expect(await b.webhooksOf('user-1')).toEqual([])
      expect((await b.webhooksOf('user-2')).map((h) => h.id)).toEqual(['hook-2'])
    })

    it('counts failed sign-ins inside the window', async () => {
      const now = Date.now()
      await b.recordFailure('e:a', now - 2000)
      await b.recordFailure('e:a', now)
      await b.recordFailure('e:b', now)
      expect(await b.failures('e:a', now - 1000)).toBe(1)
      expect(await b.failures('e:a', 0)).toBe(2)
      await b.clearFailures('e:a')
      expect(await b.failures('e:a', 0)).toBe(0)
      expect(await b.failures('e:b', 0)).toBe(1)
    })

    it('keeps conversations by owner, with text a database could choke on', async () => {
      const nasty = 'nul:\u0000 quote:" backslash:\\ emoji:😀 line:\n lone surrogate:\ud800'
      await b.writeConversation(conv(ID(1), 'user-1', { updatedAt: 10 }), true)
      await b.writeConversation(conv(ID(2), 'user-2', { updatedAt: 20 }), true)
      await b.writeConversation(conv(ID(3), undefined, { updatedAt: 30 }), true)
      const mine = conv(ID(1), 'user-1', {
        title: 'Renamed',
        updatedAt: 40,
        messages: [{ id: 'm', role: 'user', text: nasty }],
        llm: [{ role: 'tool', tool_call_id: 'c', content: nasty }],
      })
      await b.writeConversation(mine, false)
      expect((await b.readConversation(ID(1)))?.conv).toEqual(mine)
      expect((await b.listConversations('user-1', false)).map((c) => [c.id, c.title, c.updatedAt])).toEqual([
        [ID(1), 'Renamed', 40],
      ])
      expect((await b.listConversations('user-1', true)).map((c) => c.id).sort()).toEqual([ID(1), ID(3)])
      expect(await b.readConversation(ID(9))).toBeUndefined()
      await b.removeConversation(ID(2))
      expect(await b.readConversation(ID(2))).toBeUndefined()
      expect(await b.listConversations('user-2', false)).toEqual([])
    })

    it('holds a large conversation', async () => {
      const big = conv(ID(4), 'user-1', { llm: Array.from({ length: 200 }, (_, i) => ({ role: 'tool', tool_call_id: `c${i}`, content: 'x'.repeat(20_000) })) })
      await b.writeConversation(big, true)
      const t = Date.now()
      const back = (await b.readConversation(ID(4)))!.conv
      expect(back.llm).toHaveLength(200)
      expect(Date.now() - t).toBeLessThan(2000)
    })
  })
}

suite('files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heyoffice-db-'))
  return fileBackend(dir, join(dir, 'conversations'))
}, true)
suite('postgres', () => postgresBackend(URL), havePostgres)

describe('data folder: turns cut off by a restart', () => {
  it('reports them once, at the next start', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'heyoffice-db-'))
    const first = fileBackend(dir, join(dir, 'conversations'))
    await first.writeConversation(conv(ID(70), 'user-1', { turn: { startedAt: 1, resumes: 0 } }), true)
    await first.writeConversation(conv(ID(71), 'user-1'), true)
    expect(await first.stalledRuns()).toEqual([]) // the process that is running them does not report its own
    const next = fileBackend(dir, join(dir, 'conversations')) // the process after a restart
    expect(await next.stalledRuns()).toEqual([ID(70)])
    expect(await next.stalledRuns()).toEqual([])
  })
})

describe.skipIf(!havePostgres)('postgres only', () => {
  let a: Backend
  let b: Backend
  beforeAll(async () => {
    a = await postgresBackend(URL)
    b = await postgresBackend(URL) // a second server process on the same database
    await a.writeConversation(conv(ID(50), 'user-1'), true)
  })
  afterAll(async () => {
    await a?.close()
    await b?.close()
  })

  it('lets one process at a time run a turn in a conversation', async () => {
    expect(await a.claimRun(ID(50), 'proc-a')).toBe(true)
    expect(await a.claimRun(ID(50), 'proc-a')).toBe(true)
    expect(await b.claimRun(ID(50), 'proc-b')).toBe(false)
    expect((await b.readConversation(ID(50)))?.busy).toBe('proc-a')
    await b.releaseRun(ID(50), 'proc-b') // not the holder: changes nothing
    expect((await b.readConversation(ID(50)))?.busy).toBe('proc-a')
    await a.releaseRun(ID(50), 'proc-a')
    expect((await b.readConversation(ID(50)))?.busy).toBeUndefined()
    expect(await b.claimRun(ID(50), 'proc-b')).toBe(true)
    await b.releaseRun(ID(50), 'proc-b')
  })

  it('gives one winner when two processes claim together, and takes over from a dead one', async () => {
    const both = await Promise.all([a.claimRun(ID(50), 'proc-a'), b.claimRun(ID(50), 'proc-b')])
    expect(both.filter(Boolean)).toHaveLength(1)
    const client = new pg.Client({ connectionString: URL })
    await client.connect()
    await client.query('update ho_conversations set run_beat = $1 where id = $2', [Date.now() - RUN_STALE_MS - 1000, ID(50)])
    await client.end()
    expect((await a.readConversation(ID(50)))?.busy).toBeUndefined()
    expect(await b.claimRun(ID(50), 'proc-c')).toBe(true)
  })

  it('reports turns whose server stopped answering, and ones handed over at shutdown', async () => {
    await a.writeConversation(conv(ID(60), 'user-1'), true)
    await a.writeConversation(conv(ID(61), 'user-1'), true)
    await a.claimRun(ID(60), 'proc-x')
    await a.claimRun(ID(61), 'proc-y')
    expect(await b.stalledRuns()).not.toContain(ID(60))
    expect((await b.readConversation(ID(60)))?.stalled).toBeUndefined()
    await a.abandonRuns('proc-x') // proc-x is shutting down
    const stalled = await b.stalledRuns()
    expect(stalled).toContain(ID(60))
    expect(stalled).not.toContain(ID(61))
    expect(await b.readConversation(ID(60))).toMatchObject({ stalled: true })
    expect((await b.readConversation(ID(60)))?.busy).toBeUndefined()
    // exactly one of two servers gets to continue it
    const both = await Promise.all([a.claimRun(ID(60), 'proc-a'), b.claimRun(ID(60), 'proc-b')])
    expect(both.filter(Boolean)).toHaveLength(1)
    expect(await b.stalledRuns()).not.toContain(ID(60))
    await a.releaseRun(ID(61), 'proc-y')
  })

  it('does not bring back a conversation deleted by another process', async () => {
    await a.writeConversation(conv(ID(51), 'user-1'), true)
    await b.removeConversation(ID(51))
    await a.writeConversation(conv(ID(51), 'user-1', { title: 'late save' }), false)
    expect(await a.readConversation(ID(51))).toBeUndefined()
  })

  it('creates its tables when two processes start together', async () => {
    const c = new pg.Client({ connectionString: URL })
    await c.connect()
    await c.query('drop table if exists ho_webhooks, ho_api_keys, ho_references, ho_memories, ho_sessions, ho_failures, ho_conversations, ho_users')
    await c.end()
    const started = await Promise.all([postgresBackend(URL), postgresBackend(URL), postgresBackend(URL)])
    expect(await started[0]!.userCount()).toBe(0)
    await Promise.all(started.map((s) => s.close()))
  })
})
