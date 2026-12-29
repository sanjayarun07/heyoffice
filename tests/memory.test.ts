import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { fileBackend, useBackend, type Backend } from '../server/db'
import { FORGET, MAX_MEMORIES, MAX_MEMORY_CHARS, memoryNotes, memoryTools, REMEMBER, runMemoryTool } from '../server/memory'

describe('memory across chats', () => {
  let b: Backend
  beforeAll(async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ho-memory-'))
    b = fileBackend(dir, join(dir, 'conversations'))
    useBackend(b)
  })
  const idOf = (text: string): string => /\[([0-9a-f]+)\]/.exec(text)![1]!

  it('saves a note, once, and tidies its spacing', async () => {
    const first = await runMemoryTool('u1', REMEMBER, { text: '  Works at   Northwind\nas head of sales ' })
    expect(first.isError).toBe(false)
    expect(await b.listMemories('u1')).toMatchObject([{ id: idOf(first.text), text: 'Works at Northwind as head of sales' }])
    const again = await runMemoryTool('u1', REMEMBER, { text: 'works at northwind as head of sales' })
    expect(again).toMatchObject({ isError: false, text: `Already saved as [${idOf(first.text)}].` })
    expect(await b.listMemories('u1')).toHaveLength(1)
  })

  it('replaces and forgets by id, with or without the brackets', async () => {
    const id = (await b.listMemories('u1'))[0]!.id
    expect((await runMemoryTool('u1', REMEMBER, { text: 'Works at Contoso', replaces: `[${id}]` })).isError).toBe(false)
    expect(await b.listMemories('u1')).toMatchObject([{ id, text: 'Works at Contoso' }])
    expect((await runMemoryTool('u1', REMEMBER, { text: 'x', replaces: 'nope' })).isError).toBe(true)
    // another account cannot reach it
    expect((await runMemoryTool('u2', FORGET, { id })).isError).toBe(true)
    expect((await runMemoryTool('u1', FORGET, { id })).isError).toBe(false)
    expect((await runMemoryTool('u1', FORGET, { id })).isError).toBe(true)
    expect(await b.listMemories('u1')).toEqual([])
  })

  it('refuses what it cannot keep and says why', async () => {
    expect((await runMemoryTool(undefined, REMEMBER, { text: 'a' })).isError).toBe(true)
    expect((await runMemoryTool('u1', REMEMBER, { text: '   ' })).isError).toBe(true)
    expect((await runMemoryTool('u1', FORGET, {})).isError).toBe(true)
    const long = await runMemoryTool('u1', REMEMBER, { text: 'x'.repeat(MAX_MEMORY_CHARS + 1) })
    expect(long.isError).toBe(true)
    expect(long.text).toContain(String(MAX_MEMORY_CHARS))
    for (let n = 0; n < MAX_MEMORIES; n++) expect((await runMemoryTool('u3', REMEMBER, { text: `fact ${n}` })).isError).toBe(false)
    const full = await runMemoryTool('u3', REMEMBER, { text: 'one too many' })
    expect(full.isError).toBe(true)
    // the model gets the list, so it can pick one to replace
    expect(full.text).toContain('fact 0')
    expect(await b.listMemories('u3')).toHaveLength(MAX_MEMORIES)
  })

  it('tells the agent what is saved and how to save more', () => {
    expect(memoryNotes([], false)).toBe('')
    const withTools = memoryNotes([], true)
    expect(withTools).toContain('remember tool')
    const notes = memoryNotes([{ id: 'ab12cd34', text: 'Prefers British spelling', createdAt: 1 }], false)
    expect(notes).toContain('- [ab12cd34] Prefers British spelling')
    expect(notes).not.toContain('remember tool')
    expect(memoryTools().map((t) => t.function.name)).toEqual([REMEMBER, FORGET])
  })
})
