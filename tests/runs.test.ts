import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Conversation } from '../server/types'

// Everything a turn touches outside this process is replaced: the model, the tool servers and object storage
// (the agent), and the database (a data folder made for this test, never the one in .env.local).
const dir = await mkdtemp(join(tmpdir(), 'heyoffice-runs-'))

vi.mock('../server/db', async (original) => {
  const real = await original<typeof import('../server/db')>()
  const backend = real.fileBackend(dir, join(dir, 'conversations'))
  return { ...real, db: () => Promise.resolve(backend) }
})
vi.mock('../server/filesync', () => ({ syncFiles: async () => undefined }))
// a turn that never ends by itself: it runs until it is stopped, as one does when the server goes down mid-work
const turns = { started: 0 }
vi.mock('../server/agent', () => ({
  runTurn: ({ signal }: { signal: AbortSignal }) => {
    turns.started++
    return new Promise<void>((_, reject) => {
      if (signal.aborted) reject(signal.reason)
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  },
}))

type Runs = typeof import('../server/runs')
type Store = typeof import('../server/store')

/** A new server process on the same data: every module starts again from nothing, as after a restart. */
async function boot(): Promise<{ runs: Runs; store: Store }> {
  vi.resetModules()
  return { runs: await import('../server/runs'), store: await import('../server/store') }
}

/** Starts a turn, then takes the process down the way a deploy does (SIGINT: turns are handed over, not ended). */
async function startAndCutOff(): Promise<string> {
  const { runs, store } = await boot()
  const conv = await store.createConversation('user-1', 'auto-model', [])
  await runs.startRun(conv, 'make a long report', [])
  await vi.waitFor(() => expect(turns.started).toBe(1))
  expect(runs.runningCount()).toBe(1)
  await runs.handOver()
  return conv.id
}

async function stored(store: Store, id: string): Promise<Conversation> {
  return store.getConversation(id, true)
}

describe('a turn cut off by server restarts', () => {
  beforeEach(() => {
    turns.started = 0
  })

  it('is continued after a restart, with the restart counted', async () => {
    const id = await startAndCutOff()
    const { runs, store } = await boot()
    expect(runs.runningCount()).toBe(0)
    expect((await stored(store, id)).turn?.resumes).toBe(0)

    expect(await runs.resumeRun(id)).toBe('resumed')
    await vi.waitFor(() => expect(turns.started).toBe(2))
    expect(runs.runningCount()).toBe(1)
    expect(runs.isRunning(id)).toBe(true)
    expect((await stored(store, id)).turn?.resumes).toBe(1)

    // stopped by the person: the turn ends for good and the conversation is free again
    await runs.stopRun(id, true)
    expect(runs.runningCount()).toBe(0)
    const after = await stored(store, id)
    expect(after.turn).toBeUndefined()
    expect(after.messages.at(-1)?.stopped).toBe(true)
  })

  it(`is given up with a clear message once it has been cut off more than MAX_RESUMES times`, async () => {
    const id = await startAndCutOff()
    let resumed = 0
    for (;;) {
      const { runs, store } = await boot()
      const outcome = await runs.resumeRun(id)
      if (outcome !== 'resumed') {
        expect(outcome).toBe('gave-up')
        expect(resumed).toBe(runs.MAX_RESUMES)
        // nothing is running, nothing is left to resume, and the person is told why
        expect(runs.runningCount()).toBe(0)
        const conv = await stored(store, id)
        expect(conv.turn).toBeUndefined()
        expect(conv.messages.at(-1)?.error).toMatch(/interrupted by server restarts more than once/)
        // the next start finds nothing to do: the turn cannot bring the server down again
        expect(await runs.resumeRun(id)).toBe('nothing')
        break
      }
      resumed++
      expect(resumed).toBeLessThanOrEqual(runs.MAX_RESUMES)
      await vi.waitFor(() => expect(turns.started).toBe(1 + resumed))
      expect((await stored(store, id)).turn?.resumes).toBe(resumed)
      await runs.handOver() // cut off again
    }
    // the turn ran once when it was sent and once for each resume, and never again
    expect(turns.started).toBe(1 + resumed)
  })

  it('accepts a new message after it was given up', async () => {
    const id = await startAndCutOff()
    for (let i = 0; i < 2; i++) {
      const { runs } = await boot()
      expect(await runs.resumeRun(id)).toBe('resumed')
      await vi.waitFor(() => expect(turns.started).toBe(2 + i))
      await runs.handOver()
    }
    const { runs, store } = await boot()
    expect(await runs.resumeRun(id)).toBe('gave-up')
    const conv = await stored(store, id)
    await expect(runs.startRun(conv, 'continue', [])).resolves.toMatchObject({ userMessage: { text: 'continue' } })
    expect(runs.runningCount()).toBe(1)
    await runs.stopRun(id, true)
  })
})
