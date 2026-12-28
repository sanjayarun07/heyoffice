import { describe, expect, it } from 'vitest'

// the gate is internal to mcp.ts; this checks its contract through a copy-free import of the module's behaviour
import * as mcp from '../server/mcp'

describe('tool server registry', () => {
  it('has GenOffice built in, unprefixed, with a concurrency cap', () => {
    const g = mcp.SERVERS.find((s) => s.id === 'genoffice')!
    expect(g.prefix).toBe(false)
    expect(g.maxConcurrent).toBeGreaterThan(0)
    expect(g.hidden).toContain('open')
  })
  it('gives plain text chat an empty toolset without starting any server', async () => {
    const set = await mcp.getToolset('11111111-2222-3333-4444-555555555555', [])
    expect(set.tools).toEqual([])
    expect(set.unavailable).toEqual([])
  })
})
